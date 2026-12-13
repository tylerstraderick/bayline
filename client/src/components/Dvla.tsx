import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { DvlaLookupResponse, DvlaVehicle, Vehicle } from '../../../shared/api';
import { api } from '../api';
import { addedDate, shortDate } from '../format';
import { useSession } from '../session';
import { FormError } from './common';

// DVLA vehicle lookup (server/lib/dvla.ts). VES gives the make but not the model, and no mileage.

/** DVLA's form of a registration: letters and digits only, upper case. */
export function dvlaRegistration(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function useDvlaEnabled(): boolean {
  return useSession().features.dvla;
}

/**
 * "Look up" state for a registration field. `matches(registration)` says whether the last answer is still for
 * what's in the field (editing the registration makes it stale, so it isn't saved with the vehicle).
 */
export function useDvlaLookup(onFound?: (vehicle: DvlaVehicle) => void) {
  const lookup = useMutation({
    mutationFn: (registration: string) => api.get<DvlaLookupResponse>(`/vehicles/dvla?registration=${encodeURIComponent(registration)}`),
    onSuccess: (result) => {
      if (result.vehicle) onFound?.(result.vehicle);
    },
  });
  const asked = lookup.variables ? dvlaRegistration(lookup.variables) : null;
  return {
    run: (registration: string) => lookup.mutate(registration),
    pending: lookup.isPending,
    error: lookup.error,
    /** The DVLA answer for `registration`, null if DVLA has no record, undefined if not looked up (or stale). */
    resultFor(registration: string): DvlaVehicle | null | undefined {
      if (!lookup.data || asked !== dvlaRegistration(registration)) return undefined;
      return lookup.data.vehicle;
    },
    reset: () => lookup.reset(),
  };
}

export type DvlaLookupState = ReturnType<typeof useDvlaLookup>;

/** "Look up" button placed beside a registration input. */
export function DvlaLookupButton({ lookup, registration }: { lookup: DvlaLookupState; registration: string }) {
  return (
    <button
      type="button"
      className="dvla-lookup-button"
      disabled={lookup.pending || dvlaRegistration(registration).length < 2}
      onClick={() => lookup.run(registration)}
    >
      {lookup.pending ? 'Looking up…' : 'Look up'}
    </button>
  );
}

/** What DVLA said about the registration in the field, under the form row. */
export function DvlaLookupResult({ lookup, registration }: { lookup: DvlaLookupState; registration: string }) {
  if (lookup.error) return <FormError error={lookup.error} />;
  const result = lookup.resultFor(registration);
  if (result === undefined) return null;
  if (result === null) {
    return (
      <p className="dvla-result missing" role="status">
        DVLA has no record of <b>{dvlaRegistration(registration)}</b>. Check the registration, or carry on and fill in the details yourself.
      </p>
    );
  }
  return (
    <p className="dvla-result" role="status">
      <span>
        <b>DVLA:</b> {describe(result)}
      </span>
      {result.mot_expiry_date && <span>MOT {result.mot_status === 'Valid' ? 'valid until' : 'expired'} {shortDate(result.mot_expiry_date)}</span>}
      <small>DVLA doesn't give the model: add it after the make.</small>
    </p>
  );
}

function describe(vehicle: Pick<DvlaVehicle, 'colour' | 'year_of_manufacture' | 'fuel_type' | 'engine_capacity'> & { make?: string | null }): string {
  const engine = vehicle.engine_capacity ? `${vehicle.engine_capacity.toLocaleString('en-GB')}cc` : null;
  return [vehicle.colour, vehicle.year_of_manufacture, vehicle.make, vehicle.fuel_type?.toLowerCase(), engine].filter(Boolean).join(' · ');
}

function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** Badge for an MOT or tax date: overdue, due within 30 days, or fine. */
export function DueDateBadge({ date, today }: { date: string; today: string }) {
  const days = daysUntil(date, today);
  if (days < 0) return <span className="status danger">{-days === 1 ? 'Expired yesterday' : `Expired ${-days} days ago`}</span>;
  if (days === 0) return <span className="status warn">Due today</span>;
  if (days <= 30) return <span className="status warn">{days === 1 ? 'Due tomorrow' : `Due in ${days} days`}</span>;
  return <span className="status">{`${days} days left`}</span>;
}

/** Vehicle page: what DVLA holds (colour, year, fuel, MOT, tax) with "Refresh from DVLA" and an MOT reminder link. */
export function DvlaPanel({ vehicle, today, canAddReminder }: { vehicle: Vehicle; today: string; canAddReminder: boolean }) {
  const enabled = useDvlaEnabled();
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => api.post<DvlaLookupResponse>(`/vehicles/${vehicle.id}/dvla`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['vehicles'] }),
  });

  if (!vehicle.dvla_checked_at) {
    if (!enabled) return null;
    return (
      <section className="dvla-panel empty" aria-label="DVLA details">
        <div>
          <h3>DVLA details</h3>
          <p>Not checked with DVLA yet. Look it up for the colour, year, fuel type and MOT and tax dates.</p>
          <FormError error={refresh.error} />
        </div>
        <button type="button" className="primary" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          {refresh.isPending ? 'Checking…' : 'Check with DVLA'}
        </button>
      </section>
    );
  }

  return (
    <section className="dvla-panel" aria-label="DVLA details">
      <dl>
        <div>
          <dt>Vehicle</dt>
          <dd>{describe(vehicle) || '-'}</dd>
        </div>
        <div>
          <dt>MOT</dt>
          <dd>
            {vehicle.mot_expiry_date ? (
              <>
                {shortDate(vehicle.mot_expiry_date)} <DueDateBadge date={vehicle.mot_expiry_date} today={today} />
              </>
            ) : (
              vehicle.mot_status ?? '-'
            )}
          </dd>
        </div>
        <div>
          <dt>Tax</dt>
          <dd>
            {vehicle.tax_due_date ? (
              <>
                {vehicle.tax_status ? `${vehicle.tax_status} until ` : ''}
                {shortDate(vehicle.tax_due_date)} {vehicle.tax_status !== 'SORN' && <DueDateBadge date={vehicle.tax_due_date} today={today} />}
              </>
            ) : (
              vehicle.tax_status ?? '-'
            )}
          </dd>
        </div>
      </dl>
      <footer>
        <small>Checked with DVLA {addedDate(vehicle.dvla_checked_at)}</small>
        <FormError error={refresh.error} />
        <span>
          {canAddReminder && vehicle.mot_expiry_date && (
            <Link className="secondary-link" to={`/reminders/new?vehicle=${vehicle.id}&type=mot&due=${vehicle.mot_expiry_date}`}>
              Add MOT reminder
            </Link>
          )}
          {enabled && (
            <button type="button" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              {refresh.isPending ? 'Checking…' : 'Refresh from DVLA'}
            </button>
          )}
        </span>
      </footer>
    </section>
  );
}
