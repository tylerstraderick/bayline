import type { ColumnType, Generated } from 'kysely';
import type {
  AbsenceStatus,
  AbsenceType,
  AuthorisationStatus,
  BookingStatus,
  CompanyRole,
  EmploymentStatus,
  JobCardStatus,
  PartsStatus,
  JobCategory,
  PurchaseOrderStatus,
  SupplierInvoiceSource,
  SupplierOrderStatus,
  SupplierProvider,
  ReminderStatus,
  ReminderType,
  WorkflowStage,
  WorkPattern,
} from '../../shared/domain';

// Hand-maintained to match server/db/migrations. Update this file in the same change as any migration.
// Value types reflect the pg type parsers in ./index.ts: bigint/numeric -> number,
// timestamp (no tz) and date -> string, timestamptz -> Date.

/** timestamptz; optional on insert because these columns default to now() or are set explicitly. */
type Timestamptz = ColumnType<Date, Date | string | undefined, Date | string>;
/** timestamptz with no default: must be supplied on insert. */
type RequiredTimestamptz = ColumnType<Date, Date | string, Date | string>;
type NullableTimestamptz = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
/** Wall-clock "YYYY-MM-DD HH:MM:SS" (timestamp without time zone). */
type WallClock = string;
/** "YYYY-MM-DD" */
type DateOnly = string;
type Id = Generated<number>;

export interface CompaniesTable {
  id: Id;
  name: string;
  slug: string;
  is_active: Generated<boolean>;
  holiday_unit: Generated<'days' | 'hours'>;
  holiday_year_start_month: Generated<number>;
  holiday_year_start_day: Generated<number>;
  created_at: Timestamptz;
}

export interface UsersTable {
  id: Id;
  name: string;
  email: string;
  password_hash: string;
  is_active: Generated<boolean>;
  created_at: Timestamptz;
}

export interface CompanyMembershipsTable {
  company_id: number;
  user_id: number;
  role: Generated<CompanyRole>;
}

export interface LoginAttemptsTable {
  id: Id;
  email: string;
  ip_hash: string;
  successful: Generated<boolean>;
  attempted_at: Timestamptz;
}

export interface AuditLogTable {
  id: Id;
  company_id: number | null;
  user_id: number | null;
  action: string;
  entity_type: string | null;
  entity_id: number | null;
  ip_hash: string;
  created_at: Timestamptz;
}

export interface PasswordResetTokensTable {
  id: Id;
  user_id: number;
  token_hash: string;
  expires_at: RequiredTimestamptz;
  used_at: NullableTimestamptz;
  created_at: Timestamptz;
}

export interface CustomersTable {
  id: Id;
  company_id: number;
  full_name: string;
  email: string | null;
  phone: string | null;
  created_at: Timestamptz;
}

export interface VehiclesTable {
  id: Id;
  company_id: number;
  customer_id: number;
  registration: string;
  make_model: string;
  mileage: number | null;
  created_at: Timestamptz;
  // From the DVLA Vehicle Enquiry Service (migration 009); all null until the vehicle is looked up.
  colour: string | null;
  year_of_manufacture: number | null;
  fuel_type: string | null;
  engine_capacity: number | null;
  mot_status: string | null;
  mot_expiry_date: DateOnly | null;
  tax_status: string | null;
  tax_due_date: DateOnly | null;
  dvla_checked_at: NullableTimestamptz;
}

export interface TechniciansTable {
  id: Id;
  company_id: number;
  name: string;
  daily_hours: Generated<number>;
  colour: Generated<string>;
  is_active: Generated<boolean>;
  payroll_number: string | null;
  ni_number_encrypted: string | null;
  home_address: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  next_of_kin_name: string | null;
  next_of_kin_relationship: string | null;
  next_of_kin_phone: string | null;
  next_of_kin_address: string | null;
  employment_start: DateOnly | null;
  employment_status: Generated<EmploymentStatus>;
  work_pattern: Generated<WorkPattern>;
  holiday_entitlement: Generated<number>;
}

