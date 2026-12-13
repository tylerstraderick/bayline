import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

async function setup(name = 'Garage A') {
  const owner = await createCompanyWithUser(name);
  const c = await signedInClient(owner.email);
  const supplier = (await c.post('/api/suppliers', { name: 'Euro Car Parts', email: 'trade@example.com', account_reference: 'BAY001' }).expect(201))
    .body.id as number;
  const item = (
    await c
      .post('/api/stock', { name: 'Oil Filter', sku: 'FLT-OIL-001', supplier_id: supplier, quantity: 3, reorder_level: 5, cost_price: 4.2, sale_price: 11.5, location: 'B-12' })
      .expect(201)
  ).body.id as number;
  return { ...owner, c, supplier, item };
}

const movements = (itemId: number) =>
  db().selectFrom('stock_movements').select(['movement_type', 'quantity', 'reference']).where('stock_item_id', '=', itemId).orderBy('id').execute();

describe('stock items', () => {
  it('records opening stock as a movement and lists the item as low', async () => {
    const { c, item } = await setup();
    expect(await movements(item)).toEqual([{ movement_type: 'adjustment', quantity: 3, reference: 'Opening stock' }]);
    const list = (await c.get('/api/stock').expect(200)).body.rows;
    expect(list).toEqual([expect.objectContaining({ id: item, supplier: 'Euro Car Parts', quantity: 3, reorder_level: 5, on_order: 0 })]);
  });

  it('never edits quantity directly: details only, and stock checks record the difference', async () => {
    const { c, item, supplier } = await setup();
    await c
      .put(`/api/stock/${item}`, { name: 'Oil Filter (Golf)', sku: 'FLT-OIL-001', supplier_id: supplier, quantity: 999, reorder_level: 5, cost_price: 4.5, sale_price: 12 })
      .expect(200);
    expect((await db().selectFrom('stock_items').select(['quantity', 'name']).where('id', '=', item).executeTakeFirstOrThrow())).toEqual({
      quantity: 3,
      name: 'Oil Filter (Golf)',
    });

    await c.post(`/api/stock/${item}/adjust`, { counted: 7, reason: 'Stock check' }).expect(200);
    await c.post(`/api/stock/${item}/adjust`, { counted: 6, reason: 'Damaged in store' }).expect(200);
    await c.post(`/api/stock/${item}/adjust`, { counted: 6, reason: 'Recount' }).expect(422); // no change
    await c.post(`/api/stock/${item}/adjust`, { counted: 5 }).expect(422); // reason required
    expect((await db().selectFrom('stock_items').select('quantity').where('id', '=', item).executeTakeFirstOrThrow()).quantity).toBe(6);
    expect((await movements(item)).slice(1)).toEqual([
      { movement_type: 'adjustment', quantity: 4, reference: 'Stock check' },
      { movement_type: 'adjustment', quantity: -1, reference: 'Damaged in store' },
    ]);
    const detail = (await c.get(`/api/stock/${item}`).expect(200)).body;
    expect(detail.movements[0]).toMatchObject({ quantity: -1, reference: 'Damaged in store' });
  });

  it('rejects duplicate SKUs and another company’s supplier, and allows no supplier', async () => {
    const { c } = await setup('Garage A');
    const other = await setup('Garage B');
    const base = { name: 'Air Filter', reorder_level: 1, cost_price: 7, sale_price: 18 };
    const duplicate = await c.post('/api/stock', { ...base, sku: 'FLT-OIL-001' }).expect(409);
    expect(duplicate.body.details.fields.sku).toBeTruthy();
    await c.post('/api/stock', { ...base, sku: 'AIR-001', supplier_id: other.supplier }).expect(422);
    await c.post('/api/stock', { ...base, sku: 'AIR-001', supplier_id: '' }).expect(201);
    // Same SKU in another company is fine.
    await other.c.post('/api/stock', { ...base, sku: 'AIR-001' }).expect(201);
  });

  it('archived items leave the stock list and pickers but keep their history', async () => {
    const { c, item } = await setup();
    await c.post(`/api/stock/${item}/archive`, { archived: true }).expect(200);
    expect((await c.get('/api/stock')).body.rows).toEqual([]);
    expect((await c.get('/api/stock/options')).body.rows).toEqual([]);
    expect((await c.get('/api/stock?archived=1')).body.rows).toHaveLength(1);
    await c.get(`/api/stock/${item}`).expect(200);
    await c.post(`/api/stock/${item}/archive`, { archived: false }).expect(200);
    expect((await c.get('/api/stock')).body.rows).toHaveLength(1);
  });

  it('roles and tenant isolation', async () => {
    const a = await setup('Garage A');
    const b = await setup('Garage B');
    const technician = await addUserToCompany(a.companyId, 'technician');
    const advisor = await addUserToCompany(a.companyId, 'advisor');
    const asTech = await signedInClient(technician.email);
    const asAdvisor = await signedInClient(advisor.email);
    await asTech.get(`/api/stock/${a.item}`).expect(200);
    await asTech.post(`/api/stock/${a.item}/adjust`, { counted: 1, reason: 'x' }).expect(403);
    await asAdvisor.post(`/api/stock/${a.item}/adjust`, { counted: 1, reason: 'Count' }).expect(200);
    await asAdvisor.post('/api/suppliers', { name: 'GSF' }).expect(403); // suppliers: owner/manager only

    await b.c.get(`/api/stock/${a.item}`).expect(404);
    await b.c.post(`/api/stock/${a.item}/adjust`, { counted: 100, reason: 'x' }).expect(404);
    await b.c.put(`/api/suppliers/${a.supplier}`, { name: 'Hijacked' }).expect(404);
    expect((await b.c.get('/api/suppliers')).body.rows.map((row: { id: number }) => row.id)).toEqual([b.supplier]);
  });
});

