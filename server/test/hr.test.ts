import { createCipheriv } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config, resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { absenceCost, holidayYearBounds } from '../lib/hr';
import { hrDecrypt, hrEncrypt } from '../lib/hr-crypto';
import { addDays, todayLocal } from '../lib/time';
import { isoWeekday, normaliseNiNumber } from '../../shared/domain';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closeDb();
});

const TEST_KEY = process.env.HR_ENCRYPTION_KEY;
/** Run with a different HR_ENCRYPTION_KEY, restoring the test key afterwards. */
function withKey(key: string, run: () => void) {
  process.env.HR_ENCRYPTION_KEY = key;
  resetConfigForTests();
  try {
    run();
  } finally {
    process.env.HR_ENCRYPTION_KEY = TEST_KEY;
    resetConfigForTests();
  }
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const nextMonday = () => addDays(todayLocal(), 8 - isoWeekday(todayLocal()));

const employee = (overrides: Record<string, unknown> = {}) => ({
  name: 'Dan Fisher',
  employment_status: 'active',
  work_pattern: 'fixed',
  daily_hours: 8,
  holiday_entitlement: 28,
  colour: 'green',
  is_active: true,
  ...overrides,
});

async function setup(name = 'Garage A') {
  const owner = await createCompanyWithUser(name);
  const c = await signedInClient(owner.email);
  return { ...owner, c };
}

describe('HR encryption (byte-compatible with PHP hr_encrypt/hr_decrypt)', () => {
  it('decrypts the PHP layout base64(iv ‖ tag ‖ ciphertext), checked against a published AES-256-GCM vector', () => {
    // McGrew & Viega GCM test case 14: zero key, zero IV, 16 zero bytes of plaintext.
    const iv = Buffer.alloc(12);
    const tag = Buffer.from('d0d1c8a799996bf0265b98b5d48ab919', 'hex');
    const ciphertext = Buffer.from('cea7403d4d606b6e074ec5d3baf39d18', 'hex');
    withKey(Buffer.alloc(32).toString('base64'), () => {
      expect(hrDecrypt(Buffer.concat([iv, tag, ciphertext]).toString('base64'))).toBe('\0'.repeat(16));
      // Our own output uses the same layout: 12-byte IV, 16-byte tag, then the ciphertext.
      const stored = Buffer.from(hrEncrypt(' QQ123456C '), 'base64');
      expect(stored.length).toBe(12 + 16 + 9);
      const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32), stored.subarray(0, 12));
      expect(Buffer.concat([cipher.update('QQ123456C'), cipher.final()]).equals(stored.subarray(28))).toBe(true);
      expect(cipher.getAuthTag().equals(stored.subarray(12, 28))).toBe(true);
    });
  });

  it('round-trips, and fails closed with a wrong or missing key', () => {
    const stored = hrEncrypt('AB123456C');
    expect(hrDecrypt(stored)).toBe('AB123456C');
    withKey(Buffer.alloc(32, 7).toString('base64'), () => expect(hrDecrypt(stored)).toBeNull());
    withKey('', () => {
      expect(hrDecrypt(stored)).toBeNull();
      expect(() => hrEncrypt('AB123456C')).toThrow(/HR_ENCRYPTION_KEY/);
    });
    withKey('not base64 at all!', () => expect(() => hrEncrypt('AB123456C')).toThrow(/HR_ENCRYPTION_KEY/));
  });

  it('validates NI numbers', () => {
    expect(normaliseNiNumber('ab 12 34 56 c')).toBe('AB123456C');
    expect(normaliseNiNumber('JK123456D')).toBe('JK123456D');
    // QQ 12 34 56 C is HMRC's sample number and deliberately not a real prefix.
    for (const bad of ['QQ123456C', 'AB123456E', 'DA123456A', 'GB123456A', 'AO123456A', 'AB12345C', '']) expect(normaliseNiNumber(bad)).toBeNull();
  });
});

