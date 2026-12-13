import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

let registration = 10;
async function workshop(name = 'Garage A') {
  const owner = await createCompanyWithUser(name);
  const asOwner = await signedInClient(owner.email);
  const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
  const book = async (start = '2026-10-01T09:00', end = '2026-10-01T10:30') =>
    (
      await asOwner
        .post('/api/bookings/quick', {
          vehicle_mode: 'new', customer_name: 'Alex',
          registration: `AB${registration++} CDE`,
          make_model: 'VW Golf',
          job_type: 'Full service',
          technician_id: tech.id,
          starts_at: start,
          ends_at: end,
        })
        .expect(201)
    ).body.id as number;
  return { ...owner, asOwner, book };
}

const LINES = [
  { item_type: 'labour', description: 'Service labour', quantity: 1.5, unit_price: 60, vat_rate: 20 },
  { item_type: 'part', description: 'Oil filter', quantity: 1, unit_price: 11.5, vat_rate: 20 },
];

describe('workshop board', () => {
  it('moves a vehicle through the stages and keeps booking and job card in step', async () => {
    const { asOwner, book } = await workshop();
    const bookingId = await book();

    await asOwner.post(`/api/workshop-board/${bookingId}`, { stage: 'checked_in' }).expect(200);
    const booking = await db().selectFrom('bookings').select(['status', 'workflow_stage', 'checked_in_at']).where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking).toMatchObject({ status: 'checked_in', workflow_stage: 'checked_in' });
    expect(booking.checked_in_at).toBeInstanceOf(Date);

    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    await asOwner.post(`/api/workshop-board/${bookingId}`, { stage: 'waiting_parts' }).expect(200);
    const card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card).toMatchObject({ status: 'awaiting_parts', running: false }); // timer stopped
    const waiting = await db().selectFrom('bookings').select(['workflow_stage', 'parts_status']).where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(waiting).toEqual({ workflow_stage: 'waiting_parts', parts_status: 'awaiting' });

    await asOwner.post(`/api/workshop-board/${bookingId}`, { stage: 'ready_collection' }).expect(200);
    const done = await db().selectFrom('bookings').select(['status', 'completed_at']).where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(done.status).toBe('complete');
    expect(done.completed_at).toBeInstanceOf(Date);

    await asOwner.post(`/api/workshop-board/${bookingId}`, { stage: 'teleported' }).expect(422);
  });

  it('job card actions move the board card', async () => {
    const { asOwner, book } = await workshop();
    const bookingId = await book();
    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    expect((await db().selectFrom('bookings').select('workflow_stage').where('id', '=', bookingId).executeTakeFirstOrThrow()).workflow_stage).toBe('in_progress');
    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    expect((await db().selectFrom('bookings').select('workflow_stage').where('id', '=', bookingId).executeTakeFirstOrThrow()).workflow_stage).toBe('ready_collection');
  });

  it('hides cancelled jobs and vehicles collected more than two days ago', async () => {
    const { asOwner, book } = await workshop();
    const current = await book('2026-10-01T09:00', '2026-10-01T10:00');
    const oldCollected = await book('2020-01-01T09:00', '2020-01-01T10:00');
    const cancelled = await book('2026-10-01T11:00', '2026-10-01T12:00');
    await asOwner.post(`/api/workshop-board/${oldCollected}`, { stage: 'collected' }).expect(200);
    await db().updateTable('bookings').set({ status: 'cancelled' }).where('id', '=', cancelled).execute();
    const board = await asOwner.get('/api/workshop-board').expect(200);
    expect(board.body.jobs.map((job: { id: number }) => job.id)).toEqual([current]);
  });

  it('viewers and other companies cannot move vehicles', async () => {
    const { companyId, book } = await workshop('Garage A');
    const bookingId = await book();
    const viewer = await addUserToCompany(companyId, 'viewer');
    await (await signedInClient(viewer.email)).post(`/api/workshop-board/${bookingId}`, { stage: 'checked_in' }).expect(403);
    const other = await createCompanyWithUser('Garage B');
    await (await signedInClient(other.email)).post(`/api/workshop-board/${bookingId}`, { stage: 'checked_in' }).expect(404);
  });
});

