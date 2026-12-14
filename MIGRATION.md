# PHP → Node migration status

Source app: `../b4` (procedural PHP + MySQL). Port one module at a time; each module = API router in
`server/routes/`, response types in `shared/api.ts`, pages in `client/src/pages/`, and its entry removed from
`NOT_PORTED` in `client/src/App.tsx`.

## Ported

| PHP file(s) | Node API | React route |
| --- | --- | --- |
| `login.php`, `logout.php`, session/CSRF in `includes/` | `/api/auth/*` | `/login` |
| `includes/layout.php` (shell, nav, header bell count) | `/api/header` | `AppLayout` |
| `dashboard.php` | `/api/dashboard` | `/dashboard` |
| `index.php` (workshop diary), `create-booking.php` | `/api/diary`, `POST /api/bookings/quick` | `/diary` |
| `booking-form.php` | `GET/PUT /api/bookings/:id` | `/bookings/:id/edit` |
| `customers.php`, `customer.php`, `customer-form.php` | `/api/customers` | `/customers…` |
| `vehicles.php`, `vehicle.php`, `vehicle-form.php` | `/api/vehicles` | `/vehicles…` |
| `search.php` | `/api/search` | `/search` |
| `delete-record.php` (customer, vehicle, estimate) | `DELETE /api/customers/:id`, `/api/vehicles/:id`, `/api/estimates/:id` | list pages |
| `estimates.php`, `estimate.php`, `estimate-form.php`, `booking-workflow.php` | `/api/estimates` (`PUT /:id`, `POST /:id/workflow`) | `/estimates…` |
| `job-card.php`, `job-action.php`, `inspection-action.php`, `job-record-action.php`, `job-photo.php` | `/api/job-cards/:bookingId/…`, `GET /api/job-photos/:id` | `/job-cards/:bookingId` |
| `workshop-board.php`, `workshop-status-action.php`, `assets/workshop-board.js` | `GET /api/workshop-board`, `POST /api/workshop-board/:bookingId` | `/workshop-board` |
| `invoices.php`, `invoice.php`, `create-invoice.php`, `record-payment.php` | `/api/invoices` (`POST /`, `POST /:id/payments`) | `/invoices…`, "Create invoice" on the estimate |
| `document-pdf.php`, `print-document.php`, `email-document.php`, `includes/document-data.php`, `includes/simple-pdf.php` | `/api/documents/:type/:id` (`/pdf`, `POST /email`) | Print / Download PDF / Email copy on estimates and invoices, `/documents/:type/:id/print` |
| `stock.php`, `stock-form.php`, `stock-item.php`, `suppliers.php`, `supplier-form.php` | `/api/stock`, `/api/suppliers` | `/stock…`, `/stock/suppliers…` |
| `purchase-orders.php`, `purchase-order-form.php`, `purchase-order.php`, `receive-order.php` | `/api/purchase-orders` | `/stock/purchase-orders…` |
| `customer-sms.php` (+ the "Send SMS" link `assets/app.js` injected on `customer.php`) | `/api/customers/:id/sms`, `POST /api/webhooks/twilio/sms-status` | `/customers/:id/sms`, "Send SMS" on the customer page |
| `reminders.php` (+ the header bell count) | `/api/reminders` | `/reminders…`, "Add reminder" on vehicle and customer pages |
| `team.php`, `team-member.php`, `team-form.php`, `employee-hr.php`, `employee-documents.php`, `includes/hr.php`, `delete-record.php` (technician) | `/api/team` | `/team`, `/team/new`, `/team/:id`, `/team/:id/edit` |
| `team-calendar.php`, `team-holidays.php`, `team-sickness.php`, `includes/team-absence-page.php` (unused in PHP) | `/api/absences` | `/team/absence` (`/team/holidays`, `/team/sickness` redirect) |
| `team-rota.php` | `/api/rota` | `/team/rota` |

## Not yet ported (suggested order)

1. Settings, users, profile: `settings.php`, `user-form.php`, `profile.php` (the PHP profile form never saved anything)
2. Owner console: `admin/*` (separate session, Stripe checkout, portal and webhook)

## Other outstanding work

