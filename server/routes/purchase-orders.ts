import { Router } from 'express';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { PurchaseOrderListRow, PurchaseOrderResponse } from '../../shared/api';
import { PURCHASE_ORDER_STATUSES, ROLE_GROUPS, purchaseOrderRef } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import type { Database } from '../db/types';
import { audit } from '../lib/audit';
import { checkPurchaseOrder, sendPurchaseOrder } from '../lib/supplier-connections';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { isIsoDate } from '../lib/time';

// Port of purchase-orders.php, purchase-order-form.php, purchase-order.php and receive-order.php.
// Unlike the PHP app: several lines per order, drafts, part deliveries, cancelling, and the supplier and stock items
// are checked to belong to the company (PHP trusted the posted supplier_id).
export const purchaseOrdersRouter = Router();

const frontDesk = requireRole(ROLE_GROUPS.frontDesk);
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

purchaseOrdersRouter.get('/', async (req, res) => {
  const status = typeof req.query.status === 'string' && (PURCHASE_ORDER_STATUSES as readonly string[]).includes(req.query.status) ? req.query.status : null;
  let query = db()
    .selectFrom('purchase_orders as p')
    .innerJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'p.supplier_id').onRef('s.company_id', '=', 'p.company_id'))
    .leftJoin('purchase_order_items as i', (join) => join.onRef('i.purchase_order_id', '=', 'p.id').onRef('i.company_id', '=', 'p.company_id'))
    .select((eb) => [
      'p.id',
      'p.supplier_id',
      's.name as supplier',
      'p.status',
      'p.expected_at',
      isoTimestamp('p.created_at').as('created_at'),
      eb.fn.count<number>('i.id').as('line_count'),
      sql<number>`coalesce(sum(i.quantity * i.unit_cost), 0)`.as('total'),
    ])
    .where('p.company_id', '=', company(req).id)
    .groupBy(['p.id', 's.name']);
  if (status) query = query.where('p.status', '=', status as (typeof PURCHASE_ORDER_STATUSES)[number]);
  const rows: PurchaseOrderListRow[] = (await query.orderBy('p.created_at', 'desc').orderBy('p.id', 'desc').execute()).map((row) => ({
    ...row,
    line_count: Number(row.line_count),
    total: round2(Number(row.total)),
  }));
  res.json({ rows });
});

purchaseOrdersRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const order = await db()
    .selectFrom('purchase_orders as p')
    .innerJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'p.supplier_id').onRef('s.company_id', '=', 'p.company_id'))
    .select([
      'p.id',
      'p.supplier_id',
      's.name as supplier',
      's.email as supplier_email',
      's.phone as supplier_phone',
      's.account_reference',
      'p.status',
      'p.expected_at',
      isoTimestamp('p.ordered_at').as('ordered_at'),
      isoTimestamp('p.received_at').as('received_at'),
      'p.notes',
      isoTimestamp('p.created_at').as('created_at'),
      'p.supplier_order_ref',
      isoTimestamp('p.sent_at').as('sent_at'),
      'p.supplier_status',
      'p.supplier_status_note',
      isoTimestamp('p.supplier_checked_at').as('supplier_checked_at'),
    ])
    .where('p.id', '=', id)
    .where('p.company_id', '=', companyId)
    .executeTakeFirst();
  if (!order) throw notFound('Purchase order');
  const connection =
    (await db()
      .selectFrom('supplier_connections')
      .select(['provider', 'account_name', 'status'])
      .where('company_id', '=', companyId)
      .where('supplier_id', '=', order.supplier_id)
      .executeTakeFirst()) ?? null;
  const invoices = await db()
    .selectFrom('supplier_invoices')
    .select(['id', 'invoice_number', 'status', 'source'])
    .where('company_id', '=', companyId)
    .where('purchase_order_id', '=', id)
    .orderBy('id')
    .execute();
  const lines = await db()
    .selectFrom('purchase_order_items as i')
    .leftJoin('stock_items as st', (join) => join.onRef('st.id', '=', 'i.stock_item_id').onRef('st.company_id', '=', 'i.company_id'))
    .select(['i.id', 'i.stock_item_id', 'st.sku', 'i.description', 'i.quantity', 'i.received_quantity', 'i.unit_cost', 'i.supplier_part_number'])
    .where('i.purchase_order_id', '=', id)
    .where('i.company_id', '=', companyId)
    .orderBy('i.id')
    .execute();
  const body: PurchaseOrderResponse = {
    order,
    lines,
    total: round2(lines.reduce((sum, line) => sum + line.quantity * line.unit_cost, 0)),
    connection,
    invoices,
  };
  res.json(body);
});