describe('HR calculations', () => {
  it('holiday years follow the company start date, clamping days past the end of the month', () => {
    const april6 = { holiday_year_start_month: 4, holiday_year_start_day: 6 };
    expect(holidayYearBounds(april6, '2026-04-05')).toEqual({ start: '2025-04-06', end: '2026-04-05' });
    expect(holidayYearBounds(april6, '2026-04-06')).toEqual({ start: '2026-04-06', end: '2027-04-05' });
    expect(holidayYearBounds({ holiday_year_start_month: 2, holiday_year_start_day: 31 }, '2026-03-10')).toEqual({ start: '2026-02-28', end: '2027-02-27' });
  });

  it('counts the days a person would have worked', () => {
    const fixed = { work_pattern: 'fixed' as const, daily_hours: 8, fixed: new Map([[1, 8], [2, 8], [3, 8], [4, 8], [5, 7.5]]) };
    // Friday 8 Jan 2027 to Monday 11 Jan 2027.
    expect(absenceCost(fixed, '2027-01-08', '2027-01-11')).toEqual({ days: 2, hours: 15.5 });
    const partTime = { ...fixed, fixed: new Map([[2, 6], [4, 6]]) };
    expect(absenceCost(partTime, '2027-01-04', '2027-01-10')).toEqual({ days: 2, hours: 12 });
    const rota = { work_pattern: 'rota' as const, daily_hours: 7, fixed: new Map() };
    expect(absenceCost(rota, '2027-01-04', '2027-01-10')).toEqual({ days: 5, hours: 35 });
  });
});

