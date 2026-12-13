import type { Kysely, Transaction } from 'kysely';
import { isInvoiceIssued } from '../../shared/domain';
import type { Database } from '../db/types';
import { HttpError } from './http';

type Executor = Kysely<Database> | Transaction<Database>;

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
