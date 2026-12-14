import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { DiaryResponse, QuickBookingRequest, VehicleLookupResult } from '../../../shared/api';
import { QUICK_BOOKING_JOB_TYPES } from '../../../shared/domain';
import { api } from '../api';
import { invalidateJobState } from '../queries';
import { Field, fieldError, FormError, formValues } from './common';
import { JobCategoryField, useJobCategory } from './JobCategory';
import { useNavigateWithFlash } from './Flash';
import { isDuplicateVehicleError, useVehicleChoice, VehicleChoiceFields } from './VehicleChoice';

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
  const choice = useVehicleChoice(initialVehicle);
  const [jobType, setJobType] = useState<string>(QUICK_BOOKING_JOB_TYPES[0]);
  const category = useJobCategory(jobType);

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
          const slot = {
            job_type: jobType,
            job_category: category.value || undefined,
            technician_id: values.technician_id,
            starts_at: values.starts_at,
            ends_at: values.ends_at,
          };
          create.mutate({ ...slot, ...choice.request() });
        }}
      >
        <div className="modal-head">
          <h2 id="new-booking-title">New booking</h2>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>

        <FormError error={create.error && !isDuplicateVehicleError(choice, create.error) ? create.error : null} />
        <VehicleChoiceFields choice={choice} error={create.error} onModeChange={() => create.reset()} useExistingLabel="Book this vehicle" />

        <div className="form-row">
          <Field label="Job type" error={fieldError(create.error, 'job_type')}>
            <select name="job_type" value={jobType} onChange={(event) => setJobType(event.target.value)}>
              {QUICK_BOOKING_JOB_TYPES.map((type) => (
                <option key={type}>{type}</option>
              ))}
            </select>
          </Field>
          <JobCategoryField category={category} error={fieldError(create.error, 'job_category')} />
        </div>
        <div className="form-row">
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
        <button className="primary" disabled={create.isPending || !choice.ready}>
          {choice.mode === 'existing' && !choice.vehicle ? 'Choose a vehicle to book' : 'Create booking'}
        </button>
      </form>
    </div>
  );
}
