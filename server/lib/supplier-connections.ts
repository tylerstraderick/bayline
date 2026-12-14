import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { normalisePartNumber, purchaseOrderRef, SUPPLIER_PROVIDER_INFO, type SupplierProvider } from '../../shared/domain';
import { config } from '../config';
import { db } from '../db';
import type { Database } from '../db/types';
import { decryptField, encryptField, parseFieldKey } from './field-crypto';
import { HttpError, notFound } from './http';
import { InvoiceReadError, tidy } from './invoice-reader';
import { matchRead, OPEN_ORDER_STATUSES, rememberedPartNumbers, replaceLines } from './supplier-invoices';
import { SupplierApiError, type SupplierAdapter, type SupplierCredentials, type SupplierOrder } from './suppliers/adapter';
import { testSupplier } from './suppliers/test-supplier';

// Garages' supplier trade account connections: which providers can be used, the encrypted account details, calling a
// supplier through its adapter (lib/suppliers/), sending purchase orders and fetching what the supplier says about
// them. Routes: routes/supplier-connections.ts (connect, search, add to order) and routes/purchase-orders.ts (send,
// check with supplier).

type Executor = Kysely<Database> | Transaction<Database>;

/** Providers with an adapter that is turned on. NAPA and Euro Car Parts get theirs once their APIs are available. */
export function availableProviders(): SupplierProvider[] {
  return config().SUPPLIER_TEST_PROVIDER ? ['test'] : [];
}

function adapterFor(provider: SupplierProvider): SupplierAdapter | null {
  if (!availableProviders().includes(provider)) return null;
  return provider === 'test' ? testSupplier : null;
}

const credentialsKey = () => parseFieldKey(config().SUPPLIER_CREDENTIALS_KEY);

export function supplierConnectionsEnabled(): boolean {
  return availableProviders().length > 0 && credentialsKey() !== null;
}

export function encryptCredentials(credentials: SupplierCredentials): string {
  const key = credentialsKey();
  if (!key) throw new HttpError(503, 'Supplier connections are not set up. Ask your administrator to set SUPPLIER_CREDENTIALS_KEY.');
  return encryptField(key, JSON.stringify(credentials));
}

function decryptCredentials(stored: string): SupplierCredentials | null {
  const key = credentialsKey();
  const plain = key ? decryptField(key, stored) : null;
  if (!plain) return null;
  try {
    const value: unknown = JSON.parse(plain);
    return value && typeof value === 'object' ? (value as SupplierCredentials) : null;
  } catch {
    return null;
  }
}

/** Checks new account details with the supplier before they are saved; errors point at the form fields. */
export async function verifyNewCredentials(provider: SupplierProvider, credentials: SupplierCredentials): Promise<{ account_name: string }> {
  const adapter = adapterFor(provider);
  if (!adapter) throw new HttpError(422, `${SUPPLIER_PROVIDER_INFO[provider].label} can't be connected yet.`, { fields: { provider: 'Not available yet.' } });
  try {
    return await adapter.verify(credentials);
  } catch (error) {
    if (error instanceof SupplierApiError && error.kind !== 'unavailable') {
      const field = SUPPLIER_PROVIDER_INFO[provider].fields.find((entry) => entry.secret) ?? SUPPLIER_PROVIDER_INFO[provider].fields[0]!;
      throw new HttpError(422, error.message, { fields: { [`credentials.${field.key}`]: error.message } });
    }
    if (!(error instanceof SupplierApiError)) console.error('Supplier connection: verify failed', error);
    throw new HttpError(502, `Couldn't reach ${SUPPLIER_PROVIDER_INFO[provider].label} just now. Try again in a minute.`);
  }
}

export interface LiveConnection {
  id: number;
  companyId: number;
  supplierId: number;
  supplier: string;
  adapter: SupplierAdapter;
  credentials: SupplierCredentials;
}

async function markFailed(connectionId: number, companyId: number, message: string) {
  await db()
    .updateTable('supplier_connections')
    .set({ status: 'failed', last_error: message.slice(0, 300), checked_at: sql<Date>`now()` })
    .where('id', '=', connectionId)
    .where('company_id', '=', companyId)
    .execute();
}

const reconnectHint = 'Ask the owner to reconnect the trade account on the supplier’s page.';

