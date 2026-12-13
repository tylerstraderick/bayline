import { randomBytes } from 'node:crypto';
import connectPgSimple from 'connect-pg-simple';
import session from 'express-session';
import { config } from '../config';
import { pgPool } from '../db';

declare module 'express-session' {
  interface SessionData {
    userId: number;
    userName: string;
    companyId: number;
    csrf: string;
  }
}

/** Server-side sessions stored in the user_sessions table (created by migration 001). */
export function sessionMiddleware() {
  const { SESSION_SECRET, SESSION_COOKIE_NAME, BASE_PATH, NODE_ENV } = config();
  const PgStore = connectPgSimple(session);
  return session({
    name: SESSION_COOKIE_NAME,
    secret: SESSION_SECRET,
    store: new PgStore({ pool: pgPool(), tableName: 'user_sessions', createTableIfMissing: false }),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      // Behind cPanel/Passenger TLS terminates at Apache; trust proxy (see app.ts) makes req.secure work.
      secure: NODE_ENV === 'production' ? 'auto' : false,
      path: BASE_PATH || '/',
      maxAge: 12 * 60 * 60 * 1000,
    },
  });
}

export function ensureCsrfToken(sessionData: session.Session & Partial<session.SessionData>): string {
  sessionData.csrf ??= randomBytes(32).toString('hex');
  return sessionData.csrf;
}

export function regenerateSession(req: Express.Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((error) => (error ? reject(error) : resolve())));
}

export function destroySession(req: Express.Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.destroy((error) => (error ? reject(error) : resolve())));
}
