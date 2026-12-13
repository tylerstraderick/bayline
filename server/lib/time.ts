import { config } from '../config';

// Booking times are stored as wall-clock values (timestamp without time zone) in the garage's timezone,
// exactly as the PHP app stored DATETIME values. Use these helpers for "today"/"now" instead of SQL now(),
// because the database server (e.g. Supabase) runs in UTC.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_LOCAL_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

function zonedParts(date: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

/** Today's date in APP_TIMEZONE as YYYY-MM-DD. */
export function todayLocal(now = new Date()): string {
  const p = zonedParts(now, config().APP_TIMEZONE);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Current wall-clock time in APP_TIMEZONE as "YYYY-MM-DD HH:MM:SS" (comparable with bookings.starts_at). */
export function nowLocal(now = new Date()): string {
  const p = zonedParts(now, config().APP_TIMEZONE);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Current hour (0-23) in APP_TIMEZONE. */
export function hourLocal(now = new Date()): number {
  return Number(zonedParts(now, config().APP_TIMEZONE).hour);
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Add whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * Normalise an <input type="datetime-local"> value ("2026-10-01T09:00") or a stored wall-clock value
 * ("2026-10-01 09:00:00") to "YYYY-MM-DD HH:MM:SS". Returns null if invalid.
 */
export function toWallClock(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = DATETIME_LOCAL_RE.exec(value.trim());
  if (!match) return null;
  const [, date, hour, minute, second = '00'] = match;
  if (!isIsoDate(date) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  return `${date} ${hour}:${minute}:${second}`;
}
