// Formatting helpers. Booking times arrive as wall-clock strings ("2026-10-01 09:30:00") in the garage's
// timezone and must NOT go through Date/timezone conversion; they are parsed field by field instead.

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parts(wallClock: string) {
  const [date, time = '00:00:00'] = wallClock.split(/[ T]/);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return { year, month, day, hour, minute };
}

/** "09:30" */
export function timeOf(wallClock: string): string {
  return wallClock.slice(11, 16);
}

/** Minutes since midnight. */
export function minutesOfDay(wallClock: string): number {
  const { hour, minute } = parts(wallClock);
  return hour * 60 + minute;
}

/** Minutes between two wall-clock values on any dates. */
export function minutesBetween(start: string, end: string): number {
  const toUtc = (value: string) => {
    const p = parts(value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
  return (toUtc(end) - toUtc(start)) / 60000;
}

/** "Thursday, 1 October 2026" from "2026-10-01". */
export function longDate(isoDate: string): string {
  const { year, month, day } = parts(isoDate);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${weekday}, ${day} ${MONTHS_LONG[month - 1]} ${year}`;
}

/** "1 Oct 2026 · 09:30" from a wall-clock value. */
export function shortDateTime(wallClock: string): string {
  const { year, month, day } = parts(wallClock);
  return `${day} ${MONTHS_SHORT[month - 1]} ${year} · ${timeOf(wallClock)}`;
}

/** "2026-10-01T09:30" for <input type="datetime-local">. */
export function toDateTimeLocal(wallClock: string): string {
  return wallClock.slice(0, 16).replace(' ', 'T');
}

/** "YYYY-MM-DD" shifted by whole days. */
export function addDays(isoDate: string, days: number): string {
  const value = new Date(`${isoDate}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** For timestamptz values (ISO strings): "01 Oct 2026" in the viewer's locale/timezone. */
export function addedDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

/** "1 October 2026" for timestamptz ISO strings. */
export function fullDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

const gbp = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "1,234.50" */
export function money(value: number | null | undefined): string {
  return gbp.format(Number(value ?? 0));
}

export function miles(value: number | null | undefined): string {
  return `${new Intl.NumberFormat('en-GB').format(Number(value ?? 0))} miles`;
}

/** "#00042" */
export function bookingRef(id: number): string {
  return `#${String(id).padStart(5, '0')}`;
}

export function initials(name: string | undefined): string {
  return (name ?? 'U').slice(0, 2).toUpperCase();
}

/** "3 Oct 2026" from "2026-10-03". */
export function shortDate(isoDate: string): string {
  const { year, month, day } = parts(isoDate);
  return `${day} ${MONTHS_SHORT[month - 1]} ${year}`;
}

/** "3 Oct" from "2026-10-03". */
export function dayMonth(isoDate: string): string {
  const { month, day } = parts(isoDate);
  return `${day} ${MONTHS_SHORT[month - 1]}`;
}

/** "October 2026" from "2026-10" or "2026-10-03". */
export function monthYear(isoDate: string): string {
  const [year, month] = isoDate.split('-').map(Number);
  return `${MONTHS_LONG[month - 1]} ${year}`;
}

/** "3–5 Oct 2026", "30 Sep – 2 Oct 2026" or "3 Oct 2026" for a single day. */
export function dateSpan(startsOn: string, endsOn: string): string {
  if (startsOn === endsOn) return shortDate(startsOn);
  if (startsOn.slice(0, 7) === endsOn.slice(0, 7)) return `${parts(startsOn).day}–${shortDate(endsOn)}`;
  if (startsOn.slice(0, 4) === endsOn.slice(0, 4)) return `${dayMonth(startsOn)} – ${shortDate(endsOn)}`;
  return `${shortDate(startsOn)} – ${shortDate(endsOn)}`;
}

/** "1.2 MB" */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "8", "7.5" — trims trailing zeros from hours/days. */
export function quantity(value: number): string {
  return String(Math.round(value * 100) / 100);
}
