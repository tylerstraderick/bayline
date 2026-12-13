import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { CustomerSmsResponse } from '../../../shared/api';
import { ROLE_GROUPS, SMS_MAX_LENGTH, SMS_STATUS_LABELS, smsSegments, type SmsStatus } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useSession } from '../session';

/** Statuses that can still change (a delivery receipt may arrive). */
const PENDING: SmsStatus[] = ['queued', 'sent'];

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** /customers/:id/sms (PHP customer-sms.php) */
export function CustomerSmsPage() {
  const id = Number(useParams().id);
  const { company } = useSession();
  const canSend = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: ['customers', id, 'sms'],
    queryFn: () => api.get<CustomerSmsResponse>(`/customers/${id}/sms`),
    // Poll while a message is still waiting for its delivery receipt.
    refetchInterval: (query) => (query.state.data?.messages.some((message) => PENDING.includes(message.status)) ? 15_000 : false),
  });
  const [message, setMessage] = useState('');
  const [template, setTemplate] = useState('');
  const [sent, setSent] = useState<string | null>(null);

  // Start from the first template, like the PHP page.
  const loaded = detail.data !== undefined;
  useEffect(() => {
    if (!detail.data) return;
    const first = detail.data.templates[0]?.text ?? '';
    setMessage(first);
    setTemplate(first);
  }, [loaded]);

  const send = useMutation({
    mutationFn: () => api.post<{ message: string }>(`/customers/${id}/sms`, { message }),
    onSuccess: (result) => {
      setSent(result.message);
      void queryClient.invalidateQueries({ queryKey: ['customers', id, 'sms'] });
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: ['customers', id, 'sms'] }),
  });

  if (detail.isPending) return <AppLayout title="Send SMS" activeNav="/customers"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title="Send SMS" activeNav="/customers"><LoadError error={detail.error} /></AppLayout>;

  const { customer, recipient, smsEnabled, templates, messages } = detail.data;
  const count = smsSegments(message);
  const tooLong = message.length > SMS_MAX_LENGTH;
  const blocked = !canSend || !smsEnabled || !recipient;

  return (
    <AppLayout title="Send SMS" activeNav="/customers">
      <section className="sms-compose sms-layout">
        <Link to={`/customers/${id}`}>Back to {customer.full_name}</Link>
        <div className="sms-columns">
          <form
            className="panel"
            onSubmit={(event) => {
              event.preventDefault();
              setSent(null);
              send.mutate();
            }}
          >
            <header>
              <div>
                <h2>Send SMS to {customer.full_name}</h2>
                <p>
                  {recipient ? (
                    <>
                      To <b>{recipient}</b>
                      {customer.phone && recipient !== customer.phone && <span className="muted"> (saved as {customer.phone})</span>}
                    </>
                  ) : customer.phone ? (
                    <>“{customer.phone}” can’t receive texts.</>
                  ) : (
                    'No mobile number recorded.'
                  )}
                </p>
              </div>
            </header>
            {!recipient && (
              <div className="notice-warning sms-notice">
                <span>Add a mobile number to {customer.full_name}’s record to send them texts.</span>
                <Link className="secondary-link" to={`/customers/${id}/edit`}>
                  Edit customer
                </Link>
              </div>
            )}
            {!smsEnabled && (
              <div className="notice-warning sms-notice">
                <span>SMS isn’t set up for this workspace yet, so messages can’t be sent.</span>
              </div>
            )}
            {sent && (
              <div className="flash-inline success" role="status">
                {sent}
              </div>
            )}
            <FormError error={send.error && !fieldError(send.error, 'message') ? send.error : null} />
            <label>
              Template
              <select
                value={template}
                onChange={(event) => {
                  setTemplate(event.target.value);
                  if (event.target.value) setMessage(event.target.value);
                }}
              >
                <option value="">Custom message</option>
                {templates.map((option) => (
                  <option key={option.label} value={option.text}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <Field label="Message" error={fieldError(send.error, 'message')}>
              <textarea
                rows={7}
                value={message}
                onChange={(event) => {
                  setMessage(event.target.value);
                  setTemplate('');
                }}
                maxLength={SMS_MAX_LENGTH}
                required
              />
              <small className={tooLong ? 'over' : undefined}>
                {message.length} / {SMS_MAX_LENGTH} characters · {count.segments} text{count.segments === 1 ? '' : 's'}
                {count.encoding === 'UCS-2' && ' (contains emoji or special characters, so fewer characters fit per text)'}
              </small>
            </Field>
            <div className="sms-note">Only send messages the customer has agreed to receive.</div>
            <div className="form-actions">
              <Link to={`/customers/${id}`}>Cancel</Link>
              <button className="primary" disabled={blocked || send.isPending || !message.trim() || tooLong}>
                {send.isPending ? 'Sending…' : 'Send SMS'}
              </button>
            </div>
          </form>
          <section className="panel sms-history" aria-labelledby="sms-history-title">
            <header>
              <h3 id="sms-history-title">Messages sent</h3>
            </header>
            {!messages.length ? (
              <EmptyState title="No messages yet" copy={`Texts sent to ${customer.full_name} will appear here with their delivery status.`} />
            ) : (
              <ol>
                {messages.map((sms) => (
                  <li key={sms.id}>
                    <div className="sms-meta">
                      <span className={`status sms-${sms.status}`}>{SMS_STATUS_LABELS[sms.status]}</span>
                      <small>
                        {when(sms.created_at)}
                        {sms.sent_by && ` · ${sms.sent_by}`}
                      </small>
                    </div>
                    <p>{sms.message}</p>
                    {sms.error_message && <small className="sms-error">{sms.error_message}</small>}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </section>
    </AppLayout>
  );
}
