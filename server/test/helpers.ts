// Helpers for API tests (server/**/*.test.ts). Tests run against the bayline_test database.
import { sql } from 'kysely';
import request from 'supertest';
import type { CompanyRole } from '../../shared/domain';
import { createApp } from '../app';
import { hashPassword } from '../auth/password';
import { db, pgPool } from '../db';
import { migrate } from '../db/migrate';

export async function resetDatabase() {
  // Safety net: never truncate a database that isn't clearly a test database.
  const { current_database } = (await sql<{ current_database: string }>`select current_database()`.execute(db())).rows[0];
  if (!current_database.endsWith('_test')) throw new Error(`Refusing to reset non-test database "${current_database}"`);
  await migrate(pgPool(), () => {});
  await sql`truncate companies, users, login_attempts, audit_log, user_sessions, company_subscriptions restart identity cascade`.execute(db());
}

let passwordHash: Promise<string> | undefined;
export const TEST_PASSWORD = 'correct horse battery staple';

/** A company with an active subscription and one user of the given role. */
export async function createCompanyWithUser(name: string, role: CompanyRole = 'owner') {
  passwordHash ??= hashPassword(TEST_PASSWORD);
  const slug = `${name.toLowerCase().replace(/\W+/g, '-')}-${Math.random().toString(36).slice(2, 8)}`;
  const company = await db().insertInto('companies').values({ name, slug }).returning('id').executeTakeFirstOrThrow();
  const email = `${slug}@example.test`;
  const user = await db()
    .insertInto('users')
    .values({ name: `${name} User`, email, password_hash: await passwordHash })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db().insertInto('company_memberships').values({ company_id: company.id, user_id: user.id, role }).execute();
  const plan = await db().selectFrom('subscription_plans').select('id').where('name', '=', 'Starter').executeTakeFirstOrThrow();
  await db().insertInto('company_subscriptions').values({ company_id: company.id, plan_id: plan.id, status: 'active' }).execute();
  return { companyId: company.id, userId: user.id, email };
}

export async function addUserToCompany(companyId: number, role: CompanyRole) {
  passwordHash ??= hashPassword(TEST_PASSWORD);
  const email = `${role}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const user = await db()
    .insertInto('users')
    .values({ name: `${role} user`, email, password_hash: await passwordHash })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db().insertInto('company_memberships').values({ company_id: companyId, user_id: user.id, role }).execute();
  return { userId: user.id, email };
}

/** A cookie-keeping client with the CSRF token handled, like the SPA. */
export async function client() {
  const agent = request.agent(createApp());
  const session = await agent.get('/api/auth/session').expect(200);
  let csrf: string = session.body.csrfToken;
  const refresh = async () => {
    csrf = (await agent.get('/api/auth/session')).body.csrfToken;
  };
  return {
    agent,
    get: (url: string) => agent.get(url),
    post: (url: string, body: object = {}) => agent.post(url).set('X-CSRF-Token', csrf).send(body),
    put: (url: string, body: object = {}) => agent.put(url).set('X-CSRF-Token', csrf).send(body),
    delete: (url: string) => agent.delete(url).set('X-CSRF-Token', csrf),
    /** multipart upload of one file field plus text fields. */
    upload: (url: string, field: string, file: Buffer, filename: string, contentType: string, fields: Record<string, string> = {}) => {
      let req = agent.post(url).set('X-CSRF-Token', csrf);
      for (const [name, value] of Object.entries(fields)) req = req.field(name, value);
      return req.attach(field, file, { filename, contentType });
    },
    async login(email: string, password = TEST_PASSWORD) {
      const response = await agent.post('/api/auth/login').set('X-CSRF-Token', csrf).send({ email, password });
      await refresh(); // the session (and token) is regenerated on sign-in
      return response;
    },
  };
}

export async function signedInClient(email: string) {
  const c = await client();
  const response = await c.login(email);
  if (response.status !== 204) throw new Error(`login failed: ${response.status} ${JSON.stringify(response.body)}`);
  return c;
}
