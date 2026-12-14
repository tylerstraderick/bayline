import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { MoneyReportResponse } from '../../../shared/api';
import {
  COST_TYPE_LABELS,
  ESTIMATE_ITEM_TYPES,
  INVOICE_STATUS_LABELS,
  JOB_CATEGORIES,
  JOB_CATEGORY_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_METHODS,
  type EstimateItemType,
} from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { LoadError, Loading } from '../components/common';
import { jobCategoryLabel } from '../components/JobCategory';
import { money as plainMoney, shortDate } from '../format';

// /money: the owner's view of money in (invoiced, and payments received, side by side so they can be reconciled)
// and money out on parts. GET /api/money does the sums; this page only lays them out.

const FILTER_KEYS = ['from', 'to', 'category', 'cost_type'] as const;
type ListView = 'invoices' | 'payments' | 'bills';

/** "£1,234.50", "-£85.00" */
function money(value: number): string {
  return value < 0 ? `-£${plainMoney(-value)}` : `£${plainMoney(value)}`;
}
function isoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Quick periods, worked out from the garage's "today" as the server sees it. */
function presets(today: string): { label: string; from: string; to: string }[] {
  const [year, month] = today.split('-').map(Number) as [number, number];
  const lastMonthEnd = new Date(year, month - 1, 0);
  const yearAgo = new Date(year, month - 1, Number(today.slice(8)) + 1);
  yearAgo.setFullYear(year - 1);
  return [
    { label: 'This month', from: `${today.slice(0, 7)}-01`, to: today },
    { label: 'Last month', from: isoDate(new Date(year, month - 2, 1)), to: isoDate(lastMonthEnd) },
    { label: 'Last 3 months', from: isoDate(new Date(year, month - 3, 1)), to: today },
    { label: 'This year', from: `${year}-01-01`, to: today },
    { label: 'Last 12 months', from: isoDate(yearAgo), to: today },
  ];
}

export function MoneyPage() {
  const [params, setParams] = useSearchParams();
  const query = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  const report = useQuery({
    queryKey: ['money', query.toString()],
    queryFn: () => api.get<MoneyReportResponse>(`/money${query.size ? `?${query}` : ''}`),
    placeholderData: (previous) => previous,
  });

  const setFilter = (changes: Partial<Record<(typeof FILTER_KEYS)[number], string>>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  };

  return (
    <AppLayout title="Money" activeNav="/money">
      <section className="content-head">
        <p>Money coming in from invoices and payments, and going out on parts. Owners only.</p>
      </section>
      {report.isPending ? (
        <Loading />
      ) : report.isError && !report.data ? (
        <LoadError error={report.error} />
      ) : (
        <MoneyReport data={report.data!} error={report.isError ? report.error : null} loading={report.isFetching} setFilter={setFilter} />
      )}
    </AppLayout>
  );
}

