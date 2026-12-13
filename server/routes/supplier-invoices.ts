import { Router, type RequestHandler } from 'express';
import { sql, type Transaction } from 'kysely';
import multer from 'multer';
import { z } from 'zod';
import type { SupplierInvoiceLine, SupplierInvoiceListRow, SupplierInvoiceResponse } from '../../shared/api';
import { ROLE_GROUPS, STOCK_ACTIONS, SUPPLIER_INVOICE_LINE_TYPES, normalisePartNumber, purchaseOrderRef } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import type { Database } from '../db/types';
import { audit } from '../lib/audit';
import { HttpError, idParam, isUniqueViolation, notFound, parseBody } from '../lib/http';
import { invoiceReaderEnabled } from '../lib/invoice-reader';
import { deleteFile, openFile, saveFile, sniffInvoiceType } from '../lib/storage';
import {
  OPEN_ORDER_STATUSES,
  READ_STARTED_ACTION,
  READ_TIMEOUT_MS,
  readAllowanceLeft,
  readsToday,
  replaceLines,
  startRead,
  type MatchedLine,
} from '../lib/supplier-invoices';
import { isIsoDate } from '../lib/time';

// Supplier invoices: upload a scan (read in the background by lib/invoice-reader.ts) or type one in, check it, then
// receive it into stock. Receiving adds stocked lines to stock with receipt movements at the invoice cost, creates
// stock items for new parts, and counts the parts against the linked purchase order. Front desk roles only: these
// are the business's costs.
export const supplierInvoicesRouter = Router();
supplierInvoicesRouter.use(requireRole(ROLE_GROUPS.frontDesk));

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

supplierInvoicesRouter.get('/', async (req, res) => {
  const status = req.query.status === 'draft' || req.query.status === 'received' ? req.query.status : null;
  let query = db()
    .selectFrom('supplier_invoices as i')
    .leftJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'i.supplier_id').onRef('s.company_id', '=', 'i.company_id'))
    .leftJoin('supplier_invoice_lines as l', (join) => join.onRef('l.supplier_invoice_id', '=', 'i.id').onRef('l.company_id', '=', 'i.company_id'))
    .select((eb) => [
      'i.id',
      'i.status',
      'i.supplier_id',
      's.name as supplier',
      'i.supplier_name_read',
      'i.invoice_number',
      'i.invoice_date',
      'i.read_status',
      eb.fn.count<number>('l.id').as('line_count'),
      sql<number>`coalesce(sum(round(l.quantity * l.unit_cost, 2)), 0)`.as('net'),
      isoTimestamp('i.created_at').as('created_at'),
      isoTimestamp('i.received_at').as('received_at'),
    ])
    .where('i.company_id', '=', company(req).id)
    .groupBy(['i.id', 's.name']);
  if (status) query = query.where('i.status', '=', status);
  const rows: SupplierInvoiceListRow[] = (await query.orderBy('i.created_at', 'desc').orderBy('i.id', 'desc').limit(500).execute()).map((row) => ({
    ...row,
    line_count: Number(row.line_count),
    net: round2(Number(row.net)),
  }));
  res.json({ rows });
});

supplierInvoicesRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const invoice = await db()
    .selectFrom('supplier_invoices as i')
    .leftJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'i.supplier_id').onRef('s.company_id', '=', 'i.company_id'))
    .select([
      'i.id',
      'i.status',
      'i.supplier_id',
      's.name as supplier',
      'i.supplier_name_read',
      'i.purchase_order_id',
      'i.invoice_number',
      'i.invoice_date',
      'i.order_reference',
      'i.net_total',
      'i.vat_total',
      'i.gross_total',
      'i.notes',
      'i.file_name',
      'i.mime_type',
      'i.file_size',
      'i.read_status',
      'i.read_error',
      'i.read_started_at',
      isoTimestamp('i.created_at').as('created_at'),
      isoTimestamp('i.received_at').as('received_at'),
    ])
    .where('i.id', '=', id)
    .where('i.company_id', '=', companyId)
    .executeTakeFirst();
  if (!invoice) throw notFound('Supplier invoice');

  const lines: SupplierInvoiceLine[] = (
    await db()
      .selectFrom('supplier_invoice_lines as l')
      .leftJoin('stock_items as st', (join) => join.onRef('st.id', '=', 'l.stock_item_id').onRef('st.company_id', '=', 'l.company_id'))
      .leftJoin('purchase_order_items as poi', (join) =>
        join.onRef('poi.id', '=', 'l.purchase_order_item_id').onRef('poi.company_id', '=', 'l.company_id'),
      )
      .select([
        'l.id',
        'l.line_type',
        'l.part_number',
        'l.description',
        'l.quantity',
        'l.unit_cost',
        'l.vat_rate',
        'l.stock_action',
        'l.stock_item_id',
        'st.sku as stock_sku',
        'st.name as stock_name',
        'st.sale_price as stock_sale_price',
        'l.purchase_order_item_id',
        'poi.quantity as order_quantity',
        'poi.received_quantity as order_received',
      ])
      .where('l.supplier_invoice_id', '=', id)
      .where('l.company_id', '=', companyId)
      .orderBy('l.position')
      .execute()
  ).map(({ order_quantity, order_received, ...line }) => ({
    ...line,
    order_outstanding: invoice.status === 'draft' && order_quantity !== null ? Math.max(0, round2(order_quantity - (order_received ?? 0))) : null,
  }));

  let duplicateOf: number | null = null;
  if (invoice.supplier_id && invoice.invoice_number) {
    const duplicate = await db()
      .selectFrom('supplier_invoices')
      .select('id')
      .where('company_id', '=', companyId)
      .where('supplier_id', '=', invoice.supplier_id)
      .where(sql<boolean>`lower(invoice_number) = lower(${invoice.invoice_number})`)
      .where('status', '=', 'received')
      .where('id', '<>', id)
      .executeTakeFirst();
    duplicateOf = duplicate?.id ?? null;
  }

  // A read still pending long after it started was lost with a restart: offer to try again.
  const lost = invoice.read_status === 'pending' && invoice.read_started_at && Date.now() - invoice.read_started_at.getTime() > READ_TIMEOUT_MS;
  const { file_name, mime_type, file_size, read_started_at: _startedAt, ...fields } = invoice;
  const body: SupplierInvoiceResponse = {
    invoice: {
      ...fields,
      file: file_name && mime_type ? { name: file_name, mime_type, size: file_size ?? 0 } : null,
      read_status: lost ? 'failed' : invoice.read_status,
      read_error: lost ? 'Reading the invoice took too long. Try again, or enter it by hand.' : invoice.read_error,
    },
    lines,
    duplicate_of: duplicateOf,
  };
  res.json(body);
});

