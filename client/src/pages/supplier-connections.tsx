import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { AddToOrderResponse, CatalogPartRow, PurchaseOrderListRow, SupplierConnectionsResponse } from '../../../shared/api';
import { purchaseOrderRef, ROLE_GROUPS, SUPPLIER_PROVIDER_INFO, type SupplierProvider } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { addedDate, money, quantity } from '../format';
import { useSession } from '../session';
import { StockSubnav } from './stock';

// Supplier trade accounts: the panel on the supplier's page (link, check, unlink) and /stock/order-parts (search a
// connected supplier's catalogue and add parts to a draft purchase order). Sending orders is on the order's page.

export function useSupplierConnections() {
  const { features } = useSession();
  return useQuery({
    queryKey: ['supplier-connections'],
    queryFn: () => api.get<SupplierConnectionsResponse>('/supplier-connections'),
    enabled: features.supplierConnections,
  });
}

/** The supplier's working connection, if it has one (for the purchase order pages). */
export function useActiveConnection(supplierId: number | null) {
  const connections = useSupplierConnections();
  return connections.data?.connections.find((row) => row.supplier_id === supplierId && row.status === 'active') ?? null;
}

const providerLabel = (provider: SupplierProvider) => SUPPLIER_PROVIDER_INFO[provider].label;

/** On the supplier's edit page. Owners link and unlink accounts; managers can check one. */
export function TradeAccountPanel({ supplierId }: { supplierId: number }) {
  const { company, features } = useSession();
  const queryClient = useQueryClient();
  const connections = useSupplierConnections();
  const [editing, setEditing] = useState(false);
  const isOwner = (ROLE_GROUPS.ownerOnly as readonly string[]).includes(company.role);
  const canCheck = (ROLE_GROUPS.management as readonly string[]).includes(company.role);
  const refresh = () => {
    for (const key of ['supplier-connections', 'purchase-orders', 'supplier-search']) void queryClient.invalidateQueries({ queryKey: [key] });
  };
  const check = useMutation({ mutationFn: () => api.post(`/supplier-connections/${supplierId}/check`), onSettled: refresh });
  const disconnect = useMutation({ mutationFn: () => api.delete(`/supplier-connections/${supplierId}`), onSuccess: refresh });

  if (!features.supplierConnections) return null;
  if (connections.isPending) return <section className="panel sc-panel"><Loading /></section>;
  if (connections.isError) return <section className="panel sc-panel"><LoadError error={connections.error} /></section>;
  const connection = connections.data.connections.find((row) => row.supplier_id === supplierId);

  return (
    <section className="panel sc-panel">
      <header>
        <div>
          <h3>Trade account</h3>
          <p>Link your account with this supplier to search its parts and prices and send purchase orders from Bayline.</p>
        </div>
        {connection && !editing && (
          <span className={`status ${connection.status === 'active' ? 'sc-active' : 'sc-failed'}`}>{connection.status === 'active' ? 'Linked' : 'Needs reconnecting'}</span>
        )}
      </header>
      {connection && !editing ? (
        <>
          <dl className="sc-details">
            <dt>Account</dt>
            <dd>{connection.account_name}</dd>
            <dt>System</dt>
            <dd>{providerLabel(connection.provider)}</dd>
            <dt>Linked</dt>
            <dd>{addedDate(connection.connected_at)}</dd>
          </dl>
          {connection.status === 'failed' && (
            <p className="notice-warning">
              <span>
                {connection.last_error ?? 'The supplier refused the account details.'}{' '}
                {isOwner ? 'Check them again, or change the details.' : 'Ask the owner to reconnect it.'}
              </span>
            </p>
          )}
          <FormError error={check.error ?? disconnect.error} />
          <div className="sc-actions">
            {canCheck && (
              <button type="button" className="secondary-link" disabled={check.isPending} onClick={() => check.mutate()}>
                {check.isPending ? 'Checking…' : 'Check connection'}
              </button>
            )}
            {isOwner && (
              <>
                <button type="button" className="secondary-link" onClick={() => setEditing(true)}>
                  Change details
                </button>
                <button
                  type="button"
                  className="link-button"
                  disabled={disconnect.isPending}
                  onClick={() => window.confirm('Unlink this trade account? Orders already sent stay as they are.') && disconnect.mutate()}
                >
                  Unlink
                </button>
              </>
            )}
            {connection.status === 'active' && (
              <Link className="sc-order-link" to={`/stock/order-parts?supplier=${supplierId}`}>
                Order parts
              </Link>
            )}
          </div>
        </>
      ) : isOwner ? (
        <ConnectForm
          supplierId={supplierId}
          providers={connections.data.providers}
          enabled={connections.data.enabled}
          initialProvider={connection?.provider}
          onDone={() => setEditing(false)}
          onCancel={connection ? () => setEditing(false) : undefined}
        />
      ) : (
        <p className="hint">Not linked. The owner can link the trade account here.</p>
      )}
    </section>
  );
}

