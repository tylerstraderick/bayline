import { readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { guessJobCategory, jobCategoryFor } from '../../shared/domain';
import { closeDb, db } from '../db';
import { createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

// Job categories: suggested from the job type, stored on bookings and estimates, and backfilled for existing jobs by
// migration 013 with the same rules.

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

const SAMPLES = [
  'Full service',
  'MOT test',
  'Interim service + MOT',
  'Motor check',
  'Diagnostics',
  'Engine warning light',
  'Front brake pads',
  'Rear discs and pads',
  'Keypad repair',
  'Tracking',
  'Puncture repair',
  'Clutch replacement',
  'Catalytic converter',
  'Cat back exhaust',
  'Front shock absorbers',
  'Cambelt and water pump',
  'Air con regas',
  'Air-con regas',
  'Replace battery',
  'Headlight bulb',
  'Windscreen chip',
  'Repair',
  '',
];

describe('job categories', () => {
  it('suggests a category from the job type', () => {
    expect(guessJobCategory('Full service')).toBe('servicing');
    expect(guessJobCategory('Interim service + MOT')).toBe('mot');
    expect(guessJobCategory('Motor check')).toBeNull(); // "mot" only as a word
    expect(guessJobCategory('Engine warning light')).toBe('diagnostics');
    expect(guessJobCategory('Rear discs and pads')).toBe('brakes');
    expect(guessJobCategory('Keypad repair')).toBeNull();
    expect(guessJobCategory('Cambelt and water pump')).toBe('engine');
    expect(guessJobCategory('Air-con regas')).toBe('air_con');
    expect(guessJobCategory('Repair')).toBeNull();
    expect(jobCategoryFor(null, 'Repair')).toBe('other');
    expect(jobCategoryFor('bodywork', 'Full service')).toBe('bodywork');
  });

  it('backfills existing jobs with the same rules as the suggestions', async () => {
    const migration = readFileSync(path.join(__dirname, '../db/migrations/013_job_categories.sql'), 'utf8');
    const expression = migration.match(/set job_category =\s*(case[\s\S]*?\bend)\s*where/)?.[1];
    expect(expression).toBeTruthy();
    for (const jobType of SAMPLES) {
      const { rows } = await sql<{ category: string }>`select ${sql.raw(expression!)} as category from (select ${jobType}::text as job_type) t`.execute(db());
      expect([jobType, rows[0]!.category]).toEqual([jobType, jobCategoryFor(null, jobType)]);
    }
  });

  it('stores the chosen category on bookings and estimates, or the suggested one when none is sent', async () => {
    const owner = await createCompanyWithUser('Garage A');
    const c = await signedInClient(owner.email);
    const tech = await db().insertInto('technicians').values({ company_id: owner.companyId, name: 'Dan' }).returning('id').executeTakeFirstOrThrow();
    const slot = { technician_id: tech.id, starts_at: '2030-06-03T09:00', ends_at: '2030-06-03T10:00' };
    const newVehicle = (registration: string) => ({ vehicle_mode: 'new', registration, make_model: 'VW Golf', customer_name: 'Alex' });

    const suggested = await c.post('/api/bookings/quick', { ...slot, ...newVehicle('AA11 AAA'), job_type: 'MOT test' }).expect(201);
    const chosen = await c.post('/api/bookings/quick', { ...slot, ...newVehicle('BB22 BBB'), job_type: 'Repair', job_category: 'exhaust' }).expect(201);
    const bad = await c.post('/api/bookings/quick', { ...slot, ...newVehicle('CC33 CCC'), job_type: 'Repair', job_category: 'cats' }).expect(422);
    expect(bad.body.details.fields.job_category).toBe('Choose the kind of job.');
    const category = async (id: number) => (await db().selectFrom('bookings').select('job_category').where('id', '=', id).executeTakeFirstOrThrow()).job_category;
    expect(await category(suggested.body.id)).toBe('mot');
    expect(await category(chosen.body.id)).toBe('exhaust');

    const diary = (await c.get('/api/diary?date=2030-06-03').expect(200)).body;
    expect(diary.bookings.map((booking: { job_category: string }) => booking.job_category).sort()).toEqual(['exhaust', 'mot']);

    // Editing a booking without a category keeps it; sending one changes it.
    const edit = { ...slot, job_type: 'Exhaust and MOT', status: 'confirmed', estimate_total: 0, parts_status: 'not_required', notes: '' };
    await c.put(`/api/bookings/${chosen.body.id}`, edit).expect(200);
    expect(await category(chosen.body.id)).toBe('exhaust');
    await c.put(`/api/bookings/${chosen.body.id}`, { ...edit, job_category: 'mot' }).expect(200);
    expect(await category(chosen.body.id)).toBe('mot');
    expect((await c.get(`/api/bookings/${chosen.body.id}`).expect(200)).body.booking.job_category).toBe('mot');

    const items = [{ item_type: 'labour', description: 'Labour', quantity: 1, unit_price: 60, vat_rate: 20 }];
    const estimate = await c.post('/api/estimates', { ...newVehicle('DD44 DDD'), job_type: 'Front brake pads', items }).expect(201);
    expect(await category(estimate.body.id)).toBe('brakes');
    await c.put(`/api/estimates/${estimate.body.id}`, { job_type: 'Front pads and discs', items }).expect(200);
    expect(await category(estimate.body.id)).toBe('brakes');
    await c.put(`/api/estimates/${estimate.body.id}`, { job_type: 'Front pads and discs', job_category: 'suspension', items }).expect(200);
    const detail = (await c.get(`/api/estimates/${estimate.body.id}`).expect(200)).body;
    expect(detail.estimate.job_category).toBe('suspension');
    const list = (await c.get('/api/estimates').expect(200)).body.rows;
    expect(list.find((row: { id: number }) => row.id === estimate.body.id).job_category).toBe('suspension');
  });
});
