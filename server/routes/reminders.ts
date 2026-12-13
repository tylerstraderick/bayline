import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { ReminderRow, RemindersResponse, ReminderView } from '../../shared/api';
import { REMINDER_DUE_WINDOW_DAYS, REMINDER_TYPES, ROLE_GROUPS, SMS_MAX_LENGTH, defaultReminderMessage } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { longDate } from '../lib/documents';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { smsEnabled } from '../lib/sms';
import { addDays, isIsoDate, todayLocal } from '../lib/time';
import { sendCustomerSms } from './sms';

// Port of reminders.php, which only listed reminders. Now they can be added, edited, sent by SMS, marked as
// contacted, dismissed and reopened.
export const remindersRouter = Router();

const frontDesk = requireRole(ROLE_GROUPS.frontDesk);

function baseQuery(companyId: number) {
  return db()
    .selectFrom('reminders as r')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'r.customer_id').onRef('c.company_id', '=', 'r.company_id'))
    .leftJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'r.vehicle_id').onRef('v.company_id', '=', 'r.company_id'))
    .leftJoin('users as u', 'u.id', 'r.completed_by')
    .leftJoin('sms_messages as m', (join) => join.onRef('m.id', '=', 'r.sms_message_id').onRef('m.company_id', '=', 'r.company_id'))
    .select([
      'r.id',
      'r.reminder_type',
      'r.due_date',
      'r.status',
      'r.message',
      'c.id as customer_id',
      'c.full_name',
      'c.phone',
      'v.id as vehicle_id',
      'v.registration',
      'v.make_model',
      isoTimestamp('r.completed_at').as('completed_at'),
      'u.name as completed_by',
      'm.status as sms_status',
    ])
    .where('r.company_id', '=', companyId);
}

remindersRouter.get('/', async (req, res) => {
  const view: ReminderView = req.query.view === 'upcoming' || req.query.view === 'done' ? req.query.view : 'due';
  const companyId = company(req).id;
  const today = todayLocal();
  const windowEnd = addDays(today, REMINDER_DUE_WINDOW_DAYS);

  let query = baseQuery(companyId);
  if (view === 'due') query = query.where('r.status', '=', 'pending').where('r.due_date', '<=', windowEnd).orderBy('r.due_date');
  else if (view === 'upcoming') query = query.where('r.status', '=', 'pending').where('r.due_date', '>', windowEnd).orderBy('r.due_date');
  else query = query.where('r.status', 'in', ['sent', 'dismissed']).orderBy('r.completed_at', 'desc').orderBy('r.due_date', 'desc').limit(200);
  const rows: ReminderRow[] = await query.orderBy('r.id').execute();

  const counts = await db()
    .selectFrom('reminders')
    .select([
      sql<number>`count(*) filter (where status = 'pending' and due_date <= ${windowEnd})`.as('due'),
      sql<number>`count(*) filter (where status = 'pending' and due_date > ${windowEnd})`.as('upcoming'),
      sql<number>`count(*) filter (where status <> 'pending')`.as('done'),
    ])
    .where('company_id', '=', companyId)
    .executeTakeFirstOrThrow();

  const body: RemindersResponse = {
    today,
    rows,
    counts: { due: Number(counts.due), upcoming: Number(counts.upcoming), done: Number(counts.done) },
    smsEnabled: smsEnabled(),
  };
  res.json(body);
});

remindersRouter.get('/:id', async (req, res) => {
  const row = await baseQuery(company(req).id).where('r.id', '=', idParam(req)).executeTakeFirst();
  if (!row) throw notFound('Reminder');
  res.json({ reminder: row });
});

const reminderSchema = z
  .object({
    vehicle_id: z.coerce.number().int().positive().nullable().optional().catch(null),
    customer_id: z.coerce.number().int().positive().nullable().optional().catch(null),
    reminder_type: z.enum(REMINDER_TYPES, { message: 'Choose a reminder type.' }),
    due_date: z.string().refine(isIsoDate, { message: 'Enter a valid due date.' }),
    message: z
      .string()
      .trim()
      .max(SMS_MAX_LENGTH)
      .optional()
      .transform((value) => value || null),
  })
  .refine((value) => value.vehicle_id || value.customer_id, { message: 'Choose a vehicle or a customer.', path: ['vehicle_id'] });

/**
 * Resolves who a reminder is for. A vehicle implies its owner; a customer on their own is allowed (e.g. payment
 * reminders). Both are checked against the company, since the reminders table's foreign keys don't include company_id.
 */
