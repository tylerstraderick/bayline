import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { InvoiceDetailResponse, InvoiceListRow } from '../../../shared/api';
import { INVOICE_STATUS_LABELS, PAYMENT_METHOD_LABELS, PAYMENT_METHODS, ROLE_GROUPS, humanise } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { DocumentActions } from '../components/DocumentActions';
import { EmptyState, Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { NextStep, ProgressRail, type JobState } from '../components/JobProgress';
import { LineItemsEditor, draftTotals, linesForApi, toDraftLine, type DraftLine } from '../components/LineItemsEditor';
import { addedDate, fullDate, money } from '../format';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';

/** /invoices (PHP invoices.php). Invoices are created from a completed job, so there is no "new" button. */
export function InvoicesPage() {
  const list = useQuery({ queryKey: ['invoices'], queryFn: () => api.get<{ rows: InvoiceListRow[] }>('/invoices') });
  const [query, setQuery] = useState('');
  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    const all = list.data?.rows ?? [];
    return term ? all.filter((row) => `${row.invoice_number} ${row.full_name} ${row.registration}`.toLowerCase().includes(term)) : all;
  }, [list.data, query]);

  return (
    <AppLayout title="Invoices">
      <section className="content-head">
        <p>Track issued invoices, payments and outstanding balances.</p>
      </section>
      <section className="panel records">
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !list.data.rows.length ? (
          <EmptyState title="No invoices yet" copy="Complete a job, then create its invoice from the estimate or job card." />
        ) : (
          <>
            <div className="record-tools">
              <label>
                Search <input type="search" placeholder="Invoice, customer or registration" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Customer</th>
                    <th>Vehicle</th>
                    <th>Date</th>
                    <th>Total</th>
                    <th>Paid</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Link className="record-name" to={`/invoices/${row.id}`}>
                          {row.invoice_number}
                        </Link>
                      </td>
                      <td>{row.full_name}</td>
                      <td>{row.registration}</td>
                      <td>{addedDate(row.created_at)}</td>
                      <td>GBP {money(row.total)}</td>
                      <td>GBP {money(row.paid)}</td>
                      <td>
                        <span className={`status invoice-${row.status}`}>{INVOICE_STATUS_LABELS[row.status]}</span>
                      </td>
                      <td>
                        <Link className="view-link" to={`/invoices/${row.id}`}>
                          View
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </AppLayout>
  );
}