function MoneyReport({
  data,
  error,
  loading,
  setFilter,
}: {
  data: MoneyReportResponse;
  error: unknown;
  loading: boolean;
  setFilter: (changes: Partial<Record<(typeof FILTER_KEYS)[number], string>>) => void;
}) {
  const [view, setView] = useState<ListView>('invoices');
  const typeLabel = data.cost_type ? COST_TYPE_LABELS[data.cost_type].toLowerCase() : null;
  const shownTypes: readonly EstimateItemType[] = data.cost_type ? [data.cost_type] : ESTIMATE_ITEM_TYPES;
  const notes = [
    data.category && 'Supplier bills aren’t tied to jobs, so they aren’t filtered by job category.',
    data.cost_type && 'Payments aren’t split by cost type, so they show in full.',
    data.cost_type === 'labour' && 'Supplier bills have no labour, and wages aren’t recorded, so nothing goes out on labour here.',
  ].filter(Boolean) as string[];

  return (
    <div className={`money-page${loading ? ' is-loading' : ''}`}>
      <section className="panel money-filters">
        <div className="money-presets" role="group" aria-label="Period">
          {presets(data.today).map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={preset.from === data.from && preset.to === data.to ? 'on' : ''}
              onClick={() => setFilter({ from: preset.from, to: preset.to })}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="money-fields">
          <label>
            From
            <input type="date" value={data.from} max={data.to} onChange={(event) => event.target.value && setFilter({ from: event.target.value })} />
          </label>
          <label>
            To
            <input type="date" value={data.to} min={data.from} onChange={(event) => event.target.value && setFilter({ to: event.target.value })} />
          </label>
          <label>
            Job category
            <select value={data.category ?? ''} onChange={(event) => setFilter({ category: event.target.value })}>
              <option value="">All categories</option>
              {JOB_CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {JOB_CATEGORY_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Cost type
            <select value={data.cost_type ?? ''} onChange={(event) => setFilter({ cost_type: event.target.value })}>
              <option value="">Labour, parts and other</option>
              {ESTIMATE_ITEM_TYPES.map((value) => (
                <option key={value} value={value}>
                  {COST_TYPE_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error ? <LoadError error={error} /> : null}
        {notes.length > 0 && (
          <ul className="money-notes">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="metric-row money-metrics">
        <Metric label={typeLabel ? `Invoiced (${typeLabel})` : 'Invoiced'} value={data.invoiced.gross} caption={`${money(data.invoiced.net)} net · ${count(data.invoiced.count, 'invoice')}`} />
        <Metric label="Payments received" value={data.received.total} caption={count(data.received.count, 'payment')} />
        <Metric
          label="Owed to you today"
          value={data.outstanding.total}
          caption={data.outstanding.overdue_count ? `${money(data.outstanding.overdue)} overdue · ${count(data.outstanding.overdue_count, 'invoice')}` : count(data.outstanding.count, 'invoice')}
          warn={data.outstanding.overdue_count > 0}
        />
        <Metric label={typeLabel ? `Supplier bills (${typeLabel})` : 'Supplier bills'} value={data.bills.gross} caption={`${money(data.bills.net)} net · ${count(data.bills.count, 'bill')}`} />
      </section>

      <div className="money-grid">
        <section className="panel money-panel">
          <header>
            <div>
              <h3>Money in</h3>
              <p>Invoiced by issue date, against payments by the day they were taken</p>
            </div>
          </header>
          <table className="money-table">
            <tbody>
              {shownTypes.map((type) => (
                <tr key={type}>
                  <th>{COST_TYPE_LABELS[type]}</th>
                  <td className="num">{money(data.invoiced.by_type[type])}</td>
                </tr>
              ))}
              <tr>
                <th>VAT</th>
                <td className="num">{money(data.invoiced.vat)}</td>
              </tr>
              <tr className="total">
                <th>Invoiced</th>
                <td className="num">{money(data.invoiced.gross)}</td>
              </tr>
              {PAYMENT_METHODS.filter((method) => data.received.by_method[method]).map((method) => (
                <tr key={method}>
                  <th>{PAYMENT_METHOD_LABELS[method]} payments</th>
                  <td className="num">{money(data.received.by_method[method])}</td>
                </tr>
              ))}
              <tr className="total">
                <th>Received</th>
                <td className="num">{money(data.received.total)}</td>
              </tr>
            </tbody>
          </table>
          <p className="money-foot">
            Payments in the period can be for invoices from earlier periods, so the two totals rarely match. Use the lists
            below to reconcile them.
          </p>
        </section>
        <section className="panel money-panel">
          <header>
            <div>
              <h3>Money out on parts</h3>
              <p>Supplier bills received, by their invoice date</p>
            </div>
          </header>
          <table className="money-table">
            <tbody>
              {data.cost_type !== 'other' && (
                <tr>
                  <th>Parts</th>
                  <td className="num">{money(data.bills.parts)}</td>
                </tr>
              )}
              {data.cost_type !== 'part' && (
                <tr>
                  <th>Delivery and other charges</th>
                  <td className="num">{money(data.bills.charges)}</td>
                </tr>
              )}
              <tr>
                <th>VAT</th>
                <td className="num">{money(data.bills.vat)}</td>
              </tr>
              <tr className="total">
                <th>Supplier bills</th>
                <td className="num">{money(data.bills.gross)}</td>
              </tr>
              <tr>
                <th>Stock parts used on invoiced jobs (at cost)</th>
                <td className="num">{money(data.parts_cost)}</td>
              </tr>
            </tbody>
          </table>
          <p className="money-foot">
            Bills are what you bought; parts used is what went into the jobs you invoiced. They overlap, so don’t add them
            together.
          </p>
        </section>
      </div>

      <section className="panel records money-categories">
        <header>
          <div>
            <h3>By job category</h3>
            <p>Jobs invoiced in the period. Gross profit is net sales less stock parts at cost; wages aren’t included.</p>
          </div>
        </header>
        {data.categories.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Category</th>
                  <th className="num">Jobs</th>
                  {shownTypes.map((type) => (
                    <th key={type} className="num">
                      {COST_TYPE_LABELS[type]}
                    </th>
                  ))}
                  <th className="num">Net sales</th>
                  <th className="num">Parts cost</th>
                  <th className="num">Gross profit</th>
                  <th className="num">Paid so far</th>
                </tr>
              </thead>
              <tbody>
                {data.categories.map((row) => (
                  <tr key={row.job_category}>
                    <td>
                      <button type="button" className="link-button" onClick={() => setFilter({ category: row.job_category })}>
                        {jobCategoryLabel(row.job_category)}
                      </button>
                    </td>
                    <td className="num">{row.jobs}</td>
                    {shownTypes.map((type) => (
                      <td key={type} className="num">
                        {money(type === 'labour' ? row.labour : type === 'part' ? row.parts : row.other)}
                      </td>
                    ))}
                    <td className="num">{money(row.net)}</td>
                    <td className="num">{money(row.parts_cost)}</td>
                    <td className={`num${row.gross_profit < 0 ? ' negative' : ''}`}>{money(row.gross_profit)}</td>
                    <td className="num">{money(row.paid)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="money-empty">No invoices issued in this period.</p>
        )}
      </section>

      <section className="panel records money-lists">
        <div className="record-tools">
          <div className="segmented" role="tablist" aria-label="List to show">
            {(
              [
                ['invoices', `Invoices (${data.invoiced.count})`],
                ['payments', `Payments (${data.received.count})`],
                ['bills', `Supplier bills (${data.bills.count})`],
              ] as const
            ).map(([value, label]) => (
              <button key={value} type="button" role="tab" aria-selected={view === value} className={view === value ? 'on' : ''} onClick={() => setView(value)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        {data.truncated && <p className="money-empty">Long lists show the latest 500 rows. The totals above cover the whole period.</p>}
        {view === 'invoices' ? <InvoiceList data={data} /> : view === 'payments' ? <PaymentList data={data} /> : <BillList data={data} />}
      </section>
    </div>
  );
}

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function Metric({ label, value, caption, warn }: { label: string; value: number; caption: string; warn?: boolean }) {
  return (
    <article>
      <div>
        <span>{label}</span>
        <strong className={warn ? 'warn' : undefined}>{money(value)}</strong>
        <small>{caption}</small>
      </div>
    </article>
  );
}

function InvoiceList({ data }: { data: MoneyReportResponse }) {
  if (!data.invoices.length) return <p className="money-empty">No invoices issued in this period.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Invoice</th>
            <th>Issued</th>
            <th>Customer</th>
            <th>Job</th>
            <th>Status</th>
            <th className="num">{data.cost_type ? `Net (${COST_TYPE_LABELS[data.cost_type].toLowerCase()})` : 'Net'}</th>
            <th className="num">Total</th>
            <th className="num">Paid</th>
            <th className="num">Balance</th>
          </tr>
        </thead>
        <tbody>
          {data.invoices.map((row) => {
            const overdue = row.balance > 0 && row.due_at !== null && row.due_at < data.today;
            return (
              <tr key={row.id}>
                <td>
                  <Link className="record-name" to={`/invoices/${row.id}`}>
                    {row.invoice_number}
                  </Link>
                </td>
                <td>{shortDate(row.issued_on)}</td>
                <td>
                  {row.full_name}
                  <small className="money-sub">{row.registration}</small>
                </td>
                <td>
                  {row.job_type}
                  <small className="money-sub">{jobCategoryLabel(row.job_category)}</small>
                </td>
                <td>{INVOICE_STATUS_LABELS[row.status]}</td>
                <td className="num">{money(row.net)}</td>
                <td className="num">{money(row.total)}</td>
                <td className="num">{money(row.paid)}</td>
                <td className={`num${overdue ? ' negative' : ''}`} title={overdue && row.due_at ? `Due ${shortDate(row.due_at)}` : undefined}>
                  {money(row.balance)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PaymentList({ data }: { data: MoneyReportResponse }) {
  if (!data.payments.length) return <p className="money-empty">No payments taken in this period.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Invoice</th>
            <th>Customer</th>
            <th>Category</th>
            <th>Method</th>
            <th>Reference</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {data.payments.map((row) => (
            <tr key={row.id}>
              <td>{shortDate(row.paid_on)}</td>
              <td>
                <Link className="record-name" to={`/invoices/${row.invoice_id}`}>
                  {row.invoice_number}
                </Link>
              </td>
              <td>{row.full_name}</td>
              <td>{jobCategoryLabel(row.job_category)}</td>
              <td>{PAYMENT_METHOD_LABELS[row.method]}</td>
              <td>{row.reference ?? ''}</td>
              <td className="num">{money(row.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BillList({ data }: { data: MoneyReportResponse }) {
  if (!data.bill_rows.length) return <p className="money-empty">No supplier bills received for this period.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Supplier</th>
            <th>Invoice</th>
            <th className="num">Parts</th>
            <th className="num">Charges</th>
            <th className="num">Net</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {data.bill_rows.map((row) => (
            <tr key={row.id}>
              <td>{shortDate(row.bill_date)}</td>
              <td>{row.supplier ?? 'Unknown supplier'}</td>
              <td>
                <Link className="record-name" to={`/stock/invoices/${row.id}`}>
                  {row.invoice_number ?? 'No number'}
                </Link>
              </td>
              <td className="num">{money(row.parts)}</td>
              <td className="num">{money(row.charges)}</td>
              <td className="num">{money(row.net)}</td>
              <td className="num">{money(row.gross)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
