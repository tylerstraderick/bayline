import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// Owner money view (GET /api/money): invoiced vs received, what's owed, supplier bills and parts used, by job
// category and cost type. Tests run with APP_TIMEZONE=Europe/London.

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

type Item = { item_type: 'labour' | 'part' | 'other'; quantity: number; unit_price: number; vat_rate: number };

/** One customer's jobs, invoices, payments, parts and a supplier bill, written straight to the database. */
async function seed(companyId: number) {
  const customer = await db().insertInto('customers').values({ company_id: companyId, full_name: 'Alex Brown' }).returning('id').executeTakeFirstOrThrow();
  const vehicle = await db()
    .insertInto('vehicles')
    .values({ company_id: companyId, customer_id: customer.id, registration: 'AB12 CDE', make_model: 'VW Golf' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const job = async (job_type: string, job_category: 'brakes' | 'mot') =>
    (
      await db()
        .insertInto('bookings')
        .values({ company_id: companyId, customer_id: customer.id, vehicle_id: vehicle.id, job_type, job_category, status: 'draft' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const invoice = async (
    bookingId: number,
    number: string,
    status: 'draft' | 'sent' | 'part_paid' | 'paid',
    issuedAt: string | null,
    dueAt: string | null,
    items: Item[],
  ) => {
    const subtotal = items.reduce((total, item) => total + item.quantity * item.unit_price, 0);
    const vat = items.reduce((total, item) => total + (item.quantity * item.unit_price * item.vat_rate) / 100, 0);
    const { id } = await db()
      .insertInto('invoices')
      .values({
        company_id: companyId,
        booking_id: bookingId,
        invoice_number: number,
        status,
        subtotal,
        vat_total: vat,
        total: subtotal + vat,
        issued_at: issuedAt,
        due_at: dueAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('invoice_items')
      .values(items.map((item, index) => ({ ...item, company_id: companyId, invoice_id: id, description: item.item_type, sort_order: index })))
      .execute();
    return id;
  };
  const pay = (invoiceId: number, amount: number, method: 'card' | 'cash', paidAt: string) =>
    db().insertInto('payments').values({ company_id: companyId, invoice_id: invoiceId, amount, method, paid_at: paidAt }).execute();

  const brakes = await job('Front brakes', 'brakes');
  const mot = await job('MOT test', 'mot');
  // 180 net, 36 VAT, 216 total; 100 paid; due 24 March.
  const brakesInvoice = await invoice(brakes, 'INV-1', 'part_paid', '2026-03-10T10:00:00Z', '2026-03-24', [
    { item_type: 'labour', quantity: 2, unit_price: 50, vat_rate: 20 },
    { item_type: 'part', quantity: 1, unit_price: 80, vat_rate: 20 },
  ]);
  await pay(brakesInvoice, 100, 'card', '2026-03-15T12:00:00Z');
  // Issued at 23:30 UTC on 31 March, which is 00:30 on 1 April in London: an April invoice.
  const motInvoice = await invoice(mot, 'INV-2', 'paid', '2026-03-31T23:30:00Z', '2026-04-14', [
    { item_type: 'labour', quantity: 1, unit_price: 45, vat_rate: 0 },
  ]);
  await pay(motInvoice, 45, 'cash', '2026-04-01T08:00:00Z');
  // Drafts aren't money in yet.
  await invoice(await job('Rear brakes', 'brakes'), 'INV-3', 'draft', null, null, [{ item_type: 'other', quantity: 1, unit_price: 999, vat_rate: 20 }]);

  // A stock part used on the brakes job: 1 at a cost of 30.
  const stock = await db().insertInto('stock_items').values({ company_id: companyId, sku: 'PAD-1', name: 'Pads' }).returning('id').executeTakeFirstOrThrow();
  const card = await db().insertInto('job_cards').values({ company_id: companyId, booking_id: brakes }).returning('id').executeTakeFirstOrThrow();
  await db()
    .insertInto('job_parts')
    .values({ company_id: companyId, job_card_id: card.id, stock_item_id: stock.id, quantity: 1, unit_cost: 30, unit_price: 80 })
    .execute();

  // A received supplier bill dated 5 March: parts 2 x 20 and delivery 5, all +20% VAT. Drafts don't count.
  const supplier = await db().insertInto('suppliers').values({ company_id: companyId, name: 'Motor Factors' }).returning('id').executeTakeFirstOrThrow();
  const bill = async (status: 'draft' | 'received', invoice_date: string) => {
    const { id } = await db()
      .insertInto('supplier_invoices')
      .values({ company_id: companyId, supplier_id: supplier.id, status, invoice_number: `B-${status}`, invoice_date, source: 'manual' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db()
      .insertInto('supplier_invoice_lines')
      .values([
        { company_id: companyId, supplier_invoice_id: id, position: 1, line_type: 'part', description: 'Pads', quantity: 2, unit_cost: 20, vat_rate: 20 },
        { company_id: companyId, supplier_invoice_id: id, position: 2, line_type: 'charge', description: 'Delivery', quantity: 1, unit_cost: 5, vat_rate: 20 },
      ])
      .execute();
  };
  await bill('received', '2026-03-05');
  await bill('draft', '2026-03-06');
}

async function ownerWithData() {
  const owner = await createCompanyWithUser('Garage A');
  await seed(owner.companyId);
  // Another garage's money never shows.
  const other = await createCompanyWithUser('Garage B');
  await seed(other.companyId);
  return { owner, c: await signedInClient(owner.email) };
}

describe('owner money view', () => {
  it('reports invoiced against received, what is owed, and money out on parts for the period', async () => {
    const { c } = await ownerWithData();
    const march = (await c.get('/api/money?from=2026-03-01&to=2026-03-31').expect(200)).body;

    expect(march.invoiced).toEqual({ count: 1, net: 180, vat: 36, gross: 216, by_type: { labour: 100, part: 80, other: 0 } });
    expect(march.received).toEqual({ total: 100, count: 1, by_method: { card: 100, cash: 0, bank_transfer: 0, other: 0 } });
    // Owed today: the rest of the brakes invoice, past its due date.
    expect(march.outstanding).toEqual({ total: 116, count: 1, overdue: 116, overdue_count: 1 });
    expect(march.bills).toEqual({ count: 1, net: 45, vat: 9, gross: 54, parts: 40, charges: 5 });
    expect(march.parts_cost).toBe(30);
    expect(march.categories).toEqual([
      { job_category: 'brakes', jobs: 1, labour: 100, parts: 80, other: 0, net: 180, parts_cost: 30, gross_profit: 150, paid: 100 },
    ]);
    expect(march.invoices).toMatchObject([{ invoice_number: 'INV-1', issued_on: '2026-03-10', net: 180, total: 216, paid: 100, balance: 116 }]);
    expect(march.payments).toMatchObject([{ paid_on: '2026-03-15', amount: 100, method: 'card', invoice_number: 'INV-1' }]);
    expect(march.bill_rows).toMatchObject([{ bill_date: '2026-03-05', supplier: 'Motor Factors', parts: 40, charges: 5, net: 45, gross: 54 }]);

    // Dates are the garage's: the MOT invoice issued late on 31 March (UTC) belongs to April.
    const april = (await c.get('/api/money?from=2026-04-01&to=2026-04-30').expect(200)).body;
    expect(april.invoiced).toMatchObject({ count: 1, net: 45, gross: 45 });
    expect(april.received).toMatchObject({ total: 45, by_method: { cash: 45 } });
    expect(april.bills.count).toBe(0);
    expect(april.categories).toMatchObject([{ job_category: 'mot', net: 45, parts_cost: 0, gross_profit: 45, paid: 45 }]);
  });

  it('filters by job category and cost type', async () => {
    const { c } = await ownerWithData();
    const mot = (await c.get('/api/money?from=2026-03-01&to=2026-04-30&category=mot').expect(200)).body;
    expect(mot.invoiced).toMatchObject({ count: 1, net: 45 });
    expect(mot.received.total).toBe(45);
    expect(mot.outstanding.total).toBe(0);
    expect(mot.parts_cost).toBe(0);
    // Supplier bills aren't tied to jobs, so the category doesn't filter them.
    expect(mot.bills.gross).toBe(54);

    const parts = (await c.get('/api/money?from=2026-03-01&to=2026-03-31&cost_type=part').expect(200)).body;
    expect(parts.invoiced).toEqual({ count: 1, net: 80, vat: 16, gross: 96, by_type: { labour: 0, part: 80, other: 0 } });
    expect(parts.bills).toEqual({ count: 1, net: 40, vat: 8, gross: 48, parts: 40, charges: 0 });
    expect(parts.parts_cost).toBe(30);
    expect(parts.categories).toMatchObject([{ job_category: 'brakes', net: 80, parts_cost: 30, gross_profit: 50 }]);
    // Payments aren't split by cost type.
    expect(parts.received.total).toBe(100);

    const labour = (await c.get('/api/money?from=2026-03-01&to=2026-04-30&cost_type=labour').expect(200)).body;
    expect(labour.invoiced).toMatchObject({ count: 2, net: 145 });
    expect(labour.bills.count).toBe(0);
    expect(labour.parts_cost).toBe(0);
    expect(labour.invoices.map((row: { net: number }) => row.net)).toEqual([45, 100]);

    const other = (await c.get('/api/money?from=2026-03-01&to=2026-03-31&cost_type=other').expect(200)).body;
    expect(other.invoiced.count).toBe(0); // no "other" lines on issued invoices
    expect(other.bills).toMatchObject({ count: 1, net: 5, charges: 5, parts: 0 });
  });

  it('is for owners only and checks the period', async () => {
    const { owner, c } = await ownerWithData();
    const manager = await addUserToCompany(owner.companyId, 'manager');
    await (await signedInClient(manager.email)).get('/api/money').expect(403);

    const defaults = (await c.get('/api/money').expect(200)).body;
    expect(defaults.from).toBe(`${defaults.today.slice(0, 7)}-01`);
    expect(defaults.to).toBe(defaults.today);

    await c.get('/api/money?from=2026-04-01&to=2026-03-01').expect(422);
    await c.get('/api/money?from=2023-01-01&to=2026-03-01').expect(422);
    // Unknown filters are ignored rather than failing.
    const loose = (await c.get('/api/money?from=2026-03-01&to=2026-03-31&category=cars&cost_type=wages').expect(200)).body;
    expect(loose).toMatchObject({ category: null, cost_type: null });
  });
});