function ConnectForm({
  supplierId,
  providers,
  enabled,
  initialProvider,
  onDone,
  onCancel,
}: {
  supplierId: number;
  providers: SupplierConnectionsResponse['providers'];
  enabled: boolean;
  initialProvider?: SupplierProvider;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const queryClient = useQueryClient();
  const available = providers.filter((entry) => entry.available);
  const [provider, setProvider] = useState<SupplierProvider | ''>(initialProvider ?? (available.length === 1 ? available[0]!.provider : ''));
  const connect = useMutation({
    mutationFn: (credentials: Record<string, string>) => api.put(`/supplier-connections/${supplierId}`, { provider, credentials }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['supplier-connections'] });
      onDone();
    },
  });
  if (!enabled) return <p className="hint">Linking trade accounts isn’t set up on this server yet.</p>;
  const info = provider ? SUPPLIER_PROVIDER_INFO[provider] : null;

  return (
    <form
      className="sc-form"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        const values = formValues(event.currentTarget);
        connect.mutate(Object.fromEntries((info?.fields ?? []).map((field) => [field.key, values[field.key] ?? ''])));
      }}
    >
      <FormError error={connect.error} />
      <Field label="Supplier’s system" error={fieldError(connect.error, 'provider')}>
        <select value={provider} onChange={(event) => setProvider(event.target.value as SupplierProvider)} required>
          <option value="" disabled>
            Choose
          </option>
          {providers.map((entry) => (
            <option key={entry.provider} value={entry.provider} disabled={!entry.available}>
              {providerLabel(entry.provider)}
              {entry.available ? '' : ' (coming soon)'}
            </option>
          ))}
        </select>
      </Field>
      {info && (
        <div className="form-row">
          {info.fields.map((field) => (
            <Field key={`${provider}-${field.key}`} label={field.label} error={fieldError(connect.error, `credentials.${field.key}`)}>
              <input name={field.key} type={field.secret ? 'password' : 'text'} autoComplete={field.secret ? 'new-password' : 'off'} required maxLength={200} />
              {field.hint && <small className="hint">{field.hint}</small>}
            </Field>
          ))}
        </div>
      )}
      <p className="hint">The details are checked with the supplier, stored encrypted, and only used for this garage’s searches and orders.</p>
      <div className="sc-actions">
        {onCancel && (
          <button type="button" className="link-button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="primary" disabled={!provider || connect.isPending}>
          {connect.isPending ? 'Checking with the supplier…' : 'Link trade account'}
        </button>
      </div>
    </form>
  );
}

