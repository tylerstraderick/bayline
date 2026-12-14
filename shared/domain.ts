// Domain constants shared by the API (server/) and the React app (client/).
// Keep these in sync with the CHECK constraints in server/db/migrations.

export const COMPANY_ROLES = ['owner', 'manager', 'advisor', 'technician', 'viewer'] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

/** Role groups used for authorisation, mirroring the PHP app's require_role() calls. */
export const ROLE_GROUPS = {
  ownerOnly: ['owner'],
  management: ['owner', 'manager'],
  frontDesk: ['owner', 'manager', 'advisor'],
  workshop: ['owner', 'manager', 'advisor', 'technician'],
} as const satisfies Record<string, readonly CompanyRole[]>;

export const BOOKING_STATUSES = ['draft', 'confirmed', 'checked_in', 'complete', 'cancelled'] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
export const BOOKING_STATUS_LABELS: Record<BookingStatus, string> = {
  draft: 'Draft',
  confirmed: 'Confirmed',
  checked_in: 'Checked in',
  complete: 'Complete',
  cancelled: 'Cancelled',
};

export const PARTS_STATUSES = ['not_required', 'awaiting', 'ready'] as const;
export type PartsStatus = (typeof PARTS_STATUSES)[number];
export const PARTS_STATUS_LABELS: Record<PartsStatus, string> = {
  not_required: 'Not required',
  awaiting: 'Awaiting parts',
  ready: 'Ready',
};

export const AUTHORISATION_STATUSES = ['not_sent', 'sent', 'approved', 'declined'] as const;
export type AuthorisationStatus = (typeof AUTHORISATION_STATUSES)[number];

export const JOB_CARD_STATUSES = ['not_started', 'in_progress', 'paused', 'awaiting_parts', 'complete'] as const;
export type JobCardStatus = (typeof JOB_CARD_STATUSES)[number];

export const WORKFLOW_STAGES = [
  'awaiting_arrival',
  'checked_in',
  'in_progress',
  'waiting_parts',
  'waiting_authorisation',
  'quality_check',
  'ready_collection',
  'collected',
] as const;
export type WorkflowStage = (typeof WORKFLOW_STAGES)[number];
export const WORKFLOW_STAGE_SHORT_LABELS: Record<WorkflowStage, string> = {
  awaiting_arrival: 'Awaiting',
  checked_in: 'Checked in',
  in_progress: 'In progress',
  waiting_parts: 'Waiting parts',
  waiting_authorisation: 'Awaiting approval',
  quality_check: 'Quality check',
  ready_collection: 'Ready',
  collected: 'Collected',
};

export const QUICK_BOOKING_JOB_TYPES = ['Full service', 'MOT test', 'Diagnostics', 'Repair'] as const;

// Job categories: a fixed list for now (not editable per garage). Every booking and estimate has one alongside its
// free-text job type, so work and money can be grouped and filtered by the kind of job.
export const JOB_CATEGORY_LABELS = {
  servicing: 'Servicing',
  mot: 'MOT',
  diagnostics: 'Diagnostics',
  brakes: 'Brakes',
  tyres: 'Tyres & wheels',
  suspension: 'Suspension & steering',
  exhaust: 'Exhaust',
  clutch_gearbox: 'Clutch & gearbox',
  engine: 'Engine & cooling',
  electrical: 'Electrical',
  air_con: 'Air conditioning',
  bodywork: 'Bodywork & glass',
  other: 'Other repairs',
} as const;
export type JobCategory = keyof typeof JOB_CATEGORY_LABELS;
export const JOB_CATEGORIES = Object.keys(JOB_CATEGORY_LABELS) as JobCategory[];

/**
 * Keyword rules that suggest a category from the job type, checked in order (case-insensitive). The patterns use
 * only syntax that JavaScript and PostgreSQL regexes read the same way, because migration 013 copies them to
 * categorise existing jobs; server/test/job-categories.test.ts checks the two stay the same.
 */
