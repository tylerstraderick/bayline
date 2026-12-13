import { describe, expect, it } from 'vitest';
import { dayRange, gridHeight, hourTop, layoutLane } from './diary-layout';

const DATE = '2026-10-01';
const booking = (id: number, start: string, end: string) => ({ id, starts_at: `${DATE} ${start}:00`, ends_at: `${DATE} ${end}:00` });

describe('diary layout', () => {
  it('puts a card exactly on the line of the hour it starts', () => {
    const range = dayRange([], DATE);
    const boxes = layoutLane([booking(1, '09:00', '10:30'), booking(2, '13:15', '14:00')], range, DATE);
    expect(boxes.get(1)!.top).toBe(hourTop(range, 9));
    expect(boxes.get(2)!.top).toBe(hourTop(range, 13) + 18); // 15 min = 18px
    expect(boxes.get(1)!.height).toBe(108 - 2); // 90 min, minus the gap
  });

  it('keeps short bookings at their real length (down to a clickable minimum)', () => {
    const range = dayRange([], DATE);
    const boxes = layoutLane([booking(1, '10:00', '10:30'), booking(2, '11:00', '11:05')], range, DATE);
    expect(boxes.get(1)!.height).toBe(34);
    expect(boxes.get(2)!.height).toBe(22);
  });

  it('places overlapping bookings side by side', () => {
    const range = dayRange([], DATE);
    const boxes = layoutLane(
      [booking(1, '08:00', '09:30'), booking(2, '09:00', '10:30'), booking(3, '09:45', '11:15'), booking(4, '13:00', '14:00')],
      range,
      DATE,
    );
    expect(boxes.get(1)).toMatchObject({ column: 0, columns: 2 });
    expect(boxes.get(2)).toMatchObject({ column: 1, columns: 2 });
    expect(boxes.get(3)).toMatchObject({ column: 0, columns: 2 }); // reuses column 0 once booking 1 has ended
    expect(boxes.get(4)).toMatchObject({ column: 0, columns: 1 });
  });

  it('treats back-to-back bookings as not overlapping', () => {
    const range = dayRange([], DATE);
    const boxes = layoutLane([booking(1, '09:00', '10:00'), booking(2, '10:00', '11:00')], range, DATE);
    expect(boxes.get(1)!.columns).toBe(1);
    expect(boxes.get(2)!.columns).toBe(1);
  });

  it('widens the day to fit early and late bookings', () => {
    const range = dayRange([booking(1, '07:30', '08:30'), booking(2, '17:30', '19:15')], DATE);
    expect(range).toEqual({ startHour: 7, endHour: 20 });
    expect(gridHeight(range)).toBe(13 * 72);
    expect(layoutLane([booking(1, '07:30', '08:30')], range, DATE).get(1)!.top).toBe(36);
  });
});