const orderSchema = z.object({
  supplier_id: z.coerce.number({ message: 'Choose a supplier.' }).int().positive('Choose a supplier.'),
  expected_at: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || null)
    .refine((value) => value === null || isIsoDate(value), { message: 'Enter a valid date.' }),
  notes: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((value) => value || null),
  lines: z
    .array(
      z.object({
        stock_item_id: z.coerce.number({ message: 'Choose a part.' }).int().positive('Choose a part.'),
        quantity: z.coerce.number().positive('Quantity must be more than zero.').max(99_999).transform(round2),
        unit_cost: z.coerce.number().min(0, "The cost can't be negative.").max(9_999_999).transform(round2),
        /** The supplier's part number (from its catalogue); sent with the order instead of the stock SKU. */
        supplier_part_number: z
          .string()
          .trim()
          .max(80)
          .nullish()
          .transform((value) => value || null),
      }),
    )
    .min(1, 'Add at least one part to order.')
    .max(100),
  /** true = place the order now; false = save as a draft. */
  place: z.boolean().default(false),
  /** With place: send it to the supplier through the trade account connection. */
  send: z.boolean().default(false),
});
type OrderInput = z.infer<typeof orderSchema>;

/** Checks the supplier and every stock item belong to the company; returns item names for line descriptions. */
async function validateOrder(trx: Transaction<Database>, companyId: number, input: OrderInput) {
  const supplier = await trx
    .selectFrom('suppliers')
    .select('id')
    .where('id', '=', input.supplier_id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!supplier) throw new HttpError(422, 'Choose a supplier.', { fields: { supplier_id: 'Choose a supplier.' } });
  const ids = [...new Set(input.lines.map((line) => line.stock_item_id))];
  const items = await trx.selectFrom('stock_items').select(['id', 'name']).where('company_id', '=', companyId).where('id', 'in', ids).execute();
  const names = new Map(items.map((item) => [item.id, item.name]));
  input.lines.forEach((line, index) => {
    if (!names.has(line.stock_item_id)) {
      throw new HttpError(422, 'Choose a part from your stock list.', { fields: { [`lines.${index}.stock_item_id`]: 'Choose a part.' } });
    }
  });
  return names;
}

async function writeLines(trx: Transaction<Database>, companyId: number, orderId: number, input: OrderInput, names: Map<number, string>) {
  await trx.deleteFrom('purchase_order_items').where('purchase_order_id', '=', orderId).where('company_id', '=', companyId).execute();
  await trx
    .insertInto('purchase_order_items')
    .values(
      input.lines.map((line) => ({
        company_id: companyId,
        purchase_order_id: orderId,
        stock_item_id: line.stock_item_id,
        description: names.get(line.stock_item_id)!.slice(0, 180),
        quantity: line.quantity,
        unit_cost: line.unit_cost,
        supplier_part_number: line.supplier_part_number,
      })),
    )
    .execute();
}

