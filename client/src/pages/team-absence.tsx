import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router';
import type { AbsenceCalendarResponse, AbsenceEvent, TechnicianOption } from '../../../shared/api';
import { ABSENCE_STATUS_LABELS, ABSENCE_STATUSES_FOR, type AbsenceStatus, type AbsenceType } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNotice } from '../components/Flash';
import { HrSubnav, invalidateHr } from '../components/hr';
import { ModalForm } from '../components/Modal';
import { addDays, dateSpan, monthYear, quantity, shortDate } from '../format';

const TYPES: { key: AbsenceType | 'all'; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'holiday', label: 'Holidays' },
  { key: 'sickness', label: 'Sickness' },
];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const shiftMonth = (month: string, by: number) => {
  const [year, m] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, m - 1 + by, 1));
  return date.toISOString().slice(0, 7);
};

/** "3 days", "7.5 hours" */
export function amountLabel(value: number, unit: 'days' | 'hours') {
  const singular = unit === 'hours' ? 'hour' : 'day';
  return `${quantity(value)} ${value === 1 ? singular : `${singular}s`}`;
}

/** What an absence chip says: "Requested", "Approved" or "Sick". */
function chipLabel(event: AbsenceEvent) {
  return event.absence_type === 'sickness' ? 'Sick' : ABSENCE_STATUS_LABELS[event.status];
}

/** /team/absence (PHP team-calendar.php; /team/holidays and /team/sickness redirect here). */
export function AbsenceCalendarPage() {
  const [params, setParams] = useSearchParams();
  const type = (['holiday', 'sickness'] as const).find((value) => value === params.get('type')) ?? 'all';
  const month = /^\d{4}-\d{2}$/.test(params.get('month') ?? '') ? params.get('month')! : null;
  const { notice, show } = useNotice();
  const [adding, setAdding] = useState<{ date?: string } | null>(null);
  const [editing, setEditing] = useState<AbsenceEvent | null>(null);

  const calendar = useQuery({
    queryKey: ['absences', month ?? 'current', type],
    queryFn: () => api.get<AbsenceCalendarResponse>(`/absences?${new URLSearchParams({ ...(month ? { month } : {}), ...(type !== 'all' ? { type } : {}) })}`),
  });
  const navigate = (next: { month?: string | null; type?: string }) => {
    const query: Record<string, string> = {};
    const m = next.month === undefined ? month : next.month;
    const t = next.type ?? type;
    if (m) query.month = m;
    if (t !== 'all') query.type = t;
    setParams(query, { replace: true });
  };

  const data = calendar.data;
  return (
    <AppLayout title="Absence calendar" activeNav="/team">
      <HrSubnav />
      <section className="hr-page-head">
        <div>
          <h2>Holiday and sickness</h2>
          <p>One calendar for planned leave and unplanned absence.</p>
        </div>
        {data?.canManage && (
          <button type="button" className="primary" onClick={() => setAdding({})}>
            Add absence
          </button>
        )}
      </section>
      {notice}
      {calendar.isPending ? (
        <Loading />
      ) : calendar.isError ? (
        <LoadError error={calendar.error} />
      ) : (
        <>
          <section className="calendar-overview">
            <div>
              <strong>{data!.off_today}</strong>
              <span>Unavailable today</span>
            </div>
            <div>
              <strong>{data!.pending_requests}</strong>
              <span>Holiday requests waiting</span>
            </div>
            <div className="segmented" role="tablist" aria-label="Absence types to show">
              {TYPES.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={type === item.key}
                  className={type === item.key ? 'on' : ''}
                  onClick={() => navigate({ type: item.key })}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </section>
          {data!.requests.length > 0 && <RequestList requests={data!.requests} unit={data!.holiday_unit} onDone={show} onOpen={setEditing} />}
          <section className="calendar-nav">
            <button type="button" aria-label="Previous month" onClick={() => navigate({ month: shiftMonth(data!.month, -1) })}>
              ‹
            </button>
            <h2>{monthYear(data!.month)}</h2>
            <button type="button" aria-label="Next month" onClick={() => navigate({ month: shiftMonth(data!.month, 1) })}>
              ›
            </button>
            <button type="button" onClick={() => navigate({ month: null })}>
              Today
            </button>
            <div className="absence-key">
              <span>
                <i className="holiday" />
                Holiday
              </span>
              <span>
                <i className="sickness" />
                Sickness
              </span>
              <span>
                <i className="pending" />
                Requested
              </span>
            </div>
          </section>
          <MonthGrid data={data!} onEvent={data!.canManage ? setEditing : undefined} onDay={data!.canManage ? (date) => setAdding({ date }) : undefined} />
        </>
      )}
      {adding && data && (
        <AbsenceModal
          team={data.team}
          defaultDate={adding.date ?? (data.today.startsWith(data.month) ? data.today : `${data.month}-01`)}
          onClose={() => setAdding(null)}
          onSaved={(message) => {
            setAdding(null);
            show(message);
          }}
        />
      )}
      {editing && data && (
        <AbsenceEditModal
          event={editing}
          unit={data.holiday_unit}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            show(message);
          }}
        />
      )}
    </AppLayout>
  );
}