describe('employees', () => {
  it('onboards with the default checklist and working hours, and keeps the NI number encrypted', async () => {
    const { c, companyId } = await setup();
    await c.post('/api/team', employee({ ni_number: 'AB 12 34 56 E' })).expect(422);
    const { id } = (await c.post('/api/team', employee({ ni_number: 'ab 12 34 56 c', payroll_number: 'P-7' })).expect(201)).body;

    const stored = await db().selectFrom('technicians').select('ni_number_encrypted').where('id', '=', id).executeTakeFirstOrThrow();
    expect(stored.ni_number_encrypted).not.toContain('AB');
    expect(hrDecrypt(stored.ni_number_encrypted)).toBe('AB123456C');

    const record = (await c.get(`/api/team/${id}`).expect(200)).body;
    expect(record.employee).toMatchObject({ name: 'Dan Fisher', colour: 'green', is_active: true });
    expect(record.hr.ni).toEqual({ recorded: true, last_two: '6C' });
    expect(JSON.stringify(record)).not.toContain('123456');
    expect(record.hr.tasks).toHaveLength(7);
    expect(record.hr.fixed_hours).toEqual([1, 2, 3, 4, 5].map((weekday) => ({ weekday, starts_at: '08:30', ends_at: '17:00', break_minutes: 30 })));

    const ni = await c.get(`/api/team/${id}/ni`).expect(200);
    expect(ni.body.ni_number).toBe('AB 12 34 56 C');
    expect(ni.headers['cache-control']).toBe('no-store');
    const viewed = await db().selectFrom('audit_log').select('action').where('company_id', '=', companyId).where('action', '=', 'employee.ni.viewed').execute();
    expect(viewed).toHaveLength(1);

    // A blank NI number on edit keeps the saved one; leavers come out of the diary; working hours are replaced.
    await c
      .put(`/api/team/${id}`, employee({ ni_number: '', employment_status: 'leaver', fixed_hours: [{ weekday: 2, starts_at: '09:00', ends_at: '15:00', break_minutes: 0 }] }))
      .expect(200);
    const edited = (await c.get(`/api/team/${id}`)).body;
    expect(edited.employee).toMatchObject({ employment_status: 'leaver', is_active: false });
    expect(edited.hr.ni.recorded).toBe(true);
    expect(edited.hr.fixed_hours).toEqual([{ weekday: 2, starts_at: '09:00', ends_at: '15:00', break_minutes: 0 }]);
    await c.put(`/api/team/${id}`, employee({ fixed_hours: [{ weekday: 1, starts_at: '17:00', ends_at: '09:00', break_minutes: 0 }] })).expect(422);
  });

  it('enforces the plan technician limit when adding or reactivating', async () => {
    const { c } = await setup(); // Starter plan: 3 technicians
    for (const name of ['A', 'B', 'C']) await c.post('/api/team', employee({ name })).expect(201);
    await c.post('/api/team', employee({ name: 'D' })).expect(402);
    const { id } = (await c.post('/api/team', employee({ name: 'D', is_active: false })).expect(201)).body;
    await c.put(`/api/team/${id}`, employee({ name: 'D', is_active: true })).expect(402);
  });

  it('only deletes employees without workshop history, and removes their files', async () => {
    const { c, companyId } = await setup();
    const { id } = (await c.post('/api/team', employee()).expect(201)).body;
    const doc = (await c.upload(`/api/team/${id}/documents`, 'document', PDF, 'contract.pdf', 'application/pdf', { document_type: 'Employment contract' }).expect(201)).body;
    const { stored_name } = await db().selectFrom('employee_documents').select('stored_name').where('id', '=', doc.id).executeTakeFirstOrThrow();
    const file = path.join(config().STORAGE_DIR, 'hr-documents', stored_name);
    expect(existsSync(file)).toBe(true);

    const customer = await db().insertInto('customers').values({ company_id: companyId, full_name: 'Alex' }).returning('id').executeTakeFirstOrThrow();
    const vehicle = await db()
      .insertInto('vehicles')
      .values({ company_id: companyId, customer_id: customer.id, registration: 'AB12 CDE', make_model: 'Golf' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const booking = await db()
      .insertInto('bookings')
      .values({ company_id: companyId, customer_id: customer.id, vehicle_id: vehicle.id, technician_id: id, job_type: 'MOT', starts_at: '2026-01-05 09:00:00', ends_at: '2026-01-05 10:00:00' })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await c.delete(`/api/team/${id}`).expect(409)).body.error).toMatch(/Mark them as a leaver/);

    await db().deleteFrom('bookings').where('id', '=', booking.id).execute();
    await c.delete(`/api/team/${id}`).expect(204);
    expect(existsSync(file)).toBe(false);
  });

  it('keeps HR details to owners and managers', async () => {
    const { c, companyId } = await setup();
    const { id } = (await c.post('/api/team', employee({ ni_number: 'AB123456C', home_address: '1 High Street' })).expect(201)).body;
    const doc = (await c.upload(`/api/team/${id}/documents`, 'document', PDF, 'contract.pdf', 'application/pdf', { document_type: 'Employment contract' }).expect(201)).body;

    const tech = await signedInClient((await addUserToCompany(companyId, 'technician')).email);
    const list = (await tech.get('/api/team').expect(200)).body;
    expect(list.canManage).toBe(false);
    expect(list.rows[0]).toMatchObject({ name: 'Dan Fisher', onboarding_open: null, training_alerts: null });
    const record = (await tech.get(`/api/team/${id}`).expect(200)).body;
    expect(record.hr).toBeNull();
    expect(JSON.stringify(record)).not.toContain('High Street');
    await tech.get(`/api/team/${id}/ni`).expect(403);
    await tech.get(`/api/team/${id}/documents/${doc.id}`).expect(403);
    await tech.post('/api/team', employee()).expect(403);
    await tech.post(`/api/team/${id}/training`, { course_name: 'x' }).expect(403);

    const manager = await signedInClient((await addUserToCompany(companyId, 'manager')).email);
    await manager.get(`/api/team/${id}/ni`).expect(200);
    await manager.delete(`/api/team/${id}`).expect(403); // owner only, as in PHP
  });

  it('isolates companies', async () => {
    const a = await setup('Garage A');
    const b = await setup('Garage B');
    const { id } = (await a.c.post('/api/team', employee()).expect(201)).body;
    const taskId = (await a.c.get(`/api/team/${id}`)).body.hr.tasks[0].id;
    const { id: bId } = (await b.c.post('/api/team', employee({ name: 'Bea' })).expect(201)).body;

    await b.c.get(`/api/team/${id}`).expect(404);
    await b.c.put(`/api/team/${id}`, employee()).expect(404);
    await b.c.get(`/api/team/${id}/ni`).expect(404);
    await b.c.delete(`/api/team/${id}`).expect(404);
    await b.c.post(`/api/team/${id}/documents`).expect(404);
    // A task from company A through company B's own employee.
    await b.c.post(`/api/team/${bId}/tasks/${taskId}/toggle`).expect(404);
    await b.c.post('/api/absences', { technician_id: id, absence_type: 'holiday', starts_on: '2027-01-04', ends_on: '2027-01-05' }).expect(422);
    await b.c.post('/api/rota/shifts', { technician_id: id, shift_date: '2027-01-04', starts_at: '09:00', ends_at: '17:00', break_minutes: 30 }).expect(422);
    expect((await b.c.get('/api/team')).body.rows.map((row: { id: number }) => row.id)).toEqual([bId]);
  });
});

