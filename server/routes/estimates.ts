import { Router } from 'express';
import { z } from 'zod';
import type { EstimateDetailResponse, EstimateListRow, EstimateSavedResponse } from '../../shared/api';
import { ESTIMATE_ITEM_TYPES, JOB_CATEGORIES, ROLE_GROUPS, jobCategoryFor, lineTotals } from '../../shared/domain';
import { company, requireRole } from '../auth/middleware';
import { db } from '../db';
import { audit } from '../lib/audit';
import { assertActiveTechnician, endsAfterStart, slotFields } from '../lib/booking-slot';
import { HttpError, idParam, isForeignKeyViolation, notFound, parseBody } from '../lib/http';
import { ensureJobCard } from '../lib/job-cards';
import { assertNotInvoiced, invoiceFor } from '../lib/job-lifecycle';
import { applyVehicleChoice, checkVehicleChoice, existingVehicleFields, hasOwner, newVehicleFields, OWNER_REQUIRED } from '../lib/vehicle-choice';

// An estimate is a booking plus its estimate_items (PHP estimates.php / estimate.php / estimate-form.php /
// booking-workflow.php). Ids are booking ids. An estimate is created either with a booking in the diary, or on its
// own (POST /) as a 'draft' booking with no technician or times, which "Book into diary" (POST /:id/book) fills in.
export const estimatesRouter = Router();

estimatesRouter.get('/', async (req, res) => {
  const rows: EstimateListRow[] = await db()
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .select(['b.id', 'c.full_name as customer', 'v.registration', 'b.job_type', 'b.job_category', 'b.starts_at', 'b.estimate_total', 'b.status', 'b.authorisation_status'])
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
    .leftJoin('technicians as t', (join) => join.onRef('t.id', '=', 'b.technician_id').onRef('t.company_id', '=', 'b.company_id'))
    .select([
      'b.id',
      'b.job_type',
      'b.job_category',
      'b.starts_at',
      'b.ends_at',
      't.name as technician',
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

const estimateFields = {
  job_type: z.string().trim().min(1, 'Describe the work required.').max(120),
  /** Left out: the suggested category for a new estimate, unchanged when editing. */
  job_category: z.enum(JOB_CATEGORIES, { message: 'Choose the kind of job.' }).optional(),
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
};

const estimateSchema = z.object(estimateFields);

const newEstimateSchema = z.discriminatedUnion('vehicle_mode', [
  z.object({ ...estimateFields, ...existingVehicleFields }),
  z.object({ ...estimateFields, ...newVehicleFields }).refine(hasOwner, OWNER_REQUIRED),
]);

/**
 * New estimate without a booking: for a vehicle on file, or a new vehicle for an existing or new customer (as the
 * diary's quick booking). Stored as a 'draft' booking with no technician or times until it is booked in.
 */
estimatesRouter.post('/', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const input = parseBody(newEstimateSchema, req);
  const companyId = company(req).id;
  const checked = await checkVehicleChoice(companyId, input);
  const { total } = lineTotals(input.items);

  const { id, registration } = await db()
    .transaction()
    .execute(async (trx) => {
      const { customerId, vehicleId, registration } = await applyVehicleChoice(trx, companyId, checked);
      const { id } = await trx
        .insertInto('bookings')
        .values({
          company_id: companyId,
          customer_id: customerId,
          vehicle_id: vehicleId,
          technician_id: null,
          job_type: input.job_type,
          job_category: jobCategoryFor(input.job_category, input.job_type),
          starts_at: null,
          ends_at: null,
          status: 'draft',
          notes: input.notes,
          estimate_total: total,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('estimate_items')
        .values(input.items.map((item, index) => ({ ...item, company_id: companyId, booking_id: id, sort_order: index })))
        .execute();
      await audit(req, 'estimate.created', 'booking', id, trx);
      return { id, registration };
    });
  const body: EstimateSavedResponse = { id, message: `Estimate created for ${registration}.` };
  res.status(201).json(body);
});

const bookInSchema = endsAfterStart(z.object(slotFields));

/**
 * "Book into diary": gives an estimate that has no booking its technician and times, confirms it and opens its job
 * card (with the default health checks), exactly as a quick booking would.
 */
estimatesRouter.post('/:id/book', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const id = idParam(req);
  const slot = parseBody(bookInSchema, req);
  const companyId = company(req).id;
  await assertActiveTechnician(slot.technician_id, companyId);

  const registration = await db()
    .transaction()
    .execute(async (trx) => {
      // Lock the row so two people booking the same estimate can't both succeed.
      const estimate = await trx
        .selectFrom('bookings as b')
        .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
        .select(['b.starts_at', 'v.registration'])
        .where('b.id', '=', id)
        .where('b.company_id', '=', companyId)
        .forUpdate('b')
        .executeTakeFirst();
      if (!estimate) throw notFound('Estimate');
      if (estimate.starts_at) throw new HttpError(409, 'This estimate is already booked into the diary.');
      await trx
        .updateTable('bookings')
        .set({ ...slot, status: 'confirmed' })
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .execute();
      await ensureJobCard(companyId, id, trx);
      await audit(req, 'estimate.booked', 'booking', id, trx);
      return estimate.registration;
    });
  const body: EstimateSavedResponse = { id, date: slot.starts_at.slice(0, 10), message: `${registration} booked into the diary.` };
  res.json(body);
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
        .set({
          job_type: input.job_type,
          ...(input.job_category ? { job_category: input.job_category } : {}),
          notes: input.notes,
          estimate_total: total,
        })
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
