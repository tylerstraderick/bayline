import { Router, type Request, type RequestHandler } from 'express';
import { sql } from 'kysely';
import multer from 'multer';
import { z } from 'zod';
import type { EmployeeHr, EmployeeResponse, FixedHours, TeamResponse, TeamRow } from '../../shared/api';
import {
  DEFAULT_FIXED_HOURS,
  DEFAULT_ONBOARDING_TASKS,
  EMPLOYMENT_STATUSES,
  HR_DOCUMENT_MAX_BYTES,
  HR_DOCUMENT_TYPES,
  ROLE_GROUPS,
  TECHNICIAN_COLOURS,
  TRAINING_EXPIRY_WARNING_DAYS,
  WORK_PATTERNS,
  formatNiNumber,
  normaliseNiNumber,
  trainingState,
  type TechnicianColour,
} from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { requireCompanyCapacity } from '../lib/capacity';
import { absenceEventsQuery, holidaySummary, loadWorkingPatterns, sicknessSummary, withCosts } from '../lib/hr';
import { hrDecrypt, hrEncrypt, hrEncryptionConfigured } from '../lib/hr-crypto';
import { HttpError, idParam, isForeignKeyViolation, notFound, parseBody } from '../lib/http';
import { deleteFile, openFile, saveFile, sniffDocumentType } from '../lib/storage';
import { addDays, isIsoDate, nowLocal, todayLocal } from '../lib/time';

// Port of team.php, team-member.php, team-form.php, employee-hr.php and employee-documents.php. Employees are the
// technicians table. Everyone can see the team list and basic details; the HR record (contacts, NI number,
// documents, training, absence history) is for owners and managers only, as in PHP.
export const teamRouter = Router();

const management = requireRole(ROLE_GROUPS.management);
const ownerOnly = requireRole(ROLE_GROUPS.ownerOnly);
const canManage = (req: Request) => (ROLE_GROUPS.management as readonly string[]).includes(company(req).role);

async function employeeOr404(companyId: number, id: number) {
  const employee = await db().selectFrom('technicians').select(['id', 'name']).where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
  if (!employee) throw notFound('Employee');
  return employee;
}

const hhmm = (value: string) => value.slice(0, 5);

// List ---------------------------------------------------------------------------------

teamRouter.get('/', async (req, res) => {
  const companyId = company(req).id;
  const manage = canManage(req);
  const today = todayLocal();
  const warningEnd = addDays(today, TRAINING_EXPIRY_WARNING_DAYS);
  const rows = await db()
    .selectFrom('technicians as t')
    .select((eb) => [
      't.id',
      't.name',
      't.colour',
      't.daily_hours',
      't.is_active',
      't.employment_status',
      't.work_pattern',
      't.employment_start',
      eb
        .selectFrom('team_absences as a')
        .select('a.absence_type')
        .whereRef('a.company_id', '=', 't.company_id')
        .whereRef('a.technician_id', '=', 't.id')
        .where('a.status', 'in', ['approved', 'recorded'])
        .where('a.starts_on', '<=', today)
        .where('a.ends_on', '>=', today)
        .orderBy('a.absence_type', 'desc') // sickness before holiday
        .limit(1)
        .as('absence_today'),
      eb
        .selectFrom('employee_onboarding_tasks as o')
        .select((sub) => sub.fn.countAll<number>().as('n'))
        .whereRef('o.company_id', '=', 't.company_id')
        .whereRef('o.technician_id', '=', 't.id')
        .where('o.completed_at', 'is', null)
        .as('onboarding_open'),
      // Courses whose latest record has expired or expires soon (a renewal adds a newer record).
      sql<number>`(select count(*) from (
          select max(r.expires_on) as expires_on from employee_training_records r
          where r.company_id = t.company_id and r.technician_id = t.id
          group by lower(r.course_name)
        ) latest where latest.expires_on <= ${warningEnd})`.as('training_alerts'),
    ])
    .where('t.company_id', '=', companyId)
    .orderBy('t.is_active', 'desc')
    .orderBy('t.name')
    .execute();
  const body: TeamResponse = {
    canManage: manage,
    encryption_configured: hrEncryptionConfigured(),
    rows: rows.map(
      (row): TeamRow => ({
        ...row,
        colour: row.colour as TechnicianColour,
        daily_hours: Number(row.daily_hours),
        absence_today: row.absence_today ?? null,
        onboarding_open: manage ? Number(row.onboarding_open ?? 0) : null,
        training_alerts: manage ? Number(row.training_alerts ?? 0) : null,
      }),
    ),
  };
  res.json(body);
});

