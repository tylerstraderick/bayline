import { Router } from 'express';
import { z } from 'zod';
import type { CustomerDetailResponse, CustomerListRow, CustomerOption } from '../../shared/api';
import { ROLE_GROUPS } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { lookupCustomers } from '../lib/lookup';
import { HttpError, idParam, isForeignKeyViolation, notFound, parseBody } from '../lib/http';

export const customersRouter = Router();

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .optional()
    .transform((value) => value ?? null);

const customerSchema = z.object({
  full_name: z.string().trim().min(1, 'Enter the customer name.').max(120),
  email: optionalText(190).refine((value) => value === null || z.email().safeParse(value).success, {
    message: 'Enter a valid email address.',
  }),
  phone: optionalText(40),
});

customersRouter.get('/', async (req, res) => {
  const rows: CustomerListRow[] = await db()
    .selectFrom('customers as c')
    .leftJoin('vehicles as v', (join) => join.onRef('v.customer_id', '=', 'c.id').onRef('v.company_id', '=', 'c.company_id'))
    .select((eb) => [
      'c.id',
      'c.full_name',
      'c.email',
      'c.phone',
      eb.fn.count<number>('v.id').as('vehicles'),
      isoTimestamp('c.created_at').as('created_at'),
    ])
    .where('c.company_id', '=', company(req).id)
    .groupBy('c.id')
    .orderBy('c.full_name')
    .execute();
  res.json({ rows });
});

/** Lightweight list for <select> inputs. */
customersRouter.get('/options', async (req, res) => {
  const rows: CustomerOption[] = await db()
    .selectFrom('customers')
    .select(['id', 'full_name'])
    .where('company_id', '=', company(req).id)
    .orderBy('full_name')
    .execute();
  res.json({ rows });
});

/** Customer picker search (new booking modal). Must be registered before '/:id'. */
customersRouter.get('/lookup', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  res.json({ rows: await lookupCustomers(company(req).id, q) });
});

customersRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const customer = await db()
    .selectFrom('customers')
    .select(['id', 'full_name', 'email', 'phone', isoTimestamp('created_at').as('created_at')])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!customer) throw notFound('Customer');
  const vehicles = await db()
    .selectFrom('vehicles')
    .select(['id', 'registration', 'make_model', 'mileage'])
    .where('customer_id', '=', id)
    .where('company_id', '=', companyId)
    .orderBy('registration')
    .execute();
  const body: CustomerDetailResponse = { customer, vehicles };
  res.json(body);
});

customersRouter.post('/', async (req, res) => {
  const values = parseBody(customerSchema, req);
  const { id } = await db()
    .insertInto('customers')
    .values({ ...values, company_id: company(req).id })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'customer.created', 'customer', id);
  res.status(201).json({ id });
});

customersRouter.put('/:id', async (req, res) => {
  const id = idParam(req);
  const values = parseBody(customerSchema, req);
  const result = await db()
    .updateTable('customers')
    .set(values)
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numUpdatedRows) throw notFound('Customer');
  await audit(req, 'customer.saved', 'customer', id);
  res.json({ id });
});

customersRouter.delete('/:id', requireRole(ROLE_GROUPS.ownerOnly), async (req, res) => {
  const id = idParam(req);
  try {
    const result = await db()
      .deleteFrom('customers')
      .where('id', '=', id)
      .where('company_id', '=', company(req).id)
      .executeTakeFirst();
    if (!result.numDeletedRows) throw notFound('Customer');
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      throw new HttpError(409, 'This record cannot be deleted because it is linked to existing workshop history.');
    }
    throw error;
  }
  await audit(req, 'customer.deleted', 'customer', id);
  res.status(204).end();
});
