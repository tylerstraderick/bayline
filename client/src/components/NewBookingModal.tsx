import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { CustomerLookupResult, DiaryResponse, QuickBookingRequest, VehicleLookupResult } from '../../../shared/api';
import { QUICK_BOOKING_JOB_TYPES } from '../../../shared/domain';
import { api, ApiError } from '../api';
import { miles } from '../format';
import { invalidateJobState } from '../queries';
import { Field, fieldError, FormError, formValues } from './common';
import { useNavigateWithFlash } from './Flash';
import { CustomerPicker, normaliseRegistration, useDebouncedValue, VehiclePicker } from './Pickers';

type Mode = 'existing' | 'new';

/** Registration-shaped text (letters and digits, at least one digit) is worth carrying over to "new vehicle". */
const looksLikeRegistration = (value: string) => /^[a-z0-9 ]{2,10}$/i.test(value.trim()) && /\d/.test(value);

/**
 * Diary "New booking" (PHP create-booking.php). Book a vehicle already on file (search by registration, make or
 * owner), or register a new vehicle for an existing or new customer.
 */
export function NewBookingModal({
  date,
  technicians,
  initialVehicle,
  onClose,
}: {
  date: string;
  technicians: DiaryResponse['technicians'];
  initialVehicle?: VehicleLookupResult | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const [mode, setMode] = useState<Mode>('existing');
  const [vehicle, setVehicle] = useState<VehicleLookupResult | null>(initialVehicle ?? null);

  // New vehicle
  const [registration, setRegistration] = useState('');
  const [makeModel, setMakeModel] = useState('');
  const [mileage, setMileage] = useState('');
  const [ownerQuery, setOwnerQuery] = useState('');
  const [owner, setOwner] = useState<CustomerLookupResult | null>(null);
  const [phone, setPhone] = useState('');

  // The preselected vehicle can arrive after the modal opens. Key on its id: the object is rebuilt each render, and
  // re-applying it would undo the user pressing "Change".
  const initialVehicleId = initialVehicle?.id;
  useEffect(() => {
    if (initialVehicle) {
      setVehicle(initialVehicle);
      setMode('existing');
    }
  }, [initialVehicleId]);

  // Warn as soon as a "new" registration turns out to be on file already.
  const regTerm = useDebouncedValue(normaliseRegistration(registration), 300);
  const regCheck = useQuery({
    queryKey: ['vehicles', 'lookup', regTerm],
    queryFn: () => api.get<{ rows: VehicleLookupResult[] }>(`/vehicles/lookup?q=${encodeURIComponent(regTerm)}`),
    enabled: mode === 'new' && regTerm.length >= 2,
    staleTime: 10_000,
  });
  const alreadyRegistered = mode === 'new' ? regCheck.data?.rows.find((row) => normaliseRegistration(row.registration) === regTerm) : undefined;

  const create = useMutation({
    mutationFn: (body: QuickBookingRequest) => api.post<{ id: number; date: string; message: string }>('/bookings/quick', body),
    onSuccess: (result) => {
      void invalidateJobState(queryClient);
      onClose();
      navigateWithFlash(`/diary?date=${result.date}`, 'success', result.message);
    },
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const switchMode = (next: Mode) => {
    create.reset();
    setMode(next);
  };
  const bookExisting = (found: VehicleLookupResult) => {
    setVehicle(found);
    switchMode('existing');
  };
  const startNew = (typed: string) => {
    if (looksLikeRegistration(typed)) setRegistration(typed.trim().toUpperCase());
    switchMode('new');
  };

  // The server refuses a duplicate "new" registration with the existing vehicle's id; offer it.
  const duplicateId = create.error instanceof ApiError ? (create.error.details.vehicleId as number | undefined) : undefined;
  const duplicate = alreadyRegistered ?? (duplicateId ? regCheck.data?.rows.find((row) => row.id === duplicateId) : undefined);

  return (
    <div className="modal-back open" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form
        className="modal booking-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-booking-title"
        onSubmit={(event) => {
          event.preventDefault();
          const values = formValues(event.currentTarget);
          const slot = { job_type: values.job_type, technician_id: values.technician_id, starts_at: values.starts_at, ends_at: values.ends_at };
          if (mode === 'existing') {
            create.mutate({ ...slot, vehicle_mode: 'existing', vehicle_id: vehicle?.id ?? 0 });
          } else {
            create.mutate({
              ...slot,
              vehicle_mode: 'new',
              registration,
              make_model: makeModel,
              mileage: mileage || null,
              customer_id: owner?.id ?? null,
              customer_name: owner ? undefined : ownerQuery,
              customer_phone: owner ? undefined : phone,
            });
          }
        }}
      >
        <div className="modal-head">
          <h2 id="new-booking-title">New booking</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="mode-switch" role="tablist" aria-label="Vehicle">
          <button type="button" role="tab" aria-selected={mode === 'existing'} className={mode === 'existing' ? 'on' : ''} onClick={() => switchMode('existing')}>
            Existing vehicle
          </button>
          <button type="button" role="tab" aria-selected={mode === 'new'} className={mode === 'new' ? 'on' : ''} onClick={() => switchMode('new')}>
            New vehicle
          </button>
        </div>

        <FormError error={create.error && !duplicate ? create.error : null} />

        {mode === 'existing' ? (
          <section className="booking-vehicle" aria-label="Existing vehicle">
            {vehicle ? (
              <div className="picked">
                <mark className="plate">{vehicle.registration}</mark>
                <span>
                  <b>{vehicle.make_model}</b>
                  <small>
                    {vehicle.customer_name}
                    {vehicle.customer_phone && ` · ${vehicle.customer_phone}`}
                    {vehicle.mileage != null && ` · ${miles(vehicle.mileage)}`}
                  </small>
                </span>
                <button type="button" className="link-button" onClick={() => setVehicle(null)}>
                  Change
                </button>
              </div>
            ) : (
              <VehiclePicker onSelect={setVehicle} onRegisterNew={startNew} autoFocus error={fieldError(create.error, 'vehicle_id')} />
            )}
          </section>
        ) : (
          <section className="booking-vehicle" aria-label="New vehicle">
            <div className="form-row">
              <Field label="Registration" error={alreadyRegistered ? undefined : fieldError(create.error, 'registration')}>
                <input
                  value={registration}
                  onChange={(event) => setRegistration(event.target.value.toUpperCase())}
                  required
                  maxLength={16}
                  autoFocus
                  autoComplete="off"
                  className="plate-input"
                />
              </Field>
              <Field label="Mileage (optional)" error={fieldError(create.error, 'mileage')}>
                <input type="number" min={0} inputMode="numeric" value={mileage} onChange={(event) => setMileage(event.target.value)} />
              </Field>
            </div>
            {duplicate && (
              <div className="notice-warning" role="alert">
                <span>
                  <b>{duplicate.registration}</b> is already registered to {duplicate.customer_name} ({duplicate.make_model}).
                </span>
                <button type="button" className="primary" onClick={() => bookExisting(duplicate)}>
                  Book this vehicle
                </button>
              </div>
            )}
            <Field label="Make and model" error={fieldError(create.error, 'make_model')}>
              <input value={makeModel} onChange={(event) => setMakeModel(event.target.value)} required maxLength={120} />
            </Field>
            {owner ? (
              <div className="picked owner-picked">
                <span>
                  <small>Owner</small>
                  <b>{owner.full_name}</b>
                  <small>{[owner.phone, owner.email].filter(Boolean).join(' · ')}</small>
                </span>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setOwner(null);
                    setOwnerQuery('');
                  }}
                >
                  Change
                </button>
              </div>
            ) : (
              <>
                <CustomerPicker query={ownerQuery} onQueryChange={setOwnerQuery} onSelect={setOwner} error={fieldError(create.error, 'customer_name')} />
                {ownerQuery.trim() && (
                  <>
                    <p className="hint">
                      New customer: <b>{ownerQuery.trim()}</b>. Pick from the list instead if they are already on file.
                    </p>
                    <Field label="Phone (optional)" error={fieldError(create.error, 'customer_phone')}>
                      <input type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} maxLength={40} />
                    </Field>
                  </>
                )}
              </>
            )}
          </section>
        )}

        <div className="form-row">
          <Field label="Job type" error={fieldError(create.error, 'job_type')}>
            <select name="job_type">
              {QUICK_BOOKING_JOB_TYPES.map((type) => (
                <option key={type}>{type}</option>
              ))}
            </select>
          </Field>
          <Field label="Technician" error={fieldError(create.error, 'technician_id')}>
            <select name="technician_id">
              {technicians.map((tech) => (
                <option key={tech.id} value={tech.id}>
                  {tech.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="form-row">
          <Field label="Starts" error={fieldError(create.error, 'starts_at')}>
            <input name="starts_at" type="datetime-local" defaultValue={`${date}T09:00`} required />
          </Field>
          <Field label="Ends" error={fieldError(create.error, 'ends_at')}>
            <input name="ends_at" type="datetime-local" defaultValue={`${date}T10:30`} required />
          </Field>
        </div>
        <button className="primary" disabled={create.isPending || (mode === 'existing' && !vehicle) || (mode === 'new' && !!alreadyRegistered)}>
          {mode === 'existing' && !vehicle ? 'Choose a vehicle to book' : 'Create booking'}
        </button>
      </form>
    </div>
  );
}
