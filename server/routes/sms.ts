import express, { Router, type Request } from 'express';
import { z } from 'zod';
import type { CustomerSmsResponse, SmsMessage } from '../../shared/api';
import { ROLE_GROUPS, SMS_MAX_LENGTH, normaliseMobile, type SmsStatus } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { HttpError, idParam, notFound, parseBody } from '../lib/http';
import { mapTwilioStatus, sendSms, smsEnabled, SmsProviderError, statusCallbackUrl, verifyTwilioSignature } from '../lib/sms';

// Port of customer-sms.php: /api/customers/:id/sms (mounted under the company API), plus the Twilio delivery-receipt
// webhook (mounted outside the session/CSRF stack, authenticated by Twilio's request signature instead).
export const customerSmsRouter = Router({ mergeParams: true });
export const smsWebhookRouter = Router();

function templates(customerName: string, companyName: string) {
  const first = customerName.trim().split(/\s+/)[0] || customerName;
  return [
    { label: 'Appointment reminder', text: `Hello ${first}, this is a reminder about your appointment with ${companyName}.` },
    { label: 'Vehicle ready', text: `Hello ${first}, your vehicle is ready for collection from ${companyName}.` },
    { label: 'Authorisation required', text: `Hello ${first}, please contact ${companyName} about authorising work on your vehicle.` },
  ];
}

async function loadCustomer(customerId: number, companyId: number) {
  const customer = await db()
    .selectFrom('customers')
    .select(['id', 'full_name', 'phone'])
    .where('id', '=', customerId)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!customer) throw notFound('Customer');
  return customer;
}

customerSmsRouter.get('/', async (req, res) => {
  const { id: companyId, name: companyName } = company(req);
  const customer = await loadCustomer(idParam(req), companyId);
  const messages: SmsMessage[] = await db()
    .selectFrom('sms_messages as m')
    .leftJoin('users as u', 'u.id', 'm.user_id')
    .select(['m.id', 'm.recipient', 'm.message', 'm.status', 'm.error_message', 'u.name as sent_by', isoTimestamp('m.created_at').as('created_at')])
    .where('m.customer_id', '=', customer.id)
    .where('m.company_id', '=', companyId)
    .orderBy('m.created_at', 'desc')
    .orderBy('m.id', 'desc')
    .limit(50)
    .execute();
  const body: CustomerSmsResponse = {
    customer,
    recipient: normaliseMobile(customer.phone),
    smsEnabled: smsEnabled(),
    templates: templates(customer.full_name, companyName),
    messages,
  };
  res.json(body);
});

const sendSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Write a message.')
    .max(SMS_MAX_LENGTH, `Keep the message to ${SMS_MAX_LENGTH} characters or fewer.`),
});

customerSmsRouter.post('/', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const { message } = parseBody(sendSchema, req);
  const { id, status, recipient } = await sendCustomerSms(req, idParam(req), message);
  res.status(201).json({ id, status, message: `SMS sent to ${recipient}.` });
});

/**
 * Sends an SMS to a customer of the request's company and logs it in sms_messages (every attempt the provider saw,
 * as the PHP app did). Throws 422 if the customer has no usable mobile number, 503 if SMS isn't set up, and 502 if
 * the provider rejects it. Shared by the customer SMS page and reminders.
 */
export async function sendCustomerSms(req: Request, customerId: number, message: string) {
  const companyId = company(req).id;
  const customer = await loadCustomer(customerId, companyId);
  const recipient = normaliseMobile(customer.phone);
  if (!recipient) {
    throw new HttpError(422, `${customer.full_name} doesn't have a valid mobile number. Update their telephone number first.`);
  }

  let status: SmsStatus;
  let reference: string | null = null;
  let errorMessage: string | null = null;
  try {
    ({ status, reference } = await sendSms(recipient, message));
  } catch (error) {
    if (!(error instanceof SmsProviderError)) throw error; // not configured etc.: nothing was attempted
    status = 'failed';
    errorMessage = error.message.slice(0, 500);
  }

  // Every attempt the provider saw is logged, as the PHP app did.
  const { id } = await db()
    .insertInto('sms_messages')
    .values({
      company_id: companyId,
      customer_id: customer.id,
      user_id: userId(req),
      recipient,
      message,
      provider: 'twilio',
      provider_reference: reference,
      status,
      error_message: errorMessage,
      sent_at: status === 'failed' ? null : new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  if (status === 'failed') throw new HttpError(502, `The SMS could not be sent: ${errorMessage}`);
  await audit(req, 'customer.sms.sent', 'customer', customer.id);
  return { id, status, recipient };
}

// Delivery receipts -----------------------------------------------------------------------

/** Later statuses never go backwards when Twilio's callbacks arrive out of order. */
const RANK: Record<SmsStatus, number> = { draft: 0, queued: 1, sent: 2, delivered: 3, undelivered: 3, failed: 3 };

smsWebhookRouter.post('/twilio/sms-status', express.urlencoded({ extended: false, limit: '20kb' }), async (req, res) => {
  const url = statusCallbackUrl();
  const params = Object.fromEntries(Object.entries(req.body ?? {}).map(([key, value]) => [key, String(value)]));
  if (!url || !verifyTwilioSignature(url, params, req.get('x-twilio-signature'))) {
    res.status(403).json({ error: 'Invalid signature.' });
    return;
  }
  const sid = params.MessageSid ?? params.SmsSid;
  if (sid) {
    const status = mapTwilioStatus(params.MessageStatus ?? params.SmsStatus);
    const current = await db().selectFrom('sms_messages').select(['id', 'status']).where('provider_reference', '=', sid).executeTakeFirst();
    if (current && RANK[status] >= RANK[current.status]) {
      const failed = status === 'failed' || status === 'undelivered';
      await db()
        .updateTable('sms_messages')
        .set({
          status,
          error_message: failed ? `${params.ErrorMessage ?? 'Not delivered'}${params.ErrorCode ? ` (Twilio error ${params.ErrorCode})` : ''}`.slice(0, 500) : null,
        })
        .where('id', '=', current.id)
        .execute();
    }
  }
  // Twilio only needs a 2xx; an unknown SID is acknowledged so it isn't retried forever.
  res.status(204).end();
});
