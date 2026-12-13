import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import type { CustomerDetailResponse, CustomerListRow } from '../../../shared/api';
import { ROLE_GROUPS } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { RecordList, type Column } from '../components/RecordList';
import { addedDate, fullDate, miles } from '../format';
import { useSession } from '../session';

const LIST_KEY = ['customers'] as const;

const columns: Column<CustomerListRow>[] = [
  { label: 'Customer', render: (row) => row.full_name, text: (row) => row.full_name },
  { label: 'Email', render: (row) => row.email ?? '-', text: (row) => row.email ?? '' },
  { label: 'Telephone', render: (row) => row.phone ?? '-', text: (row) => row.phone ?? '' },
  { label: 'Vehicles', render: (row) => row.vehicles },
  { label: 'Added', render: (row) => addedDate(row.created_at) },
];

export function CustomersPage() {
  const list = useQuery({ queryKey: LIST_KEY, queryFn: () => api.get<{ rows: CustomerListRow[] }>('/customers') });
  return (
    <AppLayout title="Customers">
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <LoadError error={list.error} />
      ) : (
        <RecordList
          title="Customers"
          rows={list.data.rows}
          columns={columns}
          basePath="/customers"
          apiPath="/customers"
          queryKey={LIST_KEY}
          createLabel="Add customer"
          emptyCopy="Add your first customer to begin building your database."
        />
      )}
    </AppLayout>
  );
}

export function CustomerPage() {
  const id = Number(useParams().id);
  const { company } = useSession();
  const canSms = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const detail = useQuery({ queryKey: ['customers', id], queryFn: () => api.get<CustomerDetailResponse>(`/customers/${id}`) });

  if (detail.isPending) return <AppLayout title="Customer" activeNav="/customers"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title="Customer" activeNav="/customers"><LoadError error={detail.error} /></AppLayout>;

  const { customer, vehicles } = detail.data;
  return (
    <AppLayout title={customer.full_name} activeNav="/customers">
      <section className="record-head">
        <Link to="/customers">Back to customers</Link>
        <div>
          <h2>{customer.full_name}</h2>
          <span className="status">Active customer</span>
        </div>
        <p>
          {customer.email} &nbsp; {customer.phone}
        </p>
        <div className="stock-actions">
          {canSms && (
            <Link className="secondary-link" to={`/customers/${id}/sms`}>
              Send SMS
            </Link>
          )}
          {canSms && (
            <Link className="secondary-link" to={vehicles.length === 1 ? `/reminders/new?vehicle=${vehicles[0].id}` : `/reminders/new?customer=${id}`}>
              Add reminder
            </Link>
          )}
          <Link className="primary button-link" to={`/customers/${id}/edit`}>
            Edit customer
          </Link>
        </div>
      </section>
      <div className="record-grid">
        <section className="panel record-summary">
          <header>
            <h3>Customer details</h3>
          </header>
          <dl>
            <dt>Full name</dt>
            <dd>{customer.full_name}</dd>
            <dt>Email</dt>
            <dd>{customer.email}</dd>
            <dt>Telephone</dt>
            <dd>{customer.phone}</dd>
            <dt>Customer since</dt>
            <dd>{fullDate(customer.created_at)}</dd>
          </dl>
        </section>
        <section className="panel">
          <header>
            <h3>Vehicles</h3>
            <Link to={`/vehicles/new?customer_id=${id}`}>Add vehicle</Link>
          </header>
          {!vehicles.length ? (
            <EmptyState title="No vehicles" copy="Add the first vehicle for this customer." action={{ label: 'Add vehicle', to: `/vehicles/new?customer_id=${id}` }} />
          ) : (
            <div className="record-cards">
              {vehicles.map((car) => (
                <Link key={car.id} to={`/vehicles/${car.id}`}>
                  <mark>{car.registration}</mark>
                  <b>{car.make_model}</b>
                  <span>{miles(car.mileage)}</span>
                </Link>
              ))}
            </div>
          )}
        </section>
      </div>
    </AppLayout>
  );
}

/** Create (/customers/new) and edit (/customers/:id/edit). */
export function CustomerFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();

  const existing = useQuery({
    queryKey: ['customers', id],
    queryFn: () => api.get<CustomerDetailResponse>(`/customers/${id}`),
    enabled: id !== null,
  });

  const save = useMutation({
    mutationFn: (values: Record<string, string>) =>
      id ? api.put<{ id: number }>(`/customers/${id}`, values) : api.post<{ id: number }>('/customers', values),
    onSuccess: ({ id: savedId }) => {
      void queryClient.invalidateQueries({ queryKey: LIST_KEY });
      navigateWithFlash(`/customers/${savedId}`, 'success', id ? 'Customer updated.' : 'Customer added.');
    },
  });

  const title = id ? 'Edit customer' : 'Add customer';
  if (id && existing.isPending) return <AppLayout title={title} activeNav="/customers"><Loading /></AppLayout>;
  if (id && existing.isError) return <AppLayout title={title} activeNav="/customers"><LoadError error={existing.error} /></AppLayout>;
  const record = existing.data?.customer;

  return (
    <AppLayout title={title} activeNav="/customers">
      <section className="form-page">
        <Link to={id ? `/customers/${id}` : '/customers'}>Back to customers</Link>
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
              <p>Customer contact and account details.</p>
            </div>
          </header>
          <FormError error={save.error} />
          <Field label="Full name" error={fieldError(save.error, 'full_name')}>
            <input name="full_name" defaultValue={record?.full_name ?? ''} required maxLength={120} />
          </Field>
          <Field label="Email address" error={fieldError(save.error, 'email')}>
            <input name="email" type="email" defaultValue={record?.email ?? ''} maxLength={190} />
          </Field>
          <Field label="Telephone" error={fieldError(save.error, 'phone')}>
            <input name="phone" defaultValue={record?.phone ?? ''} maxLength={40} />
          </Field>
          <div className="form-actions">
            <Link to={id ? `/customers/${id}` : '/customers'}>Cancel</Link>
            <button className="primary" disabled={save.isPending}>
              Save customer
            </button>
          </div>
        </form>
      </section>
    </AppLayout>
  );
}
