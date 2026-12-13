import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupplierInvoiceLine, SupplierInvoiceResponse } from '../../shared/api';
import { config, resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { tidy } from '../lib/invoice-reader';
import { findStockItem, purchaseOrderIdFrom, settleInvoiceReadsForTests } from '../lib/supplier-invoices';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// Supplier invoices: scan upload and reading (INVOICE_READER=fake in tests; the Claude tests mock fetch), review,
// and receiving into stock.

beforeEach(async () => {
  await resetDatabase();
});

afterEach(async () => {
  await settleInvoiceReadsForTests();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const photo = () => Buffer.concat([PNG, randomBytes(64)]);
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(64)]);

async function withEnv<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetConfigForTests();
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfigForTests();
  }
}

async function setup() {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const supplier = await db()
    .insertInto('suppliers')
    .values({ company_id: owner.companyId, name: 'Test Motor Factors', account_reference: 'TMF-1001' })
    .returning('id')
    .executeTakeFirstOrThrow();
  // Printed as "BP-1001" on the invoice.
  const pads = await db()
    .insertInto('stock_items')
    .values({ company_id: owner.companyId, sku: 'bp 1001', name: 'Brake pads (front)', quantity: 3, cost_price: 20, sale_price: 45 })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { ...owner, c, supplierId: supplier.id, padsId: pads.id };
}

async function scan(c: Awaited<ReturnType<typeof signedInClient>>, file = photo(), type = 'image/png') {
  const response = await c.upload('/api/supplier-invoices/scan', 'file', file, type === 'application/pdf' ? 'invoice.pdf' : 'invoice.png', type).expect(201);
  await settleInvoiceReadsForTests();
  const detail: SupplierInvoiceResponse = (await c.get(`/api/supplier-invoices/${response.body.id}`).expect(200)).body;
  return { id: response.body.id as number, ...detail };
}

/** The review form sends back what it was given. */
const asRequest = (detail: SupplierInvoiceResponse, receive: boolean) => ({
  supplier_id: detail.invoice.supplier_id,
  purchase_order_id: detail.invoice.purchase_order_id,
  invoice_number: detail.invoice.invoice_number ?? '',
  invoice_date: detail.invoice.invoice_date ?? '',
  order_reference: detail.invoice.order_reference ?? '',
  net_total: detail.invoice.net_total,
  vat_total: detail.invoice.vat_total,
  gross_total: detail.invoice.gross_total,
  notes: '',
  receive,
  lines: detail.lines.map((line: SupplierInvoiceLine) => ({
    line_type: line.line_type,
    part_number: line.part_number ?? '',
    description: line.description,
    quantity: line.quantity,
    unit_cost: line.unit_cost,
    vat_rate: line.vat_rate,
    stock_action: line.stock_action,
    stock_item_id: line.stock_item_id,
  })),
});

const stock = (companyId: number, sku: string) =>
  db().selectFrom('stock_items').selectAll().where('company_id', '=', companyId).where('sku', '=', sku).executeTakeFirst();