describe('invoices', () => {
  it('creates an invoice from the estimate lines with sequential numbers', async () => {
    const { asOwner, book } = await workshop();
    const first = await book();
    const second = await book('2026-10-01T11:00', '2026-10-01T12:00');
    for (const id of [first, second]) await asOwner.put(`/api/estimates/${id}`, { job_type: 'Full service', items: LINES }).expect(200);

    const a = await asOwner.post('/api/invoices', { booking_id: first }).expect(201);
    const b = await asOwner.post('/api/invoices', { booking_id: second }).expect(201);
    const invoice = (await asOwner.get(`/api/invoices/${a.body.id}`).expect(200)).body;
    const year = new Date().getFullYear();
    expect(invoice.invoice.invoice_number).toBe(`INV-${year}-00001`);
    expect((await asOwner.get(`/api/invoices/${b.body.id}`)).body.invoice.invoice_number).toBe(`INV-${year}-00002`);
    // net 90 + 11.50 = 101.50; VAT 20.30; total 121.80
    expect(invoice.invoice).toMatchObject({ subtotal: 101.5, vat_total: 20.3, total: 121.8, status: 'draft' });
    expect(invoice.items).toHaveLength(2);
    expect(invoice.balance).toBe(121.8);

    // One invoice per booking.
    const again = await asOwner.post('/api/invoices', { booking_id: first }).expect(409);
    expect(again.body.details.invoiceId).toBe(a.body.id);
  });

  it('numbers invoices correctly when created at the same moment', async () => {
    const { asOwner, book } = await workshop();
    const ids = [await book(), await book('2026-10-01T11:00', '2026-10-01T12:00'), await book('2026-10-01T13:00', '2026-10-01T14:00')];
    for (const id of ids) await asOwner.put(`/api/estimates/${id}`, { job_type: 'Service', items: LINES }).expect(200);
    const results = await Promise.all(ids.map((id) => asOwner.post('/api/invoices', { booking_id: id })));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const numbers = (await db().selectFrom('invoices').select('invoice_number').execute()).map((row) => row.invoice_number).sort();
    expect(new Set(numbers).size).toBe(3);
  });

  it('creates an empty draft for a booking with no lines, which cannot be issued or paid until it has lines', async () => {
    const { asOwner, book } = await workshop();
    const id = await book();
    const { id: invoiceId } = (await asOwner.post('/api/invoices', { booking_id: id }).expect(201)).body;
    expect((await asOwner.get(`/api/invoices/${invoiceId}`)).body.items).toEqual([]);
    await asOwner.post(`/api/invoices/${invoiceId}/issue`).expect(422);
    await asOwner.post(`/api/invoices/${invoiceId}/payments`, { amount: 10, method: 'cash' }).expect(422);
    await asOwner
      .put(`/api/invoices/${invoiceId}/lines`, { items: [{ description: 'Diagnostics', quantity: 1, unit_price: 75, vat_rate: 20 }] })
      .expect(200);
    const invoice = (await asOwner.get(`/api/invoices/${invoiceId}`)).body.invoice;
    expect(invoice).toMatchObject({ subtotal: 75, vat_total: 15, total: 90, status: 'draft', due_at: null });
    await asOwner.post(`/api/invoices/${invoiceId}/issue`).expect(200);
    expect((await asOwner.get(`/api/invoices/${invoiceId}`)).body.invoice).toMatchObject({ status: 'sent', due_at: expect.any(String) });
  });

  it('records part and full payments and refuses overpayment', async () => {
    const { asOwner, book } = await workshop();
    const bookingId = await book();
    await asOwner.put(`/api/estimates/${bookingId}`, { job_type: 'Service', items: LINES }).expect(200);
    const { id } = (await asOwner.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;

    const part = await asOwner.post(`/api/invoices/${id}/payments`, { amount: '50', method: 'cash' }).expect(201);
    expect(part.body).toEqual({ status: 'part_paid', balance: 71.8 });
    const over = await asOwner.post(`/api/invoices/${id}/payments`, { amount: 71.81, method: 'card' }).expect(422);
    expect(over.body.details.fields.amount).toMatch(/71\.80/);
    await asOwner.post(`/api/invoices/${id}/payments`, { amount: 10, method: 'cheque' }).expect(422);
    const rest = await asOwner.post(`/api/invoices/${id}/payments`, { amount: 71.8, method: 'card', reference: 'AUTH123' }).expect(201);
    expect(rest.body).toEqual({ status: 'paid', balance: 0 });

    const invoice = (await asOwner.get(`/api/invoices/${id}`)).body;
    expect(invoice.paid).toBe(121.8);
    expect(invoice.payments).toHaveLength(2);
    const list = (await asOwner.get('/api/invoices')).body.rows;
    expect(list[0]).toMatchObject({ id, status: 'paid', paid: 121.8 });

    // The vehicle history shows it as paid.
    const vehicle = await db().selectFrom('bookings').select('vehicle_id').where('id', '=', bookingId).executeTakeFirstOrThrow();
    const journey = (await asOwner.get(`/api/vehicles/${vehicle.vehicle_id}`)).body.journeys[0];
    expect(journey).toMatchObject({ invoice_id: id, paid_total: 121.8 });
  });

  it('two payments at once cannot exceed the balance', async () => {
    const { asOwner, book } = await workshop();
    const bookingId = await book();
    await asOwner.put(`/api/estimates/${bookingId}`, { job_type: 'Service', items: LINES }).expect(200);
    const { id } = (await asOwner.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    const results = await Promise.all([
      asOwner.post(`/api/invoices/${id}/payments`, { amount: 100, method: 'card' }),
      asOwner.post(`/api/invoices/${id}/payments`, { amount: 100, method: 'card' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
  });

  it('only front-desk roles can invoice or take payments, and invoices are company-scoped', async () => {
    const { companyId, asOwner, book } = await workshop('Garage A');
    const bookingId = await book();
    const technician = await addUserToCompany(companyId, 'technician');
    const asTech = await signedInClient(technician.email);
    await asTech.post('/api/invoices', { booking_id: bookingId }).expect(403);
    await asOwner.put(`/api/estimates/${bookingId}`, { job_type: 'Service', items: LINES }).expect(200);
    const { id } = (await asOwner.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    await asTech.post(`/api/invoices/${id}/payments`, { amount: 1, method: 'cash' }).expect(403);

    const other = await createCompanyWithUser('Garage B');
    const asOther = await signedInClient(other.email);
    await asOther.get(`/api/invoices/${id}`).expect(404);
    await asOther.post(`/api/invoices/${id}/payments`, { amount: 1, method: 'cash' }).expect(404);
    await asOther.post('/api/invoices', { booking_id: bookingId }).expect(404);
    expect((await asOther.get('/api/invoices')).body.rows).toEqual([]);
  });
});
