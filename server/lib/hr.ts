import type { AbsenceEvent, ActiveCompany, HolidaySummary, SicknessSummary } from '../../shared/api';
import { isoWeekday, shiftHours, type AbsenceType, type TechnicianColour, type WorkPattern } from '../../shared/domain';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { addDays } from './time';

// HR calculations: holiday years, and how much working time an absence takes.

/** A day counts against holiday/sickness only if the employee would normally work it. */
export interface WorkingPattern {
  work_pattern: WorkPattern;
  daily_hours: number;
  /** ISO weekday -> paid hours, from employee_fixed_hours. */
  fixed: Map<number, number>;
}

export async function loadWorkingPatterns(companyId: number, technicianIds: number[]): Promise<Map<number, WorkingPattern>> {
  const patterns = new Map<number, WorkingPattern>();
  if (!technicianIds.length) return patterns;
  const technicians = await db()
    .selectFrom('technicians')
    .select(['id', 'work_pattern', 'daily_hours'])
    .where('company_id', '=', companyId)
    .where('id', 'in', technicianIds)
    .execute();
  for (const t of technicians) patterns.set(t.id, { work_pattern: t.work_pattern, daily_hours: Number(t.daily_hours), fixed: new Map() });
  const hours = await db()
    .selectFrom('employee_fixed_hours')
    .select(['technician_id', 'weekday', 'starts_at', 'ends_at', 'break_minutes'])
    .where('company_id', '=', companyId)
    .where('technician_id', 'in', technicianIds)
    .execute();
  for (const h of hours) patterns.get(h.technician_id)?.fixed.set(h.weekday, shiftHours(h.starts_at, h.ends_at, h.break_minutes));
  return patterns;
}

/**
 * Working days and hours an absence covers, inclusive. Fixed-hours staff count the weekdays in their working
 * hours; rota staff (whose shifts often aren't planned yet when leave is booked) and anyone without working
 * hours count Monday to Friday at their daily hours. Bank holidays are not excluded.
 */
export function absenceCost(pattern: WorkingPattern | undefined, startsOn: string, endsOn: string): { days: number; hours: number } {
  let days = 0;
  let hours = 0;
  const useFixed = pattern?.work_pattern === 'fixed' && pattern.fixed.size > 0;
  for (let date = startsOn; date <= endsOn; date = addDays(date, 1)) {
    const weekday = isoWeekday(date);
    if (useFixed) {
      const worked = pattern.fixed.get(weekday);
      if (worked === undefined) continue;
      days += 1;
      hours += worked;
    } else if (weekday <= 5) {
      days += 1;
      hours += pattern?.daily_hours ?? 8;
    }
  }
  return { days, hours: Math.round(hours * 100) / 100 };
}

/**
 * The holiday year containing `today` (PHP holiday_year_bounds()). A start day past the end of a short month
 * (e.g. 31 February) uses the month's last day; PHP rolled it into the next month.
 */
export function holidayYearBounds(company: Pick<ActiveCompany, 'holiday_year_start_month' | 'holiday_year_start_day'>, today: string) {
  const month = company.holiday_year_start_month;
  const startFor = (year: number) => {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(company.holiday_year_start_day, lastDay)).padStart(2, '0')}`;
  };
  const year = Number(today.slice(0, 4));
  const start = today < startFor(year) ? startFor(year - 1) : startFor(year);
  return { start, end: addDays(startFor(Number(start.slice(0, 4)) + 1), -1) };
}

const clip = (startsOn: string, endsOn: string, from: string, to: string) => ({
  startsOn: startsOn < from ? from : startsOn,
  endsOn: endsOn > to ? to : endsOn,
});

async function absencesBetween(companyId: number, technicianId: number, type: AbsenceType, from: string, to: string) {
  return db()
    .selectFrom('team_absences')
    .select(['starts_on', 'ends_on', 'status'])
    .where('company_id', '=', companyId)
    .where('technician_id', '=', technicianId)
    .where('absence_type', '=', type)
    .where('status', '<>', 'cancelled')
    .where('starts_on', '<=', to)
    .where('ends_on', '>=', from)
    .execute();
}

/** Holiday used and left this holiday year, in the company's unit (days or hours). */
export async function holidaySummary(
  company: ActiveCompany,
  technicianId: number,
  entitlement: number,
  pattern: WorkingPattern | undefined,
  today: string,
): Promise<HolidaySummary> {
  const year = holidayYearBounds(company, today);
  const unit = company.holiday_unit;
  let approved = 0;
  let pending = 0;
  for (const absence of await absencesBetween(company.id, technicianId, 'holiday', year.start, year.end)) {
    const span = clip(absence.starts_on, absence.ends_on, year.start, year.end);
    const cost = absenceCost(pattern, span.startsOn, span.endsOn);
    const amount = unit === 'hours' ? cost.hours : cost.days;
    if (absence.status === 'pending') pending += amount;
    else approved += amount;
  }
  return { unit, year_start: year.start, year_end: year.end, entitlement, approved, pending, remaining: Math.round((entitlement - approved) * 100) / 100 };
}

/** Sickness over the last 12 months up to today: separate occurrences and working days lost. */
export async function sicknessSummary(companyId: number, technicianId: number, pattern: WorkingPattern | undefined, today: string): Promise<SicknessSummary> {
  const from = addDays(today, -364);
  let days = 0;
  const rows = await absencesBetween(companyId, technicianId, 'sickness', from, today);
  for (const absence of rows) {
    const span = clip(absence.starts_on, absence.ends_on, from, today);
    days += absenceCost(pattern, span.startsOn, span.endsOn).days;
  }
  return { from, occurrences: rows.length, days };
}

/** Absences with the employee's name and who recorded/decided them. Add filters, then pass to withCosts(). */
export function absenceEventsQuery(companyId: number) {
  return db()
    .selectFrom('team_absences as a')
    .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 'a.technician_id').onRef('t.company_id', '=', 'a.company_id'))
    .leftJoin('users as cu', 'cu.id', 'a.created_by')
    .leftJoin('users as du', 'du.id', 'a.decided_by')
    .select([
      'a.id',
      'a.technician_id',
      't.name',
      't.colour',
      'a.absence_type',
      'a.starts_on',
      'a.ends_on',
      'a.status',
      'a.notes',
      'cu.name as created_by',
      'du.name as decided_by',
      isoTimestamp('a.decided_at').as('decided_at'),
    ])
    .where('a.company_id', '=', companyId);
}

type AbsenceQueryRow = Omit<AbsenceEvent, 'colour' | 'days' | 'hours'> & { colour: string };

/** Adds the working days/hours each absence takes. Notes are only included for owners and managers. */
export async function withCosts(companyId: number, rows: AbsenceQueryRow[], includeNotes: boolean): Promise<AbsenceEvent[]> {
  const patterns = await loadWorkingPatterns(companyId, [...new Set(rows.map((row) => row.technician_id))]);
  return rows.map((row) => ({
    ...row,
    colour: row.colour as TechnicianColour,
    notes: includeNotes ? row.notes : null,
    ...absenceCost(patterns.get(row.technician_id), row.starts_on, row.ends_on),
  }));
}
