import { Router } from 'express';
import { sql, type ExpressionBuilder } from 'kysely';
import { z } from 'zod';
import type { StockItemResponse, StockListRow, StockOption } from '../../shared/api';
import { ROLE_GROUPS } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import type { Database } from '../db/types';
import { audit } from '../lib/audit';
import { HttpError, idParam, isUniqueViolation, notFound, parseBody } from '../lib/http';

// Port of stock.php, stock-form.php and stock-item.php. Unlike the PHP app, quantity is never edited directly after
// an item is created: every change is a stock movement (opening stock, stock check, job allocation, delivery).
export const stockRouter = Router();

const frontDesk = requireRole(ROLE_GROUPS.frontDesk);

/** Purchase orders still expecting deliveries. */
export const OPEN_PO_STATUSES = ['ordered', 'part_received'] as const;

/** Quantity ordered on open purchase orders and not yet received, per stock item (correlated subquery). */
const onOrder = (eb: ExpressionBuilder<Database & { s: Database['stock_items'] }, 's'>) =>
  eb
    .selectFrom('purchase_order_items as poi')
    .innerJoin('purchase_orders as po', (join) => join.onRef('po.id', '=', 'poi.purchase_order_id').onRef('po.company_id', '=', 'poi.company_id'))
    .select(sql<number>`coalesce(sum(poi.quantity - poi.received_quantity), 0)`.as('on_order'))
    .whereRef('poi.stock_item_id', '=', 's.id')
    .whereRef('poi.company_id', '=', 's.company_id')
    .where('po.status', 'in', OPEN_PO_STATUSES);

function stockRows(companyId: number) {
  return db()
    .selectFrom('stock_items as s')
    .leftJoin('suppliers as p', (join) => join.onRef('p.id', '=', 's.supplier_id').onRef('p.company_id', '=', 's.company_id'))
    .select((eb) => [
      's.id',
      's.sku',
      's.name',
      's.supplier_id',
      'p.name as supplier',
      's.location',
      's.quantity',
      's.reorder_level',
      's.cost_price',
      's.sale_price',
      's.is_active',
      onOrder(eb).as('on_order'),
    ])
    .where('s.company_id', '=', companyId);
}

const toRow = (row: Omit<StockListRow, 'on_order'> & { on_order: number | string | null }): StockListRow => ({
  ...row,
  on_order: Number(row.on_order ?? 0),
});

stockRouter.get('/', async (req, res) => {
  const archived = req.query.archived === '1';
  const rows = await stockRows(company(req).id).where('s.is_active', '=', !archived).orderBy('s.name').execute();
  res.json({ rows: rows.map(toRow) });
});

/** Active items for pickers (purchase order lines). */
stockRouter.get('/options', async (req, res) => {
  const rows: StockOption[] = await db()
    .selectFrom('stock_items')
    .select(['id', 'sku', 'name', 'supplier_id', 'cost_price', 'quantity', 'reorder_level'])
    .where('company_id', '=', company(req).id)
    .where('is_active', '=', true)
    .orderBy('name')
    .execute();
  res.json({ rows });
});

stockRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const item = await stockRows(companyId).where('s.id', '=', id).executeTakeFirst();
  if (!item) throw notFound('Stock item');
  const [movements, openOrders] = await Promise.all([
    db()
      .selectFrom('stock_movements')
      .select(['id', 'movement_type', 'quantity', 'reference', 'booking_id', 'supplier_invoice_id', 'unit_cost', isoTimestamp('created_at').as('created_at')])
      .where('stock_item_id', '=', id)
      .where('company_id', '=', companyId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute(),
    db()
      .selectFrom('purchase_order_items as poi')
      .innerJoin('purchase_orders as po', (join) => join.onRef('po.id', '=', 'poi.purchase_order_id').onRef('po.company_id', '=', 'poi.company_id'))
      .select(['po.id', 'po.status', 'po.expected_at', sql<number>`sum(poi.quantity - poi.received_quantity)`.as('outstanding')])
      .where('poi.stock_item_id', '=', id)
      .where('poi.company_id', '=', companyId)
      .where('po.status', 'in', OPEN_PO_STATUSES)
      .groupBy(['po.id', 'po.status', 'po.expected_at'])
      .orderBy('po.expected_at')
      .execute(),
  ]);
  const body: StockItemResponse = {
    item: toRow(item),
    movements,
    openOrders: openOrders.map((order) => ({ ...order, outstanding: Number(order.outstanding) })),
  };
  res.json(body);
});

const amount = (label: string) => z.coerce.number({ message: `Enter the ${label}.` }).min(0, `The ${label} can't be negative.`).max(9_999_999);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || null);

