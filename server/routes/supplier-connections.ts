import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AddToOrderResponse, CatalogPartRow, SupplierConnectionRow, SupplierConnectionsResponse } from '../../shared/api';
import { normalisePartNumber, ROLE_GROUPS, SUPPLIER_PROVIDER_INFO, SUPPLIER_PROVIDERS } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { HttpError, idParam, isUniqueViolation, notFound, parseBody } from '../lib/http';
import {
  availableProviders,
  callSupplier,
  encryptCredentials,
  liveConnection,
  supplierConnectionsEnabled,
  verifyNewCredentials,
} from '../lib/supplier-connections';
import { findStockItem, rememberedPartNumbers, rememberPartNumber } from '../lib/supplier-invoices';

// Supplier trade accounts: each garage links its own account with a supplier (owner only), then searches the
// supplier's catalogue and adds parts to a draft purchase order for it. Sending and checking orders is in
// purchase-orders.ts. Account details are encrypted and never returned.
export const supplierConnectionsRouter = Router();

const frontDesk = requireRole(ROLE_GROUPS.frontDesk);
const ownerOnly = requireRole(ROLE_GROUPS.ownerOnly);
const management = requireRole(ROLE_GROUPS.management);

const connectionRows = (companyId: number) =>
  db()
    .selectFrom('supplier_connections as c')
    .innerJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'c.supplier_id').onRef('s.company_id', '=', 'c.company_id'))
    .select([
      'c.supplier_id',
      's.name as supplier',
      'c.provider',
      'c.account_name',
      'c.status',
      'c.last_error',
      isoTimestamp('c.connected_at').as('connected_at'),
      isoTimestamp('c.checked_at').as('checked_at'),
    ])
    .where('c.company_id', '=', companyId);

supplierConnectionsRouter.get('/', async (req, res) => {
  const available = availableProviders();
  const connections: SupplierConnectionRow[] = await connectionRows(company(req).id).orderBy('s.name').execute();
  const body: SupplierConnectionsResponse = {
    enabled: supplierConnectionsEnabled(),
    providers: SUPPLIER_PROVIDERS.map((provider) => ({ provider, available: available.includes(provider) })),
    connections,
  };
  res.json(body);
});

async function assertSupplier(companyId: number, supplierId: number) {
  const supplier = await db().selectFrom('suppliers').select(['id', 'name']).where('id', '=', supplierId).where('company_id', '=', companyId).executeTakeFirst();
  if (!supplier) throw notFound('Supplier');
  return supplier;
}

const connectSchema = z.object({
  provider: z.enum(SUPPLIER_PROVIDERS, { message: 'Choose the supplier’s system.' }),
  credentials: z.record(z.string(), z.string().trim().max(200, 'That’s too long.')).default({}),
});

/** Link (or relink) the supplier's trade account. The details are checked with the supplier before they're saved. */
supplierConnectionsRouter.put('/:supplierId', ownerOnly, async (req, res) => {
  const supplierId = idParam(req, 'supplierId');
  const companyId = company(req).id;
  const input = parseBody(connectSchema, req);
  await assertSupplier(companyId, supplierId);
  const fields = SUPPLIER_PROVIDER_INFO[input.provider].fields;
  const missing = fields.filter((field) => !input.credentials[field.key]);
  if (missing.length) {
    throw new HttpError(422, 'Please check the highlighted fields and try again.', {
      fields: Object.fromEntries(missing.map((field) => [`credentials.${field.key}`, `Enter the ${field.label.toLowerCase()}.`])),
    });
  }
  // Only the provider's own fields are kept.
  const credentials = Object.fromEntries(fields.map((field) => [field.key, input.credentials[field.key]!]));
  const encrypted = encryptCredentials(credentials);
  const { account_name } = await verifyNewCredentials(input.provider, credentials);
  const values = {
    provider: input.provider,
    credentials: encrypted,
    account_name: account_name.slice(0, 160),
    status: 'active' as const,
    last_error: null,
    connected_by: userId(req),
    connected_at: sql<Date>`now()`,
    checked_at: sql<Date>`now()`,
  };
  await db()
    .insertInto('supplier_connections')
    .values({ ...values, company_id: companyId, supplier_id: supplierId })
    .onConflict((conflict) => conflict.columns(['company_id', 'supplier_id']).doUpdateSet(values))
    .execute();
  await audit(req, 'supplier_connection.connected', 'supplier', supplierId);
  const row: SupplierConnectionRow = await connectionRows(companyId).where('c.supplier_id', '=', supplierId).executeTakeFirstOrThrow();
  res.json({ connection: row });
});