// Record -------------------------------------------------------------------------------

teamRouter.get('/:id', async (req, res) => {
  const id = idParam(req);
  const active = company(req);
  const companyId = active.id;
  const today = todayLocal();
  const t = await db().selectFrom('technicians').selectAll().where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
  if (!t) throw notFound('Employee');

  const jobs = await db()
    .selectFrom('bookings')
    .select([
      sql<number>`count(*) filter (where status <> 'cancelled')`.as('assigned'),
      sql<number>`count(*) filter (where status not in ('cancelled', 'complete') and starts_at >= ${nowLocal()})`.as('upcoming'),
    ])
    .where('company_id', '=', companyId)
    .where('technician_id', '=', id)
    .executeTakeFirstOrThrow();

  const body: EmployeeResponse = {
    today,
    employee: {
      id: t.id,
      name: t.name,
      colour: t.colour as TechnicianColour,
      daily_hours: Number(t.daily_hours),
      is_active: t.is_active,
      employment_status: t.employment_status,
      work_pattern: t.work_pattern,
      employment_start: t.employment_start,
      holiday_entitlement: Number(t.holiday_entitlement),
      assigned_jobs: Number(jobs.assigned),
      upcoming_jobs: Number(jobs.upcoming),
    },
    hr: null,
  };
  if (!canManage(req)) {
    res.json(body);
    return;
  }

  const [fixedHours, tasks, training, documents, absences, patterns] = await Promise.all([
    fixedHoursFor(companyId, id),
    db()
      .selectFrom('employee_onboarding_tasks as o')
      .leftJoin('users as u', 'u.id', 'o.completed_by')
      .select(['o.id', 'o.task_name', isoTimestamp('o.completed_at').as('completed_at'), 'u.name as completed_by'])
      .where('o.company_id', '=', companyId)
      .where('o.technician_id', '=', id)
      .orderBy('o.sort_order')
      .orderBy('o.id')
      .execute(),
    db()
      .selectFrom('employee_training_records')
      .select(['id', 'course_name', 'provider', 'qualification_reference', 'completed_on', 'expires_on', 'notes'])
      .where('company_id', '=', companyId)
      .where('technician_id', '=', id)
      .orderBy(sql`expires_on is null`)
      .orderBy('expires_on')
      .orderBy('id', 'desc')
      .execute(),
    db()
      .selectFrom('employee_documents as d')
      .leftJoin('users as u', 'u.id', 'd.uploaded_by')
      .select(['d.id', 'd.document_type', 'd.original_name', 'd.mime_type', 'd.file_size', isoTimestamp('d.uploaded_at').as('uploaded_at'), 'u.name as uploaded_by'])
      .where('d.company_id', '=', companyId)
      .where('d.technician_id', '=', id)
      .orderBy('d.uploaded_at', 'desc')
      .execute(),
    absenceEventsQuery(companyId).where('a.technician_id', '=', id).orderBy('a.starts_on', 'desc').limit(30).execute(),
    loadWorkingPatterns(companyId, [id]),
  ]);
  const pattern = patterns.get(id);
  const warningEnd = addDays(today, TRAINING_EXPIRY_WARNING_DAYS);
  const ni = t.ni_number_encrypted ? hrDecrypt(t.ni_number_encrypted) : null;
  const hr: EmployeeHr = {
    payroll_number: t.payroll_number,
    home_address: t.home_address,
    emergency_contact_name: t.emergency_contact_name,
    emergency_contact_phone: t.emergency_contact_phone,
    next_of_kin_name: t.next_of_kin_name,
    next_of_kin_relationship: t.next_of_kin_relationship,
    next_of_kin_phone: t.next_of_kin_phone,
    next_of_kin_address: t.next_of_kin_address,
    ni: { recorded: Boolean(t.ni_number_encrypted), last_two: ni ? ni.replace(/\s+/g, '').slice(-2).toUpperCase() : null },
    encryption_configured: hrEncryptionConfigured(),
    fixed_hours: fixedHours,
    tasks,
    training: training.map((row) => ({ ...row, state: trainingState(row.expires_on, today, warningEnd) })),
    documents,
    absences: await withCosts(companyId, absences, true),
    holiday: await holidaySummary(active, id, Number(t.holiday_entitlement), pattern, today),
    sickness: await sicknessSummary(companyId, id, pattern, today),
  };
  res.json({ ...body, hr });
});

