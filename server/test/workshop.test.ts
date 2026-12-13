import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

/** A company with an owner, a technician and one quick-booked job. */
async function workshop(name = 'Garage A') {
  const owner = await createCompanyWithUser(name);
  const asOwner = await signedInClient(owner.email);
  const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
  const created = await asOwner
    .post('/api/bookings/quick', {
      vehicle_mode: 'new', customer_name: 'Alex',
      registration: `AB${Math.floor(Math.random() * 90 + 10)} CDE`,
      make_model: 'VW Golf',
      job_type: 'Full service',
      technician_id: tech.id,
      starts_at: '2026-10-01T09:00',
      ends_at: '2026-10-01T10:30',
    })
    .expect(201);
  return { ...owner, asOwner, bookingId: created.body.id as number };
}

async function addStock(companyId: number, quantity: number) {
  return db()
    .insertInto('stock_items')
    .values({ company_id: companyId, sku: `SKU-${Math.random().toString(36).slice(2, 7)}`, name: 'Oil Filter', quantity, cost_price: 4.2, sale_price: 11.5 })
    .returning('id')
    .executeTakeFirstOrThrow();
}

// 1x1 transparent PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

describe('estimates', () => {
  it('replaces every line and keeps the booking total in step', async () => {
    const { asOwner, bookingId } = await workshop();
    await asOwner
      .put(`/api/estimates/${bookingId}`, {
        job_type: 'Full service and brakes',
        notes: 'Customer waiting',
        items: [
          { item_type: 'labour', description: 'Service labour', quantity: 1.5, unit_price: 60, vat_rate: 20 },
          { item_type: 'part', description: 'Brake pads', quantity: 1, unit_price: 45.99, vat_rate: 20 },
        ],
      })
      .expect(200);

    const detail = await asOwner.get(`/api/estimates/${bookingId}`).expect(200);
    expect(detail.body.items.map((item: { description: string }) => item.description)).toEqual(['Service labour', 'Brake pads']);
    // net 90 + 45.99 = 135.99; VAT 27.198 -> 27.20; total 163.19
    expect(detail.body.totals).toEqual({ subtotal: 135.99, vat: 27.2, total: 163.19 });
    const booking = await db().selectFrom('bookings').select(['estimate_total', 'job_type']).where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking).toEqual({ estimate_total: 163.19, job_type: 'Full service and brakes' });
  });

  it('rejects an estimate with no lines', async () => {
    const { asOwner, bookingId } = await workshop();
    const response = await asOwner.put(`/api/estimates/${bookingId}`, { job_type: 'Service', items: [] }).expect(422);
    expect(response.body.details.fields.items).toBeTruthy();
  });

  it('moves from sent to approved, and cannot be sent again once approved', async () => {
    const { asOwner, bookingId } = await workshop();
    await asOwner.post(`/api/estimates/${bookingId}/workflow`, { action: 'send' }).expect(200);
    await asOwner.post(`/api/estimates/${bookingId}/workflow`, { action: 'approve' }).expect(200);
    await asOwner.post(`/api/estimates/${bookingId}/workflow`, { action: 'send' }).expect(409);
    const booking = await db().selectFrom('bookings').select(['authorisation_status', 'authorised_at']).where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking.authorisation_status).toBe('approved');
    expect(booking.authorised_at).toBeInstanceOf(Date);
  });

  it('only front-desk roles can edit or authorise estimates', async () => {
    const { companyId, bookingId } = await workshop();
    const technician = await addUserToCompany(companyId, 'technician');
    const asTech = await signedInClient(technician.email);
    await asTech.get(`/api/estimates/${bookingId}`).expect(200);
    await asTech.post(`/api/estimates/${bookingId}/workflow`, { action: 'approve' }).expect(403);
    await asTech
      .put(`/api/estimates/${bookingId}`, { job_type: 'x', items: [{ item_type: 'labour', description: 'x', quantity: 1, unit_price: 1, vat_rate: 20 }] })
      .expect(403);
  });

  it("can't be read or changed by another company", async () => {
    const { bookingId } = await workshop('Garage A');
    const other = await createCompanyWithUser('Garage B');
    const asOther = await signedInClient(other.email);
    await asOther.get(`/api/estimates/${bookingId}`).expect(404);
    await asOther.post(`/api/estimates/${bookingId}/workflow`, { action: 'approve' }).expect(404);
    await asOther
      .put(`/api/estimates/${bookingId}`, { job_type: 'x', items: [{ item_type: 'labour', description: 'x', quantity: 1, unit_price: 1, vat_rate: 20 }] })
      .expect(404);
    await asOther.get(`/api/job-cards/${bookingId}`).expect(404);
  });
});

