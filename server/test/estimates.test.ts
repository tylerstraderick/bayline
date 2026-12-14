import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// Estimates created without a booking (POST /api/estimates) and booked into the diary later (POST /:id/book).

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

const lines = [
  { item_type: 'labour', description: 'Fit front pads', quantity: 1.5, unit_price: 60, vat_rate: 20 },
  { item_type: 'part', description: 'Front pad set', quantity: 1, unit_price: 64, vat_rate: 20 },
];

async function setup() {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
  const createEstimate = async () =>
    (
      await c
        .post('/api/estimates', {
          vehicle_mode: 'new',
          customer_name: 'Alex',
          registration: 'AB12 CDE',
          make_model: 'VW Golf',
          job_type: 'Front brakes',
          notes: 'Pads worn',
          items: lines,
        })
        .expect(201)
    ).body.id as number;
  return { owner, c, techId: tech.id, createEstimate };
}

describe('estimates without a booking', () => {
  it('creates the customer, vehicle and an unscheduled draft estimate with its lines and total', async () => {
    const { c, createEstimate } = await setup();
    const id = await createEstimate();

    const row = await db()
      .selectFrom('bookings')
      .select(['status', 'technician_id', 'starts_at', 'ends_at', 'estimate_total', 'notes'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    // 90 + 64 = 154 net, +20% VAT
    expect(row).toEqual({ status: 'draft', technician_id: null, starts_at: null, ends_at: null, estimate_total: 184.8, notes: 'Pads worn' });
    expect(await db().selectFrom('job_cards').select('id').where('booking_id', '=', id).execute()).toEqual([]);

    const detail = (await c.get(`/api/estimates/${id}`).expect(200)).body;
    expect(detail.estimate).toMatchObject({ starts_at: null, ends_at: null, technician: null, registration: 'AB12 CDE', full_name: 'Alex' });
    expect(detail.items.map((item: { description: string }) => item.description)).toEqual(['Fit front pads', 'Front pad set']);

    const list = (await c.get('/api/estimates').expect(200)).body.rows;
    expect(list).toMatchObject([{ id, starts_at: null, status: 'draft' }]);
  });

  it('can be raised for a vehicle on file, and refuses a "new" registration already on file', async () => {
    const { c, createEstimate } = await setup();
    const first = await createEstimate();
    const vehicleId = (await db().selectFrom('bookings').select('vehicle_id').where('id', '=', first).executeTakeFirstOrThrow()).vehicle_id;

    const second = await c
      .post('/api/estimates', { vehicle_mode: 'existing', vehicle_id: vehicleId, job_type: 'Service', notes: '', items: lines })
      .expect(201);
    expect(second.body.message).toBe('Estimate created for AB12 CDE.');

    const duplicate = await c
      .post('/api/estimates', { vehicle_mode: 'new', customer_name: 'Sam', registration: 'ab12cde', make_model: 'Ford', job_type: 'Service', items: lines })
      .expect(409);
    expect(duplicate.body.details.vehicleId).toBe(vehicleId);
  });

  it('validates lines and the vehicle, and is limited to the front desk', async () => {
    const { owner, c } = await setup();
    const noLines = await c.post('/api/estimates', { vehicle_mode: 'new', customer_name: 'Alex', registration: 'X1', make_model: 'Mini', job_type: 'MOT', items: [] }).expect(422);
    expect(noLines.body.details.fields.items).toBeTruthy();
    await c.post('/api/estimates', { vehicle_mode: 'existing', vehicle_id: 999999, job_type: 'MOT', items: lines }).expect(422);

    const tech = await addUserToCompany(owner.companyId, 'technician');
    const techClient = await signedInClient(tech.email);
    await techClient.post('/api/estimates', { vehicle_mode: 'new', customer_name: 'Alex', registration: 'X1', make_model: 'Mini', job_type: 'MOT', items: lines }).expect(403);
  });

  it('stays out of the diary, board and job cards until it is booked', async () => {
    const { c, createEstimate } = await setup();
    const id = await createEstimate();

    const board = (await c.get('/api/workshop-board').expect(200)).body.jobs;
    expect(board).toEqual([]);
    const jobCard = await c.get(`/api/job-cards/${id}`).expect(409);
    expect(jobCard.body.details.estimateId).toBe(id);
    await c.post(`/api/job-cards/${id}`).expect(409);
    await c.post(`/api/workshop-board/${id}`, { stage: 'checked_in' }).expect(409);
    await c.get(`/api/bookings/${id}`).expect(409);
    await c.post('/api/invoices', { booking_id: id }).expect(409);
    expect(await db().selectFrom('job_cards').select('id').where('booking_id', '=', id).execute()).toEqual([]);

    // Sending and approving work before it is booked.
    await c.post(`/api/estimates/${id}/workflow`, { action: 'send' }).expect(200);
    const dashboard = (await c.get('/api/dashboard').expect(200)).body;
    const pending = dashboard.groups.find((group: { key: string }) => group.key === 'pending-authorisation');
    expect(pending.jobs).toMatchObject([{ id, starts_at: null }]);
    await c.post(`/api/estimates/${id}/workflow`, { action: 'approve' }).expect(200);

    const search = (await c.get('/api/search?q=AB12').expect(200)).body.rows;
    expect(search).toContainEqual(expect.objectContaining({ type: 'Estimate', id }));
  });

  it('books into the diary: technician, times, confirmed, job card opened', async () => {
    const { c, techId, createEstimate } = await setup();
    const id = await createEstimate();

    const result = await c.post(`/api/estimates/${id}/book`, { technician_id: techId, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T11:00' }).expect(200);
    expect(result.body).toEqual({ id, date: '2026-10-01', message: 'AB12 CDE booked into the diary.' });

    const row = await db()
      .selectFrom('bookings')
      .select(['status', 'technician_id', 'starts_at', 'ends_at', 'workflow_stage'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'confirmed', technician_id: techId, starts_at: '2026-10-01 09:00:00', ends_at: '2026-10-01 11:00:00', workflow_stage: 'awaiting_arrival' });

    const jobCard = (await c.get(`/api/job-cards/${id}`).expect(200)).body;
    expect(jobCard.jobCard.inspections.length).toBeGreaterThan(0);
    const diary = (await c.get('/api/diary?date=2026-10-01').expect(200)).body;
    expect(diary.bookings.map((booking: { id: number }) => booking.id)).toEqual([id]);
    const estimate = (await c.get(`/api/estimates/${id}`).expect(200)).body.estimate;
    expect(estimate).toMatchObject({ starts_at: '2026-10-01 09:00:00', ends_at: '2026-10-01 11:00:00', technician: 'Dan' });

    // Only once.
    await c.post(`/api/estimates/${id}/book`, { technician_id: techId, starts_at: '2026-10-02T09:00', ends_at: '2026-10-02T10:00' }).expect(409);
  });

  it('validates the booking slot and the technician', async () => {
    const { owner, c, techId, createEstimate } = await setup();
    const id = await createEstimate();

    const backwards = await c.post(`/api/estimates/${id}/book`, { technician_id: techId, starts_at: '2026-10-01T11:00', ends_at: '2026-10-01T09:00' }).expect(422);
    expect(backwards.body.details.fields.ends_at).toBeTruthy();

    const other = await createCompanyWithUser('Garage B');
    const otherTech = await db().insertInto('technicians').values({ company_id: other.companyId, name: 'Eve' }).returning('id').executeTakeFirstOrThrow();
    await c.post(`/api/estimates/${id}/book`, { technician_id: otherTech.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00' }).expect(422);

    const leaver = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Old', is_active: false }).returning('id').executeTakeFirstOrThrow();
    await c.post(`/api/estimates/${id}/book`, { technician_id: leaver.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00' }).expect(422);

    expect((await db().selectFrom('bookings').select('starts_at').where('id', '=', id).executeTakeFirstOrThrow()).starts_at).toBeNull();
  });

  it("can't be seen, booked or changed by another company", async () => {
    const { createEstimate } = await setup();
    const id = await createEstimate();
    const other = await createCompanyWithUser('Garage B');
    const otherClient = await signedInClient(other.email);
    const otherTech = await db().insertInto('technicians').values({ company_id: other.companyId, name: 'Eve' }).returning('id').executeTakeFirstOrThrow();

    await otherClient.get(`/api/estimates/${id}`).expect(404);
    await otherClient.post(`/api/estimates/${id}/book`, { technician_id: otherTech.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00' }).expect(404);
    await otherClient.get(`/api/job-cards/${id}`).expect(404);
    expect((await db().selectFrom('bookings').select('starts_at').where('id', '=', id).executeTakeFirstOrThrow()).starts_at).toBeNull();
  });

  it('the database refuses a half-scheduled or non-draft unscheduled booking', async () => {
    const { owner, createEstimate } = await setup();
    const id = await createEstimate();
    await expect(db().updateTable('bookings').set({ status: 'confirmed' }).where('id', '=', id).execute()).rejects.toThrow(/bookings_unscheduled_is_draft/);
    await expect(db().updateTable('bookings').set({ starts_at: '2026-10-01 09:00:00' }).where('id', '=', id).execute()).rejects.toThrow(/bookings_schedule_complete/);
    expect(owner.companyId).toBeGreaterThan(0);
  });
});
