import { createHash } from 'node:crypto';
import type { DvlaVehicle } from '../../shared/api';
import { config } from '../config';
import { HttpError } from './http';
import { addDays, todayLocal } from './time';

// Vehicle lookups by registration through the DVLA Vehicle Enquiry Service (VES).
// https://developer-portal.driver-vehicle-licensing.api.gov.uk/apis/vehicle-enquiry-service/vehicle-enquiry-service-description.html
//
// - One API key for the whole app (DVLA issues one per company), held on the server only.
// - DVLA allows 2 requests a second per application by default, shared by every garage. Calls are spaced out
//   (one at a time, MIN_INTERVAL_MS apart), answers are cached, and each garage has its own per-minute allowance so
//   one garage can't use up everyone's quota.
// - VES returns the make but not the model, and no mileage or MOT history.
// - DVLA_TRANSPORT=fake answers from made-up data (development and tests): registrations starting "ZZ" are not
//   found, "ER19BAD" is invalid (as in DVLA's own test environment).

const MIN_INTERVAL_MS = 550;
const MAX_QUEUE_WAIT_MS = 10_000;
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const NOT_FOUND_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 2_000;
export const COMPANY_LOOKUPS_PER_MINUTE = 20;

export function dvlaEnabled(): boolean {
  const { DVLA_TRANSPORT, DVLA_API_KEY } = config();
  return DVLA_TRANSPORT === 'fake' || (DVLA_TRANSPORT === 'api' && !!DVLA_API_KEY);
}

