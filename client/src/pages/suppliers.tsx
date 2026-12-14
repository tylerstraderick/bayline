import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import type { SupplierRow } from '../../../shared/api';
import { ROLE_GROUPS } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { useSession } from '../session';
import { StockSubnav } from './stock';
import { TradeAccountPanel, useSupplierConnections } from './supplier-connections';

function useCanManageSuppliers() {
  const { company } = useSession();
  return (ROLE_GROUPS.management as readonly string[]).includes(company.role);
}

/** /stock/suppliers (PHP suppliers.php) */
export function SuppliersPage() {
  const canManage = useCanManageSuppliers();
  const list = useQuery({ queryKey: ['suppliers'], queryFn: () => api.get<{ rows: SupplierRow[] }>('/suppliers') });
  const connections = useSupplierConnections();
  const connectionOf = (supplierId: number) => connections.data?.connections.find((row) => row.supplier_id === supplierId);
  return (
    <AppLayout title="Suppliers" activeNav="/stock">
      <StockSubnav />
      <section className="content-head">
        <p>Trade suppliers and account references.</p>
        {canManage && (
          <Link className="primary button-link" to="/stock/suppliers/new">
            Add supplier
          </Link>
        )}
      </section>
      <section className="panel records">
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !list.data.rows.length ? (
          <EmptyState
            title="No suppliers yet"
            copy="Add the trade counters you buy parts from."
            action={canManage ? { label: 'Add supplier', to: '/stock/suppliers/new' } : undefined}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th>Email</th>
                  <th>Telephone</th>
                  <th>Account</th>
                  <th className="num">Stock items</th>
                  <th className="num">Open orders</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((row) => {
                  const connection = connectionOf(row.id);
                  return (
                  <tr key={row.id}>
                    <td>
                      <b>{row.name}</b>
                    </td>
                    <td>{row.email ? <a href={`mailto:${row.email}`}>{row.email}</a> : '-'}</td>
                    <td>{row.phone ? <a href={`tel:${row.phone.replace(/\s+/g, '')}`}>{row.phone}</a> : '-'}</td>
                    <td>
                      {row.account_reference ?? (connection ? '' : '-')}
                      {connection && (
                        <span className={`status ${connection.status === 'active' ? 'sc-active' : 'sc-failed'}`}>{connection.status === 'active' ? 'Linked' : 'Reconnect'}</span>
                      )}
                    </td>
                    <td className="num">{row.items}</td>
                    <td className="num">
                      {row.open_orders ? <Link to={`/stock/purchase-orders?supplier=${row.id}`}>{row.open_orders}</Link> : 0}
                    </td>
                    <td>
                      <div className="table-actions">
                        {canManage && <Link to={`/stock/suppliers/${row.id}/edit`}>Edit</Link>}
                        {connection?.status === 'active' ? (
                          <Link to={`/stock/order-parts?supplier=${row.id}`}>Order parts</Link>
                        ) : (
                          <Link to={`/stock/purchase-orders/new?supplier=${row.id}`}>New order</Link>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </AppLayout>
  );
}

/** /stock/suppliers/new and /stock/suppliers/:id/edit (PHP supplier-form.php) */
export function SupplierFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const existing = useQuery({ queryKey: ['suppliers', id], queryFn: () => api.get<{ supplier: SupplierRow }>(`/suppliers/${id}`), enabled: id !== null });
  const save = useMutation({
    mutationFn: (values: Record<string, string>) => (id ? api.put(`/suppliers/${id}`, values) : api.post('/suppliers', values)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
      navigateWithFlash('/stock/suppliers', 'success', id ? 'Supplier saved.' : 'Supplier added.');
    },
  });
  const title = id ? 'Edit supplier' : 'Add supplier';
  if (id && existing.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  if (id && existing.isError) return <AppLayout title={title} activeNav="/stock"><LoadError error={existing.error} /></AppLayout>;
  const supplier = existing.data?.supplier;

  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      <section className="form-page">
        <Link to="/stock/suppliers">Back to suppliers</Link>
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
              <p>Contact details and your trade account reference.</p>
            </div>
          </header>
          <FormError error={save.error} />
          <Field label="Supplier name" error={fieldError(save.error, 'name')}>
            <input name="name" defaultValue={supplier?.name ?? ''} required maxLength={160} />
          </Field>
          <Field label="Email" error={fieldError(save.error, 'email')}>
            <input name="email" type="email" defaultValue={supplier?.email ?? ''} maxLength={190} />
          </Field>
          <div className="form-row">
            <Field label="Telephone" error={fieldError(save.error, 'phone')}>
              <input name="phone" type="tel" defaultValue={supplier?.phone ?? ''} maxLength={40} />
            </Field>
            <Field label="Account reference" error={fieldError(save.error, 'account_reference')}>
              <input name="account_reference" defaultValue={supplier?.account_reference ?? ''} maxLength={80} />
            </Field>
          </div>
          <div className="form-actions">
            <Link to="/stock/suppliers">Cancel</Link>
            <button className="primary" disabled={save.isPending}>
              Save supplier
            </button>
          </div>
        </form>
        {id && <TradeAccountPanel supplierId={id} />}
      </section>
    </AppLayout>
  );
}