describe('scanning a supplier invoice', () => {
  it('reads the scan and matches the supplier and parts', async () => {
    const { c, supplierId, padsId } = await setup();
    expect((await c.get('/api/auth/session').expect(200)).body.features).toMatchObject({ invoiceReader: true });

    const read = await scan(c);
    expect(read.invoice).toMatchObject({
      status: 'draft',
      read_status: 'done',
      supplier_id: supplierId,
      supplier_name_read: 'Test Motor Factors Ltd',
      net_total: 86,
      file: { mime_type: 'image/png', name: 'invoice.png' },
    });
    expect(read.invoice.invoice_number).toMatch(/^TMF[0-9A-F]{6}$/);
    expect(read.lines.map((line) => [line.part_number, line.stock_action, line.stock_item_id])).toEqual([
      ['BP-1001', 'existing', padsId],
      ['OF-220', 'new', null],
      ['WB-55', 'new', null],
      [null, 'none', null],
    ]);
    expect(read.lines[3]).toMatchObject({ line_type: 'charge', description: 'Delivery' });

    const file = await c.get(`/api/supplier-invoices/${read.id}/file`).expect(200);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.headers['cache-control']).toBe('private, no-store');
  });

  it('keeps the upload but leaves it to be typed in when reading is off', async () => {
    await withEnv({ INVOICE_READER: 'none' }, async () => {
      const { c } = await setup();
      expect((await c.get('/api/auth/session').expect(200)).body.features).toMatchObject({ invoiceReader: false });
      const read = await scan(c, pdf(), 'application/pdf');
      expect(read.invoice).toMatchObject({ read_status: 'none', file: { mime_type: 'application/pdf' } });
      expect(read.lines).toEqual([]);
      await c.post(`/api/supplier-invoices/${read.id}/read`).expect(409);
    });
  });

  it('refuses files that are not a PDF or photo', async () => {
    const { c } = await setup();
    const response = await c.upload('/api/supplier-invoices/scan', 'file', Buffer.from('hello'), 'invoice.txt', 'text/plain').expect(422);
    expect(response.body.details.fields.file).toBe('Unsupported file type.');
  });

  it('stops reading after the daily allowance and says so', async () => {
    await withEnv({ INVOICE_READS_PER_DAY: '1' }, async () => {
      const { c } = await setup();
      expect((await scan(c)).invoice.read_status).toBe('done');
      const second = await scan(c);
      expect(second.invoice.read_status).toBe('failed');
      expect(second.invoice.read_error).toMatch(/allowance/);
      await c.post(`/api/supplier-invoices/${second.id}/read`).expect(429);
    });
  });
});

