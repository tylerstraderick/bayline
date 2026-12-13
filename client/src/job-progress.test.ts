import { describe, expect, it } from 'vitest';
import { jobProgress } from '../../shared/domain';

const base = { authorisation_status: 'not_sent', booking_status: 'confirmed', job_status: 'not_started', invoice_status: null } as const;

describe('jobProgress', () => {
  it('starts at authorisation', () => {
    expect(jobProgress(base)).toMatchObject({ current: 'authorisation', skipped: [] });
  });

  it('moves on from the furthest stage reached, marking unrecorded earlier stages as skipped', () => {
    // Work completed and invoiced as a draft without the approval ever being recorded.
    const progress = jobProgress({ ...base, booking_status: 'complete', job_status: 'complete', invoice_status: 'draft' });
    expect(progress.current).toBe('invoice');
    expect(progress.skipped).toEqual(['authorisation']);
  });

  it('is finished once the invoice is paid', () => {
    const progress = jobProgress({ authorisation_status: 'approved', booking_status: 'complete', job_status: 'complete', invoice_status: 'paid' });
    expect(progress).toMatchObject({ current: null, skipped: [] });
  });

  it('reopening the job moves it back to the workshop stage', () => {
    const progress = jobProgress({ authorisation_status: 'approved', booking_status: 'checked_in', job_status: 'in_progress', invoice_status: 'draft' });
    expect(progress.current).toBe('workshop');
  });
});
