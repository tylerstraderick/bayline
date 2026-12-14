# AGENTS.md — Bayline (Node/React)

TypeScript rewrite of the PHP app in `../b4`, in progress. [MIGRATION.md](MIGRATION.md) tracks which PHP pages are
ported, deliberate behaviour changes, and the order of remaining work. When porting a module, read the PHP source
in `../b4` (and `../b4/AGENTS.md`) first: it is the spec.

## Commands

- `npm run db:local` must be running (embedded PostgreSQL on :54329) for `dev`, `test`, `db:*`. It creates `bayline` and `bayline_test`.
- `npm run dev` runs the API (:3000) and Vite (:5173, proxies `/api`). Use :5173 in the browser.
- `npm test` runs Vitest against `bayline_test` (truncated before each test; the helper refuses any database not named `*_test`). Uploads in tests go to `<os tmp>/bayline-test-storage`. Use the `upload()` helper in `server/test/helpers.ts` for multipart requests: building a supertest request and then awaiting another request before sending it fails with ECONNREFUSED.
- `npm run typecheck` covers server, client, scripts and tests. There is no linter.
- Files are LF (`.editorconfig`). On Windows, scripted edits with Python's text mode silently write CRLF; use binary mode or the editor tools.
- Windows Git Bash: prefix commands that pass `BASE_PATH=/something` with `MSYS_NO_PATHCONV=1`, otherwise MSYS rewrites it into `C:/Program Files/Git/something` (this silently breaks the client build's asset URLs).

## Layout

- `server/`: Express 5 API, compiled to **CommonJS** in `dist/server` (cPanel Passenger loads `app.js` with `require`). Don't add `"type": "module"` or ESM-only runtime dependencies.
- `client/`: Vite + React 19 SPA (React Router, TanStack Query). Built into `dist/client` and served by Express with an SPA fallback.
- `shared/`: imported by both sides. `domain.ts` holds role/status constants (mirroring the SQL CHECK constraints); `api.ts` holds every API response type.
- `server/db/migrations/NNN_*.sql`: plain SQL applied in order by `server/db/migrate.ts` (on server boot and via `npm run db:migrate`). Never edit an applied migration; add a new file.

## Server conventions

- **Tenant isolation is the core rule.** Routes mounted after `requireCompany()` read the company via `company(req)`. Every query on company data filters `company_id = company(req).id`, including UPDATE/DELETE and both sides of joins (`join.onRef('c.id','=','b.customer_id').onRef('c.company_id','=','b.company_id')`). When a request references another record by id (customer_id, technician_id…), verify it belongs to the company before using it (see `assertCustomerInCompany`).
- Roles: `requireRole(ROLE_GROUPS.x)` from `shared/domain.ts` (groups mirror the PHP `require_role` calls). Deletes are owner-only.
- Validate bodies with zod via `parseBody(schema, req)`, which returns 422 with `details.fields` the client shows under inputs. Throw `HttpError(status, message)` for anything else. Express 5 forwards async errors, so no try/catch wrappers are needed.
- Map Postgres errors with `isUniqueViolation` / `isForeignKeyViolation` (lib/http.ts) to 409s with friendly messages.
- Call `audit(req, 'entity.verb', 'entity', id)` after mutations (pass `trx` inside transactions).
- Creating vehicles or technicians must call `requireCompanyCapacity(companyId, 'vehicle' | 'mechanic')`.
- CSRF: every non-GET `/api` request needs `X-CSRF-Token` matching the session (token from `GET /api/auth/session`). The client's `api.ts` handles this.
- Kysely types in `server/db/types.ts` are hand-maintained: update them in the same change as a migration. Complex conditions can use `sql\`...\`` fragments (see dashboard.ts), always with `${param}` interpolation, never string concatenation.
- The job lifecycle (estimate → authorisation → workshop → invoice → payment) is computed only by `jobProgress()` in shared/domain.ts and shown by `ProgressRail`/`NextStep` (client/src/components/JobProgress.tsx). Don't compute stage "done" flags in individual pages. Server-side rules live in server/lib/job-lifecycle.ts: `reopenBooking()` (used by job-card start and board moves) and `assertNotInvoiced()` (estimate edits, reopening). Invoice status `draft` is editable; anything else is issued (`isInvoiceIssued()`).
- After any mutation that changes a job's state, call `invalidateJobState(queryClient)` (client/src/queries.ts) rather than invalidating individual keys. Missing one is how the estimate page showed stale stages after a payment.
- Booking state lives in three places that must move together: `bookings.status`, `bookings.workflow_stage` (board column) and `job_cards.status`. See the stage→job status map in routes/workshop-board.ts and the start/complete handling in routes/job-cards.ts.
- Number allocation that must not collide (invoice numbers) uses `pg_advisory_xact_lock` inside the transaction. Balance checks lock the parent row with `.forUpdate()`.
- Estimates are bookings (ids are booking ids) and job cards are addressed by booking id (`/api/job-cards/:bookingId`). Use `ensureJobCard()` (lib/job-cards.ts) rather than inserting job cards directly: it adds the default health checks and is race-safe.
- An estimate not yet booked into the diary is a `bookings` row with status `draft` and `technician_id`/`starts_at`/`ends_at` all null (migration 008 enforces both rules). Booking queries must cope with that: anything about the diary, board or workshop either filters on `starts_at` or joins `technicians`, and handlers that need a scheduled job call `assertScheduled()` (lib/job-lifecycle.ts), which returns a 409 pointing at the estimate. `POST /api/estimates/:id/book` is the only way to schedule one. The vehicle picker for new jobs is shared: `server/lib/vehicle-choice.ts` and `client/src/components/VehicleChoice.tsx`.
- Documents: `loadDocument()` (server/lib/documents.ts) is the single source for print, PDF and email. Pass the transaction when it must see uncommitted changes, as emailing a draft invoice does. Email via `sendMail()` (server/lib/mailer.ts) only; with `MAIL_TRANSPORT=file` (dev/tests) messages land in `STORAGE_DIR/outbox/*.eml`. Tests that need different env values call `resetConfigForTests()`.
- Stock: never update `stock_items.quantity` without inserting a matching `stock_movements` row (receipt, allocation, adjustment) in the same transaction, and lock the item (`forUpdate`) when the change depends on the current quantity. The item history and the stock check both rely on movements adding up to the quantity.
- HR (`server/routes/team.ts`, `absences.ts`, `rota.ts`): employees are the `technicians` table. NI numbers only go through `hrEncrypt()`/`hrDecrypt()` (`server/lib/hr-crypto.ts`, byte-compatible with PHP; key `HR_ENCRYPTION_KEY`) and are never sent to the browser in full except from the audited `GET /api/team/:id/ni`. Working days/hours for absences and holiday-year maths live in `server/lib/hr.ts` (`absenceCost`, `holidayYearBounds`, `holidaySummary`). HR details, documents and absence notes are owner/manager only (`ROLE_GROUPS.management`). Client-side, call `invalidateHr(queryClient)` (`client/src/components/hr.tsx`) after any change to employees, absences or shifts.
- Webhooks from providers go under `/api/webhooks` (mounted in app.ts before the session/CSRF API stack) and must authenticate the caller themselves, e.g. Twilio's `X-Twilio-Signature` (`verifyTwilioSignature`, signed over `APP_PUBLIC_URL` + path, not the request URL, because of proxies and BASE_PATH stripping). SMS goes only through `sendSms()` (server/lib/sms.ts); to text a customer and log it in their history, use `sendCustomerSms()` (server/routes/sms.ts, also used by reminders); with `SMS_TRANSPORT=file` messages land in `STORAGE_DIR/sms-outbox`. Tests that exercise Twilio switch transport with `resetConfigForTests()` and mock `fetch`.
- DVLA vehicle lookups go only through `lookupDvla()` / `tryLookupDvla()` (server/lib/dvla.ts): it spaces calls to stay under DVLA's app-wide rate limit, caches answers and applies a per-company allowance. Forms send `dvla_lookup` with a new vehicle and the server re-reads the cached answer and stores it with `dvlaColumns()`; never trust DVLA fields posted by the browser. With `DVLA_TRANSPORT=fake` (dev/tests) answers are made up; tests that exercise the real API switch to `api` with `resetConfigForTests()`, mock `fetch`, and call `resetDvlaForTests()`. The client checks `useSession().features.dvla` before showing Look up.
- Supplier invoices (`server/routes/supplier-invoices.ts`): scans are read in the background by `readInvoiceFile()` (server/lib/invoice-reader.ts, Claude structured output; `INVOICE_READER=fake` in dev/tests) and the result is only a draft. It is matched to the company's records by `matchRead()` (lib/supplier-invoices.ts) and checked by the user before anything touches stock. Receiving is the only place an invoice changes stock: receipt movements carry `unit_cost` and `supplier_invoice_id`, the stock item's `cost_price` becomes the invoice cost, and lines on a linked purchase order only add what is still outstanding there. Never store what the reader returns without `tidy()`. Tests call `settleInvoiceReadsForTests()` to wait for background reads; tests of the Claude reader switch `INVOICE_READER=claude` with `resetConfigForTests()` and mock `fetch`.
- Supplier trade accounts (`server/lib/supplier-connections.ts`, routes `supplier-connections.ts` and the send/check handlers in `purchase-orders.ts`): one `supplier_connections` row per company and supplier, with the account details encrypted by `encryptCredentials()` (`SUPPLIER_CREDENTIALS_KEY`, `lib/field-crypto.ts`); never return them to the browser. Supplier APIs are reached only through an adapter (`server/lib/suppliers/adapter.ts`; `test-supplier.ts` is the made-up one, `SUPPLIER_TEST_PROVIDER=on` in dev/tests), via `liveConnection()` + `callSupplier()`, which turn supplier errors into HTTP errors and mark the connection failed when the supplier refuses the details. Adapters never touch the database. Prices and parts added to an order are looked up again with the supplier, not taken from the request. Invoices a supplier sends go through `tidy()` and `matchRead()` into draft supplier invoices (`source = 'supplier'`); receiving them is still the user's step. `sendPurchaseOrder()` runs inside the transaction holding the order's row lock, so an order can't be sent twice.
- Uploads: multer memory storage → check real type with `sniffImageType()` → `saveFile()` (lib/storage.ts) under a random name in `STORAGE_DIR`. Serve files only through authenticated routes that re-check `company_id` (see `GET /api/job-photos/:id`).
- New tables need `company_id ... references companies(id) on delete cascade`, an index leading with `company_id`, and `alter table ... enable row level security` (migration 002 explains why for Supabase).

## Dates and times (easy to get wrong)

- `bookings.starts_at/ends_at` are `timestamp` **without** time zone: wall-clock garage time. The pg type parser returns them as `"YYYY-MM-DD HH:MM:SS"` strings; `date` columns return `"YYYY-MM-DD"`. Never wrap them in `new Date()` on either side. The client formats them field by field (`client/src/format.ts`).
- System instants (`created_at`, `*_at` set to now) are `timestamptz`. Select them with `isoTimestamp('col')` (server/db/sql.ts) so JSON gets an ISO string.
- Compute "today"/"now" with `todayLocal()`/`nowLocal()` (APP_TIMEZONE) and pass them as parameters. Don't use SQL `now()`/`current_date` for business logic: Supabase runs in UTC.
- `bigint` and `numeric` are parsed to JS numbers (server/db/index.ts).

## Client conventions

- Styling reuses the PHP app's CSS (copied into `client/src/styles/`, same class names). Mirror the PHP markup and class names when porting a page; put new CSS in `react.css`.
- Each page wraps itself in `<AppLayout title=… activeNav=…>`. Data loading uses `useQuery` with keys rooted at the resource (`['customers', id]`), so invalidating `['customers']` refreshes the list and details.
- Forms are uncontrolled: `formValues(form)` → `useMutation`. Show errors with `<FormError>` + `<Field error={fieldError(err,'name')}>`.
- After a successful save, use `useNavigateWithFlash()(path, 'success', msg)`. The flash travels in router location state.
- The diary's geometry lives in `client/src/diary-layout.ts` (unit tests beside it, run by `npm test`). Labels, gridlines and cards must all position from it. Don't add pixel offsets in the page or CSS.
- Board moves use optimistic updates (`onMutate` sets the query data and `onError` restores it). After mutations that change booking/job state, invalidate `diary`, `dashboard`, `job-cards`, `estimates`, `vehicles` and `workshop-board`; they all show that state.
- Money/VAT totals come from `lineTotals()` in `shared/domain.ts` on both server and client, so previews match what is saved.
- Links to modules that aren't ported yet use their future routes (`/estimates/:id`, `/job-cards/:bookingId`, `/invoices/:id`), which currently render `NotPortedPage`.

## Deployment

cPanel Node.js app (Passenger) with startup file `app.js`, or anything that runs `node app.js`. `BASE_PATH` (e.g. `/bayline`) is compiled into the client by Vite **and** read by the server; the server accepts requests with or without the prefix. Session cookies are path-scoped to `BASE_PATH`. Details are in README.md.
