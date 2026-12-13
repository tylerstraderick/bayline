-- Invoice lines carry the same labour/part/other type as estimate lines, so an issued invoice can be copied back
-- onto the estimate without losing information (see issue() in server/routes/invoices.ts).
alter table invoice_items
  add column item_type text not null default 'labour' check (item_type in ('labour','part','other')),
  add column sort_order integer not null default 0;
