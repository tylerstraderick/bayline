import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import type { SearchResult } from '../../../shared/api';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { EmptyState, LoadError, Loading } from '../components/common';

const RESULT_LINKS: Record<SearchResult['type'], (id: number) => string> = {
  Customer: (id) => `/customers/${id}`,
  Vehicle: (id) => `/vehicles/${id}`,
  Booking: (id) => `/bookings/${id}/edit`,
  Estimate: (id) => `/estimates/${id}`,
};

export function SearchPage() {
  const [params] = useSearchParams();
  const q = params.get('q') ?? '';
  const results = useQuery({
    queryKey: ['search', q],
    queryFn: () => api.get<{ term: string; rows: SearchResult[] }>(`/search?q=${encodeURIComponent(q)}`),
  });

  return (
    <AppLayout title="Search" activeNav="">
      {results.isPending ? (
        <Loading />
      ) : results.isError ? (
        <LoadError error={results.error} />
      ) : (
        <>
          <section className="content-head">
            <p>
              {results.data.rows.length} results for "{q}"
            </p>
          </section>
          <section className="search-results">
            {!results.data.rows.length ? (
              <EmptyState title="No results" copy="Try a customer name, registration, email or job type (at least 2 characters)." />
            ) : (
              results.data.rows.map((row) => (
                <Link key={`${row.type}-${row.id}`} to={RESULT_LINKS[row.type](row.id)}>
                  <i>{row.type.charAt(0)}</i>
                  <span>
                    <small>{row.type}</small>
                    <b>{row.title}</b>
                    <em>{row.subtitle}</em>
                  </span>
                </Link>
              ))
            )}
          </section>
        </>
      )}
    </AppLayout>
  );
}

/**
 * Placeholder for sections still served by the PHP app. Each is listed in MIGRATION.md; replace the route
 * in App.tsx when the module is ported.
 */
export function NotPortedPage({ title, activeNav }: { title: string; activeNav?: string }) {
  return (
    <AppLayout title={title} activeNav={activeNav}>
      <section className="panel">
        <EmptyState
          title={`${title} is not available in this version yet`}
          copy="This section is still being moved across from the previous Bayline system."
          action={{ label: 'Back to dashboard', to: '/dashboard' }}
        />
      </section>
    </AppLayout>
  );
}

export function NotFoundPage() {
  return (
    <AppLayout title="Page not found" activeNav="">
      <LoadError error={null} />
    </AppLayout>
  );
}
