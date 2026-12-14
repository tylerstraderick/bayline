import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import type {
  BookEstimateRequest,
  EstimateDetailResponse,
  EstimateListRow,
  EstimateSavedResponse,
  NewEstimateRequest,
  TechnicianOption,
} from '../../../shared/api';
import { BOOKING_STATUS_LABELS, ROLE_GROUPS, humanise, isInvoiceIssued } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { DocumentActions } from '../components/DocumentActions';
import { Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { jobCategoryLabel, JobCategoryField, useJobCategory } from '../components/JobCategory';
import { useNavigateWithFlash } from '../components/Flash';
import { NextStep, ProgressRail, type JobState } from '../components/JobProgress';
import { LineItemsEditor, linesForApi, toDraftLine, type DraftLine } from '../components/LineItemsEditor';
import { RecordList, type Column } from '../components/RecordList';
import { isDuplicateVehicleError, useVehicleChoice, VehicleChoiceFields } from '../components/VehicleChoice';
import { bookingRef, money, shortDateTime, timeOf } from '../format';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';

const LIST_KEY = ['estimates'] as const;

const columns: Column<EstimateListRow>[] = [
  { label: 'Reference', render: (row) => bookingRef(row.id), text: (row) => bookingRef(row.id) },
  { label: 'Customer', render: (row) => row.customer, text: (row) => row.customer },
  { label: 'Vehicle', render: (row) => row.registration, text: (row) => row.registration },
  { label: 'Work required', render: (row) => row.job_type, text: (row) => row.job_type },
  { label: 'Category', render: (row) => jobCategoryLabel(row.job_category), text: (row) => jobCategoryLabel(row.job_category) },
  { label: 'Total', render: (row) => `GBP ${money(row.estimate_total)}` },
  { label: 'Status', render: estimateStatus, text: estimateStatus },
];

/** An estimate with no booking yet shows as "Not booked" rather than its (draft) booking status. */
function estimateStatus(row: EstimateListRow): string {
  return row.starts_at ? BOOKING_STATUS_LABELS[row.status] : 'Not booked';
}

export function EstimatesPage() {
  const list = useQuery({ queryKey: LIST_KEY, queryFn: () => api.get<{ rows: EstimateListRow[] }>('/estimates') });
  return (
    <AppLayout title="Estimates">
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <LoadError error={list.error} />
      ) : (
        <RecordList
          title="Estimates"
          rows={list.data.rows}
          columns={columns}
          basePath="/estimates"
          apiPath="/estimates"
          queryKey={LIST_KEY}
          createLabel="Create estimate"
          createTo="/estimates/new"
          emptyCopy="Create an estimate for a customer's vehicle, then book it into the diary when they agree. Every diary booking has an estimate too."
        />
      )}
    </AppLayout>
  );
}

/**
 * /estimates/new: an estimate without a booking. The vehicle is chosen as in the diary's New booking (on file, or a
 * new vehicle for an existing or new customer); it is booked into the diary later, from the estimate page.
 */
export function NewEstimatePage() {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const choice = useVehicleChoice();
  const [jobType, setJobType] = useState('');
  const category = useJobCategory(jobType);
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<DraftLine[]>(() => [
    toDraftLine({ item_type: 'labour', description: '', quantity: 1, unit_price: 0, vat_rate: 20 }),
  ]);

  const save = useMutation({
    mutationFn: (body: NewEstimateRequest) => api.post<EstimateSavedResponse>('/estimates', body),
    onSuccess: (result) => {
      void invalidateJobState(queryClient);
      navigateWithFlash(`/estimates/${result.id}`, 'success', result.message);
    },
  });

  return (
    <AppLayout title="New estimate" activeNav="/estimates">
      <section className="form-page estimate-form">
        <Link to="/estimates">Back to estimates</Link>
        <form
          className="panel editor-form"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({ job_type: jobType, job_category: category.value || undefined, notes, items: linesForApi(lines), ...choice.request() });
          }}
        >
          <header>
            <div>
              <h2>New estimate</h2>
              <p>Price the work first. Book it into the diary from the estimate once the customer agrees.</p>
            </div>
          </header>
          <FormError error={save.error && !isDuplicateVehicleError(choice, save.error) ? save.error : null} />
          <VehicleChoiceFields choice={choice} error={save.error} onModeChange={() => save.reset()} useExistingLabel="Use this vehicle" />
          <div className="form-row">
            <Field label="Work required" error={fieldError(save.error, 'job_type')}>
              <input value={jobType} onChange={(event) => setJobType(event.target.value)} required maxLength={120} />
            </Field>
            <JobCategoryField category={category} error={fieldError(save.error, 'job_category')} />
          </div>
          <LineItemsEditor lines={lines} onChange={setLines} error={save.error} withType minLines={1} />
          <Field label="Customer notes" error={fieldError(save.error, 'notes')}>
            <textarea rows={4} value={notes} onChange={(event) => setNotes(event.target.value)} />
          </Field>
          <div className="form-actions">
            <Link to="/estimates">Cancel</Link>
            <button className="primary" disabled={save.isPending || !choice.ready}>
              {choice.mode === 'existing' && !choice.vehicle ? 'Choose a vehicle' : 'Create estimate'}
            </button>
          </div>
        </form>
      </section>
    </AppLayout>
  );
}

