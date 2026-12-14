import { Router } from 'express';
import { sql, type NotNull } from 'kysely';
import { z } from 'zod';
import type { BoardJob, WorkshopBoardResponse } from '../../shared/api';
import { ROLE_GROUPS, WORKFLOW_STAGES, type JobCardStatus, type WorkflowStage } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { idParam, notFound, parseBody } from '../lib/http';
import { ensureJobCard } from '../lib/job-cards';
import { assertScheduled, reopenBooking } from '../lib/job-lifecycle';
import { addDays, todayLocal } from '../lib/time';

// Port of workshop-board.php + workshop-status-action.php.
export const workshopBoardRouter = Router();

/** Collected vehicles stay visible on the board for this many days. */
const COLLECTED_VISIBLE_DAYS = 2;

workshopBoardRouter.get('/', async (req, res) => {
  const since = `${addDays(todayLocal(), -COLLECTED_VISIBLE_DAYS)} 00:00:00`;
  const jobs: BoardJob[] = await db()
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 'b.technician_id').onRef('t.company_id', '=', 'b.company_id'))
    .select(['b.id', 'b.workflow_stage', 'b.job_type', 'b.job_category', 'b.starts_at', 'c.full_name', 'v.registration', 'v.make_model', 't.name as technician'])
    .where('b.company_id', '=', company(req).id)
    .where('b.status', '<>', 'cancelled')
    .where((eb) => eb.or([eb('b.workflow_stage', '<>', 'collected'), eb('b.starts_at', '>=', since)]))
    .orderBy('b.starts_at')
    // The technician join already leaves out estimates not yet booked.
    .$narrowType<{ starts_at: NotNull }>()
    .execute();
  const body: WorkshopBoardResponse = { jobs };
  res.json(body);
});

/** How moving a vehicle on the board updates its job card (same mapping as the PHP app). */
const JOB_STATUS_FOR_STAGE: Partial<Record<WorkflowStage, JobCardStatus>> = {
  checked_in: 'not_started',
  in_progress: 'in_progress',
  waiting_parts: 'awaiting_parts',
  quality_check: 'paused',
  ready_collection: 'complete',
  collected: 'complete',
};

const moveSchema = z.object({ stage: z.enum(WORKFLOW_STAGES) });

workshopBoardRouter.post('/:bookingId', requireRole(ROLE_GROUPS.workshop), async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const { stage } = parseBody(moveSchema, req);
  const companyId = company(req).id;
  const finished = stage === 'ready_collection' || stage === 'collected';

  await db()
    .transaction()
    .execute(async (trx) => {
      await assertScheduled(trx, companyId, bookingId, 'Job');
      // Moving a finished job back to a working stage reopens it (refused once it has been invoiced).
      if (!finished) await reopenBooking(trx, companyId, bookingId);
      const updated = await trx
        .updateTable('bookings')
        .set((eb) => ({
          workflow_stage: stage,
          status: finished ? 'complete' : stage === 'checked_in' ? 'checked_in' : eb.ref('status'),
          parts_status: stage === 'waiting_parts' ? 'awaiting' : eb.ref('parts_status'),
          checked_in_at: stage === 'checked_in' ? sql<Date>`coalesce(checked_in_at, now())` : eb.ref('checked_in_at'),
          completed_at: finished ? sql<Date>`coalesce(completed_at, now())` : eb.ref('completed_at'),
        }))
        .where('id', '=', bookingId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!updated.numUpdatedRows) throw notFound('Job');

      const jobStatus = JOB_STATUS_FOR_STAGE[stage];
      if (jobStatus) {
        const jobId = await ensureJobCard(companyId, bookingId, trx);
        await trx
          .updateTable('job_cards')
          .set({
            status: jobStatus,
            started_at: jobStatus === 'in_progress' ? sql<Date>`coalesce(started_at, now())` : sql<Date>`started_at`,
            completed_at: jobStatus === 'complete' ? sql<Date>`coalesce(completed_at, now())` : sql<Date>`completed_at`,
          })
          .where('id', '=', jobId)
          .execute();
        // A job that is no longer being worked on shouldn't keep clocking time.
        if (jobStatus !== 'in_progress') {
          await trx
            .updateTable('job_timers')
            .set({ stopped_at: sql<Date>`now()` })
            .where('job_card_id', '=', jobId)
            .where('company_id', '=', companyId)
            .where('stopped_at', 'is', null)
            .execute();
        }
      }
      await audit(req, `workshop.status.${stage}`, 'booking', bookingId, trx);
    });
  res.json({ ok: true });
});
