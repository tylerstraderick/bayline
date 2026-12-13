import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config';
import { HttpError } from './http';

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

let transport: Transporter | undefined;

/** True when the app can send email (MAIL_TRANSPORT is smtp or file and configured). */
export function mailEnabled(): boolean {
  const { MAIL_TRANSPORT, MAIL_FROM, SMTP_HOST } = config();
  if (MAIL_TRANSPORT === 'none' || !MAIL_FROM) return false;
  return MAIL_TRANSPORT === 'file' || !!SMTP_HOST;
}

function smtpTransport(): Transporter {
  if (!transport) {
    const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } = config();
    transport = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }
  return transport;
}

/**
 * Sends a message. With MAIL_TRANSPORT=file the message is written to STORAGE_DIR/outbox/<time>-<id>.eml instead
 * (open it in any mail client), which is how development and tests "send" email.
 */
export async function sendMail(mail: OutgoingMail): Promise<{ messageId: string; file?: string }> {
  if (!mailEnabled()) {
    throw new HttpError(503, 'Email is not set up yet. Add the SMTP settings for your mailbox (see README) and try again.');
  }
  const { MAIL_TRANSPORT, MAIL_FROM, STORAGE_DIR } = config();
  const message = { from: MAIL_FROM, ...mail };

  if (MAIL_TRANSPORT === 'file') {
    const info = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' }).sendMail(message);
    const dir = path.join(STORAGE_DIR, 'outbox');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.eml`);
    await writeFile(file, info.message as Buffer);
    return { messageId: info.messageId, file };
  }

  const info = await smtpTransport().sendMail(message);
  return { messageId: info.messageId };
}