/**
 * The company's working connection to a supplier; a 409 says why it can't be used. includeFailed: also one the supplier
 * refused last time (to check it again).
 */
export async function liveConnection(executor: Executor, companyId: number, supplierId: number, { includeFailed = false } = {}): Promise<LiveConnection> {
  const row = await executor
    .selectFrom('supplier_connections as c')
    .innerJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'c.supplier_id').onRef('s.company_id', '=', 'c.company_id'))
    .select(['c.id', 'c.provider', 'c.credentials', 'c.status', 's.name'])
    .where('c.company_id', '=', companyId)
    .where('c.supplier_id', '=', supplierId)
    .executeTakeFirst();
  if (!row) throw new HttpError(409, 'This supplier’s trade account isn’t connected.');
  if (row.status === 'failed' && !includeFailed) throw new HttpError(409, `The ${row.name} trade account needs reconnecting. ${reconnectHint}`);
  const adapter = adapterFor(row.provider);
  if (!adapter) throw new HttpError(409, `Ordering from ${SUPPLIER_PROVIDER_INFO[row.provider].label} isn’t available at the moment.`);
  const credentials = decryptCredentials(row.credentials);
  if (!credentials) {
    await markFailed(row.id, companyId, 'The saved account details can’t be read. Reconnect the account.');
    throw new HttpError(409, `The ${row.name} trade account needs reconnecting. ${reconnectHint}`);
  }
  return { id: row.id, companyId, supplierId, supplier: row.name, adapter, credentials };
}

/** Calls the supplier. Refused details mark the connection failed; other failures become friendly HTTP errors. */
export async function callSupplier<T>(connection: LiveConnection, run: (adapter: SupplierAdapter, credentials: SupplierCredentials) => Promise<T>): Promise<T> {
  try {
    return await run(connection.adapter, connection.credentials);
  } catch (error) {
    if (error instanceof SupplierApiError && error.kind === 'auth') {
      await markFailed(connection.id, connection.companyId, error.message);
      throw new HttpError(409, `${connection.supplier} refused the trade account details. ${reconnectHint}`);
    }
    if (error instanceof SupplierApiError && error.kind === 'rejected') throw new HttpError(422, error.message);
    if (!(error instanceof SupplierApiError)) console.error('Supplier connection: call failed', error);
    throw new HttpError(502, `Couldn't reach ${connection.supplier} just now. Try again in a minute.`);
  }
}

/** The order as the supplier sees it: part numbers from the line, a match on an earlier invoice, or the stock SKU. */
async function supplierOrder(executor: Executor, companyId: number, orderId: number, supplierId: number, notes: string | null) {
  const lines = await executor
    .selectFrom('purchase_order_items as i')
    .leftJoin('stock_items as st', (join) => join.onRef('st.id', '=', 'i.stock_item_id').onRef('st.company_id', '=', 'i.company_id'))
    .select(['i.id', 'i.stock_item_id', 'i.supplier_part_number', 'st.sku', 'i.description', 'i.quantity', 'i.unit_cost'])
    .where('i.purchase_order_id', '=', orderId)
    .where('i.company_id', '=', companyId)
    .orderBy('i.id')
    .execute();
  const remembered = await rememberedPartNumbers(executor, companyId, supplierId);
  const byItem = new Map([...remembered].map(([partNumber, itemId]) => [itemId, partNumber]));
  const resolved = lines.map((line, index) => {
    const partNumber = line.supplier_part_number ?? (line.stock_item_id ? byItem.get(line.stock_item_id) : undefined) ?? line.sku;
    if (!partNumber || !normalisePartNumber(partNumber)) {
      throw new HttpError(422, `Line ${index + 1} (${line.description}) has no part number to send.`);
    }
    return { ...line, part_number: partNumber.slice(0, 80) };
  });
  const order: SupplierOrder = {
    our_reference: purchaseOrderRef(orderId),
    notes,
    lines: resolved.map((line) => ({ part_number: line.part_number, description: line.description, quantity: line.quantity, unit_cost: line.unit_cost })),
  };
  return { order, lines: resolved };
}

/**
 * Sends a draft purchase order to the supplier and marks it ordered. Call inside the transaction that holds the
 * order's row lock, so it can't be sent twice; if the supplier refuses, the transaction rolls back and it stays a draft.
 */
