// Geometry for the workshop diary grid. Hour labels, gridlines and booking cards all derive from the same
// origin (the top of the first hour) and scale, so a card starting at 09:00 lines up exactly with the 09:00 line.
// (The PHP diary positioned cards from a different origin than the labels, so cards sat ~38 minutes too low.)

import { minutesBetween, minutesOfDay } from './format';

export const HOUR_PX = 72;
const PX_PER_MINUTE = HOUR_PX / 60;
/** Default visible day; widened automatically to include bookings outside it. */
const DEFAULT_START_HOUR = 8;
const DEFAULT_END_HOUR = 18;
/** Gap left between a card and the next hour line, so back-to-back bookings don't touch. */
const CARD_GAP_PX = 2;
/** Smallest card that can still be clicked; shorter bookings are drawn at this height. */
const MIN_CARD_PX = 22;

export interface TimedBooking {
  id: number;
  starts_at: string;
  ends_at: string;
}

export interface DayRange {
  startHour: number;
  endHour: number;
}

export function dayRange(bookings: readonly TimedBooking[], date: string): DayRange {
  let startHour = DEFAULT_START_HOUR;
  let endHour = DEFAULT_END_HOUR;
  for (const booking of bookings) {
    const startsToday = booking.starts_at.startsWith(date);
    const endsToday = booking.ends_at.startsWith(date);
    const start = startsToday ? minutesOfDay(booking.starts_at) : 0;
    const end = endsToday ? minutesOfDay(booking.ends_at) : 24 * 60;
    startHour = Math.min(startHour, Math.floor(start / 60));
    endHour = Math.max(endHour, Math.ceil(end / 60));
  }
  return { startHour, endHour: Math.min(24, endHour) };
}

export function gridHeight(range: DayRange): number {
  return (range.endHour - range.startHour) * HOUR_PX;
}

/** Y position of the line for the start of `hour`. */
export function hourTop(range: DayRange, hour: number): number {
  return (hour - range.startHour) * HOUR_PX;
}

export interface CardBox {
  top: number;
  height: number;
  /** Column within a group of overlapping bookings, and how many columns that group has. */
  column: number;
  columns: number;
}

/**
 * Lays out one technician's bookings for a day. Overlapping bookings are placed side by side instead of on top
 * of each other: each cluster of mutually overlapping bookings is split into the fewest columns needed.
 */
export function layoutLane<T extends TimedBooking>(bookings: readonly T[], range: DayRange, date: string): Map<number, CardBox> {
  const sorted = [...bookings].sort((a, b) => a.starts_at.localeCompare(b.starts_at) || b.ends_at.localeCompare(a.ends_at));
  const boxes = new Map<number, CardBox>();
  const origin = range.startHour * 60;
  const dayEnd = range.endHour * 60;

  let cluster: { id: number; column: number }[] = [];
  let columnEnds: string[] = []; // ends_at of the last booking in each column
  let clusterEnd = '';

  const closeCluster = () => {
    for (const member of cluster) boxes.get(member.id)!.columns = columnEnds.length;
    cluster = [];
    columnEnds = [];
  };

  for (const booking of sorted) {
    if (cluster.length && booking.starts_at >= clusterEnd) closeCluster();
    let column = columnEnds.findIndex((end) => end <= booking.starts_at);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(booking.ends_at);
    } else {
      columnEnds[column] = booking.ends_at;
    }
    clusterEnd = cluster.length ? (booking.ends_at > clusterEnd ? booking.ends_at : clusterEnd) : booking.ends_at;
    cluster.push({ id: booking.id, column });

    // Clip bookings that start before / run past the visible day (e.g. multi-day jobs).
    const start = booking.starts_at.startsWith(date) ? minutesOfDay(booking.starts_at) : 0;
    const end = booking.ends_at.startsWith(date) ? minutesOfDay(booking.ends_at) : start + minutesBetween(booking.starts_at, booking.ends_at);
    const visibleStart = Math.max(start, origin);
    const visibleEnd = Math.min(Math.max(end, visibleStart), dayEnd);
    boxes.set(booking.id, {
      top: Math.round((visibleStart - origin) * PX_PER_MINUTE),
      height: Math.max(MIN_CARD_PX, Math.round((visibleEnd - visibleStart) * PX_PER_MINUTE) - CARD_GAP_PX),
      column,
      columns: 1,
    });
  }
  closeCluster();
  return boxes;
}