/** The uploaded scan, shown beside the form while checking it. */
supplierInvoicesRouter.get('/:id/file', async (req, res) => {
  const invoice = await db()
    .selectFrom('supplier_invoices')
    .select(['stored_name', 'mime_type', 'file_name', 'file_size'])
    .where('id', '=', idParam(req))
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!invoice?.stored_name || !invoice.mime_type) throw notFound('Invoice file');
  const stream = openFile('supplier-invoices', invoice.stored_name);
  if (!stream) throw new HttpError(404, 'The invoice file is missing from storage.');
  const name = invoice.file_name ?? 'invoice';
  res.set({
    'Content-Type': invoice.mime_type,
    'Content-Length': String(invoice.file_size ?? ''),
    'Content-Disposition': `inline; filename="${name.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  stream.pipe(res);
});

// Upload ------------------------------------------------------------------------------------------

const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** The Claude API takes images up to 5 MB; the browser shrinks photos well below this before uploading. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UPLOAD_RULE = 'Use a PDF up to 10 MB, or a photo (JPG, PNG or WebP) up to 5 MB.';
const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: MAX_PDF_BYTES, files: 1, fields: 2 } });
const singleFile: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) return next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, UPLOAD_RULE));
    next(error);
  });
};

/** Starts reading if the reader is on and the company has reads left; otherwise records why not. */
async function beginRead(req: Parameters<RequestHandler>[0], companyId: number, invoiceId: number) {
  if (!invoiceReaderEnabled()) return;
  if (!readAllowanceLeft(await readsToday(companyId))) {
    await db()
      .updateTable('supplier_invoices')
      .set({ read_status: 'failed', read_error: "Today's invoice reading allowance is used up. Enter this invoice by hand, or read it tomorrow." })
      .where('id', '=', invoiceId)
      .where('company_id', '=', companyId)
      .execute();
    return;
  }
  const startedAt = new Date();
  await db()
    .updateTable('supplier_invoices')
    .set({ read_status: 'pending', read_error: null, read_started_at: startedAt })
    .where('id', '=', invoiceId)
    .where('company_id', '=', companyId)
    .execute();
  await audit(req, READ_STARTED_ACTION, 'supplier_invoice', invoiceId);
  startRead(companyId, invoiceId, startedAt);
}

/** Upload a scan, photo or PDF. Creates a draft and starts reading it; the page polls until it's read. */
supplierInvoicesRouter.post('/scan', singleFile, async (req, res) => {
  const companyId = company(req).id;
  const file = req.file;
  if (!file) throw new HttpError(422, 'Choose the invoice file.', { fields: { file: 'Choose the invoice file.' } });
  const mime = sniffInvoiceType(file.buffer);
  if (!mime) throw new HttpError(422, UPLOAD_RULE, { fields: { file: 'Unsupported file type.' } });
  if (mime !== 'application/pdf' && file.size > MAX_IMAGE_BYTES) throw new HttpError(413, UPLOAD_RULE, { fields: { file: 'This photo is too large.' } });

  const storedName = await saveFile('supplier-invoices', file.buffer);
  let id: number;
  try {
    ({ id } = await db()
      .insertInto('supplier_invoices')
      .values({
        company_id: companyId,
        file_name: file.originalname.replace(/[\\/\r\n"]/g, '_').slice(0, 255) || 'invoice',
        stored_name: storedName,
        mime_type: mime,
        file_size: file.size,
        created_by: userId(req),
      })
      .returning('id')
      .executeTakeFirstOrThrow());
  } catch (error) {
    await deleteFile('supplier-invoices', storedName);
    throw error;
  }
  await audit(req, 'supplier_invoice.uploaded', 'supplier_invoice', id);
  await beginRead(req, companyId, id);
  res.status(201).json({ id });
});

/** Read the scan again (after a failure, or to replace what was entered). */
supplierInvoicesRouter.post('/:id/read', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const invoice = await db()
    .selectFrom('supplier_invoices')
    .select(['status', 'stored_name', 'read_status', 'read_started_at'])
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!invoice) throw notFound('Supplier invoice');
  if (invoice.status !== 'draft') throw new HttpError(409, 'This invoice has been received.');
  if (!invoice.stored_name) throw new HttpError(409, 'There is no scan to read. Upload the invoice first.');
  if (!invoiceReaderEnabled()) throw new HttpError(409, 'Reading invoices is turned off.');
  const stillReading = invoice.read_status === 'pending' && invoice.read_started_at && Date.now() - invoice.read_started_at.getTime() <= READ_TIMEOUT_MS;
  if (stillReading) throw new HttpError(409, 'This invoice is still being read.');
  if (!readAllowanceLeft(await readsToday(companyId))) {
    throw new HttpError(429, "Today's invoice reading allowance is used up. Enter this invoice by hand, or read it tomorrow.");
  }
  await beginRead(req, companyId, id);
  res.status(202).json({ id });
});

// Save and receive --------------------------------------------------------------------------------

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => value || null);
const blankToNull = (value: unknown) => (value === '' || value === undefined ? null : value);
const optionalId = z.preprocess(blankToNull, z.coerce.number().int().positive().nullable());
const optionalMoney = z.preprocess(blankToNull, z.coerce.number({ message: 'Enter an amount.' }).min(-9_999_999).max(9_999_999).transform(round2).nullable());

const lineSchema = z.object({
  line_type: z.enum(SUPPLIER_INVOICE_LINE_TYPES).default('part'),
  part_number: optionalText(80),
  description: z.string().trim().min(1, 'Enter a description.').max(180),
  quantity: z.coerce.number({ message: 'Enter the quantity.' }).positive('Quantity must be more than zero.').max(99_999).transform(round2),
  unit_cost: z.coerce.number({ message: 'Enter the unit cost.' }).min(-9_999_999).max(9_999_999).transform(round2),
  vat_rate: z.coerce.number({ message: 'Enter the VAT rate.' }).min(0, 'Enter a VAT rate from 0 to 100.').max(100, 'Enter a VAT rate from 0 to 100.').default(20),
  stock_action: z.enum(STOCK_ACTIONS).default('none'),
  stock_item_id: optionalId.optional(),
});

const invoiceSchema = z.object({
  supplier_id: optionalId.optional(),
  purchase_order_id: optionalId.optional(),
  invoice_number: optionalText(80),
  invoice_date: z.preprocess(blankToNull, z.string().nullable().refine((value) => value === null || isIsoDate(value), { message: 'Enter a valid date.' })).optional(),
  order_reference: optionalText(80),
  net_total: optionalMoney.optional(),
  vat_total: optionalMoney.optional(),
  gross_total: optionalMoney.optional(),
  notes: optionalText(500),
  lines: z.array(lineSchema).max(200, 'An invoice can have up to 200 lines.').default([]),
  /** true = receive into stock now; false = save as a draft. */
  receive: z.boolean().default(false),
});
type InvoiceInput = z.infer<typeof invoiceSchema>;

const fieldError = (field: string, message: string, summary = 'Please check the highlighted fields and try again.') =>
  new HttpError(422, summary, { fields: { [field]: message } });

interface CheckedLine extends MatchedLine {
  purchase_order_item_id: number | null;
}

/** Checks references belong to the company and works out which purchase order line each part is on. */
async function checkInvoice(trx: Transaction<Database>, companyId: number, input: InvoiceInput) {
  let supplierId = input.supplier_id ?? null;
  const purchaseOrderId = input.purchase_order_id ?? null;
  if (supplierId) {
    const supplier = await trx.selectFrom('suppliers').select('id').where('id', '=', supplierId).where('company_id', '=', companyId).executeTakeFirst();
    if (!supplier) throw fieldError('supplier_id', 'Choose a supplier.');
  }
  let orderItems: { id: number; stock_item_id: number | null; quantity: number; received_quantity: number }[] = [];
  if (purchaseOrderId) {
    const order = await trx
      .selectFrom('purchase_orders')
      .select(['id', 'supplier_id', 'status'])
      .where('id', '=', purchaseOrderId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!order) throw fieldError('purchase_order_id', 'Choose one of your purchase orders.');
    if (!(OPEN_ORDER_STATUSES as readonly string[]).includes(order.status)) {
      throw fieldError('purchase_order_id', `${purchaseOrderRef(order.id)} isn't waiting for a delivery.`);
    }
    if (supplierId && order.supplier_id !== supplierId) throw fieldError('purchase_order_id', 'That order is with a different supplier.');
    supplierId = order.supplier_id;
    orderItems = await trx
      .selectFrom('purchase_order_items')
      .select(['id', 'stock_item_id', 'quantity', 'received_quantity'])
      .where('purchase_order_id', '=', purchaseOrderId)
      .where('company_id', '=', companyId)
      .orderBy('id')
      .execute();
  }

  const itemIds = [...new Set(input.lines.flatMap((line) => (line.stock_action === 'existing' && line.stock_item_id ? [line.stock_item_id] : [])))];
  const known = new Set(
    itemIds.length
      ? (await trx.selectFrom('stock_items').select('id').where('company_id', '=', companyId).where('id', 'in', itemIds).execute()).map((row) => row.id)
      : [],
  );
  const lines = input.lines.map((line, index): CheckedLine => {
    const base = {
      line_type: line.line_type,
      part_number: line.part_number,
      description: line.description,
      quantity: line.quantity,
      unit_cost: line.unit_cost,
      vat_rate: round2(line.vat_rate),
      purchase_order_item_id: null,
    };
    if (line.line_type === 'charge') return { ...base, stock_action: 'none', stock_item_id: null };
    if (line.unit_cost < 0) throw fieldError(`lines.${index}.unit_cost`, "A part's cost can't be negative.");
    if (line.stock_action === 'existing') {
      if (!line.stock_item_id || !known.has(line.stock_item_id)) throw fieldError(`lines.${index}.stock_item_id`, 'Choose the stock item.');
      const onOrder =
        orderItems.find((item) => item.stock_item_id === line.stock_item_id && item.received_quantity < item.quantity) ??
        orderItems.find((item) => item.stock_item_id === line.stock_item_id);
      return { ...base, stock_action: 'existing', stock_item_id: line.stock_item_id, purchase_order_item_id: onOrder?.id ?? null };
    }
    if (line.stock_action === 'new' && !line.part_number) {
      throw fieldError(`lines.${index}.part_number`, 'Enter the part number to use as the new SKU.');
    }
    return { ...base, stock_action: line.stock_action, stock_item_id: null };
  });
  return { supplierId, purchaseOrderId, lines };
}

