import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useParams, useSearchParams } from 'react-router';
import type { StockItemResponse, StockListRow } from '../../../shared/api';
import { ROLE_GROUPS, STOCK_MOVEMENT_LABELS, purchaseOrderRef } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { addedDate, money } from '../format';
import { useSession } from '../session';

const qty = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));
const isLow = (row: Pick<StockListRow, 'quantity' | 'reorder_level'>) => row.quantity <= row.reorder_level;

export function useCanManageStock() {
  const { company } = useSession();
  return (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
}

/** Parts / Suppliers / Purchase orders / Supplier invoices tabs (the PHP stock page linked these as buttons). */
export function StockSubnav() {
  const { features } = useSession();
  return (
    <nav className="page-subnav" aria-label="Stock sections">
      <NavLink to="/stock" end className={({ isActive }) => (isActive ? 'active' : '')}>
        Parts
      </NavLink>
      <NavLink to="/stock/suppliers" className={({ isActive }) => (isActive ? 'active' : '')}>
        Suppliers
      </NavLink>
      <NavLink to="/stock/purchase-orders" className={({ isActive }) => (isActive ? 'active' : '')}>
        Purchase orders
      </NavLink>
      <NavLink to="/stock/invoices" className={({ isActive }) => (isActive ? 'active' : '')}>
        Supplier invoices
      </NavLink>
      {features.supplierConnections && (
        <NavLink to="/stock/order-parts" className={({ isActive }) => (isActive ? 'active' : '')}>
          Order parts
        </NavLink>
      )}
    </nav>
  );
}

/** /stock (PHP stock.php) */
export function StockPage() {
  const [params, setParams] = useSearchParams();
  const archived = params.get('archived') === '1';
  const lowOnly = params.get('low') === '1';
  const canManage = useCanManageStock();
  const list = useQuery({
    queryKey: ['stock', archived ? 'archived' : 'active'],
    queryFn: () => api.get<{ rows: StockListRow[] }>(`/stock${archived ? '?archived=1' : ''}`),
  });
  const [query, setQuery] = useState('');
  const all = useMemo(() => list.data?.rows ?? [], [list.data]);
  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return all.filter(
      (row) =>
        (!lowOnly || isLow(row)) &&
        (!term || `${row.name} ${row.sku} ${row.supplier ?? ''} ${row.location ?? ''}`.toLowerCase().includes(term)),
    );
  }, [all, query, lowOnly]);
  const setFilter = (key: 'low' | 'archived', on: boolean) => {
    const next = new URLSearchParams(params);
    if (on) next.set(key, '1');
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const lowCount = all.filter(isLow).length;
  const value = all.reduce((sum, row) => sum + row.quantity * row.cost_price, 0);

  return (
    <AppLayout title="Parts & stock" activeNav="/stock">
      <StockSubnav />
      <section className="content-head">
        <p>Monitor availability, cost and selling price.</p>
        {canManage && (
          <Link className="primary button-link" to="/stock/new">
            Add stock item
          </Link>
        )}
      </section>
      {!archived && (
        <section className="metric-row stock-metrics stock-metrics-3">
          <article>
            <div>
              <span>Stock items</span>
              <strong>{all.length}</strong>
              <small>Active catalogue</small>
            </div>
          </article>
          <article>
            <button type="button" className="metric-link" onClick={() => setFilter('low', !lowOnly)} aria-pressed={lowOnly}>
              <span>Low stock</span>
              <strong className={lowCount ? 'warn' : undefined}>{lowCount}</strong>
              <small>{lowOnly ? 'Showing low stock only. Show all' : 'At or below reorder level. Show only these'}</small>
            </button>
          </article>
          <article>
            <div>
              <span>Stock value</span>
              <strong>£{money(value)}</strong>
              <small>At cost price</small>
            </div>
          </article>
        </section>
      )}
      <section className="panel records">
        <div className="record-tools">
          <label>
            Search <input type="search" placeholder="Part name, SKU, supplier or location" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <label className="check-filter">
            <input type="checkbox" checked={lowOnly} onChange={(event) => setFilter('low', event.target.checked)} /> Low stock only
          </label>
          <label className="check-filter">
            <input type="checkbox" checked={archived} onChange={(event) => setFilter('archived', event.target.checked)} /> Archived items
          </label>
        </div>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !all.length ? (
          <EmptyState
            title={archived ? 'No archived items' : 'No stock items yet'}
            copy={archived ? 'Items you archive appear here.' : 'Add the parts you keep in stock.'}
            action={!archived && canManage ? { label: 'Add stock item', to: '/stock/new' } : undefined}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Part</th>
                  <th>SKU</th>
                  <th>Supplier</th>
                  <th>Location</th>
                  <th className="num">In stock</th>
                  <th className="num">On order</th>
                  <th className="num">Sell price</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link className="record-name" to={`/stock/${row.id}`}>
                        {row.name}
                      </Link>
                    </td>
                    <td>{row.sku}</td>
                    <td>{row.supplier ?? '-'}</td>
                    <td>{row.location ?? '-'}</td>
                    <td className="num">{qty(row.quantity)}</td>
                    <td className="num">{row.on_order ? qty(row.on_order) : '-'}</td>
                    <td className="num">£{money(row.sale_price)}</td>
                    <td>
                      <span className={`status ${isLow(row) ? 'danger' : ''}`}>{isLow(row) ? 'Reorder' : 'In stock'}</span>
                    </td>
                    <td>
                      <div className="table-actions">
                        <Link to={`/stock/${row.id}`}>View</Link>
                        {canManage && <Link to={`/stock/${row.id}/edit`}>Edit</Link>}
                        {canManage && isLow(row) && !archived && (
                          <Link to={`/stock/purchase-orders/new?item=${row.id}`}>Order more</Link>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <td colSpan={9}>No items match.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </AppLayout>
  );
}

/** /stock/:id (PHP stock-item.php) */
export function StockItemPage() {
  const id = Number(useParams().id);
  const canManage = useCanManageStock();
  const queryClient = useQueryClient();
  const detail = useQuery({ queryKey: ['stock', id], queryFn: () => api.get<StockItemResponse>(`/stock/${id}`) });
  const [adjusting, setAdjusting] = useState(false);
  const archive = useMutation({
    mutationFn: (archived: boolean) => api.post(`/stock/${id}/archive`, { archived }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['stock'] }),
  });

  if (detail.isPending) return <AppLayout title="Stock item" activeNav="/stock"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title="Stock item" activeNav="/stock"><LoadError error={detail.error} /></AppLayout>;

  const { item, movements, openOrders } = detail.data;
  const low = isLow(item);
  return (
    <AppLayout title={item.name} activeNav="/stock">
      <StockSubnav />
      <section className="record-head">
        <Link to="/stock">Back to stock</Link>
        <div>
          <h2>{item.name}</h2>
          <span className={`status ${low ? 'danger' : ''}`}>{item.is_active ? `${qty(item.quantity)} in stock` : 'Archived'}</span>
        </div>
        <p>
          SKU {item.sku}
          {item.location && ` · ${item.location}`}
          {item.supplier && ` · ${item.supplier}`}
        </p>
        {canManage && (
          <div className="stock-actions">
            <Link className="secondary-link" to={`/stock/${id}/edit`}>
              Edit details
            </Link>
            <button type="button" className="secondary-link" onClick={() => setAdjusting(true)} disabled={!item.is_active}>
              Stock check
            </button>
            {item.is_active && (
              <Link className="primary button-link" to={`/stock/purchase-orders/new?item=${id}`}>
                Order more
              </Link>
            )}
            <button
              type="button"
              className="link-button"
              disabled={archive.isPending}
              onClick={() =>
                item.is_active
                  ? window.confirm('Archive this item? It will be hidden from stock lists and pickers; its history is kept.') && archive.mutate(true)
                  : archive.mutate(false)
              }
            >
              {item.is_active ? 'Archive' : 'Restore'}
            </button>
          </div>
        )}
        <FormError error={archive.error} />
      </section>
      <section className="metric-row record-metrics stock-metrics-4">
        <article>
          <div>
            <span>In stock</span>
            <strong className={low ? 'warn' : undefined}>{qty(item.quantity)}</strong>
            <small>Reorder at {qty(item.reorder_level)}</small>
          </div>
        </article>
        <article>
          <div>
            <span>On order</span>
            <strong>{qty(item.on_order)}</strong>
            <small>{openOrders.length ? openOrders.map((order) => purchaseOrderRef(order.id)).join(', ') : 'No open orders'}</small>
          </div>
        </article>
        <article>
          <div>
            <span>Cost price</span>
            <strong>£{money(item.cost_price)}</strong>
          </div>
        </article>
        <article>
          <div>
            <span>Sale price</span>
            <strong>£{money(item.sale_price)}</strong>
            <small>{item.cost_price > 0 ? `${Math.round(((item.sale_price - item.cost_price) / item.cost_price) * 100)}% markup` : ''}</small>
          </div>
        </article>
      </section>
      {openOrders.length > 0 && (
        <section className="panel records">
          <header>
            <h3>On order</h3>
          </header>
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Expected</th>
                <th className="num">Outstanding</th>
              </tr>
            </thead>
            <tbody>
              {openOrders.map((order) => (
                <tr key={order.id}>
                  <td>
                    <Link className="record-name" to={`/stock/purchase-orders/${order.id}`}>
                      {purchaseOrderRef(order.id)}
                    </Link>
                  </td>
                  <td>{order.expected_at ? addedDate(`${order.expected_at}T12:00:00`) : '-'}</td>
                  <td className="num">{qty(order.outstanding)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <section className="panel records">
        <header>
          <h3>Stock movement history</h3>
        </header>
        {!movements.length ? (
          <EmptyState title="No movements" copy="Deliveries, parts used on jobs and stock checks will appear here." />
        ) : (
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Movement</th>
                <th className="num">Change</th>
                <th>Reference</th>
              </tr>
            </thead>
            <tbody>
              {movements.map((move) => (
                <tr key={move.id}>
                  <td>{new Date(move.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                  <td>{STOCK_MOVEMENT_LABELS[move.movement_type]}</td>
                  <td className={`num ${move.quantity < 0 ? 'negative' : 'positive'}`}>
                    {move.quantity > 0 ? '+' : ''}
                    {qty(move.quantity)}
                  </td>
                  <td>
                    {move.booking_id ? (
                      <Link to={`/job-cards/${move.booking_id}`}>{move.reference ?? 'Job card'}</Link>
                    ) : move.supplier_invoice_id ? (
                      <Link to={`/stock/invoices/${move.supplier_invoice_id}`}>{move.reference ?? 'Supplier invoice'}</Link>
                    ) : move.reference?.startsWith('PO-') ? (
                      <Link to={`/stock/purchase-orders/${Number(move.reference.slice(3))}`}>{move.reference}</Link>
                    ) : (
                      move.reference
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {adjusting && <StockCheckModal id={id} current={item.quantity} name={item.name} onClose={() => setAdjusting(false)} />}
    </AppLayout>
  );
}

/** Record a stock count; the difference is logged as an adjustment with the reason given. */
function StockCheckModal({ id, current, name, onClose }: { id: number; current: number; name: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [counted, setCounted] = useState(String(current));
  const adjust = useMutation({
    mutationFn: (values: Record<string, string>) => api.post(`/stock/${id}/adjust`, values),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['stock'] });
      onClose();
    },
  });
  const change = Number(counted) - current;
  return createPortal(
    <div className="modal-back open" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form
        className="modal booking-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="stock-check-title"
        onSubmit={(event) => {
          event.preventDefault();
          adjust.mutate(formValues(event.currentTarget));
        }}
      >
        <div className="modal-head">
          <h2 id="stock-check-title">Stock check</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <p className="hint">
          {name}: the system has <b>{qty(current)}</b>. Enter the quantity you counted; the difference is recorded in the history.
        </p>
        <FormError error={adjust.error && !fieldError(adjust.error, 'counted') ? adjust.error : null} />
        <Field label="Quantity counted" error={fieldError(adjust.error, 'counted')}>
          <input name="counted" type="number" min="0" step="0.01" value={counted} onChange={(event) => setCounted(event.target.value)} required autoFocus />
        </Field>
        {counted !== '' && !Number.isNaN(change) && change !== 0 && (
          <p className={`hint ${change < 0 ? 'negative' : 'positive'}`}>
            Change: {change > 0 ? '+' : ''}
            {qty(Math.round(change * 100) / 100)}
          </p>
        )}
        <Field label="Reason" error={fieldError(adjust.error, 'reason')}>
          <input name="reason" required maxLength={100} placeholder="e.g. Stock check, damaged, returned to supplier" />
        </Field>
        <button className="primary" disabled={adjust.isPending}>
          Save count
        </button>
      </form>
    </div>,
    document.body,
  );
}

/** /stock/new and /stock/:id/edit (PHP stock-form.php) */
export function StockFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const existing = useQuery({ queryKey: ['stock', id], queryFn: () => api.get<StockItemResponse>(`/stock/${id}`), enabled: id !== null });
  const suppliers = useQuery({ queryKey: ['suppliers', 'options'], queryFn: () => api.get<{ rows: { id: number; name: string }[] }>('/suppliers/options') });
  const save = useMutation({
    mutationFn: (values: Record<string, string>) => (id ? api.put<{ id: number }>(`/stock/${id}`, values) : api.post<{ id: number }>('/stock', values)),
    onSuccess: ({ id: savedId }) => {
      void queryClient.invalidateQueries({ queryKey: ['stock'] });
      navigateWithFlash(`/stock/${savedId}`, 'success', id ? 'Stock item saved.' : 'Stock item added.');
    },
  });

  const title = id ? 'Edit stock item' : 'Add stock item';
  if ((id && existing.isPending) || suppliers.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  const loadError = (id && existing.error) || suppliers.error;
  if (loadError) return <AppLayout title={title} activeNav="/stock"><LoadError error={loadError} /></AppLayout>;
  const item = existing.data?.item;

  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      <section className="form-page">
        <Link to={id ? `/stock/${id}` : '/stock'}>Back to stock</Link>
        <form
          className="panel editor-form"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(formValues(event.currentTarget));
          }}
        >
          <header>
            <div>
              <h2>{title}</h2>
              <p>{id ? 'Quantity changes are made with a stock check, so they are recorded in the history.' : 'Part details, pricing and how many you have now.'}</p>
            </div>
          </header>
          <FormError error={save.error} />
          <div className="form-row">
            <Field label="Part name" error={fieldError(save.error, 'name')}>
              <input name="name" defaultValue={item?.name ?? ''} required maxLength={180} />
            </Field>
            <Field label="SKU / part number" error={fieldError(save.error, 'sku')}>
              <input name="sku" defaultValue={item?.sku ?? ''} required maxLength={80} />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Supplier" error={fieldError(save.error, 'supplier_id')}>
              <select name="supplier_id" defaultValue={item?.supplier_id ?? ''}>
                <option value="">No supplier</option>
                {suppliers.data?.rows.map((supplier) => (
                  <option key={supplier.id} value={supplier.id}>
                    {supplier.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Location" error={fieldError(save.error, 'location')}>
              <input name="location" defaultValue={item?.location ?? ''} maxLength={80} placeholder="e.g. Shelf B-12" />
            </Field>
          </div>
          <div className="form-row">
            {!id && (
              <Field label="Quantity in stock now" error={fieldError(save.error, 'quantity')}>
                <input name="quantity" type="number" min="0" step="0.01" defaultValue="0" />
              </Field>
            )}
            <Field label="Reorder level" error={fieldError(save.error, 'reorder_level')}>
              <input name="reorder_level" type="number" min="0" step="0.01" defaultValue={item?.reorder_level ?? 0} required />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Cost price (£)" error={fieldError(save.error, 'cost_price')}>
              <input name="cost_price" type="number" min="0" step="0.01" defaultValue={item?.cost_price ?? 0} required />
            </Field>
            <Field label="Sale price (£)" error={fieldError(save.error, 'sale_price')}>
              <input name="sale_price" type="number" min="0" step="0.01" defaultValue={item?.sale_price ?? 0} required />
            </Field>
          </div>
          <div className="form-actions">
            <Link to={id ? `/stock/${id}` : '/stock'}>Cancel</Link>
            <button className="primary" disabled={save.isPending}>
              Save stock item
            </button>
          </div>
        </form>
      </section>
    </AppLayout>
  );
}
