// Response shapes of the JSON API. Imported by server routes (to type what they send) and by the React client.
// Date conventions: wall-clock booking times are "YYYY-MM-DD HH:MM:SS" strings; dates are "YYYY-MM-DD";
// timestamptz values arrive as ISO strings.

import type {
  AbsenceStatus,
  AbsenceType,
  AuthorisationStatus,
  BookingStatus,
  CompanyRole,
  EmploymentStatus,
  EstimateItemType,
  InspectionResult,
  InvoiceStatus,
  JobCardStatus,
  PaymentMethod,
  PartsStatus,
  JobCategory,
  PurchaseOrderStatus,
  SupplierInvoiceSource,
  SupplierOrderStatus,
  SupplierProvider,
  ReminderStatus,
  ReminderType,
  SmsStatus,
  StockAction,
  SupplierInvoiceStatus,
  TechnicianColour,
  TrainingState,
  WorkflowStage,
  WorkPattern,
} from './domain';

export interface ApiError {
  error: string;
  details?: { fields?: Record<string, string> } & Record<string, unknown>;
}

export interface ActiveCompany {
  id: number;
  name: string;
  slug: string;
  holiday_unit: 'days' | 'hours';
  holiday_year_start_month: number;
  holiday_year_start_day: number;
  role: CompanyRole;
}

export interface SessionResponse {
  csrfToken: string;
  user: { id: number; name: string } | null;
  company: ActiveCompany | null;
  /** Optional integrations switched on for this installation (server config). */
  features: AppFeatures;
}

export interface AppFeatures {
  /** DVLA vehicle lookup by registration (DVLA_TRANSPORT). */
  dvla: boolean;
  /** Reading supplier invoices from a scan or PDF (INVOICE_READER). */
  invoiceReader: boolean;
  /** Linking supplier trade accounts to search and order parts (a provider is available and SUPPLIER_CREDENTIALS_KEY is set). */
  supplierConnections: boolean;
}

export interface HeaderSummary {
  pendingReminders: number;
}

export interface TechnicianOption {
  id: number;
  name: string;
}

// Dashboard ------------------------------------------------------------------

export interface DashboardJob {
  id: number;
  /** Null for an estimate not yet booked into the diary (pending authorisations). */
  starts_at: string | null;
  job_type: string;
  full_name: string;
  registration: string;
}

export interface DashboardGroup {
  key: string;
  title: string;
  description: string;
  tone: 'blue' | 'green' | 'amber' | 'purple' | 'red' | 'orange';
  /** Where a job in this group links to. */
  link: 'booking' | 'job-card' | 'estimate';
  count: number;
  jobs: DashboardJob[];
}

export interface DashboardResponse {
  greeting: 'morning' | 'afternoon' | 'evening';
  today: string;
  stats: { label: string; value: number; caption: string }[];
  groups: DashboardGroup[];
  capacityPercent: number;
  availability: { id: number; name: string; daily_hours: number; booked_minutes: number }[];
}

// Diary ----------------------------------------------------------------------

export interface DiaryTechnician {
  id: number;
  name: string;
  daily_hours: number;
  booked_hours: number;
  /** Approved holiday or recorded sickness covering the diary date. */
  absence: AbsenceType | null;
}

export interface DiaryBooking {
  id: number;
  job_type: string;
  job_category: JobCategory;
  starts_at: string;
  ends_at: string;
  status: BookingStatus;
  workflow_stage: WorkflowStage;
  estimate_total: number;
  parts_status: PartsStatus;
  notes: string | null;
  technician_id: number;
  technician_name: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  registration: string;
  make_model: string;
  mileage: number | null;
}

export interface DiaryResponse {
  date: string;
  today: string;
  technicians: DiaryTechnician[];
  bookings: DiaryBooking[];
}

export interface BookingEditResponse {
  booking: {
    id: number;
    technician_id: number;
    job_type: string;
    job_category: JobCategory;
    starts_at: string;
    ends_at: string;
    status: BookingStatus;
    estimate_total: number;
    parts_status: PartsStatus;
    notes: string | null;
  };
  technicians: TechnicianOption[];
}

// Customers ------------------------------------------------------------------

export interface CustomerListRow {
  id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  vehicles: number;
  created_at: string;
}

export interface Customer {
  id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  created_at: string;
}

