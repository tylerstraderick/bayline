import { Router } from 'express';
import { sql } from 'kysely';
import type {
  MoneyBillRow,
  MoneyCategoryRow,
  MoneyInvoiceRow,
  MoneyPaymentRow,
  MoneyReportResponse,
} from '../../shared/api';
import {
  ESTIMATE_ITEM_TYPES,
  JOB_CATEGORIES,
  PAYMENT_METHODS,
  ROLE_GROUPS,
  lineTotals,
  type EstimateItemType,
  type JobCategory,
  type PaymentMethod,
} from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { config } from '../config';
import { db } from '../db';
import { HttpError } from '../lib/http';
import { isIsoDate, todayLocal } from '../lib/time';

/**
 * Owner money view: money in (invoiced, and payments actually received, kept separate so they can be reconciled),
 * what is still owed, and money out on parts (supplier bills received, and stock parts used on jobs at cost).
 * Filterable by date range, job category and cost type. Owners only.
 */
export const moneyRouter = Router();
moneyRouter.use(requireRole(ROLE_GROUPS.ownerOnly));

/** Longest period one report covers. */
const MAX_DAYS = 731;
/** Rows per list; the totals always cover the whole period. */
const LIST_LIMIT = 500;

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const sum = (values: number[]) => round2(values.reduce((total, value) => total + value, 0));

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function readFilters(query: Record<string, unknown>, today: string) {
  const from = isIsoDate(query.from) ? query.from : `${today.slice(0, 7)}-01`;
  const to = isIsoDate(query.to) ? query.to : today;
  if (to < from) throw new HttpError(422, 'The end date is before the start date.', { fields: { to: 'Choose a date on or after the start date.' } });
  if (daysBetween(from, to) >= MAX_DAYS) {
    throw new HttpError(422, 'Choose a period of up to two years.', { fields: { from: 'Choose a period of up to two years.' } });
  }
  const category = (JOB_CATEGORIES as readonly string[]).includes(String(query.category)) ? (query.category as JobCategory) : null;
  const costType = (ESTIMATE_ITEM_TYPES as readonly string[]).includes(String(query.cost_type)) ? (query.cost_type as EstimateItemType) : null;
  return { from, to, category, costType };
}

