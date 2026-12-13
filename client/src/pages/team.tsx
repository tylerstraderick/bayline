import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import type { AbsenceEvent, EmployeeHr, EmployeeResponse, FixedHours, TeamResponse, TeamRow } from '../../../shared/api';
import {
  ABSENCE_DAY_LABELS,
  ABSENCE_STATUS_LABELS,
  DEFAULT_FIXED_HOURS,
  EMPLOYMENT_STATUS_LABELS,
  EMPLOYMENT_STATUSES,
  HR_DOCUMENT_MAX_BYTES,
  HR_DOCUMENT_TYPES,
  TECHNICIAN_COLOURS,
  WEEKDAY_NAMES,
  WORK_PATTERN_LABELS,
  WORK_PATTERNS,
  humanise,
  shiftHours,
  type EmploymentStatus,
  type TechnicianColour,
  type WorkPattern,
} from '../../../shared/domain';
import { api, ApiError, apiUrl } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNavigateWithFlash, useNotice } from '../components/Flash';
import { HrSubnav, invalidateHr, useCanManageHr } from '../components/hr';
import { addedDate, dateSpan, fileSize, quantity, shortDate } from '../format';
import { useSession } from '../session';
import { AbsenceEditModal, AbsenceModal, amountLabel } from './team-absence';

const ONBOARDING_DOCUMENTS = ['Offer letter', 'Employment contract', 'Right to work', 'Emergency contact form'] as const;

function StatusBadges({ status, active, absence }: { status: EmploymentStatus; active: boolean; absence: TeamRow['absence_today'] }) {
  return (
    <span className="badge-row">
      <span className={`status ${status === 'active' ? '' : status === 'onboarding' ? 'info' : 'muted'}`}>{EMPLOYMENT_STATUS_LABELS[status]}</span>
      {!active && status !== 'leaver' && <span className="status muted">Not in diary</span>}
      {absence && <span className={`status ${absence === 'sickness' ? 'danger' : 'warn'}`}>{ABSENCE_DAY_LABELS[absence]}</span>}
    </span>
  );
}

function ColourDot({ colour }: { colour: TechnicianColour }) {
  return <i className={`colour-dot ${colour}`} aria-hidden="true" />;
}

// List -------------------------------------------------------------------------------------

