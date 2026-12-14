import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { PurchaseOrderListRow, PurchaseOrderResponse, StockOption } from '../../../shared/api';
import {
  PURCHASE_ORDER_STATUS_LABELS,
  purchaseOrderRef,
  suggestedOrderQuantity,
  SUPPLIER_INVOICE_STATUS_LABELS,
  SUPPLIER_ORDER_STATUS_LABELS,
  type PurchaseOrderStatus,
} from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { addDays, addedDate, money } from '../format';
import { StockSubnav, useCanManageStock } from './stock';
import { useActiveConnection } from './supplier-connections';

const qty = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));
const shortDate = (isoDate: string | null) => (isoDate ? addedDate(`${isoDate.slice(0, 10)}T12:00:00`) : '-');
const OPEN: PurchaseOrderStatus[] = ['draft', 'ordered', 'part_received'];

function invalidatePurchasing(queryClient: ReturnType<typeof useQueryClient>) {
  for (const key of ['purchase-orders', 'stock', 'suppliers', 'supplier-invoices', 'supplier-connections']) void queryClient.invalidateQueries({ queryKey: [key] });
}

/** /stock/purchase-orders (PHP purchase-orders.php). ?supplier= narrows to one supplier. */
export function PurchaseOrdersPage() {
  const canManage = useCanManageStock();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'all' ? 'all' : 'open';
  const supplierId = Number(params.get('supplier')) || null;
  const list = useQuery({ queryKey: ['purchase-orders'], queryFn: () => api.get<{ rows: PurchaseOrderListRow[] }>('/purchase-orders') });
  const rows = useMemo(
    () => (list.data?.rows ?? []).filter((row) => (view === 'all' || OPEN.includes(row.status)) && (!supplierId || row.supplier_id === supplierId)),
    [list.data, view, supplierId],
  );
  const supplierName = supplierId ? list.data?.rows.find((row) => row.supplier_id === supplierId)?.supplier : null;

  return (
    <AppLayout title="Purchase orders" activeNav="/stock">
      <StockSubnav />
      <section className="content-head">
        <p>
          Orders, expected deliveries and goods received{supplierName ? ` for ${supplierName}` : ''}.
          {supplierId && (
            <>
              {' '}
              <Link to="/stock/purchase-orders">Show all suppliers</Link>
            </>
          )}
        </p>
        {canManage && (
          <Link className="primary button-link" to={`/stock/purchase-orders/new${supplierId ? `?supplier=${supplierId}` : ''}`}>
            Create purchase order
          </Link>
        )}
      </section>
      <section className="panel records">
        <div className="record-tools">
          <div className="segmented" role="tablist" aria-label="Orders to show">
            {(['open', 'all'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={view === value}
                className={view === value ? 'on' : ''}
                onClick={() => {
                  const next = new URLSearchParams(params);
                  if (value === 'all') next.set('view', 'all');
                  else next.delete('view');
                  setParams(next, { replace: true });
                }}
              >
                {value === 'open' ? 'Open orders' : 'All orders'}
              </button>
            ))}
          </div>
        </div>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !rows.length ? (
          <EmptyState
            title={view === 'open' ? 'No open purchase orders' : 'No purchase orders'}
            copy="Create an order when parts need replenishing. Low-stock items have an Order more link."
            action={canManage ? { label: 'Create purchase order', to: '/stock/purchase-orders/new' } : undefined}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Supplier</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Expected</th>
                  <th className="num">Lines</th>
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link className="record-name" to={`/stock/purchase-orders/${row.id}`}>
                        {purchaseOrderRef(row.id)}
                      </Link>
                    </td>
                    <td>{row.supplier}</td>
                    <td>
                      <span className={`status po-${row.status}`}>{PURCHASE_ORDER_STATUS_LABELS[row.status]}</span>
                    </td>
                    <td>{addedDate(row.created_at)}</td>
                    <td>{shortDate(row.expected_at)}</td>
                    <td className="num">{row.line_count}</td>
                    <td className="num">£{money(row.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </AppLayout>
  );
}

/** /stock/purchase-orders/:id (PHP purchase-order.php + receive-order.php) */
export function PurchaseOrderPage() {
  const id = Number(useParams().id);
  const canManage = useCanManageStock();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const navigateWithFlash = useNavigateWithFlash();
  const detail = useQuery({ queryKey: ['purchase-orders', id], queryFn: () => api.get<PurchaseOrderResponse>(`/purchase-orders/${id}`) });
  const action = useMutation({
    mutationFn: (kind: 'place' | 'send' | 'cancel' | 'delete') =>
      kind === 'delete'
        ? api.delete(`/purchase-orders/${id}`)
        : kind === 'send'
          ? api.post(`/purchase-orders/${id}/place`, { send: true })
          : api.post(`/purchase-orders/${id}/${kind}`),
    onSuccess: (_result, kind) => {
      invalidatePurchasing(queryClient);
      if (kind === 'delete') navigateWithFlash('/stock/purchase-orders', 'success', 'Draft order deleted.');
    },
  });
  const checkSupplier = useMutation({
    mutationFn: () => api.post<{ invoices: number[] }>(`/purchase-orders/${id}/check-supplier`),
    onSuccess: () => invalidatePurchasing(queryClient),
  });

  const title = purchaseOrderRef(id);
  if (detail.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title={title} activeNav="/stock"><LoadError error={detail.error} /></AppLayout>;

  const { order, lines, total, connection, invoices } = detail.data;
  const receivable = order.status === 'ordered' || order.status === 'part_received';
  const canSend = connection?.status === 'active';
  const toCheck = invoices.filter((invoice) => invoice.status === 'draft');
  const showPartNumbers = lines.some((line) => line.supplier_part_number);
  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      <section className="record-head">
        <Link to="/stock/purchase-orders">Back to purchase orders</Link>
        <div>
          <h2>{title}</h2>
          <span className={`status po-${order.status}`}>{PURCHASE_ORDER_STATUS_LABELS[order.status]}</span>
        </div>
        <p>
          {order.supplier}
          {order.account_reference && ` · Account ${order.account_reference}`}
          {order.supplier_phone && ` · ${order.supplier_phone}`}
          {order.expected_at && ` · Expected ${shortDate(order.expected_at)}`}
          {order.received_at && ` · Received ${addedDate(order.received_at)}`}
        </p>
        {canManage && (
          <div className="stock-actions">
            {order.status === 'draft' && (
              <>
                {canSend ? (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={action.isPending}
                      onClick={() => window.confirm(`Send this order to ${order.supplier} now?`) && action.mutate('send')}
                    >
                      {action.isPending && action.variables === 'send' ? 'Sending…' : `Send to ${order.supplier}`}
                    </button>
                    <button
                      type="button"
                      className="secondary-link"
                      title="Already ordered another way, such as by phone"
                      disabled={action.isPending}
                      onClick={() => action.mutate('place')}
                    >
                      Mark as ordered
                    </button>
                  </>
                ) : (
                  <button type="button" className="primary" disabled={action.isPending} onClick={() => action.mutate('place')}>
                    Place order
                  </button>
                )}
                <button type="button" className="secondary-link" onClick={() => navigate(`/stock/purchase-orders/${id}/edit`)}>
                  Edit draft
                </button>
                <button
                  type="button"
                  className="link-button"
                  disabled={action.isPending}
                  onClick={() => window.confirm('Delete this draft order?') && action.mutate('delete')}
                >
                  Delete draft
                </button>
              </>
            )}
            {order.status === 'ordered' && (
              <button
                type="button"
                className="link-button"
                disabled={action.isPending}
                onClick={() =>
                  window.confirm(
                    order.sent_at
                      ? `Cancel this order in Bayline? It was sent to ${order.supplier}: contact them to cancel it there too.`
                      : 'Cancel this order? Nothing has been received against it.',
                  ) && action.mutate('cancel')
                }
              >
                Cancel order
              </button>
            )}
          </div>
        )}
        <FormError error={action.error ?? checkSupplier.error} />
        {order.status === 'draft' && connection?.status === 'failed' && (
          <p className="notice-warning">
            <span>
              The {order.supplier} trade account needs reconnecting, so this order can’t be sent from Bayline until it is.{' '}
              <Link to={`/stock/suppliers/${order.supplier_id}/edit`}>Open the supplier</Link>
            </span>
          </p>
        )}
        {order.sent_at && (
          <div className="po-supplier">
            <p>
              Sent to {order.supplier} {addedDate(order.sent_at)}
              {order.supplier_order_ref && (
                <>
                  {' · '}Their order <b>{order.supplier_order_ref}</b>
                </>
              )}
              {order.supplier_status && (
                <>
                  {' · '}
                  <span className={`status sc-order-${order.supplier_status}`}>{SUPPLIER_ORDER_STATUS_LABELS[order.supplier_status]}</span>
                </>
              )}
              {order.supplier_status_note && <small>{order.supplier_status_note}</small>}
              {order.supplier_checked_at && <small>Last checked {addedDate(order.supplier_checked_at)}</small>}
            </p>
            {canManage && canSend && (order.status === 'ordered' || order.status === 'part_received') && (
              <button type="button" className="secondary-link" disabled={checkSupplier.isPending} onClick={() => checkSupplier.mutate()}>
                {checkSupplier.isPending ? 'Checking…' : 'Check with supplier'}
              </button>
            )}
          </div>
        )}
        {checkSupplier.data && !checkSupplier.data.invoices.length && <p className="hint">No new invoices from the supplier yet.</p>}
        {toCheck.length > 0 && (
          <p className="notice-warning po-invoices-ready">
            <span>
              {toCheck.length === 1 ? 'An invoice for this order is ready to check' : `${toCheck.length} invoices for this order are ready to check`}. Receiving it adds
              the parts to stock.
            </span>
            <Link className="primary button-link" to={`/stock/invoices/${toCheck[0]!.id}`}>
              Check invoice
            </Link>
          </p>
        )}
        {invoices.length > 0 && (
          <p className="po-invoices">
            Supplier invoices:{' '}
            {invoices.map((invoice, index) => (
              <span key={invoice.id}>
                {index > 0 && ', '}
                <Link to={`/stock/invoices/${invoice.id}`}>{invoice.invoice_number ?? 'Invoice'}</Link> ({SUPPLIER_INVOICE_STATUS_LABELS[invoice.status].toLowerCase()}
                {invoice.source === 'supplier' ? ', sent by the supplier' : ''})
              </span>
            ))}
          </p>
        )}
      </section>
      <section className="panel records">
        {order.notes && <p className="po-notes">{order.notes}</p>}
        {receivable && canManage ? (
          <ReceiveForm key={lines.map((line) => line.received_quantity).join()} orderId={id} lines={lines} />
        ) : (
          <table>
            <thead>
              <tr>
                <th>Part</th>
                <th>SKU</th>
                {showPartNumbers && <th>Supplier part no.</th>}
                <th className="num">Ordered</th>
                <th className="num">Received</th>
                <th className="num">Unit cost</th>
                <th className="num">Line total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.id}>
                  <td>{line.stock_item_id ? <Link to={`/stock/${line.stock_item_id}`}>{line.description}</Link> : line.description}</td>
                  <td>{line.sku ?? '-'}</td>
                  {showPartNumbers && <td>{line.supplier_part_number ?? '-'}</td>}
                  <td className="num">{qty(line.quantity)}</td>
                  <td className="num">{qty(line.received_quantity)}</td>
                  <td className="num">£{money(line.unit_cost)}</td>
                  <td className="num">£{money(line.quantity * line.unit_cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="po-total">
          Order total <b>£{money(total)}</b> <small>(ex VAT, at the costs entered)</small>
        </p>
      </section>
    </AppLayout>
  );
}

/** Book a delivery: received quantity per line, defaulting to everything outstanding. */
function ReceiveForm({ orderId, lines }: { orderId: number; lines: PurchaseOrderResponse['lines'] }) {
  const queryClient = useQueryClient();
  const [received, setReceived] = useState<Record<number, string>>(() =>
    Object.fromEntries(lines.map((line) => [line.id, qty(Math.max(0, line.quantity - line.received_quantity))])),
  );
  const receive = useMutation({
    mutationFn: () =>
      api.post<{ status: PurchaseOrderStatus }>(`/purchase-orders/${orderId}/receive`, {
        lines: lines.map((line) => ({ id: line.id, quantity: Number(received[line.id]) || 0 })),
      }),
    onSuccess: () => invalidatePurchasing(queryClient),
  });
  return (
    <form
      className="receive-form"
      onSubmit={(event) => {
        event.preventDefault();
        receive.mutate();
      }}
    >
      <FormError error={receive.error} />
      <table>
        <thead>
          <tr>
            <th>Part</th>
            <th>SKU</th>
            <th className="num">Ordered</th>
            <th className="num">Received so far</th>
            <th className="num">Receiving now</th>
            <th className="num">Unit cost</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, index) => {
            const outstanding = Math.max(0, Math.round((line.quantity - line.received_quantity) * 100) / 100);
            return (
              <tr key={line.id}>
                <td>{line.stock_item_id ? <Link to={`/stock/${line.stock_item_id}`}>{line.description}</Link> : line.description}</td>
                <td>{line.sku ?? '-'}</td>
                <td className="num">{qty(line.quantity)}</td>
                <td className="num">{qty(line.received_quantity)}</td>
                <td className="num">
                  {outstanding > 0 ? (
                    <label className="receive-qty">
                      <span className="field-label">Receiving now for {line.description}</span>
                      <input
                        type="number"
                        min="0"
                        max={outstanding}
                        step="0.01"
                        value={received[line.id] ?? ''}
                        onChange={(event) => setReceived((current) => ({ ...current, [line.id]: event.target.value }))}
                      />
                      {fieldError(receive.error, `lines.${index}.quantity`) && <span className="field-error">{fieldError(receive.error, `lines.${index}.quantity`)}</span>}
                    </label>
                  ) : (
                    <span className="status">Complete</span>
                  )}
                </td>
                <td className="num">£{money(line.unit_cost)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="receive-actions">
        <span className="hint">Received quantities are added to stock straight away.</span>
        <button className="primary" disabled={receive.isPending}>
          Receive into stock
        </button>
      </div>
    </form>
  );
}

interface DraftLine {
  key: number;
  stock_item_id: string;
  quantity: string;
  unit_cost: string;
  /** From the supplier's catalogue; cleared when the line's part changes. */
  supplier_part_number: string | null;
}
let nextKey = 1;

/** /stock/purchase-orders/new (?supplier=, ?item=) and /stock/purchase-orders/:id/edit (drafts). */
export function PurchaseOrderFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const [search] = useSearchParams();
  const existing = useQuery({ queryKey: ['purchase-orders', id], queryFn: () => api.get<PurchaseOrderResponse>(`/purchase-orders/${id}`), enabled: id !== null });
  const suppliers = useQuery({ queryKey: ['suppliers', 'options'], queryFn: () => api.get<{ rows: { id: number; name: string }[] }>('/suppliers/options') });
  const stock = useQuery({ queryKey: ['stock', 'options'], queryFn: () => api.get<{ rows: StockOption[] }>('/stock/options') });

  const title = id ? `Edit ${purchaseOrderRef(id)}` : 'Create purchase order';
  if ((id && existing.isPending) || suppliers.isPending || stock.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  const loadError = (id && existing.error) || suppliers.error || stock.error;
  if (loadError) return <AppLayout title={title} activeNav="/stock"><LoadError error={loadError} /></AppLayout>;

  // Pre-fill: an existing draft, or ?item= (from "Order more") and/or ?supplier=.
  const items = stock.data!.rows;
  const fromItem = items.find((item) => item.id === Number(search.get('item')));
  const initial = existing.data
    ? {
        supplier_id: String(existing.data.order.supplier_id),
        expected_at: existing.data.order.expected_at ?? '',
        notes: existing.data.order.notes ?? '',
        lines: existing.data.lines.map((line) => ({
          key: nextKey++,
          stock_item_id: String(line.stock_item_id ?? ''),
          quantity: qty(line.quantity),
          unit_cost: String(line.unit_cost),
          supplier_part_number: line.supplier_part_number,
        })),
      }
    : {
        supplier_id: search.get('supplier') ?? (fromItem?.supplier_id ? String(fromItem.supplier_id) : ''),
        expected_at: '',
        notes: '',
        lines: fromItem
          ? [
              {
                key: nextKey++,
                stock_item_id: String(fromItem.id),
                quantity: String(suggestedOrderQuantity(fromItem.quantity, fromItem.reorder_level)),
                unit_cost: String(fromItem.cost_price),
                supplier_part_number: null,
              },
            ]
          : [{ key: nextKey++, stock_item_id: '', quantity: '1', unit_cost: '', supplier_part_number: null }],
      };

  if (id && existing.data && existing.data.order.status !== 'draft') {
    return (
      <AppLayout title={title} activeNav="/stock">
        <StockSubnav />
        <LoadError error={new Error('Only draft orders can be edited.')} />
      </AppLayout>
    );
  }

  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      <PurchaseOrderEditor id={id} title={title} initial={initial} suppliers={suppliers.data!.rows} items={items} />
    </AppLayout>
  );
}

function PurchaseOrderEditor({
  id,
  title,
  initial,
  suppliers,
  items,
}: {
  id: number | null;
  title: string;
  initial: { supplier_id: string; expected_at: string; notes: string; lines: DraftLine[] };
  suppliers: { id: number; name: string }[];
  items: StockOption[];
}) {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const [supplierId, setSupplierId] = useState(initial.supplier_id);
  const [expectedAt, setExpectedAt] = useState(initial.expected_at);
  const [notes, setNotes] = useState(initial.notes);
  const [lines, setLines] = useState<DraftLine[]>(initial.lines);
  const [onlySupplierParts, setOnlySupplierParts] = useState(true);

  const connection = useActiveConnection(Number(supplierId) || null);
  const save = useMutation({
    mutationFn: ({ place, send }: { place: boolean; send: boolean }) => {
      const body = {
        supplier_id: supplierId,
        expected_at: expectedAt,
        notes,
        place,
        send,
        lines: lines.map((line) => ({
          stock_item_id: line.stock_item_id,
          quantity: line.quantity,
          unit_cost: line.unit_cost,
          supplier_part_number: line.supplier_part_number,
        })),
      };
      return id ? api.put<{ id: number }>(`/purchase-orders/${id}`, body) : api.post<{ id: number }>('/purchase-orders', body);
    },
    onSuccess: ({ id: savedId }, { place, send }) => {
      invalidatePurchasing(queryClient);
      navigateWithFlash(`/stock/purchase-orders/${savedId}`, 'success', send ? 'Order sent to the supplier.' : place ? 'Order placed.' : 'Draft saved.');
    },
  });
  const supplierName = suppliers.find((supplier) => String(supplier.id) === supplierId)?.name ?? 'supplier';

  // Offer the chosen supplier's parts first; everything else stays available.
  const itemChoices = onlySupplierParts && supplierId ? items.filter((item) => String(item.supplier_id) === supplierId) : items;
  const update = (key: number, change: Partial<DraftLine>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
  const total = lines.reduce((sum, line) => sum + (Number(line.quantity) || 0) * (Number(line.unit_cost) || 0), 0);

  return (
    <section className="form-page estimate-form">
      <Link to={id ? `/stock/purchase-orders/${id}` : '/stock/purchase-orders'}>Back to purchase orders</Link>
      <form
        className="panel editor-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (connection && !window.confirm(`Send this order to ${supplierName} now?`)) return;
          save.mutate({ place: true, send: connection !== null });
        }}
      >
        <header>
          <div>
            <h2>{title}</h2>
            <p>Parts to order, quantities and the cost you expect to pay. Save as a draft to finish later.</p>
          </div>
        </header>
        <FormError error={save.error} />
        <div className="form-row">
          <Field label="Supplier" error={fieldError(save.error, 'supplier_id')}>
            <select value={supplierId} onChange={(event) => setSupplierId(event.target.value)} required>
              <option value="" disabled>
                Choose a supplier
              </option>
              {suppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Expected delivery" error={fieldError(save.error, 'expected_at')}>
            <input type="date" value={expectedAt} min={addDays(new Date().toISOString().slice(0, 10), -1)} onChange={(event) => setExpectedAt(event.target.value)} />
          </Field>
        </div>
        {!suppliers.length && (
          <p className="hint">
            No suppliers yet. <Link to="/stock/suppliers/new">Add a supplier</Link> first.
          </p>
        )}
        <section className="line-editor">
          <header>
            <h3>Parts</h3>
            <label className="check-filter">
              <input type="checkbox" checked={onlySupplierParts} onChange={(event) => setOnlySupplierParts(event.target.checked)} /> Only this supplier's parts
            </label>
          </header>
          <div className="estimate-lines po-lines">
            <div className="estimate-line estimate-line-head" aria-hidden="true">
              <span>Part</span>
              <span>Qty</span>
              <span>Unit cost</span>
              <span className="line-net">Line total</span>
              <span />
            </div>
            {lines.map((line, index) => {
              const chosen = items.find((item) => String(item.id) === line.stock_item_id);
              const choices = chosen && !itemChoices.includes(chosen) ? [chosen, ...itemChoices] : itemChoices;
              return (
                <div className="estimate-line" key={line.key}>
                  <Field label={`Line ${index + 1} part`} error={fieldError(save.error, `lines.${index}.stock_item_id`)}>
                    <select
                      value={line.stock_item_id}
                      required
                      onChange={(event) => {
                        const item = items.find((option) => String(option.id) === event.target.value);
                        update(line.key, {
                          stock_item_id: event.target.value,
                          supplier_part_number: null,
                          unit_cost: item ? String(item.cost_price) : line.unit_cost,
                          quantity: item && line.quantity === '1' ? String(suggestedOrderQuantity(item.quantity, item.reorder_level)) : line.quantity,
                        });
                      }}
                    >
                      <option value="" disabled>
                        Choose a part
                      </option>
                      {choices.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} · {item.sku} · {qty(item.quantity)} in stock
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Qty" error={fieldError(save.error, `lines.${index}.quantity`)}>
                    <input type="number" min="0.01" step="0.01" value={line.quantity} onChange={(event) => update(line.key, { quantity: event.target.value })} required />
                  </Field>
                  <Field label="Unit cost (GBP)" error={fieldError(save.error, `lines.${index}.unit_cost`)}>
                    <span className="money-input">
                      <i aria-hidden="true">£</i>
                      <input type="number" min="0" step="0.01" value={line.unit_cost} onChange={(event) => update(line.key, { unit_cost: event.target.value })} required />
                    </span>
                  </Field>
                  <output className="line-net">£{money((Number(line.quantity) || 0) * (Number(line.unit_cost) || 0))}</output>
                  <button
                    type="button"
                    className="line-remove"
                    aria-label={`Remove line ${index + 1}`}
                    disabled={lines.length === 1}
                    onClick={() => setLines((current) => current.filter((item) => item.key !== line.key))}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            {fieldError(save.error, 'lines') && <span className="field-error">{fieldError(save.error, 'lines')}</span>}
          </div>
          <footer>
            <button
              type="button"
              className="line-add"
              onClick={() => setLines((current) => [...current, { key: nextKey++, stock_item_id: '', quantity: '1', unit_cost: '', supplier_part_number: null }])}
            >
              + Add part
            </button>
            <dl className="line-totals">
              <dt>Order total</dt>
              <dd>£{money(total)}</dd>
            </dl>
          </footer>
        </section>
        <Field label="Notes (optional)" error={fieldError(save.error, 'notes')}>
          <textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={500} placeholder="Supplier's order reference, delivery instructions…" />
        </Field>
        <div className="form-actions">
          <button type="button" className="secondary-link" disabled={save.isPending} onClick={() => save.mutate({ place: false, send: false })}>
            Save as draft
          </button>
          {connection && (
            <button
              type="button"
              className="secondary-link"
              title="Already ordered another way, such as by phone"
              disabled={save.isPending}
              onClick={() => save.mutate({ place: true, send: false })}
            >
              Mark as ordered
            </button>
          )}
          <button className="primary" disabled={save.isPending}>
            {connection ? `Send to ${supplierName}` : 'Place order'}
          </button>
        </div>
      </form>
    </section>
  );
}
