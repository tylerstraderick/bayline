-- Details from the DVLA Vehicle Enquiry Service (server/lib/dvla.ts), filled in when a vehicle is looked up and
-- refreshed from the vehicle page. All optional: vehicles added by hand, or before this, have none.
-- mot_expiry_date and tax_due_date are plain dates (DVLA gives YYYY-MM-DD).
alter table vehicles
  add column colour varchar(40) null,
  add column year_of_manufacture smallint null,
  add column fuel_type varchar(40) null,
  add column engine_capacity integer null,
  add column mot_status varchar(40) null,
  add column mot_expiry_date date null,
  add column tax_status varchar(40) null,
  add column tax_due_date date null,
  add column dvla_checked_at timestamptz null;

-- For "MOT due soon" lists and reminders.
create index vehicles_company_mot on vehicles(company_id, mot_expiry_date) where mot_expiry_date is not null;
