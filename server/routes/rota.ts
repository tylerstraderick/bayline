import { Router, type Request } from 'express';
import { z } from 'zod';
import type { FixedHours, RotaResponse } from '../../shared/api';
import { ROLE_GROUPS, isoWeekday, type TechnicianColour } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { addDays, isIsoDate, todayLocal } from '../lib/time';

// Port of team-rota.php. The week shows each active employee's fixed hours, any rota shifts, and holiday or
// sickness. PHP only let owners and managers see it and could only add shifts; now everyone can view it, and
// owners and managers can add, change, remove and copy shifts.
export const rotaRouter = Router();

const management = requireRole(ROLE_GROUPS.management);
const canManage = (req: Request) => (ROLE_GROUPS.management as readonly string[]).includes(company(req).role);
const hhmm = (value: string) => value.slice(0, 5);
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
const mondayOf = (date: string) => addDays(date, 1 - isoWeekday(date));

rotaRouter.get('/', async (req, res) => {
  const companyId = company(req).id;
  const today = todayLocal();
  const weekStart = mondayOf(isIsoDate(req.query.week) ? req.query.week : today);
  const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const weekEnd = days[6];

  const [team, fixed, shifts, absences] = await Promise.all([
    db()
      .selectFrom('technicians')
      .select(['id', 'name', 'colour', 'work_pattern'])
      .where('company_id', '=', companyId)
      .where('is_active', '=', true)
      .orderBy('name')
      .execute(),
    db()
      .selectFrom('employee_fixed_hours')
      .select(['technician_id', 'weekday', 'starts_at', 'ends_at', 'break_minutes'])
      .where('company_id', '=', companyId)
      .orderBy('weekday')
      .execute(),
    db()
      .selectFrom('rota_shifts')
      .select(['id', 'technician_id', 'shift_date', 'starts_at', 'ends_at', 'break_minutes', 'notes'])
      .where('company_id', '=', companyId)
      .where('shift_date', '>=', weekStart)
      .where('shift_date', '<=', weekEnd)
      .orderBy('shift_date')
      .orderBy('starts_at')
      .execute(),
    db()
      .selectFrom('team_absences')
      .select(['id', 'technician_id', 'absence_type', 'status', 'starts_on', 'ends_on'])
      .where('company_id', '=', companyId)
      .where('status', '<>', 'cancelled')
      .where('starts_on', '<=', weekEnd)
      .where('ends_on', '>=', weekStart)
      .execute(),
  ]);

  const fixedBy = new Map<number, FixedHours[]>();
  for (const row of fixed) {
    const list = fixedBy.get(row.technician_id) ?? [];
    list.push({ weekday: row.weekday, starts_at: hhmm(row.starts_at), ends_at: hhmm(row.ends_at), break_minutes: row.break_minutes });
    fixedBy.set(row.technician_id, list);
  }
  const body: RotaResponse = {
    week_start: weekStart,
    days,
    today,
    team: team.map((member) => ({
      ...member,
      colour: member.colour as TechnicianColour,
      // Fixed hours only apply to fixed-pattern staff (rota staff may have old rows from before a pattern change).
      fixed_hours: member.work_pattern === 'fixed' ? (fixedBy.get(member.id) ?? []) : [],
    })),
    shifts: shifts.map((shift) => ({ ...shift, starts_at: hhmm(shift.starts_at), ends_at: hhmm(shift.ends_at) })),
    absences,
    canManage: canManage(req),
  };
  res.json(body);
});

const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:00)?$/, 'Enter a time.')
  .transform(hhmm);

const shiftSchema = z
  .object({
    technician_id: z.coerce.number({ message: 'Choose a team member.' }).int().positive('Choose a team member.'),
    shift_date: z.string().refine(isIsoDate, 'Enter the date.'),
    starts_at: time,
    ends_at: time,
    break_minutes: z.coerce.number({ message: 'Enter the break in minutes.' }).int().min(0, 'Enter 0 or more.').max(600),
    notes: z
      .string()
      .trim()
      .max(300, 'Use 300 characters or fewer.')
      .nullish()
      .transform((value) => value || null),
  })
  .refine((value) => minutes(value.ends_at) > minutes(value.starts_at), { message: 'The shift must finish after it starts.', path: ['ends_at'] })
  .refine((value) => value.break_minutes < minutes(value.ends_at) - minutes(value.starts_at), {
    message: 'The break is longer than the shift.',
    path: ['break_minutes'],
  });
type ShiftInput = z.infer<typeof shiftSchema>;