async function fixedHoursFor(companyId: number, technicianId: number): Promise<FixedHours[]> {
  const rows = await db()
    .selectFrom('employee_fixed_hours')
    .select(['weekday', 'starts_at', 'ends_at', 'break_minutes'])
    .where('company_id', '=', companyId)
    .where('technician_id', '=', technicianId)
    .orderBy('weekday')
    .execute();
  return rows.map((row) => ({ ...row, starts_at: hhmm(row.starts_at), ends_at: hhmm(row.ends_at) }));
}

// Create / edit ----------------------------------------------------------------------------

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use ${max} characters or fewer.`)
    .nullish()
    .transform((value) => value || null);
const optionalDate = z
  .string()
  .nullish()
  .refine((value) => !value || isIsoDate(value), 'Enter a valid date.')
  .transform((value) => value || null);
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:00)?$/, 'Enter a time.')
  .transform(hhmm);
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

const fixedHoursSchema = z
  .object({
    weekday: z.number().int().min(1).max(7),
    starts_at: time,
    ends_at: time,
    break_minutes: z.coerce.number().int().min(0).max(600),
  })
  .refine((value) => minutes(value.ends_at) > minutes(value.starts_at), { message: 'Finish after the start time.', path: ['ends_at'] })
  .refine((value) => value.break_minutes < minutes(value.ends_at) - minutes(value.starts_at), {
    message: 'The break is longer than the shift.',
    path: ['break_minutes'],
  });

const employeeSchema = z.object({
  name: z.string().trim().min(1, 'Enter their full name.').max(120),
  payroll_number: optionalText(60),
  // Blank keeps the number already saved (it is never sent back to the browser in full).
  ni_number: z
    .string()
    .nullish()
    .refine((value) => !value?.trim() || normaliseNiNumber(value) !== null, 'Enter a valid National Insurance number, e.g. QQ 12 34 56 C.')
    .transform((value) => (value?.trim() ? normaliseNiNumber(value) : null)),
  home_address: optionalText(2000),
  emergency_contact_name: optionalText(120),
  emergency_contact_phone: optionalText(40),
  next_of_kin_name: optionalText(120),
  next_of_kin_relationship: optionalText(80),
  next_of_kin_phone: optionalText(40),
  next_of_kin_address: optionalText(2000),
  employment_start: optionalDate,
  employment_status: z.enum(EMPLOYMENT_STATUSES, { message: 'Choose a status.' }),
  work_pattern: z.enum(WORK_PATTERNS, { message: 'Choose a working pattern.' }),
  daily_hours: z.coerce.number({ message: 'Enter the daily hours.' }).min(1, 'At least 1 hour.').max(24, 'At most 24 hours.'),
  holiday_entitlement: z.coerce.number({ message: 'Enter the entitlement.' }).min(0, 'Enter 0 or more.').max(9999),
  colour: z.enum(TECHNICIAN_COLOURS, { message: 'Choose a diary colour.' }),
  is_active: z.boolean(),
  fixed_hours: z
    .array(fixedHoursSchema)
    .max(7)
    .refine((days) => new Set(days.map((day) => day.weekday)).size === days.length, 'Each day can only appear once.')
    .optional(),
});
type EmployeeInput = z.infer<typeof employeeSchema>;

function employeeColumns(input: EmployeeInput) {
  return {
    name: input.name,
    payroll_number: input.payroll_number,
    home_address: input.home_address,
    emergency_contact_name: input.emergency_contact_name,
    emergency_contact_phone: input.emergency_contact_phone,
    next_of_kin_name: input.next_of_kin_name,
    next_of_kin_relationship: input.next_of_kin_relationship,
    next_of_kin_phone: input.next_of_kin_phone,
    next_of_kin_address: input.next_of_kin_address,
    employment_start: input.employment_start,
    employment_status: input.employment_status,
    work_pattern: input.work_pattern,
    daily_hours: input.daily_hours,
    holiday_entitlement: input.holiday_entitlement,
    colour: input.colour,
    // Leavers can't be booked in the diary.
    is_active: input.employment_status === 'leaver' ? false : input.is_active,
  };
}

teamRouter.post('/', management, async (req, res) => {
  const input = parseBody(employeeSchema, req);
  const companyId = company(req).id;
  const columns = employeeColumns(input);
  if (columns.is_active) await requireCompanyCapacity(companyId, 'mechanic');
  const niEncrypted = input.ni_number ? hrEncrypt(input.ni_number) : null;

  const id = await db()
    .transaction()
    .execute(async (trx) => {
      const { id } = await trx
        .insertInto('technicians')
        .values({ company_id: companyId, ...columns, ni_number_encrypted: niEncrypted })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('employee_onboarding_tasks')
        .values(DEFAULT_ONBOARDING_TASKS.map((task_name, index) => ({ company_id: companyId, technician_id: id, task_name, sort_order: (index + 1) * 10 })))
        .execute();
      const hours = input.work_pattern === 'fixed' ? (input.fixed_hours ?? DEFAULT_FIXED_HOURS) : [];
      if (hours.length) {
        await trx
          .insertInto('employee_fixed_hours')
          .values(hours.map((day) => ({ company_id: companyId, technician_id: id, ...day })))
          .execute();
      }
      await audit(req, 'employee.onboarded', 'technician', id, trx);
      return id;
    });
  res.status(201).json({ id });
});

teamRouter.put('/:id', management, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(employeeSchema, req);
  const companyId = company(req).id;
  const existing = await db().selectFrom('technicians').select('is_active').where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
  if (!existing) throw notFound('Employee');
  const columns = employeeColumns(input);
  // Reactivating someone takes a place on the plan, like adding them.
  if (columns.is_active && !existing.is_active) await requireCompanyCapacity(companyId, 'mechanic');
  const niEncrypted = input.ni_number ? hrEncrypt(input.ni_number) : undefined;

  await db()
    .transaction()
    .execute(async (trx) => {
      await trx
        .updateTable('technicians')
        .set({ ...columns, ...(niEncrypted ? { ni_number_encrypted: niEncrypted } : {}) })
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .execute();
      if (input.work_pattern === 'fixed' && input.fixed_hours) {
        await trx.deleteFrom('employee_fixed_hours').where('company_id', '=', companyId).where('technician_id', '=', id).execute();
        if (input.fixed_hours.length) {
          await trx
            .insertInto('employee_fixed_hours')
            .values(input.fixed_hours.map((day) => ({ company_id: companyId, technician_id: id, ...day })))
            .execute();
        }
      }
      await audit(req, 'employee.updated', 'technician', id, trx);
    });
  res.json({ id });
});

teamRouter.delete('/:id', ownerOnly, async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  const employee = await employeeOr404(companyId, id);
  const files = await db().selectFrom('employee_documents').select('stored_name').where('company_id', '=', companyId).where('technician_id', '=', id).execute();
  try {
    await db().deleteFrom('technicians').where('id', '=', id).where('company_id', '=', companyId).execute();
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      throw new HttpError(409, `${employee.name} has jobs in the workshop diary, so their record can't be deleted. Mark them as a leaver instead.`);
    }
    throw error;
  }
  await Promise.all(files.map((file) => deleteFile('hr-documents', file.stored_name)));
  await audit(req, 'employee.deleted', 'technician', id);
  res.status(204).end();
});

