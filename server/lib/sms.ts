import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SmsStatus } from '../../shared/domain';
import { config } from '../config';
import { HttpError } from './http';

// Customer SMS via Twilio (PHP customer-sms.php used cURL against the same API). With SMS_TRANSPORT=file, messages are
// written to STORAGE_DIR/sms-outbox/*.json instead, for development and tests.

export const TWILIO_STATUS_PATH = '/api/webhooks/twilio/sms-status';

export class SmsProviderError extends Error {}

export function smsEnabled(): boolean {
  const { SMS_TRANSPORT, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM } = config();
  if (SMS_TRANSPORT === 'file') return true;
  return SMS_TRANSPORT === 'twilio' && !!TWILIO_ACCOUNT_SID && !!TWILIO_AUTH_TOKEN && !!TWILIO_FROM;
}

/** The URL Twilio posts delivery receipts to (and signs), or null when APP_PUBLIC_URL isn't set. */
export function statusCallbackUrl(): string | null {
  const { APP_PUBLIC_URL } = config();
  return APP_PUBLIC_URL ? `${APP_PUBLIC_URL}${TWILIO_STATUS_PATH}` : null;
}

/** Twilio message status -> our sms_messages.status. */
export function mapTwilioStatus(status: string | undefined): SmsStatus {
  switch (status) {
    case 'delivered':
      return 'delivered';
    case 'undelivered':
      return 'undelivered';
    case 'failed':
    case 'canceled':
      return 'failed';
    case 'sending':
    case 'sent':
      return 'sent';
    default:
      return 'queued'; // accepted, queued, scheduled
  }
}

/** Sends one SMS. Throws HttpError 503 if SMS isn't configured, SmsProviderError if the provider rejects it. */
export async function sendSms(to: string, body: string): Promise<{ reference: string; status: SmsStatus }> {
  if (!smsEnabled()) {
    throw new HttpError(503, 'SMS is not set up yet. Add the Twilio settings (see README) and try again.');
  }
  const { SMS_TRANSPORT, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, STORAGE_DIR } = config();

  if (SMS_TRANSPORT === 'file') {
    const reference = `FILE${randomBytes(8).toString('hex')}`;
    const dir = path.join(STORAGE_DIR, 'sms-outbox');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${reference}.json`), JSON.stringify({ to, body, reference }, null, 2));
    return { reference, status: 'sent' };
  }

  const form = new URLSearchParams({ To: to, Body: body });
  if (TWILIO_FROM.startsWith('MG')) form.set('MessagingServiceSid', TWILIO_FROM);
  else form.set('From', TWILIO_FROM);
  const callback = statusCallbackUrl();
  if (callback) form.set('StatusCallback', callback);

  let response: Response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(TWILIO_ACCOUNT_SID)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new SmsProviderError(`Could not reach the SMS provider (${(error as Error).message}).`);
  }
  const data = (await response.json().catch(() => ({}))) as { sid?: string; status?: string; message?: string };
  if (!response.ok || !data.sid) throw new SmsProviderError(data.message ?? `The SMS provider rejected the message (HTTP ${response.status}).`);
  return { reference: data.sid, status: mapTwilioStatus(data.status) };
}

/**
 * Twilio request signature (X-Twilio-Signature): base64 HMAC-SHA1, keyed with the auth token, of the full URL followed
 * by every POST parameter as name+value, sorted by name.
 */
export function twilioSignature(url: string, params: Record<string, string>, authToken: string): string {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

export function verifyTwilioSignature(url: string, params: Record<string, string>, signature: string | undefined): boolean {
  const { TWILIO_AUTH_TOKEN } = config();
  if (!TWILIO_AUTH_TOKEN || !signature) return false;
  const expected = Buffer.from(twilioSignature(url, params, TWILIO_AUTH_TOKEN));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