/** /team (PHP team.php) */
export function TeamPage() {
  const { company } = useSession();
  const queryClient = useQueryClient();
  const { notice, show } = useNotice();
  const [query, setQuery] = useState('');
  const team = useQuery({ queryKey: ['team'], queryFn: () => api.get<TeamResponse>('/team') });
  const remove = useMutation({
    mutationFn: (row: TeamRow) => api.delete(`/team/${row.id}`),
    onSuccess: async (_result, row) => {
      await invalidateHr(queryClient);
      show(`${row.name}'s record was deleted.`);
    },
    onError: (error) => show(error.message, 'error'),
  });
  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return (team.data?.rows ?? []).filter((row) => !term || row.name.toLowerCase().includes(term));
  }, [team.data, query]);
  const canManage = team.data?.canManage ?? false;

  return (
    <AppLayout title="HR" activeNav="/team">
      <HrSubnav />
      <section className="content-head">
        <p>Employees, working patterns and protected HR records for {company.name}.</p>
        {canManage && (
          <Link className="primary button-link" to="/team/new">
            Onboard employee
          </Link>
        )}
      </section>
      {notice}
      <section className="panel records">
        {team.isPending ? (
          <Loading />
        ) : team.isError ? (
          <LoadError error={team.error} />
        ) : !team.data.rows.length ? (
          <EmptyState
            title="No employees yet"
            copy="Create a complete employee record including contacts, employment terms, working pattern and protected documents."
            action={canManage ? { label: 'Onboard employee', to: '/team/new' } : undefined}
          />
        ) : (
          <>
            <div className="record-tools">
              <label>
                Search <input type="search" placeholder="Search employees" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Status</th>
                    <th>Working pattern</th>
                    <th className="num">Daily hours</th>
                    {canManage && <th>HR checks</th>}
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <Link className="record-name employee-name" to={`/team/${row.id}`}>
                          <ColourDot colour={row.colour} />
                          {row.name}
                        </Link>
                        {row.employment_start && <small>Started {shortDate(row.employment_start)}</small>}
                      </td>
                      <td>
                        <StatusBadges status={row.employment_status} active={row.is_active} absence={row.absence_today} />
                      </td>
                      <td>{WORK_PATTERN_LABELS[row.work_pattern]}</td>
                      <td className="num">{quantity(row.daily_hours)}</td>
                      {canManage && (
                        <td>
                          <HrChecks row={row} />
                        </td>
                      )}
                      <td>
                        <div className="table-actions">
                          <Link to={`/team/${row.id}`}>View</Link>
                          {canManage && <Link to={`/team/${row.id}/edit`}>Edit</Link>}
                          {company.role === 'owner' && (
                            <button
                              type="button"
                              disabled={remove.isPending}
                              onClick={() => window.confirm(`Delete ${row.name}'s employee record and documents? This cannot be undone.`) && remove.mutate(row)}
                            >
                              Delete
                            </button>
                          )}
                        </div>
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

function HrChecks({ row }: { row: TeamRow }) {
  const items: string[] = [];
  if (row.employment_status !== 'leaver' && row.onboarding_open) items.push(`${row.onboarding_open} onboarding task${row.onboarding_open === 1 ? '' : 's'}`);
  if (row.employment_status !== 'leaver' && row.training_alerts) items.push(`${row.training_alerts} training renewal${row.training_alerts === 1 ? '' : 's'}`);
  return items.length ? <span className="hint negative">{items.join(' · ')}</span> : <span className="hint">Up to date</span>;
}

// Record -----------------------------------------------------------------------------------

/** /team/:id (PHP team-member.php and employee-hr.php combined) */
export function EmployeePage() {
  const id = Number(useParams().id);
  const { company } = useSession();
  const canManage = useCanManageHr();
  const { notice, show } = useNotice();
  const record = useQuery({ queryKey: ['team', id], queryFn: () => api.get<EmployeeResponse>(`/team/${id}`) });
  const name = record.data?.employee.name ?? 'Employee';

  return (
    <AppLayout title={name} activeNav="/team">
      <HrSubnav />
      {notice}
      {record.isPending ? (
        <Loading />
      ) : record.isError ? (
        <LoadError error={record.error} />
      ) : (
        <EmployeeRecord data={record.data} canManage={canManage} holidayUnit={company.holiday_unit} onNotice={show} />
      )}
    </AppLayout>
  );
}

function EmployeeRecord({
  data,
  canManage,
  holidayUnit,
  onNotice,
}: {
  data: EmployeeResponse;
  canManage: boolean;
  holidayUnit: 'days' | 'hours';
  onNotice: (message: string, type?: 'success' | 'error') => void;
}) {
  const { employee, hr } = data;
  const absenceToday = hr?.absences.find((a) => a.status !== 'pending' && a.status !== 'cancelled' && a.starts_on <= data.today && a.ends_on >= data.today);
  return (
    <>
      <section className="record-head">
        <Link to="/team">Back to team</Link>
        <div>
          <h2>
            <ColourDot colour={employee.colour} /> {employee.name}
          </h2>
          <StatusBadges status={employee.employment_status} active={employee.is_active} absence={absenceToday?.absence_type ?? null} />
        </div>
        <p>
          {WORK_PATTERN_LABELS[employee.work_pattern]} · {quantity(employee.daily_hours)} workshop hours a day
          {employee.employment_start && ` · started ${shortDate(employee.employment_start)}`}
        </p>
        {canManage && (
          <Link className="primary button-link" to={`/team/${employee.id}/edit`}>
            Edit employee
          </Link>
        )}
      </section>
      <section className={`metric-row record-metrics ${hr ? 'stock-metrics-4' : 'stock-metrics-3'}`}>
        <article>
          <div>
            <span>Upcoming jobs</span>
            <strong>{employee.upcoming_jobs}</strong>
            <small>{employee.assigned_jobs} assigned in total</small>
          </div>
        </article>
        <article>
          <div>
            <span>Daily capacity</span>
            <strong>{quantity(employee.daily_hours)}h</strong>
            <small>{employee.is_active ? 'Bookable in the diary' : 'Not shown in the diary'}</small>
          </div>
        </article>
        {hr ? (
          <>
            <article>
              <div>
                <span>Holiday left</span>
                <strong className={hr.holiday.remaining < 0 ? 'negative' : undefined}>{quantity(hr.holiday.remaining)}</strong>
                <small>
                  of {amountLabel(hr.holiday.entitlement, hr.holiday.unit)}, {shortDate(hr.holiday.year_start)} – {shortDate(hr.holiday.year_end)}
                </small>
              </div>
            </article>
            <article>
              <div>
                <span>Sickness, last 12 months</span>
                <strong>{amountLabel(hr.sickness.days, 'days')}</strong>
                <small>
                  {hr.sickness.occurrences} occurrence{hr.sickness.occurrences === 1 ? '' : 's'}
                </small>
              </div>
            </article>
          </>
        ) : (
          <article>
            <div>
              <span>Holiday entitlement</span>
              <strong>{quantity(employee.holiday_entitlement)}</strong>
              <small>{holidayUnit} a year</small>
            </div>
          </article>
        )}
      </section>
      {hr ? (
        <div className="hr-columns">
          <div className="hr-main">
            <DetailsPanel employeeId={employee.id} hr={hr} />
            <WorkingHoursPanel pattern={employee.work_pattern} hours={hr.fixed_hours} />
            <AbsencePanel data={data} hr={hr} onNotice={onNotice} />
            <DocumentsPanel employeeId={employee.id} documents={hr.documents} onNotice={onNotice} />
          </div>
          <aside>
            <OnboardingPanel employeeId={employee.id} tasks={hr.tasks} />
            <TrainingPanel employeeId={employee.id} training={hr.training} onNotice={onNotice} />
          </aside>
        </div>
      ) : (
        <section className="panel hr-restricted">
          <header>
            <div>
              <h3>HR and employment record</h3>
              <p>Contacts, documents, training and absence history are visible to owners and managers only.</p>
            </div>
            <Link className="secondary-link" to="/team/absence">
              Absence calendar
            </Link>
          </header>
        </section>
      )}
    </>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children || <span className="hint">Not recorded</span>}</dd>
    </div>
  );
}

const telLink = (phone: string | null) => (phone ? <a href={`tel:${phone.replace(/\s+/g, '')}`}>{phone}</a> : null);

function DetailsPanel({ employeeId, hr }: { employeeId: number; hr: EmployeeHr }) {
  const [ni, setNi] = useState<string | null>(null);
  const reveal = useMutation({
    mutationFn: () => api.get<{ ni_number: string }>(`/team/${employeeId}/ni`),
    onSuccess: (result) => setNi(result.ni_number),
  });
  return (
    <section className="panel">
      <header>
        <div>
          <h3>Employment and emergency details</h3>
          <p>Private: owners and managers only.</p>
        </div>
        <Link className="link-button" to={`/team/${employeeId}/edit`}>
          Edit
        </Link>
      </header>
      <dl className="hr-details">
        <Detail label="Payroll number">{hr.payroll_number}</Detail>
        <Detail label="National Insurance number">
          {hr.ni.recorded ? (
            <span className="ni-value">
              {ni ?? `•••• •• ${hr.ni.last_two ?? '??'}`}
              {ni ? (
                <button type="button" className="link-button" onClick={() => setNi(null)}>
                  Hide
                </button>
              ) : (
                <button type="button" className="link-button" disabled={reveal.isPending || !hr.encryption_configured} onClick={() => reveal.mutate()}>
                  Show
                </button>
              )}
            </span>
          ) : null}
          {reveal.error && <span className="field-error">{reveal.error.message}</span>}
        </Detail>
        <Detail label="Home address">{hr.home_address && <span className="pre-line">{hr.home_address}</span>}</Detail>
        <Detail label="Emergency contact">
          {hr.emergency_contact_name && (
            <>
              {hr.emergency_contact_name}
              {hr.emergency_contact_phone && <> · {telLink(hr.emergency_contact_phone)}</>}
            </>
          )}
        </Detail>
        <Detail label="Next of kin">
          {hr.next_of_kin_name && (
            <>
              {hr.next_of_kin_name}
              {hr.next_of_kin_relationship && ` (${hr.next_of_kin_relationship})`}
              {hr.next_of_kin_phone && <> · {telLink(hr.next_of_kin_phone)}</>}
              {hr.next_of_kin_address && <span className="pre-line">{hr.next_of_kin_address}</span>}
            </>
          )}
        </Detail>
      </dl>
    </section>
  );
}

function WorkingHoursPanel({ pattern, hours }: { pattern: WorkPattern; hours: FixedHours[] }) {
  const total = hours.reduce((sum, day) => sum + shiftHours(day.starts_at, day.ends_at, day.break_minutes), 0);
  return (
    <section className="panel">
      <header>
        <div>
          <h3>Working hours</h3>
          <p>
            {pattern === 'rota'
              ? 'Shifts are planned week by week.'
              : hours.length
                ? `${quantity(total)} paid hours a week. Holiday and sickness count these days.`
                : 'No working hours set yet.'}
          </p>
        </div>
        <Link className="link-button" to="/team/rota">
          Rota sheet
        </Link>
      </header>
      {pattern === 'fixed' ? (
        hours.length ? (
          <table className="working-hours">
            <tbody>
              {hours.map((day) => (
                <tr key={day.weekday}>
                  <th scope="row">{WEEKDAY_NAMES[day.weekday]}</th>
                  <td>
                    {day.starts_at}–{day.ends_at}
                  </td>
                  <td>{day.break_minutes ? `${day.break_minutes} min break` : 'No break'}</td>
                  <td className="num">{quantity(shiftHours(day.starts_at, day.ends_at, day.break_minutes))}h</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="panel-note">Edit the employee to set their days and times. Until then, holiday and sickness count Monday to Friday.</p>
        )
      ) : (
        <p className="panel-note">Holiday and sickness count Monday to Friday at their daily hours.</p>
      )}
    </section>
  );
}

function AbsencePanel({ data, hr, onNotice }: { data: EmployeeResponse; hr: EmployeeHr; onNotice: (message: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AbsenceEvent | null>(null);
  const { employee } = data;
  const unit = hr.holiday.unit;
  return (
    <section className="panel">
      <header>
        <div>
          <h3>Holiday and sickness</h3>
          <p>
            Holiday year {shortDate(hr.holiday.year_start)} – {shortDate(hr.holiday.year_end)}: {amountLabel(hr.holiday.approved, unit)} booked of{' '}
            {quantity(hr.holiday.entitlement)}
            {hr.holiday.pending > 0 && `, ${amountLabel(hr.holiday.pending, unit)} requested`}.
          </p>
        </div>
        <button type="button" className="secondary-link" onClick={() => setAdding(true)}>
          Add absence
        </button>
      </header>
      {!hr.absences.length ? (
        <p className="panel-note">No holiday or sickness recorded.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Type</th>
                <th>Dates</th>
                <th className="num">Working days</th>
                <th>Status</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {hr.absences.map((absence) => (
                <tr key={absence.id} className={absence.status === 'cancelled' ? 'muted-row' : undefined}>
                  <td>{humanise(absence.absence_type)}</td>
                  <td>
                    <button type="button" className="link-button inline" onClick={() => setEditing(absence)}>
                      {dateSpan(absence.starts_on, absence.ends_on)}
                    </button>
                  </td>
                  <td className="num">{quantity(absence.days)}</td>
                  <td>
                    <span className={`status ${absence.status === 'pending' ? 'warn' : absence.status === 'cancelled' ? 'muted' : ''}`}>
                      {ABSENCE_STATUS_LABELS[absence.status]}
                    </span>
                  </td>
                  <td className="absence-notes">{absence.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {adding && (
        <AbsenceModal
          team={[{ id: employee.id, name: employee.name }]}
          technicianId={employee.id}
          defaultDate={data.today}
          onClose={() => setAdding(false)}
          onSaved={(message) => {
            setAdding(false);
            onNotice(message);
          }}
        />
      )}
      {editing && (
        <AbsenceEditModal
          event={editing}
          unit={unit}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            onNotice(message);
          }}
        />
      )}
    </section>
  );
}

function DocumentsPanel({ employeeId, documents, onNotice }: { employeeId: number; documents: EmployeeHr['documents']; onNotice: (message: string) => void }) {
  const queryClient = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const [type, setType] = useState<string>(HR_DOCUMENT_TYPES[1]);
  const [file, setFile] = useState<File | null>(null);
  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('document_type', type);
      form.append('document', file!);
      return api.upload(`/team/${employeeId}/documents`, form);
    },
    onSuccess: async () => {
      formRef.current?.reset();
      setFile(null);
      await queryClient.invalidateQueries({ queryKey: ['team', employeeId] });
      onNotice('Protected document uploaded.');
    },
  });
  const remove = useMutation({
    mutationFn: (documentId: number) => api.delete(`/team/${employeeId}/documents/${documentId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['team', employeeId] });
      onNotice('Document removed.');
    },
  });
  const tooBig = file !== null && file.size > HR_DOCUMENT_MAX_BYTES;
  return (
    <section className="panel">
      <header>
        <div>
          <h3>Protected documents</h3>
          <p>Contracts, right-to-work evidence, licences and certificates. Every view is logged.</p>
        </div>
      </header>
      <form
        ref={formRef}
        className="document-upload"
        onSubmit={(event) => {
          event.preventDefault();
          if (file && !tooBig) upload.mutate();
        }}
      >
        <Field label="Document type" error={fieldError(upload.error, 'document_type')}>
          <select value={type} onChange={(event) => setType(event.target.value)}>
            {HR_DOCUMENT_TYPES.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </Field>
        <Field label="File (PDF, JPG or PNG, up to 10 MB)" error={tooBig ? 'This file is larger than 10 MB.' : fieldError(upload.error, 'document')}>
          <input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={(event) => setFile(event.target.files?.[0] ?? null)} required />
        </Field>
        <button className="primary" disabled={!file || tooBig || upload.isPending}>
          {upload.isPending ? 'Uploading…' : 'Upload'}
        </button>
      </form>
      <FormError error={upload.error && !fieldError(upload.error, 'document') ? upload.error : remove.error} />
      {!documents.length ? (
        <p className="panel-note">No documents uploaded yet.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Type</th>
                <th>File</th>
                <th>Uploaded</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {documents.map((doc) => (
                <tr key={doc.id}>
                  <td>{doc.document_type}</td>
                  <td>
                    <a href={apiUrl(`/team/${employeeId}/documents/${doc.id}`)} target="_blank" rel="noreferrer">
                      {doc.original_name}
                    </a>
                    <small>{fileSize(doc.file_size)}</small>
                  </td>
                  <td>
                    {addedDate(doc.uploaded_at)}
                    {doc.uploaded_by && <small>by {doc.uploaded_by}</small>}
                  </td>
                  <td>
                    <div className="table-actions">
                      <a href={apiUrl(`/team/${employeeId}/documents/${doc.id}`)} target="_blank" rel="noreferrer">
                        Open
                      </a>
                      <button
                        type="button"
                        disabled={remove.isPending}
                        onClick={() => window.confirm(`Remove ${doc.original_name}? This cannot be undone.`) && remove.mutate(doc.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function OnboardingPanel({ employeeId, tasks }: { employeeId: number; tasks: EmployeeHr['tasks'] }) {
  const queryClient = useQueryClient();
  const [newTask, setNewTask] = useState('');
  const refresh = () => invalidateHr(queryClient);
  const toggle = useMutation({ mutationFn: (taskId: number) => api.post(`/team/${employeeId}/tasks/${taskId}/toggle`), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (taskId: number) => api.delete(`/team/${employeeId}/tasks/${taskId}`), onSuccess: refresh });
  const add = useMutation({
    mutationFn: () => api.post(`/team/${employeeId}/tasks`, { task_name: newTask }),
    onSuccess: async () => {
      setNewTask('');
      await refresh();
    },
  });
  const done = tasks.filter((task) => task.completed_at).length;
  return (
    <section className="panel hr-list">
      <header>
        <div>
          <h3>Onboarding checklist</h3>
          <p>{tasks.length ? `${done} of ${tasks.length} complete` : 'No tasks yet.'}</p>
        </div>
      </header>
      {tasks.length > 0 && (
        <div className="progress" aria-hidden="true">
          <i style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} />
        </div>
      )}
      <FormError error={toggle.error ?? remove.error} />
      <ul className="task-list">
        {tasks.map((task) => (
          <li key={task.id} className={task.completed_at ? 'done' : undefined}>
            <button
              type="button"
              className="task-check"
              role="checkbox"
              aria-checked={Boolean(task.completed_at)}
              disabled={toggle.isPending}
              onClick={() => toggle.mutate(task.id)}
            >
              <i aria-hidden="true">{task.completed_at ? '✓' : ''}</i>
              <span>
                {task.task_name}
                {task.completed_at && (
                  <small>
                    Done {addedDate(task.completed_at)}
                    {task.completed_by && ` by ${task.completed_by}`}
                  </small>
                )}
              </span>
            </button>
            <button
              type="button"
              className="task-remove"
              aria-label={`Remove “${task.task_name}”`}
              disabled={remove.isPending}
              onClick={() => window.confirm(`Remove “${task.task_name}” from the checklist?`) && remove.mutate(task.id)}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <form
        className="mini-form inline-add"
        onSubmit={(event) => {
          event.preventDefault();
          if (newTask.trim()) add.mutate();
        }}
      >
        <input value={newTask} maxLength={180} onChange={(event) => setNewTask(event.target.value)} placeholder="Add a task, e.g. Uniform issued" aria-label="New task" />
        <button className="secondary-link" disabled={!newTask.trim() || add.isPending}>
          Add
        </button>
      </form>
      <FormError error={add.error} />
    </section>
  );
}

const TRAINING_STATE_LABEL = { expired: 'Expired', expiring: 'Renew soon', current: 'Current', no_expiry: 'No expiry' } as const;

function TrainingPanel({ employeeId, training, onNotice }: { employeeId: number; training: EmployeeHr['training']; onNotice: (message: string) => void }) {
  const queryClient = useQueryClient();
  const empty = { course_name: '', provider: '', qualification_reference: '', completed_on: '', expires_on: '', notes: '' };
  const [form, setForm] = useState(empty);
  const [open, setOpen] = useState(false);
  const set = (field: keyof typeof empty) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [field]: event.target.value }));
  const add = useMutation({
    mutationFn: () => api.post(`/team/${employeeId}/training`, form),
    onSuccess: async () => {
      setForm(empty);
      setOpen(false);
      await invalidateHr(queryClient);
      onNotice('Training record added.');
    },
  });
  const remove = useMutation({
    mutationFn: (recordId: number) => api.delete(`/team/${employeeId}/training/${recordId}`),
    onSuccess: () => invalidateHr(queryClient),
  });
  return (
    <section className="panel hr-list">
      <header>
        <div>
          <h3>Training and qualifications</h3>
          <p>Flagged 60 days before they expire.</p>
        </div>
        {!open && (
          <button type="button" className="link-button" onClick={() => setOpen(true)}>
            Add record
          </button>
        )}
      </header>
      <FormError error={remove.error} />
      {!training.length && !open && <p className="panel-note">No training recorded.</p>}
      {training.map((record) => (
        <article key={record.id}>
          <div>
            <b>{record.course_name}</b>
            <small>
              {[
                record.provider,
                record.qualification_reference && `Ref ${record.qualification_reference}`,
                record.completed_on && `completed ${shortDate(record.completed_on)}`,
                record.expires_on && `expires ${shortDate(record.expires_on)}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
            {record.notes && <p>{record.notes}</p>}
          </div>
          <span className={`status training-${record.state}`}>{TRAINING_STATE_LABEL[record.state]}</span>
          <button
            type="button"
            className="task-remove"
            aria-label={`Remove ${record.course_name}`}
            disabled={remove.isPending}
            onClick={() => window.confirm(`Remove the ${record.course_name} record?`) && remove.mutate(record.id)}
          >
            ×
          </button>
        </article>
      ))}
      {open && (
        <form
          className="mini-form"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate();
          }}
        >
          <FormError error={add.error} />
          <Field label="Course or qualification" error={fieldError(add.error, 'course_name')}>
            <input value={form.course_name} maxLength={180} onChange={set('course_name')} required autoFocus />
          </Field>
          <div className="form-row">
            <Field label="Provider" error={fieldError(add.error, 'provider')}>
              <input value={form.provider} maxLength={160} onChange={set('provider')} />
            </Field>
            <Field label="Certificate reference" error={fieldError(add.error, 'qualification_reference')}>
              <input value={form.qualification_reference} maxLength={120} onChange={set('qualification_reference')} />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Completed" error={fieldError(add.error, 'completed_on')}>
              <input type="date" value={form.completed_on} onChange={set('completed_on')} />
            </Field>
            <Field label="Expires" error={fieldError(add.error, 'expires_on')}>
              <input type="date" value={form.expires_on} min={form.completed_on || undefined} onChange={set('expires_on')} />
            </Field>
          </div>
          <Field label="Notes" error={fieldError(add.error, 'notes')}>
            <textarea rows={2} maxLength={500} value={form.notes} onChange={set('notes')} />
          </Field>
          <div className="modal-actions">
            <button type="button" className="link-button" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="primary" disabled={add.isPending}>
              {add.isPending ? 'Saving…' : 'Add training record'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

// Onboard / edit -----------------------------------------------------------------------------

interface DayHours {
  working: boolean;
  starts_at: string;
  ends_at: string;
  break_minutes: string;
}

const EMPTY_FORM = {
  name: '',
  payroll_number: '',
  ni_number: '',
  home_address: '',
  emergency_contact_name: '',
  emergency_contact_phone: '',
  next_of_kin_name: '',
  next_of_kin_relationship: '',
  next_of_kin_phone: '',
  next_of_kin_address: '',
  employment_start: '',
  employment_status: 'onboarding' as EmploymentStatus,
  work_pattern: 'fixed' as WorkPattern,
  daily_hours: '8',
  holiday_entitlement: '28',
  colour: 'blue' as TechnicianColour,
  is_active: true,
};
type EmployeeForm = typeof EMPTY_FORM;

function weekFrom(hours: FixedHours[]): DayHours[] {
  return [1, 2, 3, 4, 5, 6, 7].map((weekday) => {
    const day = hours.find((h) => h.weekday === weekday);
    return day
      ? { working: true, starts_at: day.starts_at, ends_at: day.ends_at, break_minutes: String(day.break_minutes) }
      : { working: false, starts_at: '08:30', ends_at: '17:00', break_minutes: '30' };
  });
}

const STEPS = [
  { title: 'Personal', hint: 'Identity and contact', fields: ['name', 'payroll_number', 'ni_number', 'home_address'] },
  {
    title: 'Employment',
    hint: 'Terms and pattern',
    fields: ['employment_start', 'employment_status', 'work_pattern', 'daily_hours', 'holiday_entitlement', 'colour', 'is_active', 'fixed_hours'],
  },
  {
    title: 'Emergency',
    hint: 'Contacts and next of kin',
    fields: ['emergency_contact_name', 'emergency_contact_phone', 'next_of_kin_name', 'next_of_kin_relationship', 'next_of_kin_phone', 'next_of_kin_address'],
  },
  { title: 'Documents', hint: 'Protected records', fields: [] },
];

/** /team/new and /team/:id/edit (PHP team-form.php, plus the NI number from employee-hr.php). */
export function EmployeeFormPage() {
  const params = useParams();
  const id = params.id ? Number(params.id) : null;
  const team = useQuery({ queryKey: ['team'], queryFn: () => api.get<TeamResponse>('/team'), enabled: id === null });
  const existing = useQuery({ queryKey: ['team', id], queryFn: () => api.get<EmployeeResponse>(`/team/${id}`), enabled: id !== null });
  const title = id ? 'Edit employee' : 'Onboard employee';
  const query = id ? existing : team;
  return (
    <AppLayout title={title} activeNav="/team">
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadError error={query.error} />
      ) : id && !existing.data?.hr ? (
        <LoadError error={new ApiError(403, 'Only owners and managers can edit employee records.')} />
      ) : (
        <EmployeeEditor
          id={id}
          existing={existing.data ?? null}
          encryptionConfigured={id ? existing.data!.hr!.encryption_configured : team.data!.encryption_configured}
        />
      )}
    </AppLayout>
  );
}

function EmployeeEditor({ id, existing, encryptionConfigured }: { id: number | null; existing: EmployeeResponse | null; encryptionConfigured: boolean }) {
  const { company } = useSession();
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const formRef = useRef<HTMLFormElement>(null);
  const editing = id !== null;
  const steps = editing ? STEPS.slice(0, 3) : STEPS;
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<EmployeeForm>(() => {
    if (!existing?.hr) return EMPTY_FORM;
    const { employee: e, hr } = existing;
    return {
      name: e.name,
      payroll_number: hr.payroll_number ?? '',
      ni_number: '',
      home_address: hr.home_address ?? '',
      emergency_contact_name: hr.emergency_contact_name ?? '',
      emergency_contact_phone: hr.emergency_contact_phone ?? '',
      next_of_kin_name: hr.next_of_kin_name ?? '',
      next_of_kin_relationship: hr.next_of_kin_relationship ?? '',
      next_of_kin_phone: hr.next_of_kin_phone ?? '',
      next_of_kin_address: hr.next_of_kin_address ?? '',
      employment_start: e.employment_start ?? '',
      employment_status: e.employment_status,
      work_pattern: e.work_pattern,
      daily_hours: String(e.daily_hours),
      holiday_entitlement: String(e.holiday_entitlement),
      colour: e.colour,
      is_active: e.is_active,
    };
  });
  const [week, setWeek] = useState<DayHours[]>(() =>
    weekFrom(existing?.hr?.fixed_hours.length ? existing.hr.fixed_hours : DEFAULT_FIXED_HOURS),
  );
  const [files, setFiles] = useState<Partial<Record<string, File>>>({});
  const set = (field: keyof EmployeeForm) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [field]: event.target.value }));
  const setDay = (index: number, patch: Partial<DayHours>) => setWeek((current) => current.map((day, i) => (i === index ? { ...day, ...patch } : day)));

  const workingDays = week.map((day, index) => ({ ...day, weekday: index + 1 })).filter((day) => day.working);
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        ...form,
        fixed_hours:
          form.work_pattern === 'fixed'
            ? workingDays.map((day) => ({ weekday: day.weekday, starts_at: day.starts_at, ends_at: day.ends_at, break_minutes: Number(day.break_minutes) }))
            : undefined,
      };
      const employeeId = id ?? (await api.post<{ id: number }>('/team', body)).id;
      if (id) await api.put(`/team/${id}`, body);
      const failed: string[] = [];
      for (const [type, file] of Object.entries(files)) {
        if (!file) continue;
        const upload = new FormData();
        upload.append('document_type', type);
        upload.append('document', file);
        try {
          await api.upload(`/team/${employeeId}/documents`, upload);
        } catch (error) {
          failed.push(`${type} (${error instanceof Error ? error.message : 'upload failed'})`);
        }
      }
      return { employeeId, failed };
    },
    onSuccess: async ({ employeeId, failed }) => {
      await invalidateHr(queryClient);
      if (failed.length) navigateWithFlash(`/team/${employeeId}`, 'error', `Employee saved, but these documents weren't uploaded: ${failed.join('; ')}`);
      else navigateWithFlash(`/team/${employeeId}`, 'success', editing ? 'Employee record saved.' : 'Employee onboarded.');
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) return;
      const fields = Object.keys(error.fields);
      const target = steps.findIndex((s) => fields.some((field) => s.fields.includes(field.split('.')[0])));
      if (target >= 0) setStep(target);
    },
  });

  /** The first invalid control in a step, checked with the browser's constraint validation. */
  const invalidIn = (index: number) => formRef.current?.querySelector<HTMLElement & { reportValidity(): boolean }>(`[data-step="${index}"] :invalid`) ?? null;
  const goTo = (target: number) => {
    // Moving forward checks the steps being left; moving back never blocks.
    for (let index = step; index < target; index += 1) {
      const invalid = invalidIn(index);
      if (invalid) {
        setStep(index);
        window.setTimeout(() => invalid.reportValidity());
        return;
      }
    }
    setStep(target);
  };
  const submit = () => {
    for (let index = 0; index < steps.length; index += 1) {
      const invalid = invalidIn(index);
      if (invalid) {
        setStep(index);
        window.setTimeout(() => invalid.reportValidity());
        return;
      }
    }
    save.mutate();
  };

  const err = (field: string) => fieldError(save.error, field);
  const dayError = (weekday: number) => {
    const index = workingDays.findIndex((day) => day.weekday === weekday);
    if (index < 0) return undefined;
    return err(`fixed_hours.${index}.ends_at`) ?? err(`fixed_hours.${index}.break_minutes`) ?? err(`fixed_hours.${index}.starts_at`);
  };
  const weeklyHours = workingDays.reduce((sum, day) => sum + shiftHours(day.starts_at, day.ends_at, Number(day.break_minutes) || 0), 0);
  const last = step === steps.length - 1;
  const niSaved = existing?.hr?.ni.recorded;

  return (
    <section className="form-page employee-onboarding">
      <Link className="form-back" to={id ? `/team/${id}` : '/team'}>
        ← {id ? 'Back to employee' : 'Back to HR'}
      </Link>
      <form
        ref={formRef}
        className="panel onboarding-form employee-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (editing || last) submit();
          else goTo(step + 1);
        }}
      >
        <header>
          <div>
            <h2>{editing ? `Edit ${existing!.employee.name}` : 'Onboard a new employee'}</h2>
            <p>{editing ? 'Update their HR record. Changes save together.' : 'Build a complete, secure HR record before their first day.'}</p>
          </div>
          <span className="step-count">
            Step <b>{step + 1}</b> of {steps.length}
          </span>
        </header>
        <ol className={`step-rail employee-step-rail${editing ? ' steps-3' : ''}`}>
          {steps.map((s, index) => (
            <li key={s.title} className={index === step ? 'active' : index < step ? 'done' : undefined}>
              <button type="button" className="step-link" onClick={() => goTo(index)} aria-current={index === step ? 'step' : undefined}>
                <i>{index < step ? '✓' : index + 1}</i>
                <span>
                  <b>{s.title}</b>
                  <small>{s.hint}</small>
                </span>
              </button>
            </li>
          ))}
        </ol>
        <FormError error={save.error} />

        <div className={`step-panel${step === 0 ? ' active' : ''}`} data-step="0">
          <div className="step-heading">
            <h3>Personal details</h3>
            <p>Core information used throughout HR and workshop planning.</p>
          </div>
          <div className="field-grid">
            <Field label="Full name" error={err('name')}>
              <input value={form.name} maxLength={120} onChange={set('name')} required />
            </Field>
            <Field label="Payroll number" error={err('payroll_number')}>
              <input value={form.payroll_number} maxLength={60} onChange={set('payroll_number')} />
            </Field>
          </div>
          <Field label="National Insurance number" error={err('ni_number')}>
            <input
              value={form.ni_number}
              onChange={set('ni_number')}
              autoComplete="off"
              disabled={!encryptionConfigured}
              placeholder={niSaved ? `Saved (•••• •• ${existing?.hr?.ni.last_two ?? '??'}). Leave blank to keep it.` : 'QQ 12 34 56 C'}
              pattern="\s*[A-Za-z]{2}(\s*\d){6}\s*[A-Da-d]\s*"
              title="Two letters, six numbers and a final letter A to D, e.g. QQ 12 34 56 C"
            />
            <span className="hint">
              {encryptionConfigured
                ? 'Stored encrypted. Only owners and managers can reveal it, and each view is logged.'
                : 'NI numbers can’t be saved until HR encryption is set up (HR_ENCRYPTION_KEY).'}
            </span>
          </Field>
          <Field label="Home address" error={err('home_address')}>
            <textarea rows={4} value={form.home_address} maxLength={2000} onChange={set('home_address')} />
          </Field>
        </div>

        <div className={`step-panel${step === 1 ? ' active' : ''}`} data-step="1">
          <div className="step-heading">
            <h3>Employment terms</h3>
            <p>Their start date, status, working pattern and workshop capacity.</p>
          </div>
          <div className="field-grid">
            <Field label="Employment start" error={err('employment_start')}>
              <input type="date" value={form.employment_start} onChange={set('employment_start')} />
            </Field>
            <Field label="Employment status" error={err('employment_status')}>
              <select value={form.employment_status} onChange={set('employment_status')}>
                {EMPLOYMENT_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {EMPLOYMENT_STATUS_LABELS[value]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Working pattern" error={err('work_pattern')}>
              <select value={form.work_pattern} onChange={set('work_pattern')}>
                {WORK_PATTERNS.map((value) => (
                  <option key={value} value={value}>
                    {WORK_PATTERN_LABELS[value]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Daily workshop hours" error={err('daily_hours')}>
              <input type="number" min={1} max={24} step={0.25} value={form.daily_hours} onChange={set('daily_hours')} required />
            </Field>
            <Field label={`Holiday entitlement (${company.holiday_unit} a year)`} error={err('holiday_entitlement')}>
              <input type="number" min={0} step={0.25} value={form.holiday_entitlement} onChange={set('holiday_entitlement')} required />
            </Field>
            <Field label="Diary colour" error={err('colour')}>
              <select value={form.colour} onChange={set('colour')}>
                {TECHNICIAN_COLOURS.map((value) => (
                  <option key={value} value={value}>
                    {humanise(value)}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {form.work_pattern === 'fixed' && (
            <fieldset className="working-hours-editor">
              <legend>
                Working hours <span className="hint">{quantity(weeklyHours)} paid hours a week</span>
              </legend>
              {err('fixed_hours') && <span className="field-error">{err('fixed_hours')}</span>}
              {week.map((day, index) => (
                <div key={index} className={`day-row${day.working ? '' : ' off'}`}>
                  <label className="day-toggle">
                    <input type="checkbox" checked={day.working} onChange={(event) => setDay(index, { working: event.target.checked })} />
                    {WEEKDAY_NAMES[index + 1]}
                  </label>
                  {day.working ? (
                    <>
                      <input type="time" aria-label={`${WEEKDAY_NAMES[index + 1]} start`} value={day.starts_at} onChange={(event) => setDay(index, { starts_at: event.target.value })} required />
                      <span>to</span>
                      <input type="time" aria-label={`${WEEKDAY_NAMES[index + 1]} finish`} value={day.ends_at} onChange={(event) => setDay(index, { ends_at: event.target.value })} required />
                      <input
                        type="number"
                        min={0}
                        max={600}
                        step={5}
                        aria-label={`${WEEKDAY_NAMES[index + 1]} break in minutes`}
                        value={day.break_minutes}
                        onChange={(event) => setDay(index, { break_minutes: event.target.value })}
                        required
                      />
                      <span>min break</span>
                      {dayError(index + 1) && <span className="field-error">{dayError(index + 1)}</span>}
                    </>
                  ) : (
                    <span className="hint">Not working</span>
                  )}
                </div>
              ))}
            </fieldset>
          )}
          {form.work_pattern === 'rota' && <p className="hint">Rota staff get their shifts on the weekly rota sheet.</p>}
          <label className="account-toggle">
            <input
              type="checkbox"
              checked={form.is_active && form.employment_status !== 'leaver'}
              disabled={form.employment_status === 'leaver'}
              onChange={(event) => setForm((current) => ({ ...current, is_active: event.target.checked }))}
            />
            <span>
              <b>Available in the workshop diary</b>
              <small>{form.employment_status === 'leaver' ? 'Leavers are taken out of the diary.' : 'Jobs can be booked for them. Counts towards your plan’s technician limit.'}</small>
            </span>
          </label>
        </div>

        <div className={`step-panel${step === 2 ? ' active' : ''}`} data-step="2">
          <div className="step-heading">
            <h3>Emergency contacts</h3>
            <p>Restricted information for use when an employee cannot respond.</p>
          </div>
          <div className="field-grid">
            <Field label="Emergency contact name" error={err('emergency_contact_name')}>
              <input value={form.emergency_contact_name} maxLength={120} onChange={set('emergency_contact_name')} />
            </Field>
            <Field label="Emergency telephone" error={err('emergency_contact_phone')}>
              <input type="tel" value={form.emergency_contact_phone} maxLength={40} onChange={set('emergency_contact_phone')} />
            </Field>
            <Field label="Next of kin name" error={err('next_of_kin_name')}>
              <input value={form.next_of_kin_name} maxLength={120} onChange={set('next_of_kin_name')} />
            </Field>
            <Field label="Relationship" error={err('next_of_kin_relationship')}>
              <input value={form.next_of_kin_relationship} maxLength={80} onChange={set('next_of_kin_relationship')} />
            </Field>
            <Field label="Next of kin telephone" error={err('next_of_kin_phone')}>
              <input type="tel" value={form.next_of_kin_phone} maxLength={40} onChange={set('next_of_kin_phone')} />
            </Field>
          </div>
          <Field label="Next of kin address" error={err('next_of_kin_address')}>
            <textarea rows={3} value={form.next_of_kin_address} maxLength={2000} onChange={set('next_of_kin_address')} />
          </Field>
        </div>

        {!editing && (
          <div className={`step-panel${step === 3 ? ' active' : ''}`} data-step="3">
            <div className="step-heading">
              <h3>Protected onboarding documents</h3>
              <p>PDF, JPG or PNG files up to 10 MB. You can add more from their record later.</p>
            </div>
            <div className="document-upload-grid">
              {ONBOARDING_DOCUMENTS.map((type) => {
                const file = files[type];
                const tooBig = file !== undefined && file.size > HR_DOCUMENT_MAX_BYTES;
                return (
                  <Field key={type} label={type} error={tooBig ? 'Larger than 10 MB.' : undefined}>
                    <input
                      type="file"
                      accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                      onChange={(event) => setFiles((current) => ({ ...current, [type]: event.target.files?.[0] }))}
                    />
                  </Field>
                );
              })}
            </div>
            <div className="security-callout">
              <b>Protected HR storage</b>
              <p>Documents are stored privately and can only be opened by owners and managers. Every view is logged.</p>
            </div>
          </div>
        )}

        <footer className="onboarding-actions">
          <Link to={id ? `/team/${id}` : '/team'}>Cancel</Link>
          <div>
            {step > 0 && (
              <button type="button" className="wizard-secondary" onClick={() => setStep(step - 1)}>
                Back
              </button>
            )}
            {!last && (
              <button type={editing ? 'button' : 'submit'} className={editing ? 'wizard-secondary' : 'primary'} onClick={editing ? () => goTo(step + 1) : undefined}>
                Continue
              </button>
            )}
            {(editing || last) && (
              <button
                type="submit"
                className="primary"
                disabled={save.isPending || Object.values(files).some((file) => file && file.size > HR_DOCUMENT_MAX_BYTES)}
              >
                {save.isPending ? 'Saving…' : editing ? 'Save employee' : 'Complete onboarding'}
              </button>
            )}
          </div>
        </footer>
      </form>
    </section>
  );
}
