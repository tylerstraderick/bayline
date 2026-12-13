import { Router } from 'express';
import { sql } from 'kysely';
import type { SearchResult } from '../../shared/api';
import { company } from '../auth/middleware';
import { db } from '../db';
import { likePattern } from '../lib/lookup';

export const searchRouter = Router();


/** Global header search (PHP search.php): customers, vehicles and bookings. Case-insensitive. */
searchRouter.get('/', async (req, res) => {
  const term = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  if (term.length < 2) {
    res.json({ term, rows: [] });
    return;
  }
  const like = likePattern(term);
  const companyId = company(req).id;

  const rows = await db()
    .selectFrom('customers as c')
    .select([
      sql<SearchResult['type']>`'Customer'`.as('type'),
      'c.id',
      'c.full_name as title',
      sql<string>`coalesce(c.email, c.phone, '')`.as('subtitle'),
    ])
    .where('c.company_id', '=', companyId)
    .where((eb) => eb.or([eb('c.full_name', 'ilike', like), eb('c.email', 'ilike', like), eb('c.phone', 'ilike', like)]))
    .unionAll(
      db()
        .selectFrom('vehicles as v')
        .select([sql<SearchResult['type']>`'Vehicle'`.as('type'), 'v.id', 'v.registration as title', 'v.make_model as subtitle'])
        .where('v.company_id', '=', companyId)
        .where((eb) => eb.or([eb('v.registration', 'ilike', like), eb('v.make_model', 'ilike', like)])),
    )
    .unionAll(
      db()
        .selectFrom('bookings as b')
        .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
        .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
        .select([
          sql<SearchResult['type']>`case when b.starts_at is null then 'Estimate' else 'Booking' end`.as('type'),
          'b.id',
          'b.job_type as title',
          sql<string>`v.registration || ' - ' || c.full_name`.as('subtitle'),
        ])
        .where('b.company_id', '=', companyId)
        .where((eb) => eb.or([eb('b.job_type', 'ilike', like), eb('v.registration', 'ilike', like), eb('c.full_name', 'ilike', like)])),
    )
    .limit(40)
    .execute();

  res.json({ term, rows: rows satisfies SearchResult[] });
});
