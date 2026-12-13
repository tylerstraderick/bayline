-- Estimates without a booking. An estimate is still a bookings row (estimate ids are booking ids), but it can now
-- be created before anyone knows when the work will happen: no technician, no start or end, status 'draft'.
-- "Book into diary" fills the three in and confirms it (POST /api/estimates/:id/book). The diary, workshop board,
-- dashboard and job cards only deal with scheduled bookings.
alter table bookings
  alter column technician_id drop not null,
  alter column starts_at drop not null,
  alter column ends_at drop not null,
  -- The schedule is all or nothing...
  add constraint bookings_schedule_complete check (
    (technician_id is null) = (starts_at is null) and (starts_at is null) = (ends_at is null)
  ),
  -- ...and only a draft estimate may be without one.
  add constraint bookings_unscheduled_is_draft check (starts_at is not null or status = 'draft');

create index bookings_company_unscheduled on bookings(company_id, created_at) where starts_at is null;