export const JOB_CATEGORY_RULES: readonly (readonly [JobCategory, string])[] = [
  ['mot', '(^|[^a-z])mot([^a-z]|$)'],
  ['air_con', 'air ?con|a/c|climate control|re-?gas'],
  ['diagnostics', 'diagnos|fault|warning light|engine light|investigat|check light'],
  ['servicing', 'servic|oil (and filter|change)'],
  ['brakes', 'brake|(^|[^a-z])(pads?|discs?)([^a-z]|$)|caliper'],
  ['tyres', 'tyre|tire|wheel|tracking|alignment|puncture|balanc'],
  ['clutch_gearbox', 'clutch|gearbox|gear box|transmission|flywheel'],
  ['exhaust', 'exhaust|catalytic|(^|[^a-z])(cat|dpf)([^a-z]|$)|silencer|back box'],
  ['suspension', 'suspension|shock|spring|steering|track rod|wishbone|bush|ball joint|drop link'],
  ['engine', 'engine|timing|cam ?belt|head gasket|coolant|radiator|water pump|thermostat|turbo'],
  ['electrical', 'batter|alternator|starter|electric|bulb|light|wiring|fuse'],
  ['bodywork', 'body|dent|scratch|paint|bumper|windscreen|glass|mirror'],
];
const jobCategoryPatterns = JOB_CATEGORY_RULES.map(([category, pattern]) => [category, new RegExp(pattern, 'i')] as const);

/** The category to store for a new job: the one chosen, else the one the job type suggests, else Other repairs. */
export function jobCategoryFor(chosen: JobCategory | null | undefined, jobType: string): JobCategory {
  return chosen ?? guessJobCategory(jobType) ?? 'other';
}

