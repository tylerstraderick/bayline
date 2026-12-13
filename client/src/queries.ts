import type { QueryClient } from '@tanstack/react-query';

/**
 * Every query that shows where a job is in its lifecycle (booking status, board stage, job card, estimate,
 * invoice, payment). Call after any mutation that changes one of those, so no page shows a stale stage.
 */
const JOB_STATE_QUERIES = ['diary', 'dashboard', 'workshop-board', 'job-cards', 'estimates', 'invoices', 'vehicles', 'customers'];

export function invalidateJobState(queryClient: QueryClient): Promise<void> {
  return Promise.all(JOB_STATE_QUERIES.map((key) => queryClient.invalidateQueries({ queryKey: [key] }))).then(() => undefined);
}
