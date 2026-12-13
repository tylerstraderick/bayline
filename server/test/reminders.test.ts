import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config, resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { addDays, todayLocal } from '../lib/time';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

async function setup(name = 'Garage A') {
  const owner = await createCompanyWithUser(name);
  const c = await signedInClient(owner.email);
  const customer = await db()
    .insertInto('customers')
    .values({ company_id: owner.companyId, full_name: 'Alex Johnson', phone: '07710 123456' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const vehicle = await db()
    .insertInto('vehicles')
    .values({ company_id: owner.companyId, customer_id: customer.id, registration: 'AJ69 LXR', make_model: 'VW Golf' })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { ...owner, c, customerId: customer.id, vehicleId: vehicle.id };
}

const today = () => todayLocal();
const ids = (rows: { id: number }[]) => rows.map((row) => row.id);

describe('reminders', () => {
  it('creates a reminder for a vehicle (owner implied) with a suggested message', async () => {
    const { c, vehicleId, customerId } = await setup();
    const { id } = (await c.post('/api/reminders', { vehicle_id: vehicleId, reminder_type: 'mot', due_date: '2026-10-15' }).expect(201)).body;
    const { reminder } = (await c.get(`/api/reminders/${id}`).expect(200)).body;
    expect(reminder).toMatchObject({
      customer_id: customerId,
      vehicle_id: vehicleId,
      registration: 'AJ69 LXR',
      status: 'pending',
      message: 'Hello Alex, the MOT for AJ69 LXR is due on 15 October 2026. Reply or call Garage A to book it in.',
    });
    // Customer-only reminders are allowed too (e.g. payment).
    await c.post('/api/reminders', { customer_id: customerId, reminder_type: 'payment', due_date: '2026-10-20', message: 'Invoice due' }).expect(201);
    await c.post('/api/reminders', { reminder_type: 'mot', due_date: '2026-10-20' }).expect(422); // neither
    await c.post('/api/reminders', { vehicle_id: vehicleId, reminder_type: 'mot', due_date: '2026-02-30' }).expect(422);
  });

  it('splits into due (overdue or within 30 days), upcoming and done, and the bell matches "due"', async () => {
    const { c, vehicleId } = await setup();
    const make = async (offset: number) =>
      (await c.post('/api/reminders', { vehicle_id: vehicleId, reminder_type: 'service', due_date: addDays(today(), offset) }).expect(201)).body.id as number;
    const overdue = await make(-3);
    const soon = await make(10);
    const edge = await make(30);
    const later = await make(31);
    const done = await make(5);
    await c.post(`/api/reminders/${done}/status`, { status: 'dismissed' }).expect(200);

    const due = (await c.get('/api/reminders').expect(200)).body;
    expect(ids(due.rows)).toEqual([overdue, soon, edge]);
    expect(due.counts).toEqual({ due: 3, upcoming: 1, done: 1 });
    expect(ids((await c.get('/api/reminders?view=upcoming')).body.rows)).toEqual([later]);
    expect((await c.get('/api/reminders?view=done')).body.rows).toEqual([expect.objectContaining({ id: done, status: 'dismissed', completed_by: 'Garage A User' })]);
    expect((await c.get('/api/header')).body.pendingReminders).toBe(3);
  });

  it('sends by SMS, logs it in the customer history and marks the reminder sent', async () => {
    const { c, vehicleId, customerId } = await setup();
    const { id } = (await c.post('/api/reminders', { vehicle_id: vehicleId, reminder_type: 'mot', due_date: addDays(today(), 7) }).expect(201)).body;
    const sent = await c.post(`/api/reminders/${id}/send`, { message: 'MOT due next week. Call to book.' }).expect(200);
    expect(sent.body.message).toBe('Reminder sent to +447710123456.');

    const { reminder } = (await c.get(`/api/reminders/${id}`)).body;
    expect(reminder).toMatchObject({ status: 'sent', message: 'MOT due next week. Call to book.', sms_status: 'sent', completed_by: 'Garage A User' });
    const history = (await c.get(`/api/customers/${customerId}/sms`)).body.messages;
    expect(history).toEqual([expect.objectContaining({ message: 'MOT due next week. Call to book.' })]);
    const outbox = await readdir(path.join(config().STORAGE_DIR, 'sms-outbox'));
    expect(outbox.length).toBeGreaterThan(0);

    await c.post(`/api/reminders/${id}/send`, { message: 'again' }).expect(409); // already dealt with
    await c.put(`/api/reminders/${id}`, { vehicle_id: vehicleId, reminder_type: 'mot', due_date: '2026-12-01' }).expect(409); // reopen first
    await c.post(`/api/reminders/${id}/status`, { status: 'pending' }).expect(200);
    expect((await c.get(`/api/reminders/${id}`)).body.reminder).toMatchObject({ status: 'pending', completed_at: null, sms_status: null });
  });

  it('a reminder that cannot be texted stays to do', async () => {
    const { c, customerId, vehicleId } = await setup();
    await db().updateTable('customers').set({ phone: null }).where('id', '=', customerId).execute();
    const { id } = (await c.post('/api/reminders', { vehicle_id: vehicleId, reminder_type: 'mot', due_date: addDays(today(), 7) }).expect(201)).body;
    await c.post(`/api/reminders/${id}/send`, { message: 'Hi' }).expect(422);

    await db().updateTable('customers').set({ phone: '07710 123456' }).where('id', '=', customerId).execute();
    process.env.SMS_TRANSPORT = 'none';
    resetConfigForTests();
    try {
      expect((await c.get('/api/reminders')).body.smsEnabled).toBe(false);
      await c.post(`/api/reminders/${id}/send`, { message: 'Hi' }).expect(503);
    } finally {
      process.env.SMS_TRANSPORT = 'file';
      resetConfigForTests();
    }
    expect((await c.get(`/api/reminders/${id}`)).body.reminder.status).toBe('pending');
    // Contacted by phone instead.
    await c.post(`/api/reminders/${id}/status`, { status: 'sent' }).expect(200);
    expect((await c.get(`/api/reminders/${id}`)).body.reminder).toMatchObject({ status: 'sent', sms_status: null });
  });

  it('roles and tenant isolation', async () => {
    const a = await setup('Garage A');
    const b = await setup('Garage B');
    const { id } = (await a.c.post('/api/reminders', { vehicle_id: a.vehicleId, reminder_type: 'mot', due_date: addDays(today(), 7) }).expect(201)).body;
    // Another company's vehicle or customer can't be used (the table's foreign keys don't include company_id).
    await a.c.post('/api/reminders', { vehicle_id: b.vehicleId, reminder_type: 'mot', due_date: addDays(today(), 7) }).expect(422);
    await a.c.post('/api/reminders', { customer_id: b.customerId, reminder_type: 'mot', due_date: addDays(today(), 7) }).expect(422);

    await b.c.get(`/api/reminders/${id}`).expect(404);
    await b.c.post(`/api/reminders/${id}/status`, { status: 'dismissed' }).expect(404);
    await b.c.post(`/api/reminders/${id}/send`, { message: 'x' }).expect(404);
    expect((await b.c.get('/api/reminders')).body.rows).toEqual([]);

    const technician = await addUserToCompany(a.companyId, 'technician');
    const asTech = await signedInClient(technician.email);
    await asTech.get('/api/reminders').expect(200);
    await asTech.post(`/api/reminders/${id}/status`, { status: 'dismissed' }).expect(403);
  });
});