- **MySQL → PostgreSQL import script**: not built yet; the notes for it are in "Moving the data from MySQL" below.
- **First real deployment**: not tried yet on the cPanel Node.js app with Supabase (session pooler connection string,
  `DATABASE_SSL=true`, migrations run against Supabase, `BASE_PATH` such as `/bayline-next` alongside the PHP app,
  `HR_ENCRYPTION_KEY` copied from the PHP config, uploaded files copied into `STORAGE_DIR`).
- **Bundle size**: the client is one JS bundle of about 860 KB (220 KB gzipped) and Vite warns about it. Load pages on
  demand (`React.lazy` per route in `client/src/App.tsx`) to split it.
- **DVLA vehicle lookup**: built and tested against the fake transport; waiting for the DVLA API key (applied for
  2026-12-13). Before going live, confirm with DVLA (DvlaAPIAccess@dvla.gov.uk) that one vendor key may serve many
  garages, and test against their UAT environment. See README "Vehicle lookup (DVLA)".
- **Bank holidays**: holiday and sickness day counts (`absenceCost` in `server/lib/hr.ts`) don't exclude UK bank
  holidays. Could use the GOV.UK bank holidays feed or a per-company closed-days list.

## Behaviour changes from the PHP app (deliberate)

- **New booking modal** has two modes. *Existing vehicle* searches registration (ignoring spaces), make/model, or
  the owner's name/phone (`GET /api/vehicles/lookup`). *New vehicle* registers the car (registration, make/model,
  optional mileage) for an existing customer found via `GET /api/customers/lookup`, or for a new customer (name,
  optional phone). PHP always created a new customer, and failed with a generic error for a registration on file.
  Now a registration already on file is flagged as you type, with "Book this vehicle"; the server refuses it with the
  existing vehicle's id. New vehicles count against the plan's vehicle limit. The vehicle page's "New booking" opens
  the modal with that vehicle selected (`/diary?vehicle=<id>`).
- **Registrations are unique ignoring spaces and case** ("AB12CDE" = "AB12 CDE") for quick bookings and the vehicle
  form, not just byte-for-byte as in the MySQL unique key.
- **Booking edit** lets a booking keep a technician who has since been deactivated; only reassignment requires an
  active technician.
- **Diary** shows every active technician (PHP showed the first 4) and uses the shared app layout (PHP `index.php`
  had its own copy of the sidebar).
- **Search** is case-insensitive and treats `%`/`_` literally.
- **Login** redirects back to the originally requested page.
- The list pages drop the PHP "Filter"/"Export" buttons, which did nothing.
- The vehicle page's "New booking" goes to the diary (PHP linked to `booking-form.php?vehicle_id=`, which 404'd).
- **Estimates** edit every line (add/remove lines, live totals); PHP `estimate-form.php` only edited the first line
  and overwrote the job type with that line's description. "Work required" (job type) is now its own field.
  `bookings.estimate_total` is kept equal to the VAT-inclusive total of the lines.
- **Estimate authorisation** cannot go back from approved to sent (PHP only hid the buttons). Editing estimates is
  limited to owner/manager/advisor, like authorising them (PHP let any member edit).
- **Estimates without a booking.** "Create estimate" opens a form (`/estimates/new`, `POST /api/estimates`) that
  picks the vehicle as the diary's New booking does (on file, or a new vehicle for an existing or new customer) and
  prices the work. It is stored as a `draft` booking with no technician or times (migration 008 makes them nullable,
  all-or-nothing, and only for drafts). It can be sent, approved, printed and emailed as usual. "Book into diary" on
  the estimate (`POST /api/estimates/:id/book`) sets the technician and times, confirms it and opens the job card.
  Until then it is left out of the diary, board and dashboard counts. Job cards, board moves, booking edits and
  invoices refuse it with a 409 that points back to the estimate. Search lists it as an Estimate. (PHP, and earlier
  versions of this app, only created estimates from a diary booking.)
- **Job cards** are created automatically for new bookings, with the four default health checks. Bookings without
  one (older data) show an "Open job card" button instead of PHP's "Job card not found". PHP only created job cards
  from the workshop board, and only the original seed data had health-check items.
- **Job card actions** (timer, health check, notes, photos, parts) require owner/manager/advisor/technician; PHP
  allowed any member, including viewers. Starting an already-running job no longer opens a second timer.
