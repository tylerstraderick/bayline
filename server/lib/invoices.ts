import { sql, type Transaction } from 'kysely';
import type { Database } from '../db/types';
import { HttpError, notFound } from './http';
import { addDays, todayLocal } from './time';

// Invoice state changes shared by the invoices routes and document emailing.

export const PAYMENT_TERMS_DAYS = 14;

/** Loads and row-locks an invoice for a change; 404 if it isn't this company's. */
export async function lockInvoice(trx: Transaction<Database>, companyId: number, id: number) {
  const invoice = await trx
    .selectFrom('invoices')
    .select(['id', 'booking_id', 'status', 'total'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .forUpdate()
    .executeTakeFirst();
  if (!invoice) throw notFound('Invoice');
  return invoice;
}

export function assertDraft(status: string) {
  if (status !== 'draft') throw new HttpError(409, 'This invoice has been issued, so its lines can no longer be changed.');
}

/**
 * Marks a draft as issued to the customer (due date runs from today), and makes the estimate match what was
 * actually invoiced: its lines are replaced by the invoice's lines, so lines added or changed on the invoice show on
 * the estimate too. The estimate is locked from then on (assertNotInvoiced), so the two can't drift apart again.
 */
export async function issueInvoice(trx: Transaction<Database>, companyId: number, id: number) {
  const issued = await trx
    .updateTable('invoices')
    .set({ status: 'sent', issued_at: sql<Date>`now()`, due_at: addDays(todayLocal(), PAYMENT_TERMS_DAYS) })
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .where('status', '=', 'draft')
    .returning(['booking_id', 'total'])
    .executeTakeFirst();
  if (!issued) return;

  const lines = await trx
    .selectFrom('invoice_items')
    .select(['item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
    .where('invoice_id', '=', id)
    .where('company_id', '=', companyId)
    .orderBy('sort_order')
    .orderBy('id')
    .execute();
  await trx.deleteFrom('estimate_items').where('booking_id', '=', issued.booking_id).where('company_id', '=', companyId).execute();
  if (lines.length) {
    await trx
      .insertInto('estimate_items')
      .values(lines.map((line, index) => ({ ...line, company_id: companyId, booking_id: issued.booking_id, sort_order: index })))
      .execute();
  }
  await trx
    .updateTable('bookings')
    .set({ estimate_total: issued.total })
    .where('id', '=', issued.booking_id)
    .where('company_id', '=', companyId)
    .execute();
}
