import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { CustomerLookupResult, VehicleChoiceRequest, VehicleLookupResult } from '../../../shared/api';
import { api, ApiError } from '../api';
import { miles } from '../format';
import { Field, fieldError } from './common';
import { DvlaLookupButton, DvlaLookupResult, useDvlaEnabled, useDvlaLookup } from './Dvla';
import { CustomerPicker, normaliseRegistration, useDebouncedValue, VehiclePicker } from './Pickers';

export type VehicleMode = 'existing' | 'new';

/** Registration-shaped text (letters and digits, at least one digit) is worth carrying over to "new vehicle". */
const looksLikeRegistration = (value: string) => /^[a-z0-9 ]{2,10}$/i.test(value.trim()) && /\d/.test(value);

/**
 * State for choosing the vehicle of a new job (diary "New booking", "New estimate"): a vehicle already on file
 * (search by registration, make or owner), or a new vehicle for an existing or new customer. The server side is
 * server/lib/vehicle-choice.ts.
 */
export function useVehicleChoice(initialVehicle?: VehicleLookupResult | null) {
  const [mode, setMode] = useState<VehicleMode>('existing');
  const [vehicle, setVehicle] = useState<VehicleLookupResult | null>(initialVehicle ?? null);

  // New vehicle
  const [registration, setRegistration] = useState('');
  const [makeModel, setMakeModel] = useState('');
  const [mileage, setMileage] = useState('');
  const [ownerQuery, setOwnerQuery] = useState('');
  const [owner, setOwner] = useState<CustomerLookupResult | null>(null);
  const [phone, setPhone] = useState('');

  // DVLA "Look up": fills in the make (the model is typed after it) and saves DVLA's details with the vehicle.
  const dvla = useDvlaLookup((found) => {
    // Only into an empty field: never overwrite what the user typed.
    if (found.make) setMakeModel((current) => current.trim() || `${found.make} `);
  });

  // The preselected vehicle can arrive after the form opens. Key on its id: the object is rebuilt each render, and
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

  const request = (): VehicleChoiceRequest =>
    mode === 'existing'
      ? { vehicle_mode: 'existing', vehicle_id: vehicle?.id ?? 0 }
      : {
          vehicle_mode: 'new',
          registration,
          make_model: makeModel,
          mileage: mileage || null,
          customer_id: owner?.id ?? null,
          customer_name: owner ? undefined : ownerQuery,
          customer_phone: owner ? undefined : phone,
          dvla_lookup: !!dvla.resultFor(registration),
        };

  return {
    mode,
    setMode,
    vehicle,
    setVehicle,
    fields: { registration, setRegistration, makeModel, setMakeModel, mileage, setMileage, ownerQuery, setOwnerQuery, owner, setOwner, phone, setPhone },
    regCheck,
    alreadyRegistered,
    dvla,
    /** Whether the form can be submitted as far as the vehicle is concerned. */
    ready: mode === 'existing' ? !!vehicle : !alreadyRegistered,
    request,
  };
}

export type VehicleChoiceState = ReturnType<typeof useVehicleChoice>;

/**
 * The existing/new tabs and fields. `error` is the save error (for field messages and the server's "already
 * registered" refusal); `onModeChange` lets the form clear that error when the user switches tab.
 */