- The job timer ticks live while running; "Complete job" asks for confirmation.
- **Diary positioning** fixed: PHP drew cards from a different origin than the hour labels (cards sat ~38 minutes
  low) and stretched anything under ~48 minutes to a fixed minimum height. Labels, gridlines and cards now share one
  geometry (`client/src/diary-layout.ts`, unit-tested); overlapping bookings for a technician sit side by side
  instead of on top of each other; the visible day widens to fit bookings before 08:00 or after 18:00.
- **Board and job card stay in sync**: starting a job moves its board card to In progress and completing it moves
  the card to Ready for collection (PHP left the board card where it was). Moving a card to a stage where work isn't
  happening (waiting for parts, quality check, ready, collected) stops any running job timer. Moving to Checked in /
  Ready also records `checked_in_at` / `completed_at`, which PHP never set. The board refreshes every 30 seconds.
- **Job lifecycle** (estimate → authorisation → workshop job → invoice → payment) is defined once, in
  `jobProgress()` (shared/domain.ts). The estimate, job card and invoice pages all show the same progress rail and a
  single "next step" action from it. In PHP each page decided on its own, so stages could disagree.
- **Invoices are drafts first.** "Create invoice" (on the estimate or job card once work is complete) makes a draft
  from the estimate lines **plus the parts used on the job card** (PHP used estimate lines only, and created and
  issued the invoice in one step). Draft lines can be edited or rebuilt; the draft is fixed when it is issued
  ("Issue invoice") or when the first payment is taken. Due date runs from the issue date. An empty draft can't be
  issued or paid. Status "sent" is shown as "Issued".
- **Reopening a job** (job card "Reopen job", or moving the board card back to a working stage) puts the booking
  back to checked in / in progress, so the estimate no longer shows the workshop stage as done. Reopening is refused
  once the invoice has been issued, and the estimate can no longer be edited after that point either.
- **Issuing an invoice updates the estimate**: the estimate's lines are replaced with the invoice's lines (types and
  order kept; invoice lines now have a labour/part/other type, migration 003) and `bookings.estimate_total` is set
  to the invoice total, so the estimate, diary, dashboard and vehicle history all show what was actually charged.
  Only invoices issued after migration 003 are copied back; earlier ones are left as they were.
- **Progress rail**: the current stage is the first unfinished one after the furthest stage reached, so a job
  invoiced without its approval being recorded shows Authorisation as "skipped" instead of asking for approval.