/** DVLA's form of a registration: letters and digits only, upper case ("ab12 cde" -> "AB12CDE"). */
export function dvlaRegistration(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

// Cache and limits -------------------------------------------------------------------------------------------

const cache = new Map<string, { expires: number; vehicle: DvlaVehicle | null }>();
const companyWindows = new Map<number, number[]>();
let queue: Promise<unknown> = Promise.resolve();
let lastCallAt = 0;
let queued = 0;

/** Tests only. */
export function resetDvlaForTests(): void {
  cache.clear();
  companyWindows.clear();
  queue = Promise.resolve();
  lastCallAt = 0;
  queued = 0;
}

function takeCompanyAllowance(companyId: number) {
  const now = Date.now();
  const recent = (companyWindows.get(companyId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= COMPANY_LOOKUPS_PER_MINUTE) {
    throw new HttpError(429, 'Too many DVLA lookups in the last minute. Wait a moment and try again.');
  }
  recent.push(now);
  companyWindows.set(companyId, recent);
}

/** Runs DVLA calls one at a time, at most one per MIN_INTERVAL_MS, so the app stays under DVLA's rate limit. */
function spaced<T>(call: () => Promise<T>): Promise<T> {
  if (queued * MIN_INTERVAL_MS > MAX_QUEUE_WAIT_MS) {
    throw new HttpError(503, 'DVLA lookups are busy right now. Try again in a moment.');
  }
  queued += 1;
  const run = queue.then(async () => {
    const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCallAt = Date.now();
    try {
      return await call();
    } finally {
      queued -= 1;
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

/**
 * The DVLA record for a registration, or null if DVLA has none. Answers are cached, so looking up the same car
 * twice (in the form, then again when saving it) costs one DVLA call. Throws HttpError: 422 for an impossible
 * registration, 429 when the garage has used its allowance, 503 when DVLA isn't set up or can't be reached.
 */
export async function lookupDvla(registration: string, companyId: number): Promise<DvlaVehicle | null> {
  if (!dvlaEnabled()) throw new HttpError(503, 'Vehicle lookup is not set up yet.');
  const vrn = dvlaRegistration(registration);
  if (vrn.length < 2 || vrn.length > 8) {
    throw new HttpError(422, 'Enter a UK registration to look up.', { fields: { registration: 'Enter a UK registration to look up.' } });
  }
  const hit = cache.get(vrn);
  if (hit && hit.expires > Date.now()) return hit.vehicle;

  takeCompanyAllowance(companyId);
  const vehicle = config().DVLA_TRANSPORT === 'fake' ? fakeVehicle(vrn) : await spaced(() => callDvla(vrn));
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(vrn, { expires: Date.now() + (vehicle ? CACHE_TTL_MS : NOT_FOUND_TTL_MS), vehicle });
  return vehicle;
}

/** lookupDvla for saving a vehicle: problems mean "no DVLA details" rather than refusing the save. */
export async function tryLookupDvla(registration: string, companyId: number): Promise<DvlaVehicle | null> {
  if (!dvlaEnabled()) return null;
  try {
    return await lookupDvla(registration, companyId);
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
}

/** The vehicles columns a DVLA record fills in, stamped with when it was checked. */
export function dvlaColumns(vehicle: DvlaVehicle | null) {
  return {
    colour: vehicle?.colour ?? null,
    year_of_manufacture: vehicle?.year_of_manufacture ?? null,
    fuel_type: vehicle?.fuel_type ?? null,
    engine_capacity: vehicle?.engine_capacity ?? null,
    mot_status: vehicle?.mot_status ?? null,
    mot_expiry_date: vehicle?.mot_expiry_date ?? null,
    tax_status: vehicle?.tax_status ?? null,
    tax_due_date: vehicle?.tax_due_date ?? null,
    dvla_checked_at: vehicle ? new Date() : null,
  };
}

// DVLA API --------------------------------------------------------------------------------------------------

interface VesVehicle {
  registrationNumber?: string;
  make?: string;
  colour?: string;
  yearOfManufacture?: number;
  monthOfFirstRegistration?: string;
  fuelType?: string;
  engineCapacity?: number;
  motStatus?: string;
  motExpiryDate?: string;
  taxStatus?: string;
  taxDueDate?: string;
}

async function callDvla(vrn: string): Promise<DvlaVehicle | null> {
  const { DVLA_API_URL, DVLA_API_KEY } = config();
  let response: Response;
  try {
    response = await fetch(DVLA_API_URL, {
      method: 'POST',
      headers: { 'x-api-key': DVLA_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ registrationNumber: vrn }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.warn(`DVLA lookup failed: ${(error as Error).message}`);
    throw new HttpError(503, "DVLA couldn't be reached. Try again, or fill the details in by hand.");
  }
  if (response.status === 404) return null;
  if (response.ok) return fromVes((await response.json()) as VesVehicle, vrn);
  if (response.status === 400) {
    throw new HttpError(422, "DVLA doesn't recognise that as a registration.", { fields: { registration: 'Check the registration.' } });
  }
  if (response.status === 429) throw new HttpError(503, 'DVLA lookups are busy right now. Try again in a moment.');
  // 403 = missing/invalid key: an operator problem, so log it but don't show DVLA's message to the garage.
  console.error(`DVLA lookup returned ${response.status}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
  throw new HttpError(503, "DVLA couldn't answer just now. Try again, or fill the details in by hand.");
}

/** "VOLKSWAGEN" -> "Volkswagen", "MERCEDES-BENZ" -> "Mercedes-Benz"; short names stay as acronyms ("BMW", "MG"). */
export function displayMake(make: string): string {
  const word = (part: string) => (part.length <= 3 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
  return make
    .trim()
    .split(/\s+/)
    .map((name) => name.split('-').map(word).join('-'))
    .join(' ');
}

function fromVes(data: VesVehicle, vrn: string): DvlaVehicle {
  const isoDate = (value: string | undefined) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
  return {
    registration: data.registrationNumber ?? vrn,
    make: data.make ? displayMake(data.make) : null,
    colour: data.colour ? data.colour.charAt(0).toUpperCase() + data.colour.slice(1).toLowerCase() : null,
    year_of_manufacture: data.yearOfManufacture ?? null,
    month_of_first_registration: data.monthOfFirstRegistration ?? null,
    fuel_type: data.fuelType ? data.fuelType.charAt(0).toUpperCase() + data.fuelType.slice(1).toLowerCase() : null,
    engine_capacity: data.engineCapacity ?? null,
    mot_status: data.motStatus ?? null,
    mot_expiry_date: isoDate(data.motExpiryDate),
    tax_status: data.taxStatus ?? null,
    tax_due_date: isoDate(data.taxDueDate),
  };
}

// Fake transport ---------------------------------------------------------------------------------------------

const FAKE_MAKES = ['VOLKSWAGEN', 'FORD', 'VAUXHALL', 'BMW', 'TOYOTA', 'NISSAN', 'AUDI', 'KIA'];
const FAKE_COLOURS = ['SILVER', 'BLACK', 'WHITE', 'BLUE', 'GREY', 'RED'];
const FAKE_FUELS = ['PETROL', 'DIESEL', 'HYBRID ELECTRIC', 'ELECTRICITY'];

/** Made-up but stable answers, shaped like DVLA's. MOT dates spread from last month to next year. */
function fakeVehicle(vrn: string): DvlaVehicle | null {
  if (vrn === 'ER19BAD') throw new HttpError(422, "DVLA doesn't recognise that as a registration.", { fields: { registration: 'Check the registration.' } });
  if (vrn.startsWith('ZZ')) return null;
  const hash = createHash('sha256').update(vrn).digest();
  const today = todayLocal();
  const year = 2008 + (hash[0] % 16);
  const fuel = FAKE_FUELS[hash[3] % FAKE_FUELS.length];
  const motExpiry = addDays(today, (hash[4] % 400) - 40);
  const taxDue = addDays(today, (hash[5] % 365) - 20);
  return fromVes(
    {
      registrationNumber: vrn,
      make: FAKE_MAKES[hash[1] % FAKE_MAKES.length],
      colour: FAKE_COLOURS[hash[2] % FAKE_COLOURS.length],
      yearOfManufacture: year,
      monthOfFirstRegistration: `${year}-${String((hash[6] % 12) + 1).padStart(2, '0')}`,
      fuelType: fuel,
      engineCapacity: fuel === 'ELECTRICITY' ? 0 : 998 + (hash[7] % 10) * 100,
      motStatus: motExpiry < today ? 'Not valid' : 'Valid',
      motExpiryDate: motExpiry,
      taxStatus: taxDue < today ? 'Untaxed' : 'Taxed',
      taxDueDate: taxDue,
    },
    vrn,
  );
}
