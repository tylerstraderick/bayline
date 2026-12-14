import type { Kysely, Transaction } from 'kysely';
import { isInvoiceIssued } from '../../shared/domain';
import type { Database } from '../db/types';
import { HttpError, notFound } from './http';

type Executor = Kysely<Database> | Transaction<Database>;

/** 409 for an estimate that hasn't been booked into the diary (no technician or times yet). */
export const notBookedYet = (bookingId: number) =>
  new HttpError(409, "This estimate hasn't been booked into the diary yet. Book it from the estimate.", { estimateId: bookingId });

/**
 * Throws 404 if the booking isn't in the company, and 409 if it is an estimate not yet booked: job cards, the
 * workshop board and booking edits only deal with jobs that are in the diary.
 */
export async function assertScheduled(executor: Executor, companyId: number, bookingId: number, entity = 'Booking') {
  const booking = await executor
    .selectFrom('bookings')
    .select('starts_at')
    .where('id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!booking) throw notFound(entity);
  if (!booking.starts_at) throw notBookedYet(bookingId);
}

/** The booking's invoice, if any (one per booking). */
export async function invoiceFor(executor: Executor, companyId: number, bookingId: number) {
  return executor
    .selectFrom('invoices')
    .select(['id', 'status'])
    .where('booking_id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
}

/** Throws 409 if the job has an issued invoice: the work it bills for can no longer change. */
export async function assertNotInvoiced(executor: Executor, companyId: number, bookingId: number, action: string) {
  const invoice = await invoiceFor(executor, companyId, bookingId);
  if (invoice && isInvoiceIssued(invoice.status)) {
    throw new HttpError(409, `This job has already been invoiced, so you can't ${action}.`, { invoiceId: invoice.id });
  }
}

/**
 * Puts a completed booking back into the workshop (job card reopened, or the board card moved back to a working
 * stage). Refused once an invoice has been issued. Returns true if the booking was complete.
 */
export async function reopenBooking(trx: Transaction<Database>, companyId: number, bookingId: number): Promise<boolean> {
  const booking = await trx
    .selectFrom('bookings')
    .select('status')
    .where('id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (booking?.status !== 'complete') return false;
  await assertNotInvoiced(trx, companyId, bookingId, 'reopen it');
  await trx
    .updateTable('bookings')
    .set({ status: 'checked_in', completed_at: null })
    .where('id', '=', bookingId)
    .where('company_id', '=', companyId)
    .execute();
  return true;
}
