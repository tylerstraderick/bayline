-- Supabase exposes every table in the public schema through its auto-generated Data API (PostgREST) to anyone
-- holding the project's anon key. Bayline never uses that API: the Node server connects directly as the table
-- owner, which bypasses RLS. Enabling RLS with no policies therefore blocks the Data API completely while the
-- app keeps working. Harmless on plain PostgreSQL.
--
-- Every later migration that creates a table must also `alter table ... enable row level security;`.

do $$
declare
  t record;
begin
  for t in select tablename from pg_tables where schemaname = current_schema() loop
    execute format('alter table %I enable row level security', t.tablename);
  end loop;
end $$;
