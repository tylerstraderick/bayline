import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../db';
import { addUserToCompany, client, createCompanyWithUser, resetDatabase, signedInClient, TEST_PASSWORD } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

async function addCustomer(companyId: number, full_name = 'Alex Johnson') {
  return db().insertInto('customers').values({ company_id: companyId, full_name }).returning('id').executeTakeFirstOrThrow();
}

describe('authentication', () => {
  it('rejects API calls without a session', async () => {
    const c = await client();
    await c.get('/api/customers').expect(401);
  });

  it('requires the CSRF token on unsafe requests', async () => {
    const { email } = await createCompanyWithUser('Garage A');
    const c = await client();
    await c.agent.post('/api/auth/login').send({ email, password: TEST_PASSWORD }).expect(419);
    await c.login(email).then((response) => expect(response.status).toBe(204));
    await c.agent.post('/api/customers').send({ full_name: 'No token' }).expect(419);
    await c.agent.post('/api/customers').set('X-CSRF-Token', 'wrong').send({ full_name: 'Bad token' }).expect(419);
  });

  it('accepts password hashes created by PHP password_hash() ($2y$ prefix)', async () => {
    const { userId, email } = await createCompanyWithUser('Garage A');
    const { password_hash } = await db().selectFrom('users').select('password_hash').where('id', '=', userId).executeTakeFirstOrThrow();
    await db().updateTable('users').set({ password_hash: password_hash.replace(/^\$2[ab]\$/, '$2y$') }).where('id', '=', userId).execute();
    const c = await client();
    expect((await c.login(email)).status).toBe(204);
  });

  it('locks out after five failed attempts for 15 minutes', async () => {
    const { email } = await createCompanyWithUser('Garage A');
    const c = await client();
    for (let i = 0; i < 5; i++) expect((await c.login(email, 'wrong password')).status).toBe(401);
    expect((await c.login(email)).status).toBe(429);
  });

  it('rejects users without an active company', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    await db().updateTable('companies').set({ is_active: false }).where('id', '=', companyId).execute();
    const c = await client();
    expect((await c.login(email)).status).toBe(403);
  });
});

describe('tenant isolation', () => {
  it('never exposes or modifies another company’s records', async () => {
    const a = await createCompanyWithUser('Garage A');
    const b = await createCompanyWithUser('Garage B');
    const customerOfA = await addCustomer(a.companyId);
    const asB = await signedInClient(b.email);

    await asB.get(`/api/customers/${customerOfA.id}`).expect(404);
    await asB.put(`/api/customers/${customerOfA.id}`, { full_name: 'Hijacked' }).expect(404);
    const list = await asB.get('/api/customers').expect(200);
    expect(list.body.rows).toEqual([]);

    // Vehicles cannot be attached to another company's customer either.
    await asB.post('/api/vehicles', { customer_id: customerOfA.id, registration: 'AB12 CDE', make_model: 'VW Golf' }).expect(422);

    const unchanged = await db().selectFrom('customers').select('full_name').where('id', '=', customerOfA.id).executeTakeFirstOrThrow();
    expect(unchanged.full_name).toBe('Alex Johnson');
  });

  it('allows the same registration in different companies but not twice in one', async () => {
    const a = await createCompanyWithUser('Garage A');
    const b = await createCompanyWithUser('Garage B');
    const asA = await signedInClient(a.email);
    const asB = await signedInClient(b.email);
    const customerA = await addCustomer(a.companyId);
    const customerB = await addCustomer(b.companyId);

    await asA.post('/api/vehicles', { customer_id: customerA.id, registration: 'ab12 cde', make_model: 'VW Golf' }).expect(201);
    await asB.post('/api/vehicles', { customer_id: customerB.id, registration: 'AB12 CDE', make_model: 'VW Golf' }).expect(201);
    const duplicate = await asA.post('/api/vehicles', { customer_id: customerA.id, registration: 'AB12 CDE', make_model: 'Audi' }).expect(409);
    expect(duplicate.body.details.fields.registration).toBeTruthy();
  });
});

