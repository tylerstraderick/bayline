import type { ApiError as ApiErrorBody } from '../../shared/api';

/** "/" or e.g. "/bayline/" — set by Vite from BASE_PATH at build time. */
export const BASE_URL = import.meta.env.BASE_URL;
const API_ROOT = `${BASE_URL}api`;

let csrfToken = '';

/** Called whenever GET /auth/session returns; every unsafe request echoes it in X-CSRF-Token. */
export function setCsrfToken(token: string) {
  csrfToken = token;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly fields: Record<string, string> = {},
    /** Extra machine-readable context, e.g. { vehicleId } when a registration is already on file. */
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Fired on 401 so the session query refetches and the app falls back to the sign-in page. */
export const UNAUTHORISED_EVENT = 'bayline:unauthorised';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
  const isForm = body instanceof FormData;
  // FormData sets its own multipart Content-Type (with boundary).
  if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${API_ROOT}${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });

  if (response.status === 204) return undefined as T;
  const data = (await response.json().catch(() => ({}))) as T & Partial<ApiErrorBody>;
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event(UNAUTHORISED_EVENT));
    throw new ApiError(response.status, data.error ?? 'Something went wrong. Please try again.', data.details?.fields, data.details ?? {});
  }
  return data;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  delete: <T = void>(path: string) => request<T>('DELETE', path),
  /** multipart/form-data POST (file uploads). */
  upload: <T>(path: string, form: FormData) => request<T>('POST', path, form),
};

/** URL for authenticated binary GETs (e.g. <img src>), which can't go through fetch(). */
export function apiUrl(path: string): string {
  return `${API_ROOT}${path}`;
}