export interface CustomerVehicle {
  id: number;
  registration: string;
  make_model: string;
  mileage: number | null;
}

export interface CustomerDetailResponse {
  customer: Customer;
  vehicles: CustomerVehicle[];
}

// Vehicles -------------------------------------------------------------------

export interface VehicleListRow {
  id: number;
  registration: string;
  make_model: string;
  customer_id: number;
  customer: string;
  mileage: number;
  created_at: string;
  mot_expiry_date: string | null;
}

export interface Vehicle {
  id: number;
  customer_id: number;
  registration: string;
  make_model: string;
  mileage: number | null;
  created_at: string;
  /** From DVLA (all null until the vehicle has been looked up); dates are YYYY-MM-DD. */
  colour: string | null;
  year_of_manufacture: number | null;
  fuel_type: string | null;
  engine_capacity: number | null;
  mot_status: string | null;
  mot_expiry_date: string | null;
  tax_status: string | null;
  tax_due_date: string | null;
  /** ISO timestamp of the last DVLA check, or null. */
  dvla_checked_at: string | null;
}

/** A DVLA Vehicle Enquiry Service record, tidied up (GET /api/vehicles/dvla). VES has no model or mileage. */
export interface DvlaVehicle {
  registration: string;
  /** "Volkswagen", "BMW" */
  make: string | null;
  colour: string | null;
  year_of_manufacture: number | null;
  /** "YYYY-MM" */
  month_of_first_registration: string | null;
  fuel_type: string | null;
  /** cc; 0 for electric */
  engine_capacity: number | null;
  /** "Valid", "Not valid", "No details held by DVLA", "No results returned" */
  mot_status: string | null;
  mot_expiry_date: string | null;
  /** "Taxed", "Untaxed", "SORN", "Not Taxed for on Road Use" */
  tax_status: string | null;
  tax_due_date: string | null;
}

export interface DvlaLookupResponse {
  /** Null when DVLA has no record of the registration. */
  vehicle: DvlaVehicle | null;
}

export interface VehicleJourney {
  id: number;
  /** Null for an estimate not yet booked into the diary. */
  starts_at: string | null;
  job_type: string;
  job_category: JobCategory;
  status: BookingStatus;
  workflow_stage: WorkflowStage;
  authorisation_status: AuthorisationStatus;
  estimate_total: number;
  job_card_id: number | null;
  job_status: JobCardStatus | null;
  invoice_id: number | null;
  invoice_number: string | null;
  invoice_status: string | null;
  invoice_total: number | null;
  paid_total: number;
}

export interface VehicleDetailResponse {
  vehicle: Vehicle & { customer_name: string };
  journeys: VehicleJourney[];
  /** The garage's today (YYYY-MM-DD), for MOT/tax "due in" badges. */
  today: string;
}

export interface CustomerOption {
  id: number;
  full_name: string;
}

// Search ---------------------------------------------------------------------

export interface SearchResult {
  /** 'Estimate' is an estimate not yet booked into the diary (it has no booking to edit). */
  type: 'Customer' | 'Vehicle' | 'Booking' | 'Estimate';
  id: number;
  title: string;
  subtitle: string;
}

// Estimates (an estimate is a booking plus its estimate_items) --------------------
// An estimate not yet booked into the diary has no technician or times (starts_at null, status 'draft').

export interface EstimateListRow {
  id: number;
  customer: string;
  registration: string;
  job_type: string;
  job_category: JobCategory;
  starts_at: string | null;
  estimate_total: number;
  status: BookingStatus;
  authorisation_status: AuthorisationStatus;
}

export interface EstimateLine {
  item_type: EstimateItemType;
  description: string;
  quantity: number;
  unit_price: number;
  vat_rate: number;
}

export interface EstimateDetailResponse {
  estimate: {
    id: number;
    job_type: string;
    job_category: JobCategory;
    starts_at: string | null;
    ends_at: string | null;
    technician: string | null;
    status: BookingStatus;
    authorisation_status: AuthorisationStatus;
    notes: string | null;
    customer_id: number;
    full_name: string;
    email: string | null;
    vehicle_id: number;
    registration: string;
    make_model: string;
  };
  items: (EstimateLine & { id: number })[];
  totals: { subtotal: number; vat: number; total: number };
  invoice: { id: number; status: InvoiceStatus } | null;
  jobStatus: JobCardStatus | null;
}