describe('receiving a supplier invoice', () => {
  it('adds parts to stock at the invoice cost and creates new stock items', async () => {
    const { c, companyId, padsId, supplierId } = await setup();
    const read = await scan(c);
    const result = await c.put(`/api/supplier-invoices/${read.id}`, asRequest(read, true)).expect(200);
    expect(result.body).toMatchObject({ received: true, new_items: 2 });

    const pads = await stock(companyId, 'bp 1001');
    expect(pads).toMatchObject({ quantity: 5, cost_price: 24.5, sale_price: 45 });
    const filters = await stock(companyId, 'OF-220');
    expect(filters).toMatchObject({ name: 'Oil filter', quantity: 4, cost_price: 6.5, sale_price: 0, supplier_id: supplierId });
    expect(await stock(companyId, 'Delivery')).toBeUndefined();

    const movements = await db()
      .selectFrom('stock_movements')
      .select(['stock_item_id', 'movement_type', 'quantity', 'unit_cost', 'supplier_invoice_id', 'reference'])
      .where('company_id', '=', companyId)
      .where('movement_type', '=', 'receipt')
      .orderBy('id')
      .execute();
    expect(movements).toEqual([
      { stock_item_id: padsId, movement_type: 'receipt', quantity: 2, unit_cost: 24.5, supplier_invoice_id: read.id, reference: `Invoice ${read.invoice.invoice_number}` },
      expect.objectContaining({ stock_item_id: filters!.id, quantity: 4, unit_cost: 6.5 }),
      expect.objectContaining({ quantity: 1, unit_cost: 6 }),
    ]);

    const detail: SupplierInvoiceResponse = (await c.get(`/api/supplier-invoices/${read.id}`).expect(200)).body;
    expect(detail.invoice.status).toBe('received');
    expect(detail.lines[1]).toMatchObject({ stock_item_id: filters!.id, stock_sku: 'OF-220', stock_sale_price: 0 });
    const list = (await c.get('/api/supplier-invoices?status=received').expect(200)).body.rows;
    expect(list).toEqual([expect.objectContaining({ id: read.id, supplier: 'Test Motor Factors', line_count: 4, net: 86 })]);

    // Received invoices are final.
    await c.put(`/api/supplier-invoices/${read.id}`, asRequest(read, true)).expect(409);
    await c.delete(`/api/supplier-invoices/${read.id}`).expect(409);
  });

  it("remembers which stock item a supplier's part number was matched to", async () => {
    const { c, companyId } = await setup();
    const ownFilter = await db()
      .insertInto('stock_items')
      .values({ company_id: companyId, sku: 'FLT-OIL-001', name: 'Oil filter (Ford)', quantity: 1 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const first = await scan(c);
    expect(first.lines[1]).toMatchObject({ part_number: 'OF-220', stock_action: 'new' });
    const request = asRequest(first, true);
    request.lines[1] = { ...request.lines[1]!, stock_action: 'existing', stock_item_id: ownFilter.id };
    await c.put(`/api/supplier-invoices/${first.id}`, request).expect(200);
    expect(await stock(companyId, 'OF-220')).toBeUndefined();
    expect((await stock(companyId, 'FLT-OIL-001'))!.quantity).toBe(5);

    const next = await scan(c);
    expect(next.lines[1]).toMatchObject({ stock_action: 'existing', stock_item_id: ownFilter.id });
  });

  it("won't receive the same supplier invoice twice", async () => {
    const { c } = await setup();
    const file = photo();
    const first = await scan(c, file);
    await c.put(`/api/supplier-invoices/${first.id}`, asRequest(first, true)).expect(200);
    const second = await scan(c, file);
    expect(second.duplicate_of).toBe(first.id);
    const response = await c.put(`/api/supplier-invoices/${second.id}`, asRequest(second, true)).expect(409);
    expect(response.body.details.fields.invoice_number).toBe('Already received.');
  });

  it('counts parts against the linked purchase order without adding them to stock twice', async () => {
    const { c, companyId, supplierId, padsId } = await setup();
    const order = (
      await c.post('/api/purchase-orders', { supplier_id: supplierId, place: true, lines: [{ stock_item_id: padsId, quantity: 2, unit_cost: 22 }] }).expect(201)
    ).body;
    const line = (await c.get(`/api/purchase-orders/${order.id}`).expect(200)).body.lines[0];
    // One set arrived and was booked in against the order before the invoice turned up.
    await c.post(`/api/purchase-orders/${order.id}/receive`, { lines: [{ id: line.id, quantity: 1 }] }).expect(200);
    expect((await stock(companyId, 'bp 1001'))!.quantity).toBe(4);

    const created = await c
      .post('/api/supplier-invoices', {
        supplier_id: supplierId,
        purchase_order_id: order.id,
        invoice_number: 'INV-77',
        invoice_date: '2026-12-10',
        lines: [{ line_type: 'part', part_number: 'BP-1001', description: 'Front brake pads', quantity: 2, unit_cost: 24.5, vat_rate: 20, stock_action: 'existing', stock_item_id: padsId }],
      })
      .expect(201);
    const draft: SupplierInvoiceResponse = (await c.get(`/api/supplier-invoices/${created.body.id}`).expect(200)).body;
    expect(draft.lines[0]).toMatchObject({ purchase_order_item_id: line.id, order_outstanding: 1 });

    await c.put(`/api/supplier-invoices/${created.body.id}`, asRequest(draft, true)).expect(200);
    expect((await stock(companyId, 'bp 1001'))!.quantity).toBe(5);
    const updated = (await c.get(`/api/purchase-orders/${order.id}`).expect(200)).body;
    expect(updated.order.status).toBe('received');
    expect(updated.lines[0].received_quantity).toBe(2);
  });

  it('checks the invoice before receiving it', async () => {
    const { c, supplierId, padsId } = await setup();
    const other = await createCompanyWithUser('Garage B');
    const theirItem = await db()
      .insertInto('stock_items')
      .values({ company_id: other.companyId, sku: 'X1', name: 'Theirs' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const part = { line_type: 'part', part_number: 'BP-1001', description: 'Pads', quantity: 1, unit_cost: 10, vat_rate: 20, stock_action: 'existing', stock_item_id: padsId };

    const incomplete = await c.post('/api/supplier-invoices', { receive: true, lines: [part] }).expect(422);
    expect(Object.keys(incomplete.body.details.fields).sort()).toEqual(['invoice_date', 'invoice_number', 'supplier_id']);

    const header = { supplier_id: supplierId, invoice_number: 'A1', invoice_date: '2026-12-01' };
    const foreign = await c.post('/api/supplier-invoices', { ...header, lines: [{ ...part, stock_item_id: theirItem.id }] }).expect(422);
    expect(foreign.body.details.fields['lines.0.stock_item_id']).toBe('Choose the stock item.');
    const negative = await c.post('/api/supplier-invoices', { ...header, lines: [{ ...part, unit_cost: -1 }] }).expect(422);
    expect(negative.body.details.fields['lines.0.unit_cost']).toBeTruthy();
    const noSku = await c.post('/api/supplier-invoices', { ...header, lines: [{ ...part, stock_action: 'new', part_number: '' }] }).expect(422);
    expect(noSku.body.details.fields['lines.0.part_number']).toBeTruthy();

    // A discount line can be negative; drafts can be saved incomplete.
    await c
      .post('/api/supplier-invoices', { lines: [{ line_type: 'charge', description: 'Loyalty discount', quantity: 1, unit_cost: -5, vat_rate: 20, stock_action: 'existing' }] })
      .expect(201);
  });

  it('keeps each garage to its own invoices', async () => {
    const { c, companyId } = await setup();
    const read = await scan(c);
    const other = await createCompanyWithUser('Garage B');
    const theirs = await signedInClient(other.email);
    await theirs.get(`/api/supplier-invoices/${read.id}`).expect(404);
    await theirs.get(`/api/supplier-invoices/${read.id}/file`).expect(404);
    await theirs.put(`/api/supplier-invoices/${read.id}`, asRequest(read, false)).expect(404);
    await theirs.delete(`/api/supplier-invoices/${read.id}`).expect(404);
    expect((await theirs.get('/api/supplier-invoices').expect(200)).body.rows).toEqual([]);

    const technician = await addUserToCompany(companyId, 'technician');
    await (await signedInClient(technician.email)).get('/api/supplier-invoices').expect(403);
  });

  it('deletes a draft and its scan', async () => {
    const { c } = await setup();
    const read = await scan(c);
    const { stored_name } = await db().selectFrom('supplier_invoices').select('stored_name').where('id', '=', read.id).executeTakeFirstOrThrow();
    const file = path.join(config().STORAGE_DIR, 'supplier-invoices', stored_name!);
    expect(existsSync(file)).toBe(true);
    await c.delete(`/api/supplier-invoices/${read.id}`).expect(204);
    expect(existsSync(file)).toBe(false);
  });
});

describe('reading with Claude', () => {
  const reply = (output: object, stopReason = 'end_turn') =>
    new Response(
      JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: JSON.stringify(output) }],
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const invoice = {
    document_type: 'invoice',
    supplier_name: 'Test Motor Factors',
    supplier_account: null,
    invoice_number: ' INV 5521 ',
    invoice_date: '2026-12-09',
    order_reference: 'PO-00999',
    lines: [
      { line_type: 'part', part_number: 'BP-1001', description: 'Brake pads', quantity: 2, unit_cost: 24.499, vat_rate: 20 },
      { line_type: 'part', part_number: null, description: '', quantity: 1, unit_cost: 3, vat_rate: 20 },
    ],
    net_total: 49,
    vat_total: 9.8,
    gross_total: 58.8,
  };

  it('sends the file and stores the tidied answer', async () => {
    await withEnv({ INVOICE_READER: 'claude', ANTHROPIC_API_KEY: 'test-key' }, async () => {
      const { c, supplierId, padsId } = await setup();
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(invoice));
      const read = await scan(c, pdf(), 'application/pdf');
      expect(read.invoice).toMatchObject({ read_status: 'done', supplier_id: supplierId, invoice_number: 'INV 5521', invoice_date: '2026-12-09', purchase_order_id: null });
      // The line with no description or part number is dropped; costs are rounded to pence.
      expect(read.lines).toEqual([expect.objectContaining({ part_number: 'BP-1001', unit_cost: 24.5, stock_action: 'existing', stock_item_id: padsId })]);

      const [url, init] = fetchMock.mock.calls[0]!;
      expect(String(url)).toBe('https://api.anthropic.com/v1/messages');
      const body = JSON.parse(String(init!.body));
      expect(body).toMatchObject({ model: 'claude-opus-5-5', fallbacks: 'default', output_config: { effort: 'medium', format: { type: 'json_schema' } } });
      expect(body.messages[0].content[0]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf' } });
      const headers = new Headers(init!.headers as ConstructorParameters<typeof Headers>[0]);
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    });
  });

  it('explains reads that fail', async () => {
    await withEnv({ INVOICE_READER: 'claude', ANTHROPIC_API_KEY: 'test-key' }, async () => {
      const { c } = await setup();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply({ ...invoice, document_type: 'credit_note', lines: [] }));
      expect((await scan(c)).invoice).toMatchObject({ read_status: 'failed', read_error: expect.stringMatching(/credit note/) });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const failed = await scan(c);
      expect(failed.invoice.read_status).toBe('failed');
      expect(failed.invoice.read_error).not.toMatch(/key/i);

      // Read again, this time successfully.
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(invoice));
      await c.post(`/api/supplier-invoices/${failed.id}/read`).expect(202);
      await settleInvoiceReadsForTests();
      expect((await c.get(`/api/supplier-invoices/${failed.id}`).expect(200)).body.invoice.read_status).toBe('done');
    });
  });

  it('turns what was read into usable values', () => {
    const tidied = tidy({ ...invoice, invoice_date: '09/12/2026', lines: [{ ...invoice.lines[0]!, vat_rate: 140, quantity: -1 }, { ...invoice.lines[0]!, vat_rate: 140 }] } as never);
    expect(tidied.invoice_date).toBeNull();
    expect(tidied.lines).toEqual([expect.objectContaining({ quantity: 2, vat_rate: 20 })]);
    expect(() => tidy({ ...invoice, document_type: 'other', lines: [] } as never)).toThrow(/supplier invoice/);
  });
});

describe('matching helpers', () => {
  it('finds purchase order numbers and stock items', () => {
    expect(purchaseOrderIdFrom('Your ref: PO-00012')).toBe(12);
    expect(purchaseOrderIdFrom('po 7')).toBe(7);
    expect(purchaseOrderIdFrom('ORDER 12')).toBeNull();
    const items = [
      { id: 1, sku: 'OF220', name: 'Oil filter', supplier_id: 5, is_active: false },
      { id: 2, sku: 'of-220', name: 'Oil filter', supplier_id: 5, is_active: true },
      { id: 3, sku: 'X', name: 'Wiper blade 22in', supplier_id: null, is_active: true },
    ];
    expect(findStockItem(items, 'OF 220', '', 5)?.id).toBe(2);
    expect(findStockItem(items, null, 'wiper blade 22in ', null)?.id).toBe(3);
    expect(findStockItem(items, 'NOPE', 'Nope', null)).toBeNull();
    // A part number that matches no SKU doesn't fall back to the name...
    expect(findStockItem(items, 'WB-22', 'Wiper blade 22in', null)).toBeNull();
    // ...unless this supplier's part number was matched to an item before.
    expect(findStockItem(items, 'wb 22', 'Wiper blade 22in', null, new Map([['WB22', 3]]))?.id).toBe(3);
  });
});
