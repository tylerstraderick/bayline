import { Router, type Request } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AbsenceCalendarResponse } from '../../shared/api';
import { ABSENCE_STATUSES, ABSENCE_STATUSES_FOR, ABSENCE_TYPES, ROLE_GROUPS, isoWeekday, type AbsenceStatus, type AbsenceType } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { absenceCost, absenceEventsQuery, holidaySummary, loadWorkingPatterns, withCosts } from '../lib/hr';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { addDays, isIsoDate, todayLocal } from '../lib/time';

// Port of team-calendar.php (and the unused includes/team-absence-page.php): one calendar for holiday and sickness.
// Everyone can see who is off; owners and managers record, approve, change and remove absences.
export const absencesRouter = Router();

const management = requireRole(ROLE_GROUPS.management);
const canManage = (req: Request) => (ROLE_GROUPS.management as readonly string[]).includes(company(req).role);
const MAX_ABSENCE_DAYS = 366;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
const amount = (n: number, unit: 'days' | 'hours') => plural(n, unit === 'hours' ? 'hour' : 'day');

absencesRouter.get('/', async (req, res) => {
  const active = company(req);
  const today = todayLocal();
  const month = typeof req.query.month === 'string' && isIsoDate(`${req.query.month}-01`) ? req.query.month : today.slice(0, 7);
  const type = (ABSENCE_TYPES as readonly string[]).includes(String(req.query.type)) ? (req.query.type as AbsenceType) : null;
  const first = `${month}-01`;
  const gridStart = addDays(first, 1 - isoWeekday(first));
  const gridEnd = addDays(gridStart, 41);

  let query = absenceEventsQuery(active.id).where('a.status', '<>', 'cancelled').where('a.starts_on', '<=', gridEnd).where('a.ends_on', '>=', gridStart);
  if (type) query = query.where('a.absence_type', '=', type);
  const events = await query.orderBy('a.starts_on').orderBy('t.name').execute();

  const manage = canManage(req);
  const [counts, team, requests] = await Promise.all([
    db()
      .selectFrom('team_absences')
      .select([
        sql<number>`count(distinct technician_id) filter (where status in ('approved', 'recorded') and starts_on <= ${today} and ends_on >= ${today})`.as(
          'off_today',
        ),
        sql<number>`count(*) filter (where absence_type = 'holiday' and status = 'pending' and ends_on >= ${today})`.as('pending'),
      ])
      .where('company_id', '=', active.id)
      .executeTakeFirstOrThrow(),
    db().selectFrom('technicians').select(['id', 'name']).where('company_id', '=', active.id).where('is_active', '=', true).orderBy('name').execute(),
    manage
      ? absenceEventsQuery(active.id)
          .where('a.absence_type', '=', 'holiday')
          .where('a.status', '=', 'pending')
          .where('a.ends_on', '>=', today)
          .orderBy('a.starts_on')
          .execute()
      : Promise.resolve([]),
  ]);

  const body: AbsenceCalendarResponse = {
    month,
    grid_start: gridStart,
    grid_end: gridEnd,
    today,
    events: await withCosts(active.id, events, manage),
    off_today: Number(counts.off_today),
    pending_requests: Number(counts.pending),
    requests: await withCosts(active.id, requests, manage),
    team,
    holiday_unit: active.holiday_unit,
    canManage: manage,
  };
  res.json(body);
});

const dateField = (message: string) => z.string().refine(isIsoDate, message);
const datesSchema = {
  starts_on: dateField('Enter the first day.'),
  ends_on: dateField('Enter the last day.'),
  status: z.enum(ABSENCE_STATUSES).optional(),
  notes: z
    .string()
    .trim()
    .max(500, 'Use 500 characters or fewer.')
    .nullish()
    .transform((value) => value || null),
};
const validSpan = <T extends { starts_on: string; ends_on: string }>(value: T) => value.ends_on >= value.starts_on;
const spanMessage = { message: 'The last day is before the first day.', path: ['ends_on'] };
const notTooLong = <T extends { starts_on: string; ends_on: string }>(value: T) => value.ends_on <= addDays(value.starts_on, MAX_ABSENCE_DAYS - 1);
const lengthMessage = { message: 'Record absences of up to a year at a time.', path: ['ends_on'] };

const createSchema = z
  .object({
    technician_id: z.coerce.number({ message: 'Choose a team member.' }).int().positive('Choose a team member.'),
    absence_type: z.enum(ABSENCE_TYPES, { message: 'Choose holiday or sickness.' }),
    ...datesSchema,
  })
  .refine(validSpan, spanMessage)
  .refine(notTooLong, lengthMessage);

const updateSchema = z.object(datesSchema).refine(validSpan, spanMessage).refine(notTooLong, lengthMessage);

/** A person can't be recorded as off twice for the same day. */
async function assertNoOverlap(companyId: number, technicianId: number, startsOn: string, endsOn: string, exceptId?: number) {
  let query = db()
    .selectFrom('team_absences as a')
    .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 'a.technician_id').onRef('t.company_id', '=', 'a.company_id'))
    .select(['t.name', 'a.absence_type', 'a.starts_on', 'a.ends_on'])
    .where('a.company_id', '=', companyId)
    .where('a.technician_id', '=', technicianId)
    .where('a.status', '<>', 'cancelled')
    .where('a.starts_on', '<=', endsOn)
    .where('a.ends_on', '>=', startsOn);
  if (exceptId) query = query.where('a.id', '<>', exceptId);
  const clash = await query.orderBy('a.starts_on').executeTakeFirst();
  if (clash) {
    const span = clash.starts_on === clash.ends_on ? `on ${shortDate(clash.starts_on)}` : `from ${shortDate(clash.starts_on)} to ${shortDate(clash.ends_on)}`;
    throw new HttpError(409, `${clash.name} already has ${clash.absence_type === 'holiday' ? 'holiday' : 'sickness'} recorded ${span}.`, {
      fields: { starts_on: 'Overlaps another absence.' },
    });
  }
}