async function assertValidShift(companyId: number, input: ShiftInput, exceptId?: number) {
  const technician = await db()
    .selectFrom('technicians')
    .select('name')
    .where('id', '=', input.technician_id)
    .where('company_id', '=', companyId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!technician) throw new HttpError(422, 'Choose a team member.', { fields: { technician_id: 'Choose a team member.' } });
  let clash = db()
    .selectFrom('rota_shifts')
    .select(['starts_at', 'ends_at'])
    .where('company_id', '=', companyId)
    .where('technician_id', '=', input.technician_id)
    .where('shift_date', '=', input.shift_date)
    .where('starts_at', '<', input.ends_at)
    .where('ends_at', '>', input.starts_at);
  if (exceptId) clash = clash.where('id', '<>', exceptId);
  const existing = await clash.executeTakeFirst();
  if (existing) {
    throw new HttpError(409, `${technician.name} already has a shift from ${hhmm(existing.starts_at)} to ${hhmm(existing.ends_at)} that day.`, {
      fields: { starts_at: 'Overlaps another shift.' },
    });
  }
}

rotaRouter.post('/shifts', management, async (req, res) => {
  const input = parseBody(shiftSchema, req);
  const companyId = company(req).id;
  await assertValidShift(companyId, input);
  const { id } = await db()
    .insertInto('rota_shifts')
    .values({ company_id: companyId, ...input, created_by: userId(req) })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'rota.shift.created', 'technician', input.technician_id);
  res.status(201).json({ id });
});

rotaRouter.put('/shifts/:id', management, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(shiftSchema, req);
  const companyId = company(req).id;
  const existing = await db().selectFrom('rota_shifts').select('id').where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
  if (!existing) throw notFound('Shift');
  await assertValidShift(companyId, input, id);
  await db().updateTable('rota_shifts').set(input).where('id', '=', id).where('company_id', '=', companyId).execute();
  await audit(req, 'rota.shift.updated', 'technician', input.technician_id);
  res.json({ id });
});

rotaRouter.delete('/shifts/:id', management, async (req, res) => {
  const id = idParam(req);
  const shift = await db()
    .deleteFrom('rota_shifts')
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .returning('technician_id')
    .executeTakeFirst();
  if (!shift) throw notFound('Shift');
  await audit(req, 'rota.shift.deleted', 'technician', shift.technician_id);
  res.status(204).end();
});

const copySchema = z.object({ week: z.string().refine(isIsoDate, 'Choose a week.') });

/** Copies the previous week's shifts into this week, skipping anyone who already has shifts on that day. */
rotaRouter.post('/copy-previous-week', management, async (req, res) => {
  const weekStart = mondayOf(parseBody(copySchema, req).week);
  const companyId = company(req).id;
  const result = await db()
    .transaction()
    .execute(async (trx) => {
      const [source, target] = await Promise.all([
        trx
          .selectFrom('rota_shifts as s')
          .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 's.technician_id').onRef('t.company_id', '=', 's.company_id'))
          .select(['s.technician_id', 's.shift_date', 's.starts_at', 's.ends_at', 's.break_minutes', 's.notes'])
          .where('s.company_id', '=', companyId)
          .where('t.is_active', '=', true)
          .where('s.shift_date', '>=', addDays(weekStart, -7))
          .where('s.shift_date', '<=', addDays(weekStart, -1))
          .execute(),
        trx
          .selectFrom('rota_shifts')
          .select(['technician_id', 'shift_date'])
          .where('company_id', '=', companyId)
          .where('shift_date', '>=', weekStart)
          .where('shift_date', '<=', addDays(weekStart, 6))
          .execute(),
      ]);
      const taken = new Set(target.map((shift) => `${shift.technician_id}:${shift.shift_date}`));
      const rows = source
        .map((shift) => ({ ...shift, shift_date: addDays(shift.shift_date, 7) }))
        .filter((shift) => !taken.has(`${shift.technician_id}:${shift.shift_date}`));
      if (rows.length) {
        await trx
          .insertInto('rota_shifts')
          .values(rows.map((shift) => ({ company_id: companyId, ...shift, created_by: userId(req) })))
          .execute();
      }
      return { copied: rows.length, skipped: source.length - rows.length };
    });
  if (!result.copied && !result.skipped) throw new HttpError(422, 'There are no shifts in the previous week to copy.');
  await audit(req, 'rota.week.copied', null, null);
  const skipped = result.skipped ? ` ${result.skipped} skipped where shifts were already planned.` : '';
  res.json({ ...result, message: `${result.copied} shift${result.copied === 1 ? '' : 's'} copied from last week.${skipped}` });
});