export async function sendPurchaseOrder(trx: Transaction<Database>, companyId: number, orderId: number) {
  const header = await trx
    .selectFrom('purchase_orders')
    .select(['supplier_id', 'notes', 'expected_at'])
    .where('id', '=', orderId)
    .where('company_id', '=', companyId)
    .executeTakeFirstOrThrow();
  const connection = await liveConnection(trx, companyId, header.supplier_id);
  const { order, lines } = await supplierOrder(trx, companyId, orderId, header.supplier_id, header.notes);
  const placed = await callSupplier(connection, (adapter, credentials) => adapter.placeOrder(credentials, order));
  for (const line of lines) {
    if (line.supplier_part_number !== line.part_number) {
      await trx
        .updateTable('purchase_order_items')
        .set({ supplier_part_number: line.part_number })
        .where('id', '=', line.id)
        .where('company_id', '=', companyId)
        .execute();
    }
  }
  await trx
    .updateTable('purchase_orders')
    .set({
      status: 'ordered',
      ordered_at: sql<Date>`now()`,
      sent_at: sql<Date>`now()`,
      supplier_order_ref: placed.reference.slice(0, 80),
      supplier_status: 'placed',
      supplier_status_note: null,
      expected_at: placed.expected_at ?? header.expected_at,
    })
    .where('id', '=', orderId)
    .where('company_id', '=', companyId)
    .execute();
  return placed;
}

/**
 * Asks the supplier how a sent order is getting on. Invoices it has issued electronically become draft supplier
 * invoices linked to the order (once each), to be checked and received like a scanned one.
 */
export async function checkPurchaseOrder(companyId: number, orderId: number, userId: number) {
  const header = await db()
    .selectFrom('purchase_orders')
    .select(['supplier_id', 'notes', 'supplier_order_ref'])
    .where('id', '=', orderId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!header) throw notFound('Purchase order');
  if (!header.supplier_order_ref) throw new HttpError(409, 'This order wasn’t sent to the supplier through Bayline.');
  const connection = await liveConnection(db(), companyId, header.supplier_id);
  const { order } = await supplierOrder(db(), companyId, orderId, header.supplier_id, header.notes);
  const update = await callSupplier(connection, (adapter, credentials) =>
    adapter.orderUpdate(credentials, { ...order, reference: header.supplier_order_ref! }),
  );

  return db()
    .transaction()
    .execute(async (trx) => {
      const current = await trx
        .selectFrom('purchase_orders')
        .select(['status', 'expected_at'])
        .where('id', '=', orderId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('purchase_orders')
        .set({
          supplier_status: update.status,
          supplier_status_note: update.note?.slice(0, 300) ?? null,
          supplier_checked_at: sql<Date>`now()`,
          expected_at: update.expected_at ?? current.expected_at,
        })
        .where('id', '=', orderId)
        .where('company_id', '=', companyId)
        .execute();

      const created: number[] = [];
      for (const extraction of update.invoices) {
        let read;
        try {
          read = tidy(extraction);
        } catch (error) {
          if (!(error instanceof InvoiceReadError)) throw error;
          console.warn(`Supplier connection: skipped an invoice for order ${orderId}: ${error.message}`);
          continue;
        }
        if (!read.invoice_number) continue; // Can't tell it apart from the next check's copy.
        const existing = await trx
          .selectFrom('supplier_invoices')
          .select('id')
          .where('company_id', '=', companyId)
          .where('supplier_id', '=', header.supplier_id)
          .where(sql<boolean>`lower(invoice_number) = lower(${read.invoice_number})`)
          .executeTakeFirst();
        if (existing) continue;
        const matched = await matchRead(trx, companyId, read, header.supplier_id);
        const open = (OPEN_ORDER_STATUSES as readonly string[]).includes(current.status);
        const { id } = await trx
          .insertInto('supplier_invoices')
          .values({
            company_id: companyId,
            supplier_id: header.supplier_id,
            purchase_order_id: open ? orderId : null,
            source: 'supplier',
            supplier_name_read: read.supplier_name,
            invoice_number: read.invoice_number,
            invoice_date: read.invoice_date,
            order_reference: read.order_reference,
            net_total: read.net_total,
            vat_total: read.vat_total,
            gross_total: read.gross_total,
            read_status: 'done',
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await replaceLines(trx, companyId, id, matched.lines);
        created.push(id);
      }
      return { status: update.status, invoices: created };
    });
}
