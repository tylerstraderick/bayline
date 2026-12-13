import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useParams } from 'react-router';
import type { DocumentResponse, DocumentType } from '../../../shared/api';
import { humanise } from '../../../shared/domain';
import { api, apiUrl } from '../api';
import { LoadError, Loading } from '../components/common';
import { money } from '../format';

const qty = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));

/**
 * /documents/:type/:id/print (PHP print-document.php): a print-ready copy of an estimate or invoice, opened in a
 * new tab from the document page. Same data and layout as the PDF; no app chrome.
 */
export function DocumentPrintPage() {
  const params = useParams();
  const type = params.type as DocumentType;
  const id = Number(params.id);
  const detail = useQuery({
    queryKey: ['documents', type, id],
    queryFn: () => api.get<DocumentResponse>(`/documents/${type}/${id}`),
    enabled: type === 'estimate' || type === 'invoice',
  });

  useEffect(() => {
    if (detail.data) document.title = `${detail.data.document.title} ${detail.data.document.reference}`;
  }, [detail.data]);

  if (type !== 'estimate' && type !== 'invoice') return <LoadError error={null} />;
  if (detail.isPending) return <Loading />;
  if (detail.isError) return <LoadError error={detail.error} />;

  const doc = detail.data.document;
  const stamp = doc.draft ? 'DRAFT' : doc.type === 'invoice' && doc.balance === 0 ? 'PAID' : null;

  return (
    <div className="print-page">
      <div className="print-toolbar">
        <button type="button" className="primary" onClick={() => window.print()}>
          Print
        </button>
        <a className="secondary-link" href={apiUrl(`/documents/${type}/${id}/pdf?download=1`)}>
          Download PDF
        </a>
        <button type="button" className="secondary-link" onClick={() => window.close()}>
          Close
        </button>
      </div>
      <article className="print-sheet">
        {stamp && (
          <div className={`print-stamp ${stamp.toLowerCase()}`} aria-hidden="true">
            {stamp}
          </div>
        )}
        <header className="print-header">
          <div>
            <h1>{doc.company.name}</h1>
            <span>{doc.jobType}</span>
          </div>
          <div className="print-title">
            <h2>{doc.title.toUpperCase()}</h2>
            <b>{doc.reference}</b>
            <small>{doc.statusLabel}</small>
          </div>
        </header>
        <section className="print-parties">
          <div>
            <small>{doc.type === 'invoice' ? 'BILLED TO' : 'PREPARED FOR'}</small>
            <b>{doc.customer.name}</b>
            {doc.customer.email && <span>{doc.customer.email}</span>}
            {doc.customer.phone && <span>{doc.customer.phone}</span>}
          </div>
          <div>
            <small>VEHICLE</small>
            <b>{doc.vehicle.registration}</b>
            <span>{doc.vehicle.make_model}</span>
            {doc.vehicle.mileage != null && <span>{new Intl.NumberFormat('en-GB').format(doc.vehicle.mileage)} miles</span>}
          </div>
          <div>
            <small>DATE</small>
            <span className="print-date">{doc.dateLabel}</span>
            {doc.termsLabel && <span>{doc.termsLabel}</span>}
          </div>
        </section>
        <table className="print-lines">
          <thead>
            <tr>
              <th>Description</th>
              <th>Type</th>
              <th className="num">Qty</th>
              <th className="num">Unit</th>
              <th className="num">VAT</th>
              <th className="num">Net</th>
            </tr>
          </thead>
          <tbody>
            {doc.items.map((item, index) => (
              <tr key={index}>
                <td>{item.description}</td>
                <td className="muted">{humanise(item.item_type)}</td>
                <td className="num">{qty(item.quantity)}</td>
                <td className="num">£{money(item.unit_price)}</td>
                <td className="num">{qty(item.vat_rate)}%</td>
                <td className="num">
                  <b>£{money(item.quantity * item.unit_price)}</b>
                </td>
              </tr>
            ))}
            {!doc.items.length && (
              <tr>
                <td colSpan={6} className="muted">
                  No lines.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <dl className="print-totals">
          <dt>Subtotal</dt>
          <dd>£{money(doc.totals.subtotal)}</dd>
          <dt>VAT</dt>
          <dd>£{money(doc.totals.vat)}</dd>
          <dt className="grand">TOTAL</dt>
          <dd className="grand">£{money(doc.totals.total)}</dd>
          {doc.type === 'invoice' && !!doc.paid && (
            <>
              <dt>Paid</dt>
              <dd>£{money(doc.paid)}</dd>
              <dt>Balance due</dt>
              <dd>£{money(doc.balance ?? 0)}</dd>
            </>
          )}
        </dl>
        {doc.notes && (
          <section className="print-notes">
            <small>NOTES</small>
            <p>{doc.notes}</p>
          </section>
        )}
        <footer className="print-footer">Thank you for choosing {doc.company.name}.</footer>
      </article>
    </div>
  );
}
