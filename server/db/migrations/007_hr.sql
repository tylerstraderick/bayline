-- HR (port of team*.php / employee-*.php).

-- Tenant-safe foreign keys: every HR row must point at a technician in the same company. The original
-- single-column keys only checked that the technician existed somewhere.
alter table team_absences
  drop constraint if exists team_absences_technician_id_fkey,
  add constraint team_absences_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;
alter table employee_fixed_hours
  drop constraint if exists employee_fixed_hours_technician_id_fkey,
  add constraint employee_fixed_hours_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;
alter table rota_shifts
  drop constraint if exists rota_shifts_technician_id_fkey,
  add constraint rota_shifts_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;
alter table employee_onboarding_tasks
  drop constraint if exists employee_onboarding_tasks_technician_id_fkey,
  add constraint employee_onboarding_tasks_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;
alter table employee_training_records
  drop constraint if exists employee_training_records_technician_id_fkey,
  add constraint employee_training_records_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;
alter table employee_documents
  drop constraint if exists employee_documents_technician_id_fkey,
  add constraint employee_documents_technician_fk foreign key (company_id, technician_id) references technicians(company_id, id) on delete cascade;

create index if not exists fixed_hours_employee on employee_fixed_hours(company_id, technician_id);
create index if not exists rota_employee_date on rota_shifts(company_id, technician_id, shift_date);
create index if not exists absence_employee on team_absences(company_id, technician_id, starts_on);

-- Who approved, declined or cancelled a holiday, and when.
alter table team_absences
  add column decided_by bigint null references users(id) on delete set null,
  add column decided_at timestamptz null;

-- Shifts and working hours can't end before they start (not checked against rows imported from PHP).
alter table rota_shifts add constraint rota_shift_times check (ends_at > starts_at) not valid;
alter table employee_fixed_hours add constraint fixed_hours_times check (ends_at > starts_at) not valid;

alter table employee_training_records add column created_at timestamptz not null default now();
