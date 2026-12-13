import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { jobProgress } from '../../shared/domain';
import { closeDb, db } from '../db';
import { createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// The estimate -> authorisation -> workshop -> invoice -> payment flow end to end, including going backwards.

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

async function setup() {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
  const bookingId = (
    await c
      .post('/api/bookings/quick', {
        vehicle_mode: 'new', customer_name: 'Alex',
        registration: 'AB12 CDE',
        make_model: 'VW Golf',
        job_type: 'Brakes',
        technician_id: tech.id,
        starts_at: '2026-10-01T09:00',
        ends_at: '2026-10-01T10:30',
      })
      .expect(201)
  ).body.id as number;
  const stock = await db()
    .insertInto('stock_items')
    .values({ company_id: owner.companyId, sku: 'PAD-F-002', name: 'Front Brake Pad Set', quantity: 5, cost_price: 28, sale_price: 64 })
    .returning('id')
    .executeTakeFirstOrThrow();
  const progress = async () => {
    const estimate = (await c.get(`/api/estimates/${bookingId}`).expect(200)).body;
    return jobProgress({
      authorisation_status: estimate.estimate.authorisation_status,
      booking_status: estimate.estimate.status,
      job_status: estimate.jobStatus,
      invoice_status: estimate.invoice?.status ?? null,
    });
  };
  const bookingStatus = async () =>
    db().selectFrom('bookings').select(['status', 'workflow_stage']).where('id', '=', bookingId).executeTakeFirstOrThrow();
  return { c, bookingId, stockId: stock.id, progress, bookingStatus };
}

describe('job lifecycle', () => {
  it('walks every stage, and the estimate reflects each step including payment', async () => {
    const { c, bookingId, stockId, progress } = await setup();
    expect((await progress()).current).toBe('authorisation');

    await c.post(`/api/estimates/${bookingId}/workflow`, { action: 'approve' }).expect(200);
    expect((await progress()).current).toBe('workshop');

    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    await c.post(`/api/job-cards/${bookingId}/parts`, { stock_item_id: stockId, quantity: 1 }).expect(201);
    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    expect((await progress()).current).toBe('invoice');

    // The quick booking has no estimate lines; the draft still opens, carrying the part used on the job.
    const { id: invoiceId } = (await c.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    const draft = (await c.get(`/api/invoices/${invoiceId}`)).body;
    expect(draft.items).toEqual([
      expect.objectContaining({ description: 'Front Brake Pad Set (PAD-F-002)', quantity: 1, unit_price: 64, vat_rate: 20 }),
    ]);
    expect((await progress()).current).toBe('invoice'); // a draft isn't issued yet

    const keptLines = draft.items.map(({ id: _id, ...line }: { id: number }) => line);
    await c
      .put(`/api/invoices/${invoiceId}/lines`, { items: [...keptLines, { description: 'Brake labour', quantity: 1, unit_price: 80, vat_rate: 20 }] })
      .expect(200);
    await c.post(`/api/invoices/${invoiceId}/issue`).expect(200);
    expect((await progress()).current).toBe('payment');

    // Issuing copies the invoice lines back onto the estimate, types and order included.
    const estimate = (await c.get(`/api/estimates/${bookingId}`)).body;
    expect(estimate.items.map(({ item_type, description }: { item_type: string; description: string }) => [item_type, description])).toEqual([
      ['part', 'Front Brake Pad Set (PAD-F-002)'],
      ['labour', 'Brake labour'],
    ]);
    expect(estimate.totals.total).toBe(172.8);
    const booking = await db().selectFrom('bookings').select('estimate_total').where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking.estimate_total).toBe(172.8);

    // Issued: invoice lines and the estimate are locked.
    await c.put(`/api/invoices/${invoiceId}/lines`, { items: [] }).expect(409);
    await c
      .put(`/api/estimates/${bookingId}`, { job_type: 'x', items: [{ item_type: 'labour', description: 'x', quantity: 1, unit_price: 1, vat_rate: 20 }] })
      .expect(409);

    const total = (await c.get(`/api/invoices/${invoiceId}`)).body.invoice.total;
    expect(total).toBe(172.8); // (64 + 80) * 1.2
    await c.post(`/api/invoices/${invoiceId}/payments`, { amount: 100, method: 'card' }).expect(201);
    expect((await progress()).current).toBe('payment');
    await c.post(`/api/invoices/${invoiceId}/payments`, { amount: 72.8, method: 'cash' }).expect(201);
    const final = await progress();
    expect(final.current).toBeNull();
    expect(Object.values(final.done).every(Boolean)).toBe(true);
  });

  it('reopening a completed job from the job card puts the booking back in the workshop', async () => {
    const { c, bookingId, progress, bookingStatus } = await setup();
    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    expect(await bookingStatus()).toEqual({ status: 'complete', workflow_stage: 'ready_collection' });

    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    expect(await bookingStatus()).toEqual({ status: 'checked_in', workflow_stage: 'in_progress' });
    expect((await progress()).done.workshop).toBe(false);
  });

  it('a draft invoice does not block reopening, and can be rebuilt with the extra parts', async () => {
    const { c, bookingId, stockId } = await setup();
    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    const { id: invoiceId } = (await c.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    expect((await c.get(`/api/invoices/${invoiceId}`)).body.items).toHaveLength(0);

    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(200);
    await c.post(`/api/job-cards/${bookingId}/parts`, { stock_item_id: stockId, quantity: 2 }).expect(201);
    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    await c.post(`/api/invoices/${invoiceId}/rebuild`).expect(200);
    const rebuilt = (await c.get(`/api/invoices/${invoiceId}`)).body;
    expect(rebuilt.items).toEqual([expect.objectContaining({ quantity: 2, unit_price: 64 })]);
    expect(rebuilt.invoice.total).toBe(153.6);
  });

  it('cannot reopen a job once its invoice is issued, from the job card or the board', async () => {
    const { c, bookingId, bookingStatus } = await setup();
    await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'complete' }).expect(200);
    const { id: invoiceId } = (await c.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    await c.put(`/api/invoices/${invoiceId}/lines`, { items: [{ description: 'Labour', quantity: 1, unit_price: 50, vat_rate: 20 }] }).expect(200);
    await c.post(`/api/invoices/${invoiceId}/issue`).expect(200);

    const viaJobCard = await c.post(`/api/job-cards/${bookingId}/actions`, { action: 'start' }).expect(409);
    expect(viaJobCard.body.error).toMatch(/already been invoiced/);
    await c.post(`/api/workshop-board/${bookingId}`, { stage: 'in_progress' }).expect(409);
    expect(await bookingStatus()).toEqual({ status: 'complete', workflow_stage: 'ready_collection' });

    // Moving between finished stages is still fine.
    await c.post(`/api/workshop-board/${bookingId}`, { stage: 'collected' }).expect(200);
  });

  it('moving a finished job back on the board reopens it', async () => {
    const { c, bookingId, bookingStatus } = await setup();
    await c.post(`/api/workshop-board/${bookingId}`, { stage: 'ready_collection' }).expect(200);
    expect((await bookingStatus()).status).toBe('complete');
    await c.post(`/api/workshop-board/${bookingId}`, { stage: 'quality_check' }).expect(200);
    expect(await bookingStatus()).toEqual({ status: 'checked_in', workflow_stage: 'quality_check' });
  });
});