describe('onboarding, training and documents', () => {
  it('ticks off tasks, tracks training expiry and serves documents', async () => {
    const { c, companyId } = await setup();
    const { id } = (await c.post('/api/team', employee()).expect(201)).body;
    const [task] = (await c.get(`/api/team/${id}`)).body.hr.tasks;
    await c.post(`/api/team/${id}/tasks/${task.id}/toggle`).expect(200);
    await c.post(`/api/team/${id}/tasks`, { task_name: 'Uniform issued' }).expect(201);
    let record = (await c.get(`/api/team/${id}`)).body;
    expect(record.hr.tasks[0]).toMatchObject({ completed_by: 'Garage A User' });
    expect(record.hr.tasks).toHaveLength(8);
    expect((await c.get('/api/team')).body.rows[0].onboarding_open).toBe(7);

    const today = todayLocal();
    await c.post(`/api/team/${id}/training`, { course_name: 'IMI EV Level 2', completed_on: '2024-01-01', expires_on: addDays(today, 20) }).expect(201);
    await c.post(`/api/team/${id}/training`, { course_name: 'MOT tester', expires_on: addDays(today, 400) }).expect(201);
    await c.post(`/api/team/${id}/training`, { course_name: 'x', completed_on: '2026-05-01', expires_on: '2026-04-01' }).expect(422);
    record = (await c.get(`/api/team/${id}`)).body;
    expect(record.hr.training.map((t: { course_name: string; state: string }) => [t.course_name, t.state])).toEqual([
      ['IMI EV Level 2', 'expiring'],
      ['MOT tester', 'current'],
    ]);
    expect((await c.get('/api/team')).body.rows[0].training_alerts).toBe(1);
    // Renewing (a newer record for the same course) clears the alert.
    await c.post(`/api/team/${id}/training`, { course_name: 'imi ev level 2', expires_on: addDays(today, 800) }).expect(201);
    expect((await c.get('/api/team')).body.rows[0].training_alerts).toBe(0);

    await c.upload(`/api/team/${id}/documents`, 'document', Buffer.from('MZ not a pdf'), 'evil.pdf', 'application/pdf', { document_type: 'Other' }).expect(422);
    await c.upload(`/api/team/${id}/documents`, 'document', PDF, 'a.pdf', 'application/pdf', { document_type: 'Passport scan' }).expect(422);
    const doc = (await c.upload(`/api/team/${id}/documents`, 'document', PDF, 'Right to work – Dan.pdf', 'application/pdf', { document_type: 'Right to work' }).expect(201)).body;
    const download = await c.get(`/api/team/${id}/documents/${doc.id}`).expect(200);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['cache-control']).toBe('private, no-store');
    expect(download.headers['content-disposition']).toContain("filename*=UTF-8''Right%20to%20work%20%E2%80%93%20Dan.pdf");
    expect(Buffer.from(download.body).equals(PDF)).toBe(true);
    const views = await db().selectFrom('audit_log').select('action').where('company_id', '=', companyId).where('action', '=', 'employee.document.viewed').execute();
    expect(views).toHaveLength(1);
    await c.delete(`/api/team/${id}/documents/${doc.id}`).expect(204);
    await c.get(`/api/team/${id}/documents/${doc.id}`).expect(404);
  });
});