export interface BookingsTable {
  id: Id;
  company_id: number;
  customer_id: number;
  vehicle_id: number;
  /** technician_id, starts_at and ends_at are all null for an estimate not yet booked (status 'draft'). */
  technician_id: number | null;
  job_type: string;
  job_category: Generated<JobCategory>;
  starts_at: WallClock | null;
  ends_at: WallClock | null;
  status: Generated<BookingStatus>;
  authorisation_status: Generated<AuthorisationStatus>;
  authorised_at: NullableTimestamptz;
  checked_in_at: NullableTimestamptz;
  completed_at: NullableTimestamptz;
  estimate_total: Generated<number>;
  parts_status: Generated<PartsStatus>;
  workflow_stage: Generated<WorkflowStage>;
  notes: string | null;
  created_at: Timestamptz;
}

export interface EstimateItemsTable {
  id: Id;
  company_id: number;
  booking_id: number;
  item_type: Generated<'labour' | 'part' | 'other'>;
  description: string;
  quantity: Generated<number>;
  unit_price: Generated<number>;
  vat_rate: Generated<number>;
  sort_order: Generated<number>;
}

export interface JobCardsTable {
  id: Id;
  company_id: number;
  booking_id: number;
  status: Generated<JobCardStatus>;
  technician_notes: string | null;
  started_at: NullableTimestamptz;
  paused_at: NullableTimestamptz;
  completed_at: NullableTimestamptz;
}

export interface JobTimersTable {
  id: Id;
  company_id: number;
  job_card_id: number;
  user_id: number | null;
  started_at: RequiredTimestamptz;
  stopped_at: NullableTimestamptz;
}

export interface InspectionsTable {
  id: Id;
  company_id: number;
  job_card_id: number;
  item: string;
  result: Generated<'pass' | 'advisory' | 'fail' | 'not_checked'>;
  notes: string | null;
}

export interface SuppliersTable {
  id: Id;
  company_id: number;
  name: string;
  email: string | null;
  phone: string | null;
  account_reference: string | null;
}

export interface StockItemsTable {
  id: Id;
  company_id: number;
  supplier_id: number | null;
  sku: string;
  name: string;
  quantity: Generated<number>;
  reorder_level: Generated<number>;
  cost_price: Generated<number>;
  sale_price: Generated<number>;
  location: string | null;
  is_active: Generated<boolean>;
}

export interface StockMovementsTable {
  id: Id;
  company_id: number;
  stock_item_id: number;
  booking_id: number | null;
  movement_type: 'receipt' | 'allocation' | 'return' | 'adjustment';
  quantity: number;
  reference: string | null;
  created_at: Timestamptz;
  unit_cost: number | null;
  supplier_invoice_id: number | null;
}

export interface SupplierInvoicesTable {
  id: Id;
  company_id: number;
  supplier_id: number | null;
  purchase_order_id: number | null;
  status: Generated<'draft' | 'received'>;
  invoice_number: string | null;
  invoice_date: DateOnly | null;
  order_reference: string | null;
  net_total: number | null;
  vat_total: number | null;
  gross_total: number | null;
  notes: string | null;
  file_name: string | null;
  stored_name: string | null;
  mime_type: string | null;
  file_size: number | null;
  read_status: Generated<'none' | 'pending' | 'done' | 'failed'>;
  read_error: string | null;
  read_started_at: NullableTimestamptz;
  supplier_name_read: string | null;
  created_by: number | null;
  created_at: Timestamptz;
  received_at: NullableTimestamptz;
  received_by: number | null;
  source: Generated<SupplierInvoiceSource>;
}

export interface SupplierInvoiceLinesTable {
  id: Id;
  company_id: number;
  supplier_invoice_id: number;
  position: number;
  line_type: Generated<'part' | 'charge'>;
  part_number: string | null;
  description: string;
  quantity: number;
  unit_cost: number;
  vat_rate: Generated<number>;
  stock_action: Generated<'existing' | 'new' | 'none'>;
  stock_item_id: number | null;
  purchase_order_item_id: number | null;
}

export interface SupplierPartNumbersTable {
  id: Id;
  company_id: number;
  supplier_id: number;
  part_number: string;
  stock_item_id: number;
  updated_at: Timestamptz;
}

export interface SupplierConnectionsTable {
  id: Id;
  company_id: number;
  supplier_id: number;
  provider: SupplierProvider;
  credentials: string;
  account_name: string;
  status: Generated<'active' | 'failed'>;
  last_error: string | null;
  connected_by: number | null;
  connected_at: Timestamptz;
  checked_at: NullableTimestamptz;
}

