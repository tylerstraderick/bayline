import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  JOB_STAGE_LABELS,
  JOB_STAGES,
  ROLE_GROUPS,
  jobProgress,
  type AuthorisationStatus,
  type BookingStatus,
  type InvoiceStatus,
  type JobCardStatus,
} from '../../../shared/domain';
import { api } from '../api';
import { invalidateJobState } from '../queries';
import { useSession } from '../session';
import { FormError } from './common';
import { useNavigateWithFlash } from './Flash';

export interface JobState {
  bookingId: number;
  authorisation_status: AuthorisationStatus;
  booking_status: BookingStatus;
  job_status: JobCardStatus | null;
  invoice: { id: number; status: InvoiceStatus } | null;
  /** False for an estimate not yet booked into the diary: it has no job card until it is. Defaults to true. */
  booked?: boolean;
}

/** The five-step progress rail. "done" steps are ticked; the current step is highlighted. */
export function ProgressRail({ state }: { state: JobState }) {
  const { done, current, skipped } = jobProgress({ ...state, invoice_status: state.invoice?.status ?? null });
  const stateOf = (stage: (typeof JOB_STAGES)[number]) =>
    done[stage] ? 'done' : stage === current ? 'current' : skipped.includes(stage) ? 'skipped' : '';
  return (
    <section className="workflow-rail" aria-label="Job progress">
      {JOB_STAGES.map((stage) => (
        <span
          key={stage}
          className={stateOf(stage)}
          aria-current={stage === current ? 'step' : undefined}
          title={skipped.includes(stage) ? `${JOB_STAGE_LABELS[stage]} was not recorded` : undefined}
        >
          {JOB_STAGE_LABELS[stage]}
          {skipped.includes(stage) && <small> (skipped)</small>}
        </span>
      ))}
    </section>
  );
}

/**
 * The single next action for a job, wherever you are looking at it from. `here` hides the link to the page the
 * user is already on.
 */
export function NextStep({ state, here }: { state: JobState; here: 'estimate' | 'job-card' | 'invoice' }) {
  const { company } = useSession();
  const queryClient = useQueryClient();
  const navigateWithFlash = useNavigateWithFlash();
  const frontDesk = (ROLE_GROUPS.frontDesk as readonly string[]).includes(company.role);
  const { current } = jobProgress({ ...state, invoice_status: state.invoice?.status ?? null });
  const id = state.bookingId;
  const booked = state.booked !== false;

  const authorise = useMutation({
    mutationFn: (action: 'send' | 'approve') => api.post(`/estimates/${id}/workflow`, { action }),
    onSuccess: () => invalidateJobState(queryClient),
  });
  const createInvoice = useMutation({
    mutationFn: () => api.post<{ id: number }>('/invoices', { booking_id: id }),
    onSuccess: ({ id: invoiceId }) => {
      void invalidateJobState(queryClient);
      navigateWithFlash(`/invoices/${invoiceId}`, 'success', 'Draft invoice created. Check the lines, then issue it or take payment.');
    },
    onError: () => invalidateJobState(queryClient),
  });

  const jobCardLink = booked && here !== 'job-card' && (
    <Link className="secondary-link" to={`/job-cards/${id}`}>
      Open job card
    </Link>
  );
  const estimateLink = here !== 'estimate' && (
    <Link className="secondary-link" to={`/estimates/${id}`}>
      View estimate
    </Link>
  );
  const invoiceLink = state.invoice && here !== 'invoice' && (
    <Link className="secondary-link" to={`/invoices/${state.invoice.id}`}>
      {state.invoice.status === 'draft' ? 'Review draft invoice' : 'View invoice'}
    </Link>
  );

  let message: string;
  let primary: ReactNode = null;
  switch (current) {
    case 'authorisation':
      message =
        state.authorisation_status === 'sent'
          ? 'Estimate sent. Record the customer’s approval to go ahead.'
          : 'Send the estimate to the customer, or record their approval if they have already agreed.';
      primary = frontDesk && (
        <>
          {state.authorisation_status !== 'sent' && (
            <button type="button" disabled={authorise.isPending} onClick={() => authorise.mutate('send')}>
              Mark sent
            </button>
          )}
          <button type="button" className="primary" disabled={authorise.isPending} onClick={() => authorise.mutate('approve')}>
            Approve work
          </button>
        </>
      );
      break;
    case 'workshop':
      if (!booked) {
        message = 'Approved. Book the work into the diary to open its job card.';
        primary =
          here === 'estimate' ? (
            frontDesk && (
              <a className="primary button-link" href="#book-in">
                Book into diary
              </a>
            )
          ) : (
            <Link className="primary button-link" to={`/estimates/${id}`}>
              Book from the estimate
            </Link>
          );
        break;
      }
      message =
        state.job_status === 'in_progress' || state.job_status === 'paused' || state.job_status === 'awaiting_parts'
          ? 'Work is under way in the workshop.'
          : 'Approved. The job is ready to start in the workshop.';
      primary = here !== 'job-card' && (
        <Link className="primary button-link" to={`/job-cards/${id}`}>
          Go to job card
        </Link>
      );
      break;
    case 'invoice':
      if (state.invoice) {
        message = 'The draft invoice is ready to check. Issue it, or take a payment (which issues it).';
        primary = here !== 'invoice' && (
          <Link className="primary button-link" to={`/invoices/${state.invoice.id}`}>
            Review draft invoice
          </Link>
        );
      } else {
        message = 'Work complete. Create the invoice from the estimate and the parts used.';
        primary = frontDesk && (
          <button type="button" className="primary" disabled={createInvoice.isPending} onClick={() => createInvoice.mutate()}>
            Create invoice
          </button>
        );
      }
      break;
    case 'payment':
      message = state.invoice?.status === 'part_paid' ? 'Part paid. Record the remaining balance when it arrives.' : 'Invoice issued. Waiting for payment.';
      primary = here !== 'invoice' && state.invoice && (
        <Link className="primary button-link" to={`/invoices/${state.invoice.id}`}>
          Record payment
        </Link>
      );
      break;
    default:
      message = 'Complete: the work is done and the invoice is paid.';
  }

  return (
    <div className="next-step" role="region" aria-label="Next step">
      <div>
        <small>NEXT STEP</small>
        <p>{message}</p>
        <FormError error={authorise.error ?? createInvoice.error} />
      </div>
      <div className="next-step-actions">
        {estimateLink}
        {jobCardLink}
        {invoiceLink}
        {primary}
      </div>
    </div>
  );
}