describe('absences', () => {
  it('books holiday in working days, rejects overlaps, and approves requests', async () => {
    const { c, companyId } = await setup();
    const today = todayLocal();
    // Holiday year starting today, so next week is inside it.
    await db()
      .updateTable('companies')
      .set({ holiday_year_start_month: Number(today.slice(5, 7)), holiday_year_start_day: Number(today.slice(8, 10)) })
      .where('id', '=', companyId)
      .execute();
    const { id } = (await c.post('/api/team', employee({ holiday_entitlement: 6 })).expect(201)).body;
    const monday = nextMonday();

    const booked = await c.post('/api/absences', { technician_id: id, absence_type: 'holiday', starts_on: monday, ends_on: addDays(monday, 6), notes: 'Family wedding' }).expect(201);
    expect(booked.body.message).toBe('Holiday booked: 5 days. 1 day left this holiday year.');
    const overlap = await c.post('/api/absences', { technician_id: id, absence_type: 'sickness', starts_on: addDays(monday, 2), ends_on: addDays(monday, 3) }).expect(409);
    expect(overlap.body.error).toMatch(/^Dan Fisher already has holiday recorded from/);

    const request = await c.post('/api/absences', { technician_id: id, absence_type: 'holiday', status: 'pending', starts_on: addDays(monday, 7), ends_on: addDays(monday, 8) }).expect(201);
    expect(request.body.message).toBe('Holiday request added: 2 days. 1 day left this holiday year.');
    let calendar = (await c.get(`/api/absences?month=${monday.slice(0, 7)}`)).body;
    expect(calendar.pending_requests).toBe(1);
    expect(calendar.requests).toEqual([expect.objectContaining({ id: request.body.id, days: 2, hours: 16 })]);
    expect(calendar.events.find((event: { id: number }) => event.id === booked.body.id)).toMatchObject({ days: 5, hours: 40, notes: 'Family wedding', created_by: 'Garage A User' });

    const approved = await c.put(`/api/absences/${request.body.id}`, { starts_on: addDays(monday, 7), ends_on: addDays(monday, 8), status: 'approved' }).expect(200);
    expect(approved.body.message).toBe('Holiday approved: 2 days. This is 1 day over their entitlement for the holiday year.');
    calendar = (await c.get(`/api/absences?month=${monday.slice(0, 7)}`)).body;
    expect(calendar.pending_requests).toBe(0);
    const record = (await c.get(`/api/team/${id}`)).body;
    expect(record.hr.holiday).toMatchObject({ entitlement: 6, approved: 7, pending: 0, remaining: -1, unit: 'days' });
    expect(record.hr.absences[0]).toMatchObject({ status: 'approved', decided_by: 'Garage A User' });

    // Sickness status can't be "approved"; cancelling frees the dates.
    await c.put(`/api/absences/${booked.body.id}`, { starts_on: monday, ends_on: addDays(monday, 6), status: 'cancelled' }).expect(200);
    const sick = await c.post('/api/absences', { technician_id: id, absence_type: 'sickness', starts_on: monday, ends_on: monday }).expect(201);
    expect(sick.body.message).toBe('Sickness recorded: 1 working day.');
    await c.put(`/api/absences/${sick.body.id}`, { starts_on: monday, ends_on: monday, status: 'approved' }).expect(422);
    await c.post('/api/absences', { technician_id: id, absence_type: 'holiday', starts_on: monday, ends_on: addDays(monday, 400) }).expect(422);
  });

  it('shows who is off in the diary and the team list, and hides notes from other roles', async () => {
    const { c, companyId } = await setup();
    const { id } = (await c.post('/api/team', employee()).expect(201)).body;
    const today = todayLocal();
    await c.post('/api/absences', { technician_id: id, absence_type: 'sickness', starts_on: today, ends_on: today, notes: 'Migraine' }).expect(201);
    expect((await c.get(`/api/diary?date=${today}`)).body.technicians).toEqual([expect.objectContaining({ id, absence: 'sickness' })]);
    expect((await c.get(`/api/diary?date=${addDays(today, 1)}`)).body.technicians[0].absence).toBeNull();
    expect((await c.get('/api/team')).body.rows[0].absence_today).toBe('sickness');
    expect((await c.get('/api/absences')).body.off_today).toBe(1);

    const advisor = await signedInClient((await addUserToCompany(companyId, 'advisor')).email);
    const calendar = (await advisor.get('/api/absences')).body;
    expect(calendar.canManage).toBe(false);
    expect(calendar.events[0]).toMatchObject({ name: 'Dan Fisher', absence_type: 'sickness', notes: null });
    expect(calendar.requests).toEqual([]);
    await advisor.post('/api/absences', { technician_id: id, absence_type: 'holiday', starts_on: today, ends_on: today }).expect(403);
    await advisor.delete(`/api/absences/${calendar.events[0].id}`).expect(403);
  });
});

