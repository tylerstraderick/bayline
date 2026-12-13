import type { Request } from 'express';
import type { Kysely, Transaction } from 'kysely';
import { db } from '../db';
import type { Database } from '../db/types';
import { ipHash } from './request';

/**
 * Record an action in audit_log, e.g. audit(req, 'customer.created', 'customer', id).
 * Action names follow the PHP app: "<entity>.<verb>".
 */
export async function audit(
  req: Request,
  action: string,
  entityType: string | null = null,
  entityId: number | null = null,
  executor: Kysely<Database> | Transaction<Database> = db(),
): Promise<void> {
  await executor
    .insertInto('audit_log')
    .values({
      company_id: req.session.companyId ?? null,
      user_id: req.session.userId ?? null,
      action,
      entity_type: entityType,
      entity_id: entityId,
      ip_hash: ipHash(req),
    })
    .execute();
}
