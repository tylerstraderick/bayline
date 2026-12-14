import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { BookingEditResponse, DiaryBooking, DiaryResponse, VehicleDetailResponse, VehicleLookupResult } from '../../../shared/api';
import {
  ABSENCE_DAY_LABELS as ABSENCE_LABEL,
  BOOKING_STATUS_LABELS,
  BOOKING_STATUSES,
  PARTS_STATUS_LABELS,
  PARTS_STATUSES,
  WORKFLOW_STAGE_SHORT_LABELS,
  humanise,
  type JobCategory,
} from '../../../shared/domain';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { Field, fieldError, FormError, formValues, LoadError, Loading } from '../components/common';
import { jobCategoryLabel, JobCategoryField, useJobCategory } from '../components/JobCategory';
import { useNavigateWithFlash } from '../components/Flash';
import { NewBookingModal } from '../components/NewBookingModal';
import { dayRange, gridHeight, HOUR_PX, hourTop, layoutLane, type CardBox } from '../diary-layout';
import { addDays, bookingRef, longDate, money, timeOf, toDateTimeLocal } from '../format';

function tone(category: JobCategory) {
  return category === 'mot' ? 'green' : category === 'servicing' ? 'blue' : 'orange';
}

export function DiaryPage() {
  const [search, setSearch] = useSearchParams();
  const requestedDate = search.get('date') ?? '';
  const bookVehicleId = Number(search.get('vehicle')) || null;
  const diary = useQuery({
    queryKey: ['diary', requestedDate],
    queryFn: () => api.get<DiaryResponse>(`/diary${requestedDate ? `?date=${encodeURIComponent(requestedDate)}` : ''}`),
    placeholderData: (previous) => previous,
  });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const preselected = useQuery({
    queryKey: ['vehicles', bookVehicleId],
    queryFn: () => api.get<VehicleDetailResponse>(`/vehicles/${bookVehicleId}`),
    enabled: bookVehicleId !== null,
  });
  const initialVehicle: VehicleLookupResult | null = preselected.data
    ? {
        id: preselected.data.vehicle.id,
        registration: preselected.data.vehicle.registration,
        make_model: preselected.data.vehicle.make_model,
        mileage: preselected.data.vehicle.mileage,
        customer_id: preselected.data.vehicle.customer_id,
        customer_name: preselected.data.vehicle.customer_name,
        customer_phone: null,
      }
    : null;
  useEffect(() => {
    if (bookVehicleId) setModalOpen(true);
  }, [bookVehicleId]);
  const closeModal = () => {
    setModalOpen(false);
    if (bookVehicleId) {
      const next = new URLSearchParams(search);
      next.delete('vehicle');
      setSearch(next, { replace: true });
    }
  };

  // Select the first booking of the day by default, like the PHP diary.
  useEffect(() => {
    if (diary.data && !diary.data.bookings.some((booking) => booking.id === selectedId)) {
      setSelectedId(diary.data.bookings[0]?.id ?? null);
    }
  }, [diary.data, selectedId]);

  if (diary.isPending) return <AppLayout title="Workshop diary"><Loading /></AppLayout>;
  if (diary.isError) return <AppLayout title="Workshop diary"><LoadError error={diary.error} /></AppLayout>;

  const { date, today, technicians, bookings } = diary.data;
  const selected = bookings.find((booking) => booking.id === selectedId) ?? null;
  const columns = { gridTemplateColumns: `62px repeat(${Math.max(1, technicians.length)}, minmax(120px, 1fr))` };
  const capacityColumns = { gridTemplateColumns: `112px repeat(${Math.max(1, technicians.length)}, minmax(120px, 1fr))` };
  const dateLink = (value: string) => (value === today ? '/diary' : `/diary?date=${value}`);
  const range = dayRange(bookings, date);
  const hours = Array.from({ length: range.endHour - range.startHour }, (_, index) => range.startHour + index);

  return (
    <AppLayout title="Workshop diary">
      <section className="toolbar">
        <div className="date-nav">
          <Link to={dateLink(addDays(date, -1))} aria-label="Previous day">
            ‹
          </Link>
          <b>{longDate(date)}</b>
          <Link to={dateLink(addDays(date, 1))} aria-label="Next day">
            ›
          </Link>
        </div>
        <Link className="today" to={dateLink(today)}>
          Today
        </Link>
        <button type="button" className="primary" onClick={() => setModalOpen(true)} disabled={!technicians.length}>
          ＋ New booking
        </button>
      </section>
      <div className="workspace">
        <section className="schedule">
          <div className="diary-legend" aria-label="Diary colour key">
            <strong>Colour key</strong>
            <span>
              <i className="blue" />
              Service
            </span>
            <span>
              <i className="green" />
              MOT
            </span>
            <span>
              <i className="orange" />
              Repair / other
            </span>
          </div>
          {!technicians.length ? (
            <div className="empty-state">
              <h3>No active technicians</h3>
              <p>Add team members before taking bookings.</p>
            </div>
          ) : (
            <>
              <div className="capacity" style={capacityColumns}>
                <strong>
                  Technician
                  <br />
                  capacity
                </strong>
                {technicians.map((tech) => {
                  const load = tech.daily_hours ? Math.min(100, Math.round((tech.booked_hours / tech.daily_hours) * 100)) : 100;
                  return (
                    <div key={tech.id}>
                      <span>
                        <b>{tech.name}</b>
                        {tech.absence ? <small className={`diary-absence ${tech.absence}`}>{ABSENCE_LABEL[tech.absence]}</small> : <small>{load}%</small>}
                      </span>
                      <i>
                        <em style={{ width: `${load}%` }} />
                      </i>
                      <small>
                        {tech.booked_hours.toFixed(1)} / {tech.daily_hours.toFixed(1)} hrs
                      </small>
                    </div>
                  );
                })}
              </div>
              <div className="diary">
                <div className="tech-head" style={columns}>
                  <span />
                  {technicians.map((tech) => (
                    <b key={tech.id} className={tech.absence ? 'absent' : undefined}>
                      {tech.name}
                      {tech.absence && <small className={`diary-absence ${tech.absence}`}>{ABSENCE_LABEL[tech.absence]}</small>}
                    </b>
                  ))}
                </div>
                <div className="diary-grid" style={{ ...columns, height: gridHeight(range), backgroundSize: `100% ${HOUR_PX}px` }}>
                  <div className="times">
                    {hours.map((hour) => (
                      <span key={hour} style={{ top: hourTop(range, hour) }}>
                        {String(hour).padStart(2, '0')}:00
                      </span>
                    ))}
                  </div>
                  {technicians.map((tech) => {
                    const laneBookings = bookings.filter((booking) => booking.technician_id === tech.id);
                    const boxes = layoutLane(laneBookings, range, date);
                    return (
                      <div className="lane" key={tech.id}>
                        {laneBookings.map((booking) => (
                          <JobCard
                            key={booking.id}
                            booking={booking}
                            box={boxes.get(booking.id)!}
                            selected={booking.id === selectedId}
                            onSelect={() => setSelectedId(booking.id)}
                          />
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </section>
        <aside className="detail" id="detail">
          {selected && <BookingDetail booking={selected} onClose={() => setSelectedId(null)} />}
        </aside>
      </div>
      {modalOpen && <NewBookingModal date={date} technicians={technicians} initialVehicle={initialVehicle} onClose={closeModal} />}
    </AppLayout>
  );
}

function JobCard({ booking, box, selected, onSelect }: { booking: DiaryBooking; box: CardBox; selected: boolean; onSelect: () => void }) {
  const size = box.height < 44 ? 'compact tiny' : box.height < 80 ? 'compact' : '';
  const classes = ['job', tone(booking.job_category), size, selected ? 'selected' : ''].filter(Boolean).join(' ');
  // Overlapping bookings share the lane width (8px inset each side, 4px between columns).
  const width = `(100% - 16px - ${(box.columns - 1) * 4}px) / ${box.columns}`;
  return (
    <button
      type="button"
      className={classes}
      style={{
        top: box.top,
        height: box.height,
        left: `calc(8px + (${width} + 4px) * ${box.column})`,
        right: 'auto',
        width: `calc(${width})`,
      }}
      title={`${booking.job_type} — ${booking.registration} — ${booking.make_model}`}
      onClick={onSelect}
    >
      <small>
        {timeOf(booking.starts_at)} – {timeOf(booking.ends_at)}
      </small>
      <b>{booking.job_type}</b>
      <span>{booking.registration}</span>
      <span className="job-model">{booking.make_model}</span>
      <span className={`job-stage job-stage-${booking.workflow_stage}`}>{WORKFLOW_STAGE_SHORT_LABELS[booking.workflow_stage]}</span>
    </button>
  );
}

function BookingDetail({ booking, onClose }: { booking: DiaryBooking; onClose: () => void }) {
  return (
    <>
      <button type="button" className="detail-close" aria-label="Close booking details" onClick={onClose}>
        ×
      </button>
      <b>Booking</b>
      <small>{bookingRef(booking.id)}</small>
      <h2>{booking.job_type}</h2>
      <span className="job-category">{jobCategoryLabel(booking.job_category)}</span>
      <div className="vehicle">
        <strong>{booking.registration}</strong> {booking.make_model}
      </div>
      <hr />
      <h4>Customer</h4>
      <p>{booking.full_name}</p>
      <p>{booking.phone}</p>
      <p>{booking.email}</p>
      <hr />
      <div className="money">
        <span>Estimate total</span>
        <b>£{money(booking.estimate_total)}</b>
      </div>
      <div className="money">
        <span>Parts readiness</span>
        <b>{humanise(booking.parts_status)}</b>
      </div>
      <Link className="primary button-link detail-edit" to={`/bookings/${booking.id}/edit`}>
        Edit booking
      </Link>
    </>
  );
}

/** Job type and category for the booking form (read with the rest of the form by formValues). */
function BookingJobFields({ booking, error }: { booking: BookingEditResponse['booking']; error: unknown }) {
  const [jobType, setJobType] = useState(booking.job_type);
  const category = useJobCategory(jobType, booking.job_category);
  return (
    <div className="form-row">
      <Field label="Job type" error={fieldError(error, 'job_type')}>
        <input name="job_type" value={jobType} onChange={(event) => setJobType(event.target.value)} required maxLength={120} />
      </Field>
      <JobCategoryField category={category} error={fieldError(error, 'job_category')} />
    </div>
  );
}

/** /bookings/:id/edit (PHP booking-form.php). */
export function BookingEditPage() {
  const id = Number(useParams().id);
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const detail = useQuery({ queryKey: ['bookings', id], queryFn: () => api.get<BookingEditResponse>(`/bookings/${id}`) });
  const save = useMutation({
    mutationFn: (values: Record<string, string>) => api.put<{ id: number; date: string }>(`/bookings/${id}`, values),
    onSuccess: (result) => {
      void queryClient.invalidateQueries();
      navigateWithFlash(`/diary?date=${result.date}`, 'success', 'Booking updated.');
    },
  });

  const title = 'Edit booking';
  if (detail.isPending) return <AppLayout title={title} activeNav="/diary"><Loading /></AppLayout>;
  if (detail.isError) return <AppLayout title={title} activeNav="/diary"><LoadError error={detail.error} /></AppLayout>;

  const { booking, technicians } = detail.data;
  const backTo = `/diary?date=${booking.starts_at.slice(0, 10)}`;
  return (
    <AppLayout title={title} activeNav="/diary">
      <section className="form-page">
        <Link to={backTo}>Back to workshop diary</Link>
        <form
          className="panel editor-form"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate(formValues(event.currentTarget));
          }}
        >
          <header>
            <div>
              <h2>Edit booking {bookingRef(id)}</h2>
              <p>Update the appointment, workshop status and parts readiness.</p>
            </div>
          </header>
          <FormError error={save.error} />
          <BookingJobFields booking={booking} error={save.error} />
          <Field label="Technician" error={fieldError(save.error, 'technician_id')}>
            <select name="technician_id" required defaultValue={booking.technician_id}>
              {technicians.map((tech) => (
                <option key={tech.id} value={tech.id}>
                  {tech.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="form-row">
            <Field label="Starts" error={fieldError(save.error, 'starts_at')}>
              <input name="starts_at" type="datetime-local" defaultValue={toDateTimeLocal(booking.starts_at)} required />
            </Field>
            <Field label="Ends" error={fieldError(save.error, 'ends_at')}>
              <input name="ends_at" type="datetime-local" defaultValue={toDateTimeLocal(booking.ends_at)} required />
            </Field>
          </div>
          <div className="form-row">
            <Field label="Status" error={fieldError(save.error, 'status')}>
              <select name="status" defaultValue={booking.status}>
                {BOOKING_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {BOOKING_STATUS_LABELS[value]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Parts readiness" error={fieldError(save.error, 'parts_status')}>
              <select name="parts_status" defaultValue={booking.parts_status}>
                {PARTS_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {PARTS_STATUS_LABELS[value]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Estimate total (£)" error={fieldError(save.error, 'estimate_total')}>
            <input name="estimate_total" type="number" min="0" step="0.01" defaultValue={booking.estimate_total.toFixed(2)} />
          </Field>
          <Field label="Workshop notes" error={fieldError(save.error, 'notes')}>
            <textarea name="notes" rows={5} defaultValue={booking.notes ?? ''} />
          </Field>
          <div className="form-actions">
            <Link to={backTo}>Cancel</Link>
            <button className="primary" disabled={save.isPending}>
              Save booking
            </button>
          </div>
        </form>
      </section>
    </AppLayout>
  );
}
