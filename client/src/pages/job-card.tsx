import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { JobCardResponse } from '../../../shared/api';
import { INSPECTION_RESULTS, ROLE_GROUPS, humanise, isInvoiceIssued, type InspectionResult, type JobAction } from '../../../shared/domain';
import { api, apiUrl } from '../api';
import { AppLayout } from '../components/AppLayout';
import { Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { NextStep, ProgressRail, type JobState } from '../components/JobProgress';
import { bookingRef } from '../format';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';
import { jobCategoryLabel } from '../components/JobCategory';

/** /job-cards/:bookingId (PHP job-card.php?booking_id=). */
export function JobCardPage() {
  const bookingId = Number(useParams().bookingId);
  const { company } = useSession();
  const queryClient = useQueryClient();
  const key = ['job-cards', bookingId];
  const card = useQuery({ queryKey: key, queryFn: () => api.get<JobCardResponse>(`/job-cards/${bookingId}`) });
  const canWork = (ROLE_GROUPS.workshop as readonly string[]).includes(company.role);

  const refresh = () => invalidateJobState(queryClient);
  const open = useMutation({ mutationFn: () => api.post(`/job-cards/${bookingId}`), onSuccess: refresh });

  const title = `Job card ${bookingRef(bookingId)}`;
  if (card.isPending) return <AppLayout title={title} activeNav="/diary"><Loading /></AppLayout>;
  if (card.isError) return <AppLayout title={title} activeNav="/diary"><LoadError error={card.error} /></AppLayout>;

  const { booking, jobCard, stockOptions, invoice } = card.data;
  const state: JobState = {
    bookingId,
    authorisation_status: booking.authorisation_status,
    booking_status: booking.status,
    job_status: jobCard?.status ?? null,
    invoice,
  };
  return (
    <AppLayout title={title} activeNav="/diary">
      <section className="record-head">
        <Link to={`/diary?date=${booking.starts_at.slice(0, 10)}`}>Back to diary</Link>
        <div>
          <h2>{booking.job_type}</h2>
          <span className="job-category">{jobCategoryLabel(booking.job_category)}</span>
          <span className="status">{jobCard ? humanise(jobCard.status) : 'No job card yet'}</span>
        </div>
        <p>
          <mark>{booking.registration}</mark> {booking.make_model} - {booking.full_name} - {booking.technician}
        </p>
      </section>
      <ProgressRail state={state} />
      <div className="job-next-step">
        <NextStep state={state} here="job-card" />
      </div>
      {!jobCard ? (
        <section className="panel job-card-missing">
          <div className="empty-state">
            <h3>This booking has no job card yet</h3>
            <p>Open one to track time, run the health check and record notes, photos and parts.</p>
            <FormError error={open.error} />
            {canWork && (
              <button type="button" className="primary" disabled={open.isPending} onClick={() => open.mutate()}>
                Open job card
              </button>
            )}
          </div>
        </section>
      ) : (
        <div className="job-record-layout">
          <main>
            <TimerPanel bookingId={bookingId} jobCard={jobCard} invoiced={isInvoiceIssued(invoice?.status)} canWork={canWork} onChange={refresh} />
            <section className="panel inspection">
              <header>
                <h3>Vehicle health check</h3>
              </header>
              {jobCard.inspections.map((check) => (
                <InspectionRow key={check.id} bookingId={bookingId} check={check} disabled={!canWork} onChange={refresh} />
              ))}
            </section>
            <NotesPanel bookingId={bookingId} notes={jobCard.notes} canWork={canWork} onChange={refresh} />
          </main>
          <aside>
            <PhotosPanel bookingId={bookingId} photos={jobCard.photos} canWork={canWork} onChange={refresh} />
            <PartsPanel bookingId={bookingId} parts={jobCard.parts} stockOptions={stockOptions} canWork={canWork} onChange={refresh} />
          </aside>
        </div>
      )}
    </AppLayout>
  );
}

type JobCard = NonNullable<JobCardResponse['jobCard']>;
interface PanelProps {
  bookingId: number;
  canWork: boolean;
  onChange: () => void;
}

function formatDuration(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
}

function TimerPanel({ bookingId, jobCard, invoiced, canWork, onChange }: PanelProps & { jobCard: JobCard; invoiced: boolean }) {
  // The server reports seconds as of the response; tick locally while a timer is running.
  const [elapsed, setElapsed] = useState(0);
  const loadedAt = useRef(Date.now());
  useEffect(() => {
    loadedAt.current = Date.now();
    setElapsed(0);
    if (!jobCard.running) return;
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - loadedAt.current) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [jobCard.seconds, jobCard.running]);

  const act = useMutation({ mutationFn: (action: JobAction) => api.post(`/job-cards/${bookingId}/actions`, { action }), onSuccess: onChange });
  const complete = jobCard.status === 'complete';

  return (
    <section className="panel">
      <header>
        <h3>Time on job</h3>
        <strong className="timer-display" aria-live="off">
          {formatDuration(jobCard.seconds + elapsed)}
        </strong>
      </header>
      <FormError error={act.error} />
      {complete && invoiced && <p className="locked-note">Job complete and invoiced. It can no longer be reopened.</p>}
      {canWork && !(complete && invoiced) && (
        <div className="job-actions">
          {complete ? (
            <button
              type="button"
              disabled={act.isPending}
              onClick={() =>
                window.confirm('Reopen this job? It goes back to In progress and the timer starts again.') && act.mutate('start')
              }
            >
              Reopen job
            </button>
          ) : jobCard.running ? (
            <button type="button" className="primary" disabled={act.isPending} onClick={() => act.mutate('pause')}>
              Pause job
            </button>
          ) : (
            <button type="button" className="primary" disabled={act.isPending} onClick={() => act.mutate('start')}>
              {jobCard.status === 'paused' ? 'Resume job' : 'Start job'}
            </button>
          )}
          {!complete && (
            <button
              type="button"
              disabled={act.isPending}
              onClick={() => window.confirm('Mark this job complete? The booking will be marked complete too.') && act.mutate('complete')}
            >
              Complete job
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function InspectionRow({
  bookingId,
  check,
  disabled,
  onChange,
}: {
  bookingId: number;
  check: JobCard['inspections'][number];
  disabled: boolean;
  onChange: () => void;
}) {
  const save = useMutation({
    mutationFn: (result: InspectionResult) => api.put(`/job-cards/${bookingId}/inspections/${check.id}`, { result }),
    onSuccess: onChange,
  });
  return (
    <form onSubmit={(event) => event.preventDefault()}>
      <b>{check.item}</b>
      <select
        aria-label={`${check.item} result`}
        value={save.isPending ? save.variables : check.result}
        disabled={disabled || save.isPending}
        className={`inspection-${check.result}`}
        onChange={(event) => save.mutate(event.target.value as InspectionResult)}
      >
        {INSPECTION_RESULTS.map((result) => (
          <option key={result} value={result}>
            {humanise(result)}
          </option>
        ))}
      </select>
      {save.isError && <span className="field-error">Could not save. Try again.</span>}
    </form>
  );
}

function NotesPanel({ bookingId, notes, canWork, onChange }: PanelProps & { notes: JobCard['notes'] }) {
  const add = useMutation({ mutationFn: (note: string) => api.post(`/job-cards/${bookingId}/notes`, { note }), onSuccess: onChange });
  return (
    <section className="panel job-notes">
      <header>
        <h3>Mechanic notes</h3>
      </header>
      {canWork && (
        <form
          onSubmit={(event) => {
            const form = event.currentTarget;
            event.preventDefault();
            add.mutate(formValues(form).note, { onSuccess: () => form.reset() });
          }}
        >
          <FormError error={add.error} />
          <textarea name="note" rows={3} placeholder="Work completed, findings, measurements or anything the service desk should know" required />
          <button className="primary" disabled={add.isPending}>
            Add note
          </button>
        </form>
      )}
      {notes.map((note) => (
        <article key={note.id}>
          <b>{note.user_name ?? 'Team member'}</b>
          <time dateTime={note.created_at}>
            {new Date(note.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </time>
          <p style={{ whiteSpace: 'pre-line' }}>{note.note}</p>
        </article>
      ))}
    </section>
  );
}

function PhotosPanel({ bookingId, photos, canWork, onChange }: PanelProps & { photos: JobCard['photos'] }) {
  const upload = useMutation({ mutationFn: (form: FormData) => api.upload(`/job-cards/${bookingId}/photos`, form), onSuccess: onChange });
  return (
    <section className="panel job-photos">
      <header>
        <h3>Job photos</h3>
      </header>
      {canWork && (
        <form
          onSubmit={(event) => {
            const form = event.currentTarget;
            event.preventDefault();
            upload.mutate(new FormData(form), { onSuccess: () => form.reset() });
          }}
        >
          <FormError error={upload.error} />
          <input name="caption" placeholder="Photo description" maxLength={255} />
          <Field label="Photo (JPG, PNG or WebP, up to 10 MB)" error={fieldError(upload.error, 'photo')}>
            <input type="file" name="photo" accept="image/jpeg,image/png,image/webp" required />
          </Field>
          <button className="primary" disabled={upload.isPending}>
            {upload.isPending ? 'Uploading…' : 'Upload photo'}
          </button>
        </form>
      )}
      <div>
        {photos.map((photo) => (
          <a key={photo.id} href={apiUrl(`/job-photos/${photo.id}`)} target="_blank" rel="noreferrer">
            <img src={apiUrl(`/job-photos/${photo.id}`)} alt={photo.caption ?? 'Job photo'} loading="lazy" />
            <span>{photo.caption ?? photo.original_name}</span>
          </a>
        ))}
      </div>
    </section>
  );
}

function PartsPanel({
  bookingId,
  parts,
  stockOptions,
  canWork,
  onChange,
}: PanelProps & { parts: JobCard['parts']; stockOptions: JobCardResponse['stockOptions'] }) {
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: (values: Record<string, string>) => api.post(`/job-cards/${bookingId}/parts`, values),
    onSuccess: () => {
      onChange();
      void queryClient.invalidateQueries({ queryKey: ['stock'] });
    },
  });
  return (
    <section className="panel job-parts">
      <header>
        <h3>Parts used</h3>
      </header>
      {canWork && (
        <form
          onSubmit={(event) => {
            const form = event.currentTarget;
            event.preventDefault();
            add.mutate(formValues(form), { onSuccess: () => form.reset() });
          }}
        >
          <FormError error={add.error} />
          <Field label="Stock item" error={fieldError(add.error, 'stock_item_id')}>
            <select name="stock_item_id" required defaultValue="">
              <option value="" disabled>
                {stockOptions.length ? 'Select stock item' : 'No stock available'}
              </option>
              {stockOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.sku} · {item.quantity} available
                </option>
              ))}
            </select>
          </Field>
          <Field label="Quantity" error={fieldError(add.error, 'quantity')}>
            <input type="number" name="quantity" min="0.01" step="0.01" defaultValue="1" required />
          </Field>
          <button className="primary" disabled={add.isPending || !stockOptions.length}>
            Add part used
          </button>
        </form>
      )}
      {parts.map((part) => (
        <article key={part.id}>
          <span>
            <b>{part.name}</b>
            <small>{part.sku}</small>
          </span>
          <strong>{part.quantity}</strong>
        </article>
      ))}
    </section>
  );
}
