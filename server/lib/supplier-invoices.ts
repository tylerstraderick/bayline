import { sql, type Kysely, type Transaction } from 'kysely';
import { normalisePartNumber, type StockAction } from '../../shared/domain';
import { config } from '../config';
import { db } from '../db';
import type { Database } from '../db/types';
import { InvoiceReadError, readInvoiceFile, type InvoiceFileType, type ReadInvoice } from './invoice-reader';
import { readStoredFile } from './storage';

// Supplier invoice helpers shared by routes/supplier-invoices.ts: matching what was read to the company's suppliers,
// parts and purchase orders, and reading scans in the background.

type Executor = Kysely<Database> | Transaction<Database>;

export const READ_STARTED_ACTION = 'supplier_invoice.read_started';
/** A read still "pending" after this long was lost (the process restarted); the page offers to try again. */
export const READ_TIMEOUT_MS = 3 * 60_000;
export const OPEN_ORDER_STATUSES = ['ordered', 'part_received'] as const;

const companyWords = /\b(ltd|limited|plc|llp|uk|co|company)\b/g;
const supplierKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(companyWords, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "PO-00012", "po 12", "PO12" → 12. */
export function purchaseOrderIdFrom(reference: string | null): number | null {
  const match = reference?.match(/\bPO[\s-]*0*(\d{1,9})\b/i);
  return match ? Number(match[1]) : null;
}

interface StockCandidate {
  id: number;
  sku: string;
  name: string;
  supplier_id: number | null;
  is_active: boolean;
}

/**
 * The company's stock item for an invoice line: one matched to this supplier part number on an earlier invoice, else
 * one whose SKU is the part number (preferring active items from this supplier). Lines without a part number match on
 * the exact name; lines with one never do, since a generic name like "Oil filter" covers many different parts.
 */
export function findStockItem(
  items: readonly StockCandidate[],
  partNumber: string | null,
  description: string,
  supplierId: number | null,
  remembered: ReadonlyMap<string, number> = new Map(),
) {
  const rank = (item: StockCandidate) => (item.is_active ? 2 : 0) + (supplierId !== null && item.supplier_id === supplierId ? 1 : 0);
  const best = (matches: StockCandidate[]) => matches.sort((a, b) => rank(b) - rank(a))[0];
  const key = normalisePartNumber(partNumber);
  if (key) {
    const rememberedId = remembered.get(key);
    const known = rememberedId === undefined ? undefined : items.find((item) => item.id === rememberedId);
    if (known) return known;
    const bySku = items.filter((item) => normalisePartNumber(item.sku) === key);
    return bySku.length ? best(bySku) : null;
  }
  const name = description.trim().toLowerCase();
  const byName = items.filter((item) => item.name.trim().toLowerCase() === name);
  return byName.length ? best(byName) : null;
}

export interface MatchedLine {
  line_type: 'part' | 'charge';
  part_number: string | null;
  description: string;
  quantity: number;
  unit_cost: number;
  vat_rate: number;
  stock_action: StockAction;
  stock_item_id: number | null;
}

/** Records that this supplier's part number is the given stock item, so later invoices and orders match it. */
export async function rememberPartNumber(trx: Executor, companyId: number, supplierId: number, partNumber: string | null, stockItemId: number) {
  const key = normalisePartNumber(partNumber).slice(0, 80);
  if (!key) return;
  await trx
    .insertInto('supplier_part_numbers')
    .values({ company_id: companyId, supplier_id: supplierId, part_number: key, stock_item_id: stockItemId })
    .onConflict((conflict) =>
      conflict.columns(['company_id', 'supplier_id', 'part_number']).doUpdateSet({ stock_item_id: stockItemId, updated_at: sql<Date>`now()` }),
    )
    .execute();
}

/** The company's part numbers for this supplier that were matched to stock items before (normalised → item id). */
export async function rememberedPartNumbers(executor: Executor, companyId: number, supplierId: number | null): Promise<Map<string, number>> {
  if (supplierId === null) return new Map();
  const rows = await executor
    .selectFrom('supplier_part_numbers')
    .select(['part_number', 'stock_item_id'])
    .where('company_id', '=', companyId)
    .where('supplier_id', '=', supplierId)
    .execute();
  return new Map(rows.map((row) => [row.part_number, row.stock_item_id]));
}

/**
 * Matches a read invoice to the company's records. Unmatched parts with a part number become new stock items.
 * knownSupplierId: the supplier is already known (an invoice the supplier sent itself), so don't match it by name.
 */
export async function matchRead(executor: Executor, companyId: number, read: ReadInvoice, knownSupplierId?: number) {
  const suppliers = await executor.selectFrom('suppliers').select(['id', 'name', 'account_reference']).where('company_id', '=', companyId).execute();
  const nameKey = read.supplier_name ? supplierKey(read.supplier_name) : '';
  const accountKey = normalisePartNumber(read.supplier_account);
  const supplier =
    (nameKey && suppliers.find((row) => supplierKey(row.name) === nameKey)) ||
    (accountKey && suppliers.find((row) => normalisePartNumber(row.account_reference) === accountKey)) ||
    null;
  const supplierId = knownSupplierId ?? (supplier ? supplier.id : null);

  let purchaseOrderId: number | null = null;
  const orderId = purchaseOrderIdFrom(read.order_reference);
  if (orderId) {
    const order = await executor
      .selectFrom('purchase_orders')
      .select(['id', 'supplier_id'])
      .where('id', '=', orderId)
      .where('company_id', '=', companyId)
      .where('status', 'in', OPEN_ORDER_STATUSES)
      .executeTakeFirst();
    if (order && (supplierId === null || order.supplier_id === supplierId)) purchaseOrderId = order.id;
  }

  const items = await executor.selectFrom('stock_items').select(['id', 'sku', 'name', 'supplier_id', 'is_active']).where('company_id', '=', companyId).execute();
  const remembered = await rememberedPartNumbers(executor, companyId, supplierId);
  const lines = read.lines.map((line): MatchedLine => {
    if (line.line_type === 'charge') return { ...line, stock_action: 'none', stock_item_id: null };
    const item = findStockItem(items, line.part_number, line.description, supplierId, remembered);
    if (item) return { ...line, stock_action: 'existing', stock_item_id: item.id };
    return { ...line, stock_action: line.part_number ? 'new' : 'none', stock_item_id: null };
  });
  return { supplierId, purchaseOrderId, lines };
}

/** Writes an invoice's lines in order, replacing any already there. */
export async function replaceLines(
  trx: Transaction<Database>,
  companyId: number,
  invoiceId: number,
  lines: readonly (MatchedLine & { purchase_order_item_id?: number | null })[],
) {
  await trx.deleteFrom('supplier_invoice_lines').where('supplier_invoice_id', '=', invoiceId).where('company_id', '=', companyId).execute();
  if (!lines.length) return;
  await trx
    .insertInto('supplier_invoice_lines')
    .values(
      lines.map((line, index) => ({
        company_id: companyId,
        supplier_invoice_id: invoiceId,
        position: index + 1,
        line_type: line.line_type,
        part_number: line.part_number,
        description: line.description,
        quantity: line.quantity,
        unit_cost: line.unit_cost,
        vat_rate: line.vat_rate,
        stock_action: line.stock_action,
        stock_item_id: line.stock_item_id,
        purchase_order_item_id: line.purchase_order_item_id ?? null,
      })),
    )
    .execute();
}

/** Reads used by the company in the last 24 hours (each one is audited when it starts). */
export async function readsToday(companyId: number): Promise<number> {
  const row = await db()
    .selectFrom('audit_log')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('company_id', '=', companyId)
    .where('action', '=', READ_STARTED_ACTION)
    .where('created_at', '>', new Date(Date.now() - 24 * 3600_000))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export function readAllowanceLeft(used: number): boolean {
  return used < config().INVOICE_READS_PER_DAY;
}

const inFlight = new Set<Promise<void>>();

/**
 * Reads the invoice's file in the background (it can take half a minute). The caller has already set read_status to
 * pending with this read_started_at; the result is only written if that is still the current read of a draft.
 */
export function startRead(companyId: number, invoiceId: number, startedAt: Date): void {
  const run = runRead(companyId, invoiceId, startedAt).finally(() => inFlight.delete(run));
  inFlight.add(run);
}

/** Tests: wait for background reads to finish. */
export async function settleInvoiceReadsForTests(): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight]);
}

