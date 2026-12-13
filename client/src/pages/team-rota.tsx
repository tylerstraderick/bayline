import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { RotaEmployee, RotaResponse, RotaShift } from '../../../shared/api';
import { ABSENCE_DAY_LABELS, WORK_PATTERN_LABELS, isoWeekday, shiftHours } from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, Field, fieldError, FormError, LoadError, Loading } from '../components/common';
import { useNotice } from '../components/Flash';
import { HrSubnav, invalidateHr } from '../components/hr';
import { ModalForm } from '../components/Modal';
import { addDays, dayMonth, longDate, quantity } from '../format';

type ShiftDraft = Omit<RotaShift, 'id'> & { id?: number };

/** /team/rota (PHP team-rota.php) */
export function RotaPage() {
  const [params, setParams] = useSearchParams();
  const week = /^\d{4}-\d{2}-\d{2}$/.test(params.get('week') ?? '') ? params.get('week')! : null;
  const queryClient = useQueryClient();
  const { notice, show } = useNotice();
  const [editing, setEditing] = useState<ShiftDraft | null>(null);
  const rota = useQuery({
    queryKey: ['rota', week ?? 'current'],
    queryFn: () => api.get<RotaResponse>(`/rota${week ? `?week=${week}` : ''}`),
  });
  const copy = useMutation({
    mutationFn: () => api.post<{ message: string }>('/rota/copy-previous-week', { week: rota.data!.week_start }),
    onSuccess: async (result) => {
      await invalidateHr(queryClient);
      show(result.message);
    },
    onError: (error) => show(error.message, 'error'),
  });
  const goTo = (date: string | null) => setParams(date ? { week: date } : {}, { replace: true });
  const data = rota.data;

  return (
    <AppLayout title="Weekly rota" activeNav="/team">
      <HrSubnav />
      <section className="hr-page-head">
        <div>
          <h2>Weekly rota sheet</h2>
          <p>Fixed working hours appear automatically. Plan shifts for rota staff and extra cover here.</p>
        </div>
        {data?.canManage && (
          <div className="stock-actions">
            <button type="button" className="secondary-link" disabled={copy.isPending} onClick={() => copy.mutate()}>
              {copy.isPending ? 'Copying…' : 'Copy last week'}
            </button>
            <button type="button" className="primary" disabled={!data.team.length} onClick={() => setEditing(newShift(data, data.team[0]))}>
              Add shift
            </button>
          </div>
        )}
      </section>
      {notice}
      {rota.isPending ? (
        <Loading />
      ) : rota.isError ? (
        <LoadError error={rota.error} />
      ) : (
        <>
          <section className="rota-nav">
            <button type="button" className="link-button" onClick={() => goTo(addDays(data!.week_start, -7))}>
              ‹ Previous
            </button>
            <h2>Week beginning {longDate(data!.week_start).replace(/^\w+, /, '')}</h2>
            <button type="button" className="link-button" onClick={() => goTo(addDays(data!.week_start, 7))}>
              Next ›
            </button>
            {!data!.days.includes(data!.today) && (
              <button type="button" className="link-button" onClick={() => goTo(null)}>
                This week
              </button>
            )}
          </section>
          {!data!.team.length ? (
            <section className="panel records">
              <EmptyState title="No active employees" copy="Onboard employees to plan their shifts." action={{ label: 'Go to employees', to: '/team' }} />
            </section>
          ) : (
            <RotaSheet data={data!} onEdit={data!.canManage ? setEditing : undefined} />
          )}
        </>
      )}
      {editing && data && (
        <ShiftModal
          shift={editing}
          team={data.team}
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

function newShift(data: RotaResponse, member: RotaEmployee, date?: string): ShiftDraft {
  return {
    technician_id: member.id,
    shift_date: date ?? (data.days.includes(data.today) ? data.today : data.week_start),
    starts_at: '08:30',
    ends_at: '17:00',
    break_minutes: 30,
    notes: null,
  };
}

function RotaSheet({ data, onEdit }: { data: RotaResponse; onEdit?: (shift: ShiftDraft) => void }) {
  return (
    <section className="rota-sheet">
      <header>
        <b>Team member</b>
        {data.days.map((date) => (
          <b key={date} className={date === data.today ? 'today' : undefined}>
            {longDate(date).slice(0, 3)}
            <small>{dayMonth(date)}</small>
          </b>
        ))}
      </header>
      {data.team.map((member) => {
        let weekHours = 0;
        const cells = data.days.map((date) => {
          const absence = data.absences.find((a) => a.technician_id === member.id && a.starts_on <= date && a.ends_on >= date);
          const off = absence && absence.status !== 'pending' ? absence : null;
          const fixed = member.fixed_hours.find((day) => day.weekday === isoWeekday(date));
          const shifts = data.shifts.filter((shift) => shift.technician_id === member.id && shift.shift_date === date);
          if (!off) {
            if (fixed) weekHours += shiftHours(fixed.starts_at, fixed.ends_at, fixed.break_minutes);
            for (const shift of shifts) weekHours += shiftHours(shift.starts_at, shift.ends_at, shift.break_minutes);
          }
          return (
            <div key={date} className={date === data.today ? 'today' : undefined}>
              {absence && (
                <span className={`rota-absence ${absence.absence_type} ${absence.status}`}>
                  {absence.status === 'pending' ? 'Holiday requested' : ABSENCE_DAY_LABELS[absence.absence_type]}
                </span>
              )}
              {fixed && !off && (
                <span className="fixed-shift">
                  {fixed.starts_at}–{fixed.ends_at}
                  <small>Fixed hours</small>
                </span>
              )}
              {shifts.map((shift) =>
                onEdit ? (
                  <button key={shift.id} type="button" className="rota-shift" onClick={() => onEdit(shift)} title={shift.notes ?? undefined}>
                    {shift.starts_at}–{shift.ends_at}
                    <small>{shift.notes || 'Rota shift'}</small>
                  </button>
                ) : (
                  <span key={shift.id} className="rota-shift" title={shift.notes ?? undefined}>
                    {shift.starts_at}–{shift.ends_at}
                    <small>{shift.notes || 'Rota shift'}</small>
                  </span>
                ),
              )}
              {!absence && !fixed && !shifts.length && <span className="not-working">Not working</span>}
              {onEdit && !off && (
                <button type="button" className="rota-add" aria-label={`Add a shift for ${member.name} on ${longDate(date)}`} onClick={() => onEdit(newShift(data, member, date))}>
                  + Shift
                </button>
              )}
            </div>
          );
        });
        return (
          <div className="rota-row" key={member.id}>
            <div>
              <Link to={`/team/${member.id}`}>
                <b>{member.name}</b>
              </Link>
              <small>
                {WORK_PATTERN_LABELS[member.work_pattern]} · {quantity(weekHours)} h this week
              </small>
            </div>
            {cells}
          </div>
        );
      })}
    </section>
  );
}

function ShiftModal({ shift, team, onClose, onSaved }: { shift: ShiftDraft; team: RotaEmployee[]; onClose: () => void; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    technician_id: String(shift.technician_id),
    shift_date: shift.shift_date,
    starts_at: shift.starts_at,
    ends_at: shift.ends_at,
    break_minutes: String(shift.break_minutes),
    notes: shift.notes ?? '',
  });
  const set = (field: keyof typeof form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [field]: event.target.value }));
  const done = async (message: string) => {
    await invalidateHr(queryClient);
    onSaved(message);
  };
  const save = useMutation({
    mutationFn: () => (shift.id ? api.put(`/rota/shifts/${shift.id}`, form) : api.post('/rota/shifts', form)),
    onSuccess: () => done(shift.id ? 'Shift updated.' : 'Shift added to the rota.'),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/rota/shifts/${shift.id}`),
    onSuccess: () => done('Shift removed.'),
  });
  const hours = /^\d{2}:\d{2}$/.test(form.starts_at) && /^\d{2}:\d{2}$/.test(form.ends_at) ? shiftHours(form.starts_at, form.ends_at, Number(form.break_minutes) || 0) : 0;
  return (
    <ModalForm title={shift.id ? 'Change shift' : 'Add rota shift'} onClose={onClose} onSubmit={() => save.mutate()}>
      <FormError error={save.error ?? remove.error} />
      <Field label="Team member" error={fieldError(save.error, 'technician_id')}>
        <select value={form.technician_id} onChange={set('technician_id')}>
          {team.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
              {member.work_pattern === 'fixed' ? ' (fixed hours: extra shift)' : ''}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Date" error={fieldError(save.error, 'shift_date')}>
        <input type="date" value={form.shift_date} onChange={set('shift_date')} required />
      </Field>
      <div className="form-row">
        <Field label="Starts" error={fieldError(save.error, 'starts_at')}>
          <input type="time" value={form.starts_at} onChange={set('starts_at')} required />
        </Field>
        <Field label="Finishes" error={fieldError(save.error, 'ends_at')}>
          <input type="time" value={form.ends_at} onChange={set('ends_at')} required />
        </Field>
        <Field label="Unpaid break (mins)" error={fieldError(save.error, 'break_minutes')}>
          <input type="number" min={0} max={600} step={5} value={form.break_minutes} onChange={set('break_minutes')} required />
        </Field>
      </div>
      <p className="hint">{quantity(hours)} paid hours.</p>
      <Field label="Notes" error={fieldError(save.error, 'notes')}>
        <input value={form.notes} maxLength={300} onChange={set('notes')} placeholder="Optional, e.g. MOT bay cover" />
      </Field>
      <div className="modal-actions">
        {shift.id ? (
          <button type="button" className="link-button danger" disabled={remove.isPending} onClick={() => window.confirm('Remove this shift?') && remove.mutate()}>
            Remove shift
          </button>
        ) : (
          <span />
        )}
        <button className="primary" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : shift.id ? 'Save shift' : 'Add shift'}
        </button>
      </div>
    </ModalForm>
  );
}
