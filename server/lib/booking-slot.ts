import { z } from 'zod';
import { db } from '../db';
import { HttpError } from './http';
import { toWallClock } from './time';

/** A wall-clock "YYYY-MM-DD HH:MM:SS" from the form's datetime value (see "Dates and times" in AGENTS.md). */
export const wallClock = (label: string) =>
  z.string().transform((value, ctx) => {
    const parsed = toWallClock(value);
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: `Enter a valid ${label} date and time.` });
      return z.NEVER;
    }
    return parsed;
  });

/** Technician and times: what puts a job in the diary (quick booking, booking edit, booking an estimate). */
export const slotFields = {
  technician_id: z.coerce.number().int().positive('Choose a technician.'),
  starts_at: wallClock('start'),
  ends_at: wallClock('end'),
};

export function endsAfterStart<T extends { starts_at: string; ends_at: string }>(schema: z.ZodType<T>) {
  return schema.refine((value) => value.ends_at > value.starts_at, {
    message: 'The end time must be after the start time.',
    path: ['ends_at'],
  });
}

export async function assertActiveTechnician(technicianId: number, companyId: number) {
  const tech = await db()
    .selectFrom('technicians')
    .select('id')
    .where('id', '=', technicianId)
    .where('company_id', '=', companyId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!tech) throw new HttpError(422, 'Choose a technician.', { fields: { technician_id: 'Choose a technician.' } });
}