/** /stock/order-parts (?supplier=): search a linked supplier's catalogue and build a draft purchase order. */
export function OrderPartsPage() {
  const { features } = useSession();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const connections = useSupplierConnections();
  const orders = useQuery({ queryKey: ['purchase-orders'], queryFn: () => api.get<{ rows: PurchaseOrderListRow[] }>('/purchase-orders') });
  const [search, setSearch] = useState<{ q: string; registration: string } | null>(null);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [added, setAdded] = useState<{ text: string; orderId: number; newItemId: number | null } | null>(null);

  const linked = connections.data?.connections ?? [];
  const chosen = linked.find((row) => row.supplier_id === Number(params.get('supplier'))) ?? linked.find((row) => row.status === 'active') ?? null;
  const supplierId = chosen?.status === 'active' ? chosen.supplier_id : null;

  const results = useQuery({
    queryKey: ['supplier-search', supplierId, search?.q, search?.registration],
    queryFn: () =>
      api.get<{ rows: CatalogPartRow[] }>(
        `/supplier-connections/${supplierId}/search?${new URLSearchParams({ q: search!.q, ...(search!.registration ? { registration: search!.registration } : {}) })}`,
      ),
    enabled: supplierId !== null && search !== null,
    retry: false,
  });
  const add = useMutation({
    mutationFn: (part: CatalogPartRow) =>
      api.post<AddToOrderResponse>(`/supplier-connections/${supplierId}/order-lines`, { part_number: part.part_number, quantity: quantities[part.part_number] || '1' }),
    onSuccess: (result, part) => {
      for (const key of ['purchase-orders', 'stock', 'suppliers', 'supplier-search']) void queryClient.invalidateQueries({ queryKey: [key] });
      setAdded({
        text: `Added ${quantities[part.part_number] || '1'} × ${part.description} to ${purchaseOrderRef(result.purchase_order_id)}.`,
        orderId: result.purchase_order_id,
        newItemId: result.new_item ? result.stock_item_id : null,
      });
    },
  });

  const title = 'Order parts';
  if (!features.supplierConnections) {
    return (
      <AppLayout title={title} activeNav="/stock">
        <StockSubnav />
        <EmptyState title="Ordering from suppliers isn’t set up" copy="Ask your administrator to turn on supplier trade accounts." />
      </AppLayout>
    );
  }
  if (connections.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  if (connections.isError) return <AppLayout title={title} activeNav="/stock"><LoadError error={connections.error} /></AppLayout>;

  const draft = supplierId
    ? (orders.data?.rows ?? []).filter((row) => row.supplier_id === supplierId && row.status === 'draft').sort((a, b) => b.id - a.id)[0]
    : undefined;

  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      {!linked.length ? (
        <EmptyState
          title="No trade accounts linked"
          copy="Link your trade account on a supplier’s page to search its parts and prices and send orders from here."
          action={{ label: 'Go to suppliers', to: '/stock/suppliers' }}
        />
      ) : (
        <>
          <section className="panel sc-search">
            <form
              className="sc-search-form"
              onSubmit={(event) => {
                event.preventDefault();
                const values = formValues(event.currentTarget);
                setAdded(null);
                setSearch({ q: values.q?.trim() ?? '', registration: values.registration?.trim() ?? '' });
              }}
            >
              <Field label="Supplier">
                <select
                  value={chosen?.supplier_id ?? ''}
                  onChange={(event) => {
                    setParams({ supplier: event.target.value }, { replace: true });
                    setSearch(null);
                    setAdded(null);
                  }}
                >
                  {linked.map((row) => (
                    <option key={row.supplier_id} value={row.supplier_id} disabled={row.status !== 'active'}>
                      {row.supplier}
                      {row.status === 'active' ? '' : ' (needs reconnecting)'}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Part number or description" error={fieldError(results.error, 'q')}>
                <input name="q" type="search" required minLength={2} maxLength={80} placeholder="e.g. BP-1001 or front pads" />
              </Field>
              <Field label="Registration (optional)">
                <input name="registration" maxLength={10} placeholder="AB12 CDE" className="sc-reg" />
              </Field>
              <button className="primary" disabled={supplierId === null}>
                Search
              </button>
            </form>
            {chosen && chosen.status !== 'active' && (
              <p className="notice-warning">
                <span>
                  The {chosen.supplier} trade account needs reconnecting. <Link to={`/stock/suppliers/${chosen.supplier_id}/edit`}>Open the supplier</Link>
                </span>
              </p>
            )}
            {draft && (
              <p className="sc-draft">
                <span>
                  Draft order <b>{purchaseOrderRef(draft.id)}</b> · {draft.line_count} line{draft.line_count === 1 ? '' : 's'} · £{money(draft.total)}
                </span>
                <Link className="primary button-link" to={`/stock/purchase-orders/${draft.id}`}>
                  Review and send
                </Link>
              </p>
            )}
            <FormError error={add.error} />
          </section>
          {added && (
            <p className="sc-added" role="status">
              {added.text}{' '}
              {added.newItemId && (
                <>
                  It’s new to your stock: <Link to={`/stock/${added.newItemId}/edit`}>set its sale price</Link>.{' '}
                </>
              )}
              <Link to={`/stock/purchase-orders/${added.orderId}`}>View order</Link>
            </p>
          )}
          {search && (
            <section className="panel records">
              {results.isPending ? (
                <Loading />
              ) : results.isError ? (
                <LoadError error={results.error} />
              ) : !results.data.rows.length ? (
                <EmptyState title="No parts found" copy="Try a part number, or fewer words." />
              ) : (
                <div className="table-wrap">
                  <table className="sc-results">
                    <thead>
                      <tr>
                        <th>Part</th>
                        <th>Your stock</th>
                        <th>Availability</th>
                        <th className="num">Trade price</th>
                        <th className="num">Order</th>
                      </tr>
                    </thead>
                    <tbody>
                      {results.data.rows.map((part) => (
                        <tr key={part.part_number}>
                          <td>
                            <b>{part.description}</b>
                            <small>
                              {part.part_number}
                              {part.brand && ` · ${part.brand}`}
                            </small>
                          </td>
                          <td>
                            {part.stock ? (
                              <Link to={`/stock/${part.stock.id}`}>
                                {quantity(part.stock.quantity)} in stock
                                <small>{part.stock.sku}</small>
                              </Link>
                            ) : (
                              <span className="hint">New part</span>
                            )}
                          </td>
                          <td>
                            {part.available !== null && <span className={part.available > 0 ? 'sc-in' : 'sc-out'}>{part.available > 0 ? `${part.available} available` : 'Out of stock'}</span>}
                            {part.delivery && <small>{part.delivery}</small>}
                          </td>
                          <td className="num">£{money(part.unit_cost)}</td>
                          <td className="num">
                            <span className="sc-add">
                              <label>
                                <span className="field-label">Quantity of {part.description}</span>
                                <input
                                  type="number"
                                  min="1"
                                  step="1"
                                  value={quantities[part.part_number] ?? '1'}
                                  onChange={(event) => setQuantities((current) => ({ ...current, [part.part_number]: event.target.value }))}
                                />
                              </label>
                              <button type="button" className="secondary-link" disabled={add.isPending} onClick={() => add.mutate(part)}>
                                Add to order
                              </button>
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </AppLayout>
  );
}
