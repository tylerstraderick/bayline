import { Router, type RequestHandler } from 'express';
import { sql, type NotNull } from 'kysely';
import multer from 'multer';
import { z } from 'zod';
import type { JobCardResponse } from '../../shared/api';
import { INSPECTION_RESULTS, JOB_ACTIONS, ROLE_GROUPS, WORKFLOW_STAGES } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { ensureJobCard, findJobCardId } from '../lib/job-cards';
import { assertScheduled, invoiceFor, reopenBooking } from '../lib/job-lifecycle';
import { deleteFile, openFile, saveFile, sniffImageType } from '../lib/storage';

// Port of job-card.php, job-action.php, inspection-action.php, job-record-action.php and job-photo.php.
// Job cards are addressed by BOOKING id (/api/job-cards/:bookingId), as in the PHP app.
export const jobCardsRouter = Router();
export const jobPhotosRouter = Router();

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const workshopOnly = requireRole(ROLE_GROUPS.workshop);

jobCardsRouter.get('/:bookingId', async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const companyId = company(req).id;
  await assertScheduled(db(), companyId, bookingId);

  const booking = await db()
    .selectFrom('bookings as b')
    .innerJoin('customers as c', (join) => join.onRef('c.id', '=', 'b.customer_id').onRef('c.company_id', '=', 'b.company_id'))
    .innerJoin('vehicles as v', (join) => join.onRef('v.id', '=', 'b.vehicle_id').onRef('v.company_id', '=', 'b.company_id'))
    .innerJoin('technicians as t', (join) => join.onRef('t.id', '=', 'b.technician_id').onRef('t.company_id', '=', 'b.company_id'))
    .select(['b.id', 'b.job_type', 'b.job_category', 'b.starts_at', 'b.status', 'b.authorisation_status', 'c.full_name', 'v.registration', 'v.make_model', 't.name as technician'])
    .where('b.id', '=', bookingId)
    .where('b.company_id', '=', companyId)
    .$narrowType<{ starts_at: NotNull }>()
    .executeTakeFirst();
  if (!booking) throw notFound('Booking');

  const stockOptions = await db()
    .selectFrom('stock_items')
    .select(['id', 'sku', 'name', 'quantity'])
    .where('company_id', '=', companyId)
    .where('is_active', '=', true)
    .where('quantity', '>', 0)
    .orderBy('name')
    .execute();

  const invoice = (await invoiceFor(db(), companyId, bookingId)) ?? null;
  const card = await db()
    .selectFrom('job_cards')
    .select(['id', 'status'])
    .where('booking_id', '=', bookingId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!card) {
    const body: JobCardResponse = { booking, jobCard: null, stockOptions, invoice };
    res.json(body);
    return;
  }

  const [timer, inspections, notes, photos, parts] = await Promise.all([
    db()
      .selectFrom('job_timers')
      .select([
        sql<number>`coalesce(sum(extract(epoch from (coalesce(stopped_at, now()) - started_at))), 0)`.as('seconds'),
        sql<number>`count(*) filter (where stopped_at is null)`.as('running'),
      ])
      .where('job_card_id', '=', card.id)
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow(),
    db()
      .selectFrom('inspections')
      .select(['id', 'item', 'result'])
      .where('job_card_id', '=', card.id)
      .where('company_id', '=', companyId)
      .orderBy('id')
      .execute(),
    db()
      .selectFrom('job_notes as n')
      .leftJoin('users as u', 'u.id', 'n.user_id')
      .select(['n.id', 'n.note', 'u.name as user_name', isoTimestamp('n.created_at').as('created_at')])
      .where('n.job_card_id', '=', card.id)
      .where('n.company_id', '=', companyId)
      .orderBy('n.created_at', 'desc')
      .orderBy('n.id', 'desc')
      .execute(),
    db()
      .selectFrom('job_attachments')
      .select(['id', 'caption', 'original_name'])
      .where('job_card_id', '=', card.id)
      .where('company_id', '=', companyId)
      .orderBy('uploaded_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    db()
      .selectFrom('job_parts as p')
      .innerJoin('stock_items as s', (join) => join.onRef('s.id', '=', 'p.stock_item_id').onRef('s.company_id', '=', 'p.company_id'))
      .select(['p.id', 's.name', 's.sku', 'p.quantity'])
      .where('p.job_card_id', '=', card.id)
      .where('p.company_id', '=', companyId)
      .orderBy('p.used_at', 'desc')
      .orderBy('p.id', 'desc')
      .execute(),
  ]);

  const body: JobCardResponse = {
    booking,
    jobCard: {
      id: card.id,
      status: card.status,
      seconds: Math.floor(Number(timer.seconds)),
      running: Number(timer.running) > 0,
      inspections,
      notes,
      photos,
      parts,
    },
    stockOptions,
    invoice,
  };
  res.json(body);
});