describe('suppliers', () => {
  it('counts items and open orders, and rejects duplicate names', async () => {
    const { c, supplier, item } = await setup();
    await c.post('/api/purchase-orders', { supplier_id: supplier, lines: [{ stock_item_id: item, quantity: 10, unit_cost: 4.2 }], place: true }).expect(201);
    expect((await c.get('/api/suppliers')).body.rows).toEqual([expect.objectContaining({ id: supplier, items: 1, open_orders: 1 })]);
    await c.post('/api/suppliers', { name: 'Euro Car Parts' }).expect(409);
    await c.post('/api/suppliers', { name: 'GSF', email: 'not-email' }).expect(422);
  });
});

describe('purchase orders', () => {
  it('drafts, places, and receives in parts, updating stock and history', async () => {
    const { c, supplier, item } = await setup();
    const second = (await c.post('/api/stock', { name: 'Brake Pads', sku: 'PAD-F-002', supplier_id: supplier, reorder_level: 2, cost_price: 28, sale_price: 64 }).expect(201))
      .body.id as number;

    const { id } = (
      await c
        .post('/api/purchase-orders', {
          supplier_id: supplier,
          expected_at: '2026-10-05',
          notes: 'Deliver to rear door',
          lines: [{ stock_item_id: item, quantity: 10, unit_cost: 4.2 }],
        })
        .expect(201)
    ).body;
    let order = (await c.get(`/api/purchase-orders/${id}`)).body;
    expect(order.order).toMatchObject({ status: 'draft', notes: 'Deliver to rear door', expected_at: '2026-10-05' });

    // Edit the draft: add a line, then place it.
    await c
      .put(`/api/purchase-orders/${id}`, {
        supplier_id: supplier,
        expected_at: '2026-10-05',
        lines: [
          { stock_item_id: item, quantity: 10, unit_cost: 4.2 },
          { stock_item_id: second, quantity: 2, unit_cost: 28 },
        ],
        place: true,
      })
      .expect(200);
    order = (await c.get(`/api/purchase-orders/${id}`)).body;
    expect(order.order.status).toBe('ordered');
    expect(order.total).toBe(98);
    await c.put(`/api/purchase-orders/${id}`, { supplier_id: supplier, lines: [{ stock_item_id: item, quantity: 1, unit_cost: 1 }] }).expect(409);
    expect((await c.get(`/api/stock/${item}`)).body.item.on_order).toBe(10);

    const [filterLine, padLine] = order.lines;
    await c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: filterLine.id, quantity: 11 }] }).expect(422); // too many
    await c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: filterLine.id, quantity: 0 }] }).expect(422); // nothing
    const part = await c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: filterLine.id, quantity: 6 }, { id: padLine.id, quantity: 2 }] }).expect(200);
    expect(part.body.status).toBe('part_received');
    expect((await c.get(`/api/stock/${item}`)).body.item).toMatchObject({ quantity: 9, on_order: 4 });
    await c.post(`/api/purchase-orders/${id}/cancel`).expect(409); // part delivered

    const rest = await c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: filterLine.id, quantity: 4 }] }).expect(200);
    expect(rest.body.status).toBe('received');
    expect((await c.get(`/api/stock/${item}`)).body.item).toMatchObject({ quantity: 13, on_order: 0 });
    expect((await movements(item)).filter((m) => m.movement_type === 'receipt')).toEqual([
      { movement_type: 'receipt', quantity: 6, reference: `PO-${String(id).padStart(5, '0')}` },
      { movement_type: 'receipt', quantity: 4, reference: `PO-${String(id).padStart(5, '0')}` },
    ]);
    expect((await c.get(`/api/purchase-orders/${id}`)).body.order.received_at).toEqual(expect.any(String));
    await c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: filterLine.id, quantity: 1 }] }).expect(409); // closed
  });

  it('cancels unreceived orders, deletes drafts only', async () => {
    const { c, supplier, item } = await setup();
    const line = { stock_item_id: item, quantity: 1, unit_cost: 4.2 };
    const draft = (await c.post('/api/purchase-orders', { supplier_id: supplier, lines: [line] }).expect(201)).body.id;
    const placed = (await c.post('/api/purchase-orders', { supplier_id: supplier, lines: [line], place: true }).expect(201)).body.id;
    await c.post(`/api/purchase-orders/${draft}/receive`, { lines: [{ id: 1, quantity: 1 }] }).expect(409); // place first
    await c.delete(`/api/purchase-orders/${placed}`).expect(409);
    await c.delete(`/api/purchase-orders/${draft}`).expect(204);
    await c.post(`/api/purchase-orders/${placed}/cancel`).expect(200);
    expect((await c.get(`/api/stock/${item}`)).body.item.on_order).toBe(0);
    expect((await c.get('/api/purchase-orders?status=cancelled')).body.rows.map((row: { id: number }) => row.id)).toEqual([placed]);
  });

  it("refuses another company's supplier or parts (the PHP form trusted them), and is company-scoped", async () => {
    const a = await setup('Garage A');
    const b = await setup('Garage B');
    await a.c.post('/api/purchase-orders', { supplier_id: b.supplier, lines: [{ stock_item_id: a.item, quantity: 1, unit_cost: 1 }] }).expect(422);
    const wrongPart = await a.c.post('/api/purchase-orders', { supplier_id: a.supplier, lines: [{ stock_item_id: b.item, quantity: 1, unit_cost: 1 }] }).expect(422);
    expect(wrongPart.body.details.fields['lines.0.stock_item_id']).toBeTruthy();
    await a.c.post('/api/purchase-orders', { supplier_id: a.supplier, lines: [] }).expect(422);
    await a.c.post('/api/purchase-orders', { supplier_id: a.supplier, expected_at: '2026-02-30', lines: [{ stock_item_id: a.item, quantity: 1, unit_cost: 1 }] }).expect(422);

    const { id } = (await a.c.post('/api/purchase-orders', { supplier_id: a.supplier, lines: [{ stock_item_id: a.item, quantity: 5, unit_cost: 1 }], place: true }).expect(201)).body;
    await b.c.get(`/api/purchase-orders/${id}`).expect(404);
    await b.c.post(`/api/purchase-orders/${id}/receive`, { lines: [{ id: 1, quantity: 5 }] }).expect(404);
    await b.c.post(`/api/purchase-orders/${id}/cancel`).expect(404);
    expect((await b.c.get('/api/purchase-orders')).body.rows).toEqual([]);
  });
});
