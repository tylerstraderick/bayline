import { Router } from 'express';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { InvoiceDetailResponse, InvoiceListRow } from '../../shared/api';
import { ESTIMATE_ITEM_TYPES, PAYMENT_METHODS, ROLE_GROUPS, lineTotals, type EstimateItemType } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import type { Database } from '../db/types';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { assertDraft, issueInvoice, lockInvoice } from '../lib/invoices';
import { invoiceFor, notBookedYet } from '../lib/job-lifecycle';
import { todayLocal } from '../lib/time';

// Port of invoices.php, invoice.php, create-invoice.php and record-payment.php.
export const invoicesRouter = Router();

/** VAT applied to parts copied from the job card (stock items have no VAT rate of their own). */
const STANDARD_VAT_RATE = 20;
/** Advisory-lock namespace for invoice numbering (second key is the company id). */
const INVOICE_NUMBER_LOCK = 727002;

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

invoicesRouter.get('/', async (req, res) => {
  const rows: InvoiceListRow[] = await db()
    .selectFrom('invoices as i')
    .innerJoin('bookings as b', (join) => join.onRef('b.id', '=', 'i.booking_id').onRef('b.company_id', '=', 'i.company_id'))
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .leftJoin('payments as p', (join) => join.onRef('p.invoice_id', '=', 'i.id').onRef('p.company_id', '=', 'i.company_id'))
    .select((eb) => [
      'i.id',
      'i.invoice_number',
      'i.status',
      'i.total',
      eb.fn.coalesce(eb.fn.sum<number>('p.amount'), sql<number>`0`).as('paid'),
      'c.full_name',
      'v.registration',
      isoTimestamp('i.created_at').as('created_at'),
    ])
    .where('i.company_id', '=', company(req).id)
    .groupBy(['i.id', 'c.full_name', 'v.registration'])
    .orderBy('i.created_at', 'desc')
    .orderBy('i.id', 'desc')
    .execute();
  res.json({ rows });
});

invoicesRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const invoice = await db()
    .selectFrom('invoices as i')
    .innerJoin('bookings as b', (join) => join.onRef('b.id', '=', 'i.booking_id').onRef('b.company_id', '=', 'i.company_id'))
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .select([
      'i.id',
      'i.invoice_number',
      'i.status',
      'i.subtotal',
      'i.vat_total',
      'i.total',
      'i.due_at',
      isoTimestamp('i.created_at').as('created_at'),
      isoTimestamp('i.issued_at').as('issued_at'),
      'b.id as booking_id',
      'b.status as booking_status',
      'b.authorisation_status',
      'c.id as customer_id',
      'c.full_name',
      'c.email',
      'v.id as vehicle_id',
      'v.registration',
      'v.make_model',
    ])
    .where('i.id', '=', id)
    .where('i.company_id', '=', companyId)
    .executeTakeFirst();
  if (!invoice) throw notFound('Invoice');

  const [items, payments, jobCard] = await Promise.all([
    db()
      .selectFrom('invoice_items')
      .select(['id', 'item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
      .where('invoice_id', '=', id)
      .where('company_id', '=', companyId)
      .orderBy('sort_order')
      .orderBy('id')
      .execute(),
    db()
      .selectFrom('payments')
      .select(['id', 'amount', 'method', 'reference', isoTimestamp('paid_at').as('paid_at')])
      .where('invoice_id', '=', id)
      .where('company_id', '=', companyId)
      .orderBy('paid_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    db()
      .selectFrom('job_cards')
      .select('status')
      .where('booking_id', '=', invoice.booking_id)
      .where('company_id', '=', companyId)
      .executeTakeFirst(),
  ]);
  const paid = round2(payments.reduce((sum, payment) => sum + payment.amount, 0));
  const body: InvoiceDetailResponse = {
    invoice,
    items,
    payments,
    paid,
    balance: round2(Math.max(0, invoice.total - paid)),
    jobStatus: jobCard?.status ?? null,
  };
  res.json(body);
});

const createSchema = z.object({ booking_id: z.coerce.number().int().positive() });

type InvoiceLine = { item_type: EstimateItemType; description: string; quantity: number; unit_price: number; vat_rate: number };

/**
 * Lines a new (or rebuilt) draft starts from: the estimate's lines plus every part recorded on the job card.
 * The draft is shown for review before it is issued, so parts that were already priced on the estimate can be
 * removed there.
 */
async function draftLines(trx: Transaction<Database>, companyId: number, bookingId: number): Promise<InvoiceLine[]> {
  const [estimateLines, parts] = await Promise.all([
    trx
      .selectFrom('estimate_items')
      .select(['item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
      .where('booking_id', '=', bookingId)
      .where('company_id', '=', companyId)
      .orderBy('sort_order')
      .orderBy('id')
      .execute(),
    trx
      .selectFrom('job_parts as p')
      .innerJoin('job_cards as j', (join) => join.onRef('j.id', '=', 'p.job_card_id').onRef('j.company_id', '=', 'p.company_id'))
      .innerJoin('stock_items as s', (join) => join.onRef('s.id', '=', 'p.stock_item_id').onRef('s.company_id', '=', 'p.company_id'))
      .select(['s.name', 's.sku', 'p.quantity', 'p.unit_price'])
      .where('j.booking_id', '=', bookingId)
      .where('p.company_id', '=', companyId)
      .orderBy('p.used_at')
      .orderBy('p.id')
      .execute(),
  ]);
  return [
    ...estimateLines,
    ...parts.map((part) => ({
      item_type: 'part' as const,
      description: `${part.name} (${part.sku})`.slice(0, 255),
      quantity: part.quantity,
      unit_price: part.unit_price,
      vat_rate: STANDARD_VAT_RATE,
    })),
  ];
}

/** Replaces an invoice's lines and keeps its stored totals in step. */
async function writeLines(trx: Transaction<Database>, companyId: number, invoiceId: number, lines: InvoiceLine[]) {
  await trx.deleteFrom('invoice_items').where('invoice_id', '=', invoiceId).where('company_id', '=', companyId).execute();
  if (lines.length) {
    await trx
      .insertInto('invoice_items')
      .values(lines.map((line, index) => ({ ...line, company_id: companyId, invoice_id: invoiceId, sort_order: index })))
      .execute();
  }
  const totals = lineTotals(lines);
  await trx
    .updateTable('invoices')
    .set({ subtotal: totals.subtotal, vat_total: totals.vat, total: totals.total })
    .where('id', '=', invoiceId)
    .where('company_id', '=', companyId)
    .execute();
}


/**
 * Creates the draft invoice for a booking. (PHP create-invoice.php created and issued it in one step, from the
 * estimate only.) One invoice per booking; a booking with no estimate lines or parts gets an empty draft to fill in.
 */
invoicesRouter.post('/', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const { booking_id: bookingId } = parseBody(createSchema, req);
  const companyId = company(req).id;

  const invoiceId = await db()
    .transaction()
    .execute(async (trx) => {
      const booking = await trx
        .selectFrom('bookings')
        .select(['id', 'starts_at'])
        .where('id', '=', bookingId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!booking) throw notFound('Booking');
      if (!booking.starts_at) throw notBookedYet(bookingId);

      const existing = await invoiceFor(trx, companyId, bookingId);
      if (existing) throw new HttpError(409, 'An invoice already exists for this booking.', { invoiceId: existing.id });

      // Numbering matches the PHP app (INV-<year>-<count+1>), serialised per company so two invoices created at
      // the same moment can't get the same number.
      await sql`select pg_advisory_xact_lock(${INVOICE_NUMBER_LOCK}, ${companyId})`.execute(trx);
      const { n } = await trx
        .selectFrom('invoices')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('company_id', '=', companyId)
        .executeTakeFirstOrThrow();
      const invoiceNumber = `INV-${todayLocal().slice(0, 4)}-${String(Number(n) + 1).padStart(5, '0')}`;

      const { id } = await trx
        .insertInto('invoices')
        .values({ company_id: companyId, booking_id: bookingId, invoice_number: invoiceNumber, status: 'draft' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await writeLines(trx, companyId, id, await draftLines(trx, companyId, bookingId));
      await audit(req, 'invoice.created', 'invoice', id, trx);
      return id;
    });
  res.status(201).json({ id: invoiceId });
});

const linesSchema = z.object({
  items: z
    .array(
      z.object({
        description: z.string().trim().min(1, 'Enter a description.').max(255),
        quantity: z.coerce.number().positive('Quantity must be more than zero.').max(99_999),
        unit_price: z.coerce.number().min(0, 'The unit price cannot be negative.').max(9_999_999),
        vat_rate: z.coerce.number().min(0).max(100),
        item_type: z.enum(ESTIMATE_ITEM_TYPES).default('labour'),
      }),
    )
    .max(200),
});

/** Edit a draft invoice's lines. */
invoicesRouter.put('/:id/lines', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const { items } = parseBody(linesSchema, req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      assertDraft((await lockInvoice(trx, companyId, id)).status);
      await writeLines(trx, companyId, id, items);
      await audit(req, 'invoice.updated', 'invoice', id, trx);
    });
  res.json({ id });
});

/** Rebuild a draft from the current estimate and job card (e.g. after the job was reopened and more parts used). */
invoicesRouter.post('/:id/rebuild', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const invoice = await lockInvoice(trx, companyId, id);
      assertDraft(invoice.status);
      await writeLines(trx, companyId, id, await draftLines(trx, companyId, invoice.booking_id));
      await audit(req, 'invoice.rebuilt', 'invoice', id, trx);
    });
  res.json({ id });
});

