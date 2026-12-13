import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { config } from '../config';
import type { Database } from './types';

// Type parsing is global to the pg driver:
//  * int8 (bigint ids, COUNT(*)) -> number. Ids never approach 2^53.
//  * numeric (money, hours, quantities) -> number, matching the PHP app's float handling.
//  * timestamp WITHOUT time zone (bookings.starts_at/ends_at) -> raw "YYYY-MM-DD HH:MM:SS" wall-clock string.
//    Converting these to Date would shift them by the server's timezone.
//  * date -> raw "YYYY-MM-DD" string for the same reason.
//  * timestamptz stays a Date (serialised to ISO in JSON).
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (value) => Number(value));
pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, (value) => value);
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

let pool: pg.Pool | undefined;
let kysely: Kysely<Database> | undefined;

export function pgPool(): pg.Pool {
  if (!pool) {
    const { DATABASE_URL, DATABASE_SSL, DATABASE_POOL_MAX } = config();
    pool = new pg.Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
      max: DATABASE_POOL_MAX,
    });
  }
  return pool;
}

export function db(): Kysely<Database> {
  if (!kysely) {
    kysely = new Kysely<Database>({ dialect: new PostgresDialect({ pool: pgPool() }) });
  }
  return kysely;
}

export async function closeDb(): Promise<void> {
  if (kysely) await kysely.destroy();
  kysely = undefined;
  pool = undefined;
}