/** POST /api/estimates and POST /api/estimates/:id/book. `date` (YYYY-MM-DD) is the diary day, after booking. */
export interface EstimateSavedResponse {
  id: number;
  message: string;
  date?: string;
}

// Job cards (addressed by booking id, like the PHP job-card.php?booking_id=) ------

export interface JobCardResponse {
  booking: {
    id: number;
    job_type: string;
    job_category: JobCategory;
    starts_at: string;
    status: BookingStatus;
    authorisation_status: AuthorisationStatus;
    full_name: string;
    registration: string;
    make_model: string;
    technician: string;
  };
  invoice: { id: number; status: InvoiceStatus } | null;
  /** Null for bookings that have no job card yet; the page offers to open one. */
  jobCard: null | {
    id: number;
    status: JobCardStatus;
    /** Seconds logged across all timers, measured when the response was built. */
    seconds: number;
    running: boolean;
    inspections: { id: number; item: string; result: InspectionResult }[];
    notes: { id: number; note: string; user_name: string | null; created_at: string }[];
    photos: { id: number; caption: string | null; original_name: string }[];
    parts: { id: number; name: string; sku: string; quantity: number }[];
  };
  stockOptions: { id: number; sku: string; name: string; quantity: number }[];
}

// Workshop board ------------------------------------------------------------------

export interface BoardJob {
  id: number;
  workflow_stage: WorkflowStage;
  job_type: string;
  job_category: JobCategory;
  starts_at: string;
  full_name: string;
  registration: string;
  make_model: string;
  technician: string;
}

export interface WorkshopBoardResponse {
  jobs: BoardJob[];
}

// Invoices --------------------------------------------------------------------------

export interface InvoiceListRow {
  id: number;
  invoice_number: string;
  status: InvoiceStatus;
  total: number;
  paid: number;
  full_name: string;
  registration: string;
  created_at: string;
}

export interface InvoiceDetailResponse {
  invoice: {
    id: number;
    invoice_number: string;
    status: InvoiceStatus;
    subtotal: number;
    vat_total: number;
    total: number;
    due_at: string | null;
    created_at: string;
    /** Null while the invoice is a draft. */
    issued_at: string | null;
    booking_id: number;
    booking_status: BookingStatus;
    authorisation_status: AuthorisationStatus;
    customer_id: number;
    full_name: string;
    email: string | null;
    vehicle_id: number;
    registration: string;
    make_model: string;
  };
  jobStatus: JobCardStatus | null;
  items: (EstimateLine & { id: number })[];
  payments: { id: number; amount: number; method: PaymentMethod; reference: string | null; paid_at: string }[];
  paid: number;
  balance: number;
}

// Pickers (new booking modal) --------------------------------------------------------

export interface VehicleLookupResult {
  id: number;
  registration: string;
  make_model: string;
  mileage: number | null;
  customer_id: number;
  customer_name: string;
  customer_phone: string | null;
}

export interface CustomerLookupResult {
  id: number;
  full_name: string;
  phone: string | null;
  email: string | null;
  vehicles: number;
}

/** POST /api/bookings/quick: book an existing vehicle, or register a new one (for a new or existing customer). */
/** The vehicle for a new job (quick booking, new estimate): one on file, or a new one for an existing or new customer. */
export type VehicleChoiceRequest =
  | { vehicle_mode: 'existing'; vehicle_id: number }
  | {
      vehicle_mode: 'new';
      registration: string;
      make_model: string;
      mileage?: number | string | null;
      /** An existing customer, or omit it and give customer_name (and optionally customer_phone) to create one. */
      customer_id?: number | null;
      customer_name?: string;
      customer_phone?: string;
      /** The registration was looked up with DVLA in the form: save DVLA's details with the new vehicle. */
      dvla_lookup?: boolean;
    };

export type QuickBookingRequest = {
  job_type: string;
  /** Left out: the category the job type suggests, else Other repairs. */
  job_category?: JobCategory;
  technician_id: number | string;
  starts_at: string;
  ends_at: string;
} & VehicleChoiceRequest;

/** POST /api/estimates: an estimate with no booking yet. */
export type NewEstimateRequest = {
  job_type: string;
  job_category?: JobCategory;
  notes: string;
  /** Numbers may arrive as form strings; the server coerces them. */
  items: { item_type?: EstimateItemType; description: string; quantity: number | string; unit_price: number | string; vat_rate: number | string }[];
} & VehicleChoiceRequest;