/** Check the saved details still work (after the supplier refused them, or to see if they're still good). */
supplierConnectionsRouter.post('/:supplierId/check', management, async (req, res) => {
  const supplierId = idParam(req, 'supplierId');
  const companyId = company(req).id;
  await assertSupplier(companyId, supplierId);
  const connection = await liveConnection(db(), companyId, supplierId, { includeFailed: true });
  const { account_name } = await callSupplier(connection, (adapter, credentials) => adapter.verify(credentials));
  await db()
    .updateTable('supplier_connections')
    .set({ status: 'active', account_name: account_name.slice(0, 160), last_error: null, checked_at: sql<Date>`now()` })
    .where('id', '=', connection.id)
    .where('company_id', '=', companyId)
    .execute();
  const row: SupplierConnectionRow = await connectionRows(companyId).where('c.supplier_id', '=', supplierId).executeTakeFirstOrThrow();
  res.json({ connection: row });
});

supplierConnectionsRouter.delete('/:supplierId', ownerOnly, async (req, res) => {
  const supplierId = idParam(req, 'supplierId');
  const result = await db()
    .deleteFrom('supplier_connections')
    .where('company_id', '=', company(req).id)
    .where('supplier_id', '=', supplierId)
    .executeTakeFirst();
  if (!result.numDeletedRows) throw notFound('Connection');
  await audit(req, 'supplier_connection.disconnected', 'supplier', supplierId);
  res.status(204).end();
});

const searchSchema = z.object({
  q: z.string().trim().min(2, 'Enter at least 2 characters.').max(80),
  registration: z
    .string()
    .optional()
    .transform((value) => value?.replace(/\s+/g, '').toUpperCase().slice(0, 10) || null),
});

/** Search the supplier's catalogue; each part says whether the garage already stocks it. */
supplierConnectionsRouter.get('/:supplierId/search', frontDesk, async (req, res) => {
  const supplierId = idParam(req, 'supplierId');
  const companyId = company(req).id;
  const parsed = searchSchema.safeParse(req.query);
  if (!parsed.success) {
    throw new HttpError(422, parsed.error.issues[0]!.message, {
      fields: Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.'), issue.message])),
    });
  }
  await assertSupplier(companyId, supplierId);
  const connection = await liveConnection(db(), companyId, supplierId);
  const parts = await callSupplier(connection, (adapter, credentials) =>
    adapter.search(credentials, { text: parsed.data.q, registration: parsed.data.registration }),
  );
  const items = await db()
    .selectFrom('stock_items')
    .select(['id', 'sku', 'name', 'supplier_id', 'is_active', 'quantity'])
    .where('company_id', '=', companyId)
    .execute();
  const remembered = await rememberedPartNumbers(db(), companyId, supplierId);
  const rows: CatalogPartRow[] = parts.slice(0, 100).map((part) => {
    const item = findStockItem(items, part.part_number, part.description, supplierId, remembered);
    const match = item ? items.find((candidate) => candidate.id === item.id)! : null;
    return { ...part, stock: match ? { id: match.id, name: match.name, sku: match.sku, quantity: match.quantity } : null };
  });
  res.json({ rows });
});

const addSchema = z.object({
  part_number: z.string().trim().min(1, 'Choose a part.').max(80),
  quantity: z.coerce.number().positive('Quantity must be more than zero.').max(9_999),
});