export interface PurchaseOrdersTable {
  id: Id;
  company_id: number;
  supplier_id: number;
  status: Generated<PurchaseOrderStatus>;
  ordered_at: NullableTimestamptz;
  expected_at: DateOnly | null;
  notes: string | null;
  received_at: NullableTimestamptz;
  created_at: Timestamptz;
  supplier_order_ref: string | null;
  sent_at: NullableTimestamptz;
  supplier_status: SupplierOrderStatus | null;
  supplier_status_note: string | null;
  supplier_checked_at: NullableTimestamptz;
}

export interface PurchaseOrderItemsTable {
  id: Id;
  company_id: number;
  purchase_order_id: number;
  stock_item_id: number | null;
  description: string;
  quantity: number;
  received_quantity: Generated<number>;
  unit_cost: Generated<number>;
  supplier_part_number: string | null;
}

export interface InvoicesTable {
  id: Id;
  company_id: number;
  booking_id: number;
  invoice_number: string;
  status: Generated<'draft' | 'sent' | 'part_paid' | 'paid' | 'void'>;
  subtotal: Generated<number>;
  vat_total: Generated<number>;
  total: Generated<number>;
  issued_at: NullableTimestamptz;
  due_at: DateOnly | null;
  created_at: Timestamptz;
}

export interface InvoiceItemsTable {
  id: Id;
  company_id: number;
  invoice_id: number;
  item_type: Generated<'labour' | 'part' | 'other'>;
  description: string;
  quantity: Generated<number>;
  unit_price: Generated<number>;
  vat_rate: Generated<number>;
  sort_order: Generated<number>;
}

export interface PaymentsTable {
  id: Id;
  company_id: number;
  invoice_id: number;
  amount: number;
  method: 'cash' | 'card' | 'bank_transfer' | 'other';
  reference: string | null;
  paid_at: RequiredTimestamptz;
}

export interface RemindersTable {
  id: Id;
  company_id: number;
  customer_id: number;
  vehicle_id: number | null;
  reminder_type: ReminderType;
  due_date: DateOnly;
  status: Generated<ReminderStatus>;
  message: string | null;
  created_at: Timestamptz;
  completed_at: NullableTimestamptz;
  completed_by: number | null;
  sms_message_id: number | null;
}

export interface SmsMessagesTable {
  id: Id;
  company_id: number;
  customer_id: number;
  user_id: number | null;
  recipient: string;
  message: string;
  provider: Generated<string>;
  provider_reference: string | null;
  status: Generated<'draft' | 'queued' | 'sent' | 'delivered' | 'failed' | 'undelivered'>;
  error_message: string | null;
  created_at: Timestamptz;
  sent_at: NullableTimestamptz;
}

export interface SiteAdminsTable {
  id: Id;
  name: string;
  email: string;
  password_hash: string;
  is_active: Generated<boolean>;
  last_login_at: NullableTimestamptz;
  created_at: Timestamptz;
}

export interface SubscriptionPlansTable {
  id: Id;
  name: string;
  monthly_price: Generated<number>;
  mechanic_limit: number;
  vehicle_limit: number;
  stripe_price_id: string | null;
  is_active: Generated<boolean>;
  created_at: Timestamptz;
}

export interface CompanySubscriptionsTable {
  id: Id;
  company_id: number;
  plan_id: number;
  status: Generated<'trialing' | 'active' | 'past_due' | 'cancelled' | 'unpaid' | 'paused'>;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  trial_ends_at: NullableTimestamptz;
  current_period_end: NullableTimestamptz;
  cancel_at_period_end: Generated<boolean>;
  created_at: Timestamptz;
  updated_at: Timestamptz;
}

export interface BillingEventsTable {
  id: Id;
  company_id: number | null;
  stripe_event_id: string | null;
  event_type: string;
  amount: number | null;
  currency: Generated<string>;
  status: string;
  occurred_at: Timestamptz;
  payload_json: unknown;
}

export interface SiteAdminAuditLogTable {
  id: Id;
  site_admin_id: number | null;
  action: string;
  entity_type: string | null;
  entity_id: number | null;
  ip_hash: string;
  created_at: Timestamptz;
}

export interface TeamAbsencesTable {
  id: Id;
  company_id: number;
  technician_id: number;
  absence_type: AbsenceType;
  starts_on: DateOnly;
  ends_on: DateOnly;
  status: Generated<AbsenceStatus>;
  notes: string | null;
  created_by: number | null;
  created_at: Timestamptz;
  decided_by: number | null;
  decided_at: NullableTimestamptz;
}