export function VehicleChoiceFields({
  choice,
  error,
  onModeChange,
  useExistingLabel,
  autoFocus = true,
}: {
  choice: VehicleChoiceState;
  error: unknown;
  onModeChange: () => void;
  /** Button that switches to a registration found on file, e.g. "Book this vehicle". */
  useExistingLabel: string;
  autoFocus?: boolean;
}) {
  const { mode, vehicle, setVehicle, fields: f, regCheck, alreadyRegistered, dvla } = choice;
  const dvlaEnabled = useDvlaEnabled();

  const switchMode = (next: VehicleMode) => {
    onModeChange();
    choice.setMode(next);
  };
  const useExisting = (found: VehicleLookupResult) => {
    setVehicle(found);
    switchMode('existing');
  };
  const startNew = (typed: string) => {
    if (looksLikeRegistration(typed)) f.setRegistration(typed.trim().toUpperCase());
    switchMode('new');
  };

  // The server refuses a duplicate "new" registration with the existing vehicle's id; offer it.
  const duplicateId = error instanceof ApiError ? (error.details.vehicleId as number | undefined) : undefined;
  const duplicate = alreadyRegistered ?? (duplicateId ? regCheck.data?.rows.find((row) => row.id === duplicateId) : undefined);

  return (
    <>
      <div className="mode-switch" role="tablist" aria-label="Vehicle">
        <button type="button" role="tab" aria-selected={mode === 'existing'} className={mode === 'existing' ? 'on' : ''} onClick={() => switchMode('existing')}>
          Existing vehicle
        </button>
        <button type="button" role="tab" aria-selected={mode === 'new'} className={mode === 'new' ? 'on' : ''} onClick={() => switchMode('new')}>
          New vehicle
        </button>
      </div>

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
            <VehiclePicker onSelect={setVehicle} onRegisterNew={startNew} autoFocus={autoFocus} error={fieldError(error, 'vehicle_id')} />
          )}
        </section>
      ) : (
        <section className="booking-vehicle" aria-label="New vehicle">
          <div className="form-row">
            <Field label="Registration" error={alreadyRegistered ? undefined : fieldError(error, 'registration')}>
              <span className={dvlaEnabled ? 'with-lookup' : undefined}>
                <input
                  value={f.registration}
                  onChange={(event) => f.setRegistration(event.target.value.toUpperCase())}
                  required
                  maxLength={16}
                  autoFocus={autoFocus}
                  autoComplete="off"
                  className="plate-input"
                />
                {dvlaEnabled && !alreadyRegistered && <DvlaLookupButton lookup={dvla} registration={f.registration} />}
              </span>
            </Field>
            <Field label="Mileage (optional)" error={fieldError(error, 'mileage')}>
              <input type="number" min={0} inputMode="numeric" value={f.mileage} onChange={(event) => f.setMileage(event.target.value)} />
            </Field>
          </div>
          {dvlaEnabled && !duplicate && <DvlaLookupResult lookup={dvla} registration={f.registration} />}
          {duplicate && (
            <div className="notice-warning" role="alert">
              <span>
                <b>{duplicate.registration}</b> is already registered to {duplicate.customer_name} ({duplicate.make_model}).
              </span>
              <button type="button" className="primary" onClick={() => useExisting(duplicate)}>
                {useExistingLabel}
              </button>
            </div>
          )}
          <Field label="Make and model" error={fieldError(error, 'make_model')}>
            <input value={f.makeModel} onChange={(event) => f.setMakeModel(event.target.value)} required maxLength={120} />
          </Field>
          {f.owner ? (
            <div className="picked owner-picked">
              <span>
                <small>Owner</small>
                <b>{f.owner.full_name}</b>
                <small>{[f.owner.phone, f.owner.email].filter(Boolean).join(' · ')}</small>
              </span>
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  f.setOwner(null);
                  f.setOwnerQuery('');
                }}
              >
                Change
              </button>
            </div>
          ) : (
            <>
              <CustomerPicker query={f.ownerQuery} onQueryChange={f.setOwnerQuery} onSelect={f.setOwner} error={fieldError(error, 'customer_name')} />
              {f.ownerQuery.trim() && (
                <>
                  <p className="hint">
                    New customer: <b>{f.ownerQuery.trim()}</b>. Pick from the list instead if they are already on file.
                  </p>
                  <Field label="Phone (optional)" error={fieldError(error, 'customer_phone')}>
                    <input type="tel" value={f.phone} onChange={(event) => f.setPhone(event.target.value)} maxLength={40} />
                  </Field>
                </>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}

/** True when the save error is the server's "already registered" refusal, which VehicleChoiceFields shows itself. */
export function isDuplicateVehicleError(choice: VehicleChoiceState, error: unknown): boolean {
  if (choice.alreadyRegistered) return true;
  const duplicateId = error instanceof ApiError ? (error.details.vehicleId as number | undefined) : undefined;
  return !!duplicateId && !!choice.regCheck.data?.rows.some((row) => row.id === duplicateId);
}
