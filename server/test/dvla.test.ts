import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { COMPANY_LOOKUPS_PER_MINUTE, displayMake, resetDvlaForTests } from '../lib/dvla';
import { createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// DVLA Vehicle Enquiry Service lookups (server/lib/dvla.ts). Tests run with DVLA_TRANSPORT=fake; the "api" tests
// mock fetch.

beforeEach(async () => {
  await resetDatabase();
  resetDvlaForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
});

async function setup() {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const customer = await db().insertInto('customers').values({ company_id: owner.companyId, full_name: 'Alex Johnson' }).returning('id').executeTakeFirstOrThrow();
  return { ...owner, c, customerId: customer.id };
}

async function withTransport<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetConfigForTests();
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfigForTests();
  }
}

const dvlaColumns = (id: number) =>
  db()
    .selectFrom('vehicles')
    .select(['colour', 'year_of_manufacture', 'fuel_type', 'mot_expiry_date', 'tax_due_date', 'dvla_checked_at'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe('DVLA lookup (fake transport)', () => {
  it('is advertised to the client and answers lookups', async () => {
    const { c } = await setup();
    expect((await c.get('/api/auth/session').expect(200)).body.features).toMatchObject({ dvla: true });

    const found = (await c.get('/api/vehicles/dvla?registration=ab12 cde').expect(200)).body.vehicle;
    expect(found).toMatchObject({ registration: 'AB12CDE' });
    expect(found.make).toBeTruthy();
    expect(found.mot_expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Stable answers for the same registration.
    expect((await c.get('/api/vehicles/dvla?registration=AB12CDE').expect(200)).body.vehicle).toEqual(found);

    expect((await c.get('/api/vehicles/dvla?registration=ZZ99ZZZ').expect(200)).body.vehicle).toBeNull();
    await c.get('/api/vehicles/dvla?registration=ER19BAD').expect(422);
    await c.get('/api/vehicles/dvla?registration=A').expect(422);
  });

  it('saves DVLA details with a new vehicle only when the form looked it up', async () => {
    const { c, customerId } = await setup();
    const looked = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'AB12 CDE', make_model: 'Volkswagen Golf', dvla_lookup: 'true' }).expect(201)).body.id;
    const details = await dvlaColumns(looked);
    expect(details.colour).toBeTruthy();
    expect(details.mot_expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(details.dvla_checked_at).toBeInstanceOf(Date);

    const plain = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'CD34 EFG', make_model: 'Ford Focus' }).expect(201)).body.id;
    expect(await dvlaColumns(plain)).toEqual({ colour: null, year_of_manufacture: null, fuel_type: null, mot_expiry_date: null, tax_due_date: null, dvla_checked_at: null });

    // Not found at DVLA: the vehicle is still saved, without details.
    const unknown = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'ZZ12 ZZZ', make_model: 'Kit car', dvla_lookup: true }).expect(201)).body.id;
    expect((await dvlaColumns(unknown)).dvla_checked_at).toBeNull();

    const detail = (await c.get(`/api/vehicles/${looked}`).expect(200)).body;
    expect(detail.vehicle).toMatchObject({ colour: details.colour, mot_expiry_date: details.mot_expiry_date });
    expect(detail.vehicle.dvla_checked_at).toMatch(/T/);
    expect(detail.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const list = (await c.get('/api/vehicles').expect(200)).body.rows;
    expect(list.find((row: { id: number }) => row.id === looked).mot_expiry_date).toBe(details.mot_expiry_date);
  });

  it('saves DVLA details for new vehicles from quick bookings and new estimates', async () => {
    const owner = await setup();
    const { c } = owner;
    const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const booking = (
      await c
        .post('/api/bookings/quick', {
          vehicle_mode: 'new', customer_name: 'Sam', registration: 'AB12 CDE', make_model: 'VW Golf', dvla_lookup: true,
          job_type: 'MOT test', technician_id: tech.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00',
        })
        .expect(201)
    ).body.id;
    const fromBooking = await db().selectFrom('bookings').select('vehicle_id').where('id', '=', booking).executeTakeFirstOrThrow();
    expect((await dvlaColumns(fromBooking.vehicle_id)).dvla_checked_at).toBeInstanceOf(Date);

    const estimate = (
      await c
        .post('/api/estimates', {
          vehicle_mode: 'new', customer_name: 'Sam', registration: 'EF56 GHI', make_model: 'Ford', dvla_lookup: 'true',
          job_type: 'Service', notes: '', items: [{ item_type: 'labour', description: 'Service', quantity: 1, unit_price: 100, vat_rate: 20 }],
        })
        .expect(201)
    ).body.id;
    const fromEstimate = await db().selectFrom('bookings').select('vehicle_id').where('id', '=', estimate).executeTakeFirstOrThrow();
    expect((await dvlaColumns(fromEstimate.vehicle_id)).colour).toBeTruthy();
  });

  it('refreshes from the vehicle page, and drops details when the registration is corrected', async () => {
    const { c, customerId } = await setup();
    const id = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'AB12 CDE', make_model: 'VW Golf' }).expect(201)).body.id;

    const refreshed = (await c.post(`/api/vehicles/${id}/dvla`).expect(200)).body.vehicle;
    expect((await dvlaColumns(id)).mot_expiry_date).toBe(refreshed.mot_expiry_date);

    // Same registration with different spacing keeps the details.
    await c.put(`/api/vehicles/${id}`, { customer_id: customerId, registration: 'AB12CDE', make_model: 'VW Golf GTI' }).expect(200);
    expect((await dvlaColumns(id)).dvla_checked_at).toBeInstanceOf(Date);
    // A different registration drops them...
    await c.put(`/api/vehicles/${id}`, { customer_id: customerId, registration: 'AB12 CDF', make_model: 'VW Golf GTI' }).expect(200);
    expect((await dvlaColumns(id)).dvla_checked_at).toBeNull();
    // ...unless the form looked the new one up.
    await c.put(`/api/vehicles/${id}`, { customer_id: customerId, registration: 'AB12 CDG', make_model: 'VW Golf GTI', dvla_lookup: 'true' }).expect(200);
    expect((await dvlaColumns(id)).dvla_checked_at).toBeInstanceOf(Date);

    const ghost = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'ZZ00 ZZZ', make_model: 'Unknown' }).expect(201)).body.id;
    await c.post(`/api/vehicles/${ghost}/dvla`).expect(404);
  });

  it("can't refresh another garage's vehicle", async () => {
    const { c, customerId } = await setup();
    const id = (await c.post('/api/vehicles', { customer_id: customerId, registration: 'AB12 CDE', make_model: 'VW Golf' }).expect(201)).body.id;
    const other = await createCompanyWithUser('Garage B');
    const otherClient = await signedInClient(other.email);
    await otherClient.post(`/api/vehicles/${id}/dvla`).expect(404);
    expect((await dvlaColumns(id)).dvla_checked_at).toBeNull();
  });

  it("limits each garage's lookups per minute, but cached answers don't count", async () => {
    const { c } = await setup();
    for (let i = 0; i < COMPANY_LOOKUPS_PER_MINUTE; i += 1) {
      await c.get(`/api/vehicles/dvla?registration=AB${String(i).padStart(2, '0')}CDE`).expect(200);
    }
    await c.get('/api/vehicles/dvla?registration=AB99XYZ').expect(429);
    await c.get('/api/vehicles/dvla?registration=AB00CDE').expect(200);

    const other = await createCompanyWithUser('Garage B');
    await (await signedInClient(other.email)).get('/api/vehicles/dvla?registration=AB99XYZ').expect(200);
  });

  it('is hidden and refused when DVLA is not set up', async () => {
    const { c } = await setup();
    await withTransport({ DVLA_TRANSPORT: 'none' }, async () => {
      expect((await c.get('/api/auth/session').expect(200)).body.features).toMatchObject({ dvla: false });
      await c.get('/api/vehicles/dvla?registration=AB12CDE').expect(503);
    });
    // "api" without a key counts as not set up.
    await withTransport({ DVLA_TRANSPORT: 'api', DVLA_API_KEY: '' }, async () => {
      expect((await c.get('/api/auth/session').expect(200)).body.features).toMatchObject({ dvla: false });
    });
  });
});