/** POST /api/estimates/:id/book */
export interface BookEstimateRequest {
  technician_id: number | string;
  starts_at: string;
  ends_at: string;
}

// Documents (print / PDF / email of estimates and invoices) ---------------------------

export type DocumentType = 'estimate' | 'invoice';

/** Everything printed on an estimate or invoice. Dates are pre-formatted in the garage's timezone. */
export interface DocumentData {
  type: DocumentType;
  title: 'Estimate' | 'Invoice';
  /** Booking id for estimates, invoice id for invoices (what the URL uses). */
  id: number;
  bookingId: number;
  reference: string;
  statusLabel: string;
  /** Draft invoices are marked DRAFT on every copy. */
  draft: boolean;
  dateLabel: string;
  /** "Due 15 October 2026" (invoices) or "Valid for 30 days" (estimates). */
  termsLabel: string;
  company: { name: string };
  customer: { name: string; email: string | null; phone: string | null };
  vehicle: { registration: string; make_model: string; mileage: number | null };
  jobType: string;
  items: EstimateLine[];
  totals: { subtotal: number; vat: number; total: number };
  /** Invoices only. */
  paid: number | null;
  balance: number | null;
  notes: string | null;
}

export interface DocumentEmail {
  id: number;
  recipient: string;
  subject: string;
  status: 'sent' | 'failed';
  error_message: string | null;
  sent_by: string | null;
  created_at: string;
}

export interface DocumentResponse {
  document: DocumentData;
  emails: DocumentEmail[];
  mailEnabled: boolean;
  /** Pre-filled email form. */
  email: { to: string; subject: string; message: string };
  /** What sending will also do, e.g. issue a draft invoice. Null if nothing. */
  sendEffect: string | null;
}

// Stock and purchasing ---------------------------------------------------------------

export interface StockListRow {
  id: number;
  sku: string;
  name: string;
  supplier_id: number | null;
  supplier: string | null;
  location: string | null;
  quantity: number;
  reorder_level: number;
  cost_price: number;
  sale_price: number;
  /** Ordered on open purchase orders but not yet received. */
  on_order: number;
  is_active: boolean;
}

export interface StockOption {
  id: number;
  sku: string;
  name: string;
  supplier_id: number | null;
  cost_price: number;
  quantity: number;
  reorder_level: number;
}

export interface StockMovement {
  id: number;
  movement_type: 'receipt' | 'allocation' | 'return' | 'adjustment';
  quantity: number;
  reference: string | null;
  booking_id: number | null;
  /** Set on receipts booked from a supplier invoice. */
  supplier_invoice_id: number | null;
  unit_cost: number | null;
  created_at: string;
}

export interface StockItemResponse {
  item: StockListRow;
  movements: StockMovement[];
  openOrders: { id: number; status: PurchaseOrderStatus; expected_at: string | null; outstanding: number }[];
}

export interface SupplierRow {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  account_reference: string | null;
  items: number;
  open_orders: number;
}

export interface PurchaseOrderListRow {
  id: number;
  supplier_id: number;
  supplier: string;
  status: PurchaseOrderStatus;
  expected_at: string | null;
  created_at: string;
  line_count: number;
  total: number;
}

export interface PurchaseOrderLine {
  id: number;
  stock_item_id: number | null;
  sku: string | null;
  description: string;
  quantity: number;
  received_quantity: number;
  unit_cost: number;
  /** The supplier's part number, sent with the order. */
  supplier_part_number: string | null;
}

export interface PurchaseOrderResponse {
  order: {
    id: number;
    supplier_id: number;
    supplier: string;
    supplier_email: string | null;
    supplier_phone: string | null;
    account_reference: string | null;
    status: PurchaseOrderStatus;
    expected_at: string | null;
    ordered_at: string | null;
    received_at: string | null;
    notes: string | null;
    created_at: string;
    /** Set once the order was sent through the supplier connection. */
    supplier_order_ref: string | null;
    sent_at: string | null;
    supplier_status: SupplierOrderStatus | null;
    supplier_status_note: string | null;
    supplier_checked_at: string | null;
  };
  lines: PurchaseOrderLine[];
  total: number;
  /** The supplier's trade account connection, when there is one. */
  connection: { provider: SupplierProvider; account_name: string; status: SupplierConnectionStatus } | null;
  /** Supplier invoices linked to this order. */
  invoices: { id: number; invoice_number: string | null; status: SupplierInvoiceStatus; source: SupplierInvoiceSource }[];
}

