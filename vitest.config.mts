import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['server/test/**/*.test.ts', 'client/src/**/*.test.ts'],
    // API tests share one database: run files serially.
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      // `npm run db:local` creates bayline_test alongside bayline. Override with TEST_DATABASE_URL.
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/bayline_test',
      SESSION_SECRET: 'test-session-secret-0123456789abcdefghijklmnopqrstuvwxyz',
      APP_TIMEZONE: 'Europe/London',
      BASE_PATH: '',
      STORAGE_DIR: path.join(os.tmpdir(), 'bayline-test-storage'),
      // Emails are written to STORAGE_DIR/outbox as .eml files.
      MAIL_TRANSPORT: 'file',
      MAIL_FROM: 'Bayline Test <no-reply@bayline.test>',
      // SMS is written to STORAGE_DIR/sms-outbox; tests that exercise Twilio switch transport and mock fetch.
      SMS_TRANSPORT: 'file',
      TWILIO_AUTH_TOKEN: 'test-twilio-auth-token',
      APP_PUBLIC_URL: 'https://garage.example.test/bayline',
      // base64 of 32 bytes ("0123456789abcdef" twice); tests that need it unset override it.
      HR_ENCRYPTION_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      // Made-up DVLA answers; tests that exercise the real API switch to "api" and mock fetch.
      DVLA_TRANSPORT: 'fake',
      // A made-up invoice for every scan; tests of the Claude reader switch to "claude" and mock fetch.
      INVOICE_READER: 'fake',
      // The made-up test supplier, and a key for its encrypted account details ("abcdef0123456789" twice).
      SUPPLIER_TEST_PROVIDER: 'on',
      SUPPLIER_CREDENTIALS_KEY: 'YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODk=',
    },
  },
});
