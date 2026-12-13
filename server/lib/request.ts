import { createHash } from 'node:crypto';
import type { Request } from 'express';

/** SHA-256 of the client IP. Raw IPs are never stored (same as the PHP app's request_ip_hash()). */
export function ipHash(req: Request): string {
  return createHash('sha256').update(req.ip ?? 'unknown').digest('hex');
}
