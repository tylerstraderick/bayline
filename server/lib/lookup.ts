import { sql, type Kysely, type Transaction } from 'kysely';
import type { CustomerLookupResult, VehicleLookupResult } from '../../shared/api';
import { db } from '../db';
import type { Database } from '../db/types';

type Executor = Kysely<Database> | Transaction<Database>;

const LOOKUP_LIMIT = 8;

/** Registrations are compared ignoring spaces and case: "ab12cde" finds "AB12 CDE". */
export function normaliseRegistration(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

/** Escape LIKE wildcards so user input is matched literally. */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** An existing vehicle with this registration (space-insensitive), if any. */
export function findVehicleByRegistration(companyId: number, registration: string, executor: Executor = db()) {
  return executor
    .selectFrom('vehicles as v')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
    .select(['v.id', 'v.customer_id', 'v.registration', 'c.full_name as customer_name'])
    .where('v.company_id', '=', companyId)
    .where(sql<string>`upper(replace(v.registration, ' ', ''))`, '=', normaliseRegistration(registration))
    .executeTakeFirst();
}

/** Vehicle picker search: registration (space-insensitive), make/model, or the owner's name or phone. */
export async function lookupVehicles(companyId: number, query: string): Promise<VehicleLookupResult[]> {
  const term = query.trim();
  if (!term) return [];
  const like = likePattern(term);
  const regLike = likePattern(normaliseRegistration(term));
  return db()
    .selectFrom('vehicles as v')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'v.customer_id').onRef('c.company_id', '=', 'v.company_id'))
    .select([
      'v.id',
      'v.registration',
      'v.make_model',
      'v.mileage',
      'c.id as customer_id',
      'c.full_name as customer_name',
      'c.phone as customer_phone',
    ])
    .where('v.company_id', '=', companyId)
    .where((eb) =>
      eb.or([
        eb(sql<string>`upper(replace(v.registration, ' ', ''))`, 'like', regLike),
        eb('v.make_model', 'ilike', like),
        eb('c.full_name', 'ilike', like),
        eb('c.phone', 'ilike', like),
      ]),
    )
    // Registration matches first (exact, then prefix), then by registration.
    .orderBy(sql`upper(replace(v.registration, ' ', '')) = ${normaliseRegistration(term)}`, 'desc')
    .orderBy(sql`upper(replace(v.registration, ' ', '')) like ${`${normaliseRegistration(term).replace(/[\\%_]/g, '\\$&')}%`}`, 'desc')
    .orderBy('v.registration')
    .limit(LOOKUP_LIMIT)
    .execute();
}

/** Customer picker search: name, phone or email. */
export async function lookupCustomers(companyId: number, query: string): Promise<CustomerLookupResult[]> {
  const term = query.trim();
  if (!term) return [];
  const like = likePattern(term);
  return db()
    .selectFrom('customers as c')
    .leftJoin('vehicles as v', (join) => join.onRef('v.customer_id', '=', 'c.id').onRef('v.company_id', '=', 'c.company_id'))
    .select((eb) => ['c.id', 'c.full_name', 'c.phone', 'c.email', eb.fn.count<number>('v.id').as('vehicles')])
    .where('c.company_id', '=', companyId)
    .where((eb) => eb.or([eb('c.full_name', 'ilike', like), eb('c.phone', 'ilike', like), eb('c.email', 'ilike', like)]))
    .groupBy('c.id')
    .orderBy('c.full_name')
    .limit(LOOKUP_LIMIT)
    .execute();
}
