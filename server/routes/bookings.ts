import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { BookingEditResponse, DiaryResponse, TechnicianOption } from '../../shared/api';
import { BOOKING_STATUSES, PARTS_STATUSES } from '../../shared/domain';
import { company } from '../auth/middleware';
import { db } from '../db';
import { minutesBetween } from '../db/sql';
import { audit } from '../lib/audit';
import { requireCompanyCapacity } from '../lib/capacity';
import { HttpError, idParam, isUniqueViolation, notFound, parseBody } from '../lib/http';
import { ensureJobCard } from '../lib/job-cards';
import { findVehicleByRegistration } from '../lib/lookup';
import { addDays, isIsoDate, todayLocal, toWallClock } from '../lib/time';

export const bookingsRouter = Router();
export const diaryRouter = Router();
export const techniciansRouter = Router();

const wallClock = (label: string) =>
  z.string().transform((value, ctx) => {
    const parsed = toWallClock(value);
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: `Enter a valid ${label} date and time.` });
      return z.NEVER;
    }
    return parsed;
  });

function endsAfterStart<T extends { starts_at: string; ends_at: string }>(schema: z.ZodType<T>) {
  return schema.refine((value) => value.ends_at > value.starts_at, {
    message: 'The end time must be after the start time.',
    path: ['ends_at'],
  });
}

async function assertActiveTechnician(technicianId: number, companyId: number) {
  const tech = await db()
    .selectFrom('technicians')
    .select('id')
    .where('id', '=', technicianId)
    .where('company_id', '=', companyId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!tech) throw new HttpError(422, 'Choose a technician.', { fields: { technician_id: 'Choose a technician.' } });
}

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
    .execute();

  const body: DiaryResponse = { date, today, technicians, bookings };
  res.json(body);
});

// Bookings ----------------------------------------------------------------------

const bookingFields = {
  job_type: z.string().trim().min(1, 'Choose a job type.').max(120),
  technician_id: z.coerce.number().int().positive('Choose a technician.'),
  starts_at: wallClock('start'),
  ends_at: wallClock('end'),
};

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || null);

const quickBookingSchema = endsAfterStart(
  z.discriminatedUnion('vehicle_mode', [
    z.object({
      ...bookingFields,
      vehicle_mode: z.literal('existing'),
      vehicle_id: z.coerce.number({ message: 'Choose a vehicle.' }).int().positive('Choose a vehicle.'),
    }),
    z
      .object({
        ...bookingFields,
        vehicle_mode: z.literal('new'),
        registration: z.string().trim().toUpperCase().min(1, 'Enter the registration.').max(16),
        make_model: z.string().trim().min(1, 'Enter the make and model.').max(120),
        mileage: z.coerce.number().int().min(0).max(2_000_000).nullable().optional().catch(null),
        customer_id: z.coerce.number().int().positive().nullable().optional(),
        customer_name: optionalText(120),
        customer_phone: optionalText(40),
      })
      .refine((value) => value.customer_id || value.customer_name, {
        message: 'Choose the owner, or enter a name for a new customer.',
        path: ['customer_name'],
      }),
  ]),
);

/**
 * Quick booking from the diary modal (PHP create-booking.php). Either books a vehicle already on file
 * (vehicle_mode "existing"), or registers a new vehicle for an existing or new customer (vehicle_mode "new").
 * A "new" registration that is already on file is refused with the existing vehicle's id, so the modal can offer
 * to book that one instead (PHP failed with a generic error; earlier versions of this app silently reused it).
 */
bookingsRouter.post('/quick', async (req, res) => {
  const input = parseBody(quickBookingSchema, req);
  const companyId = company(req).id;
  await assertActiveTechnician(input.technician_id, companyId);

  let existingVehicle: { id: number; customer_id: number; registration: string; customer_name: string } | undefined;
  if (input.vehicle_mode === 'existing') {
    existingVehicle = await db()
      .selectFrom('vehicles as v')
      .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
      .select(['v.id', 'v.customer_id', 'v.registration', 'c.full_name as customer_name'])
      .where('v.id', '=', input.vehicle_id)
      .where('v.company_id', '=', companyId)
      .executeTakeFirst();
    if (!existingVehicle) throw new HttpError(422, 'Choose a vehicle.', { fields: { vehicle_id: 'Choose a vehicle.' } });
  } else {
    const duplicate = await findVehicleByRegistration(companyId, input.registration);
    if (duplicate) {
      throw new HttpError(409, `${duplicate.registration} is already registered to ${duplicate.customer_name}.`, {
        fields: { registration: `Already registered to ${duplicate.customer_name}.` },
        vehicleId: duplicate.id,
      });
    }
    if (input.customer_id) {
      const owner = await db()
        .selectFrom('customers')
        .select('id')
        .where('id', '=', input.customer_id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!owner) throw new HttpError(422, 'Choose the owner again.', { fields: { customer_name: 'Choose the owner again.' } });
    }
    await requireCompanyCapacity(companyId, 'vehicle');
  }

  const bookingId = await db()
    .transaction()
    .execute(async (trx) => {
      let customerId: number;
      let vehicleId: number;
      if (existingVehicle) {
        customerId = existingVehicle.customer_id;
        vehicleId = existingVehicle.id;
      } else if (input.vehicle_mode === 'new') {
        customerId =
          input.customer_id ??
          (
            await trx
              .insertInto('customers')
              .values({ company_id: companyId, full_name: input.customer_name!, phone: input.customer_phone })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id;
        ({ id: vehicleId } = await trx
          .insertInto('vehicles')
          .values({
            company_id: companyId,
            customer_id: customerId,
            registration: input.registration,
            make_model: input.make_model,
            mileage: input.mileage ?? null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
          .catch((error) => {
            // Lost a race with someone registering the same car.
            if (isUniqueViolation(error)) throw new HttpError(409, `${input.registration} is already registered.`);
            throw error;
          }));
      } else {
        throw new Error('unreachable');
      }
      const { id } = await trx
        .insertInto('bookings')
        .values({
          company_id: companyId,
          customer_id: customerId,
          vehicle_id: vehicleId,
          technician_id: input.technician_id,
          job_type: input.job_type,
          starts_at: input.starts_at,
          ends_at: input.ends_at,
          status: 'confirmed',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      // Every booking gets a job card (with the default health checks) so the workshop can start straight away.
      await ensureJobCard(companyId, id, trx);
      await audit(req, 'booking.created', 'booking', id, trx);
      return id;
    });

  const registration = existingVehicle?.registration ?? (input.vehicle_mode === 'new' ? input.registration : '');
  res.status(201).json({ id: bookingId, date: input.starts_at.slice(0, 10), message: `Booking created for ${registration}.` });
});

bookingsRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const booking = await db()
    .selectFrom('bookings')
    .select(['id', 'technician_id', 'job_type', 'starts_at', 'ends_at', 'status', 'estimate_total', 'parts_status', 'notes'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!booking) throw notFound('Booking');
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
    technician_id: z.coerce.number().int().positive('Choose a technician.'),
    job_type: z.string().trim().min(1, 'Enter the job type.').max(120),
    starts_at: wallClock('start'),
    ends_at: wallClock('end'),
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
    .select('technician_id')
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!current) throw notFound('Booking');
  // Keeping an (since deactivated) technician is allowed; reassigning requires an active one.
  if (values.technician_id !== current.technician_id) await assertActiveTechnician(values.technician_id, companyId);
  await db().updateTable('bookings').set(values).where('id', '=', id).where('company_id', '=', companyId).execute();
  await audit(req, 'booking.updated', 'booking', id);
  res.json({ id, date: values.starts_at.slice(0, 10) });
});
