import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config, resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

const outbox = () => path.join(config().STORAGE_DIR, 'outbox');

beforeEach(async () => {
  await resetDatabase();
  await rm(outbox(), { recursive: true, force: true });
});

afterAll(async () => {
  await closeDb();
});

const LINES = [
  { item_type: 'labour', description: 'Service labour', quantity: 1.5, unit_price: 60, vat_rate: 20 },
  { item_type: 'part', description: 'Oil filter', quantity: 1, unit_price: 11.5, vat_rate: 20 },
];

async function setup(customerEmail: string | null = 'alex@example.com') {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
  const bookingId = (
    await c
      .post('/api/bookings/quick', {
        job_type: 'Full service',
        technician_id: tech.id,
        starts_at: '2026-10-01T09:00',
        ends_at: '2026-10-01T10:30',
        vehicle_mode: 'new',
        registration: 'AB12 CDE',
        make_model: 'VW Golf',
        customer_name: 'Alex Johnson',
      })
      .expect(201)
  ).body.id as number;
  await db().updateTable('customers').set({ email: customerEmail }).where('company_id', '=', owner.companyId).execute();
  await c.put(`/api/estimates/${bookingId}`, { job_type: 'Full service', items: LINES }).expect(200);
  return { ...owner, c, bookingId };
}

/** Number of pages in a pdfkit PDF (page objects are written uncompressed). */
const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;

async function outboxMessages() {
  const files = await readdir(outbox()).catch(() => []);
  return Promise.all(files.map((file) => readFile(path.join(outbox(), file), 'utf8')));
}