function statusFor(type: AbsenceType, requested: AbsenceStatus | undefined, fallback: AbsenceStatus): AbsenceStatus {
  const status = requested ?? fallback;
  if (!ABSENCE_STATUSES_FOR[type].includes(status)) {
    throw new HttpError(422, 'Choose a valid status.', { fields: { status: 'Choose a valid status.' } });
  }
  return status;
}

/** "Holiday booked: 3 days. 12 days left this holiday year." */
async function confirmation(req: Request, technicianId: number, type: AbsenceType, status: AbsenceStatus, startsOn: string, endsOn: string, verb: string) {
  if (status === 'cancelled') return `${type === 'holiday' ? 'Holiday' : 'Sickness'} cancelled.`;
  const active = company(req);
  const patterns = await loadWorkingPatterns(active.id, [technicianId]);
  const cost = absenceCost(patterns.get(technicianId), startsOn, endsOn);
  if (type === 'sickness') return `Sickness ${verb}: ${plural(cost.days, 'working day')}.`;
  const unit = active.holiday_unit;
  const taken = unit === 'hours' ? cost.hours : cost.days;
  const entitlement = await db().selectFrom('technicians').select('holiday_entitlement').where('id', '=', technicianId).where('company_id', '=', active.id).executeTakeFirstOrThrow();
  const summary = await holidaySummary(active, technicianId, Number(entitlement.holiday_entitlement), patterns.get(technicianId), todayLocal());
  const head = `Holiday ${status === 'pending' ? 'request ' : ''}${verb}: ${amount(taken, unit)}.`;
  if (summary.remaining < 0) return `${head} This is ${amount(-summary.remaining, unit)} over their entitlement for the holiday year.`;
  return `${head} ${amount(summary.remaining, unit)} left this holiday year.`;
}

absencesRouter.post('/', management, async (req, res) => {
  const input = parseBody(createSchema, req);
  const companyId = company(req).id;
  const technician = await db()
    .selectFrom('technicians')
    .select('id')
    .where('id', '=', input.technician_id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!technician) throw new HttpError(422, 'Choose a team member.', { fields: { technician_id: 'Choose a team member.' } });
  const status = statusFor(input.absence_type, input.status, input.absence_type === 'holiday' ? 'approved' : 'recorded');
  if (status === 'cancelled') throw new HttpError(422, 'Choose a valid status.', { fields: { status: 'Choose a valid status.' } });
  await assertNoOverlap(companyId, input.technician_id, input.starts_on, input.ends_on);

  const decided = input.absence_type === 'holiday' && status === 'approved';
  const { id } = await db()
    .insertInto('team_absences')
    .values({
      company_id: companyId,
      technician_id: input.technician_id,
      absence_type: input.absence_type,
      starts_on: input.starts_on,
      ends_on: input.ends_on,
      status,
      notes: input.notes,
      created_by: userId(req),
      decided_by: decided ? userId(req) : null,
      decided_at: decided ? sql<Date>`now()` : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'team_absence.created', 'team_absence', id);
  const verb = input.absence_type === 'sickness' ? 'recorded' : status === 'pending' ? 'added' : 'booked';
  res.status(201).json({ id, message: await confirmation(req, input.technician_id, input.absence_type, status, input.starts_on, input.ends_on, verb) });
});

/** Change the dates or notes, approve or decline a request, or cancel. */
absencesRouter.put('/:id', management, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(updateSchema, req);
  const companyId = company(req).id;
  const existing = await db()
    .selectFrom('team_absences')
    .select(['technician_id', 'absence_type', 'status'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!existing) throw notFound('Absence');
  const status = statusFor(existing.absence_type, input.status, existing.status);
  if (status !== 'cancelled') await assertNoOverlap(companyId, existing.technician_id, input.starts_on, input.ends_on, id);

  const decision = existing.absence_type === 'holiday' && status !== existing.status && status !== 'pending';
  await db()
    .updateTable('team_absences')
    .set({
      starts_on: input.starts_on,
      ends_on: input.ends_on,
      notes: input.notes,
      status,
      ...(decision ? { decided_by: userId(req), decided_at: sql<Date>`now()` } : {}),
      ...(status === 'pending' ? { decided_by: null, decided_at: null } : {}),
    })
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .execute();
  const action = status === existing.status ? 'updated' : status === 'approved' ? 'approved' : status === 'cancelled' ? 'cancelled' : 'updated';
  await audit(req, `team_absence.${action}`, 'team_absence', id);
  res.json({ id, message: await confirmation(req, existing.technician_id, existing.absence_type, status, input.starts_on, input.ends_on, action) });
});

/** Remove a record made in error (cancelling keeps it in the employee's history instead). */
absencesRouter.delete('/:id', management, async (req, res) => {
  const id = idParam(req);
  const result = await db().deleteFrom('team_absences').where('id', '=', id).where('company_id', '=', company(req).id).executeTakeFirst();
  if (!result.numDeletedRows) throw notFound('Absence');
  await audit(req, 'team_absence.deleted', 'team_absence', id);
  res.status(204).end();
});