- **Documents**: PDFs come from `pdfkit` (`server/lib/pdf.ts`) and run over as many pages as needed, with the table header repeated and page numbers. PHP's hand-written PDF was one page and silently dropped every line after the 15th. The garage's name heads the document; drafts are stamped DRAFT and fully paid invoices PAID. Email goes through SMTP (`nodemailer`, `MAIL_*`/`SMTP_*` settings) instead of PHP `mail()`, with an editable recipient, subject and message. Emailing an estimate marks it sent; emailing a draft invoice issues it first. The issue, PDF and send share one transaction, so a failed send changes nothing. Every attempt is logged in `document_emails` (migration 004) and shown in the email form.
- **Stock quantities only change through movements.** The PHP stock form let anyone overwrite the quantity with no record. Now the quantity is set once (opening stock, logged) and afterwards changes only via a stock check (counted quantity + reason), parts used on job cards, or deliveries; every change appears in the item's history. Items are archived rather than deleted. The stock list adds a low-stock filter, an "on order" column, stock value at cost and "Order more" (pre-fills a purchase order to bring the item back to twice its reorder level).
- **Supplier checks** (security fix): the PHP stock and purchase order forms trusted the posted `supplier_id` (and PO stock items), so another company's supplier could be attached. Both are now checked against the company. Stock items can have no supplier (PHP's form had no such option and failed). Supplier names are unique per company.
- **Purchase orders** have any number of lines, start as drafts (editable, deletable), are placed when ready, can be received in part deliveries (each adds stock and a movement referencing the PO), and can be cancelled until something is received. PHP orders had one line and could only be received in full. Migration 005 adds order notes and the received date.
- **Supplier invoices** (new; PHP had none): the delivery's invoice is uploaded as a PDF or photo and read by Claude (`INVOICE_READER`), or typed in, then checked beside the scan and received into stock. The supplier is matched by name or account number, parts by a part number matched on an earlier invoice from that supplier, then by SKU, and only by name when no part number is printed. Unmatched parts become new stock items, created on receipt with a sale price of £0 that the page asks you to set. Receiving updates each item's cost price to the invoice cost. A linked purchase order is counted down, but only by what is still outstanding on it, so parts already received against the order aren't added twice. The same supplier invoice number can't be received twice. Receipt movements now record their unit cost, from the invoice or, for purchase order receipts, from the order line. Migrations 010 and 011.
- **Supplier trade accounts** (new; PHP had none): owners link a garage's own trade account with a supplier. The details are checked with the supplier first, stored encrypted, and never shown again. Order parts searches the supplier's catalogue, shows whether each part is already stocked, and adds parts to a draft purchase order at the supplier's price, creating a stock item (sale price £0, to set) for new parts. A draft for a linked supplier is sent with "Send to supplier", or marked as ordered when it was ordered another way. Lines carry the supplier's part number: from the catalogue, a part number matched on an earlier invoice, or the SKU. "Check with supplier" records the supplier's status, and invoices it sends become draft supplier invoices linked to the order. If the supplier refuses the details, the connection is marked for reconnecting and nothing is sent. Only the made-up test supplier has an adapter so far. Migration 012. NI-number encryption now shares `lib/field-crypto.ts` (same format).
- **Job categories** (new; PHP had only the free-text job type): every booking and estimate has a category from a fixed list (`JOB_CATEGORY_LABELS` in shared/domain.ts: Servicing, MOT, Brakes, Tyres & wheels…), not yet editable per garage. Forms suggest one from the job type until the user picks one. Existing jobs were categorised by migration 013 with the same keyword rules, falling back to Other repairs. The diary card colour now follows the category (MOT green, servicing blue) instead of looking for "mot"/"service" in the job type. The owner money view groups and filters by category.
- **Money view** (new; owners only, `/money`): money in shown two ways that are kept separate so they can be reconciled: invoiced (issued invoices by issue date, split into labour, parts and other) and received (payments by the day they were taken). Payments are never shared out across invoice lines. Also shows what is owed today (and how much is overdue); money out on parts as received supplier bills (parts and charges, by invoice date) and stock parts used on the invoiced jobs at cost; a table by job category with gross profit (net sales less parts at cost; wages aren't recorded); and lists of the invoices, payments and bills behind the figures. Filters: period (up to two years), job category, cost type. Supplier bills aren't filtered by category and payments aren't filtered by cost type; the page says so when those filters are on.
- **Customer SMS** shows the message history with live delivery status (PHP stored messages but never showed them, and never updated their status). Twilio delivery receipts arrive at `/api/webhooks/twilio/sms-status`, verified with Twilio's request signature, and statuses never go backwards when receipts arrive out of order. The page shows the exact number texted ("07…" → "+447…"; "447…" and "00447…" are now accepted too) and how many texts the message will be billed as: emoji or other non-GSM characters cut the limit from 160 to 70 per text. Templates greet the customer by first name. `TWILIO_FROM` can also be a Messaging Service SID.
- **Reminders**: the PHP page only listed reminders and nothing could create them. They can now be added from a vehicle (the owner is implied) or for a customer only (e.g. payment), with a suggested message, edited while to do, sent by SMS (logged in the customer's SMS history), marked contacted (e.g. phoned), dismissed and reopened. The list is split into Due (overdue or within 30 days, the same set the header bell counts), Upcoming and Done, which records who dealt with it and when. Migration 006 adds `created_at`, `completed_at`, `completed_by` and `sms_message_id`. The vehicle and customer are checked against the company (the table's foreign keys don't include `company_id`).
- **HR, employees**: the PHP team member page and HR record are one page, `/team/:id`. Other roles see the team and basic details; contacts, NI number, documents, training and absence history stay owner/manager only, as in PHP. NI numbers are validated (HMRC format), shown masked, and can be revealed by owners and managers (each view is audited as `employee.ni.viewed`). They are still encrypted exactly as PHP did, so `HR_ENCRYPTION_KEY` must be the PHP `config['hr_encryption_key']`. The NI number is now in the onboarding form (PHP only had it on the HR record). Working hours can be edited per weekday (PHP always created Monday to Friday 08:30 to 17:00 and never let you change them). Leavers are taken out of the diary automatically, and reactivating someone checks the plan's technician limit, like adding them. Onboarding tasks can be added and removed, and training records removed. The team list flags open onboarding tasks and training that has expired or expires within 60 days (a newer record for the same course clears it). Deleting an employee (owner only) also deletes their document files, and is refused if they have diary bookings.
- **HR documents**: PHP listed documents but had no way to open them. They can now be opened (served inline, `no-store`, every view audited as `employee.document.viewed`) and removed. File type is checked from the content (PDF, JPG or PNG, up to 10 MB). Upload filenames are decoded as UTF-8 (multer defaults to Latin-1, which also affected job photos).
- **Holiday and sickness**: one calendar, as PHP's `team-calendar.php`, but absences can now be changed, approved or declined, cancelled (kept in history) or deleted; PHP could only add them. Pending holiday requests are listed for owners and managers with Approve and Decline. Two absences for the same person can't overlap. Days are counted in working days from the person's working hours (rota staff and anyone without hours count Monday to Friday; bank holidays are not excluded), and holiday used and left this holiday year is shown on the employee record and after each booking. PHP calculated the holiday year but never used it; a start day past the end of a short month now uses the month's last day instead of rolling into the next month. Sickness notes are hidden from roles other than owner and manager. The workshop diary marks technicians who are on holiday or off sick that day. Migration 007 adds who decided a holiday and when.
- **Rota**: everyone can view the rota (PHP: owners and managers only); owners and managers can add, change and remove shifts, and copy last week's shifts. Shifts can't overlap for the same person, must end after they start, and can be added for fixed-hours staff as extra cover. Holiday and sickness show on the rota, and each person's planned hours for the week are totalled.
- **HR tenancy** (security fix): the HR tables' foreign keys now include `company_id` (migration 007), so an HR row can't point at another company's employee even if application code slipped.
- **Line editor** (estimates and draft invoices) is a shared component: full-width columns, a net amount per line
  and live totals. It adapts to the width it is placed in (CSS container queries), becoming stacked cards when narrow.
- **Invoices**: numbers keep the PHP format (`INV-<year>-<count+1>`) but are allocated under a lock, so simultaneous
  invoices can't collide; payments lock the invoice so two at once can't overpay, and the payment method is
  validated. The invoice page also lists the payments taken (PHP showed only the balance).
- Photo uploads check the file's real content (magic bytes) rather than trusting the browser's MIME type, as PHP's
  `finfo` did. Files go to `STORAGE_DIR/job-photos` (default `./storage` in the app root).

## Moving the data from MySQL (not built yet)

The PostgreSQL schema (`server/db/migrations/001_initial.sql`) keeps every table, column and id from
`bayline-complete.sql` + `mysql-update-b4.sql`, so an import script can copy rows table by table:

- Insert ids explicitly (columns are `generated by default as identity`), then reset each sequence:
  `select setval(pg_get_serial_sequence('customers','id'), (select max(id) from customers));`
- `TINYINT(1)` → boolean; `ENUM` → text (values unchanged); `JSON` → jsonb.
- MySQL `TIMESTAMP`/`DATETIME` values that are system instants (`created_at`, `*_at` stamped with `NOW()`) become
  `timestamptz`: interpret them as `Europe/London` local time. `bookings.starts_at/ends_at` stay wall-clock
  `timestamp` values: copy them unchanged.
- Password hashes copy as-is: PHP `$2y$` bcrypt hashes are accepted (`server/auth/password.ts`).
- Uploaded files must be copied separately, keeping their stored names: `storage/job-photos` to
  `STORAGE_DIR/job-photos`, and the PHP `hr_document_path` (default `storage/hr-documents`) to
  `STORAGE_DIR/hr-documents`.
- `technicians.ni_number_encrypted` copies as-is; set `HR_ENCRYPTION_KEY` to the PHP `hr_encryption_key`.
- Import HR rows after `technicians`: migration 007's foreign keys need each row's `company_id` to match its
  technician's (rows that don't were already broken in PHP).
