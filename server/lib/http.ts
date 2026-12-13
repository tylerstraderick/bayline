import type { ErrorRequestHandler, Request } from 'express';
import { z } from 'zod';

/** Throw from any handler; the error middleware turns it into `{ error }` JSON with this status. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} not found.`);

/** Validate req.body against a zod schema, throwing a 422 with field issues on failure. */
export function parseBody<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    throw new HttpError(422, 'Please check the highlighted fields and try again.', {
      fields: Object.fromEntries(result.error.issues.map((issue) => [issue.path.join('.'), issue.message])),
    });
  }
  return result.data;
}

/** Parse a positive integer route/query parameter, 404ing on anything else. */
export function idParam(req: Request, name = 'id'): number {
  const value = Number(req.params[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new HttpError(404, 'Record not found.');
  return value;
}

// Postgres error codes we translate into user-facing messages.
const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_UNIQUE_VIOLATION = '23505';

export function isPgError(error: unknown, code: string): error is { code: string; constraint?: string } {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}
export const isForeignKeyViolation = (error: unknown) => isPgError(error, PG_FOREIGN_KEY_VIOLATION);
export const isUniqueViolation = (error: unknown) => isPgError(error, PG_UNIQUE_VIOLATION);

export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  // body-parser errors (malformed JSON, payload too large) carry a status.
  const status = typeof error?.status === 'number' && error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error(`[${req.method} ${req.originalUrl}]`, error);
  res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : String(error.message) });
};
