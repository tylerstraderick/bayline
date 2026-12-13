import { sql, type RawBuilder } from 'kysely';

/** Select a timestamptz column as an ISO-8601 UTC string ("2026-10-01T09:30:00Z") for JSON responses. */
export function isoTimestamp(column: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
}

/** Minutes between two timestamp columns, as a number. */
export function minutesBetween(start: string, end: string): RawBuilder<number> {
  return sql<number>`extract(epoch from (${sql.ref(end)} - ${sql.ref(start)})) / 60`;
}