invoicesRouter.post('/:id/issue', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const invoice = await lockInvoice(trx, companyId, id);
      assertDraft(invoice.status);
      if (invoice.total <= 0) throw new HttpError(422, 'Add at least one charged line before issuing the invoice.');
      await issueInvoice(trx, companyId, id);
      await audit(req, 'invoice.issued', 'invoice', id, trx);
    });
  res.json({ id });
});

const paymentSchema = z.object({
  amount: z.coerce
    .number({ message: 'Enter the amount.' })
    .positive('Enter an amount greater than zero.')
    .transform(round2),
  method: z.enum(PAYMENT_METHODS, { message: 'Choose a payment method.' }),
  reference: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => value || null),
});

/**
 * PHP record-payment.php. Locks the invoice so two payments can't together exceed the balance. Taking a payment
 * against a draft issues it first (its lines are then fixed).
 */
invoicesRouter.post('/:id/payments', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const payment = parseBody(paymentSchema, req);
  const companyId = company(req).id;

  const result = await db()
    .transaction()
    .execute(async (trx) => {
      const invoice = await lockInvoice(trx, companyId, id);
      if (invoice.status === 'void') throw new HttpError(409, 'This invoice has been voided.');
      if (invoice.total <= 0) throw new HttpError(422, 'Add at least one charged line before taking payment.');

      const { paid } = await trx
        .selectFrom('payments')
        .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('amount'), sql<number>`0`).as('paid'))
        .where('invoice_id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirstOrThrow();
      const balance = round2(invoice.total - Number(paid));
      if (payment.amount > balance) {
        throw new HttpError(422, 'The payment is more than the balance due.', {
          fields: { amount: balance > 0 ? `The balance due is GBP ${balance.toFixed(2)}.` : 'This invoice is already paid.' },
        });
      }

      if (invoice.status === 'draft') await issueInvoice(trx, companyId, id);
      await trx
        .insertInto('payments')
        .values({ company_id: companyId, invoice_id: id, ...payment, paid_at: sql<Date>`now()` })
        .execute();
      const status = payment.amount >= balance ? 'paid' : 'part_paid';
      await trx.updateTable('invoices').set({ status }).where('id', '=', id).where('company_id', '=', companyId).execute();
      await audit(req, 'payment.recorded', 'invoice', id, trx);
      return { status, balance: round2(balance - payment.amount) };
    });
  res.status(201).json(result);
});
