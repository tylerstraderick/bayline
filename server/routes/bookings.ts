import { Router } from 'express';
import { sql, type NotNull } from 'kysely';
import { z } from 'zod';
import type { BookingEditResponse, DiaryResponse, TechnicianOption } from '../../shared/api';
import { BOOKING_STATUSES, JOB_CATEGORIES, PARTS_STATUSES, jobCategoryFor } from '../../shared/domain';
import { company } from '../auth/middleware';
import { db } from '../db';
import { minutesBetween } from '../db/sql';
import { audit } from '../lib/audit';
import { assertActiveTechnician, endsAfterStart, slotFields } from '../lib/booking-slot';
import { idParam, notFound, parseBody } from '../lib/http';
import { ensureJobCard } from '../lib/job-cards';
import { notBookedYet } from '../lib/job-lifecycle';
import { addDays, isIsoDate, todayLocal } from '../lib/time';
import { applyVehicleChoice, checkVehicleChoice, existingVehicleFields, hasOwner, newVehicleFields, OWNER_REQUIRED } from '../lib/vehicle-choice';

export const bookingsRouter = Router();
export const diaryRouter = Router();
export const techniciansRouter = Router();

// Technicians -------------------------------------------------------------------

techniciansRouter.get('/options', async (req, res) => {
  const rows: TechnicianOption[] = await db()
    .selectFrom('technicians')
    .select(['id', 'name'])
    .where('company_id', '=', company(req).id)
    .where('is_active', '=', true)
    .orderBy('name')
    .execute();
  res.json({ rows });
});

// Diary (PHP index.php) ---------------------------------------------------------

diaryRouter.get('/', async (req, res) => {
  const today = todayLocal();
  const date = isIsoDate(req.query.date) ? req.query.date : today;
  const dayStart = `${date} 00:00:00`;
  const dayEnd = `${addDays(date, 1)} 00:00:00`;
  const companyId = company(req).id;

  const technicians = await db()
    .selectFrom('technicians as t')
    .leftJoin('bookings as b', (join) =>
      join
        .onRef('b.technician_id', '=', 't.id')
        .onRef('b.company_id', '=', 't.company_id')
        .on('b.starts_at', '>=', dayStart)
        .on('b.starts_at', '<', dayEnd)
        .on('b.status', '<>', 'cancelled'),
    )
    .select((eb) => [
      't.id',
      't.name',
      't.daily_hours',
      eb.fn.coalesce(sql<number>`sum(${minutesBetween('b.starts_at', 'b.ends_at')}) / 60`, sql<number>`0`).as('booked_hours'),
      eb
        .selectFrom('team_absences as a')
        .select('a.absence_type')
        .whereRef('a.company_id', '=', 't.company_id')
        .whereRef('a.technician_id', '=', 't.id')
        .where('a.status', 'in', ['approved', 'recorded'])
        .where('a.starts_on', '<=', date)
        .where('a.ends_on', '>=', date)
        .orderBy('a.absence_type', 'desc')
        .limit(1)
        .as('absence'),
    ])
    .where('t.company_id', '=', companyId)
    .where('t.is_active', '=', true)
    .groupBy(['t.id', 't.name', 't.daily_hours'])
    .orderBy('t.name')
    .execute();

  const bookings = await db()
    .selectFrom('bookings as b')
    .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 'b.technician_id').onRef('t.company_id', '=', 'b.company_id'))
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .select([
      'b.id',
      'b.job_type',
      'b.job_category',
      'b.starts_at',
      'b.ends_at',
      'b.status',
      'b.workflow_stage',
      'b.estimate_total',
      'b.parts_status',
      'b.notes',
      't.id as technician_id',
      't.name as technician_name',
      'c.full_name',
      'c.email',
      'c.phone',
      'v.registration',
      'v.make_model',
      'v.mileage',
    ])
    .where('b.company_id', '=', companyId)
    .where('b.starts_at', '>=', dayStart)
    .where('b.starts_at', '<', dayEnd)
    .where('b.status', '<>', 'cancelled')
    .orderBy('b.starts_at')
    // The date range already excludes unscheduled estimates (no starts_at).
    .$narrowType<{ starts_at: NotNull; ends_at: NotNull; technician_id: NotNull }>()
    .execute();

  const body: DiaryResponse = { date, today, technicians, bookings };
  res.json(body);
});

// Bookings ----------------------------------------------------------------------