describe('rota', () => {
  it('plans shifts, rejects clashes and copies last week', async () => {
    const { c } = await setup();
    const { id } = (await c.post('/api/team', employee({ name: 'Rosa', work_pattern: 'rota' })).expect(201)).body;
    const { id: fixedId } = (await c.post('/api/team', employee({ name: 'Fred' })).expect(201)).body;
    const monday = nextMonday();
    const shift = { technician_id: id, shift_date: addDays(monday, 1), starts_at: '07:00', ends_at: '15:30', break_minutes: 30, notes: 'Early' };
    const { id: shiftId } = (await c.post('/api/rota/shifts', shift).expect(201)).body;
    expect((await c.post('/api/rota/shifts', { ...shift, starts_at: '15:00', ends_at: '18:00' }).expect(409)).body.error).toBe(
      'Rosa already has a shift from 07:00 to 15:30 that day.',
    );
    await c.post('/api/rota/shifts', { ...shift, starts_at: '15:30', ends_at: '18:00', break_minutes: 0 }).expect(201); // back-to-back is fine
    await c.post('/api/rota/shifts', { ...shift, starts_at: '12:00', ends_at: '11:00' }).expect(422);
    await c.post('/api/rota/shifts', { ...shift, ends_at: '07:20' }).expect(422); // break longer than the shift

    const week = (await c.get(`/api/rota?week=${addDays(monday, 3)}`).expect(200)).body;
    expect(week.week_start).toBe(monday);
    expect(week.days).toHaveLength(7);
    expect(week.shifts).toHaveLength(2);
    expect(week.team.find((m: { id: number }) => m.id === id).fixed_hours).toEqual([]);
    expect(week.team.find((m: { id: number }) => m.id === fixedId).fixed_hours).toHaveLength(5);

    const copied = await c.post('/api/rota/copy-previous-week', { week: addDays(monday, 7) }).expect(200);
    expect(copied.body.message).toBe('2 shifts copied from last week.');
    expect((await c.post('/api/rota/copy-previous-week', { week: addDays(monday, 7) }).expect(200)).body.message).toBe(
      '0 shifts copied from last week. 2 skipped where shifts were already planned.',
    );
    await c.put(`/api/rota/shifts/${shiftId}`, { ...shift, starts_at: '08:00' }).expect(200);
    await c.delete(`/api/rota/shifts/${shiftId}`).expect(204);
    expect((await c.get(`/api/rota?week=${monday}`)).body.shifts).toHaveLength(1);
  });
});
