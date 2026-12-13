import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { resetConfigForTests } from '../config';
import { closeDb, db } from '../db';
import { twilioSignature } from '../lib/sms';
import { addUserToCompany, createCompanyWithUser, resetDatabase, signedInClient } from './helpers';

const CALLBACK = 'https://garage.example.test/bayline/api/webhooks/twilio/sms-status';

beforeEach(async () => {
  await resetDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
});

async function setup(phone: string | null = '07700 900123') {
  const owner = await createCompanyWithUser('Garage A');
  const c = await signedInClient(owner.email);
  const customer = await db()
    .insertInto('customers')
    .values({ company_id: owner.companyId, full_name: 'Alex Johnson', phone })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { ...owner, c, customerId: customer.id };
}

/** Run with SMS_TRANSPORT=twilio (credentials set) and restore the file transport afterwards. */
async function withTwilio<T>(run: () => Promise<T>): Promise<T> {
  Object.assign(process.env, { SMS_TRANSPORT: 'twilio', TWILIO_ACCOUNT_SID: 'ACtest123', TWILIO_FROM: '+447700900000' });
  resetConfigForTests();
  try {
    return await run();
  } finally {
    process.env.SMS_TRANSPORT = 'file';
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_FROM;
    resetConfigForTests();
  }
}