async function resolveParties(companyId: number, input: { vehicle_id?: number | null; customer_id?: number | null }) {
  if (input.vehicle_id) {
    const vehicle = await db()
      .selectFrom('vehicles as v')
      .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
      .select(['v.id', 'v.registration', 'c.id as customer_id', 'c.full_name'])
      .where('v.id', '=', input.vehicle_id)
      .where('v.company_id', '=', companyId)
      .executeTakeFirst();
    if (!vehicle) throw new HttpError(422, 'Choose a vehicle.', { fields: { vehicle_id: 'Choose a vehicle.' } });
    return { vehicle_id: vehicle.id, customer_id: vehicle.customer_id, full_name: vehicle.full_name, registration: vehicle.registration };
  }
  const customer = await db()
    .selectFrom('customers')
    .select(['id', 'full_name'])
    .where('id', '=', input.customer_id!)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!customer) throw new HttpError(422, 'Choose a customer.', { fields: { vehicle_id: 'Choose a customer.' } });
  return { vehicle_id: null, customer_id: customer.id, full_name: customer.full_name, registration: null };
}

remindersRouter.post('/', frontDesk, async (req, res) => {
  const input = parseBody(reminderSchema, req);
  const { id: companyId, name: companyName } = company(req);
  const parties = await resolveParties(companyId, input);
  const message =
    input.message ??
    defaultReminderMessage({
      type: input.reminder_type,
      customerName: parties.full_name,
      companyName,
      registration: parties.registration,
      dueLabel: longDate(input.due_date),
    });
  const { id } = await db()
    .insertInto('reminders')
    .values({
      company_id: companyId,
      customer_id: parties.customer_id,
      vehicle_id: parties.vehicle_id,
      reminder_type: input.reminder_type,
      due_date: input.due_date,
      message,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'reminder.created', 'reminder', id);
  res.status(201).json({ id });
});

remindersRouter.put('/:id', frontDesk, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(reminderSchema, req);
  const companyId = company(req).id;
  const parties = await resolveParties(companyId, input);
  const result = await db()
    .updateTable('reminders')
    .set({ customer_id: parties.customer_id, vehicle_id: parties.vehicle_id, reminder_type: input.reminder_type, due_date: input.due_date, message: input.message })
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .where('status', '=', 'pending')
    .executeTakeFirst();
  if (!result.numUpdatedRows) {
    const exists = await db().selectFrom('reminders').select('status').where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
    if (!exists) throw notFound('Reminder');
    throw new HttpError(409, 'Reopen this reminder before changing it.');
  }
  await audit(req, 'reminder.updated', 'reminder', id);
  res.json({ id });
});

const sendSchema = z.object({ message: z.string().trim().min(1, 'Write a message.').max(SMS_MAX_LENGTH) });

/** Send the reminder by SMS (logged in the customer's SMS history) and mark it sent. */
remindersRouter.post('/:id/send', frontDesk, async (req, res) => {
  const id = idParam(req);
  const { message } = parseBody(sendSchema, req);
  const companyId = company(req).id;
  const reminder = await db()
    .selectFrom('reminders')
    .select(['customer_id', 'status'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!reminder) throw notFound('Reminder');
  if (reminder.status !== 'pending') throw new HttpError(409, 'This reminder has already been dealt with.');

  // A failed send throws before the reminder changes, so it stays on the "to do" list.
  const sms = await sendCustomerSms(req, reminder.customer_id, message);
  await db()
    .updateTable('reminders')
    .set({ status: 'sent', message, completed_at: sql<Date>`now()`, completed_by: userId(req), sms_message_id: sms.id })
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .execute();
  await audit(req, 'reminder.sent', 'reminder', id);
  res.json({ id, message: `Reminder sent to ${sms.recipient}.` });
});

const statusSchema = z.object({ status: z.enum(['sent', 'dismissed', 'pending']) });

/** Mark as contacted another way ("sent"), dismiss, or reopen. */
remindersRouter.post('/:id/status', frontDesk, async (req, res) => {
  const id = idParam(req);
  const { status } = parseBody(statusSchema, req);
  const result = await db()
    .updateTable('reminders')
    .set(
      status === 'pending'
        ? { status, completed_at: null, completed_by: null, sms_message_id: null }
        : { status, completed_at: sql<Date>`now()`, completed_by: userId(req) },
    )
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numUpdatedRows) throw notFound('Reminder');
  await audit(req, status === 'pending' ? 'reminder.reopened' : `reminder.${status}`, 'reminder', id);
  res.json({ id });
});