const itemFields = {
  name: z.string().trim().min(1, 'Enter the part name.').max(180),
  sku: z.string().trim().min(1, 'Enter the SKU or part number.').max(80),
  supplier_id: z.coerce
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .catch(null)
    .transform((value) => value || null),
  reorder_level: amount('reorder level'),
  cost_price: amount('cost price'),
  sale_price: amount('sale price'),
  location: optionalText(80),
};
const createSchema = z.object({ ...itemFields, quantity: amount('opening quantity').default(0) });
const updateSchema = z.object(itemFields);

/** The PHP form didn't check the supplier belonged to the company; this does. */
async function assertSupplier(companyId: number, supplierId: number | null) {
  if (!supplierId) return;
  const supplier = await db().selectFrom('suppliers').select('id').where('id', '=', supplierId).where('company_id', '=', companyId).executeTakeFirst();
  if (!supplier) throw new HttpError(422, 'Choose a supplier.', { fields: { supplier_id: 'Choose a supplier.' } });
}

function duplicateSku(error: unknown): never {
  if (isUniqueViolation(error)) {
    throw new HttpError(409, 'A stock item with this SKU already exists.', { fields: { sku: 'This SKU is already in use.' } });
  }
  throw error;
}

stockRouter.post('/', frontDesk, async (req, res) => {
  const { quantity, ...values } = parseBody(createSchema, req);
  const companyId = company(req).id;
  await assertSupplier(companyId, values.supplier_id);
  const id = await db()
    .transaction()
    .execute(async (trx) => {
      const { id: itemId } = await trx
        .insertInto('stock_items')
        .values({ ...values, quantity, company_id: companyId })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(duplicateSku);
      if (quantity > 0) {
        await trx
          .insertInto('stock_movements')
          .values({ company_id: companyId, stock_item_id: itemId, movement_type: 'adjustment', quantity, reference: 'Opening stock' })
          .execute();
      }
      await audit(req, 'stock.created', 'stock_item', itemId, trx);
      return itemId;
    });
  res.status(201).json({ id });
});

/** Details only. Quantity changes go through /adjust (or job cards and deliveries). */
stockRouter.put('/:id', frontDesk, async (req, res) => {
  const id = idParam(req);
  const values = parseBody(updateSchema, req);
  const companyId = company(req).id;
  await assertSupplier(companyId, values.supplier_id);
  const result = await db()
    .updateTable('stock_items')
    .set(values)
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst()
    .catch(duplicateSku);
  if (!result.numUpdatedRows) throw notFound('Stock item');
  await audit(req, 'stock.saved', 'stock_item', id);
  res.json({ id });
});

const adjustSchema = z.object({
  counted: z.coerce.number({ message: 'Enter the quantity counted.' }).min(0, "The quantity can't be negative.").max(9_999_999),
  reason: z.string().trim().min(1, 'Say why the quantity is changing (e.g. stock check, damaged).').max(100),
});

/** Stock check: set the quantity to what was counted, recording the difference as an adjustment. */
stockRouter.post('/:id/adjust', frontDesk, async (req, res) => {
  const id = idParam(req);
  const { counted, reason } = parseBody(adjustSchema, req);
  const companyId = company(req).id;
  const quantity = Math.round(counted * 100) / 100;
  const change = await db()
    .transaction()
    .execute(async (trx) => {
      const item = await trx
        .selectFrom('stock_items')
        .select('quantity')
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!item) throw notFound('Stock item');
      const delta = Math.round((quantity - item.quantity) * 100) / 100;
      if (delta === 0) throw new HttpError(422, 'That matches the current quantity, so nothing changed.', { fields: { counted: 'No change.' } });
      await trx.updateTable('stock_items').set({ quantity }).where('id', '=', id).where('company_id', '=', companyId).execute();
      await trx
        .insertInto('stock_movements')
        .values({ company_id: companyId, stock_item_id: id, movement_type: 'adjustment', quantity: delta, reference: reason })
        .execute();
      await audit(req, 'stock.adjusted', 'stock_item', id, trx);
      return delta;
    });
  res.json({ id, change });
});

const archiveSchema = z.object({ archived: z.boolean() });

/** Archive instead of delete: parts used on past jobs and purchase orders still reference the item. */
stockRouter.post('/:id/archive', frontDesk, async (req, res) => {
  const id = idParam(req);
  const { archived } = parseBody(archiveSchema, req);
  const result = await db()
    .updateTable('stock_items')
    .set({ is_active: !archived })
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numUpdatedRows) throw notFound('Stock item');
  await audit(req, archived ? 'stock.archived' : 'stock.restored', 'stock_item', id);
  res.json({ id });
});
