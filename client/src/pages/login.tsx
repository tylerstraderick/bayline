import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from '../api';
import { FormError, formValues } from '../components/common';
import { fetchSession, SESSION_KEY } from '../session';

export function LoginPage() {
  const queryClient = useQueryClient();

  useEffect(() => {
    document.title = 'Sign in - Bayline';
  }, []);

  const login = useMutation({
    mutationFn: (values: Record<string, string>) => api.post('/auth/login', values),
    onSuccess: async () => {
      // The session id (and CSRF token) changed on sign-in. Storing the new session re-renders App, whose
      // /login route then redirects to the page the user originally asked for.
      queryClient.setQueryData(SESSION_KEY, await fetchSession());
    },
  });

  return (
    <div className="login-page">
      <section className="login-story">
        <div className="brand">
          Bay<span>line</span>
        </div>
        <div>
          <h1>One place to run every workshop.</h1>
          <p>Secure company workspaces keep each garage's customers, vehicles, bookings and accounts completely separate.</p>
          <aside>
            <b>Company-level protection</b>
            <small>Access is checked for every record, not just at login.</small>
          </aside>
        </div>
        <small>Garage management, made clearer.</small>
      </section>
      <main className="login-panel">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            login.mutate(formValues(event.currentTarget));
          }}
        >
          <div className="mobile-brand">
            Bay<span>line</span>
          </div>
          <h2>Welcome back</h2>
          <p>Sign in to open your workshop.</p>
          <FormError error={login.error} />
          <label>
            Email address
            <input name="email" type="email" autoComplete="email" required autoFocus />
          </label>
          <label>
            Password
            <input name="password" type="password" autoComplete="current-password" required />
          </label>
          <div className="login-help">Password resets are handled securely by your company administrator.</div>
          <button className="primary" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in securely'}
          </button>
        </form>
        <small>Protected by secure authentication and company-level access controls.</small>
      </main>
    </div>
  );
}
