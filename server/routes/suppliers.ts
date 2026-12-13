import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { SupplierRow } from '../../shared/api';
import { ROLE_GROUPS } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { HttpError, idParam, isUniqueViolation, notFound, parseBody } from '../lib/http';

// Port of suppliers.php and supplier-form.php.
export const suppliersRouter = Router();

const supplierRows = (companyId: number) =>
  db()
    .selectFrom('suppliers as p')
    .select((eb) => [
      'p.id',
      'p.name',
      'p.email',
      'p.phone',
      'p.account_reference',
      eb
        .selectFrom('stock_items as s')
        .select(sql<number>`count(*)`.as('n'))
        .whereRef('s.supplier_id', '=', 'p.id')
        .whereRef('s.company_id', '=', 'p.company_id')
        .where('s.is_active', '=', true)
        .as('items'),
      eb
        .selectFrom('purchase_orders as po')
        .select(sql<number>`count(*)`.as('n'))
        .whereRef('po.supplier_id', '=', 'p.id')
        .whereRef('po.company_id', '=', 'p.company_id')
        .where('po.status', 'in', ['draft', 'ordered', 'part_received'])
        .as('open_orders'),
    ])
    .where('p.company_id', '=', companyId);

const toRow = (row: Omit<SupplierRow, 'items' | 'open_orders'> & { items: unknown; open_orders: unknown }): SupplierRow => ({
  ...row,
  items: Number(row.items ?? 0),
  open_orders: Number(row.open_orders ?? 0),
});

suppliersRouter.get('/', async (req, res) => {
  const rows = await supplierRows(company(req).id).orderBy('p.name').execute();
  res.json({ rows: rows.map(toRow) });
});

suppliersRouter.get('/options', async (req, res) => {
  const rows = await db().selectFrom('suppliers').select(['id', 'name']).where('company_id', '=', company(req).id).orderBy('name').execute();
  res.json({ rows });
});

suppliersRouter.get('/:id', async (req, res) => {
  const supplier = await supplierRows(company(req).id).where('p.id', '=', idParam(req)).executeTakeFirst();
  if (!supplier) throw notFound('Supplier');
  res.json({ supplier: toRow(supplier) });
});

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || null);

const supplierSchema = z.object({
  name: z.string().trim().min(1, 'Enter the supplier name.').max(160),
  email: optionalText(190).refine((value) => value === null || z.email().safeParse(value).success, { message: 'Enter a valid email address.' }),
  phone: optionalText(40),
  account_reference: optionalText(80),
});

function duplicateName(error: unknown): never {
  if (isUniqueViolation(error)) {
    throw new HttpError(409, 'A supplier with this name already exists.', { fields: { name: 'This supplier is already on file.' } });
  }
  throw error;
}

// Owners and managers only, as in the PHP app.
const management = requireRole(ROLE_GROUPS.management);

suppliersRouter.post('/', management, async (req, res) => {
  const values = parseBody(supplierSchema, req);
  const { id } = await db()
    .insertInto('suppliers')
    .values({ ...values, company_id: company(req).id })
    .returning('id')
    .executeTakeFirstOrThrow()
    .catch(duplicateName);
  await audit(req, 'supplier.created', 'supplier', id);
  res.status(201).json({ id });
});

suppliersRouter.put('/:id', management, async (req, res) => {
  const id = idParam(req);
  const values = parseBody(supplierSchema, req);
  const result = await db()
    .updateTable('suppliers')
    .set(values)
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst()
    .catch(duplicateName);
  if (!result.numUpdatedRows) throw notFound('Supplier');
  await audit(req, 'supplier.saved', 'supplier', id);
  res.json({ id });
});