describe('DVLA lookup (api transport)', () => {
  const API = { DVLA_TRANSPORT: 'api', DVLA_API_KEY: 'test-ves-key', DVLA_API_URL: 'https://uat.example.test/vehicle-enquiry/v1/vehicles' };

  it('calls VES with the key and tidies up the answer', async () => {
    const { c } = await setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          registrationNumber: 'AB12CDE',
          make: 'LAND ROVER',
          colour: 'BLUE',
          yearOfManufacture: 2019,
          monthOfFirstRegistration: '2019-03',
          fuelType: 'DIESEL',
          engineCapacity: 1997,
          motStatus: 'Valid',
          motExpiryDate: '2027-03-14',
          taxStatus: 'Taxed',
          taxDueDate: '2027-04-01',
        }),
        { status: 200 },
      ),
    );
    await withTransport(API, async () => {
      const { vehicle } = (await c.get('/api/vehicles/dvla?registration=ab12 cde').expect(200)).body;
      expect(vehicle).toEqual({
        registration: 'AB12CDE',
        make: 'Land Rover',
        colour: 'Blue',
        year_of_manufacture: 2019,
        month_of_first_registration: '2019-03',
        fuel_type: 'Diesel',
        engine_capacity: 1997,
        mot_status: 'Valid',
        mot_expiry_date: '2027-03-14',
        tax_status: 'Taxed',
        tax_due_date: '2027-04-01',
      });
      // Cached: a second lookup doesn't call DVLA.
      await c.get('/api/vehicles/dvla?registration=AB12CDE').expect(200);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(API.DVLA_API_URL);
    expect(init!.method).toBe('POST');
    expect((init!.headers as Record<string, string>)['x-api-key']).toBe('test-ves-key');
    expect(JSON.parse(init!.body as string)).toEqual({ registrationNumber: 'AB12CDE' });
  });

  it('maps DVLA errors to messages the garage can act on', async () => {
    const { c } = await setup();
    const error = (status: number) => new Response(JSON.stringify({ errors: [{ status: String(status), code: '105', title: 'x' }] }), { status });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(error(404))
      .mockResolvedValueOnce(error(400))
      .mockResolvedValueOnce(error(403))
      .mockResolvedValueOnce(error(429))
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withTransport(API, async () => {
      expect((await c.get('/api/vehicles/dvla?registration=AA11AAA').expect(200)).body.vehicle).toBeNull();
      await c.get('/api/vehicles/dvla?registration=BB22BBB').expect(422);
      const forbidden = await c.get('/api/vehicles/dvla?registration=CC33CCC').expect(503);
      expect(forbidden.body.error).not.toMatch(/key/i);
      await c.get('/api/vehicles/dvla?registration=DD44DDD').expect(503);
      await c.get('/api/vehicles/dvla?registration=EE55EEE').expect(503);
    });
  });

  it('tidies make names', () => {
    expect(displayMake('VOLKSWAGEN')).toBe('Volkswagen');
    expect(displayMake('BMW')).toBe('BMW');
    expect(displayMake('MERCEDES-BENZ')).toBe('Mercedes-Benz');
    expect(displayMake('LAND ROVER')).toBe('Land Rover');
  });
});
