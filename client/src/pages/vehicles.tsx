import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { CustomerOption, Vehicle, VehicleDetailResponse, VehicleJourney, VehicleListRow } from '../../../shared/api';
import { humanise, ROLE_GROUPS } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { DvlaLookupButton, DvlaLookupResult, DvlaPanel, useDvlaEnabled, useDvlaLookup } from '../components/Dvla';
import { useNavigateWithFlash } from '../components/Flash';
import { RecordList, type Column } from '../components/RecordList';
import { addedDate, miles, money, shortDate, shortDateTime } from '../format';
import { useSession } from '../session';
import { jobCategoryLabel } from '../components/JobCategory';

const LIST_KEY = ['vehicles'] as const;

const columns: Column<VehicleListRow>[] = [
  { label: 'Registration', render: (row) => row.registration, text: (row) => row.registration },
  { label: 'Vehicle', render: (row) => row.make_model, text: (row) => row.make_model },
  {
    label: 'Customer',
    render: (row) => (
      <Link className="record-name related-record" to={`/customers/${row.customer_id}`}>
        {row.customer}
      </Link>
    ),
    text: (row) => row.customer,
  },
  { label: 'Mileage', render: (row) => row.mileage },
  { label: 'MOT due', render: (row) => (row.mot_expiry_date ? shortDate(row.mot_expiry_date) : '-') },
  { label: 'Added', render: (row) => addedDate(row.created_at) },
];

export function VehiclesPage() {
  const list = useQuery({ queryKey: LIST_KEY, queryFn: () => api.get<{ rows: VehicleListRow[] }>('/vehicles') });
  return (
    <AppLayout title="Vehicles">
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <LoadError error={list.error} />
      ) : (
        <RecordList
          title="Vehicles"
          rows={list.data.rows}
          columns={columns}
          basePath="/vehicles"
          apiPath="/vehicles"
          queryKey={LIST_KEY}
          createLabel="Add vehicle"
          emptyCopy="Add a vehicle and connect it to a customer."
        />
      )}
    </AppLayout>
  );
}

export function VehiclePage() {
  const id = Number(useParams().id);
  const detail = useQuery({ queryKey: ['vehicles', id], queryFn: () => api.get<VehicleDetailResponse>(`/vehicles/${id}`) });
  const { company } = useSession();
  const canAddReminder = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);

  if (detail.isPending) return <AppLayout title="Vehicle" activeNav="/vehicles"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title="Vehicle" activeNav="/vehicles"><LoadError error={detail.error} /></AppLayout>;

  const { vehicle, journeys } = detail.data;
  return (
    <AppLayout title={vehicle.registration} activeNav="/vehicles">
      <section className="record-head">
        <Link to="/vehicles">Back to vehicles</Link>
        <div>
          <h2>
            <mark>{vehicle.registration}</mark> {vehicle.make_model}
          </h2>
        </div>
        <p>
          Owned by <Link to={`/customers/${vehicle.customer_id}`}>{vehicle.customer_name}</Link> &nbsp; {miles(vehicle.mileage)}
        </p>
        <Link className="primary button-link" to={`/vehicles/${id}/edit`}>
          Edit vehicle
        </Link>
      </section>
      <DvlaPanel vehicle={vehicle} today={detail.data.today} canAddReminder={canAddReminder} />
      <section className="journey-head">
        <div>
          <h2>Vehicle journey</h2>
          <p>Every visit, approval, workshop job, invoice and payment in one connected history.</p>
        </div>
        <div className="stock-actions">
          <Link className="secondary-link" to={`/reminders/new?vehicle=${id}`}>
            Add reminder
          </Link>
          <Link className="primary button-link" to={`/diary?vehicle=${id}`}>
            New booking
          </Link>
        </div>
      </section>
      <section className="vehicle-journeys">
        {!journeys.length ? (
          <EmptyState title="No vehicle journeys" copy="The first booking for this vehicle will appear here." />
        ) : (
          journeys.map((job) => <JourneyCard key={job.id} job={job} />)
        )}
      </section>
    </AppLayout>
  );
}