const jobType = z.string().trim().min(1, 'Choose a job type.').max(120);
const jobCategory = z.enum(JOB_CATEGORIES, { message: 'Choose the kind of job.' }).optional();

const quickBookingSchema = endsAfterStart(
  z.discriminatedUnion('vehicle_mode', [
    z.object({ ...slotFields, job_type: jobType, job_category: jobCategory, ...existingVehicleFields }),
    z.object({ ...slotFields, job_type: jobType, job_category: jobCategory, ...newVehicleFields }).refine(hasOwner, OWNER_REQUIRED),
  ]),
);

/**
 * Quick booking from the diary modal (PHP create-booking.php). Either books a vehicle already on file, or registers
 * a new vehicle for an existing or new customer (see server/lib/vehicle-choice.ts).
 */
bookingsRouter.post('/quick', async (req, res) => {
  const input = parseBody(quickBookingSchema, req);
  const companyId = company(req).id;
  await assertActiveTechnician(input.technician_id, companyId);
  const checked = await checkVehicleChoice(companyId, input);

  const { id: bookingId, registration } = await db()
    .transaction()
    .execute(async (trx) => {
      const { customerId, vehicleId, registration } = await applyVehicleChoice(trx, companyId, checked);
      const { id } = await trx
        .insertInto('bookings')
        .values({
          company_id: companyId,
          customer_id: customerId,
          vehicle_id: vehicleId,
          technician_id: input.technician_id,
          job_type: input.job_type,
          job_category: jobCategoryFor(input.job_category, input.job_type),
          starts_at: input.starts_at,
          ends_at: input.ends_at,
          status: 'confirmed',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Every booking gets a job card (with the default health checks) so the workshop can start straight away.
      await ensureJobCard(companyId, id, trx);
      await audit(req, 'booking.created', 'booking', id, trx);
      return { id, registration };
    });

  res.status(201).json({ id: bookingId, date: input.starts_at.slice(0, 10), message: `Booking created for ${registration}.` });
});

function isScheduled<T extends { technician_id: number | null; starts_at: string | null; ends_at: string | null }>(
  booking: T,
): booking is T & { technician_id: number; starts_at: string; ends_at: string } {
  return booking.technician_id !== null && booking.starts_at !== null && booking.ends_at !== null;
}

bookingsRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const booking = await db()
    .selectFrom('bookings')
    .select(['id', 'technician_id', 'job_type', 'job_category', 'starts_at', 'ends_at', 'status', 'estimate_total', 'parts_status', 'notes'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!booking) throw notFound('Booking');
  if (!isScheduled(booking)) throw notBookedYet(id);
  const technicians = await db()
    .selectFrom('technicians')
    .select(['id', 'name'])
    .where('company_id', '=', companyId)
    .where((eb) => eb.or([eb('is_active', '=', true), eb('id', '=', booking.technician_id)]))
    .orderBy('name')
    .execute();
  const body: BookingEditResponse = { booking, technicians };
  res.json(body);
});

const bookingUpdateSchema = endsAfterStart(
  z.object({
    ...slotFields,
    job_type: z.string().trim().min(1, 'Enter the job type.').max(120),
    /** Left out: unchanged. */
    job_category: jobCategory,
    status: z.enum(BOOKING_STATUSES),
    estimate_total: z.coerce.number().min(0).max(9_999_999_999.99).default(0),
    parts_status: z.enum(PARTS_STATUSES),
    notes: z
      .string()
      .trim()
      .max(10_000)
      .nullable()
      .optional()
      .transform((value) => value || null),
  }),
);

/** PHP booking-form.php POST. */
bookingsRouter.put('/:id', async (req, res) => {
  const id = idParam(req);
  const values = parseBody(bookingUpdateSchema, req);
  const companyId = company(req).id;
  const current = await db()
    .selectFrom('bookings')
    .select(['technician_id', 'starts_at'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!current) throw notFound('Booking');
  // Booking an estimate also opens its job card, so it goes through POST /api/estimates/:id/book.
  if (!current.starts_at) throw notBookedYet(id);
  // Keeping an (since deactivated) technician is allowed; reassigning requires an active one.
  if (values.technician_id !== current.technician_id) await assertActiveTechnician(values.technician_id, companyId);
  await db().updateTable('bookings').set(values).where('id', '=', id).where('company_id', '=', companyId).execute();
  await audit(req, 'booking.updated', 'booking', id);
  res.json({ id, date: values.starts_at.slice(0, 10) });
});
