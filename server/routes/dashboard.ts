import { Router } from 'express';
import { sql, type RawBuilder } from 'kysely';
import type { DashboardGroup, DashboardResponse, HeaderSummary } from '../../shared/api';
import { company } from '../auth/middleware';
import { db } from '../db';
import { minutesBetween } from '../db/sql';
import { addDays, hourLocal, nowLocal, todayLocal } from '../lib/time';

export const dashboardRouter = Router();
export const headerRouter = Router();

interface GroupDefinition extends Omit<DashboardGroup, 'count' | 'jobs'> {
  /** Condition over `bookings b LEFT JOIN job_cards j`. */
  filter: RawBuilder<boolean>;
}

/** Port of PHP dashboard.php "Today at a glance". */
dashboardRouter.get('/', async (req, res) => {
  const companyId = company(req).id;
  const today = todayLocal();
  const now = nowLocal();
  const dayStart = `${today} 00:00:00`;
  const dayEnd = `${addDays(today, 1)} 00:00:00`;

  const countBookings = (filter: RawBuilder<boolean>) =>
    db()
      .selectFrom('bookings as b')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('b.company_id', '=', companyId)
      .where(filter)
      .executeTakeFirstOrThrow()
      .then((row) => Number(row.n));

  const [jobsToday, awaitingCheckIn, customers, vehicles] = await Promise.all([
    countBookings(sql`b.starts_at >= ${dayStart} and b.starts_at < ${dayEnd} and b.status <> 'cancelled'`),
    countBookings(sql`b.starts_at >= ${dayStart} and b.starts_at < ${dayEnd} and b.status = 'confirmed'`),
    db()
      .selectFrom('customers')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow()
      .then((row) => Number(row.n)),
    db()
      .selectFrom('vehicles')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow()
      .then((row) => Number(row.n)),
  ]);

  const definitions: GroupDefinition[] = [
    {
      key: 'awaiting-check-in',
      title: 'Awaiting check-in',
      description: 'Vehicles expected today',
      tone: 'blue',
      link: 'booking',
      filter: sql`b.starts_at >= ${dayStart} and b.starts_at < ${dayEnd} and b.status = 'confirmed'`,
    },
    {
      key: 'in-progress',
      title: 'Work in progress',
      description: 'Jobs currently underway',
      tone: 'green',
      link: 'job-card',
      filter: sql`j.status = 'in_progress'`,
    },
    {
      key: 'waiting-parts',
      title: 'Waiting for parts',
      description: 'Work currently held up',
      tone: 'amber',
      link: 'job-card',
      filter: sql`(j.status = 'awaiting_parts' or b.parts_status = 'awaiting') and b.status <> 'complete'`,
    },
    {
      key: 'ready',
      title: 'Ready for collection',
      description: 'Completed vehicles to hand over',
      tone: 'purple',
      link: 'job-card',
      filter: sql`b.status = 'complete'`,
    },
    {
      key: 'overdue',
      title: 'Overdue work',
      description: 'Jobs past their planned finish',
      tone: 'red',
      link: 'job-card',
      filter: sql`b.ends_at < ${now} and b.status not in ('complete', 'cancelled') and coalesce(j.status, '') <> 'complete'`,
    },
    {
      key: 'pending-authorisation',
      title: 'Pending authorisations',
      description: 'Estimates awaiting a decision',
      tone: 'orange',
      link: 'estimate',
      filter: sql`b.authorisation_status = 'sent'`,
    },
  ];

  const base = () =>
    db()
      .selectFrom('bookings as b')
      .leftJoin('job_cards as j', (join) => join.onRef('j.booking_id', '=', 'b.id').onRef('j.company_id', '=', 'b.company_id'))
      .where('b.company_id', '=', companyId);

  const groups: DashboardGroup[] = await Promise.all(
    definitions.map(async ({ filter, ...group }) => {
      const [jobs, total] = await Promise.all([
        base()
          .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
          .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
          .select(['b.id', 'b.starts_at', 'b.job_type', 'c.full_name', 'v.registration'])
          .where(filter)
          .orderBy('b.starts_at')
          .limit(4)
          .execute(),
        base()
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where(filter)
          .executeTakeFirstOrThrow(),
      ]);
      return { ...group, count: Number(total.n), jobs };
    }),
  );

  const availability = await db()
    .selectFrom('technicians as t')
    .leftJoin('bookings as b', (join) =>
      join
        .onRef('b.technician_id', '=', 't.id')
        .onRef('b.company_id', '=', 't.company_id')
        .on('b.starts_at', '>=', dayStart)
        .on('b.starts_at', '<', dayEnd)
        .on('b.status', '<>', 'cancelled'),
    )
    .select((eb) => [
      't.id',
      't.name',
      't.daily_hours',
      eb.fn.coalesce(sql<number>`sum(${minutesBetween('b.starts_at', 'b.ends_at')})`, sql<number>`0`).as('booked_minutes'),
    ])
    .where('t.company_id', '=', companyId)
    .where('t.is_active', '=', true)
    .groupBy(['t.id', 't.name', 't.daily_hours'])
    .orderBy('booked_minutes')
    .orderBy('t.name')
    .execute();

  const bookedMinutes = availability.reduce((sum, tech) => sum + Number(tech.booked_minutes), 0);
  const availableMinutes = availability.reduce((sum, tech) => sum + Number(tech.daily_hours) * 60, 0);
  const hour = hourLocal();

  const body: DashboardResponse = {
    greeting: hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening',
    today,
    stats: [
      { label: 'Jobs today', value: jobsToday, caption: 'Across the workshop' },
      { label: 'Awaiting check-in', value: awaitingCheckIn, caption: 'Customers due today' },
      { label: 'Active customers', value: customers, caption: 'In this company' },
      { label: 'Vehicles', value: vehicles, caption: 'Customer vehicles' },
    ],
    groups,
    capacityPercent: availableMinutes ? Math.min(100, Math.round((bookedMinutes / availableMinutes) * 100)) : 0,
    availability: availability.map((tech) => ({ ...tech, booked_minutes: Number(tech.booked_minutes) })),
  };
  res.json(body);
});

/** Counts shown in the app header (notification bell). */
headerRouter.get('/', async (req, res) => {
  const { n } = await db()
    .selectFrom('reminders')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('company_id', '=', company(req).id)
    .where('status', '=', 'pending')
    .where('due_date', '<=', addDays(todayLocal(), 30))
    .executeTakeFirstOrThrow();
  const body: HeaderSummary = { pendingReminders: Number(n) };
  res.json(body);
});
