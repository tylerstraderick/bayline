import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import type { ActiveCompany, AppFeatures, SessionResponse } from '../../shared/api';
import { api, setCsrfToken, UNAUTHORISED_EVENT } from './api';

export const SESSION_KEY = ['session'] as const;

export async function fetchSession(): Promise<SessionResponse> {
  const session = await api.get<SessionResponse>('/auth/session');
  setCsrfToken(session.csrfToken);
  return session;
}

interface SignedIn {
  user: { id: number; name: string };
  company: ActiveCompany;
  features: AppFeatures;
}

const SessionContext = createContext<SignedIn | null>(null);

/** The signed-in user and company. Only usable inside <SignedInProvider> (i.e. app pages, not /login). */
export function useSession(): SignedIn {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession() used outside a signed-in page');
  return value;
}

export function SignedInProvider({ value, children }: { value: SignedIn; children: ReactNode }) {
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSessionQuery() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const onUnauthorised = () => {
      // Drop cached company data so nothing from the old session lingers, then re-check the session.
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] });
      void queryClient.invalidateQueries({ queryKey: SESSION_KEY });
    };
    window.addEventListener(UNAUTHORISED_EVENT, onUnauthorised);
    return () => window.removeEventListener(UNAUTHORISED_EVENT, onUnauthorised);
  }, [queryClient]);
  return useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession, staleTime: 5 * 60 * 1000 });
}
