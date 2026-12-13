import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CompanyRole } from '../../shared/domain';
import type { ActiveCompany } from '../../shared/api';
import { db } from '../db';
import { HttpError } from '../lib/http';
import { destroySession } from './session';

declare global {
  namespace Express {
    interface Request {
      /** Set by requireCompany(). Read it through company(req). */
      activeCompany?: ActiveCompany;
    }
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF protection for the JSON API: every unsafe request must echo the session's token in X-CSRF-Token.
 * The SPA gets the token from GET /api/auth/session.
 */
export const csrfProtection: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  const expected = req.session.csrf ?? '';
  const supplied = req.get('x-csrf-token') ?? '';
  const ok =
    expected.length > 0 &&
    expected.length === supplied.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
  if (!ok) return next(new HttpError(419, 'Your session expired. Please refresh the page and try again.'));
  next();
};

export function memberships(userId: number) {
  return db()
    .selectFrom('company_memberships as cm')
    .innerJoin('companies as c', 'c.id', 'cm.company_id')
    .select(['c.id', 'c.name', 'c.slug', 'cm.role'])
    .where('cm.user_id', '=', userId)
    .where('c.is_active', '=', true)
    .orderBy('c.name')
    .execute();
}

async function loadActiveCompany(userId: number, companyId: number | undefined) {
  if (!companyId) return undefined;
  return db()
    .selectFrom('company_memberships as cm')
    .innerJoin('companies as c', 'c.id', 'cm.company_id')
    .select([
      'c.id',
      'c.name',
      'c.slug',
      'c.holiday_unit',
      'c.holiday_year_start_month',
      'c.holiday_year_start_day',
      'cm.role',
    ])
    .where('cm.user_id', '=', userId)
    .where('cm.company_id', '=', companyId)
    .where('c.is_active', '=', true)
    .executeTakeFirst();
}

/**
 * Requires a signed-in user with an active company membership and attaches it to the request.
 * Like the PHP app's active_company(): a user is pinned to one company; if their stored company is no longer
 * valid they fall back to their first active membership, and with none at all the session is ended.
 */
export function requireCompany(): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const userId = req.session.userId;
    if (!userId) return next(new HttpError(401, 'Please sign in to continue.'));

    let company = await loadActiveCompany(userId, req.session.companyId);
    if (!company) {
      const [first] = await memberships(userId);
      if (!first) {
        await destroySession(req);
        return next(new HttpError(403, 'Your account is not assigned to an active company. Contact your administrator.'));
      }
      req.session.companyId = first.id;
      company = await loadActiveCompany(userId, first.id);
    }
    req.activeCompany = company;
    next();
  };
}

/** Must run after requireCompany(). Mirrors PHP require_role([...]). */
export function requireRole(roles: readonly CompanyRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!roles.includes(company(req).role)) {
      return next(new HttpError(403, 'You do not have permission to perform this action.'));
    }
    next();
  };
}

/** The signed-in user's active company. Every company-owned query must filter on company(req).id. */
export function company(req: Request): ActiveCompany {
  if (!req.activeCompany) throw new Error('company(req) used on a route without requireCompany()');
  return req.activeCompany;
}

export function userId(req: Request): number {
  const id = req.session.userId;
  if (!id) throw new HttpError(401, 'Please sign in to continue.');
  return id;
}