// Supplier trade account connections ----------------------------------------------------

export type SupplierConnectionStatus = 'active' | 'failed';

export interface SupplierConnectionRow {
  supplier_id: number;
  supplier: string;
  provider: SupplierProvider;
  account_name: string;
  status: SupplierConnectionStatus;
  last_error: string | null;
  connected_at: string;
  checked_at: string | null;
}

export interface SupplierConnectionsResponse {
  /** Trade accounts can be connected on this server. */
  enabled: boolean;
  providers: { provider: SupplierProvider; available: boolean }[];
  connections: SupplierConnectionRow[];
}

export interface SupplierConnectRequest {
  provider: SupplierProvider;
  credentials: Record<string, string>;
}

export interface CatalogPartRow {
  part_number: string;
  description: string;
  brand: string | null;
  unit_cost: number;
  available: number | null;
  delivery: string | null;
  /** The garage's own stock item for this part, when it has one. */
  stock: { id: number; name: string; sku: string; quantity: number } | null;
}

export interface AddToOrderResponse {
  purchase_order_id: number;
  stock_item_id: number;
  /** The part wasn't in stock yet, so a stock item was created (sale price to set). */
  new_item: boolean;
}

// Supplier invoices -------------------------------------------------------------------

export type InvoiceReadStatus = 'none' | 'pending' | 'done' | 'failed';

export interface SupplierInvoiceListRow {
  id: number;
  status: SupplierInvoiceStatus;
  supplier_id: number | null;
  supplier: string | null;
  supplier_name_read: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  read_status: InvoiceReadStatus;
  source: SupplierInvoiceSource;
  line_count: number;
  /** Net total of the lines. */
  net: number;
  created_at: string;
  received_at: string | null;
}

export interface SupplierInvoiceLine {
  id: number;
  line_type: 'part' | 'charge';
  part_number: string | null;
  description: string;
  quantity: number;
  unit_cost: number;
  vat_rate: number;
  stock_action: StockAction;
  stock_item_id: number | null;
  stock_sku: string | null;
  stock_name: string | null;
  /** The stock item's sale price; 0 for a part created from this invoice that still needs one. */
  stock_sale_price: number | null;
  purchase_order_item_id: number | null;
  /** Still to be received on the linked purchase order line (draft invoices only). */
  order_outstanding: number | null;
}

export interface SupplierInvoiceResponse {
  invoice: {
    id: number;
    status: SupplierInvoiceStatus;
    supplier_id: number | null;
    supplier: string | null;
    supplier_name_read: string | null;
    purchase_order_id: number | null;
    invoice_number: string | null;
    invoice_date: string | null;
    order_reference: string | null;
    net_total: number | null;
    vat_total: number | null;
    gross_total: number | null;
    notes: string | null;
    file: { name: string; mime_type: string; size: number } | null;
    source: SupplierInvoiceSource;
    read_status: InvoiceReadStatus;
    read_error: string | null;
    created_at: string;
    received_at: string | null;
  };
  lines: SupplierInvoiceLine[];
  /** A received invoice from the same supplier with the same number. */
  duplicate_of: number | null;
}

export interface SupplierInvoiceLineRequest {
  line_type: 'part' | 'charge';
  part_number: string;
  description: string;
  quantity: number | string;
  unit_cost: number | string;
  vat_rate: number | string;
  stock_action: StockAction;
  stock_item_id: number | string | null;
}

export interface SupplierInvoiceRequest {
  supplier_id: number | string | null;
  purchase_order_id: number | string | null;
  invoice_number: string;
  invoice_date: string;
  order_reference: string;
  net_total: number | string | null;
  vat_total: number | string | null;
  gross_total: number | string | null;
  notes: string;
  lines: SupplierInvoiceLineRequest[];
  /** true = receive into stock now; false = save as a draft. */
  receive: boolean;
}

// Customer SMS ------------------------------------------------------------------------

export interface SmsMessage {
  id: number;
  recipient: string;
  message: string;
  status: SmsStatus;
  error_message: string | null;
  sent_by: string | null;
  created_at: string;
}

