-- Reminders: record when they were created and dealt with, by whom, and the SMS that sent them (if any).
-- The PHP app's reminders table had none of this (it only ever displayed seeded rows).
alter table reminders
  add column created_at timestamptz not null default now(),
  add column completed_at timestamptz null,
  add column completed_by bigint null references users(id) on delete set null,
  add column sms_message_id bigint null references sms_messages(id) on delete set null;