/** Opens a job card for a booking that doesn't have one yet. Idempotent. */
jobCardsRouter.post('/:bookingId', workshopOnly, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const jobCardId = await ensureJobCard(company(req).id, bookingId);
  await audit(req, 'job.opened', 'booking', bookingId);
  res.status(201).json({ id: jobCardId });
});

const actionSchema = z.object({ action: z.enum(JOB_ACTIONS) });

/** PHP job-action.php: start / pause / complete, with time tracked in job_timers. */
jobCardsRouter.post('/:bookingId/actions', workshopOnly, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const { action } = parseBody(actionSchema, req);
  const companyId = company(req).id;

  await db()
    .transaction()
    .execute(async (trx) => {
      const jobId = await ensureJobCard(companyId, bookingId, trx);
      // Lock the card so concurrent clicks can't start two timers.
      await trx.selectFrom('job_cards').select('id').where('id', '=', jobId).forUpdate().executeTakeFirstOrThrow();
      const stopTimers = () =>
        trx
          .updateTable('job_timers')
          .set({ stopped_at: sql<Date>`now()` })
          .where('job_card_id', '=', jobId)
          .where('company_id', '=', companyId)
          .where('stopped_at', 'is', null)
          .execute();

      if (action === 'start') {
        // Starting a completed job reopens it: the booking goes back into the workshop (refused once invoiced).
        const reopened = await reopenBooking(trx, companyId, bookingId);
        await trx
          .updateTable('job_cards')
          .set({ status: 'in_progress', started_at: sql<Date>`coalesce(started_at, now())` })
          .where('id', '=', jobId)
          .execute();
        const running = await trx
          .selectFrom('job_timers')
          .select('id')
          .where('job_card_id', '=', jobId)
          .where('stopped_at', 'is', null)
          .executeTakeFirst();
        if (!running) {
          await trx
            .insertInto('job_timers')
            .values({ company_id: companyId, job_card_id: jobId, user_id: userId(req), started_at: sql<Date>`now()` })
            .execute();
        }
        // Keep the workshop board in step (the PHP app left the board card where it was).
        await trx
          .updateTable('bookings')
          .set({ workflow_stage: 'in_progress' })
          .where('id', '=', bookingId)
          .where('company_id', '=', companyId)
          // A reopened job comes back from Ready/Collected; otherwise only earlier stages move forward.
          .where('workflow_stage', 'in', reopened ? [...WORKFLOW_STAGES] : ['awaiting_arrival', 'checked_in', 'waiting_parts', 'waiting_authorisation', 'quality_check'])
          .execute();
      } else if (action === 'pause') {
        await stopTimers();
        await trx.updateTable('job_cards').set({ status: 'paused', paused_at: sql<Date>`now()` }).where('id', '=', jobId).execute();
      } else {
        await stopTimers();
        await trx.updateTable('job_cards').set({ status: 'complete', completed_at: sql<Date>`now()` }).where('id', '=', jobId).execute();
        await trx
          .updateTable('bookings')
          .set({ status: 'complete', completed_at: sql<Date>`now()` })
          .where('id', '=', bookingId)
          .where('company_id', '=', companyId)
          .execute();
        // The vehicle is now ready for the customer (unless it has already been collected).
        await trx
          .updateTable('bookings')
          .set({ workflow_stage: 'ready_collection' })
          .where('id', '=', bookingId)
          .where('company_id', '=', companyId)
          .where('workflow_stage', '<>', 'collected')
          .execute();
      }
      await audit(req, `job.${action}`, 'booking', bookingId, trx);
    });
  res.json({ ok: true });
});

const inspectionSchema = z.object({ result: z.enum(INSPECTION_RESULTS) });

/** PHP inspection-action.php. */
jobCardsRouter.put('/:bookingId/inspections/:inspectionId', workshopOnly, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const inspectionId = idParam(req, 'inspectionId');
  const { result } = parseBody(inspectionSchema, req);
  const companyId = company(req).id;
  const jobId = await findJobCardId(companyId, bookingId);
  if (!jobId) throw notFound('Job card');
  const updated = await db()
    .updateTable('inspections')
    .set({ result })
    .where('id', '=', inspectionId)
    .where('job_card_id', '=', jobId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!updated.numUpdatedRows) throw notFound('Check');
  res.json({ ok: true });
});

const noteSchema = z.object({ note: z.string().trim().min(1, 'Write a note first.').max(10_000) });

jobCardsRouter.post('/:bookingId/notes', workshopOnly, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const { note } = parseBody(noteSchema, req);
  const companyId = company(req).id;
  const jobId = await ensureJobCard(companyId, bookingId);
  await db().insertInto('job_notes').values({ company_id: companyId, job_card_id: jobId, user_id: userId(req), note }).execute();
  await audit(req, 'job.record.note', 'booking', bookingId);
  res.status(201).json({ ok: true });
});