moneyRouter.get('/', async (req, res) => {
  const companyId = company(req).id;
  const today = todayLocal();
  const { from, to, category, costType } = readFilters(req.query, today);
  const tz = config().APP_TIMEZONE;
  // Stored instants are compared by their date in the garage's timezone, not the database's (UTC on Supabase).
  const localDate = (column: string) => sql<string>`(${sql.ref(column)} at time zone ${tz})::date`;
  const inPeriod = (date: ReturnType<typeof localDate>) => sql<boolean>`${date} between ${from}::date and ${to}::date`;

  // Money in: invoices issued in the period ---------------------------------------------------------------------
  const periodInvoices = () => {
    let query = db()
      .selectFrom('invoices as i')
      .innerJoin('bookings as b', (join) => join.onRef('b.id', '=', 'i.booking_id').onRef('b.company_id', '=', 'i.company_id'))
      .where('i.company_id', '=', companyId)
      .where('i.status', 'not in', ['draft', 'void'])
      .where('i.issued_at', 'is not', null)
      .where(inPeriod(localDate('i.issued_at')));
    if (category) query = query.where('b.job_category', '=', category);
    return query;
  };

  const [invoiceRows, itemRows, paidRows, partsCostRows] = await Promise.all([
    periodInvoices()
      .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
      .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
      .select([
        'i.id',
        'i.invoice_number',
        'i.status',
        'i.subtotal',
        'i.vat_total',
        'i.total',
        'i.due_at',
        sql<string>`to_char(i.issued_at at time zone ${tz}, 'YYYY-MM-DD')`.as('issued_on'),
        'b.id as booking_id',
        'b.job_type',
        'b.job_category',
        'c.full_name',
        'v.registration',
      ])
      .orderBy('i.issued_at', 'desc')
      .orderBy('i.id', 'desc')
      .execute(),
    db()
      .selectFrom('invoice_items')
      .select(['invoice_id', 'item_type', 'quantity', 'unit_price', 'vat_rate'])
      .where('company_id', '=', companyId)
      .where('invoice_id', 'in', periodInvoices().select('i.id'))
      .execute(),
    db()
      .selectFrom('payments')
      .select((eb) => ['invoice_id', eb.fn.sum<number>('amount').as('paid')])
      .where('company_id', '=', companyId)
      .where('invoice_id', 'in', periodInvoices().select('i.id'))
      .groupBy('invoice_id')
      .execute(),
    db()
      .selectFrom('job_parts as jp')
      .innerJoin('job_cards as jc', (join) => join.onRef('jc.id', '=', 'jp.job_card_id').onRef('jc.company_id', '=', 'jp.company_id'))
      .select(['jc.booking_id', sql<number>`sum(jp.quantity * jp.unit_cost)`.as('cost')])
      .where('jp.company_id', '=', companyId)
      .where('jc.booking_id', 'in', periodInvoices().select('i.booking_id'))
      .groupBy('jc.booking_id')
      .execute(),
  ]);

  const itemsByInvoice = new Map<number, typeof itemRows>();
  for (const item of itemRows) {
    if (costType && item.item_type !== costType) continue;
    itemsByInvoice.set(item.invoice_id, [...(itemsByInvoice.get(item.invoice_id) ?? []), item]);
  }
  const paidByInvoice = new Map(paidRows.map((row) => [row.invoice_id, round2(Number(row.paid))]));
  const showPartsCost = costType === null || costType === 'part';
  const partsCostByBooking = new Map(showPartsCost ? partsCostRows.map((row) => [row.booking_id, round2(Number(row.cost))]) : []);

  const invoices = invoiceRows.flatMap((invoice) => {
    const items = itemsByInvoice.get(invoice.id) ?? [];
    // With a cost type chosen, an invoice with no lines of that type isn't part of the picture.
    if (costType && !items.length) return [];
    const byType = Object.fromEntries(
      ESTIMATE_ITEM_TYPES.map((type) => [type, lineTotals(items.filter((item) => item.item_type === type)).subtotal]),
    ) as Record<EstimateItemType, number>;
    // The whole invoice uses its stored totals, so the figures match the invoice the customer has.
    const totals = costType ? lineTotals(items) : { subtotal: invoice.subtotal, vat: invoice.vat_total, total: invoice.total };
    const paid = paidByInvoice.get(invoice.id) ?? 0;
    return [{ ...invoice, byType, totals, paid, balance: round2(invoice.total - paid) }];
  });

  // Money in: payments received in the period -------------------------------------------------------------------
  let paymentQuery = db()
    .selectFrom('payments as p')
    .innerJoin('invoices as i', (join) => join.onRef('i.id', '=', 'p.invoice_id').onRef('i.company_id', '=', 'p.company_id'))
    .innerJoin('bookings as b', (join) => join.onRef('b.id', '=', 'i.booking_id').onRef('b.company_id', '=', 'i.company_id'))
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .select([
      'p.id',
      sql<string>`to_char(p.paid_at at time zone ${tz}, 'YYYY-MM-DD')`.as('paid_on'),
      'p.amount',
      'p.method',
      'p.reference',
      'i.id as invoice_id',
      'i.invoice_number',
      'b.job_category',
      'c.full_name',
    ])
    .where('p.company_id', '=', companyId)
    .where(inPeriod(localDate('p.paid_at')));
  if (category) paymentQuery = paymentQuery.where('b.job_category', '=', category);

  // Still owed today, whenever it was invoiced --------------------------------------------------------------------
  let outstandingQuery = db()
    .selectFrom('invoices as i')
    .innerJoin('bookings as b', (join) => join.onRef('b.id', '=', 'i.booking_id').onRef('b.company_id', '=', 'i.company_id'))
    .leftJoin('payments as p', (join) => join.onRef('p.invoice_id', '=', 'i.id').onRef('p.company_id', '=', 'i.company_id'))
    .select((eb) => ['i.id', 'i.total', 'i.due_at', eb.fn.coalesce(eb.fn.sum<number>('p.amount'), sql<number>`0`).as('paid')])
    .where('i.company_id', '=', companyId)
    .where('i.status', 'in', ['sent', 'part_paid'])
    .groupBy('i.id');
  if (category) outstandingQuery = outstandingQuery.where('b.job_category', '=', category);

  // Money out: supplier bills received, dated in the period --------------------------------------------------------
  const billDate = sql<string>`coalesce(si.invoice_date, (si.received_at at time zone ${tz})::date)`;
  const periodBills = () =>
    db()
      .selectFrom('supplier_invoices as si')
      .where('si.company_id', '=', companyId)
      .where('si.status', '=', 'received')
      .where(sql<boolean>`${billDate} between ${from}::date and ${to}::date`);

  const [paymentRows, outstandingRows, billRows, billLineRows] = await Promise.all([
    paymentQuery.orderBy('p.paid_at', 'desc').orderBy('p.id', 'desc').execute(),
    outstandingQuery.execute(),
    periodBills()
      .leftJoin('suppliers as s', (join) => join.onRef('s.id', '=', 'si.supplier_id').onRef('s.company_id', '=', 'si.company_id'))
      .select([
        'si.id',
        sql<string>`to_char(${billDate}, 'YYYY-MM-DD')`.as('bill_date'),
        'si.invoice_number',
        sql<string | null>`coalesce(s.name, si.supplier_name_read)`.as('supplier'),
      ])
      .orderBy(billDate, 'desc')
      .orderBy('si.id', 'desc')
      .execute(),
    db()
      .selectFrom('supplier_invoice_lines')
      .select(['supplier_invoice_id', 'line_type', 'quantity', 'unit_cost', 'vat_rate'])
      .where('company_id', '=', companyId)
      .where('supplier_invoice_id', 'in', periodBills().select('si.id'))
      .execute(),
  ]);

  // Bill lines are parts, or charges (delivery and the like), which count as "other". Nothing on a bill is labour.
  const billLineType = (lineType: 'part' | 'charge'): EstimateItemType => (lineType === 'part' ? 'part' : 'other');
  const linesByBill = new Map<number, { line_type: 'part' | 'charge'; quantity: number; unit_price: number; vat_rate: number }[]>();
  for (const line of billLineRows) {
    if (costType && billLineType(line.line_type) !== costType) continue;
    const lines = linesByBill.get(line.supplier_invoice_id) ?? [];
    lines.push({ line_type: line.line_type, quantity: line.quantity, unit_price: line.unit_cost, vat_rate: line.vat_rate });
    linesByBill.set(line.supplier_invoice_id, lines);
  }
  const bills = billRows.flatMap((bill) => {
    const lines = linesByBill.get(bill.id) ?? [];
    if (costType && !lines.length) return [];
    const totals = lineTotals(lines);
    return [
      {
        ...bill,
        parts: lineTotals(lines.filter((line) => line.line_type === 'part')).subtotal,
        charges: lineTotals(lines.filter((line) => line.line_type === 'charge')).subtotal,
        totals,
      },
    ];
  });

  // By job category ---------------------------------------------------------------------------------------------
  const byCategory = new Map<JobCategory, typeof invoices>();
  for (const invoice of invoices) byCategory.set(invoice.job_category, [...(byCategory.get(invoice.job_category) ?? []), invoice]);
  const categories: MoneyCategoryRow[] = [...byCategory.entries()]
    .map(([jobCategory, rows]) => {
      const bookingIds = [...new Set(rows.map((row) => row.booking_id))];
      const net = sum(rows.map((row) => row.totals.subtotal));
      const partsCost = sum(bookingIds.map((id) => partsCostByBooking.get(id) ?? 0));
      return {
        job_category: jobCategory,
        jobs: bookingIds.length,
        labour: sum(rows.map((row) => row.byType.labour)),
        parts: sum(rows.map((row) => row.byType.part)),
        other: sum(rows.map((row) => row.byType.other)),
        net,
        parts_cost: partsCost,
        gross_profit: round2(net - partsCost),
        paid: sum(rows.map((row) => row.paid)),
      };
    })
    .sort((a, b) => b.net - a.net || JOB_CATEGORIES.indexOf(a.job_category) - JOB_CATEGORIES.indexOf(b.job_category));

  const byMethod = Object.fromEntries(
    PAYMENT_METHODS.map((method) => [method, sum(paymentRows.filter((row) => row.method === method).map((row) => row.amount))]),
  ) as Record<PaymentMethod, number>;
  const owed = outstandingRows
    .map((row) => ({ due_at: row.due_at, balance: round2(row.total - Number(row.paid)) }))
    .filter((row) => row.balance > 0);
  const overdue = owed.filter((row) => row.due_at !== null && row.due_at < today);

  const invoiceList: MoneyInvoiceRow[] = invoices.slice(0, LIST_LIMIT).map((invoice) => ({
    id: invoice.id,
    invoice_number: invoice.invoice_number,
    issued_on: invoice.issued_on,
    due_at: invoice.due_at,
    status: invoice.status,
    booking_id: invoice.booking_id,
    job_type: invoice.job_type,
    job_category: invoice.job_category,
    full_name: invoice.full_name,
    registration: invoice.registration,
    net: invoice.totals.subtotal,
    total: invoice.total,
    paid: invoice.paid,
    balance: invoice.balance,
  }));
  const paymentList: MoneyPaymentRow[] = paymentRows.slice(0, LIST_LIMIT);
  const billList: MoneyBillRow[] = bills.slice(0, LIST_LIMIT).map((bill) => ({
    id: bill.id,
    bill_date: bill.bill_date,
    invoice_number: bill.invoice_number,
    supplier: bill.supplier,
    parts: bill.parts,
    charges: bill.charges,
    net: bill.totals.subtotal,
    gross: bill.totals.total,
  }));

  const body: MoneyReportResponse = {
    from,
    to,
    today,
    category,
    cost_type: costType,
    invoiced: {
      count: invoices.length,
      net: sum(invoices.map((invoice) => invoice.totals.subtotal)),
      vat: sum(invoices.map((invoice) => invoice.totals.vat)),
      gross: sum(invoices.map((invoice) => invoice.totals.total)),
      by_type: Object.fromEntries(
        ESTIMATE_ITEM_TYPES.map((type) => [type, sum(invoices.map((invoice) => invoice.byType[type]))]),
      ) as Record<EstimateItemType, number>,
    },
    received: { total: sum(paymentRows.map((row) => row.amount)), count: paymentRows.length, by_method: byMethod },
    outstanding: {
      total: sum(owed.map((row) => row.balance)),
      count: owed.length,
      overdue: sum(overdue.map((row) => row.balance)),
      overdue_count: overdue.length,
    },
    bills: {
      count: bills.length,
      net: sum(bills.map((bill) => bill.totals.subtotal)),
      vat: sum(bills.map((bill) => bill.totals.vat)),
      gross: sum(bills.map((bill) => bill.totals.total)),
      parts: sum(bills.map((bill) => bill.parts)),
      charges: sum(bills.map((bill) => bill.charges)),
    },
    parts_cost: sum([...partsCostByBooking.values()]),
    categories,
    invoices: invoiceList,
    payments: paymentList,
    bill_rows: billList,
    truncated: invoices.length > LIST_LIMIT || paymentRows.length > LIST_LIMIT || bills.length > LIST_LIMIT,
  };
  res.json(body);
});
