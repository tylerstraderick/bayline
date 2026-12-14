import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DvlaVehicle } from '../../shared/api';
import { db } from '../db';
import type { Database } from '../db/types';
import { requireCompanyCapacity } from './capacity';
import { dvlaColumns, tryLookupDvla } from './dvla';
import { HttpError, isUniqueViolation } from './http';
import { findVehicleByRegistration } from './lookup';

/**
 * Choosing the vehicle for a new job, shared by the diary's quick booking and "New estimate". Either a vehicle
 * already on file (vehicle_mode "existing"), or a new vehicle for an existing or new customer (vehicle_mode "new").
 * A "new" registration that is already on file is refused with the existing vehicle's id, so the form can offer to
 * use that one instead.
 */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || null);

export const existingVehicleFields = {
  vehicle_mode: z.literal('existing'),
  vehicle_id: z.coerce.number({ message: 'Choose a vehicle.' }).int().positive('Choose a vehicle.'),
};

export const newVehicleFields = {
  vehicle_mode: z.literal('new'),
  registration: z.string().trim().toUpperCase().min(1, 'Enter the registration.').max(16),
  make_model: z.string().trim().min(1, 'Enter the make and model.').max(120),
  mileage: z.coerce.number().int().min(0).max(2_000_000).nullable().optional().catch(null),
  customer_id: z.coerce.number().int().positive().nullable().optional(),
  customer_name: optionalText(120),
  customer_phone: optionalText(40),
  dvla_lookup: z.union([z.boolean(), z.enum(['true', 'false'])]).optional().transform((value) => value === true || value === 'true'),
};

/** Refinement for the "new" branch: an owner must be chosen or named. Use as `.refine(hasOwner, OWNER_REQUIRED)`. */
export const hasOwner = (value: { customer_id?: number | null; customer_name: string | null }) => !!(value.customer_id || value.customer_name);
export const OWNER_REQUIRED = { message: 'Choose the owner, or enter a name for a new customer.', path: ['customer_name'] };

export type VehicleChoice =
  | { vehicle_mode: 'existing'; vehicle_id: number }
  | {
      vehicle_mode: 'new';
      registration: string;
      make_model: string;
      mileage?: number | null;
      customer_id?: number | null;
      customer_name: string | null;
      customer_phone: string | null;
      dvla_lookup?: boolean;
    };

export type CheckedVehicleChoice =
  | { kind: 'existing'; customerId: number; vehicleId: number; registration: string }
  | { kind: 'new'; choice: Extract<VehicleChoice, { vehicle_mode: 'new' }>; dvla: DvlaVehicle | null };

/** Validates the choice against the company before the transaction (422/409 with field errors). */
export async function checkVehicleChoice(companyId: number, input: VehicleChoice): Promise<CheckedVehicleChoice> {
  if (input.vehicle_mode === 'existing') {
    const vehicle = await db()
      .selectFrom('vehicles')
      .select(['id', 'customer_id', 'registration'])
      .where('id', '=', input.vehicle_id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!vehicle) throw new HttpError(422, 'Choose a vehicle.', { fields: { vehicle_id: 'Choose a vehicle.' } });
    return { kind: 'existing', customerId: vehicle.customer_id, vehicleId: vehicle.id, registration: vehicle.registration };
  }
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
  // Looked up in the form: the answer is cached, so this normally costs no extra DVLA call. A failed lookup just
  // means the vehicle is saved without DVLA's details.
  const dvla = input.dvla_lookup ? await tryLookupDvla(input.registration, companyId) : null;
  return { kind: 'new', choice: input, dvla };
}

/** Inside the transaction: returns the customer and vehicle, creating them for a "new" choice. */
export async function applyVehicleChoice(
  trx: Transaction<Database>,
  companyId: number,
  checked: CheckedVehicleChoice,
): Promise<{ customerId: number; vehicleId: number; registration: string }> {
  if (checked.kind === 'existing') return checked;
  const input = checked.choice;
  const customerId =
    input.customer_id ??
    (
      await trx
        .insertInto('customers')
        .values({ company_id: companyId, full_name: input.customer_name!, phone: input.customer_phone })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const { id: vehicleId } = await trx
    .insertInto('vehicles')
    .values({
      company_id: companyId,
      customer_id: customerId,
      registration: input.registration,
      make_model: input.make_model,
      mileage: input.mileage ?? null,
      ...(checked.dvla ? dvlaColumns(checked.dvla) : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
    .catch((error) => {
      // Lost a race with someone registering the same car.
      if (isUniqueViolation(error)) throw new HttpError(409, `${input.registration} is already registered.`);
      throw error;
    });
  return { customerId, vehicleId, registration: input.registration };
}