function MonthGrid({ data, onEvent, onDay }: { data: AbsenceCalendarResponse; onEvent?: (event: AbsenceEvent) => void; onDay?: (date: string) => void }) {
  const days = Array.from({ length: 42 }, (_, index) => addDays(data.grid_start, index));
  return (
    <section className="combined-calendar">
      <header>
        {WEEKDAYS.map((day) => (
          <b key={day}>{day}</b>
        ))}
      </header>
      <div>
        {days.map((date) => {
          const events = data.events.filter((event) => event.starts_on <= date && event.ends_on >= date);
          const classes = [date.slice(0, 7) !== data.month && 'outside', date === data.today && 'today'].filter(Boolean).join(' ');
          return (
            <article key={date} className={classes || undefined}>
              <div className="calendar-day-head">
                <time dateTime={date}>{Number(date.slice(8))}</time>
                {onDay && (
                  <button type="button" className="calendar-add" aria-label={`Add absence on ${shortDate(date)}`} onClick={() => onDay(date)}>
                    +
                  </button>
                )}
              </div>
              {events.map((event) => {
                const content = (
                  <>
                    <b>{event.name}</b>
                    <small>{chipLabel(event)}</small>
                  </>
                );
                const className = `calendar-event ${event.absence_type} ${event.status}`;
                const title = `${event.name}: ${event.absence_type === 'holiday' ? 'holiday' : 'sickness'}, ${dateSpan(event.starts_on, event.ends_on)}`;
                return onEvent ? (
                  <button key={event.id} type="button" className={className} title={title} onClick={() => onEvent(event)}>
                    {content}
                  </button>
                ) : (
                  <span key={event.id} className={className} title={title}>
                    {content}
                  </span>
                );
              })}
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** Holiday requests awaiting a decision (owners and managers). */
function RequestList({
  requests,
  unit,
  onDone,
  onOpen,
}: {
  requests: AbsenceEvent[];
  unit: 'days' | 'hours';
  onDone: (message: string) => void;
  onOpen: (event: AbsenceEvent) => void;
}) {
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: ({ event, status }: { event: AbsenceEvent; status: AbsenceStatus }) =>
      api.put<{ message: string }>(`/absences/${event.id}`, { starts_on: event.starts_on, ends_on: event.ends_on, notes: event.notes, status }),
    onSuccess: async (result) => {
      await invalidateHr(queryClient);
      onDone(result.message);
    },
  });
  return (
    <section className="panel absence-requests">
      <header>
        <div>
          <h3>Holiday requests</h3>
          <p>Approve or decline. Declined requests stay in the employee's history as cancelled.</p>
        </div>
      </header>
      <FormError error={decide.error} />
      {requests.map((event) => (
        <article key={event.id}>
          <div>
            <b>{event.name}</b>
            <small>
              {dateSpan(event.starts_on, event.ends_on)} · {amountLabel(unit === 'hours' ? event.hours : event.days, unit)}
              {event.created_by && ` · added by ${event.created_by}`}
            </small>
            {event.notes && <p>{event.notes}</p>}
          </div>
          <div className="table-actions">
            <button type="button" disabled={decide.isPending} onClick={() => decide.mutate({ event, status: 'approved' })}>
              Approve
            </button>
            <button type="button" disabled={decide.isPending} onClick={() => decide.mutate({ event, status: 'cancelled' })}>
              Decline
            </button>
            <button type="button" onClick={() => onOpen(event)}>
              Change
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}

/** Record holiday or sickness. Also used from an employee's record (with the employee fixed). */
export function AbsenceModal({
  team,
  technicianId,
  defaultDate,
  defaultType = 'holiday',
  onClose,
  onSaved,
}: {
  team: TechnicianOption[];
  technicianId?: number;
  defaultDate: string;
  defaultType?: AbsenceType;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [type, setType] = useState<AbsenceType>(defaultType);
  const [form, setForm] = useState({
    technician_id: String(technicianId ?? team[0]?.id ?? ''),
    starts_on: defaultDate,
    ends_on: defaultDate,
    status: 'approved',
    notes: '',
  });
  const set = (field: keyof typeof form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [field]: event.target.value }));
  const save = useMutation({
    mutationFn: () =>
      api.post<{ message: string }>('/absences', {
        ...form,
        absence_type: type,
        status: type === 'holiday' ? form.status : 'recorded',
      }),
    onSuccess: async (result) => {
      await invalidateHr(queryClient);
      onSaved(result.message);
    },
  });
  const fixedPerson = technicianId ? team.find((member) => member.id === technicianId) : undefined;
  return (
    <ModalForm
      title={type === 'holiday' ? 'Add holiday' : 'Record sickness'}
      intro={
        type === 'holiday'
          ? 'Book approved leave, or note a request that is waiting for a decision.'
          : 'Record the full known period. You can change the return date later.'
      }
      onClose={onClose}
      onSubmit={() => save.mutate()}
    >
      <div className="mode-switch" role="tablist" aria-label="Absence type">
        <button type="button" role="tab" aria-selected={type === 'holiday'} className={type === 'holiday' ? 'on' : ''} onClick={() => setType('holiday')}>
          Holiday
        </button>
        <button type="button" role="tab" aria-selected={type === 'sickness'} className={type === 'sickness' ? 'on' : ''} onClick={() => setType('sickness')}>
          Sickness
        </button>
      </div>
      <FormError error={save.error} />
      {fixedPerson ? (
        <p className="hint">
          For <b>{fixedPerson.name}</b>
        </p>
      ) : (
        <Field label="Team member" error={fieldError(save.error, 'technician_id')}>
          <select value={form.technician_id} onChange={set('technician_id')} required>
            {team.map((member) => (
              <option key={member.id} value={member.id}>
                {member.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="form-row">
        <Field label={type === 'holiday' ? 'First day of leave' : 'First day off sick'} error={fieldError(save.error, 'starts_on')}>
          <input
            type="date"
            value={form.starts_on}
            onChange={(event) => {
              const starts = event.target.value;
              setForm((current) => ({ ...current, starts_on: starts, ends_on: current.ends_on < starts ? starts : current.ends_on }));
            }}
            required
          />
        </Field>
        <Field label={type === 'holiday' ? 'Last day of leave' : 'Last day off (expected)'} error={fieldError(save.error, 'ends_on')}>
          <input type="date" value={form.ends_on} min={form.starts_on} onChange={set('ends_on')} required />
        </Field>
      </div>
      {type === 'holiday' && (
        <Field label="Status" error={fieldError(save.error, 'status')}>
          <select value={form.status} onChange={set('status')}>
            <option value="approved">Approved</option>
            <option value="pending">Requested, awaiting a decision</option>
          </select>
        </Field>
      )}
      <Field label={type === 'holiday' ? 'Notes' : 'Sickness notes'} error={fieldError(save.error, 'notes')}>
        <textarea
          rows={3}
          maxLength={500}
          value={form.notes}
          onChange={set('notes')}
          placeholder={type === 'holiday' ? 'Optional cover or handover details' : 'Keep health information brief and appropriate'}
        />
      </Field>
      <button className="primary" disabled={save.isPending || !form.technician_id}>
        {save.isPending ? 'Saving…' : type === 'holiday' ? 'Save holiday' : 'Record sickness'}
      </button>
    </ModalForm>
  );
}

/** Change dates or notes, approve/decline/cancel, or delete a record made in error. */
export function AbsenceEditModal({
  event,
  unit,
  onClose,
  onSaved,
}: {
  event: AbsenceEvent;
  unit: 'days' | 'hours';
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ starts_on: event.starts_on, ends_on: event.ends_on, status: event.status as string, notes: event.notes ?? '' });
  const set = (field: keyof typeof form) => (e: { target: { value: string } }) => setForm((current) => ({ ...current, [field]: e.target.value }));
  const done = async (message: string) => {
    await invalidateHr(queryClient);
    onSaved(message);
  };
  const save = useMutation({
    mutationFn: () => api.put<{ message: string }>(`/absences/${event.id}`, form),
    onSuccess: (result) => done(result.message),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/absences/${event.id}`),
    onSuccess: () => done(`${event.absence_type === 'holiday' ? 'Holiday' : 'Sickness'} record deleted.`),
  });
  const isHoliday = event.absence_type === 'holiday';
  return (
    <ModalForm
      title={`${event.name}: ${isHoliday ? 'holiday' : 'sickness'}`}
      intro={
        <>
          {dateSpan(event.starts_on, event.ends_on)} · {amountLabel(isHoliday && unit === 'hours' ? event.hours : event.days, isHoliday ? unit : 'days')}
          {event.created_by && ` · added by ${event.created_by}`}
          {event.decided_by && isHoliday && event.status !== 'pending' && ` · ${ABSENCE_STATUS_LABELS[event.status].toLowerCase()} by ${event.decided_by}`}
        </>
      }
      onClose={onClose}
      onSubmit={() => save.mutate()}
    >
      <FormError error={save.error ?? remove.error} />
      <div className="form-row">
        <Field label="First day" error={fieldError(save.error, 'starts_on')}>
          <input type="date" value={form.starts_on} onChange={set('starts_on')} required />
        </Field>
        <Field label="Last day" error={fieldError(save.error, 'ends_on')}>
          <input type="date" value={form.ends_on} min={form.starts_on} onChange={set('ends_on')} required />
        </Field>
      </div>
      <Field label="Status" error={fieldError(save.error, 'status')}>
        <select value={form.status} onChange={set('status')}>
          {ABSENCE_STATUSES_FOR[event.absence_type].map((status) => (
            <option key={status} value={status}>
              {status === 'cancelled' && isHoliday ? 'Declined or cancelled' : ABSENCE_STATUS_LABELS[status]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Notes" error={fieldError(save.error, 'notes')}>
        <textarea rows={3} maxLength={500} value={form.notes} onChange={set('notes')} />
      </Field>
      <div className="modal-actions">
        <button
          type="button"
          className="link-button danger"
          disabled={remove.isPending}
          onClick={() => {
            if (window.confirm('Delete this record? Use “Cancelled” instead to keep it in their history.')) remove.mutate();
          }}
        >
          Delete record
        </button>
        <Link to={`/team/${event.technician_id}`} className="link-button">
          View employee
        </Link>
        <button className="primary" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </ModalForm>
  );
}

/** Old PHP URLs team-holidays.php / team-sickness.php → the combined calendar, filtered. */
export function AbsenceRedirect({ type }: { type: AbsenceType }) {
  return <Navigate to={`/team/absence?type=${type}`} replace />;
}