export function jobStateFromEstimate(id: number, data: EstimateDetailResponse): JobState {
  return {
    bookingId: id,
    authorisation_status: data.estimate.authorisation_status,
    booking_status: data.estimate.status,
    job_status: data.jobStatus,
    invoice: data.invoice,
    booked: data.estimate.starts_at !== null,
  };
}

export function EstimatePage() {
  const id = Number(useParams().id);
  const { company } = useSession();
  const detail = useQuery({ queryKey: ['estimates', id], queryFn: () => api.get<EstimateDetailResponse>(`/estimates/${id}`) });

  const title = `Estimate ${bookingRef(id)}`;
  if (detail.isPending) return <AppLayout title={title} activeNav="/estimates"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title={title} activeNav="/estimates"><LoadError error={detail.error} /></AppLayout>;

  const { estimate, items, totals, invoice } = detail.data;
  const locked = isInvoiceIssued(invoice?.status);
  const canEdit = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role) && !locked;
  const state = jobStateFromEstimate(id, detail.data);

  return (
    <AppLayout title={title} activeNav="/estimates">
      <section className="record-head">
        <Link to="/estimates">Back to estimates</Link>
        <div>
          <h2>Estimate {bookingRef(id)}</h2>
          <span className="status">{humanise(estimate.authorisation_status)}</span>
        </div>
        <p>
          <Link to={`/customers/${estimate.customer_id}`}>{estimate.full_name}</Link> -{' '}
          <Link to={`/vehicles/${estimate.vehicle_id}`}>{estimate.registration}</Link> {estimate.make_model} - {estimate.job_type} ({jobCategoryLabel(estimate.job_category)})
        </p>
        <p className="estimate-booking">
          {estimate.starts_at ? (
            <>
              Booked for <Link to={`/diary?date=${estimate.starts_at.slice(0, 10)}`}>{shortDateTime(estimate.starts_at)}</Link>
              {estimate.ends_at && ` to ${timeOf(estimate.ends_at)}`}
              {estimate.technician && ` with ${estimate.technician}`}
            </>
          ) : (
            'Not booked into the diary yet.'
          )}
        </p>
        {canEdit && (
          <Link className="primary button-link" to={`/estimates/${id}/edit`}>
            Edit estimate
          </Link>
        )}
        <DocumentActions type="estimate" id={id} />
      </section>
      <ProgressRail state={state} />
      {!estimate.starts_at && (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role) && <BookInPanel id={id} />}
      <section className="estimate-sheet">
        <NextStep state={state} here="estimate" />
        <div className="estimate-parties">
          <div>
            <small>PREPARED FOR</small>
            <b>{estimate.full_name}</b>
            <span>{estimate.email}</span>
          </div>
          <div>
            <small>VEHICLE</small>
            <b>{estimate.registration}</b>
            <span>{estimate.make_model}</span>
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Description</th>
              <th>Type</th>
              <th>Qty</th>
              <th>Unit</th>
              <th>Net</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>{item.description}</td>
                <td>{humanise(item.item_type)}</td>
                <td>{item.quantity}</td>
                <td>GBP {money(item.unit_price)}</td>
                <td>GBP {money(item.quantity * item.unit_price)}</td>
              </tr>
            ))}
            {!items.length && (
              <tr>
                <td colSpan={5}>
                  No lines priced yet.{' '}
                  {canEdit ? <Link to={`/estimates/${id}/edit`}>Add labour and parts</Link> : 'Lines can also be added on the invoice.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="invoice-totals">
          <span>
            Subtotal <b>GBP {money(totals.subtotal)}</b>
          </span>
          <span>
            VAT <b>GBP {money(totals.vat)}</b>
          </span>
          <span>
            Total <b>GBP {money(totals.total)}</b>
          </span>
        </div>
        {estimate.notes && <p className="estimate-notes">{estimate.notes}</p>}
        {locked && invoice && (
          <p className="locked-note">
            This job has been invoiced. The estimate shows the lines from <Link to={`/invoices/${invoice.id}`}>the invoice</Link> as
            issued, and can no longer be changed.
          </p>
        )}
      </section>
    </AppLayout>
  );
}

/** Today in the browser's timezone, as YYYY-MM-DD: only a default for the date field. */
function localToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * "Book into diary" for an estimate with no booking: technician and times. The server confirms the booking and
 * opens its job card, then the diary opens on that day.
 */
function BookInPanel({ id }: { id: number }) {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const technicians = useQuery({
    queryKey: ['technicians', 'options'],
    queryFn: () => api.get<{ rows: TechnicianOption[] }>('/technicians/options'),
  });
  const book = useMutation({
    mutationFn: (body: BookEstimateRequest) => api.post<EstimateSavedResponse>(`/estimates/${id}/book`, body),
    onSuccess: (result) => {
      void invalidateJobState(queryClient);
      navigateWithFlash(result.date ? `/diary?date=${result.date}` : `/estimates/${id}`, 'success', result.message);
    },
  });
  const today = localToday();

  return (
    <section id="book-in" className="book-in" aria-labelledby="book-in-title">
      <div>
        <h3 id="book-in-title">Book into diary</h3>
        <p>Choose who will do the work and when. This confirms the booking and opens its job card.</p>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const values = formValues(event.currentTarget);
          book.mutate({ technician_id: values.technician_id, starts_at: values.starts_at, ends_at: values.ends_at });
        }}
      >
        <FormError error={book.error} />
        <div className="form-row">
          <Field label="Technician" error={fieldError(book.error, 'technician_id')}>
            <select name="technician_id" required disabled={!technicians.data}>
              {technicians.data?.rows.map((tech) => (
                <option key={tech.id} value={tech.id}>
                  {tech.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Starts" error={fieldError(book.error, 'starts_at')}>
            <input name="starts_at" type="datetime-local" defaultValue={`${today}T09:00`} required />
          </Field>
          <Field label="Ends" error={fieldError(book.error, 'ends_at')}>
            <input name="ends_at" type="datetime-local" defaultValue={`${today}T10:30`} required />
          </Field>
        </div>
        {technicians.data && !technicians.data.rows.length && <p className="error">Add an active technician before booking work.</p>}
        <button className="primary" disabled={book.isPending || !technicians.data?.rows.length}>
          Book into diary
        </button>
      </form>
    </section>
  );
}

/** /estimates/:id/edit. Edits every line (the PHP form could only edit the first). */
export function EstimateFormPage() {
  const id = Number(useParams().id);
  const detail = useQuery({ queryKey: ['estimates', id], queryFn: () => api.get<EstimateDetailResponse>(`/estimates/${id}`) });
  const title = 'Edit estimate';
  if (detail.isPending) return <AppLayout title={title} activeNav="/estimates"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title={title} activeNav="/estimates"><LoadError error={detail.error} /></AppLayout>;
  if (isInvoiceIssued(detail.data.invoice?.status)) {
    return <Navigate to={`/estimates/${id}`} replace state={{ flash: { type: 'error', message: 'This job has been invoiced, so the estimate can no longer be changed.' } }} />;
  }
  return (
    <AppLayout title={title} activeNav="/estimates">
      <EstimateEditor id={id} data={detail.data} />
    </AppLayout>
  );
}

function EstimateEditor({ id, data }: { id: number; data: EstimateDetailResponse }) {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const [jobType, setJobType] = useState(data.estimate.job_type);
  const category = useJobCategory(jobType, data.estimate.job_category);
  const [notes, setNotes] = useState(data.estimate.notes ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    data.items.length
      ? data.items.map(toDraftLine)
      : [toDraftLine({ item_type: 'labour', description: data.estimate.job_type, quantity: 1, unit_price: 0, vat_rate: 20 })],
  );

  const save = useMutation({
    mutationFn: () => api.put(`/estimates/${id}`, { job_type: jobType, job_category: category.value || undefined, notes, items: linesForApi(lines) }),
    onSuccess: () => {
      void invalidateJobState(queryClient);
      navigateWithFlash(`/estimates/${id}`, 'success', 'Estimate saved.');
    },
  });

  return (
    <section className="form-page estimate-form">
      <Link to={`/estimates/${id}`}>Back to estimate</Link>
      <form
        className="panel editor-form"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <header>
          <div>
            <h2>Edit estimate {bookingRef(id)}</h2>
            <p>
              {data.estimate.full_name} - {data.estimate.registration} {data.estimate.make_model}. Labour, parts, quantity, pricing and VAT.
            </p>
          </div>
        </header>
        <FormError error={save.error} />
        <div className="form-row">
          <Field label="Work required" error={fieldError(save.error, 'job_type')}>
            <input value={jobType} onChange={(event) => setJobType(event.target.value)} required maxLength={120} />
          </Field>
          <JobCategoryField category={category} error={fieldError(save.error, 'job_category')} />
        </div>
        <LineItemsEditor lines={lines} onChange={setLines} error={save.error} withType minLines={1} />
        <Field label="Customer notes" error={fieldError(save.error, 'notes')}>
          <textarea rows={4} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </Field>
        <div className="form-actions">
          <Link to={`/estimates/${id}`}>Cancel</Link>
          <button className="primary" disabled={save.isPending}>
            Save estimate
          </button>
        </div>
      </form>
    </section>
  );
}
