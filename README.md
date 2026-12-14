# Bayline (Node.js + React)

Rewrite of the PHP Bayline workshop-management app (`../b4`) as a TypeScript Express API with a React
single-page app, on PostgreSQL (local, or Supabase in production). See [MIGRATION.md](MIGRATION.md) for what has
been ported so far.

## Local development

Requires Node.js 20.12+. No Docker or system PostgreSQL needed.

```bash
npm install
cp .env.example .env
npm run db:local        # terminal 1: embedded PostgreSQL on :54329 (data in .pgdata/)
npm run db:seed         # once: runs migrations and creates a demo company
npm run dev             # terminal 2: API on :3000 + Vite on :5173
```

Open http://localhost:5173 and sign in with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` from `.env`.
`npm run db:seed -- --reset` wipes and re-seeds.

Prefer Docker? `docker compose up -d db` starts PostgreSQL on the same port and credentials.

| Command | What it does |
| --- | --- |
| `npm run dev` | API (tsx watch) + Vite dev server with `/api` proxied to the API |
| `npm test` | Vitest API tests against the `bayline_test` database (needs `db:local` running) |
| `npm run typecheck` | Type-checks server, client, scripts and tests |
| `npm run build` | Builds the client to `dist/client` and the server to `dist/server` |
| `npm run db:migrate` | Applies pending SQL migrations (also runs automatically when the server starts) |
| `npm start` | Runs the production build (`app.js` → `dist/server/index.js`) |

## Deploying to cPanel ("Setup Node.js App")

1. Locally, set `BASE_PATH` in `.env` to the URL path the app will live at (e.g. `/bayline`, or empty for a
   domain root) and run `npm run build`. The path is compiled into the client, so rebuild if it changes.
   On Windows Git Bash prefix with `MSYS_NO_PATHCONV=1`, otherwise `/bayline` is rewritten to a Windows path.
2. Upload `app.js`, `package.json`, `package-lock.json` and the whole `dist/` folder to an application folder
   **outside** `public_html` (e.g. `~/bayline-app`).
3. In cPanel → Setup Node.js App → Create application:
   - Node.js version 20.12 or newer, Application mode **Production**
   - Application root: the folder from step 2; Application URL: your domain + the `BASE_PATH`
   - Application startup file: `app.js`
4. Add environment variables (or upload a `.env`): `NODE_ENV=production`, `BASE_PATH`, `DATABASE_URL`,
   `DATABASE_SSL=true` (Supabase), `SESSION_SECRET` (48+ random characters), `APP_TIMEZONE=Europe/London`,
   `HR_ENCRYPTION_KEY` (see HR below), and optionally `STORAGE_DIR` for job photos and HR documents (default
   `storage/` inside the application root, which is private because the root is outside `public_html`). Include that folder in your backups.
5. Click **Run NPM Install**, then **Restart**. Pending migrations run automatically on start.

While the PHP app still serves `/bayline`, deploy the Node app at a different path (e.g. `/bayline-next`).

### Email (estimates and invoices)

Set `MAIL_TRANSPORT=smtp`, `MAIL_FROM` (e.g. `"Your Garage <accounts@yourgarage.co.uk>"`) and the SMTP settings of a mailbox on your domain. In cPanel: Email Accounts → the mailbox → Connect Devices shows the outgoing server: usually `SMTP_HOST=mail.yourdomain`, `SMTP_PORT=465`, `SMTP_SECURE=true`, with the mailbox address and password as `SMTP_USER`/`SMTP_PASS`. `MAIL_FROM` should use that mailbox's address, or receiving servers may treat the mail as spam. In development `MAIL_TRANSPORT=file` saves each email as a `.eml` file in `storage/outbox/` instead of sending it. To check the PDF layout without a database: `npx tsx scripts/sample-pdf.ts out.pdf 30`.

### SMS (Twilio)