/** The category a job type suggests, or null when nothing matches. Only ever a suggestion the user can change. */
export function guessJobCategory(jobType: string | null | undefined): JobCategory | null {
  const text = (jobType ?? '').trim();
  if (!text) return null;
  return jobCategoryPatterns.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

/** "snake_case_value" -> "Snake case value" */
export function humanise(value: string | null | undefined): string {
  if (!value) return '';
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const ESTIMATE_ITEM_TYPES = ['labour', 'part', 'other'] as const;
export type EstimateItemType = (typeof ESTIMATE_ITEM_TYPES)[number];
/** Cost types in the owner money view: invoice line types, and supplier bill lines (parts, and charges as other). */
export const COST_TYPE_LABELS: Record<EstimateItemType, string> = { labour: 'Labour', part: 'Parts', other: 'Other' };

export const INSPECTION_RESULTS = ['not_checked', 'pass', 'advisory', 'fail'] as const;
export type InspectionResult = (typeof INSPECTION_RESULTS)[number];

/** Health-check items added to every new job card (same list the PHP schema seeded). */
export const DEFAULT_INSPECTION_ITEMS = ['Tyres and pressures', 'Brakes', 'Fluid levels', 'Lights and electrical'] as const;

export const JOB_ACTIONS = ['start', 'pause', 'complete'] as const;
export type JobAction = (typeof JOB_ACTIONS)[number];

/** VAT-inclusive totals for estimate/invoice lines. Rounded to pence once, at the end. */
export function lineTotals(lines: readonly { quantity: number; unit_price: number; vat_rate: number }[]) {
  let subtotal = 0;
  let vat = 0;
  for (const line of lines) {
    const net = line.quantity * line.unit_price;
    subtotal += net;
    vat += (net * line.vat_rate) / 100;
  }
  const round = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
  // Total is the sum of the displayed (rounded) figures, so the three always add up on paper.
  return { subtotal: round(subtotal), vat: round(vat), total: round(round(subtotal) + round(vat)) };
}

export const WORKFLOW_STAGE_LABELS: Record<WorkflowStage, string> = {
  awaiting_arrival: 'Awaiting arrival',
  checked_in: 'Checked in',
  in_progress: 'In progress',
  waiting_parts: 'Waiting for parts',
  waiting_authorisation: 'Waiting for authorisation',
  quality_check: 'Quality check',
  ready_collection: 'Ready for collection',
  collected: 'Collected',
};

export const INVOICE_STATUSES = ['draft', 'sent', 'part_paid', 'paid', 'void'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const PAYMENT_METHODS = ['card', 'cash', 'bank_transfer', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  card: 'Card',
  cash: 'Cash',
  bank_transfer: 'Bank transfer',
  other: 'Other',
};

export const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: 'Draft',
  sent: 'Issued',
  part_paid: 'Part paid',
  paid: 'Paid',
  void: 'Void',
};

/** Draft invoices can still be edited and rebuilt; anything else has been issued to the customer. */
export function isInvoiceIssued(status: InvoiceStatus | null | undefined): boolean {
  return !!status && status !== 'draft';
}

// The job lifecycle shown on the estimate's progress rail and used to pick the "next step".
export const JOB_STAGES = ['estimate', 'authorisation', 'workshop', 'invoice', 'payment'] as const;
export type JobStage = (typeof JOB_STAGES)[number];
export const JOB_STAGE_LABELS: Record<JobStage, string> = {
  estimate: 'Estimate',
  authorisation: 'Authorisation',
  workshop: 'Workshop job',
  invoice: 'Invoice',
  payment: 'Payment',
};

export interface JobProgressInput {
  authorisation_status: AuthorisationStatus;
  booking_status: BookingStatus;
  job_status: JobCardStatus | null;
  invoice_status: InvoiceStatus | null;
}

/**
 * Which stages are complete and which one is current. One function so the estimate, job card and invoice pages
 * can't disagree about where a job is.
 */
export function jobProgress(input: JobProgressInput): {
  done: Record<JobStage, boolean>;
  current: JobStage | null;
  skipped: JobStage[];
} {
  const done: Record<JobStage, boolean> = {
    estimate: true,
    authorisation: input.authorisation_status === 'approved',
    workshop: input.job_status === 'complete' || input.booking_status === 'complete',
    invoice: isInvoiceIssued(input.invoice_status) && input.invoice_status !== 'void',
    payment: input.invoice_status === 'paid',
  };
  // The job is at the first unfinished stage after the furthest one reached. Earlier stages that were never
  // recorded (e.g. work done without logging the customer's approval) are "skipped", not current.
  const furthest = JOB_STAGES.reduce((last, stage, index) => (done[stage] ? index : last), -1);
  const current = JOB_STAGES.slice(furthest + 1).find((stage) => !done[stage]) ?? null;
  const skipped = JOB_STAGES.slice(0, furthest).filter((stage) => !done[stage]);
  return { done, current, skipped };
}

export const PURCHASE_ORDER_STATUSES = ['draft', 'ordered', 'part_received', 'received', 'cancelled'] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];
export const PURCHASE_ORDER_STATUS_LABELS: Record<PurchaseOrderStatus, string> = {
  draft: 'Draft',
  ordered: 'Ordered',
  part_received: 'Part received',
  received: 'Received',
  cancelled: 'Cancelled',
};

export const STOCK_MOVEMENT_LABELS: Record<'receipt' | 'allocation' | 'return' | 'adjustment', string> = {
  receipt: 'Received',
  allocation: 'Used on job',
  return: 'Returned',
  adjustment: 'Adjustment',
};

/** "PO-00012" */
export function purchaseOrderRef(id: number): string {
  return `PO-${String(id).padStart(5, '0')}`;
}

export const SUPPLIER_INVOICE_STATUS_LABELS = { draft: 'Draft', received: 'Received' } as const;
export type SupplierInvoiceStatus = keyof typeof SUPPLIER_INVOICE_STATUS_LABELS;
export const SUPPLIER_INVOICE_LINE_TYPES = ['part', 'charge'] as const;
/** What receiving does with a line: add to an existing stock item, create a new one, or record the cost only. */
export const STOCK_ACTIONS = ['existing', 'new', 'none'] as const;
export type StockAction = (typeof STOCK_ACTIONS)[number];

/**
 * Supplier part numbers are printed with assorted spacing and punctuation ("BP 1001", "bp-1001"): compare them
 * uppercased with only letters and digits.
 */
export function normalisePartNumber(value: string | null | undefined): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Supplier invoice totals from its lines (unit costs are net), via lineTotals so preview and server agree. */
export function supplierInvoiceTotals(lines: readonly { quantity: number; unit_cost: number; vat_rate: number }[]) {
  return lineTotals(lines.map((line) => ({ quantity: line.quantity, unit_price: line.unit_cost, vat_rate: line.vat_rate })));
}

/** Pennies of rounding allowed between the lines and the totals printed on a supplier invoice. */
export const INVOICE_TOTAL_TOLERANCE = 0.05;
export const SUPPLIER_INVOICE_SOURCES = ['scan', 'manual', 'supplier'] as const;
export type SupplierInvoiceSource = (typeof SUPPLIER_INVOICE_SOURCES)[number];

// Supplier trade account connections (server/lib/supplier-connections.ts). Which providers can be used is decided by
// the server (an adapter exists and is turned on): GET /api/supplier-connections lists them.
export const SUPPLIER_PROVIDERS = ['test', 'napa', 'euro_car_parts'] as const;
export type SupplierProvider = (typeof SUPPLIER_PROVIDERS)[number];
export interface SupplierCredentialField {
  key: string;
  label: string;
  secret?: boolean;
  hint?: string;
}
const tradeAccountFields: SupplierCredentialField[] = [
  { key: 'account_number', label: 'Trade account number' },
  { key: 'api_key', label: 'API key or password', secret: true },
];
export const SUPPLIER_PROVIDER_INFO: Record<SupplierProvider, { label: string; fields: SupplierCredentialField[] }> = {
  test: {
    label: 'Test supplier (made-up catalogue)',
    fields: [
      { key: 'account_number', label: 'Trade account number', hint: 'Any value.' },
      { key: 'api_key', label: 'API key', secret: true, hint: 'Any value; "invalid" is refused.' },
    ],
  },
  napa: { label: 'NAPA', fields: tradeAccountFields },
  euro_car_parts: { label: 'Euro Car Parts', fields: tradeAccountFields },
};
export const SUPPLIER_ORDER_STATUS_LABELS = {
  placed: 'Placed with supplier',
  dispatched: 'Dispatched',
  delivered: 'Delivered',
  cancelled: 'Cancelled by supplier',
} as const;
export type SupplierOrderStatus = keyof typeof SUPPLIER_ORDER_STATUS_LABELS;

/** Quantity that brings an item back up to twice its reorder level (at least 1). Used to pre-fill "Order more". */
export function suggestedOrderQuantity(quantity: number, reorderLevel: number): number {
  return Math.max(1, Math.ceil(reorderLevel * 2 - quantity));
}

// SMS ----------------------------------------------------------------------------------

/** Longest message the app allows (same as the PHP app): three concatenated GSM texts. */
export const SMS_MAX_LENGTH = 480;

/**
 * A UK-style phone number as E.164 ("+447700900123"), or null if it can't be one. "07…" and "447…"/"00447…" become
 * "+447…"; numbers already in +country format are kept. Mirrors the PHP app's rule, plus the 44/0044 forms.
 */
export function normaliseMobile(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let digits = phone.replace(/[^0-9+]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  else if (digits.startsWith('0')) digits = `+44${digits.slice(1)}`;
  else if (digits.startsWith('44')) digits = `+${digits}`;
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

// GSM 03.38 basic character set (+ the extension table, which costs two characters each).
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM_EXTENDED = new Set('^{}\\[~]|€');

/**
 * How a message will be billed: number of SMS parts and the encoding. GSM-7 fits 160 characters (153 per part when
 * split); anything outside the GSM set (emoji, curly quotes…) switches the whole message to UCS-2: 70 (67 per part).
 */
export function smsSegments(text: string): { segments: number; encoding: 'GSM-7' | 'UCS-2'; length: number } {
  let gsmLength = 0;
  let gsm = true;
  for (const char of text) {
    if (GSM_BASIC.has(char)) gsmLength += 1;
    else if (GSM_EXTENDED.has(char)) gsmLength += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) return { segments: gsmLength === 0 ? 0 : gsmLength <= 160 ? 1 : Math.ceil(gsmLength / 153), encoding: 'GSM-7', length: gsmLength };
  // UCS-2 counts UTF-16 code units (an emoji is two).
  const units = text.length;
  return { segments: units <= 70 ? 1 : Math.ceil(units / 67), encoding: 'UCS-2', length: units };
}

export const SMS_STATUSES = ['draft', 'queued', 'sent', 'delivered', 'failed', 'undelivered'] as const;
export type SmsStatus = (typeof SMS_STATUSES)[number];
export const SMS_STATUS_LABELS: Record<SmsStatus, string> = {
  draft: 'Draft',
  queued: 'Queued',
  sent: 'Sent',
  delivered: 'Delivered',
  failed: 'Failed',
  undelivered: 'Not delivered',
};

// Reminders ----------------------------------------------------------------------------

export const REMINDER_TYPES = ['mot', 'service', 'follow_up', 'payment'] as const;
export type ReminderType = (typeof REMINDER_TYPES)[number];
export const REMINDER_TYPE_LABELS: Record<ReminderType, string> = {
  mot: 'MOT',
  service: 'Service',
  follow_up: 'Follow-up',
  payment: 'Payment',
};

export const REMINDER_STATUSES = ['pending', 'sent', 'dismissed'] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];
export const REMINDER_STATUS_LABELS: Record<ReminderStatus, string> = {
  pending: 'To do',
  sent: 'Sent',
  dismissed: 'Dismissed',
};

/** Reminders due within this many days count as "due" (the header bell uses the same window). */
export const REMINDER_DUE_WINDOW_DAYS = 30;

/** Suggested SMS for a reminder. `dueLabel` is a formatted date, e.g. "15 October 2026". */
export function defaultReminderMessage(input: {
  type: ReminderType;
  customerName: string;
  companyName: string;
  registration?: string | null;
  dueLabel: string;
}): string {
  const first = input.customerName.trim().split(/\s+/)[0] || input.customerName;
  const vehicle = input.registration ? `${input.registration} ` : 'your vehicle ';
  switch (input.type) {
    case 'mot':
      return `Hello ${first}, the MOT for ${vehicle}is due on ${input.dueLabel}. Reply or call ${input.companyName} to book it in.`;
    case 'service':
      return `Hello ${first}, ${vehicle}is due a service on ${input.dueLabel}. Reply or call ${input.companyName} to book it in.`;
    case 'payment':
      return `Hello ${first}, this is a reminder from ${input.companyName} that a payment is due on ${input.dueLabel}. Thank you.`;
    default:
      return `Hello ${first}, ${input.companyName} here, just following up about ${vehicle.trim()}. Please get in touch if there is anything we can help with.`;
  }
}

// HR ----------------------------------------------------------------------------------

/** Diary column colours (the diary CSS has a class for each). */
export const TECHNICIAN_COLOURS = ['blue', 'green', 'orange'] as const;
export type TechnicianColour = (typeof TECHNICIAN_COLOURS)[number];

export const EMPLOYMENT_STATUSES = ['onboarding', 'active', 'leaver'] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number];
export const EMPLOYMENT_STATUS_LABELS: Record<EmploymentStatus, string> = {
  onboarding: 'Onboarding',
  active: 'Employed',
  leaver: 'Leaver',
};

export const WORK_PATTERNS = ['fixed', 'rota'] as const;
export type WorkPattern = (typeof WORK_PATTERNS)[number];
export const WORK_PATTERN_LABELS: Record<WorkPattern, string> = {
  fixed: 'Fixed hours',
  rota: 'Weekly rota',
};

export const ABSENCE_TYPES = ['holiday', 'sickness'] as const;
export type AbsenceType = (typeof ABSENCE_TYPES)[number];
export const ABSENCE_STATUSES = ['pending', 'approved', 'recorded', 'cancelled'] as const;
export type AbsenceStatus = (typeof ABSENCE_STATUSES)[number];
export const ABSENCE_STATUS_LABELS: Record<AbsenceStatus, string> = {
  pending: 'Requested',
  approved: 'Approved',
  recorded: 'Recorded',
  cancelled: 'Cancelled',
};
/** Statuses each absence type can have (sickness is simply recorded). */
export const ABSENCE_STATUSES_FOR: Record<AbsenceType, readonly AbsenceStatus[]> = {
  holiday: ['pending', 'approved', 'cancelled'],
  sickness: ['recorded', 'cancelled'],
};

export const HR_DOCUMENT_TYPES = [
  'Offer letter',
  'Employment contract',
  'Right to work',
  'Emergency contact form',
  'Driving licence',
  'Training certificate',
  'Other',
] as const;
export type HrDocumentType = (typeof HR_DOCUMENT_TYPES)[number];
export const HR_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

/** Checklist created for every new employee (same tasks as the PHP onboarding form). */
export const DEFAULT_ONBOARDING_TASKS = [
  'Offer letter issued',
  'Employment contract signed',
  'Right to work checked',
  'Emergency contact recorded',
  'Payroll details confirmed',
  'Health and safety induction',
  'Workshop systems training',
] as const;

/** ISO weekdays: 1 = Monday … 7 = Sunday (PHP date('N')). */
export const WEEKDAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
export const WEEKDAY_SHORT = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

/** New fixed-hours employees work Monday to Friday, 08:30–17:00 with a 30 minute break (as in PHP). */
export const DEFAULT_FIXED_HOURS = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, starts_at: '08:30', ends_at: '17:00', break_minutes: 30 }));