export interface CustomerSmsResponse {
  customer: { id: number; full_name: string; phone: string | null };
  /** E.164 number the message will go to, or null if the saved phone number can't receive SMS. */
  recipient: string | null;
  smsEnabled: boolean;
  templates: { label: string; text: string }[];
  messages: SmsMessage[];
}

// Reminders ----------------------------------------------------------------------------

export type ReminderView = 'due' | 'upcoming' | 'done';

export interface ReminderRow {
  id: number;
  reminder_type: ReminderType;
  due_date: string;
  status: ReminderStatus;
  message: string | null;
  customer_id: number;
  full_name: string;
  phone: string | null;
  vehicle_id: number | null;
  registration: string | null;
  make_model: string | null;
  completed_at: string | null;
  completed_by: string | null;
  /** Set when the reminder was sent by SMS from the app. */
  sms_status: SmsStatus | null;
}

export interface RemindersResponse {
  today: string;
  rows: ReminderRow[];
  counts: Record<ReminderView, number>;
  smsEnabled: boolean;
}

// HR ---------------------------------------------------------------------------------

export interface TeamRow {
  id: number;
  name: string;
  colour: TechnicianColour;
  daily_hours: number;
  is_active: boolean;
  employment_status: EmploymentStatus;
  work_pattern: WorkPattern;
  employment_start: string | null;
  /** Holiday or sickness covering today (pending holiday requests excluded). */
  absence_today: AbsenceType | null;
  /** Management only (null for other roles): onboarding tasks still open and training expired/expiring. */
  onboarding_open: number | null;
  training_alerts: number | null;
}

export interface TeamResponse {
  rows: TeamRow[];
  canManage: boolean;
  /** Whether NI numbers can be saved (HR_ENCRYPTION_KEY is set). */
  encryption_configured: boolean;
}

export interface FixedHours {
  /** ISO weekday, 1 = Monday. */
  weekday: number;
  /** "HH:MM" */
  starts_at: string;
  ends_at: string;
  break_minutes: number;
}

export interface EmployeeSummary {
  id: number;
  name: string;
  colour: TechnicianColour;
  daily_hours: number;
  is_active: boolean;
  employment_status: EmploymentStatus;
  work_pattern: WorkPattern;
  employment_start: string | null;
  holiday_entitlement: number;
  assigned_jobs: number;
  upcoming_jobs: number;
}

export interface OnboardingTask {
  id: number;
  task_name: string;
  completed_at: string | null;
  completed_by: string | null;
}

export interface TrainingRecord {
  id: number;
  course_name: string;
  provider: string | null;
  qualification_reference: string | null;
  completed_on: string | null;
  expires_on: string | null;
  notes: string | null;
  state: TrainingState;
}

export interface EmployeeDocument {
  id: number;
  document_type: string;
  original_name: string;
  mime_type: string;
  file_size: number;
  uploaded_at: string;
  uploaded_by: string | null;
}

export interface HolidaySummary {
  unit: 'days' | 'hours';
  year_start: string;
  year_end: string;
  entitlement: number;
  /** Approved holiday this holiday year (past and booked). */
  approved: number;
  /** Requests awaiting a decision. */
  pending: number;
  /** Entitlement minus approved; negative when over. */
  remaining: number;
}

export interface SicknessSummary {
  /** Start of the 12 months counted (to today). */
  from: string;
  occurrences: number;
  days: number;
}

/** Owner/manager-only part of an employee record. */
export interface EmployeeHr {
  payroll_number: string | null;
  home_address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  next_of_kin_name: string | null;
  next_of_kin_relationship: string | null;
  next_of_kin_phone: string | null;
  next_of_kin_address: string | null;
  /** NI numbers are encrypted; the full number is fetched separately (and audited). */
  ni: { recorded: boolean; last_two: string | null };
  encryption_configured: boolean;
  fixed_hours: FixedHours[];
  tasks: OnboardingTask[];
  training: TrainingRecord[];
  documents: EmployeeDocument[];
  absences: AbsenceEvent[];
  holiday: HolidaySummary;
  sickness: SicknessSummary;
}

export interface EmployeeResponse {
  today: string;
  employee: EmployeeSummary;
  hr: EmployeeHr | null;
}

