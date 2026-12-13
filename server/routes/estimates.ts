import { Router } from 'express';
import { z } from 'zod';
import type { EstimateDetailResponse, EstimateListRow } from '../../shared/api';
import { ESTIMATE_ITEM_TYPES, ROLE_GROUPS, lineTotals } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { HttpError, idParam, isForeignKeyViolation, notFound, parseBody } from '../lib/http';
import { assertNotInvoiced, invoiceFor } from '../lib/job-lifecycle';

// An estimate is a booking plus its estimate_items (PHP estimates.php / estimate.php / estimate-form.php /
// booking-workflow.php). Ids are booking ids. New estimates start life as a booking in the diary.
export const estimatesRouter = Router();

estimatesRouter.get('/', async (req, res) => {
  const rows: EstimateListRow[] = await db()
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .select(['b.id', 'c.full_name as customer', 'v.registration', 'b.job_type', 'b.estimate_total', 'b.status', 'b.authorisation_status'])
    .where('b.company_id', '=', company(req).id)
    .orderBy('b.created_at', 'desc')
    .orderBy('b.id', 'desc')
    .execute();
  res.json({ rows });
});

estimatesRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const estimate = await db()
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .select([
      'b.id',
      'b.job_type',
      'b.starts_at',
      'b.status',
      'b.authorisation_status',
      'b.notes',
      'c.id as customer_id',
      'c.full_name',
      'c.email',
      'v.id as vehicle_id',
      'v.registration',
      'v.make_model',
    ])
    .where('b.id', '=', id)
    .where('b.company_id', '=', companyId)
    .executeTakeFirst();
  if (!estimate) throw notFound('Estimate');

  const [items, invoice] = await Promise.all([
    db()
      .selectFrom('estimate_items')
      .select(['id', 'item_type', 'description', 'quantity', 'unit_price', 'vat_rate'])
      .where('booking_id', '=', id)
      .where('company_id', '=', companyId)
      .orderBy('sort_order')
      .orderBy('id')
      .execute(),
    invoiceFor(db(), companyId, id),
  ]);
  const jobCard = await db()
    .selectFrom('job_cards')
    .select('status')
    .where('booking_id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();

  const body: EstimateDetailResponse = {
    estimate,
    items,
    totals: lineTotals(items),
    invoice: invoice ?? null,
    jobStatus: jobCard?.status ?? null,
  };
  res.json(body);
});

const money = (label: string) => z.coerce.number({ message: `Enter the ${label}.` }).min(0, `The ${label} can't be negative.`).max(9_999_999);

const estimateSchema = z.object({
  job_type: z.string().trim().min(1, 'Describe the work required.').max(120),
  notes: z
    .string()
    .trim()
    .max(10_000)
    .nullable()
    .optional()
    .transform((value) => value || null),
  items: z
    .array(
      z.object({
        item_type: z.enum(ESTIMATE_ITEM_TYPES),
        description: z.string().trim().min(1, 'Enter a description.').max(255),
        quantity: z.coerce.number().positive('Quantity must be more than zero.').max(99_999),
        unit_price: money('unit price'),
        vat_rate: z.coerce.number().min(0).max(100),
      }),
    )
    .min(1, 'Add at least one line.')
    .max(100),
});

/**
 * Replace the estimate's lines (PHP estimate-form.php only edited the first line; this edits them all) and keep
 * bookings.estimate_total in step with the VAT-inclusive total, which the diary and dashboard display.
 */
estimatesRouter.put('/:id', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const input = parseBody(estimateSchema, req);
  const companyId = company(req).id;
  const { total } = lineTotals(input.items);

  await db()
    .transaction()
    .execute(async (trx) => {
      await assertNotInvoiced(trx, companyId, id, 'change the estimate');
      const updated = await trx
        .updateTable('bookings')
        .set({ job_type: input.job_type, notes: input.notes, estimate_total: total })
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!updated.numUpdatedRows) throw notFound('Estimate');
      await trx.deleteFrom('estimate_items').where('booking_id', '=', id).where('company_id', '=', companyId).execute();
      await trx
        .insertInto('estimate_items')
        .values(input.items.map((item, index) => ({ ...item, company_id: companyId, booking_id: id, sort_order: index })))
        .execute();
      await audit(req, 'estimate.updated', 'booking', id, trx);
    });
  res.json({ id });
});

const workflowSchema = z.object({ action: z.enum(['send', 'approve']) });

/** PHP booking-workflow.php: mark the estimate sent to the customer, or record their approval. */
estimatesRouter.post('/:id/workflow', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const { action } = parseBody(workflowSchema, req);
  const result = await db()
    .updateTable('bookings')
    .set(
      action === 'send'
        ? { authorisation_status: 'sent' }
        : { authorisation_status: 'approved', authorised_at: new Date() },
    )
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    // An approved estimate can't be sent again (the PHP UI hid the buttons; this enforces it).
    .where('authorisation_status', '<>', 'approved')
    .executeTakeFirst();
  if (!result.numUpdatedRows) {
    const exists = await db().selectFrom('bookings').select('id').where('id', '=', id).where('company_id', '=', company(req).id).executeTakeFirst();
    if (!exists) throw notFound('Estimate');
    throw new HttpError(409, 'This estimate has already been approved.');
  }
  await audit(req, `estimate.${action}`, 'booking', id);
  res.json({ id });
});

/** Deleting an estimate deletes the booking (as PHP delete-record.php did); refused once it has been invoiced. */
estimatesRouter.delete('/:id', requireRole(ROLE_GROUPS.ownerOnly), async (req, res) => {
  const id = idParam(req);
  try {
    const result = await db().deleteFrom('bookings').where('id', '=', id).where('company_id', '=', company(req).id).executeTakeFirst();
    if (!result.numDeletedRows) throw notFound('Estimate');
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      throw new HttpError(409, 'This record cannot be deleted because it is linked to existing workshop history.');
    }
    throw error;
  }
  await audit(req, 'estimate.deleted', 'estimate', id);
  res.status(204).end();
});