/** ISO weekday (1 = Monday … 7 = Sunday) of a YYYY-MM-DD date. */
export function isoWeekday(isoDate: string): number {
  const day = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/** Paid hours in a shift: "08:30" to "17:00" with a 30 minute break is 8. */
export function shiftHours(startsAt: string, endsAt: string, breakMinutes: number): number {
  const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  return Math.max(0, minutes(endsAt) - minutes(startsAt) - breakMinutes) / 60;
}

/**
 * National Insurance number in the standard form ("QQ123456C"), or null if it isn't one. Spaces and case are
 * ignored. Rejects the prefixes HMRC never issues (D, F, I, Q, U, V first; D, F, I, O, Q, U, V second; BG, GB, NK,
 * KN, TN, NT, ZZ).
 */
export function normaliseNiNumber(value: string): string | null {
  const ni = value.replace(/\s+/g, '').toUpperCase();
  return /^(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\d{6}[A-D]$/.test(ni) ? ni : null;
}

/** "QQ 12 34 56 C" */
export function formatNiNumber(ni: string): string {
  return ni.length === 9 ? `${ni.slice(0, 2)} ${ni.slice(2, 4)} ${ni.slice(4, 6)} ${ni.slice(6, 8)} ${ni.slice(8)}` : ni;
}

/** Training is flagged when it has expired or expires within this many days. */
export const TRAINING_EXPIRY_WARNING_DAYS = 60;
export type TrainingState = 'expired' | 'expiring' | 'current' | 'no_expiry';
export function trainingState(expiresOn: string | null, today: string, warningEnd: string): TrainingState {
  if (!expiresOn) return 'no_expiry';
  if (expiresOn < today) return 'expired';
  return expiresOn <= warningEnd ? 'expiring' : 'current';
}

/** How someone off on a given day is described in the diary, team list and rota. */
export const ABSENCE_DAY_LABELS: Record<AbsenceType, string> = {
  holiday: 'On holiday',
  sickness: 'Off sick',
};
