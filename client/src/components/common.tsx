import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api';

export function EmptyState({ title, copy, action }: { title: string; copy: string; action?: { label: string; to: string } }) {
  return (
    <div className="empty-state">
      <i>+</i>
      <h3>{title}</h3>
      <p>{copy}</p>
      {action && (
        <Link className="primary button-link" to={action.to}>
          {action.label}
        </Link>
      )}
    </div>
  );
}

export function Loading() {
  return (
    <div className="empty-state" aria-busy="true">
      <p>Loading…</p>
    </div>
  );
}

/** Full-panel error for failed page loads (404s, permission errors, network failures). */
export function LoadError({ error }: { error: unknown }) {
  const message = error instanceof ApiError ? error.message : 'This page could not be loaded. Please try again.';
  return (
    <div className="empty-state" role="alert">
      <h3>{message}</h3>
      <p>
        <Link to="/dashboard">Return to the dashboard</Link>
      </p>
    </div>
  );
}

/** Banner for a failed form submission. */
export function FormError({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : 'Something went wrong. Please try again.';
  return (
    <div className="error" role="alert">
      {message}
    </div>
  );
}

/** The message for one field from a 422/409 ApiError, if any. */
export function fieldError(error: unknown, field: string): string | undefined {
  return error instanceof ApiError ? error.fields[field] : undefined;
}

/** <label> with an optional validation message underneath (CSS: .field-error in react.css). */
export function Field({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <label className={error ? 'has-error' : undefined}>
      <span className="field-label">{label}</span>
      {children}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

/** Read a <form>'s fields as a plain object of strings. */
export function formValues(form: HTMLFormElement): Record<string, string> {
  return Object.fromEntries([...new FormData(form).entries()].map(([key, value]) => [key, String(value)]));
}