/** /invoices/:id (PHP invoice.php + record-payment.php). Drafts are editable; payments issue a draft. */
export function InvoicePage() {
  const id = Number(useParams().id);
  const { company } = useSession();
  const detail = useQuery({ queryKey: ['invoices', id], queryFn: () => api.get<InvoiceDetailResponse>(`/invoices/${id}`) });

  if (detail.isPending) return <AppLayout title="Invoice" activeNav="/invoices"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title="Invoice" activeNav="/invoices"><LoadError error={detail.error} /></AppLayout>;

  const data = detail.data;
  const { invoice } = data;
  const frontDesk = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const draft = invoice.status === 'draft';
  const state: JobState = {
    bookingId: invoice.booking_id,
    authorisation_status: invoice.authorisation_status,
    booking_status: invoice.booking_status,
    job_status: data.jobStatus,
    invoice: { id: invoice.id, status: invoice.status },
  };

  return (
    <AppLayout title={invoice.invoice_number} activeNav="/invoices">
      <section className="record-head">
        <Link to="/invoices">Back to invoices</Link>
        <div>
          <h2>{invoice.invoice_number}</h2>
          <span className={`status invoice-${invoice.status}`}>{INVOICE_STATUS_LABELS[invoice.status]}</span>
        </div>
        <p>
          <Link to={`/customers/${invoice.customer_id}`}>{invoice.full_name}</Link> -{' '}
          <Link to={`/vehicles/${invoice.vehicle_id}`}>{invoice.registration}</Link> {invoice.make_model}
        </p>
        <DocumentActions type="invoice" id={invoice.id} />
      </section>
      <ProgressRail state={state} />
      <section className="estimate-sheet">
        <NextStep state={state} here="invoice" />
        <div className="estimate-parties">
          <div>
            <small>BILLED TO</small>
            <b>{invoice.full_name}</b>
            <span>{invoice.email}</span>
          </div>
          <div>
            <small>INVOICE</small>
            <b>{invoice.invoice_number}</b>
            <span>
              {invoice.issued_at ? `Issued ${fullDate(invoice.issued_at)}` : 'Draft: not yet issued'}
              {invoice.due_at && ` · Due ${fullDate(`${invoice.due_at}T12:00:00`)}`}
            </span>
          </div>
        </div>
        {draft && frontDesk ? <DraftLines key={JSON.stringify(data.items)} data={data} /> : <IssuedLines data={data} />}
        {frontDesk && data.balance > 0 && invoice.status !== 'void' && <PaymentForm data={data} />}
        {data.payments.length > 0 && (
          <div className="payment-history">
            <h4>Payments</h4>
            <table>
              <tbody>
                {data.payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{fullDate(payment.paid_at)}</td>
                    <td>{PAYMENT_METHOD_LABELS[payment.method]}</td>
                    <td>{payment.reference}</td>
                    <td>GBP {money(payment.amount)}</td>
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

function IssuedLines({ data }: { data: InvoiceDetailResponse }) {
  const { invoice, items, paid, balance } = data;
  return (
    <>
      <table>
        <thead>
          <tr>
            <th>Description</th>
            <th>Type</th>
            <th>Qty</th>
            <th>Unit</th>
            <th>Net</th>
            <th>VAT</th>
          </tr>
        </thead>
        <tbody>
          {items.map((line) => (
            <tr key={line.id}>
              <td>{line.description}</td>
              <td>{humanise(line.item_type)}</td>
              <td>{line.quantity}</td>
              <td>GBP {money(line.unit_price)}</td>
              <td>GBP {money(line.quantity * line.unit_price)}</td>
              <td>{line.vat_rate}%</td>
            </tr>
          ))}
          {!items.length && (
            <tr>
              <td colSpan={6}>No lines on this invoice.</td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="invoice-totals">
        <span>
          Subtotal <b>GBP {money(invoice.subtotal)}</b>
        </span>
        <span>
          VAT <b>GBP {money(invoice.vat_total)}</b>
        </span>
        <span>
          Total <b>GBP {money(invoice.total)}</b>
        </span>
        <span>
          Paid <b>GBP {money(paid)}</b>
        </span>
        <span>
          Balance <b>GBP {money(balance)}</b>
        </span>
      </div>
    </>
  );
}

/** Editable lines for a draft invoice, plus Save / Rebuild / Issue. */
function DraftLines({ data }: { data: InvoiceDetailResponse }) {
  const id = data.invoice.id;
  const queryClient = useQueryClient();
  const [lines, setLines] = useState<DraftLine[]>(() => data.items.map(toDraftLine));
  const saved = JSON.stringify(linesForApi(data.items.map(toDraftLine)));
  const dirty = JSON.stringify(linesForApi(lines)) !== saved;
  const refresh = () => invalidateJobState(queryClient);

  const save = useMutation({ mutationFn: () => api.put(`/invoices/${id}/lines`, { items: linesForApi(lines) }), onSuccess: refresh });
  const rebuild = useMutation({ mutationFn: () => api.post(`/invoices/${id}/rebuild`), onSuccess: refresh });
  const issue = useMutation({
    // Save any unsaved edits first so what is issued is what is on screen.
    mutationFn: async () => {
      if (dirty) await api.put(`/invoices/${id}/lines`, { items: linesForApi(lines) });
      await api.post(`/invoices/${id}/issue`);
    },
    onSuccess: refresh,
    onError: refresh,
  });
  const busy = save.isPending || rebuild.isPending || issue.isPending;
  const total = draftTotals(lines).total;

  return (
    <form
      className="draft-invoice"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <p className="draft-note">
        Draft invoice: built from the estimate and the parts used on the job card. Check the lines before issuing; they are fixed once the
        invoice is issued or a payment is taken.
      </p>
      <FormError error={save.error ?? rebuild.error ?? issue.error} />
      <LineItemsEditor lines={lines} onChange={setLines} error={save.error ?? issue.error} withType />
      <div className="draft-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => window.confirm('Replace these lines with the current estimate and job card parts?') && rebuild.mutate()}
        >
          Rebuild from estimate &amp; job card
        </button>
        <button type="submit" disabled={busy || !dirty}>
          {dirty ? 'Save lines' : 'Saved'}
        </button>
        <button type="button" className="primary" disabled={busy || total <= 0} onClick={() => issue.mutate()}>
          Issue invoice
        </button>
      </div>
    </form>
  );
}

function PaymentForm({ data }: { data: InvoiceDetailResponse }) {
  const queryClient = useQueryClient();
  const draft = data.invoice.status === 'draft';
  const pay = useMutation({
    mutationFn: (values: Record<string, string>) => api.post(`/invoices/${data.invoice.id}/payments`, values),
    onSuccess: () => invalidateJobState(queryClient),
  });
  return (
    <form
      className="payment-form"
      key={data.balance /* reset the amount to the new balance after each payment */}
      onSubmit={(event) => {
        event.preventDefault();
        if (draft && !window.confirm('Taking a payment issues this invoice, and its lines can then no longer be changed. Continue?')) return;
        pay.mutate(formValues(event.currentTarget));
      }}
    >
      <Field label="Payment amount" error={fieldError(pay.error, 'amount')}>
        <input type="number" name="amount" min="0.01" step="0.01" max={data.balance} defaultValue={data.balance.toFixed(2)} required />
      </Field>
      <Field label="Method" error={fieldError(pay.error, 'method')}>
        <select name="method" defaultValue="card">
          {PAYMENT_METHODS.map((method) => (
            <option key={method} value={method}>
              {PAYMENT_METHOD_LABELS[method]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Reference" error={fieldError(pay.error, 'reference')}>
        <input name="reference" maxLength={120} />
      </Field>
      <button className="primary" disabled={pay.isPending}>
        Record payment
      </button>
      {pay.error && !fieldError(pay.error, 'amount') && <FormError error={pay.error} />}
    </form>
  );
}