async function runRead(companyId: number, invoiceId: number, startedAt: Date): Promise<void> {
  try {
    const invoice = await db()
      .selectFrom('supplier_invoices')
      .select(['stored_name', 'mime_type'])
      .where('id', '=', invoiceId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!invoice?.stored_name || !invoice.mime_type) return;
    const data = await readStoredFile('supplier-invoices', invoice.stored_name);
    if (!data) throw new InvoiceReadError('The uploaded file is missing. Upload the invoice again.');
    const read = await readInvoiceFile(data, invoice.mime_type as InvoiceFileType);

    await db()
      .transaction()
      .execute(async (trx) => {
        const current = await trx
          .selectFrom('supplier_invoices')
          .select('id')
          .where('id', '=', invoiceId)
          .where('company_id', '=', companyId)
          .where('status', '=', 'draft')
          .where('read_status', '=', 'pending')
          .where('read_started_at', '=', startedAt)
          .forUpdate()
          .executeTakeFirst();
        if (!current) return; // Deleted, received, or read again since.
        const matched = await matchRead(trx, companyId, read);
        await trx
          .updateTable('supplier_invoices')
          .set({
            supplier_id: matched.supplierId,
            purchase_order_id: matched.purchaseOrderId,
            supplier_name_read: read.supplier_name,
            invoice_number: read.invoice_number,
            invoice_date: read.invoice_date,
            order_reference: read.order_reference,
            net_total: read.net_total,
            vat_total: read.vat_total,
            gross_total: read.gross_total,
            read_status: 'done',
            read_error: null,
          })
          .where('id', '=', invoiceId)
          .where('company_id', '=', companyId)
          .execute();
        await replaceLines(trx, companyId, invoiceId, matched.lines);
      });
  } catch (error) {
    if (!(error instanceof InvoiceReadError)) console.error('Invoice reader: failed', error);
    const message =
      error instanceof InvoiceReadError ? error.message : "The invoice couldn't be read just now. Try again in a minute, or enter it by hand.";
    await db()
      .updateTable('supplier_invoices')
      .set({ read_status: 'failed', read_error: message.slice(0, 300) })
      .where('id', '=', invoiceId)
      .where('company_id', '=', companyId)
      .where('read_status', '=', 'pending')
      .where('read_started_at', '=', startedAt)
      .execute()
      .catch((updateError) => console.error('Invoice reader: could not record the failure', updateError));
  }
}