const partSchema = z.object({
  stock_item_id: z.coerce.number().int().positive('Choose a stock item.'),
  quantity: z.coerce
    .number()
    .positive('Quantity must be greater than zero.')
    .max(99_999)
    .transform((value) => Math.round(value * 100) / 100),
});

/** Records a part used and takes it out of stock, with a stock movement for the audit trail. */
jobCardsRouter.post('/:bookingId/parts', workshopOnly, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const { stock_item_id, quantity } = parseBody(partSchema, req);
  const companyId = company(req).id;

  await db()
    .transaction()
    .execute(async (trx) => {
      const jobId = await ensureJobCard(companyId, bookingId, trx);
      const stock = await trx
        .selectFrom('stock_items')
        .select(['quantity', 'cost_price', 'sale_price'])
        .where('id', '=', stock_item_id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!stock) throw new HttpError(422, 'Choose a stock item.', { fields: { stock_item_id: 'Choose a stock item.' } });
      if (quantity > stock.quantity) {
        throw new HttpError(422, 'There is not enough stock available.', {
          fields: { quantity: `Only ${stock.quantity} available.` },
        });
      }
      await trx
        .updateTable('stock_items')
        .set((eb) => ({ quantity: eb('quantity', '-', quantity) }))
        .where('id', '=', stock_item_id)
        .where('company_id', '=', companyId)
        .execute();
      await trx
        .insertInto('job_parts')
        .values({
          company_id: companyId,
          job_card_id: jobId,
          stock_item_id,
          quantity,
          unit_cost: stock.cost_price,
          unit_price: stock.sale_price,
          added_by: userId(req),
        })
        .execute();
      await trx
        .insertInto('stock_movements')
        .values({
          company_id: companyId,
          stock_item_id,
          booking_id: bookingId,
          movement_type: 'allocation',
          quantity: -quantity,
          reference: `Job card #${String(bookingId).padStart(5, '0')}`,
        })
        .execute();
      await audit(req, 'job.record.part', 'booking', bookingId, trx);
    });
  res.status(201).json({ ok: true });
});

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 5 } });

/** Wraps multer so oversize/malformed uploads become friendly 4xx errors. */
const singlePhoto: RequestHandler = (req, res, next) => {
  upload.single('photo')(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      return next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, 'Use a JPG, PNG or WebP image up to 10 MB.'));
    }
    next(error);
  });
};

jobCardsRouter.post('/:bookingId/photos', workshopOnly, singlePhoto, async (req, res) => {
  const bookingId = idParam(req, 'bookingId');
  const companyId = company(req).id;
  const file = req.file;
  if (!file) throw new HttpError(422, 'Choose a photo to upload.', { fields: { photo: 'Choose a photo to upload.' } });
  const mime = sniffImageType(file.buffer);
  if (!mime) throw new HttpError(422, 'Use a JPG, PNG or WebP image up to 10 MB.', { fields: { photo: 'Unsupported file type.' } });
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim().slice(0, 255) || null : null;

  const jobId = await ensureJobCard(companyId, bookingId);
  const storedName = await saveFile('job-photos', file.buffer);
  try {
    await db()
      .insertInto('job_attachments')
      .values({
        company_id: companyId,
        job_card_id: jobId,
        original_name: file.originalname.replace(/[\\/\r\n"]/g, '_').slice(0, 255) || 'photo',
        stored_name: storedName,
        mime_type: mime,
        file_size: file.size,
        caption,
        uploaded_by: userId(req),
      })
      .execute();
  } catch (error) {
    await deleteFile('job-photos', storedName);
    throw error;
  }
  await audit(req, 'job.record.photo', 'booking', bookingId);
  res.status(201).json({ ok: true });
});

/** Streams a job photo (PHP job-photo.php). Company-scoped like every other read. */
jobPhotosRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const photo = await db()
    .selectFrom('job_attachments as a')
    .innerJoin('job_cards as j', (join) => join.onRef('j.id', '=', 'a.job_card_id').onRef('j.company_id', '=', 'a.company_id'))
    .select(['a.stored_name', 'a.mime_type', 'a.original_name', 'a.file_size'])
    .where('a.id', '=', id)
    .where('a.company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!photo) throw notFound('Photo');
  const stream = openFile('job-photos', photo.stored_name);
  if (!stream) throw new HttpError(404, 'Photo file missing.');
  res.set({
    'Content-Type': photo.mime_type,
    'Content-Length': String(photo.file_size),
    'Content-Disposition': `inline; filename="${photo.original_name.replace(/[^\w.\- ]/g, '_')}"`,
    'Cache-Control': 'private, max-age=3600',
  });
  stream.pipe(res);
});
