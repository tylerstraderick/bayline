import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import type { EstimateDetailResponse, EstimateListRow } from '../../../shared/api';
import { BOOKING_STATUS_LABELS, ROLE_GROUPS, humanise, isInvoiceIssued } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { DocumentActions } from '../components/DocumentActions';
import { Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { NextStep, ProgressRail, type JobState } from '../components/JobProgress';
import { LineItemsEditor, linesForApi, toDraftLine, type DraftLine } from '../components/LineItemsEditor';
import { RecordList, type Column } from '../components/RecordList';
import { bookingRef, money } from '../format';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';

const LIST_KEY = ['estimates'] as const;

const columns: Column<EstimateListRow>[] = [
  { label: 'Reference', render: (row) => bookingRef(row.id), text: (row) => bookingRef(row.id) },
  { label: 'Customer', render: (row) => row.customer, text: (row) => row.customer },
  { label: 'Vehicle', render: (row) => row.registration, text: (row) => row.registration },
  { label: 'Work required', render: (row) => row.job_type, text: (row) => row.job_type },
  { label: 'Total', render: (row) => `GBP ${money(row.estimate_total)}` },
  { label: 'Status', render: (row) => BOOKING_STATUS_LABELS[row.status], text: (row) => BOOKING_STATUS_LABELS[row.status] },
];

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
          emptyCopy="Every booking has an estimate. Add a booking in the workshop diary to create one."
        />
      )}
    </AppLayout>
  );
}

/** Estimates start as bookings (as in the PHP app), so "new estimate" sends the user to the diary. */
export function NewEstimateRedirect() {
  return (
    <Navigate
      to="/diary"
      replace
      state={{ flash: { type: 'success', message: 'Estimates start as a booking: add the booking here, then open its estimate.' } }}
    />
  );
}

export function jobStateFromEstimate(id: number, data: EstimateDetailResponse): JobState {
  return {
    bookingId: id,
    authorisation_status: data.estimate.authorisation_status,
    booking_status: data.estimate.status,
    job_status: data.jobStatus,
    invoice: data.invoice,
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
          <Link to={`/vehicles/${estimate.vehicle_id}`}>{estimate.registration}</Link> {estimate.make_model} - {estimate.job_type}
        </p>
        {canEdit && (
          <Link className="primary button-link" to={`/estimates/${id}/edit`}>
            Edit estimate
          </Link>
        )}
        <DocumentActions type="estimate" id={id} />
      </section>
      <ProgressRail state={state} />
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
  const [notes, setNotes] = useState(data.estimate.notes ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    data.items.length
      ? data.items.map(toDraftLine)
      : [toDraftLine({ item_type: 'labour', description: data.estimate.job_type, quantity: 1, unit_price: 0, vat_rate: 20 })],
  );

  const save = useMutation({
    mutationFn: () => api.put(`/estimates/${id}`, { job_type: jobType, notes, items: linesForApi(lines) }),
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
        <Field label="Work required" error={fieldError(save.error, 'job_type')}>
          <input value={jobType} onChange={(event) => setJobType(event.target.value)} required maxLength={120} />
        </Field>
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