/** The full NI number, on request. Every view is audited. */
teamRouter.get('/:id/ni', management, async (req, res) => {
  const id = idParam(req);
  const row = await db()
    .selectFrom('technicians')
    .select('ni_number_encrypted')
    .where('id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!row) throw notFound('Employee');
  if (!row.ni_number_encrypted) throw new HttpError(404, 'No National Insurance number is recorded.');
  if (!hrEncryptionConfigured()) throw new HttpError(503, 'HR encryption is not set up. Ask your administrator to set HR_ENCRYPTION_KEY.');
  const ni = hrDecrypt(row.ni_number_encrypted);
  if (!ni) throw new HttpError(500, 'The National Insurance number could not be decrypted. Check HR_ENCRYPTION_KEY is the key it was saved with.');
  await audit(req, 'employee.ni.viewed', 'technician', id);
  res.set('Cache-Control', 'no-store').json({ ni_number: formatNiNumber(ni.replace(/\s+/g, '').toUpperCase()) });
});

// Onboarding checklist -----------------------------------------------------------------------

const taskSchema = z.object({ task_name: z.string().trim().min(1, 'Describe the task.').max(180) });

teamRouter.post('/:id/tasks', management, async (req, res) => {
  const id = idParam(req);
  const { task_name } = parseBody(taskSchema, req);
  const companyId = company(req).id;
  await employeeOr404(companyId, id);
  const last = await db()
    .selectFrom('employee_onboarding_tasks')
    .select((eb) => eb.fn.max('sort_order').as('max'))
    .where('company_id', '=', companyId)
    .where('technician_id', '=', id)
    .executeTakeFirst();
  const { id: taskId } = await db()
    .insertInto('employee_onboarding_tasks')
    .values({ company_id: companyId, technician_id: id, task_name, sort_order: Number(last?.max ?? 0) + 10 })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'employee.task.added', 'technician', id);
  res.status(201).json({ id: taskId });
});

