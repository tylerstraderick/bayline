import type { Kysely, Transaction } from 'kysely';
import type { DocumentData, DocumentType } from '../../shared/api';
import { INVOICE_STATUS_LABELS, humanise, lineTotals } from '../../shared/domain';
import { config } from '../config';
import { db } from '../db';
import type { Database } from '../db/types';
import { notFound } from './http';

// Port of includes/document-data.php: the data behind printed, PDF and emailed estimates and invoices.

const ESTIMATE_VALID_DAYS = 30;

type Executor = Kysely<Database> | Transaction<Database>;

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** "1 October 2026" in the garage's timezone, from a Date/ISO instant or a YYYY-MM-DD date. */
export function longDate(value: Date | string): string {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00Z`) : new Date(value);
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: config().APP_TIMEZONE }).format(date);
}

export function estimateReference(bookingId: number): string {
  return `EST-${String(bookingId).padStart(5, '0')}`;
}

export function documentFilename(document: DocumentData): string {
  return `${document.type}-${document.reference.replace(/[^A-Za-z0-9_-]/g, '-')}.pdf`;
}

/** Pass the transaction when the document must reflect uncommitted changes (e.g. an invoice issued while emailing). */
export async function loadDocument(type: DocumentType, id: number, companyId: number, executor: Executor = db()): Promise<DocumentData> {
  const company = await executor.selectFrom('companies').select('name').where('id', '=', companyId).executeTakeFirstOrThrow();
  return type === 'invoice' ? loadInvoice(executor, id, companyId, company.name) : loadEstimate(executor, id, companyId, company.name);
}

const bookingParties = (executor: Executor, companyId: number) =>
  executor
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .where('b.company_id', '=', companyId);

async function loadEstimate(executor: Executor, bookingId: number, companyId: number, companyName: string): Promise<DocumentData> {
  const row = await bookingParties(executor, companyId)
    .select([
      'b.id',
      'b.job_type',
      'b.notes',
      'b.authorisation_status',
      'b.created_at',
      'c.full_name',
      'c.email',
      'c.phone',
      'v.registration',
      'v.make_model',
      'v.mileage',
    ])
    .where('b.id', '=', bookingId)
    .executeTakeFirst();
  if (!row) throw notFound('Estimate');
  const items = await executor
    .selectFrom('estimate_items')
    .select(['item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
    .where('booking_id', '=', bookingId)
    .where('company_id', '=', companyId)
    .orderBy('sort_order')
    .orderBy('id')
    .execute();
  return {
    type: 'estimate',
    title: 'Estimate',
    id: row.id,
    bookingId: row.id,
    reference: estimateReference(row.id),
    statusLabel: humanise(row.authorisation_status),
    draft: false,
    dateLabel: longDate(row.created_at),
    termsLabel: `Valid for ${ESTIMATE_VALID_DAYS} days`,
    company: { name: companyName },
    customer: { name: row.full_name, email: row.email, phone: row.phone },
    vehicle: { registration: row.registration, make_model: row.make_model, mileage: row.mileage },
    jobType: row.job_type,
    items,
    totals: lineTotals(items),
    paid: null,
    balance: null,
    notes: row.notes,
  };
}

async function loadInvoice(executor: Executor, invoiceId: number, companyId: number, companyName: string): Promise<DocumentData> {
  const row = await bookingParties(executor, companyId)
    .innerJoin('invoices as i', (join) => join.onRef('i.booking_id', '=', 'b.id').onRef('i.company_id', '=', 'b.company_id'))
    .select([
      'i.id',
      'i.invoice_number',
      'i.status',
      'i.subtotal',
      'i.vat_total',
      'i.total',
      'i.issued_at',
      'i.created_at',
      'i.due_at',
      'b.id as booking_id',
      'b.job_type',
      'c.full_name',
      'c.email',
      'c.phone',
      'v.registration',
      'v.make_model',
      'v.mileage',
    ])
    .where('i.id', '=', invoiceId)
    .executeTakeFirst();
  if (!row) throw notFound('Invoice');
  const [items, payments] = await Promise.all([
    executor
      .selectFrom('invoice_items')
      .select(['item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
      .where('invoice_id', '=', invoiceId)
      .where('company_id', '=', companyId)
      .orderBy('sort_order')
      .orderBy('id')
      .execute(),
    executor
      .selectFrom('payments')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('amount'), eb.val(0)).as('paid'))
      .where('invoice_id', '=', invoiceId)
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow(),
  ]);
  const paid = round2(Number(payments.paid));
  const draft = row.status === 'draft';
  return {
    type: 'invoice',
    title: 'Invoice',
    id: row.id,
    bookingId: row.booking_id,
    reference: row.invoice_number,
    statusLabel: INVOICE_STATUS_LABELS[row.status],
    draft,
    dateLabel: longDate(row.issued_at ?? row.created_at),
    termsLabel: row.due_at ? `Due ${longDate(row.due_at)}` : draft ? 'Not yet issued' : '',
    company: { name: companyName },
    customer: { name: row.full_name, email: row.email, phone: row.phone },
    vehicle: { registration: row.registration, make_model: row.make_model, mileage: row.mileage },
    jobType: row.job_type,
    items,
    // Stored totals are what was issued; recomputing could differ by a penny from what the customer was sent.
    totals: { subtotal: row.subtotal, vat: row.vat_total, total: row.total },
    paid,
    balance: round2(Math.max(0, row.total - paid)),
    notes: null,
  };
}
