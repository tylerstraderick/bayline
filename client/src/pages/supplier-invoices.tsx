import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type {
  PurchaseOrderListRow,
  StockOption,
  SupplierInvoiceLine,
  SupplierInvoiceListRow,
  SupplierInvoiceRequest,
  SupplierInvoiceResponse,
} from '../../../shared/api';
import {
  INVOICE_TOTAL_TOLERANCE,
  ROLE_GROUPS,
  purchaseOrderRef,
  supplierInvoiceTotals,
  type StockAction,
} from '../../../shared/domain';
import { api, apiUrl } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { addedDate, fileSize, money, quantity as qty, shortDate } from '../format';
import { useSession } from '../session';
import { StockSubnav } from './stock';

// Supplier invoices: upload a scan or PDF (read on the server), check what was read against the scan, then receive
// it into stock. Also for typing an invoice in by hand.

function invalidatePurchasing(queryClient: ReturnType<typeof useQueryClient>) {
  for (const key of ['supplier-invoices', 'purchase-orders', 'stock', 'suppliers']) void queryClient.invalidateQueries({ queryKey: [key] });
}

const OPEN_ORDER: PurchaseOrderListRow['status'][] = ['ordered', 'part_received'];
const dateOrDash = (value: string | null) => (value ? shortDate(value) : '-');

function readLabel(row: Pick<SupplierInvoiceListRow, 'status' | 'read_status'>) {
  if (row.status === 'received') return { text: 'Received', className: 'si-received' };
  if (row.read_status === 'pending') return { text: 'Reading…', className: 'si-reading' };
  if (row.read_status === 'failed') return { text: "Couldn't read", className: 'si-failed' };
  return { text: 'To check', className: 'si-draft' };
}