/** Receiving needs the supplier, number, date and at least one line. */
function assertComplete(supplierId: number | null, input: InvoiceInput) {
  const fields: Record<string, string> = {};
  if (!supplierId) fields.supplier_id = 'Choose the supplier.';
  if (!input.invoice_number) fields.invoice_number = 'Enter the invoice number.';
  if (!input.invoice_date) fields.invoice_date = 'Enter the invoice date.';
  if (!input.lines.length) fields.lines = 'Add the lines from the invoice.';
  if (Object.keys(fields).length) throw new HttpError(422, 'Fill in the highlighted fields before receiving the invoice.', { fields });
}

/**
 * Books the invoice into stock. Parts on the linked purchase order count against what is still outstanding there:
 * anything already received against the order isn't added to stock twice.
 */
async function receive(trx: Transaction<Database>, companyId: number, invoiceId: number, invoiceNumber: string, supplierId: number, purchaseOrderId: number | null) {
  const lines = await trx
    .selectFrom('supplier_invoice_lines')
    .selectAll()
    .where('supplier_invoice_id', '=', invoiceId)
    .where('company_id', '=', companyId)
    .orderBy('position')
    .execute();
  const orderItems = purchaseOrderId
    ? await trx
        .selectFrom('purchase_order_items')
        .select(['id', 'quantity', 'received_quantity'])
        .where('purchase_order_id', '=', purchaseOrderId)
        .where('company_id', '=', companyId)
        .execute()
    : [];
  const changedOrderItems = new Set<number>();
  let newItems = 0;
  const reference = `Invoice ${invoiceNumber}`.slice(0, 120);

  for (const line of lines) {
    if (line.line_type !== 'part' || line.stock_action === 'none') continue;
    let stockItemId = line.stock_item_id;
    let action = line.stock_action;
    if (action === 'new') {
      const sku = line.part_number!;
      const existing = await trx
        .selectFrom('stock_items')
        .select('id')
        .where('company_id', '=', companyId)
        .where(sql<boolean>`lower(sku) = lower(${sku})`)
        .executeTakeFirst();
      if (existing) {
        stockItemId = existing.id;
        action = 'existing';
      } else {
        ({ id: stockItemId } = await trx
          .insertInto('stock_items')
          .values({ company_id: companyId, supplier_id: supplierId, sku, name: line.description, cost_price: line.unit_cost, sale_price: 0, quantity: 0 })
          .returning('id')
          .executeTakeFirstOrThrow());
        newItems++;
      }
    }
    const item = await trx
      .selectFrom('stock_items')
      .select(['id', 'supplier_id'])
      .where('id', '=', stockItemId!)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!item) throw new HttpError(409, `The stock item for "${line.description}" no longer exists. Choose another and try again.`);

    let booked = line.quantity;
    const orderItem = line.purchase_order_item_id ? orderItems.find((entry) => entry.id === line.purchase_order_item_id) : undefined;
    if (orderItem) {
      booked = Math.min(line.quantity, Math.max(0, round2(orderItem.quantity - orderItem.received_quantity)));
      if (booked > 0) {
        orderItem.received_quantity = round2(orderItem.received_quantity + booked);
        changedOrderItems.add(orderItem.id);
      }
    }
    await trx
      .updateTable('stock_items')
      .set((eb) => ({
        quantity: eb('quantity', '+', booked),
        // The latest price paid becomes the cost price used for job parts.
        cost_price: line.unit_cost,
        supplier_id: item.supplier_id ?? supplierId,
      }))
      .where('id', '=', item.id)
      .where('company_id', '=', companyId)
      .execute();
    if (booked > 0) {
      await trx
        .insertInto('stock_movements')
        .values({
          company_id: companyId,
          stock_item_id: item.id,
          movement_type: 'receipt',
          quantity: booked,
          unit_cost: line.unit_cost,
          supplier_invoice_id: invoiceId,
          reference,
        })
        .execute();
    }
    // Remember the match so this supplier's part number finds the same item on the next invoice.
    const partKey = normalisePartNumber(line.part_number);
    if (partKey) {
      await trx
        .insertInto('supplier_part_numbers')
        .values({ company_id: companyId, supplier_id: supplierId, part_number: partKey.slice(0, 80), stock_item_id: item.id })
        .onConflict((conflict) =>
          conflict.columns(['company_id', 'supplier_id', 'part_number']).doUpdateSet({ stock_item_id: item.id, updated_at: sql<Date>`now()` }),
        )
        .execute();
    }
    if (stockItemId !== line.stock_item_id || action !== line.stock_action) {
      await trx
        .updateTable('supplier_invoice_lines')
        .set({ stock_item_id: stockItemId, stock_action: action })
        .where('id', '=', line.id)
        .where('company_id', '=', companyId)
        .execute();
    }
  }

  let orderStatus: 'received' | 'part_received' | null = null;
  if (purchaseOrderId && changedOrderItems.size) {
    for (const orderItem of orderItems.filter((entry) => changedOrderItems.has(entry.id))) {
      await trx
        .updateTable('purchase_order_items')
        .set({ received_quantity: orderItem.received_quantity })
        .where('id', '=', orderItem.id)
        .where('company_id', '=', companyId)
        .execute();
    }
    orderStatus = orderItems.every((entry) => entry.received_quantity >= entry.quantity) ? 'received' : 'part_received';
    await trx
      .updateTable('purchase_orders')
      .set(orderStatus === 'received' ? { status: 'received', received_at: sql<Date>`now()` } : { status: 'part_received' })
      .where('id', '=', purchaseOrderId)
      .where('company_id', '=', companyId)
      .execute();
  }
  return { newItems, orderStatus };
}