export interface AbsenceEvent {
  id: number;
  technician_id: number;
  name: string;
  colour: TechnicianColour;
  absence_type: AbsenceType;
  starts_on: string;
  ends_on: string;
  status: AbsenceStatus;
  /** Owners and managers only (sickness notes can be health information). */
  notes: string | null;
  /** Working days and hours taken, from the employee's working pattern. */
  days: number;
  hours: number;
  created_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
}

export interface AbsenceCalendarResponse {
  /** "YYYY-MM" */
  month: string;
  grid_start: string;
  grid_end: string;
  today: string;
  events: AbsenceEvent[];
  off_today: number;
  /** Holiday requests awaiting a decision, in any month. */
  pending_requests: number;
  /** Those requests, for owners and managers (empty for other roles). */
  requests: AbsenceEvent[];
  team: TechnicianOption[];
  holiday_unit: 'days' | 'hours';
  canManage: boolean;
}

export interface RotaShift {
  id: number;
  technician_id: number;
  shift_date: string;
  starts_at: string;
  ends_at: string;
  break_minutes: number;
  notes: string | null;
}

export interface RotaEmployee {
  id: number;
  name: string;
  colour: TechnicianColour;
  work_pattern: WorkPattern;
  fixed_hours: FixedHours[];
}

export interface RotaResponse {
  week_start: string;
  /** The seven dates, Monday first. */
  days: string[];
  today: string;
  team: RotaEmployee[];
  shifts: RotaShift[];
  absences: Pick<AbsenceEvent, 'id' | 'technician_id' | 'absence_type' | 'status' | 'starts_on' | 'ends_on'>[];
  canManage: boolean;
}

// Owner money view (GET /api/money) ----------------------------------------------------------------------------

export interface MoneySplit {
  net: number;
  vat: number;
  gross: number;
}

export interface MoneyCategoryRow {
  job_category: JobCategory;
  /** Jobs with an invoice issued in the period. */
  jobs: number;
  labour: number;
  parts: number;
  other: number;
  /** Net invoiced (ex VAT) for the cost types shown. */
  net: number;
  /** Stock parts used on those jobs, at the cost recorded when they were used. */
  parts_cost: number;
  /** net - parts_cost (no labour cost: wages aren't recorded). */
  gross_profit: number;
  /** Paid so far against those invoices (whole invoices, VAT included). */
  paid: number;
}

export interface MoneyInvoiceRow {
  id: number;
  invoice_number: string;
  issued_on: string;
  due_at: string | null;
  status: InvoiceStatus;
  booking_id: number;
  job_type: string;
  job_category: JobCategory;
  full_name: string;
  registration: string;
  /** Net of the cost types shown. */
  net: number;
  /** The whole invoice. */
  total: number;
  paid: number;
  balance: number;
}

export interface MoneyPaymentRow {
  id: number;
  paid_on: string;
  amount: number;
  method: PaymentMethod;
  reference: string | null;
  invoice_id: number;
  invoice_number: string;
  job_category: JobCategory;
  full_name: string;
}

export interface MoneyBillRow {
  id: number;
  bill_date: string;
  invoice_number: string | null;
  supplier: string | null;
  /** Net of the line types shown (parts lines, and charges such as delivery). */
  parts: number;
  charges: number;
  net: number;
  gross: number;
}

export interface MoneyReportResponse {
  from: string;
  to: string;
  today: string;
  category: JobCategory | null;
  cost_type: EstimateItemType | null;
  /** Invoices issued in the period (by issue date), for the cost types shown. */
  invoiced: MoneySplit & { count: number; by_type: Record<EstimateItemType, number> };
  /** Payments taken in the period (by payment date). Payments aren't split by cost type. */
  received: { total: number; count: number; by_method: Record<PaymentMethod, number> };
  /** Issued invoices not yet fully paid, as of today (any issue date). */
  outstanding: { total: number; count: number; overdue: number; overdue_count: number };
  /** Received supplier bills dated in the period (invoice date, else the day they were received). */
  bills: MoneySplit & { count: number; parts: number; charges: number };
  /** Stock parts used on the jobs invoiced in the period, at cost. */
  parts_cost: number;
  categories: MoneyCategoryRow[];
  invoices: MoneyInvoiceRow[];
  payments: MoneyPaymentRow[];
  bill_rows: MoneyBillRow[];
  /** A list was cut at the row limit (totals still cover everything). */
  truncated: boolean;
}