export interface EmployeeFixedHoursTable {
  id: Id;
  company_id: number;
  technician_id: number;
  weekday: number;
  starts_at: string;
  ends_at: string;
  break_minutes: Generated<number>;
}

export interface RotaShiftsTable {
  id: Id;
  company_id: number;
  technician_id: number;
  shift_date: DateOnly;
  starts_at: string;
  ends_at: string;
  break_minutes: Generated<number>;
  notes: string | null;
  created_by: number | null;
}

export interface EmployeeOnboardingTasksTable {
  id: Id;
  company_id: number;
  technician_id: number;
  task_name: string;
  completed_at: NullableTimestamptz;
  completed_by: number | null;
  notes: string | null;
  sort_order: Generated<number>;
}

export interface EmployeeTrainingRecordsTable {
  id: Id;
  company_id: number;
  technician_id: number;
  course_name: string;
  provider: string | null;
  qualification_reference: string | null;
  completed_on: DateOnly | null;
  expires_on: DateOnly | null;
  notes: string | null;
  created_at: Timestamptz;
}

export interface EmployeeDocumentsTable {
  id: Id;
  company_id: number;
  technician_id: number;
  document_type: string;
  original_name: string;
  stored_name: string;
  mime_type: string;
  file_size: number;
  uploaded_by: number | null;
  uploaded_at: Timestamptz;
}

export interface JobNotesTable {
  id: Id;
  company_id: number;
  job_card_id: number;
  user_id: number | null;
  note: string;
  created_at: Timestamptz;
}

export interface JobAttachmentsTable {
  id: Id;
  company_id: number;
  job_card_id: number;
  original_name: string;
  stored_name: string;
  mime_type: string;
  file_size: number;
  caption: string | null;
  uploaded_by: number | null;
  uploaded_at: Timestamptz;
}

export interface JobPartsTable {
  id: Id;
  company_id: number;
  job_card_id: number;
  stock_item_id: number;
  quantity: number;
  unit_cost: number;
  unit_price: number;
  added_by: number | null;
  used_at: Timestamptz;
}

export interface DocumentEmailsTable {
  id: Id;
  company_id: number;
  document_type: 'estimate' | 'invoice';
  /** Booking id for estimates, invoice id for invoices. */
  document_id: number;
  recipient: string;
  subject: string;
  status: 'sent' | 'failed';
  error_message: string | null;
  sent_by: number | null;
  created_at: Timestamptz;
}

export interface Database {
  companies: CompaniesTable;
  users: UsersTable;
  company_memberships: CompanyMembershipsTable;
  login_attempts: LoginAttemptsTable;
  audit_log: AuditLogTable;
  password_reset_tokens: PasswordResetTokensTable;
  customers: CustomersTable;
  vehicles: VehiclesTable;
  technicians: TechniciansTable;
  bookings: BookingsTable;
  estimate_items: EstimateItemsTable;
  job_cards: JobCardsTable;
  job_timers: JobTimersTable;
  inspections: InspectionsTable;
  suppliers: SuppliersTable;
  stock_items: StockItemsTable;
  stock_movements: StockMovementsTable;
  purchase_orders: PurchaseOrdersTable;
  purchase_order_items: PurchaseOrderItemsTable;
  supplier_invoices: SupplierInvoicesTable;
  supplier_invoice_lines: SupplierInvoiceLinesTable;
  supplier_part_numbers: SupplierPartNumbersTable;
  supplier_connections: SupplierConnectionsTable;
  invoices: InvoicesTable;
  invoice_items: InvoiceItemsTable;
  payments: PaymentsTable;
  reminders: RemindersTable;
  sms_messages: SmsMessagesTable;
  site_admins: SiteAdminsTable;
  subscription_plans: SubscriptionPlansTable;
  company_subscriptions: CompanySubscriptionsTable;
  billing_events: BillingEventsTable;
  site_admin_audit_log: SiteAdminAuditLogTable;
  team_absences: TeamAbsencesTable;
  employee_fixed_hours: EmployeeFixedHoursTable;
  rota_shifts: RotaShiftsTable;
  employee_onboarding_tasks: EmployeeOnboardingTasksTable;
  employee_training_records: EmployeeTrainingRecordsTable;
  employee_documents: EmployeeDocumentsTable;
  job_notes: JobNotesTable;
  job_attachments: JobAttachmentsTable;
  job_parts: JobPartsTable;
  document_emails: DocumentEmailsTable;
}