describe('customer SMS', () => {
  it('shows the normalised recipient, templates and history', async () => {
    const { c, customerId } = await setup();
    const page = (await c.get(`/api/customers/${customerId}/sms`).expect(200)).body;
    expect(page.recipient).toBe('+447700900123');
    expect(page.smsEnabled).toBe(true);
    expect(page.templates[1]).toEqual({ label: 'Vehicle ready', text: 'Hello Alex, your vehicle is ready for collection from Garage A.' });
    expect(page.messages).toEqual([]);

    await c.post(`/api/customers/${customerId}/sms`, { message: 'Your car is ready.' }).expect(201);
    const after = (await c.get(`/api/customers/${customerId}/sms`)).body;
    expect(after.messages).toEqual([expect.objectContaining({ recipient: '+447700900123', message: 'Your car is ready.', status: 'sent', sent_by: 'Garage A User' })]);
  });

  it('refuses customers without a usable mobile number, and over-long messages', async () => {
    const { c, customerId } = await setup('01234');
    expect((await c.get(`/api/customers/${customerId}/sms`)).body.recipient).toBeNull();
    const response = await c.post(`/api/customers/${customerId}/sms`, { message: 'Hi' }).expect(422);
    expect(response.body.error).toMatch(/valid mobile number/);
    const ok = await setup();
    await ok.c.post(`/api/customers/${ok.customerId}/sms`, { message: 'x'.repeat(481) }).expect(422);
    await ok.c.post(`/api/customers/${ok.customerId}/sms`, { message: '   ' }).expect(422);
    expect(await db().selectFrom('sms_messages').select('id').execute()).toHaveLength(0);
  });

  it('sends through Twilio with the right request, and logs provider rejections', async () => {
    const { c, customerId } = await setup();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ sid: 'SM123', status: 'queued' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 21211, message: "The 'To' number is not a valid phone number." }), { status: 400 }));

    await withTwilio(async () => {
      await c.post(`/api/customers/${customerId}/sms`, { message: 'Your car is ready.' }).expect(201);
      const rejected = await c.post(`/api/customers/${customerId}/sms`, { message: 'Second' }).expect(502);
      expect(rejected.body.error).toMatch(/not a valid phone number/);
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest123/Messages.json');
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('ACtest123:test-twilio-auth-token').toString('base64')}`);
    const form = new URLSearchParams(init!.body as URLSearchParams);
    expect(Object.fromEntries(form)).toEqual({ To: '+447700900123', Body: 'Your car is ready.', From: '+447700900000', StatusCallback: CALLBACK });

    const log = await db().selectFrom('sms_messages').select(['provider_reference', 'status', 'error_message']).orderBy('id').execute();
    expect(log).toEqual([
      { provider_reference: 'SM123', status: 'queued', error_message: null },
      { provider_reference: null, status: 'failed', error_message: "The 'To' number is not a valid phone number." },
    ]);
  });

  it('says when SMS is not set up, without logging an attempt', async () => {
    const { c, customerId } = await setup();
    process.env.SMS_TRANSPORT = 'none';
    resetConfigForTests();
    try {
      expect((await c.get(`/api/customers/${customerId}/sms`)).body.smsEnabled).toBe(false);
      await c.post(`/api/customers/${customerId}/sms`, { message: 'Hi' }).expect(503);
    } finally {
      process.env.SMS_TRANSPORT = 'file';
      resetConfigForTests();
    }
    expect(await db().selectFrom('sms_messages').select('id').execute()).toHaveLength(0);
  });

  it('roles and tenant isolation', async () => {
    const a = await setup();
    const technician = await addUserToCompany(a.companyId, 'technician');
    const asTech = await signedInClient(technician.email);
    await asTech.get(`/api/customers/${a.customerId}/sms`).expect(200);
    await asTech.post(`/api/customers/${a.customerId}/sms`, { message: 'Hi' }).expect(403);
    const other = await createCompanyWithUser('Garage B');
    const asOther = await signedInClient(other.email);
    await asOther.get(`/api/customers/${a.customerId}/sms`).expect(404);
    await asOther.post(`/api/customers/${a.customerId}/sms`, { message: 'Hi' }).expect(404);
  });
});

describe('Twilio delivery receipts', () => {
  async function sentMessage() {
    const { companyId, customerId } = await setup();
    const { id } = await db()
      .insertInto('sms_messages')
      .values({ company_id: companyId, customer_id: customerId, recipient: '+447700900123', message: 'Hi', provider_reference: 'SM999', status: 'queued' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return id;
  }
  const post = (params: Record<string, string>, signature = twilioSignature(CALLBACK, params, 'test-twilio-auth-token')) =>
    request(createApp()).post('/api/webhooks/twilio/sms-status').type('form').set('X-Twilio-Signature', signature).send(params);
  const statusOf = async (id: number) =>
    db().selectFrom('sms_messages').select(['status', 'error_message']).where('id', '=', id).executeTakeFirstOrThrow();

  it('updates the status from a correctly signed callback, never going backwards', async () => {
    const id = await sentMessage();
    await post({ MessageSid: 'SM999', MessageStatus: 'sent' }).expect(204);
    expect((await statusOf(id)).status).toBe('sent');
    await post({ MessageSid: 'SM999', MessageStatus: 'delivered' }).expect(204);
    await post({ MessageSid: 'SM999', MessageStatus: 'sent' }).expect(204); // late, out-of-order callback
    expect(await statusOf(id)).toEqual({ status: 'delivered', error_message: null });
  });

  it('records why a message was not delivered', async () => {
    const id = await sentMessage();
    await post({ MessageSid: 'SM999', MessageStatus: 'undelivered', ErrorCode: '30005', ErrorMessage: 'Unknown destination handset' }).expect(204);
    expect(await statusOf(id)).toEqual({ status: 'undelivered', error_message: 'Unknown destination handset (Twilio error 30005)' });
  });

  it('rejects forged or tampered callbacks', async () => {
    const id = await sentMessage();
    await post({ MessageSid: 'SM999', MessageStatus: 'delivered' }, 'not-a-signature').expect(403);
    const signed = twilioSignature(CALLBACK, { MessageSid: 'SM999', MessageStatus: 'failed' }, 'test-twilio-auth-token');
    await post({ MessageSid: 'SM999', MessageStatus: 'delivered' }, signed).expect(403); // body changed after signing
    expect((await statusOf(id)).status).toBe('queued');
  });
});