describe('documents', () => {
  it('returns the document data for an estimate', async () => {
    const { c, bookingId } = await setup();
    const { body } = await c.get(`/api/documents/estimate/${bookingId}`).expect(200);
    expect(body.document).toMatchObject({
      type: 'estimate',
      reference: `EST-${String(bookingId).padStart(5, '0')}`,
      customer: { name: 'Alex Johnson', email: 'alex@example.com' },
      vehicle: { registration: 'AB12 CDE', make_model: 'VW Golf' },
      totals: { subtotal: 101.5, vat: 20.3, total: 121.8 },
      termsLabel: 'Valid for 30 days',
    });
    expect(body.document.items).toHaveLength(2);
    expect(body.email.to).toBe('alex@example.com');
    expect(body.sendEffect).toMatch(/marks the estimate as sent/);
    expect(body.mailEnabled).toBe(true);
  });

  it('renders a PDF, splitting long documents over several pages', async () => {
    const { c, bookingId } = await setup();
    const short = await c.get(`/api/documents/estimate/${bookingId}/pdf?download=1`).buffer(true).expect(200);
    expect(short.headers['content-type']).toBe('application/pdf');
    expect(short.headers['content-disposition']).toBe(`attachment; filename="estimate-EST-${String(bookingId).padStart(5, '0')}.pdf"`);
    expect((short.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect(pageCount(short.body)).toBe(1);

    const many = Array.from({ length: 60 }, (_, index) => ({ ...LINES[1], description: `Part ${index + 1}` }));
    await c.put(`/api/estimates/${bookingId}`, { job_type: 'Big job', items: many }).expect(200);
    const long = await c.get(`/api/documents/estimate/${bookingId}/pdf`).buffer(true).expect(200);
    expect(long.headers['content-disposition']).toMatch(/^inline;/);
    expect(pageCount(long.body)).toBeGreaterThanOrEqual(2); // the PHP version stopped after 15 lines
  });

  it('is company-scoped', async () => {
    const { bookingId } = await setup();
    const other = await createCompanyWithUser('Garage B');
    const asOther = await signedInClient(other.email);
    await asOther.get(`/api/documents/estimate/${bookingId}`).expect(404);
    await asOther.get(`/api/documents/estimate/${bookingId}/pdf`).expect(404);
    await asOther.post(`/api/documents/estimate/${bookingId}/email`, { to: 'x@example.com', subject: 's', message: 'm' }).expect(404);
    await asOther.get(`/api/documents/memo/${bookingId}`).expect(404);
  });

  it('emails an estimate with the PDF attached, marks it sent and logs it', async () => {
    const { c, bookingId } = await setup();
    const sent = await c
      .post(`/api/documents/estimate/${bookingId}/email`, { to: 'alex@example.com', subject: 'Your estimate', message: 'Hello Alex' })
      .expect(201);
    expect(sent.body.message).toBe('Estimate emailed to alex@example.com.');

    const [message] = await outboxMessages();
    expect(message).toContain('To: alex@example.com');
    expect(message).toContain('Subject: Your estimate');
    expect(message).toContain('Hello Alex');
    expect(message).toMatch(/Content-Type: application\/pdf; name=estimate-EST-\d+\.pdf/);

    const booking = await db().selectFrom('bookings').select('authorisation_status').where('id', '=', bookingId).executeTakeFirstOrThrow();
    expect(booking.authorisation_status).toBe('sent');
    const { body } = await c.get(`/api/documents/estimate/${bookingId}`);
    expect(body.emails).toEqual([expect.objectContaining({ recipient: 'alex@example.com', status: 'sent', sent_by: 'Garage A User' })]);
    expect(body.sendEffect).toBeNull();
  });

  it('emailing a draft invoice issues it; a draft with no charge cannot be sent', async () => {
    const { c, bookingId } = await setup();
    const { id: invoiceId } = (await c.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    const before = (await c.get(`/api/documents/invoice/${invoiceId}`)).body;
    expect(before.document).toMatchObject({ draft: true, termsLabel: 'Not yet issued' });
    expect(before.sendEffect).toMatch(/issues the invoice/);

    await c.post(`/api/documents/invoice/${invoiceId}/email`, { to: 'alex@example.com', subject: 'Invoice', message: 'Hi' }).expect(201);
    const invoice = await db().selectFrom('invoices').select(['status', 'due_at']).where('id', '=', invoiceId).executeTakeFirstOrThrow();
    expect(invoice.status).toBe('sent');
    expect(invoice.due_at).not.toBeNull();
    const after = (await c.get(`/api/documents/invoice/${invoiceId}`)).body.document;
    expect(after).toMatchObject({ draft: false, statusLabel: 'Issued', balance: 121.8 });

    const empty = await setup();
    await db().deleteFrom('estimate_items').where('booking_id', '=', empty.bookingId).execute();
    const { id: emptyInvoice } = (await empty.c.post('/api/invoices', { booking_id: empty.bookingId }).expect(201)).body;
    await empty.c.post(`/api/documents/invoice/${emptyInvoice}/email`, { to: 'alex@example.com', subject: 'Invoice', message: 'Hi' }).expect(422);
    expect((await db().selectFrom('invoices').select('status').where('id', '=', emptyInvoice).executeTakeFirstOrThrow()).status).toBe('draft');
  });

  it('a failed send changes nothing and is logged', async () => {
    const { c, bookingId } = await setup();
    const { id: invoiceId } = (await c.post('/api/invoices', { booking_id: bookingId }).expect(201)).body;
    process.env.MAIL_TRANSPORT = 'none';
    resetConfigForTests();
    try {
      const response = await c
        .post(`/api/documents/invoice/${invoiceId}/email`, { to: 'alex@example.com', subject: 'Invoice', message: 'Hi' })
        .expect(503);
      expect(response.body.error).toMatch(/Email is not set up/);
    } finally {
      process.env.MAIL_TRANSPORT = 'file';
      resetConfigForTests();
    }
    expect((await db().selectFrom('invoices').select('status').where('id', '=', invoiceId).executeTakeFirstOrThrow()).status).toBe('draft');
    const log = await db().selectFrom('document_emails').select(['status', 'error_message']).execute();
    expect(log).toEqual([{ status: 'failed', error_message: expect.stringMatching(/Email is not set up/) }]);
    expect(await outboxMessages()).toHaveLength(0);
  });

  it('validates the recipient, and only front-desk roles can send', async () => {
    const { c, companyId, bookingId } = await setup(null);
    expect((await c.get(`/api/documents/estimate/${bookingId}`)).body.email.to).toBe('');
    const bad = await c.post(`/api/documents/estimate/${bookingId}/email`, { to: 'not-an-email', subject: 's', message: 'm' }).expect(422);
    expect(bad.body.details.fields.to).toBeTruthy();

    const technician = await addUserToCompany(companyId, 'technician');
    const asTech = await signedInClient(technician.email);
    await asTech.get(`/api/documents/estimate/${bookingId}/pdf`).expect(200);
    await asTech.post(`/api/documents/estimate/${bookingId}/email`, { to: 'alex@example.com', subject: 's', message: 'm' }).expect(403);
  });
});