/** /stock/invoices */
export function SupplierInvoicesPage() {
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'received' ? 'received' : 'draft';
  const list = useQuery({
    queryKey: ['supplier-invoices', view],
    queryFn: () => api.get<{ rows: SupplierInvoiceListRow[] }>(`/supplier-invoices?status=${view}`),
    refetchInterval: (query) => (query.state.data?.rows.some((row) => row.read_status === 'pending') ? 3000 : false),
  });
  const rows = list.data?.rows ?? [];

  return (
    <AppLayout title="Supplier invoices" activeNav="/stock">
      <StockSubnav />
      <section className="content-head">
        <p>Invoices that come with deliveries. Upload a photo or PDF, check what was read, then receive the parts into stock.</p>
        <Link className="primary button-link" to="/stock/invoices/new">
          Add supplier invoice
        </Link>
      </section>
      <section className="panel records">
        <div className="record-tools">
          <div className="segmented" role="tablist" aria-label="Invoices to show">
            {(['draft', 'received'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={view === value}
                className={view === value ? 'on' : ''}
                onClick={() => setParams(value === 'received' ? { view: 'received' } : {}, { replace: true })}
              >
                {value === 'draft' ? 'To check' : 'Received'}
              </button>
            ))}
          </div>
        </div>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !rows.length ? (
          <EmptyState
            title={view === 'draft' ? 'Nothing to check' : 'No invoices received yet'}
            copy="When a delivery arrives, upload a photo or PDF of its invoice to add the parts to stock."
            action={{ label: 'Add supplier invoice', to: '/stock/invoices/new' }}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Supplier</th>
                  <th>Date</th>
                  <th>Status</th>
                  <th className="num">Lines</th>
                  <th className="num">Net</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const label = readLabel(row);
                  return (
                    <tr key={row.id}>
                      <td>
                        <Link className="record-name" to={`/stock/invoices/${row.id}`}>
                          {row.invoice_number ?? (row.read_status === 'pending' ? 'Reading…' : `Uploaded ${addedDate(row.created_at)}`)}
                        </Link>
                      </td>
                      <td>{row.supplier ?? (row.supplier_name_read ? <span className="muted">{row.supplier_name_read} (not on file)</span> : '-')}</td>
                      <td>{dateOrDash(row.invoice_date)}</td>
                      <td>
                        <span className={`status ${label.className}`}>{label.text}</span>
                      </td>
                      <td className="num">{row.line_count}</td>
                      <td className="num">£{money(row.net)}</td>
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

const PHOTO_LONG_EDGE = 2400;

/**
 * Phone photos can be 10 MB+. Shrink them to a size that still reads clearly (and that the reader accepts) before
 * uploading. PDFs and anything the browser can't decode go as they are; the server checks the real type.
 */
async function prepareUpload(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) return file;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return file;
  const scale = Math.min(1, PHOTO_LONG_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size <= 3 * 1024 * 1024 && ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return file;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  return blob ? new File([blob], `${file.name.replace(/\.[^.]+$/, '') || 'invoice'}.jpg`, { type: 'image/jpeg' }) : file;
}

/** /stock/invoices/new: upload a scan, or ?manual=1 to type the invoice in. */
export function NewSupplierInvoicePage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { features } = useSession();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append('file', await prepareUpload(file));
      return api.upload<{ id: number }>('/supplier-invoices/scan', form);
    },
    onSuccess: ({ id }) => {
      invalidatePurchasing(queryClient);
      navigate(`/stock/invoices/${id}`);
    },
  });

  if (params.get('manual') === '1') {
    return (
      <AppLayout title="Enter supplier invoice" activeNav="/stock">
        <StockSubnav />
        <InvoiceEditorLoader detail={null} />
      </AppLayout>
    );
  }

  const choose = (files: FileList | null) => {
    const file = files?.[0];
    if (file) upload.mutate(file);
  };
  return (
    <AppLayout title="Add supplier invoice" activeNav="/stock">
      <StockSubnav />
      <section className="form-page">
        <Link to="/stock/invoices">Back to supplier invoices</Link>
        <div className="panel si-upload">
          <header>
            <h2>Add supplier invoice</h2>
            <p>
              {features.invoiceReader
                ? 'Upload the invoice that came with the delivery. The supplier, parts, quantities and prices are read for you to check.'
                : 'Upload the invoice that came with the delivery and enter its lines beside it.'}
            </p>
          </header>
          <FormError error={upload.error} />
          <label
            className={`si-drop${dragging ? ' dragging' : ''}${upload.isPending ? ' busy' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (!upload.isPending) choose(event.dataTransfer.files);
            }}
          >
            <input
              ref={input}
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp,image/*"
              disabled={upload.isPending}
              onChange={(event) => choose(event.target.files)}
            />
            <strong>{upload.isPending ? 'Uploading…' : 'Choose a PDF or photo'}</strong>
            <span>{upload.isPending ? 'This takes a few seconds.' : 'or drop it here. On a phone you can take a photo of the invoice.'}</span>
          </label>
          <p className="si-manual">
            No scan? <Link to="/stock/invoices/new?manual=1">Enter the invoice by hand</Link>
          </p>
        </div>
      </section>
    </AppLayout>
  );
}

/** /stock/invoices/:id */
export function SupplierInvoicePage() {
  const id = Number(useParams().id);
  const queryClient = useQueryClient();
  const { features } = useSession();
  const detail = useQuery({
    queryKey: ['supplier-invoices', id],
    queryFn: () => api.get<SupplierInvoiceResponse>(`/supplier-invoices/${id}`),
    refetchInterval: (query) => (query.state.data?.invoice.read_status === 'pending' ? 2000 : false),
  });
  const readAgain = useMutation({
    mutationFn: () => api.post(`/supplier-invoices/${id}/read`),
    onSuccess: () => invalidatePurchasing(queryClient),
  });

  const data = detail.data;
  const title = data?.invoice.invoice_number ? `Invoice ${data.invoice.invoice_number}` : 'Supplier invoice';
  if (detail.isPending) return <AppLayout title={title} activeNav="/stock"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title={title} activeNav="/stock"><LoadError error={detail.error} /></AppLayout>;
  const { invoice } = detail.data;

  if (invoice.status === 'received') {
    return (
      <AppLayout title={title} activeNav="/stock">
        <StockSubnav />
        <ReceivedInvoice data={detail.data} />
      </AppLayout>
    );
  }

  return (
    <AppLayout title={title} activeNav="/stock">
      <StockSubnav />
      {invoice.read_status === 'pending' ? (
        <section className="form-page si-review">
          <ScanPreview id={id} file={invoice.file} />
          <div className="panel si-reading-panel" role="status">
            <span className="si-spinner" aria-hidden="true" />
            <h2>Reading the invoice…</h2>
            <p>This usually takes under a minute. You can leave this page: the invoice will be waiting under Supplier invoices.</p>
          </div>
        </section>
      ) : (
        <InvoiceEditorLoader
          key={`${invoice.read_status}-${detail.data.lines.map((line) => line.id).join()}`}
          detail={detail.data}
          notice={
            invoice.read_status === 'failed' ? (
              <div className="notice-warning si-read-failed">
                <span>{invoice.read_error ?? "The invoice couldn't be read."} You can enter it below.</span>
                {features.invoiceReader && invoice.file && (
                  <button type="button" className="primary" disabled={readAgain.isPending} onClick={() => readAgain.mutate()}>
                    Try reading again
                  </button>
                )}
              </div>
            ) : invoice.source === 'supplier' ? (
              <p className="notice-info">
                Sent electronically by {invoice.supplier ?? 'the supplier'}
                {invoice.purchase_order_id ? ` for ${purchaseOrderRef(invoice.purchase_order_id)}` : ''}. Check it against what was delivered, then receive it
                into stock.
              </p>
            ) : null
          }
          readAgainError={readAgain.error}
        />
      )}
    </AppLayout>
  );
}

function ScanPreview({ id, file }: { id: number; file: SupplierInvoiceResponse['invoice']['file'] }) {
  if (!file) return null;
  const url = apiUrl(`/supplier-invoices/${id}/file`);
  return (
    <aside className="panel si-preview">
      <header>
        <span>{file.name}</span>
        <a href={url} target="_blank" rel="noreferrer">
          Open full size
        </a>
      </header>
      {file.mime_type === 'application/pdf' ? <iframe src={url} title="Invoice scan" /> : <img src={url} alt="Invoice scan" />}
      <small>{fileSize(file.size)}</small>
    </aside>
  );
}

interface DraftLine {
  key: number;
  /** The saved line it came from, for its purchase order hint. */
  savedId: number | null;
  line_type: 'part' | 'charge';
  part_number: string;
  description: string;
  quantity: string;
  unit_cost: string;
  vat_rate: string;
  /** "new", "none", or "item:<stock item id>". */
  stock: string;
}
let nextKey = 1;

const stockChoice = (action: StockAction, itemId: number | null) => (action === 'existing' && itemId ? `item:${itemId}` : action === 'existing' ? 'none' : action);
const emptyLine = (): DraftLine => ({ key: nextKey++, savedId: null, line_type: 'part', part_number: '', description: '', quantity: '1', unit_cost: '', vat_rate: '20', stock: 'new' });
const amount = (value: number | null) => (value === null ? '' : String(value));

/** Loads the pickers the editor needs. */
function InvoiceEditorLoader({ detail, notice, readAgainError }: { detail: SupplierInvoiceResponse | null; notice?: ReactNode; readAgainError?: unknown }) {
  const suppliers = useQuery({ queryKey: ['suppliers', 'options'], queryFn: () => api.get<{ rows: { id: number; name: string }[] }>('/suppliers/options') });
  const stock = useQuery({ queryKey: ['stock', 'options'], queryFn: () => api.get<{ rows: StockOption[] }>('/stock/options') });
  const orders = useQuery({ queryKey: ['purchase-orders'], queryFn: () => api.get<{ rows: PurchaseOrderListRow[] }>('/purchase-orders') });
  if (suppliers.isPending || stock.isPending || orders.isPending) return <Loading />;
  const error = suppliers.error || stock.error || orders.error;
  if (error) return <LoadError error={error} />;
  return (
    <InvoiceEditor
      detail={detail}
      suppliers={suppliers.data!.rows}
      items={stock.data!.rows}
      orders={orders.data!.rows.filter((row) => OPEN_ORDER.includes(row.status) || row.id === detail?.invoice.purchase_order_id)}
      notice={notice}
      readAgainError={readAgainError}
    />
  );
}

function InvoiceEditor({
  detail,
  suppliers,
  items,
  orders,
  notice,
  readAgainError,
}: {
  detail: SupplierInvoiceResponse | null;
  suppliers: { id: number; name: string }[];
  items: StockOption[];
  orders: PurchaseOrderListRow[];
  notice?: ReactNode;
  readAgainError?: unknown;
}) {
  const id = detail?.invoice.id ?? null;
  const invoice = detail?.invoice;
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const { company } = useSession();
  const canAddSupplier = (ROLE_GROUPS.management as readonly string[]).includes(company.role);

  const [supplierId, setSupplierId] = useState(invoice?.supplier_id ? String(invoice.supplier_id) : '');
  const [orderId, setOrderId] = useState(invoice?.purchase_order_id ? String(invoice.purchase_order_id) : '');
  const [number, setNumber] = useState(invoice?.invoice_number ?? '');
  const [date, setDate] = useState(invoice?.invoice_date ?? '');
  const [reference, setReference] = useState(invoice?.order_reference ?? '');
  const [printed, setPrinted] = useState({ net: amount(invoice?.net_total ?? null), vat: amount(invoice?.vat_total ?? null), gross: amount(invoice?.gross_total ?? null) });
  const [notes, setNotes] = useState(invoice?.notes ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    detail?.lines.length
      ? detail.lines.map((line) => ({
          key: nextKey++,
          savedId: line.id,
          line_type: line.line_type,
          part_number: line.part_number ?? '',
          description: line.description,
          quantity: qty(line.quantity),
          unit_cost: String(line.unit_cost),
          vat_rate: qty(line.vat_rate),
          stock: line.line_type === 'charge' ? 'none' : stockChoice(line.stock_action, line.stock_item_id),
        }))
      : [emptyLine()],
  );
  const saved = useMemo(() => new Map((detail?.lines ?? []).map((line) => [line.id, line])), [detail]);

  const addSupplier = useMutation({
    mutationFn: (name: string) => api.post<{ id: number }>('/suppliers', { name }),
    onSuccess: ({ id: newId }) => {
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
      setSupplierId(String(newId));
    },
  });

  const save = useMutation({
    mutationFn: (receive: boolean) => {
      const body: SupplierInvoiceRequest = {
        supplier_id: supplierId || null,
        purchase_order_id: orderId || null,
        invoice_number: number,
        invoice_date: date,
        order_reference: reference,
        net_total: printed.net || null,
        vat_total: printed.vat || null,
        gross_total: printed.gross || null,
        notes,
        receive,
        lines: lines.map((line) => ({
          line_type: line.line_type,
          part_number: line.part_number,
          description: line.description,
          quantity: line.quantity,
          unit_cost: line.unit_cost,
          vat_rate: line.vat_rate,
          stock_action: line.line_type === 'charge' ? 'none' : line.stock.startsWith('item:') ? 'existing' : (line.stock as StockAction),
          stock_item_id: line.stock.startsWith('item:') ? Number(line.stock.slice(5)) : null,
        })),
      };
      return id
        ? api.put<{ id: number; received: boolean; new_items?: number }>(`/supplier-invoices/${id}`, body)
        : api.post<{ id: number; received: boolean; new_items?: number }>('/supplier-invoices', body);
    },
    onSuccess: (result) => {
      invalidatePurchasing(queryClient);
      const message = result.received
        ? `Invoice received into stock.${result.new_items ? ` ${result.new_items} new part${result.new_items === 1 ? '' : 's'} added: set their sale prices.` : ''}`
        : 'Draft saved.';
      navigateWithFlash(`/stock/invoices/${result.id}`, 'success', message);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/supplier-invoices/${id}`),
    onSuccess: () => {
      invalidatePurchasing(queryClient);
      navigateWithFlash('/stock/invoices', 'success', 'Draft invoice deleted.');
    },
  });

  const update = (key: number, change: Partial<DraftLine>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
  const numeric = lines.map((line) => ({ quantity: Number(line.quantity) || 0, unit_cost: Number(line.unit_cost) || 0, vat_rate: Number(line.vat_rate) || 0 }));
  const totals = supplierInvoiceTotals(numeric);
  const mismatch = (printedValue: string, computed: number) => printedValue !== '' && Math.abs(Number(printedValue) - computed) > INVOICE_TOTAL_TOLERANCE;
  const totalsDiffer = mismatch(printed.net, totals.subtotal) || mismatch(printed.gross, totals.total);
  const supplierOrders = orders.filter((order) => !supplierId || String(order.supplier_id) === supplierId);
  const stocked = lines.filter((line) => line.line_type === 'part' && line.stock !== 'none').length;
  const supplierSuggestion = !supplierId && invoice?.supplier_name_read ? invoice.supplier_name_read : null;
  const busy = save.isPending || remove.isPending;
  const sortedItems = useMemo(() => [...items].sort((a, b) => a.name.localeCompare(b.name)), [items]);

  return (
    <section className={`form-page si-review${invoice?.file ? '' : ' no-scan'}`}>
      {id && <ScanPreview id={id} file={invoice!.file} />}
      <form
        className="panel editor-form si-editor"
        onSubmit={(event) => {
          event.preventDefault();
          if (window.confirm(`Receive this invoice? ${stocked ? `${stocked} line${stocked === 1 ? '' : 's'} will be added to stock.` : 'Nothing on it is added to stock.'} It can't be edited afterwards.`)) {
            save.mutate(true);
          }
        }}
      >
        <header>
          <div>
            <Link to="/stock/invoices">Back to supplier invoices</Link>
            <h2>{invoice?.file || invoice?.source === 'supplier' ? 'Check the invoice' : 'Enter supplier invoice'}</h2>
            <p>
              {invoice?.source === 'supplier'
                ? 'Check the lines against what was delivered. Choose what happens to each part when it is received.'
                : invoice?.read_status === 'done'
                  ? 'Compare each line with the scan and correct anything that was misread. Choose what happens to each part when it is received.'
                  : 'Enter the lines as printed, with unit costs excluding VAT.'}
            </p>
          </div>
        </header>
        {notice}
        <FormError error={readAgainError} />
        <FormError error={save.error ?? remove.error} />
        {detail?.duplicate_of && (
          <div className="notice-warning">
            <span>
              An invoice with this number from this supplier has already been received. <Link to={`/stock/invoices/${detail.duplicate_of}`}>View it</Link>
            </span>
          </div>
        )}
        <div className="form-row">
          <Field label="Supplier" error={fieldError(save.error, 'supplier_id')}>
            <select
              value={supplierId}
              onChange={(event) => {
                setSupplierId(event.target.value);
                if (orderId && !orders.some((order) => String(order.id) === orderId && String(order.supplier_id) === event.target.value)) setOrderId('');
              }}
            >
              <option value="">Choose a supplier</option>
              {suppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Purchase order (optional)" error={fieldError(save.error, 'purchase_order_id')}>
            <select
              value={orderId}
              onChange={(event) => {
                setOrderId(event.target.value);
                const order = orders.find((row) => String(row.id) === event.target.value);
                if (order && !supplierId) setSupplierId(String(order.supplier_id));
              }}
            >
              <option value="">Not on an order</option>
              {supplierOrders.map((order) => (
                <option key={order.id} value={order.id}>
                  {purchaseOrderRef(order.id)} · {order.supplier} · £{money(order.total)}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {supplierSuggestion && (
          <p className="hint si-supplier-hint">
            The invoice is from <b>{supplierSuggestion}</b>, which isn't one of your suppliers.{' '}
            {canAddSupplier ? (
              <button type="button" className="link-button" disabled={addSupplier.isPending} onClick={() => addSupplier.mutate(supplierSuggestion)}>
                Add it as a supplier
              </button>
            ) : (
              'Choose the supplier, or ask a manager to add it.'
            )}
            {addSupplier.error instanceof Error && <span className="field-error"> {addSupplier.error.message}</span>}
          </p>
        )}
        <div className="form-row si-header-row">
          <Field label="Invoice number" error={fieldError(save.error, 'invoice_number')}>
            <input value={number} maxLength={80} onChange={(event) => setNumber(event.target.value)} />
          </Field>
          <Field label="Invoice date" error={fieldError(save.error, 'invoice_date')}>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </Field>
          <Field label="Your order reference" error={fieldError(save.error, 'order_reference')}>
            <input value={reference} maxLength={80} onChange={(event) => setReference(event.target.value)} />
          </Field>
        </div>

        <section className="line-editor">
          <header>
            <h3>Lines</h3>
            <span>Unit costs exclude VAT, after any discount</span>
          </header>
          <div className="estimate-lines si-lines">
            <div className="estimate-line si-line estimate-line-head" aria-hidden="true">
              <span className="line-type">Type</span>
              <span className="line-type">Part number</span>
              <span className="line-type">Description</span>
              <span>Qty</span>
              <span>Unit cost</span>
              <span>VAT %</span>
              <span className="line-net">Net</span>
              <span />
            </div>
            {lines.map((line, index) => {
              const savedLine = line.savedId ? saved.get(line.savedId) : undefined;
              const outstanding = savedLine && stockChoice(savedLine.stock_action, savedLine.stock_item_id) === line.stock ? savedLine.order_outstanding : null;
              const lineQty = Number(line.quantity) || 0;
              const net = (Number(line.quantity) || 0) * (Number(line.unit_cost) || 0);
              return (
                <div className="estimate-line si-line" key={line.key}>
                  <label>
                    <span className="field-label">Line {index + 1} type</span>
                    <select
                      value={line.line_type}
                      onChange={(event) => {
                        const type = event.target.value as DraftLine['line_type'];
                        update(line.key, { line_type: type, stock: type === 'charge' ? 'none' : line.part_number ? 'new' : 'none' });
                      }}
                    >
                      <option value="part">Part</option>
                      <option value="charge">Charge</option>
                    </select>
                  </label>
                  <Field label="Part number" error={fieldError(save.error, `lines.${index}.part_number`)}>
                    <input value={line.part_number} maxLength={80} onChange={(event) => update(line.key, { part_number: event.target.value })} />
                  </Field>
                  <Field label="Description" error={fieldError(save.error, `lines.${index}.description`)}>
                    <input value={line.description} maxLength={180} required onChange={(event) => update(line.key, { description: event.target.value })} />
                  </Field>
                  <Field label="Qty" error={fieldError(save.error, `lines.${index}.quantity`)}>
                    <input type="number" min="0.01" step="0.01" required value={line.quantity} onChange={(event) => update(line.key, { quantity: event.target.value })} />
                  </Field>
                  <Field label="Unit cost (GBP)" error={fieldError(save.error, `lines.${index}.unit_cost`)}>
                    <span className="money-input">
                      <i aria-hidden="true">£</i>
                      <input type="number" step="0.01" required value={line.unit_cost} onChange={(event) => update(line.key, { unit_cost: event.target.value })} />
                    </span>
                  </Field>
                  <Field label="VAT %" error={fieldError(save.error, `lines.${index}.vat_rate`)}>
                    <input type="number" min="0" max="100" step="0.01" required value={line.vat_rate} onChange={(event) => update(line.key, { vat_rate: event.target.value })} />
                  </Field>
                  <output className="line-net">£{money(net)}</output>
                  <button
                    type="button"
                    className="line-remove"
                    aria-label={`Remove line ${index + 1}`}
                    disabled={lines.length === 1}
                    onClick={() => setLines((current) => current.filter((item) => item.key !== line.key))}
                  >
                    ×
                  </button>
                  <div className="si-stock">
                    {line.line_type === 'charge' ? (
                      <span className="hint">Charges aren't stocked; they count towards the cost of the delivery.</span>
                    ) : (
                      <>
                        <Field label="When received" error={fieldError(save.error, `lines.${index}.stock_item_id`)}>
                          <select value={line.stock} onChange={(event) => update(line.key, { stock: event.target.value })}>
                            <option value="new">Add as a new stock item{line.part_number ? ` (SKU ${line.part_number})` : ''}</option>
                            <option value="none">Don't stock: cost only</option>
                            <optgroup label="Add to existing stock">
                              {sortedItems.map((item) => (
                                <option key={item.id} value={`item:${item.id}`}>
                                  {item.name} · {item.sku} · {qty(item.quantity)} in stock
                                </option>
                              ))}
                            </optgroup>
                          </select>
                        </Field>
                        {outstanding !== null && outstanding !== undefined && orderId && (
                          <span className="hint">
                            {outstanding >= lineQty
                              ? `On ${purchaseOrderRef(Number(orderId))}: counts towards the ${qty(outstanding)} still to come.`
                              : `On ${purchaseOrderRef(Number(orderId))}: only ${qty(outstanding)} still to come, so ${qty(Math.max(0, lineQty - outstanding))} already received won't be added again.`}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            {fieldError(save.error, 'lines') && <span className="field-error">{fieldError(save.error, 'lines')}</span>}
          </div>
          <footer>
            <button type="button" className="line-add" onClick={() => setLines((current) => [...current, emptyLine()])}>
              + Add line
            </button>
            <dl className="line-totals">
              <dt>Net</dt>
              <dd>£{money(totals.subtotal)}</dd>
              <dt>VAT</dt>
              <dd>£{money(totals.vat)}</dd>
              <dt>Total</dt>
              <dd>£{money(totals.total)}</dd>
            </dl>
          </footer>
        </section>

        <div className="form-row si-printed">
          <Field label="Net as printed (optional)" error={fieldError(save.error, 'net_total')}>
            <input type="number" step="0.01" value={printed.net} onChange={(event) => setPrinted({ ...printed, net: event.target.value })} />
          </Field>
          <Field label="VAT as printed" error={fieldError(save.error, 'vat_total')}>
            <input type="number" step="0.01" value={printed.vat} onChange={(event) => setPrinted({ ...printed, vat: event.target.value })} />
          </Field>
          <Field label="Total as printed" error={fieldError(save.error, 'gross_total')}>
            <input type="number" step="0.01" value={printed.gross} onChange={(event) => setPrinted({ ...printed, gross: event.target.value })} />
          </Field>
        </div>
        {totalsDiffer && (
          <div className="notice-warning si-totals-warning">
            <span>
              The lines come to £{money(totals.subtotal)} net, £{money(totals.total)} with VAT, which doesn't match the totals printed on the invoice. Check
              the quantities and prices.
            </span>
          </div>
        )}
        <Field label="Notes (optional)" error={fieldError(save.error, 'notes')}>
          <textarea rows={2} value={notes} maxLength={500} onChange={(event) => setNotes(event.target.value)} />
        </Field>
        <div className="form-actions">
          {id && (
            <button type="button" className="link-button" disabled={busy} onClick={() => window.confirm('Delete this draft invoice and its scan?') && remove.mutate()}>
              Delete draft
            </button>
          )}
          <button type="button" className="secondary-link" disabled={busy} onClick={() => save.mutate(false)}>
            Save as draft
          </button>
          <button className="primary" disabled={busy}>
            Receive into stock
          </button>
        </div>
      </form>
    </section>
  );
}

function ReceivedInvoice({ data }: { data: SupplierInvoiceResponse }) {
  const { invoice, lines } = data;
  const totals = supplierInvoiceTotals(lines);
  // New parts, including ones created when they were added to an order from the supplier's catalogue.
  const needPrices = lines.filter((line) => line.line_type === 'part' && line.stock_item_id && line.stock_sale_price === 0);
  return (
    <>
      <section className="record-head">
        <Link to="/stock/invoices?view=received">Back to supplier invoices</Link>
        <div>
          <h2>Invoice {invoice.invoice_number}</h2>
          <span className="status si-received">Received</span>
        </div>
        <p>
          {invoice.supplier}
          {invoice.invoice_date && ` · Dated ${shortDate(invoice.invoice_date)}`}
          {invoice.received_at && ` · Received ${addedDate(invoice.received_at)}`}
          {invoice.purchase_order_id && (
            <>
              {' · '}
              <Link to={`/stock/purchase-orders/${invoice.purchase_order_id}`}>{purchaseOrderRef(invoice.purchase_order_id)}</Link>
            </>
          )}
          {invoice.file && (
            <>
              {' · '}
              <a href={apiUrl(`/supplier-invoices/${invoice.id}/file`)} target="_blank" rel="noreferrer">
                View scan
              </a>
            </>
          )}
          {invoice.source === 'supplier' && ' · Sent electronically by the supplier'}
        </p>
      </section>
      {needPrices.length > 0 && (
        <div className="notice-warning si-new-parts">
          <span>
            Stock item{needPrices.length === 1 ? '' : 's'} without a sale price:{' '}
            {needPrices.map((line, index) => (
              <span key={line.id}>
                {index > 0 && ', '}
                <Link to={`/stock/${line.stock_item_id}/edit`}>{line.stock_name ?? line.description}</Link>
              </span>
            ))}
          </span>
        </div>
      )}
      <section className="panel records">
        {invoice.notes && <p className="po-notes">{invoice.notes}</p>}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Description</th>
                <th>Part number</th>
                <th>Stock</th>
                <th className="num">Qty</th>
                <th className="num">Unit cost</th>
                <th className="num">VAT</th>
                <th className="num">Net</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line: SupplierInvoiceLine) => (
                <tr key={line.id}>
                  <td>{line.description}</td>
                  <td>{line.part_number ?? '-'}</td>
                  <td>
                    {line.stock_item_id ? (
                      <Link to={`/stock/${line.stock_item_id}`}>
                        {line.stock_name}
                        {line.stock_action === 'new' && ' (new)'}
                      </Link>
                    ) : line.line_type === 'charge' ? (
                      <span className="muted">Charge</span>
                    ) : (
                      <span className="muted">Not stocked</span>
                    )}
                  </td>
                  <td className="num">{qty(line.quantity)}</td>
                  <td className="num">£{money(line.unit_cost)}</td>
                  <td className="num">{qty(line.vat_rate)}%</td>
                  <td className="num">£{money(line.quantity * line.unit_cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="po-total">
          Net <b>£{money(totals.subtotal)}</b> · VAT £{money(totals.vat)} · Total <b>£{money(totals.total)}</b>
        </p>
      </section>
    </>
  );
}
