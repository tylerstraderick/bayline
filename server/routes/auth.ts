import { Router } from 'express';
import { z } from 'zod';
import type { SessionResponse } from '../../shared/api';
import { memberships } from '../auth/middleware';
import { verifyAgainstDummy, verifyPassword } from '../auth/password';
import { destroySession, ensureCsrfToken, regenerateSession } from '../auth/session';
import { config } from '../config';
import { db } from '../db';
import { audit } from '../lib/audit';
import { HttpError, parseBody } from '../lib/http';
import { ipHash } from '../lib/request';
import { dvlaEnabled } from '../lib/dvla';
import { invoiceReaderEnabled } from '../lib/invoice-reader';
import { supplierConnectionsEnabled } from '../lib/supplier-connections';

export const authRouter = Router();

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

/** Who am I + CSRF token. Called by the SPA on load; also creates the session that carries the token. */
authRouter.get('/session', async (req, res) => {
  const csrfToken = ensureCsrfToken(req.session);
  const body: SessionResponse = { csrfToken, user: null, company: null, features: {
      dvla: dvlaEnabled(),
      invoiceReader: invoiceReaderEnabled(),
      supplierConnections: supplierConnectionsEnabled(),
    },
  };
  const { userId, companyId } = req.session;
  if (userId && companyId) {
    const company = await db()
      .selectFrom('company_memberships as cm')
      .innerJoin('companies as c', 'c.id', 'cm.company_id')
      .innerJoin('users as u', 'u.id', 'cm.user_id')
      .select([
        'c.id',
        'c.name',
        'c.slug',
        'c.holiday_unit',
        'c.holiday_year_start_month',
        'c.holiday_year_start_day',
        'cm.role',
        'u.name as user_name',
      ])
      .where('cm.user_id', '=', userId)
      .where('cm.company_id', '=', companyId)
      .where('c.is_active', '=', true)
      .where('u.is_active', '=', true)
      .executeTakeFirst();
    if (company) {
      const { user_name, ...rest } = company;
      body.user = { id: userId, name: user_name };
      body.company = rest;
    }
  }
  res.json(body);
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Enter your email address.').max(190),
  password: z.string().min(1, 'Enter your password.').max(200),
});

authRouter.post('/login', async (req, res) => {
  const { email, password } = parseBody(loginSchema, req);
  const ip = ipHash(req);

  const since = new Date(Date.now() - LOCKOUT_MINUTES * 60 * 1000);
  const { failed } = await db()
    .selectFrom('login_attempts')
    .select((eb) => eb.fn.countAll<number>().as('failed'))
    .where('email', '=', email)
    .where('ip_hash', '=', ip)
    .where('successful', '=', false)
    .where('attempted_at', '>', since)
    .executeTakeFirstOrThrow();
  if (Number(failed) >= MAX_FAILED_ATTEMPTS) {
    throw new HttpError(429, `Too many sign-in attempts. Please wait ${LOCKOUT_MINUTES} minutes and try again.`);
  }

  const user = await db()
    .selectFrom('users')
    .select(['id', 'name', 'password_hash'])
    .where('email', '=', email)
    .where('is_active', '=', true)
    .executeTakeFirst();
  const success = user ? await verifyPassword(password, user.password_hash) : await verifyAgainstDummy(password);

  await db().insertInto('login_attempts').values({ email, ip_hash: ip, successful: success }).execute();
  if (!user || !success) throw new HttpError(401, 'The email address or password is incorrect.');

  const [firstCompany] = await memberships(user.id);
  if (!firstCompany) throw new HttpError(403, 'Your account is not assigned to an active company.');

  // New session id on privilege change (session fixation protection).
  await regenerateSession(req);
  req.session.userId = user.id;
  req.session.userName = user.name;
  req.session.companyId = firstCompany.id;
  ensureCsrfToken(req.session);
  await audit(req, 'login');
  res.status(204).end();
});

authRouter.post('/logout', async (req, res) => {
  if (req.session.userId) await audit(req, 'logout');
  await destroySession(req);
  const { SESSION_COOKIE_NAME, BASE_PATH } = config();
  res.clearCookie(SESSION_COOKIE_NAME, { path: BASE_PATH || '/' });
  res.status(204).end();
});