describe('roles', () => {
  it('only owners can delete records', async () => {
    const { companyId } = await createCompanyWithUser('Garage A');
    const manager = await addUserToCompany(companyId, 'manager');
    const customer = await addCustomer(companyId);
    const asManager = await signedInClient(manager.email);
    await asManager.delete(`/api/customers/${customer.id}`).expect(403);
  });

  it('explains when a record cannot be deleted because of workshop history', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    const asOwner = await signedInClient(email);
    const tech = await db().insertInto('technicians').values({ company_id: companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const created = await asOwner
      .post('/api/bookings/quick', {
        vehicle_mode: 'new', customer_name: 'Alex',
        registration: 'AB12 CDE',
        make_model: 'VW Golf',
        job_type: 'MOT test',
        technician_id: tech.id,
        starts_at: '2026-10-01T09:00',
        ends_at: '2026-10-01T10:00',
      })
      .expect(201);
    const booking = await db().selectFrom('bookings').select('customer_id').where('id', '=', created.body.id).executeTakeFirstOrThrow();
    const response = await asOwner.delete(`/api/customers/${booking.customer_id}`).expect(409);
    expect(response.body.error).toMatch(/linked to existing workshop history/);

    const free = await addCustomer(companyId, 'No history');
    await asOwner.delete(`/api/customers/${free.id}`).expect(204);
  });
});

describe('bookings', () => {
  it('books a new vehicle, then the same vehicle again by id, storing wall-clock times', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    const c = await signedInClient(email);
    const tech = await db().insertInto('technicians').values({ company_id: companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const slot = { job_type: 'MOT test', technician_id: tech.id, starts_at: '2026-03-29T09:00', ends_at: '2026-03-29T10:30' };
    await c
      .post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'ab12 cde', make_model: 'VW Golf', mileage: '42000', customer_name: 'Alex', customer_phone: '07700 900123' })
      .expect(201);
    const vehicle = await db().selectFrom('vehicles').select(['id', 'registration', 'mileage']).where('company_id', '=', companyId).executeTakeFirstOrThrow();
    expect(vehicle).toMatchObject({ registration: 'AB12 CDE', mileage: 42000 });
    const customer = await db().selectFrom('customers').select(['full_name', 'phone']).where('company_id', '=', companyId).executeTakeFirstOrThrow();
    expect(customer).toEqual({ full_name: 'Alex', phone: '07700 900123' });

    await c
      .post('/api/bookings/quick', { ...slot, vehicle_mode: 'existing', vehicle_id: vehicle.id, starts_at: '2026-03-29T11:00', ends_at: '2026-03-29T12:00' })
      .expect(201);
    const vehicles = await db().selectFrom('vehicles').select('id').where('company_id', '=', companyId).execute();
    expect(vehicles).toHaveLength(1);

    // 29 March 2026 is the UK clock change: times must come back exactly as entered.
    const diary = await c.get('/api/diary?date=2026-03-29').expect(200);
    expect(diary.body.bookings.map((b: { starts_at: string }) => b.starts_at)).toEqual(['2026-03-29 09:00:00', '2026-03-29 11:00:00']);
    expect(diary.body.technicians[0].booked_hours).toBe(2.5);
  });

  it('refuses a "new" vehicle whose registration is already on file (ignoring spaces), pointing at the existing one', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    const c = await signedInClient(email);
    const tech = await db().insertInto('technicians').values({ company_id: companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const slot = { job_type: 'MOT test', technician_id: tech.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00' };
    await c.post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'AB12 CDE', make_model: 'VW Golf', customer_name: 'Alex' }).expect(201);
    const existing = await db().selectFrom('vehicles').select('id').executeTakeFirstOrThrow();

    const duplicate = await c
      .post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'ab12cde', make_model: 'VW Golf', customer_name: 'Someone else' })
      .expect(409);
    expect(duplicate.body.details).toMatchObject({ vehicleId: existing.id, fields: { registration: 'Already registered to Alex.' } });
    expect(await db().selectFrom('customers').select('id').execute()).toHaveLength(1);

    // The vehicle form uses the same space-insensitive check.
    const customer = await db().selectFrom('customers').select('id').executeTakeFirstOrThrow();
    await c.post('/api/vehicles', { customer_id: customer.id, registration: 'AB 12CDE', make_model: 'Audi' }).expect(409);
  });

  it('registers a new vehicle for an existing customer, and checks the customer belongs to the company', async () => {
    const a = await createCompanyWithUser('Garage A');
    const b = await createCompanyWithUser('Garage B');
    const c = await signedInClient(a.email);
    const tech = await db().insertInto('technicians').values({ company_id: a.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const mine = await addCustomer(a.companyId, 'Priya Shah');
    const theirs = await addCustomer(b.companyId, 'Not yours');
    const slot = { job_type: 'Service', technician_id: tech.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00' };

    await c.post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'PS21 NEW', make_model: 'Ford Fiesta', customer_id: mine.id }).expect(201);
    const vehicle = await db().selectFrom('vehicles').select('customer_id').where('registration', '=', 'PS21 NEW').executeTakeFirstOrThrow();
    expect(vehicle.customer_id).toBe(mine.id);

    await c.post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'XX11 XXX', make_model: 'Kia', customer_id: theirs.id }).expect(422);
    await c.post('/api/bookings/quick', { ...slot, vehicle_mode: 'new', registration: 'XX11 XXX', make_model: 'Kia' }).expect(422); // no owner
  });

  it("can't book another company's vehicle, and finds vehicles and customers by partial details", async () => {
    const a = await createCompanyWithUser('Garage A');
    const b = await createCompanyWithUser('Garage B');
    const asA = await signedInClient(a.email);
    const asB = await signedInClient(b.email);
    const techA = await db().insertInto('technicians').values({ company_id: a.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const techB = await db().insertInto('technicians').values({ company_id: b.companyId, name: 'Sam' }).returning('id').executeTakeFirstOrThrow();
    await asA
      .post('/api/bookings/quick', {
        job_type: 'Service', technician_id: techA.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00',
        vehicle_mode: 'new', registration: 'AB12 CDE', make_model: 'VW Golf', customer_name: 'Alex Johnson', customer_phone: '07700 900123',
      })
      .expect(201);
    const vehicle = await db().selectFrom('vehicles').select('id').executeTakeFirstOrThrow();

    for (const q of ['ab12c', 'AB12 CDE', 'golf', 'johnson', '900123']) {
      const found = (await asA.get(`/api/vehicles/lookup?q=${encodeURIComponent(q)}`).expect(200)).body.rows;
      expect(found.map((row: { id: number }) => row.id)).toEqual([vehicle.id]);
    }
    expect((await asA.get('/api/customers/lookup?q=alex').expect(200)).body.rows).toEqual([
      expect.objectContaining({ full_name: 'Alex Johnson', vehicles: 1 }),
    ]);
    expect((await asA.get('/api/vehicles/lookup?q=%25').expect(200)).body.rows).toEqual([]); // wildcards are literal

    expect((await asB.get('/api/vehicles/lookup?q=ab12').expect(200)).body.rows).toEqual([]);
    expect((await asB.get('/api/customers/lookup?q=alex').expect(200)).body.rows).toEqual([]);
    await asB
      .post('/api/bookings/quick', { job_type: 'Service', technician_id: techB.id, starts_at: '2026-10-01T09:00', ends_at: '2026-10-01T10:00', vehicle_mode: 'existing', vehicle_id: vehicle.id })
      .expect(422);
  });

  it('validates that a booking ends after it starts', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    const c = await signedInClient(email);
    const tech = await db().insertInto('technicians').values({ company_id: companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const response = await c
      .post('/api/bookings/quick', {
        vehicle_mode: 'new', customer_name: 'Alex',
        registration: 'AB12 CDE',
        make_model: 'VW Golf',
        job_type: 'MOT test',
        technician_id: tech.id,
        starts_at: '2026-10-01T11:00',
        ends_at: '2026-10-01T10:00',
      })
      .expect(422);
    expect(response.body.details.fields.ends_at).toBeTruthy();
  });

  it('enforces the plan vehicle limit', async () => {
    const { companyId, email } = await createCompanyWithUser('Garage A');
    await db().updateTable('company_subscriptions').set({ status: 'past_due' }).where('company_id', '=', companyId).execute();
    const c = await signedInClient(email);
    const customer = await addCustomer(companyId);
    const response = await c.post('/api/vehicles', { customer_id: customer.id, registration: 'AB12 CDE', make_model: 'VW Golf' }).expect(402);
    expect(response.body.error).toMatch(/subscription is not active/);
  });
});