async function save(req: Parameters<RequestHandler>[0], id: number | null, input: InvoiceInput) {
  const companyId = company(req).id;
  try {
    return await db()
      .transaction()
      .execute(async (trx) => {
        let readStatus: 'none' | 'pending' | 'done' | 'failed' = 'none';
        if (id !== null) {
          const current = await trx
            .selectFrom('supplier_invoices')
            .select(['status', 'read_status', 'read_started_at'])
            .where('id', '=', id)
            .where('company_id', '=', companyId)
            .forUpdate()
            .executeTakeFirst();
          if (!current) throw notFound('Supplier invoice');
          if (current.status !== 'draft') throw new HttpError(409, 'This invoice has already been received.');
          if (current.read_status === 'pending' && current.read_started_at && Date.now() - current.read_started_at.getTime() <= READ_TIMEOUT_MS) {
            throw new HttpError(409, 'This invoice is still being read. Wait for it to finish.');
          }
          // A lost read is over once the invoice has been saved by hand.
          readStatus = current.read_status === 'pending' ? 'failed' : current.read_status;
        }
        const checked = await checkInvoice(trx, companyId, input);
        if (input.receive) assertComplete(checked.supplierId, input);
        const header = {
          supplier_id: checked.supplierId,
          purchase_order_id: checked.purchaseOrderId,
          invoice_number: input.invoice_number,
          invoice_date: input.invoice_date ?? null,
          order_reference: input.order_reference,
          net_total: input.net_total ?? null,
          vat_total: input.vat_total ?? null,
          gross_total: input.gross_total ?? null,
          notes: input.notes,
        };
        let invoiceId: number;
        if (id === null) {
          ({ id: invoiceId } = await trx
            .insertInto('supplier_invoices')
            .values({ ...header, company_id: companyId, created_by: userId(req) })
            .returning('id')
            .executeTakeFirstOrThrow());
        } else {
          invoiceId = id;
          await trx
            .updateTable('supplier_invoices')
            .set({ ...header, read_status: readStatus })
            .where('id', '=', invoiceId)
            .where('company_id', '=', companyId)
            .execute();
        }
        await replaceLines(trx, companyId, invoiceId, checked.lines);

        if (!input.receive) {
          await audit(req, id === null ? 'supplier_invoice.created' : 'supplier_invoice.saved', 'supplier_invoice', invoiceId, trx);
          return { id: invoiceId, received: false as const };
        }
        const result = await receive(trx, companyId, invoiceId, input.invoice_number!, checked.supplierId!, checked.purchaseOrderId);
        await trx
          .updateTable('supplier_invoices')
          .set({ status: 'received', received_at: sql<Date>`now()`, received_by: userId(req) })
          .where('id', '=', invoiceId)
          .where('company_id', '=', companyId)
          .execute();
        await audit(req, 'supplier_invoice.received', 'supplier_invoice', invoiceId, trx);
        if (result.orderStatus) await audit(req, `purchase_order.${result.orderStatus}`, 'purchase_order', checked.purchaseOrderId, trx);
        return { id: invoiceId, received: true as const, new_items: result.newItems };
      });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new HttpError(409, 'An invoice with this number from this supplier has already been received.', {
        fields: { invoice_number: 'Already received.' },
      });
    }
    throw error;
  }
}

/** Enter an invoice by hand (saved as a draft, or received straight away). */
supplierInvoicesRouter.post('/', async (req, res) => {
  const result = await save(req, null, parseBody(invoiceSchema, req));
  res.status(201).json(result);
});

/** Save a draft (and optionally receive it in the same step). */
supplierInvoicesRouter.put('/:id', async (req, res) => {
  const id = idParam(req);
  res.json(await save(req, id, parseBody(invoiceSchema, req)));
});

/** Drafts can be deleted, with their scan. Received invoices are the record of stock bought. */
supplierInvoicesRouter.delete('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const storedName = await db()
    .transaction()
    .execute(async (trx) => {
      const invoice = await trx
        .selectFrom('supplier_invoices')
        .select(['status', 'stored_name'])
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!invoice) throw notFound('Supplier invoice');
      if (invoice.status !== 'draft') throw new HttpError(409, "Received invoices can't be deleted.");
      await trx.deleteFrom('supplier_invoices').where('id', '=', id).where('company_id', '=', companyId).execute();
      await audit(req, 'supplier_invoice.deleted', 'supplier_invoice', id, trx);
      return invoice.stored_name;
    });
  if (storedName) await deleteFile('supplier-invoices', storedName);
  res.status(204).end();
});