/**
 * Add a catalogue part to the supplier's draft purchase order (started if there isn't one). The part and its price
 * are looked up again with the supplier rather than taken from the browser. A part the garage doesn't stock yet
 * becomes a stock item (no stock, sale price to set), so the order can be received.
 */
supplierConnectionsRouter.post('/:supplierId/order-lines', frontDesk, async (req, res) => {
  const supplierId = idParam(req, 'supplierId');
  const companyId = company(req).id;
  const input = parseBody(addSchema, req);
  const quantity = Math.round(input.quantity * 100) / 100;
  await assertSupplier(companyId, supplierId);
  const connection = await liveConnection(db(), companyId, supplierId);
  const found = await callSupplier(connection, (adapter, credentials) => adapter.search(credentials, { text: input.part_number, registration: null }));
  const part = found.find((entry) => normalisePartNumber(entry.part_number) === normalisePartNumber(input.part_number));
  if (!part) throw new HttpError(422, `${connection.supplier} no longer lists part ${input.part_number}.`);

  const body = await db()
    .transaction()
    .execute(async (trx): Promise<AddToOrderResponse> => {
      const items = await trx
        .selectFrom('stock_items')
        .select(['id', 'sku', 'name', 'supplier_id', 'is_active'])
        .where('company_id', '=', companyId)
        .execute();
      const remembered = await rememberedPartNumbers(trx, companyId, supplierId);
      let stockItemId = findStockItem(items, part.part_number, part.description, supplierId, remembered)?.id ?? null;
      let newItem = false;
      if (stockItemId === null) {
        const created = await trx
          .insertInto('stock_items')
          .values({
            company_id: companyId,
            supplier_id: supplierId,
            sku: part.part_number.slice(0, 80),
            name: part.description.slice(0, 180),
            cost_price: part.unit_cost,
            sale_price: 0,
            quantity: 0,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
          .catch((error: unknown) => {
            if (isUniqueViolation(error)) throw new HttpError(409, 'Someone added this part at the same moment. Try again.');
            throw error;
          });
        stockItemId = created.id;
        newItem = true;
        await audit(req, 'stock_item.created', 'stock_item', stockItemId, trx);
      }
      await rememberPartNumber(trx, companyId, supplierId, part.part_number, stockItemId);

      let order = await trx
        .selectFrom('purchase_orders')
        .select('id')
        .where('company_id', '=', companyId)
        .where('supplier_id', '=', supplierId)
        .where('status', '=', 'draft')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .forUpdate()
        .executeTakeFirst();
      if (!order) {
        order = await trx.insertInto('purchase_orders').values({ company_id: companyId, supplier_id: supplierId, status: 'draft' }).returning('id').executeTakeFirstOrThrow();
        await audit(req, 'purchase_order.created', 'purchase_order', order.id, trx);
      }
      const line = await trx
        .selectFrom('purchase_order_items')
        .select(['id', 'quantity'])
        .where('company_id', '=', companyId)
        .where('purchase_order_id', '=', order.id)
        .where('stock_item_id', '=', stockItemId)
        .executeTakeFirst();
      if (line) {
        await trx
          .updateTable('purchase_order_items')
          .set({ quantity: Math.round((line.quantity + quantity) * 100) / 100, unit_cost: part.unit_cost, supplier_part_number: part.part_number.slice(0, 80) })
          .where('id', '=', line.id)
          .where('company_id', '=', companyId)
          .execute();
      } else {
        await trx
          .insertInto('purchase_order_items')
          .values({
            company_id: companyId,
            purchase_order_id: order.id,
            stock_item_id: stockItemId,
            description: part.description.slice(0, 180),
            quantity,
            unit_cost: part.unit_cost,
            supplier_part_number: part.part_number.slice(0, 80),
          })
          .execute();
      }
      await audit(req, 'purchase_order.saved', 'purchase_order', order.id, trx);
      return { purchase_order_id: order.id, stock_item_id: stockItemId, new_item: newItem };
    });
  res.status(201).json(body);
});
