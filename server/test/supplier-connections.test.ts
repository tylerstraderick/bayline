import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { CatalogPartRow, PurchaseOrderResponse, SupplierConnectionsResponse, SupplierInvoiceResponse } from '../../shared/api';
import { resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { encryptCredentials } from '../lib/supplier-connections';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// Supplier trade account connections with the made-up test supplier (SUPPLIER_TEST_PROVIDER=on in tests): linking an
// account, searching the catalogue, adding parts to a draft order, sending it, and the supplier's invoice coming back.

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

type Client = Awaited<ReturnType<typeof signedInClient>>;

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
  const supplier = await db().insertInto('suppliers').values({ company_id: owner.companyId, name: 'TMF Coventry' }).returning('id').executeTakeFirstOrThrow();
  return { ...owner, c, supplierId: supplier.id };
}

const connect = (c: Client, supplierId: number, apiKey = 'secret-key-123') =>
  c.put(`/api/supplier-connections/${supplierId}`, { provider: 'test', credentials: { account_number: 'tmf-1001', api_key: apiKey } });

const order = async (c: Client, id: number): Promise<PurchaseOrderResponse> => (await c.get(`/api/purchase-orders/${id}`).expect(200)).body;

describe('supplier connections', () => {
  it('links a trade account after checking it with the supplier, and never returns the details', async () => {
    const { c, supplierId, companyId } = await setup();
    const session = await c.get('/api/auth/session').expect(200);
    expect(session.body.features.supplierConnections).toBe(true);

    const refused = await connect(c, supplierId, 'invalid').expect(422);
    expect(refused.body.details.fields['credentials.api_key']).toMatch(/refused/);
    const missing = await c.put(`/api/supplier-connections/${supplierId}`, { provider: 'test', credentials: { account_number: 'X' } }).expect(422);
    expect(missing.body.details.fields['credentials.api_key']).toBeTruthy();
    await c.put(`/api/supplier-connections/${supplierId}`, { provider: 'napa', credentials: { account_number: 'X', api_key: 'Y' } }).expect(422);

    const linked = await connect(c, supplierId).expect(200);
    expect(linked.body.connection).toMatchObject({ supplier_id: supplierId, provider: 'test', status: 'active', account_name: 'Test Motor Factors · account TMF-1001' });
    const list: SupplierConnectionsResponse = (await c.get('/api/supplier-connections').expect(200)).body;
    expect(list.enabled).toBe(true);
    expect(list.providers).toEqual([
      { provider: 'test', available: true },
      { provider: 'napa', available: false },
      { provider: 'euro_car_parts', available: false },
    ]);
    expect(JSON.stringify(list)).not.toContain('secret-key-123');
    const stored = await db().selectFrom('supplier_connections').select('credentials').where('company_id', '=', companyId).executeTakeFirstOrThrow();
    expect(stored.credentials).not.toContain('secret-key-123');
    const actions = await db().selectFrom('audit_log').select('action').where('company_id', '=', companyId).execute();
    expect(actions.map((row) => row.action)).toContain('supplier_connection.connected');

    await c.delete(`/api/supplier-connections/${supplierId}`).expect(204);
    expect((await c.get('/api/supplier-connections').expect(200)).body.connections).toEqual([]);
  });

  it('only lets owners link and unlink accounts, and needs the encryption key', async () => {
    const { c, supplierId, companyId } = await setup();
    const manager = await signedInClient((await addUserToCompany(companyId, 'manager')).email);
    await connect(manager, supplierId).expect(403);
    await connect(c, supplierId).expect(200);
    await manager.delete(`/api/supplier-connections/${supplierId}`).expect(403);
    await manager.post(`/api/supplier-connections/${supplierId}/check`).expect(200);
    const technician = await signedInClient((await addUserToCompany(companyId, 'technician')).email);
    await technician.get(`/api/supplier-connections/${supplierId}/search?q=oil`).expect(403);

    await withEnv({ SUPPLIER_CREDENTIALS_KEY: '' }, async () => {
      expect((await c.get('/api/supplier-connections').expect(200)).body.enabled).toBe(false);
      await connect(c, supplierId).expect(503);
    });
  });

  it('searches the catalogue and shows which parts are already stocked', async () => {
    const { c, supplierId, companyId } = await setup();
    await c.get(`/api/supplier-connections/${supplierId}/search?q=oil`).expect(409); // not connected yet
    await connect(c, supplierId).expect(200);
    await db().insertInto('stock_items').values({ company_id: companyId, sku: 'OF 220', name: 'Oil filter', quantity: 6 }).execute();

    await c.get(`/api/supplier-connections/${supplierId}/search?q=o`).expect(422);
    const rows: CatalogPartRow[] = (await c.get(`/api/supplier-connections/${supplierId}/search?q=oil%20filter`).expect(200)).body.rows;
    expect(rows.map((row) => row.part_number)).toEqual(['OF-220', 'OF-221']);
    expect(rows[0]).toMatchObject({ unit_cost: 6.5, stock: { sku: 'OF 220', quantity: 6 } });
    expect(rows[1]!.stock).toBeNull();
  });

  it('adds catalogue parts to a draft order at the supplier’s price', async () => {
    const { c, supplierId, companyId } = await setup();
    await connect(c, supplierId).expect(200);
    const first = await c.post(`/api/supplier-connections/${supplierId}/order-lines`, { part_number: 'bp1001', quantity: 2, unit_cost: 0.01 }).expect(201);
    expect(first.body.new_item).toBe(true);
    const again = await c.post(`/api/supplier-connections/${supplierId}/order-lines`, { part_number: 'BP-1001', quantity: 1 }).expect(201);
    expect(again.body).toMatchObject({ purchase_order_id: first.body.purchase_order_id, stock_item_id: first.body.stock_item_id, new_item: false });
    await c.post(`/api/supplier-connections/${supplierId}/order-lines`, { part_number: 'NOPE-1', quantity: 1 }).expect(422);

    const draft = await order(c, first.body.purchase_order_id);
    expect(draft.order.status).toBe('draft');
    expect(draft.lines).toEqual([expect.objectContaining({ description: 'Front brake pad set', quantity: 3, unit_cost: 24.5, supplier_part_number: 'BP-1001' })]);
    const item = await db().selectFrom('stock_items').selectAll().where('id', '=', first.body.stock_item_id).executeTakeFirstOrThrow();
    expect(item).toMatchObject({ company_id: companyId, sku: 'BP-1001', quantity: 0, cost_price: 24.5, sale_price: 0, supplier_id: supplierId });
  });

  it('sends an order, then turns the supplier’s invoice into a draft that receives into stock', async () => {
    const { c, supplierId, companyId } = await setup();
    await connect(c, supplierId).expect(200);
    const filter = await db()
      .insertInto('stock_items')
      .values({ company_id: companyId, sku: 'OF-220', name: 'Oil filter', quantity: 2, supplier_id: supplierId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { body: added } = await c.post(`/api/supplier-connections/${supplierId}/order-lines`, { part_number: 'WB-55', quantity: 2 }).expect(201);
    const orderId = added.purchase_order_id as number;
    // A line added by hand is sent with the stock item's SKU.
    const draft = await order(c, orderId);
    await c
      .put(`/api/purchase-orders/${orderId}`, {
        supplier_id: supplierId,
        lines: [...draft.lines.map((line) => ({ ...line })), { stock_item_id: filter.id, quantity: 4, unit_cost: 6.5 }],
      })
      .expect(200);

    await c.post(`/api/purchase-orders/${orderId}/check-supplier`).expect(409); // not sent yet
    await c.post(`/api/purchase-orders/${orderId}/place`, { send: true }).expect(200);
    const sent = await order(c, orderId);
    expect(sent.order).toMatchObject({ status: 'ordered', supplier_status: 'placed' });
    expect(sent.order.supplier_order_ref).toMatch(/^TMF-ORD-/);
    expect(sent.lines.map((line) => line.supplier_part_number)).toEqual(['WB-55', 'OF-220']);
    await c.post(`/api/purchase-orders/${orderId}/place`, { send: true }).expect(409);

    const checked = await c.post(`/api/purchase-orders/${orderId}/check-supplier`).expect(200);
    expect(checked.body.status).toBe('delivered');
    expect(checked.body.invoices).toHaveLength(1);
    // Checking again doesn't add the same invoice twice.
    expect((await c.post(`/api/purchase-orders/${orderId}/check-supplier`).expect(200)).body.invoices).toEqual([]);

    const invoice: SupplierInvoiceResponse = (await c.get(`/api/supplier-invoices/${checked.body.invoices[0]}`).expect(200)).body;
    expect(invoice.invoice).toMatchObject({ source: 'supplier', supplier_id: supplierId, purchase_order_id: orderId, read_status: 'done', file: null });
    expect(invoice.lines.map((line) => [line.part_number, line.stock_action, line.stock_item_id])).toEqual([
      ['WB-55', 'existing', added.stock_item_id],
      ['OF-220', 'existing', filter.id],
    ]);
    expect((await order(c, orderId)).invoices).toEqual([expect.objectContaining({ id: invoice.invoice.id, status: 'draft', source: 'supplier' })]);

    await c
      .put(`/api/supplier-invoices/${invoice.invoice.id}`, {
        ...invoice.invoice,
        receive: true,
        lines: invoice.lines.map((line) => ({ ...line, part_number: line.part_number ?? '' })),
      })
      .expect(200);
    const received = await order(c, orderId);
    expect(received.order.status).toBe('received');
    const quantities = await db().selectFrom('stock_items').select(['sku', 'quantity']).where('company_id', '=', companyId).orderBy('sku').execute();
    expect(quantities).toEqual([
      { sku: 'OF-220', quantity: 6 },
      { sku: 'WB-55', quantity: 2 },
    ]);
  });

  it('keeps the order a draft when the supplier refuses the account, and marks the connection for reconnecting', async () => {
    const { c, supplierId, companyId } = await setup();
    await connect(c, supplierId).expect(200);
    const { body: added } = await c.post(`/api/supplier-connections/${supplierId}/order-lines`, { part_number: 'SP-77', quantity: 4 }).expect(201);
    // The supplier revokes access: the saved key no longer works.
    await db()
      .updateTable('supplier_connections')
      .set({ credentials: encryptCredentials({ account_number: 'TMF-1001', api_key: 'invalid' }) })
      .where('company_id', '=', companyId)
      .execute();

    const refused = await c.post(`/api/purchase-orders/${added.purchase_order_id}/place`, { send: true }).expect(409);
    expect(refused.body.error).toMatch(/refused the trade account details/);
    expect((await order(c, added.purchase_order_id)).order.status).toBe('draft');
    const { connections } = (await c.get('/api/supplier-connections').expect(200)).body as SupplierConnectionsResponse;
    expect(connections[0]).toMatchObject({ status: 'failed', last_error: 'Test Motor Factors refused the API key.' });
    await c.get(`/api/supplier-connections/${supplierId}/search?q=oil`).expect(409);

    // Placing it without sending still works (ordered by phone).
    await c.post(`/api/purchase-orders/${added.purchase_order_id}/place`).expect(200);
    expect((await order(c, added.purchase_order_id)).order).toMatchObject({ status: 'ordered', supplier_order_ref: null });

    // Reconnecting with good details clears the failure.
    await connect(c, supplierId).expect(200);
    await c.get(`/api/supplier-connections/${supplierId}/search?q=oil`).expect(200);
  });

  it('keeps each garage’s connections and orders to itself', async () => {
    const a = await setup();
    await connect(a.c, a.supplierId).expect(200);
    const { body: added } = await a.c.post(`/api/supplier-connections/${a.supplierId}/order-lines`, { part_number: 'AF-410', quantity: 1 }).expect(201);
    await a.c.post(`/api/purchase-orders/${added.purchase_order_id}/place`, { send: true }).expect(200);

    const b = await createCompanyWithUser('Garage B');
    const cb = await signedInClient(b.email);
    expect((await cb.get('/api/supplier-connections').expect(200)).body.connections).toEqual([]);
    await connect(cb, a.supplierId).expect(404);
    await cb.get(`/api/supplier-connections/${a.supplierId}/search?q=oil`).expect(404);
    await cb.post(`/api/supplier-connections/${a.supplierId}/order-lines`, { part_number: 'AF-410', quantity: 1 }).expect(404);
    await cb.post(`/api/supplier-connections/${a.supplierId}/check`).expect(404);
    await cb.delete(`/api/supplier-connections/${a.supplierId}`).expect(404);
    await cb.post(`/api/purchase-orders/${added.purchase_order_id}/check-supplier`).expect(404);
  });
});
