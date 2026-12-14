import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { DvlaLookupResponse, VehicleDetailResponse, VehicleJourney, VehicleListRow } from '../../shared/api';
import { ROLE_GROUPS } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { requireCompanyCapacity } from '../lib/capacity';
import { dvlaColumns, dvlaRegistration, lookupDvla, tryLookupDvla } from '../lib/dvla';
import { findVehicleByRegistration, lookupVehicles } from '../lib/lookup';
import { todayLocal } from '../lib/time';
import { HttpError, idParam, isForeignKeyViolation, isUniqueViolation, notFound, parseBody } from '../lib/http';

export const vehiclesRouter = Router();

const vehicleSchema = z.object({
  customer_id: z.coerce.number().int().positive('Choose a customer.'),
  registration: z
    .string()
    .trim()
    .toUpperCase()
    .min(1, 'Enter the registration.')
    .max(16, 'Registrations are at most 16 characters.'),
  make_model: z.string().trim().min(1, 'Enter the make and model.').max(120),
  mileage: z.coerce.number().int().min(0).max(2_000_000).nullable().optional().transform((value) => value ?? null),
  // The form looked the registration up with DVLA: save DVLA's details (from the cache) with the vehicle.
  dvla_lookup: z.union([z.boolean(), z.enum(['true', 'false'])]).optional().transform((value) => value === true || value === 'true'),
});

async function assertCustomerInCompany(customerId: number, companyId: number) {
  const found = await db()
    .selectFrom('customers')
    .select('id')
    .where('id', '=', customerId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!found) throw new HttpError(422, 'Choose a customer.', { fields: { customer_id: 'Choose a customer.' } });
}

function duplicateRegistration(error: unknown): never {
  if (isUniqueViolation(error)) {
    throw new HttpError(409, 'A vehicle with this registration already exists.', {
      fields: { registration: 'This registration is already on file.' },
    });
  }
  throw error;
}

vehiclesRouter.get('/', async (req, res) => {
  const rows: VehicleListRow[] = await db()
    .selectFrom('vehicles as v')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
    .select((eb) => [
      'v.id',
      'v.registration',
      'v.make_model',
      'c.id as customer_id',
      'c.full_name as customer',
      eb.fn.coalesce('v.mileage', sql<number>`0`).as('mileage'),
      isoTimestamp('v.created_at').as('created_at'),
      'v.mot_expiry_date',
    ])
    .where('v.company_id', '=', company(req).id)
    .orderBy('v.registration')
    .execute();
  res.json({ rows });
});

/** Vehicle picker search (new booking modal). Must be registered before '/:id'. */
vehiclesRouter.get('/lookup', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  res.json({ rows: await lookupVehicles(company(req).id, q) });
});

/**
 * DVLA lookup for the vehicle forms ("Look up" next to the registration). Nothing is saved here; the form sends
 * dvla_lookup with the vehicle and the server stores DVLA's (cached) answer. Must be registered before '/:id'.
 */
vehiclesRouter.get('/dvla', async (req, res) => {
  const registration = typeof req.query.registration === 'string' ? req.query.registration.slice(0, 20) : '';
  const body: DvlaLookupResponse = { vehicle: await lookupDvla(registration, company(req).id) };
  res.json(body);
});

/** Same registration with different spacing ("AB12CDE" vs "AB12 CDE") is the same car. */
async function assertRegistrationFree(companyId: number, registration: string, exceptId?: number) {
  const duplicate = await findVehicleByRegistration(companyId, registration);
  if (duplicate && duplicate.id !== exceptId) {
    throw new HttpError(409, `${duplicate.registration} is already registered to ${duplicate.customer_name}.`, {
      fields: { registration: `Already registered to ${duplicate.customer_name}.` },
      vehicleId: duplicate.id,
    });
  }
}

vehiclesRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const vehicle = await db()
    .selectFrom('vehicles as v')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
    .select([
      'v.id',
      'v.customer_id',
      'v.registration',
      'v.make_model',
      'v.mileage',
      isoTimestamp('v.created_at').as('created_at'),
      'v.colour',
      'v.year_of_manufacture',
      'v.fuel_type',
      'v.engine_capacity',
      'v.mot_status',
      'v.mot_expiry_date',
      'v.tax_status',
      'v.tax_due_date',
      isoTimestamp('v.dvla_checked_at').as('dvla_checked_at'),
      'c.full_name as customer_name',
    ])
    .where('v.id', '=', id)
    .where('v.company_id', '=', companyId)
    .executeTakeFirst();
  if (!vehicle) throw notFound('Vehicle');

  // Every visit with its estimate -> authorisation -> workshop -> invoice -> payment progress.
  const journeys: VehicleJourney[] = await db()
    .selectFrom('bookings as b')
    .leftJoin('job_cards as j', (join) => join.onRef('j.booking_id', '=', 'b.id').onRef('j.company_id', '=', 'b.company_id'))
    .leftJoin('invoices as i', (join) => join.onRef('i.booking_id', '=', 'b.id').onRef('i.company_id', '=', 'b.company_id'))
    .leftJoin('payments as p', (join) => join.onRef('p.invoice_id', '=', 'i.id').onRef('p.company_id', '=', 'i.company_id'))
    .select((eb) => [
      'b.id',
      'b.starts_at',
      'b.job_type',
      'b.job_category',
      'b.status',
      'b.workflow_stage',
      'b.authorisation_status',
      'b.estimate_total',
      'j.id as job_card_id',
      'j.status as job_status',
      'i.id as invoice_id',
      'i.invoice_number',
      'i.status as invoice_status',
      'i.total as invoice_total',
      eb.fn.coalesce(eb.fn.sum<number>('p.amount'), sql<number>`0`).as('paid_total'),
    ])
    .where('b.vehicle_id', '=', id)
    .where('b.company_id', '=', companyId)
    .groupBy(['b.id', 'j.id', 'i.id'])
    .orderBy('b.starts_at', 'desc')
    .execute();

  const body: VehicleDetailResponse = { vehicle, journeys, today: todayLocal() };
  res.json(body);
});

vehiclesRouter.post('/', async (req, res) => {
  const { dvla_lookup, ...values } = parseBody(vehicleSchema, req);
  const companyId = company(req).id;
  await assertCustomerInCompany(values.customer_id, companyId);
  await assertRegistrationFree(companyId, values.registration);
  await requireCompanyCapacity(companyId, 'vehicle');
  const dvla = dvla_lookup ? await tryLookupDvla(values.registration, companyId) : null;
  const { id } = await db()
    .insertInto('vehicles')
    .values({ ...values, ...(dvla ? dvlaColumns(dvla) : {}), company_id: companyId })
    .returning('id')
    .executeTakeFirstOrThrow()
    .catch(duplicateRegistration);
  await audit(req, 'vehicle.saved', 'vehicle', id);
  res.status(201).json({ id });
});

vehiclesRouter.put('/:id', async (req, res) => {
  const id = idParam(req);
  const { dvla_lookup, ...values } = parseBody(vehicleSchema, req);
  const companyId = company(req).id;
  await assertCustomerInCompany(values.customer_id, companyId);
  await assertRegistrationFree(companyId, values.registration, id);
  const current = await db()
    .selectFrom('vehicles')
    .select('registration')
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!current) throw notFound('Vehicle');
  // DVLA's details belong to a registration: a corrected registration drops the old ones (or replaces them, if the
  // form looked the new one up).
  const registrationChanged = dvlaRegistration(current.registration) !== dvlaRegistration(values.registration);
  const dvla = dvla_lookup ? await tryLookupDvla(values.registration, companyId) : null;
  const dvlaValues = dvla ? dvlaColumns(dvla) : registrationChanged ? dvlaColumns(null) : {};
  const result = await db()
    .updateTable('vehicles')
    .set({ ...values, ...dvlaValues })
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst()
    .catch(duplicateRegistration);
  if (!result.numUpdatedRows) throw notFound('Vehicle');
  await audit(req, 'vehicle.saved', 'vehicle', id);
  res.json({ id });
});

/** "Refresh from DVLA" on the vehicle page: fetches the current record and saves it. */
vehiclesRouter.post('/:id/dvla', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const vehicle = await db()
    .selectFrom('vehicles')
    .select('registration')
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!vehicle) throw notFound('Vehicle');
  const dvla = await lookupDvla(vehicle.registration, companyId);
  if (!dvla) throw new HttpError(404, `DVLA has no record of ${vehicle.registration}. Check the registration is right.`);
  await db().updateTable('vehicles').set(dvlaColumns(dvla)).where('id', '=', id).where('company_id', '=', companyId).execute();
  await audit(req, 'vehicle.dvla_refreshed', 'vehicle', id);
  const body: DvlaLookupResponse = { vehicle: dvla };
  res.json(body);
});

vehiclesRouter.delete('/:id', requireRole(ROLE_GROUPS.ownerOnly), async (req, res) => {
  const id = idParam(req);
  try {
    const result = await db()
      .deleteFrom('vehicles')
      .where('id', '=', id)
      .where('company_id', '=', company(req).id)
      .executeTakeFirst();
    if (!result.numDeletedRows) throw notFound('Vehicle');
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      throw new HttpError(409, 'This record cannot be deleted because it is linked to existing workshop history.');
    }
    throw error;
  }
  await audit(req, 'vehicle.deleted', 'vehicle', id);
  res.status(204).end();
});
