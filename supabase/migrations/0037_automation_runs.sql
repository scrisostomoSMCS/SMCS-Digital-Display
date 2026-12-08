-- SMCS, bed-count automation: a run log and a single, labeled write path.
--
-- A) public.automation_runs: one row per run of an automated job (e.g. the
--    bed-count email parser), so admins can see what it did, skipped, or
--    rejected. Append-only: the job inserts with the service-role key; no API
--    role can update or delete a run once written.
-- B) public.automation_set_bed_counts(p_counts): the ONLY way the automation
--    writes bed counts. It labels its writes for the audit log (see the 0034
--    header: "AUTOMATIONS MUST ALWAYS LABEL THEMSELVES"), validates the whole
--    list, and writes all rows or none.
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production. Run after 0036. Safe to re-run.


-- A) Run log -------------------------------------------------------------------
create table if not exists public.automation_runs (
  id                uuid primary key default gen_random_uuid(),
  job               text not null,
  ran_at            timestamptz not null default now(),
  status            text not null
                    check (status in ('shadow', 'published', 'held', 'no_email', 'error')),
  source_message_id text,
  report_date       date,
  payload           jsonb,
  errors            jsonb,
  -- One run per source email per job, so a re-poll cannot process it twice.
  -- NULLs are distinct, so 'no_email' / 'error' runs without a message id
  -- never collide.
  constraint automation_runs_job_message_key unique (job, source_message_id)
);

create index if not exists automation_runs_ran_at_idx
  on public.automation_runs (ran_at desc);

alter table public.automation_runs enable row level security;

-- Same check as audit_logs: admins read, nobody else.
drop policy if exists "Admins read automation runs" on public.automation_runs;
create policy "Admins read automation runs"
  on public.automation_runs for select
  to authenticated
  using (public.current_user_role() = 'admin');

-- No insert/update/delete policies: the job writes with the service role,
-- which bypasses RLS. Append-only: Supabase's default privileges grant every
-- API role everything on new tables, so strip write grants explicitly. The
-- service role may only read and insert.
revoke all on public.automation_runs from anon;
revoke insert, update, delete, truncate on public.automation_runs from authenticated;
grant select on public.automation_runs to authenticated;
revoke update, delete, truncate on public.automation_runs from service_role;
grant select, insert on public.automation_runs to service_role;


-- B) Labeled bed-count write ------------------------------------------------------
-- SECURITY INVOKER: only service_role may execute it, and that role can
-- already update bed_availability, so definer rights would add nothing. If the
-- execute grant were ever loosened by mistake, invoker keeps RLS and the 0024
-- column grants in force for the caller instead of handing them owner rights.
create or replace function public.automation_set_bed_counts(p_counts jsonb)
returns integer
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  v_expected int;
  v_given    int;
  v_distinct int;
  v_unknown  text;
  v_bad      jsonb;
  v_updated  int;
begin
  -- Label first, transaction-local, so the audit_log trigger records these
  -- writes as source 'automated', actor "Bed count automation".
  perform set_config('app.actor_label', 'Bed count automation', true);

  -- Shape: a JSON array of objects.
  if p_counts is null or jsonb_typeof(p_counts) <> 'array' then
    raise exception 'p_counts must be a JSON array of {id, count}';
  end if;

  -- Every element: object, string id, non-negative integer count
  -- (digits only, so 5.0 / -1 / "5" / 1e3 are rejected; <= 9 digits fits int).
  select e into v_bad
  from jsonb_array_elements(p_counts) as e
  where jsonb_typeof(e) <> 'object'
     or jsonb_typeof(e -> 'id') is distinct from 'string'
     or jsonb_typeof(e -> 'count') is distinct from 'number'
     or (e ->> 'count') !~ '^[0-9]{1,9}$'
  limit 1;
  if v_bad is not null then
    raise exception 'Invalid bed count entry: %', v_bad;
  end if;

  -- Exactly the existing ids, each once. Compared against the table, not a
  -- hardcoded list: if a migration adds a program, the automation refuses to
  -- write until the parser sends the new id.
  select count(*) into v_expected from public.bed_availability;
  select count(*), count(distinct e ->> 'id')
    into v_given, v_distinct
  from jsonb_array_elements(p_counts) as e;

  if v_given <> v_distinct then
    raise exception 'Duplicate bed ids in p_counts';
  end if;

  select e ->> 'id' into v_unknown
  from jsonb_array_elements(p_counts) as e
  where not exists (select 1 from public.bed_availability b where b.id = e ->> 'id')
  limit 1;
  if v_unknown is not null then
    raise exception 'Unknown bed id: %', v_unknown;
  end if;

  if v_given <> v_expected then
    raise exception 'Expected % bed counts, got %', v_expected, v_given;
  end if;

  -- Write every row, changed or not (matches saveBedCounts): the
  -- bed_availability_audit trigger fires on any SET count, moving the public
  -- "as of" time forward; audit_log skips rows whose number didn't change.
  update public.bed_availability b
     set count = (e ->> 'count')::int
    from jsonb_array_elements(p_counts) as e
   where b.id = e ->> 'id';
  get diagnostics v_updated = row_count;

  if v_updated <> v_expected then
    raise exception 'Updated % rows, expected %; nothing saved', v_updated, v_expected;
  end if;

  return v_updated;
end;
$$;

revoke execute on function public.automation_set_bed_counts(jsonb) from public, anon, authenticated;
grant execute on function public.automation_set_bed_counts(jsonb) to service_role;