/**
 * Registration, mileage and make/model, with DVLA "Look up" when it is switched on. A successful lookup fills an
 * empty make/model with the make and sends dvla_lookup, so the server saves DVLA's details with the vehicle.
 */
function VehicleIdentityFields({ record, error }: { record: Vehicle | undefined; error: unknown }) {
  const dvlaEnabled = useDvlaEnabled();
  const [registration, setRegistration] = useState(record?.registration ?? '');
  const [makeModel, setMakeModel] = useState(record?.make_model ?? '');
  const dvla = useDvlaLookup((found) => {
    if (found.make) setMakeModel((current) => current.trim() || `${found.make} `);
  });
  const lookedUp = !!dvla.resultFor(registration);

  return (
    <>
      <div className="form-row">
        <Field label="Registration" error={fieldError(error, 'registration')}>
          <span className={dvlaEnabled ? 'with-lookup' : undefined}>
            <input
              name="registration"
              value={registration}
              onChange={(event) => setRegistration(event.target.value.toUpperCase())}
              required
              maxLength={16}
              className="plate-input"
              autoComplete="off"
            />
            {dvlaEnabled && <DvlaLookupButton lookup={dvla} registration={registration} />}
          </span>
        </Field>
        <Field label="Mileage" error={fieldError(error, 'mileage')}>
          <input name="mileage" type="number" min={0} defaultValue={record?.mileage ?? ''} />
        </Field>
      </div>
      {dvlaEnabled && (
        <div className="editor-form-note">
          <DvlaLookupResult lookup={dvla} registration={registration} />
        </div>
      )}
      {lookedUp && <input type="hidden" name="dvla_lookup" value="true" />}
      <Field label="Make and model" error={fieldError(error, 'make_model')}>
        <input name="make_model" value={makeModel} onChange={(event) => setMakeModel(event.target.value)} required maxLength={120} />
      </Field>
    </>
  );
}

// Estimate, job card and invoice pages are not ported yet; their links point at the routes they will use.
function JourneyCard({ job }: { job: VehicleJourney }) {
  const authorised = job.authorisation_status === 'approved';
  const jobStarted = job.job_card_id !== null && job.job_status !== 'not_started';
  const invoiced = job.invoice_id !== null;
  const invoiceTotal = Number(job.invoice_total ?? 0);
  const paid = invoiced && job.paid_total > 0 && job.paid_total >= invoiceTotal;
  // An estimate not yet booked into the diary has no time and no job card.
  const booked = job.starts_at !== null;

  return (
    <article className="journey-card">
      <header>
        <div>
          {job.starts_at ? <time>{shortDateTime(job.starts_at)}</time> : <time>Not booked yet</time>}
          <h3>{job.job_type}</h3>
          <span className="job-category">{jobCategoryLabel(job.job_category)}</span>
        </div>
        <span className="journey-status">
          {booked ? humanise(job.workflow_stage).replace(/\b\w/g, (c) => c.toUpperCase()) : 'Estimate only'}
        </span>
      </header>
      <div className="journey-steps">
        <Link className="done" to={`/estimates/${job.id}`}>
          <i />
          <b>Estimate</b>
          <small>GBP {money(job.estimate_total)}</small>
        </Link>
        <Link className={authorised ? 'done' : ''} to={`/estimates/${job.id}`}>
          <i />
          <b>Authorisation</b>
          <small>{humanise(job.authorisation_status)}</small>
        </Link>
        {booked ? (
          <Link className={jobStarted ? 'done' : ''} to={`/job-cards/${job.id}`}>
            <i />
            <b>Workshop</b>
            <small>{job.job_status ? humanise(job.job_status) : 'Not started'}</small>
          </Link>
        ) : (
          <span>
            <i />
            <b>Workshop</b>
            <small>Not booked</small>
          </span>
        )}
        {invoiced ? (
          <Link className="done" to={`/invoices/${job.invoice_id}`}>
            <i />
            <b>Invoice</b>
            <small>{job.invoice_number}</small>
          </Link>
        ) : (
          <span>
            <i />
            <b>Invoice</b>
            <small>Not created</small>
          </span>
        )}
        <span className={paid ? 'done' : ''}>
          <i />
          <b>Payment</b>
          <small>{paid ? 'Paid' : invoiced ? `GBP ${money(Math.max(0, invoiceTotal - job.paid_total))} due` : 'Not due'}</small>
        </span>
      </div>
      <footer>
        <Link to={`/estimates/${job.id}`}>Open estimate</Link>
        {booked && <Link to={`/job-cards/${job.id}`}>Open job card</Link>}
        {invoiced && <Link to={`/invoices/${job.invoice_id}`}>Open invoice</Link>}
      </footer>
    </article>
  );
}

