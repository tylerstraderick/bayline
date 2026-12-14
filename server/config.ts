import path from 'node:path';
import { z } from 'zod';
import { loadEnvFile } from './env';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Public URL prefix the app is mounted under, e.g. "/bayline". No trailing slash. Empty = root.
  BASE_PATH: z
    .string()
    .default('')
    .transform((value) => value.replace(/\/+$/, ''))
    .refine((value) => value === '' || value.startsWith('/'), 'BASE_PATH must start with "/"'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  // Supabase and most hosted Postgres require TLS.
  DATABASE_SSL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_COOKIE_NAME: z.string().default('bayline_session'),
  // The garage's local timezone. "Today" and "now" for diary/dashboard queries are computed in this zone,
  // never from the database server clock (Supabase runs in UTC).
  APP_TIMEZONE: z.string().default('Europe/London'),
  // Private uploads (job photos, HR documents). Must not be web-accessible; the default is ./storage in the app root.
  STORAGE_DIR: z
    .string()
    .default('storage')
    .transform((value) => path.resolve(value)),
  // Outgoing email (estimates/invoices). "smtp" uses the SMTP_* settings (on cPanel: your mailbox's outgoing
  // server); "file" writes each message as a .eml file under STORAGE_DIR/outbox for development; "none" disables it.
  MAIL_TRANSPORT: z.enum(['smtp', 'file', 'none']).default('none'),
  MAIL_FROM: z.string().default(''),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  // true for port 465 (implicit TLS); false for 587 (STARTTLS).
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  // Customer SMS. "twilio" sends via the Twilio API; "file" writes each message to STORAGE_DIR/sms-outbox (dev/tests);
  // "none" disables it.
  SMS_TRANSPORT: z.enum(['twilio', 'file', 'none']).default('none'),
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  // A Twilio number (+44…), an alphanumeric sender ID (e.g. "BaylineGar", max 11 chars) or a Messaging Service SID (MG…).
  TWILIO_FROM: z.string().default(''),
  // Public address of the app including BASE_PATH, e.g. https://www.example.co.uk/bayline. Used for Twilio delivery
  // receipts (they are skipped when this is empty).
  APP_PUBLIC_URL: z
    .string()
    .default('')
    .transform((value) => value.replace(/\/+$/, '')),
  // Encrypts National Insurance numbers: base64 of exactly 32 random bytes. Use the PHP app's
  // config['hr_encryption_key'] so existing records still decrypt. Empty = NI numbers can't be saved or shown.
  HR_ENCRYPTION_KEY: z.string().default(''),
  // Vehicle lookups by registration (DVLA Vehicle Enquiry Service). "api" calls DVLA with DVLA_API_KEY (one key for
  // the whole app); "fake" answers from made-up data (development and tests); "none" hides the Look up buttons.
  DVLA_TRANSPORT: z.enum(['api', 'fake', 'none']).default('none'),
  DVLA_API_KEY: z.string().default(''),
  // DVLA's test environment is https://uat.driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles
  DVLA_API_URL: z.string().url().default('https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles'),
  // Reading supplier invoices from a scan, photo or PDF. "claude" sends the file to the Claude API with
  // ANTHROPIC_API_KEY (one key for the whole app); "fake" returns a made-up invoice (development and tests); "none"
  // keeps uploads but leaves the invoice to be typed in.
  INVOICE_READER: z.enum(['claude', 'fake', 'none']).default('none'),
  ANTHROPIC_API_KEY: z.string().default(''),
  INVOICE_READER_MODEL: z.string().default('claude-opus-5-5'),
  // Scans each garage can have read per day (each read is a paid API call).
  INVOICE_READS_PER_DAY: z.coerce.number().int().min(0).default(50),
  // Supplier trade account connections. Encrypts the account details garages enter: base64 of exactly 32 random bytes.
  // Empty = trade accounts can't be connected.
  SUPPLIER_CREDENTIALS_KEY: z.string().default(''),
  // "on" offers a made-up test supplier to connect to (development and tests). Real suppliers get an adapter each.
  SUPPLIER_TEST_PROVIDER: z
    .enum(['on', 'off'])
    .default('off')
    .transform((value) => value === 'on'),
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

export type AppConfig = z.infer<typeof schema>;

let cached: AppConfig | undefined;

/** Tests only: re-read process.env on the next config() call. */
export function resetConfigForTests(): void {
  cached = undefined;
}

export function config(): AppConfig {
  if (cached) return cached;
  loadEnvFile();
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  cached = parsed.data;
  return cached;
}