Set `SMS_TRANSPORT=twilio`, `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` (Twilio console → Account info) and `TWILIO_FROM`: a Twilio phone number, an alphanumeric sender ID such as `BaylineGar` (max 11 characters; customers can't reply), or a Messaging Service SID (`MG…`). For delivery receipts also set `APP_PUBLIC_URL` to the app's public address including `BASE_PATH` (e.g. `https://www.example.co.uk/bayline`); messages then go from Sent to Delivered or Not delivered on their own. In development `SMS_TRANSPORT=file` saves each message as JSON in `storage/sms-outbox/` instead of sending it.

### Vehicle lookup (DVLA)

"Look up" beside a registration (new vehicles, the vehicle form, the diary and estimate forms) fetches the make,
colour, year, fuel type, engine size and MOT and tax dates from the DVLA Vehicle Enquiry Service. The vehicle page
shows the MOT and tax dates with "Refresh from DVLA" and "Add MOT reminder". DVLA doesn't give the model or mileage.

Set `DVLA_TRANSPORT=api` and `DVLA_API_KEY` (apply at register-for-ves.driver-vehicle-licensing.api.gov.uk; DVLA
issues one key per company, used for every garage on this installation). For DVLA's test environment set
`DVLA_API_URL=https://uat.driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles`. DVLA allows 2 requests a
second per key, so calls are spaced out, answers are cached for 12 hours and each garage can make 20 lookups a
minute. DVLA deletes keys unused for 90 days. In development `DVLA_TRANSPORT=fake` gives made-up answers
(registrations starting `ZZ` are "not found"); `none` hides the buttons.

### Supplier invoices (reading scans)

Parts & stock → Supplier invoices takes the invoice that comes with a delivery as a PDF or photo. Owners, managers and
advisors check what was read beside the scan, then receive it into stock. Receiving adds the parts at the invoice
cost, creates stock items for new parts, and counts the parts against a linked purchase order. Invoices can also be
typed in by hand.

Set `INVOICE_READER=claude` and `ANTHROPIC_API_KEY` (from console.anthropic.com; one key for the installation, billed per
read) to have scans read by Claude (`INVOICE_READER_MODEL`, default `claude-opus-5-5`). Each upload is sent to the
Claude API (Anthropic) to be read, so supplier invoices leave the server. Say so in the garages' terms. Each garage can
have `INVOICE_READS_PER_DAY` scans read (default 50). In development `INVOICE_READER=fake` returns the same made-up
invoice for every upload; `none` keeps uploads and leaves the lines to be typed in. Scans are stored under
`STORAGE_DIR/supplier-invoices`.

### Supplier trade accounts (ordering parts)

Each garage can link its own trade account with a supplier (the owner does this on the supplier's page). Once it's
linked, Parts & stock → Order parts searches that supplier's catalogue at the garage's trade prices. Parts are added to
a draft purchase order, and placing the order sends it to the supplier. "Check with supplier" on the order fetches its
status, and any invoice the supplier has issued electronically becomes a draft supplier invoice, checked and received
into stock like a scanned one.

Set `SUPPLIER_CREDENTIALS_KEY` (base64 of 32 random bytes, `openssl rand -base64 32`) to encrypt the account details
garages enter. Keep it safe: changing it means every garage has to link its accounts again. Each supplier needs its
own adapter in `server/lib/suppliers/`. NAPA and Euro Car Parts are listed as coming soon until their APIs are
available. In development, `SUPPLIER_TEST_PROVIDER=on` offers "Test supplier", a made-up catalogue. Any account
number works with it, and the API key `invalid` is refused.

### HR

National Insurance numbers are encrypted with `HR_ENCRYPTION_KEY`: base64 of exactly 32 random bytes, e.g.
`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. When moving from the PHP app, use the
same value as its `config['hr_encryption_key']`, or existing NI numbers can't be read. Keep a safe copy outside the
server: if the key is lost, saved NI numbers can't be recovered. Without it, HR works but NI numbers can't be saved
or shown. Protected employee documents are stored in `STORAGE_DIR/hr-documents/`.

### Supabase

Use the connection string from Project Settings → Database. Prefer the direct connection or the **session**
pooler (port 5432) for this long-running server, and set `DATABASE_SSL=true`. Migration 002 enables row-level
security on every table so Supabase's public Data API cannot read them; the app connects as the table owner and
is unaffected.
