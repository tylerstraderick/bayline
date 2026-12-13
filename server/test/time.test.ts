import { describe, expect, it } from 'vitest';
import { addDays, isIsoDate, nowLocal, todayLocal, toWallClock } from '../lib/time';

describe('time helpers', () => {
  it('computes "today" in the garage timezone, not UTC', () => {
    // 23:30 UTC on 1 July is 00:30 on 2 July in London (BST).
    const lateEvening = new Date('2026-07-01T23:30:00Z');
    expect(todayLocal(lateEvening)).toBe('2026-07-02');
    expect(nowLocal(lateEvening)).toBe('2026-07-02 00:30:00');
  });

  it('normalises datetime-local input to wall-clock strings', () => {
    expect(toWallClock('2026-10-01T09:05')).toBe('2026-10-01 09:05:00');
    expect(toWallClock('2026-10-01 09:05:30')).toBe('2026-10-01 09:05:30');
    expect(toWallClock('2026-02-30T09:00')).toBeNull();
    expect(toWallClock('2026-10-01T24:00')).toBeNull();
    expect(toWallClock('nonsense')).toBeNull();
  });

  it('validates and shifts ISO dates', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-29', -1)).toBe('2026-03-28');
  });
});