async function lockOrder(trx: Transaction<Database>, companyId: number, id: number) {
  const order = await trx
    .selectFrom('purchase_orders')
    .select(['id', 'status'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .forUpdate()
    .executeTakeFirst();
  if (!order) throw notFound('Purchase order');
  return order;
}

purchaseOrdersRouter.post('/', frontDesk, async (req, res) => {
  const input = parseBody(orderSchema, req);
  const companyId = company(req).id;
  const id = await db()
    .transaction()
    .execute(async (trx) => {
      const names = await validateOrder(trx, companyId, input);
      const { id: orderId } = await trx
        .insertInto('purchase_orders')
        .values({
          company_id: companyId,
          supplier_id: input.supplier_id,
          expected_at: input.expected_at,
          notes: input.notes,
          status: input.place ? 'ordered' : 'draft',
          ordered_at: input.place ? sql<Date>`now()` : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await writeLines(trx, companyId, orderId, input, names);
      if (input.place && input.send) await sendPurchaseOrder(trx, companyId, orderId);
      await audit(req, placedAction(input), 'purchase_order', orderId, trx);
      return orderId;
    });
  res.status(201).json({ id });
});

/** Edit a draft (and optionally place it in the same step). */
purchaseOrdersRouter.put('/:id', frontDesk, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(orderSchema, req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const order = await lockOrder(trx, companyId, id);
      if (order.status !== 'draft') throw new HttpError(409, 'Only draft orders can be edited.');
      const names = await validateOrder(trx, companyId, input);
      await trx
        .updateTable('purchase_orders')
        .set({
          supplier_id: input.supplier_id,
          expected_at: input.expected_at,
          notes: input.notes,
          status: input.place ? 'ordered' : 'draft',
          ordered_at: input.place ? sql<Date>`now()` : null,
        })
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .execute();
      await writeLines(trx, companyId, id, input, names);
      if (input.place && input.send) await sendPurchaseOrder(trx, companyId, id);
      await audit(req, input.place ? placedAction(input) : 'purchase_order.saved', 'purchase_order', id, trx);
    });
  res.json({ id });
});

const placedAction = (input: { place: boolean; send: boolean }) =>
  input.place ? (input.send ? 'purchase_order.sent' : 'purchase_order.placed') : 'purchase_order.created';

/** Place a draft: send it to the supplier through its trade account connection, or just mark it ordered. */
purchaseOrdersRouter.post('/:id/place', frontDesk, async (req, res) => {
  const id = idParam(req);
  const { send } = parseBody(z.object({ send: z.boolean().default(false) }), req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const order = await lockOrder(trx, companyId, id);
      if (order.status !== 'draft') throw new HttpError(409, 'This order has already been placed.');
      if (send) await sendPurchaseOrder(trx, companyId, id);
      else await trx.updateTable('purchase_orders').set({ status: 'ordered', ordered_at: sql<Date>`now()` }).where('id', '=', id).execute();
      await audit(req, placedAction({ place: true, send }), 'purchase_order', id, trx);
    });
  res.json({ id });
});

/** Ask the supplier how a sent order is getting on; invoices it has issued become draft supplier invoices. */
purchaseOrdersRouter.post('/:id/check-supplier', frontDesk, async (req, res) => {
  const id = idParam(req);
  const result = await checkPurchaseOrder(company(req).id, id, userId(req));
  for (const invoiceId of result.invoices) await audit(req, 'supplier_invoice.received_from_supplier', 'supplier_invoice', invoiceId);
  res.json(result);
});

const receiveSchema = z.object({
  lines: z
    .array(
      z.object({
        id: z.coerce.number().int().positive(),
        quantity: z.coerce.number().min(0, "Quantity can't be negative.").max(99_999).transform(round2),
      }),
    )
    .min(1),
});

/**
 * Book a delivery into stock (PHP receive-order.php could only receive everything at once). Each received quantity
 * is added to stock with a "receipt" movement; the order becomes part received or received.
 */
purchaseOrdersRouter.post('/:id/receive', frontDesk, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(receiveSchema, req);
  const companyId = company(req).id;
  const status = await db()
    .transaction()
    .execute(async (trx) => {
      const order = await lockOrder(trx, companyId, id);
      if (order.status !== 'ordered' && order.status !== 'part_received') {
        throw new HttpError(409, order.status === 'draft' ? 'Place the order before receiving it.' : 'This order is closed.');
      }
      const lines = await trx
        .selectFrom('purchase_order_items')
        .select(['id', 'stock_item_id', 'quantity', 'received_quantity', 'unit_cost'])
        .where('purchase_order_id', '=', id)
        .where('company_id', '=', companyId)
        .execute();
      const byId = new Map(lines.map((line) => [line.id, line]));
      let receivedSomething = false;
      for (const [index, entry] of input.lines.entries()) {
        const line = byId.get(entry.id);
        if (!line) throw new HttpError(422, 'That line is not on this order.');
        if (entry.quantity === 0) continue;
        const outstanding = round2(line.quantity - line.received_quantity);
        if (entry.quantity > outstanding) {
          throw new HttpError(422, 'You can’t receive more than is outstanding.', {
            fields: { [`lines.${index}.quantity`]: `Only ${outstanding} outstanding.` },
          });
        }
        receivedSomething = true;
        line.received_quantity = round2(line.received_quantity + entry.quantity);
        await trx
          .updateTable('purchase_order_items')
          .set({ received_quantity: line.received_quantity })
          .where('id', '=', line.id)
          .where('company_id', '=', companyId)
          .execute();
        if (line.stock_item_id) {
          await trx
            .updateTable('stock_items')
            .set((eb) => ({ quantity: eb('quantity', '+', entry.quantity) }))
            .where('id', '=', line.stock_item_id)
            .where('company_id', '=', companyId)
            .execute();
          await trx
            .insertInto('stock_movements')
            .values({
              company_id: companyId,
              stock_item_id: line.stock_item_id,
              movement_type: 'receipt',
              quantity: entry.quantity,
              unit_cost: line.unit_cost,
              reference: purchaseOrderRef(id),
            })
            .execute();
        }
      }
      if (!receivedSomething) throw new HttpError(422, 'Enter the quantity received for at least one line.');
      const complete = lines.every((line) => line.received_quantity >= line.quantity);
      await trx
        .updateTable('purchase_orders')
        .set(complete ? { status: 'received', received_at: sql<Date>`now()` } : { status: 'part_received' })
        .where('id', '=', id)
        .execute();
      await audit(req, complete ? 'purchase_order.received' : 'purchase_order.part_received', 'purchase_order', id, trx);
      return complete ? 'received' : 'part_received';
    });
  res.json({ id, status });
});

/** Cancel an order that hasn't had anything delivered. */
purchaseOrdersRouter.post('/:id/cancel', frontDesk, async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const order = await lockOrder(trx, companyId, id);
      if (order.status !== 'draft' && order.status !== 'ordered') {
        throw new HttpError(409, order.status === 'part_received' ? 'Part of this order has been delivered, so it can’t be cancelled.' : 'This order is closed.');
      }
      await trx.updateTable('purchase_orders').set({ status: 'cancelled' }).where('id', '=', id).execute();
      await audit(req, 'purchase_order.cancelled', 'purchase_order', id, trx);
    });
  res.json({ id });
});

/** Drafts can be deleted outright. */
purchaseOrdersRouter.delete('/:id', frontDesk, async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  await db()
    .transaction()
    .execute(async (trx) => {
      const order = await lockOrder(trx, companyId, id);
      if (order.status !== 'draft') throw new HttpError(409, 'Only draft orders can be deleted. Cancel the order instead.');
      await trx.deleteFrom('purchase_orders').where('id', '=', id).where('company_id', '=', companyId).execute();
      await audit(req, 'purchase_order.deleted', 'purchase_order', id, trx);
    });
  res.status(204).end();
});
