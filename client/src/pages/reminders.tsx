import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useParams, useSearchParams } from 'react-router';
import type {
  CustomerDetailResponse,
  CustomerLookupResult,
  ReminderRow,
  RemindersResponse,
  ReminderView,
  VehicleDetailResponse,
  VehicleLookupResult,
} from '../../../shared/api';
import {
  REMINDER_STATUS_LABELS,
  REMINDER_TYPE_LABELS,
  REMINDER_TYPES,
  ROLE_GROUPS,
  SMS_MAX_LENGTH,
  SMS_STATUS_LABELS,
  defaultReminderMessage,
  normaliseMobile,
  smsSegments,
  type ReminderType,
} from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash } from '../components/Flash';
import { CustomerPicker, VehiclePicker } from '../components/Pickers';
import { addedDate, longDate } from '../format';
import { useSession } from '../session';

const VIEWS: { key: ReminderView; label: string }[] = [
  { key: 'due', label: 'Due' },
  { key: 'upcoming', label: 'Upcoming' },
  { key: 'done', label: 'Done' },
];

/** Whole days from `today` to `date` (both YYYY-MM-DD). */
function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

function DueBadge({ date, today }: { date: string; today: string }) {
  const days = daysUntil(date, today);
  if (days < 0) return <span className="status danger">{-days === 1 ? '1 day overdue' : `${-days} days overdue`}</span>;
  if (days === 0) return <span className="status warn">Today</span>;
  return <span className="status">{days === 1 ? 'Tomorrow' : `In ${days} days`}</span>;
}

