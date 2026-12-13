import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import type { DocumentResponse, DocumentType } from '../../../shared/api';
import { ROLE_GROUPS } from '../../../shared/domain';
import { api, apiUrl } from '../api';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';
import { Field, fieldError, FormError, Loading } from './common';

/**
 * Print / Download PDF / Email buttons for an estimate (id = booking id) or invoice (id = invoice id).
 * In the PHP app these were injected into the page by assets/app.js.
 */
export function DocumentActions({ type, id }: { type: DocumentType; id: number }) {
  const { company } = useSession();
  const canEmail = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const [emailing, setEmailing] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setSent(null), 6000);
    return () => window.clearTimeout(timer);
  }, [sent]);

  return (
    <div className="document-actions">
      <Link className="print-action" to={`/documents/${type}/${id}/print`} target="_blank" rel="noopener">
        Print
      </Link>
      <a className="pdf-action" href={apiUrl(`/documents/${type}/${id}/pdf?download=1`)}>
        Download PDF
      </a>
      {canEmail && (
        <button type="button" className="email-action" onClick={() => setEmailing(true)}>
          Email copy
        </button>
      )}
      {sent && (
        <span className="document-sent" role="status">
          {sent}
        </span>
      )}
      {emailing && (
        <EmailDocumentModal
          type={type}
          id={id}
          onClose={() => setEmailing(false)}
          onSent={(message) => {
            setEmailing(false);
            setSent(message);
          }}
        />
      )}
    </div>
  );
}

const sentAt = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** PHP email-document.php, as a modal: editable recipient, subject and message, with the PDF attached. */
function EmailDocumentModal({
  type,
  id,
  onClose,
  onSent,
}: {
  type: DocumentType;
  id: number;
  onClose: () => void;
  onSent: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({ queryKey: ['documents', type, id], queryFn: () => api.get<DocumentResponse>(`/documents/${type}/${id}`) });
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');

  // Fill the form once the defaults arrive (not on every refetch, which would wipe the user's edits).
  const loaded = detail.data !== undefined;
  useEffect(() => {
    if (!detail.data) return;
    setTo(detail.data.email.to);
    setSubject(detail.data.email.subject);
    setMessage(detail.data.email.message);
  }, [loaded]);

  const send = useMutation({
    mutationFn: () => api.post<{ message: string }>(`/documents/${type}/${id}/email`, { to, subject, message }),
    onSuccess: (result) => {
      void invalidateJobState(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['documents', type, id] });
      onSent(result.message);
    },
    // A failed attempt is logged; refresh the history so it shows.
    onError: () => void queryClient.invalidateQueries({ queryKey: ['documents', type, id] }),
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const title = type === 'invoice' ? 'Email invoice' : 'Email estimate';

  // Portalled to <body> so the page header's styles (it sits inside .record-head) don't apply to the modal.
  return createPortal(
    <div className="modal-back open" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form
        className="modal booking-modal email-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="email-document-title"
        onSubmit={(event) => {
          event.preventDefault();
          send.mutate();
        }}
      >
        <div className="modal-head">
          <h2 id="email-document-title">{title}</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        {detail.isPending ? (
          <Loading />
        ) : detail.isError ? (
          <FormError error={detail.error} />
        ) : (
          <>
            <p className="email-attachment">
              <span aria-hidden="true">PDF</span>
              {detail.data.document.title} {detail.data.document.reference} will be attached.
            </p>
            {!detail.data.mailEnabled && (
              <div className="notice-warning" role="alert">
                <span>Email isn't set up for this workspace yet, so nothing can be sent. Download the PDF and attach it yourself instead.</span>
              </div>
            )}
            {detail.data.sendEffect && (
              <div className="notice-warning">
                <span>{detail.data.sendEffect}</span>
              </div>
            )}
            <FormError error={send.error && !fieldError(send.error, 'to') ? send.error : null} />
            <Field label="To" error={fieldError(send.error, 'to')}>
              <input type="email" value={to} onChange={(event) => setTo(event.target.value)} required maxLength={190} autoFocus={!to} />
            </Field>
            {!detail.data.document.customer.email && (
              <p className="hint">No email address is saved for {detail.data.document.customer.name}. Enter one to send this copy.</p>
            )}
            <Field label="Subject" error={fieldError(send.error, 'subject')}>
              <input value={subject} onChange={(event) => setSubject(event.target.value)} required maxLength={255} />
            </Field>
            <Field label="Message" error={fieldError(send.error, 'message')}>
              <textarea rows={8} value={message} onChange={(event) => setMessage(event.target.value)} required maxLength={5000} />
            </Field>
            <button className="primary" disabled={send.isPending || !detail.data.mailEnabled}>
              {send.isPending ? 'Sending…' : detail.data.sendEffect && type === 'invoice' ? 'Issue and send' : 'Send email'}
            </button>
            {detail.data.emails.length > 0 && (
              <div className="email-history">
                <h3>Sent before</h3>
                <ul>
                  {detail.data.emails.map((email) => (
                    <li key={email.id} className={email.status === 'failed' ? 'failed' : undefined}>
                      <b>{email.status === 'sent' ? 'Sent' : 'Failed'}</b> to {email.recipient}
                      <small>
                        {sentAt(email.created_at)}
                        {email.sent_by && ` by ${email.sent_by}`}
                        {email.error_message && ` · ${email.error_message}`}
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </form>
    </div>,
    document.body,
  );
}