describe('job cards', () => {
  it('new bookings get a job card with the default health checks', async () => {
    const { asOwner, bookingId } = await workshop();
    const card = await asOwner.get(`/api/job-cards/${bookingId}`).expect(200);
    expect(card.body.jobCard.status).toBe('not_started');
    expect(card.body.jobCard.inspections.map((check: { item: string }) => check.item)).toEqual([
      'Tyres and pressures',
      'Brakes',
      'Fluid levels',
      'Lights and electrical',
    ]);
  });

  it('opens a job card for older bookings that have none', async () => {
    const { asOwner, bookingId } = await workshop();
    await db().deleteFrom('job_cards').where('booking_id', '=', bookingId).execute();
    expect((await asOwner.get(`/api/job-cards/${bookingId}`).expect(200)).body.jobCard).toBeNull();
    await asOwner.post(`/api/job-cards/${bookingId}`).expect(201);
    await asOwner.post(`/api/job-cards/${bookingId}`).expect(201); // idempotent
    const card = await asOwner.get(`/api/job-cards/${bookingId}`).expect(200);
    expect(card.body.jobCard.inspections).toHaveLength(4);
  });

  it('tracks start, pause and complete with a single running timer', async () => {
    const { asOwner, bookingId } = await workshop();
    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    let card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card).toMatchObject({ status: 'in_progress', running: true });
    const timers = await db().selectFrom('job_timers').select('id').where('job_card_id', '=', card.id).execute();
    expect(timers).toHaveLength(1);

    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'pause' }).expect(200);
    card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card).toMatchObject({ status: 'paused', running: false });

    await asOwner.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card.status).toBe('complete');
    const booking = await db().selectFrom('bookings').select('status').where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking.status).toBe('complete');
  });

  it('viewers can look but not work on the job', async () => {
    const { companyId, bookingId } = await workshop();
    const viewer = await addUserToCompany(companyId, 'viewer');
    const asViewer = await signedInClient(viewer.email);
    const card = await asViewer.get(`/api/job-cards/${bookingId}`).expect(200);
    await asViewer.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(403);
    await asViewer.post(`/api/job-cards/${bookingId}/notes`, { note: 'hello' }).expect(403);
    await asViewer.put(`/api/job-cards/${bookingId}/inspections/${card.body.jobCard.inspections[0].id}`, { result: 'pass' }).expect(403);
  });

  it('records health check results and notes', async () => {
    const { asOwner, bookingId } = await workshop();
    const card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    await asOwner.put(`/api/job-cards/${bookingId}/inspections/${card.inspections[1].id}`, { result: 'advisory' }).expect(200);
    await asOwner.put(`/api/job-cards/${bookingId}/inspections/${card.inspections[1].id}`, { result: 'broken' }).expect(422);
    await asOwner.post(`/api/job-cards/${bookingId}/notes`, { note: 'Pads at 3mm' }).expect(201);
    await asOwner.post(`/api/job-cards/${bookingId}/notes`, { note: '   ' }).expect(422);
    const after = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(after.inspections[1].result).toBe('advisory');
    expect(after.notes).toHaveLength(1);
    expect(after.notes[0]).toMatchObject({ note: 'Pads at 3mm', user_name: 'Garage A User' });
  });

  it("can't update another job card's inspection through this booking", async () => {
    const a = await workshop('Garage A');
    const second = await a.asOwner
      .post('/api/bookings/quick', {
        vehicle_mode: 'new', customer_name: 'Sam',
        registration: 'ZZ99 ZZZ',
        make_model: 'Ford Ka',
        job_type: 'MOT test',
        technician_id: (await db().selectFrom('technicians').select('id').where('company_id', '=', a.companyId).executeTakeFirstOrThrow()).id,
        starts_at: '2026-10-01T11:00',
        ends_at: '2026-10-01T12:00',
      })
      .expect(201);
    const otherCheck = (await a.asOwner.get(`/api/job-cards/${second.body.id}`)).body.jobCard.inspections[0].id;
    await a.asOwner.put(`/api/job-cards/${a.bookingId}/inspections/${otherCheck}`, { result: 'fail' }).expect(404);
  });

  it('takes parts out of stock and refuses more than is available', async () => {
    const { companyId, asOwner, bookingId } = await workshop();
    const item = await addStock(companyId, 3);
    await asOwner.post(`/api/job-cards/${bookingId}/parts`, { stock_item_id: item.id, quantity: 2 }).expect(201);
    const tooMany = await asOwner.post(`/api/job-cards/${bookingId}/parts`, { stock_item_id: item.id, quantity: 2 }).expect(422);
    expect(tooMany.body.details.fields.quantity).toMatch(/Only 1 available/);

    const stock = await db().selectFrom('stock_items').select('quantity').where('id', '=', item.id).executeTakeFirstOrThrow();
    expect(stock.quantity).toBe(1);
    const movements = await db().selectFrom('stock_movements').select(['movement_type', 'quantity', 'booking_id']).execute();
    expect(movements).toEqual([{ movement_type: 'allocation', quantity: -2, booking_id: bookingId }]);
    const card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card.parts).toEqual([expect.objectContaining({ name: 'Oil Filter', quantity: 2 })]);
  });

  it("can't use another company's stock", async () => {
    const { asOwner, bookingId } = await workshop('Garage A');
    const other = await createCompanyWithUser('Garage B');
    const theirs = await addStock(other.companyId, 10);
    await asOwner.post(`/api/job-cards/${bookingId}/parts`, { stock_item_id: theirs.id, quantity: 1 }).expect(422);
    const stock = await db().selectFrom('stock_items').select('quantity').where('id', '=', theirs.id).executeTakeFirstOrThrow();
    expect(stock.quantity).toBe(10);
  });

  it('stores photos privately and serves them only to the same company', async () => {
    const { asOwner, bookingId } = await workshop('Garage A');
    await asOwner.upload(`/api/job-cards/${bookingId}/photos`, 'photo', PNG, 'pads.png', 'image/png', { caption: 'Worn pads' }).expect(201);
    const card = (await asOwner.get(`/api/job-cards/${bookingId}`)).body.jobCard;
    expect(card.photos).toEqual([expect.objectContaining({ caption: 'Worn pads', original_name: 'pads.png' })]);

    const photo = await asOwner.get(`/api/job-photos/${card.photos[0].id}`).expect(200);
    expect(photo.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(photo.body as Buffer, PNG)).toBe(0);

    const other = await createCompanyWithUser('Garage B');
    const asOther = await signedInClient(other.email);
    await asOther.get(`/api/job-photos/${card.photos[0].id}`).expect(404);
  });

  it('rejects files that are not really images, whatever they claim to be', async () => {
    const { asOwner, bookingId } = await workshop();
    const response = await asOwner
      .upload(`/api/job-cards/${bookingId}/photos`, 'photo', Buffer.from('<?php echo "hi"; ?>'), 'evil.png', 'image/png')
      .expect(422);
    expect(response.body.error).toMatch(/JPG, PNG or WebP/);
    expect(await db().selectFrom('job_attachments').select('id').execute()).toHaveLength(0);
  });
});