teamRouter.post('/:id/tasks/:taskId/toggle', management, async (req, res) => {
  const id = idParam(req);
  const result = await db()
    .updateTable('employee_onboarding_tasks')
    .set({
      completed_at: sql<Date | null>`case when completed_at is null then now() else null end`,
      completed_by: sql<number | null>`case when completed_at is null then ${userId(req)}::bigint else null end`,
    })
    .where('id', '=', idParam(req, 'taskId'))
    .where('technician_id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numUpdatedRows) throw notFound('Task');
  await audit(req, 'employee.task.toggled', 'technician', id);
  res.json({ ok: true });
});

teamRouter.delete('/:id/tasks/:taskId', management, async (req, res) => {
  const id = idParam(req);
  const result = await db()
    .deleteFrom('employee_onboarding_tasks')
    .where('id', '=', idParam(req, 'taskId'))
    .where('technician_id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numDeletedRows) throw notFound('Task');
  await audit(req, 'employee.task.removed', 'technician', id);
  res.status(204).end();
});

// Training -----------------------------------------------------------------------------------

const trainingSchema = z
  .object({
    course_name: z.string().trim().min(1, 'Enter the course or qualification.').max(180),
    provider: optionalText(160),
    qualification_reference: optionalText(120),
    completed_on: optionalDate,
    expires_on: optionalDate,
    notes: optionalText(500),
  })
  .refine((value) => !value.completed_on || !value.expires_on || value.expires_on >= value.completed_on, {
    message: 'The expiry date is before the completion date.',
    path: ['expires_on'],
  });

teamRouter.post('/:id/training', management, async (req, res) => {
  const id = idParam(req);
  const input = parseBody(trainingSchema, req);
  const companyId = company(req).id;
  await employeeOr404(companyId, id);
  const { id: recordId } = await db()
    .insertInto('employee_training_records')
    .values({ company_id: companyId, technician_id: id, ...input })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(req, 'employee.training.added', 'technician', id);
  res.status(201).json({ id: recordId });
});

teamRouter.delete('/:id/training/:recordId', management, async (req, res) => {
  const id = idParam(req);
  const result = await db()
    .deleteFrom('employee_training_records')
    .where('id', '=', idParam(req, 'recordId'))
    .where('technician_id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!result.numDeletedRows) throw notFound('Training record');
  await audit(req, 'employee.training.removed', 'technician', id);
  res.status(204).end();
});

// Protected documents ----------------------------------------------------------------------------

const upload = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: HR_DOCUMENT_MAX_BYTES, files: 1, fields: 5 } });
const UPLOAD_RULE = 'Use a PDF, JPG or PNG file up to 10 MB.';

