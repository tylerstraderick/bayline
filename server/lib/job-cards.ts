import type { Kysely, Transaction } from 'kysely';
import { DEFAULT_INSPECTION_ITEMS } from '../../shared/domain';
import { db } from '../db';
import type { Database } from '../db/types';
import { notFound } from './http';
import { notBookedYet } from './job-lifecycle';

type Executor = Kysely<Database> | Transaction<Database>;

/**
 * Returns the job card id for a booking, creating the card (with the default health-check items) if the booking
 * doesn't have one yet. The PHP app only created job cards from the workshop board, so many bookings have none.
 * Throws 404 if the booking isn't in the company, and 409 for an estimate not yet booked into the diary.
 */
export async function ensureJobCard(companyId: number, bookingId: number, executor: Executor = db()): Promise<number> {
  const existing = await findJobCardId(companyId, bookingId, executor);
  if (existing) return existing;

  const booking = await executor
    .selectFrom('bookings')
    .select(['id', 'starts_at'])
    .where('id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!booking) throw notFound('Booking');
  if (!booking.starts_at) throw notBookedYet(bookingId);

  // ON CONFLICT handles two requests racing to create the same card.
  const inserted = await executor
    .insertInto('job_cards')
    .values({ company_id: companyId, booking_id: bookingId })
    .onConflict((oc) => oc.columns(['company_id', 'booking_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!inserted) return (await findJobCardId(companyId, bookingId, executor))!;

  await executor
    .insertInto('inspections')
    .values(DEFAULT_INSPECTION_ITEMS.map((item) => ({ company_id: companyId, job_card_id: inserted.id, item })))
    .execute();
  return inserted.id;
}

export async function findJobCardId(companyId: number, bookingId: number, executor: Executor = db()): Promise<number | null> {
  const row = await executor
    .selectFrom('job_cards')
    .select('id')
    .where('booking_id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return row?.id ?? null;
}