/** Create (/vehicles/new?customer_id=) and edit (/vehicles/:id/edit). */
export function VehicleFormPage() {
  const params = useParams();
  const [search] = useSearchParams();
  const id = params.id ? Number(params.id) : null;
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();

  const existing = useQuery({
    queryKey: ['vehicles', id],
    queryFn: () => api.get<VehicleDetailResponse>(`/vehicles/${id}`),
    enabled: id !== null,
  });
  const customers = useQuery({
    queryKey: ['customers', 'options'],
    queryFn: () => api.get<{ rows: CustomerOption[] }>('/customers/options'),
  });

  const save = useMutation({
    mutationFn: (values: Record<string, string>) => {
      const body = { ...values, mileage: values.mileage === '' ? null : values.mileage };
      return id ? api.put<{ id: number }>(`/vehicles/${id}`, body) : api.post<{ id: number }>('/vehicles', body);
    },
    onSuccess: ({ id: savedId }) => {
      void queryClient.invalidateQueries({ queryKey: LIST_KEY });
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
      navigateWithFlash(`/vehicles/${savedId}`, 'success', id ? 'Vehicle updated.' : 'Vehicle added.');
    },
  });

  const title = id ? 'Edit vehicle' : 'Add vehicle';
  const loading = (id && existing.isPending) || customers.isPending;
  const error = (id && existing.error) || customers.error;
  if (loading) return <AppLayout title={title} activeNav="/vehicles"><Loading /></AppLayout>;
  if (error) return <AppLayout title={title} activeNav="/vehicles"><LoadError error={error} /></AppLayout>;

  const record = existing.data?.vehicle;
  const selectedCustomer = String(record?.customer_id ?? search.get('customer_id') ?? '');
  const options = customers.data?.rows ?? [];

  return (
    <AppLayout title={title} activeNav="/vehicles">
      <section className="form-page">
        <Link to={id ? `/vehicles/${id}` : '/vehicles'}>Back to vehicles</Link>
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
              <p>Vehicle identity, owner and mileage.</p>
            </div>
          </header>
          <FormError error={save.error} />
          {!options.length ? (
            <EmptyState title="No customers yet" copy="Add a customer before adding their vehicle." action={{ label: 'Add customer', to: '/customers/new' }} />
          ) : (
            <>
              <Field label="Customer" error={fieldError(save.error, 'customer_id')}>
                <select name="customer_id" required defaultValue={selectedCustomer}>
                  <option value="" disabled>
                    Choose a customer
                  </option>
                  {options.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.full_name}
                    </option>
                  ))}
                </select>
              </Field>
              <VehicleIdentityFields record={record} error={save.error} />
              <div className="form-actions">
                <Link to={id ? `/vehicles/${id}` : '/vehicles'}>Cancel</Link>
                <button className="primary" disabled={save.isPending}>
                  Save vehicle
                </button>
              </div>
            </>
          )}
        </form>
      </section>
    </AppLayout>
  );
}