const singleDocument: RequestHandler = (req, res, next) => {
  upload.single('document')(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) return next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, UPLOAD_RULE));
    next(error);
  });
};

teamRouter.post('/:id/documents', management, singleDocument, async (req, res) => {
  const id = idParam(req);
  const companyId = company(req).id;
  await employeeOr404(companyId, id);
  const type = req.body?.document_type;
  if (!(HR_DOCUMENT_TYPES as readonly string[]).includes(type)) {
    throw new HttpError(422, 'Choose the document type.', { fields: { document_type: 'Choose the document type.' } });
  }
  const file = req.file;
  if (!file) throw new HttpError(422, 'Choose a file to upload.', { fields: { document: 'Choose a file to upload.' } });
  const mime = sniffDocumentType(file.buffer);
  if (!mime) throw new HttpError(422, UPLOAD_RULE, { fields: { document: 'Unsupported file type.' } });

  const storedName = await saveFile('hr-documents', file.buffer);
  try {
    const { id: documentId } = await db()
      .insertInto('employee_documents')
      .values({
        company_id: companyId,
        technician_id: id,
        document_type: type,
        original_name: file.originalname.replace(/[\\/\r\n"]/g, '_').slice(0, 255) || 'document',
        stored_name: storedName,
        mime_type: mime,
        file_size: file.size,
        uploaded_by: userId(req),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(req, 'employee.document.uploaded', 'technician', id);
    res.status(201).json({ id: documentId });
  } catch (error) {
    await deleteFile('hr-documents', storedName);
    throw error;
  }
});

/** Opens a document (PHP listed documents but had no way to open them). Every view is audited. */
teamRouter.get('/:id/documents/:documentId', management, async (req, res) => {
  const id = idParam(req);
  const document = await db()
    .selectFrom('employee_documents')
    .select(['stored_name', 'mime_type', 'original_name', 'file_size'])
    .where('id', '=', idParam(req, 'documentId'))
    .where('technician_id', '=', id)
    .where('company_id', '=', company(req).id)
    .executeTakeFirst();
  if (!document) throw notFound('Document');
  const stream = openFile('hr-documents', document.stored_name);
  if (!stream) throw new HttpError(404, 'The document file is missing from storage.');
  await audit(req, 'employee.document.viewed', 'technician', id);
  const ascii = document.original_name.replace(/[^\w.\- ]/g, '_');
  res.set({
    'Content-Type': document.mime_type,
    'Content-Length': String(document.file_size),
    'Content-Disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(document.original_name)}`,
    'Cache-Control': 'private, no-store',
  });
  stream.pipe(res);
});

teamRouter.delete('/:id/documents/:documentId', management, async (req, res) => {
  const id = idParam(req);
  const document = await db()
    .deleteFrom('employee_documents')
    .where('id', '=', idParam(req, 'documentId'))
    .where('technician_id', '=', id)
    .where('company_id', '=', company(req).id)
    .returning('stored_name')
    .executeTakeFirst();
  if (!document) throw notFound('Document');
  await deleteFile('hr-documents', document.stored_name);
  await audit(req, 'employee.document.removed', 'technician', id);
  res.status(204).end();
});