/** /reminders (PHP reminders.php; the header bell links here) */
export function RemindersPage() {
  const { company } = useSession();
  const canManage = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const view = (VIEWS.find((item) => item.key === params.get('view'))?.key ?? 'due') as ReminderView;
  const list = useQuery({ queryKey: ['reminders', view], queryFn: () => api.get<RemindersResponse>(`/reminders?view=${view}`) });
  const [sending, setSending] = useState<ReminderRow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['reminders'] });
    void queryClient.invalidateQueries({ queryKey: ['header'] });
  };
  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: 'sent' | 'dismissed' | 'pending' }) => api.post(`/reminders/${id}/status`, { status }),
    onSuccess: (_result, { status }) => {
      refresh();
      setNotice(status === 'pending' ? 'Reminder reopened.' : status === 'sent' ? 'Marked as contacted.' : 'Reminder dismissed.');
    },
  });

  return (
    <AppLayout title="Reminders" activeNav="">
      <section className="content-head">
        <p>MOT, service, payment and follow-up reminders.</p>
        {canManage && (
          <Link className="primary button-link" to="/reminders/new">
            Add reminder
          </Link>
        )}
      </section>
      {notice && (
        <div className="flash success" role="status">
          {notice}
        </div>
      )}
      <section className="panel records">
        <div className="record-tools">
          <div className="segmented" role="tablist" aria-label="Reminders to show">
            {VIEWS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={view === item.key}
                className={view === item.key ? 'on' : ''}
                onClick={() => setParams(item.key === 'due' ? {} : { view: item.key }, { replace: true })}
              >
                {item.label}
                {list.data && <span className="tab-count">{list.data.counts[item.key]}</span>}
              </button>
            ))}
          </div>
          {view === 'due' && <span className="hint">Overdue, or due in the next 30 days.</span>}
        </div>
        <FormError error={setStatus.error} />
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <LoadError error={list.error} />
        ) : !list.data.rows.length ? (
          <EmptyState
            title={view === 'done' ? 'Nothing done yet' : view === 'due' ? 'Nothing due' : 'No upcoming reminders'}
            copy={view === 'done' ? 'Sent and dismissed reminders appear here.' : 'Add MOT and service reminders from a vehicle, or here.'}
            action={canManage && view !== 'done' ? { label: 'Add reminder', to: '/reminders/new' } : undefined}
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Due</th>
                  <th>Customer</th>
                  <th>Vehicle</th>
                  <th>Type</th>
                  <th>Message</th>
                  <th>{view === 'done' ? 'Outcome' : 'Status'}</th>
                  {canManage && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <div className="due-cell">
                        {addedDate(`${row.due_date}T12:00:00`)}
                        {row.status === 'pending' && <DueBadge date={row.due_date} today={list.data.today} />}
                      </div>
                    </td>
                    <td>
                      <Link className="record-name" to={`/customers/${row.customer_id}`}>
                        {row.full_name}
                      </Link>
                    </td>
                    <td>{row.vehicle_id ? <Link to={`/vehicles/${row.vehicle_id}`}>{row.registration}</Link> : '-'}</td>
                    <td>{REMINDER_TYPE_LABELS[row.reminder_type]}</td>
                    <td className="reminder-message">{row.message}</td>
                    <td>
                      {row.status === 'pending' ? (
                        <span className="status">{REMINDER_STATUS_LABELS.pending}</span>
                      ) : (
                        <div className="due-cell">
                          <span className={`status ${row.status === 'dismissed' ? 'muted' : ''}`}>
                            {row.sms_status ? `SMS ${SMS_STATUS_LABELS[row.sms_status].toLowerCase()}` : row.status === 'sent' ? 'Contacted' : 'Dismissed'}
                          </span>
                          {row.completed_at && (
                            <small>
                              {addedDate(row.completed_at)}
                              {row.completed_by && ` · ${row.completed_by}`}
                            </small>
                          )}
                        </div>
                      )}
                    </td>
                    {canManage && (
                      <td>
                        <div className="table-actions">
                          {row.status === 'pending' ? (
                            <>
                              <button type="button" onClick={() => setSending(row)}>
                                Send SMS
                              </button>
                              <button type="button" onClick={() => setStatus.mutate({ id: row.id, status: 'sent' })} title="Contacted by phone or in person">
                                Mark contacted
                              </button>
                              <Link to={`/reminders/${row.id}/edit`}>Edit</Link>
                              <button type="button" onClick={() => setStatus.mutate({ id: row.id, status: 'dismissed' })}>
                                Dismiss
                              </button>
                            </>
                          ) : (
                            <button type="button" onClick={() => setStatus.mutate({ id: row.id, status: 'pending' })}>
                              Reopen
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {sending && list.data && (
        <SendReminderModal
          reminder={sending}
          smsEnabled={list.data.smsEnabled}
          onClose={() => setSending(null)}
          onSent={(message) => {
            setSending(null);
            setNotice(message);
            refresh();
          }}
        />
      )}
    </AppLayout>
  );
}

function SendReminderModal({
  reminder,
  smsEnabled,
  onClose,
  onSent,
}: {
  reminder: ReminderRow;
  smsEnabled: boolean;
  onClose: () => void;
  onSent: (message: string) => void;
}) {
  const [message, setMessage] = useState(reminder.message ?? '');
  const recipient = normaliseMobile(reminder.phone);
  const send = useMutation({
    mutationFn: () => api.post<{ message: string }>(`/reminders/${reminder.id}/send`, { message }),
    onSuccess: (result) => onSent(result.message),
  });
  const count = smsSegments(message);
  return createPortal(
    <div className="modal-back open" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form
        className="modal booking-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="send-reminder-title"
        onSubmit={(event) => {
          event.preventDefault();
          send.mutate();
        }}
      >
        <div className="modal-head">
          <h2 id="send-reminder-title">Send reminder</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <p className="hint">
          {REMINDER_TYPE_LABELS[reminder.reminder_type]} reminder for {reminder.full_name}
          {reminder.registration && ` (${reminder.registration})`}
          {recipient ? (
            <>
              {' '}
              to <b>{recipient}</b>.
            </>
          ) : (
            '.'
          )}
        </p>
        {!recipient && (
          <div className="notice-warning">
            <span>{reminder.full_name} has no mobile number saved. Add one to their record, or use “Mark contacted” after phoning them.</span>
          </div>
        )}
        {!smsEnabled && (
          <div className="notice-warning">
            <span>SMS isn’t set up for this workspace yet.</span>
          </div>
        )}
        <FormError error={send.error && !fieldError(send.error, 'message') ? send.error : null} />
        <Field label="Message" error={fieldError(send.error, 'message')}>
          <textarea rows={6} value={message} onChange={(event) => setMessage(event.target.value)} maxLength={SMS_MAX_LENGTH} required />
        </Field>
        <p className="hint">
          {message.length} / {SMS_MAX_LENGTH} characters · {count.segments} text{count.segments === 1 ? '' : 's'}
        </p>
        <button className="primary" disabled={send.isPending || !recipient || !smsEnabled || !message.trim()}>
          {send.isPending ? 'Sending…' : 'Send SMS'}
        </button>
      </form>
    </div>,
    document.body,
  );
}

type ForMode = 'vehicle' | 'customer';

/** /reminders/new (?vehicle=, ?customer=, ?type=, ?due=YYYY-MM-DD) and /reminders/:id/edit */
export function ReminderFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const [search] = useSearchParams();
  const vehicleParam = Number(search.get('vehicle')) || null;
  const customerParam = Number(search.get('customer')) || null;
  const existing = useQuery({
    queryKey: ['reminders', 'one', id],
    queryFn: () => api.get<{ reminder: ReminderRow }>(`/reminders/${id}`),
    enabled: id !== null,
  });
  const preVehicle = useQuery({
    queryKey: ['vehicles', vehicleParam],
    queryFn: () => api.get<VehicleDetailResponse>(`/vehicles/${vehicleParam}`),
    enabled: !id && vehicleParam !== null,
  });
  const preCustomer = useQuery({
    queryKey: ['customers', customerParam],
    queryFn: () => api.get<CustomerDetailResponse>(`/customers/${customerParam}`),
    enabled: !id && !vehicleParam && customerParam !== null,
  });
  const title = id ? 'Edit reminder' : 'Add reminder';
  const waiting = (id && existing.isPending) || (!id && vehicleParam && preVehicle.isPending) || (!id && !vehicleParam && customerParam && preCustomer.isPending);
  if (waiting) return <AppLayout title={title} activeNav=""><Loading /></AppLayout>;
  const loadError = (id && existing.error) || (vehicleParam && preVehicle.error) || (customerParam && preCustomer.error);
  if (loadError) return <AppLayout title={title} activeNav=""><LoadError error={loadError} /></AppLayout>;

  const r = existing.data?.reminder;
  const v = preVehicle.data?.vehicle;
  const initialVehicle: VehicleLookupResult | null = r?.vehicle_id
    ? { id: r.vehicle_id, registration: r.registration ?? '', make_model: r.make_model ?? '', mileage: null, customer_id: r.customer_id, customer_name: r.full_name, customer_phone: r.phone }
    : v
      ? { id: v.id, registration: v.registration, make_model: v.make_model, mileage: v.mileage, customer_id: v.customer_id, customer_name: v.customer_name, customer_phone: null }
      : null;
  const c = preCustomer.data?.customer;
  const initialCustomer: CustomerLookupResult | null =
    r && !r.vehicle_id
      ? { id: r.customer_id, full_name: r.full_name, phone: r.phone, email: null, vehicles: 0 }
      : !r && c
        ? { id: c.id, full_name: c.full_name, phone: c.phone, email: c.email, vehicles: preCustomer.data?.vehicles.length ?? 0 }
        : null;

  return (
    <AppLayout title={title} activeNav="">
      <ReminderEditor
        id={id}
        title={title}
        initial={{
          mode: initialCustomer ? 'customer' : 'vehicle',
          vehicle: initialVehicle,
          customer: initialCustomer,
          type: (r?.reminder_type ?? (search.get('type') as ReminderType | null) ?? 'mot') as ReminderType,
          dueDate: r?.due_date ?? (/^\d{4}-\d{2}-\d{2}$/.test(search.get('due') ?? '') ? search.get('due')! : ''),
          message: r?.message ?? '',
        }}
      />
    </AppLayout>
  );
}

function ReminderEditor({
  id,
  title,
  initial,
}: {
  id: number | null;
  title: string;
  initial: { mode: ForMode; vehicle: VehicleLookupResult | null; customer: CustomerLookupResult | null; type: ReminderType; dueDate: string; message: string };
}) {
  const { company } = useSession();
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const [mode, setMode] = useState<ForMode>(initial.mode);
  const [vehicle, setVehicle] = useState(initial.vehicle);
  const [customer, setCustomer] = useState(initial.customer);
  const [customerQuery, setCustomerQuery] = useState('');
  const [type, setType] = useState<ReminderType>(initial.type);
  const [dueDate, setDueDate] = useState(initial.dueDate);
  const [message, setMessage] = useState(initial.message);

  const who = mode === 'vehicle' ? vehicle?.customer_name : customer?.full_name;
  const suggested =
    who && dueDate
      ? defaultReminderMessage({ type, customerName: who, companyName: company.name, registration: mode === 'vehicle' ? vehicle?.registration : null, dueLabel: longDate(dueDate).replace(/^\w+, /, '') })
      : '';

  const save = useMutation({
    mutationFn: () => {
      const body = {
        vehicle_id: mode === 'vehicle' ? vehicle?.id ?? null : null,
        customer_id: mode === 'customer' ? customer?.id ?? null : null,
        reminder_type: type,
        due_date: dueDate,
        // Editing keeps the text shown; a new reminder with no text gets the suggested one from the server.
        message: message.trim() || (id ? suggested : ''),
      };
      return id ? api.put(`/reminders/${id}`, body) : api.post('/reminders', body);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['reminders'] });
      void queryClient.invalidateQueries({ queryKey: ['header'] });
      navigateWithFlash('/reminders', 'success', id ? 'Reminder saved.' : 'Reminder added.');
    },
  });

  return (
    <section className="form-page">
      <Link to="/reminders">Back to reminders</Link>
      <form
        className="panel editor-form reminder-form"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <header>
          <div>
            <h2>{title}</h2>
            <p>Who it’s for, when it’s due, and the text to send.</p>
          </div>
        </header>
        <FormError error={save.error && !fieldError(save.error, 'vehicle_id') ? save.error : null} />
        <div className="mode-switch reminder-mode" role="tablist" aria-label="Reminder for">
          <button type="button" role="tab" aria-selected={mode === 'vehicle'} className={mode === 'vehicle' ? 'on' : ''} onClick={() => setMode('vehicle')}>
            A vehicle
          </button>
          <button type="button" role="tab" aria-selected={mode === 'customer'} className={mode === 'customer' ? 'on' : ''} onClick={() => setMode('customer')}>
            A customer only
          </button>
        </div>
        <div className="reminder-who">
          {mode === 'vehicle' ? (
            vehicle ? (
              <div className="picked">
                <mark className="plate">{vehicle.registration}</mark>
                <span>
                  <b>{vehicle.make_model}</b>
                  <small>{vehicle.customer_name}</small>
                </span>
                <button type="button" className="link-button" onClick={() => setVehicle(null)}>
                  Change
                </button>
              </div>
            ) : (
              <VehiclePicker onSelect={setVehicle} error={fieldError(save.error, 'vehicle_id')} autoFocus />
            )
          ) : customer ? (
            <div className="picked">
              <span>
                <b>{customer.full_name}</b>
                <small>{[customer.phone, customer.email].filter(Boolean).join(' · ')}</small>
              </span>
              <button type="button" className="link-button" onClick={() => setCustomer(null)}>
                Change
              </button>
            </div>
          ) : (
            <CustomerPicker
              query={customerQuery}
              onQueryChange={setCustomerQuery}
              onSelect={setCustomer}
              label="Customer"
              placeholder="Search customers by name, phone or email"
              emptyText="No customer matches."
              error={fieldError(save.error, 'vehicle_id')}
            />
          )}
        </div>
        <div className="form-row">
          <Field label="Type" error={fieldError(save.error, 'reminder_type')}>
            <select value={type} onChange={(event) => setType(event.target.value as ReminderType)}>
              {REMINDER_TYPES.map((value) => (
                <option key={value} value={value}>
                  {REMINDER_TYPE_LABELS[value]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Due date" error={fieldError(save.error, 'due_date')}>
            <input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} required />
          </Field>
        </div>
        <Field label="Message" error={fieldError(save.error, 'message')}>
          <textarea
            rows={4}
            value={message}
            maxLength={SMS_MAX_LENGTH}
            placeholder={suggested || 'Choose who it’s for and the due date to see the suggested message.'}
            onChange={(event) => setMessage(event.target.value)}
          />
        </Field>
        {!message.trim() && suggested && (
          <p className="hint reminder-suggestion">
            Leave blank to use the suggested message.{' '}
            <button type="button" className="link-button" onClick={() => setMessage(suggested)}>
              Edit the suggestion
            </button>
          </p>
        )}
        <div className="form-actions">
          <Link to="/reminders">Cancel</Link>
          <button className="primary" disabled={save.isPending}>
            Save reminder
          </button>
        </div>
      </form>
    </section>
  );
}
