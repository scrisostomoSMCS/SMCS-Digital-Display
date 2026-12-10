-- SMCS, weekly-menu automation: a settings table, a labeled image swap, a
-- stale-menu pause, and the Monday/Tuesday workflow dispatcher.
--
-- A weekly PNG menu arrives by email. .github/workflows/weekly-menu.yml
-- uploads it to the slide-images bucket under menu/ and points one staff-made
-- "Image with caption" slide at it. Each run is recorded in automation_runs
-- (0037) as job 'weekly_menu', with report_date = the menu week's Monday.
--
-- A) public.automation_settings: key/value config for automations. Admins
--    read; the job (service role) reads; nobody writes through the API.
--    Seeded with nothing. After running this, set the menu slide by hand:
--        insert into public.automation_settings (key, value)
--        values ('menu_slide_id', '<slide uuid>')
--        on conflict (key) do update set value = excluded.value;
-- B) public.automation_set_menu_image(p_image_path, p_week_start): the ONLY
--    way the job changes the menu slide. Labeled for the audit log (see the
--    0034 header: "AUTOMATIONS MUST ALWAYS LABEL THEMSELVES").
-- C) public.pause_menu_slide_if_stale(): hides the menu slide when this week's
--    menu has not been published, so last week's never passes as current.
--    NOT scheduled here; the go-live line is in section C.
-- D) public.trigger_weekly_menu_workflow(): pg_cron -> GitHub
--    workflow_dispatch, the same approach as 0040, Mondays and Tuesdays.
-- E) Closes a grant gap in 0040 (trigger_bed_counts_workflow).
--
-- WHERE TO RUN: A and B on DEV and PRODUCTION. C and D are harmless on dev
-- (C is unscheduled; D finds no github_dispatch_token in dev's Vault and
-- raises, visible only in cron.job_run_details) but only do anything on
-- production, which holds the Vault secret (0040) and the real
-- automation_runs rows.
--
-- On DEV, after running, unschedule the dispatcher:
--     select cron.unschedule('weekly-menu-trigger');
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production. Run after 0040. Safe to re-run.

create extension if not exists pg_cron;
create extension if not exists pg_net;


-- A) Settings -------------------------------------------------------------------
create table if not exists public.automation_settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz default now()
);

-- Keep updated_at honest when a value is changed by hand (stamper from 0023).
drop trigger if exists automation_settings_set_updated_at on public.automation_settings;
create trigger automation_settings_set_updated_at
  before update on public.automation_settings
  for each row execute function public.set_updated_at();

alter table public.automation_settings enable row level security;

-- Same check as automation_runs: admins read, nobody else.
drop policy if exists "Admins read automation settings" on public.automation_settings;
create policy "Admins read automation settings"
  on public.automation_settings for select
  to authenticated
  using (public.current_user_role() = 'admin');

-- No write policies and no write grants for any API role: values are set in
-- the SQL Editor. Supabase's default privileges grant every API role
-- everything on new tables, so strip them explicitly (same as 0037). The
-- service role may only read.
revoke all on public.automation_settings from anon;
revoke insert, update, delete, truncate on public.automation_settings from authenticated;
grant select on public.automation_settings to authenticated;
revoke insert, update, delete, truncate on public.automation_settings from service_role;
grant select on public.automation_settings to service_role;


-- B) Labeled menu image swap ---------------------------------------------------
-- SECURITY INVOKER: only service_role may execute it, and that role can
-- already read automation_settings and update slides, so definer rights would
-- add nothing (same reasoning as automation_set_bed_counts in 0037).
create or replace function public.automation_set_menu_image(
  p_image_path text,
  p_week_start date
)
returns uuid
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  v_setting  text;
  v_slide_id uuid;
  v_template text;
  v_hidden   boolean;
  v_updated  int;
begin
  -- Label first, transaction-local, so the audit_log trigger records these
  -- writes as source 'automated', actor "Weekly menu automation".
  perform set_config('app.actor_label', 'Weekly menu automation', true);

  -- Arguments. 'menu/_%': LIKE's "_" needs at least one character after the
  -- prefix, so a bare 'menu/' is rejected too.
  if p_image_path is null or p_image_path not like 'menu/_%' then
    raise exception 'p_image_path must start with menu/: %', coalesce(p_image_path, 'null');
  end if;
  if p_week_start is null or extract(isodow from p_week_start) <> 1 then
    raise exception 'p_week_start must be a Monday: %', coalesce(p_week_start::text, 'null');
  end if;

  -- Which slide.
  select btrim(value) into v_setting
  from public.automation_settings
  where key = 'menu_slide_id';
  if v_setting is null or v_setting = '' then
    raise exception 'automation_settings has no menu_slide_id';
  end if;
  if v_setting !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'menu_slide_id is not a uuid: %', v_setting;
  end if;
  v_slide_id := v_setting::uuid;

  -- FOR UPDATE holds the row until commit, so the checks below stay true.
  select template, hidden into v_template, v_hidden
  from public.slides
  where id = v_slide_id
  for update;
  if not found then
    raise exception 'Menu slide % does not exist', v_slide_id;
  end if;
  if v_template is distinct from 'image-focus' then
    raise exception 'Menu slide % uses template %, expected image-focus',
      v_slide_id, coalesce(v_template, 'null');
  end if;
  if v_hidden then
    raise exception 'Menu slide % is deleted (in Recently deleted)', v_slide_id;
  end if;

  -- Two statements on purpose. The audit log reports a pause change ahead of
  -- anything else in the same update, so one combined update on a paused
  -- slide would log only "Showed slide ... on screens again" and hide the
  -- image swap. Image first, while still paused, then unpause, so the screens'
  -- first sight of the slide is already the new menu. A retry with the same
  -- path logs nothing (no audited column changes).
  update public.slides set image_path = p_image_path where id = v_slide_id;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'Updated % menu slide rows, expected 1', v_updated;
  end if;

  update public.slides set is_paused = false where id = v_slide_id and is_paused;

  return v_slide_id;
end;
$$;

revoke execute on function public.automation_set_menu_image(text, date) from public, anon, authenticated;
grant execute on function public.automation_set_menu_image(text, date) to service_role;


-- C) Stale-menu pause -------------------------------------------------------------
-- SECURITY DEFINER so pg_cron (as postgres) and the SQL Editor can run it
-- regardless of RLS; execute is revoked from every API role below.
--
-- Returns true when it paused the slide, false when this week's menu is
-- already published or the slide was already paused.
--
-- GO-LIVE (production only, once SHADOW_MODE is "false" for the menu job; in
-- shadow mode nothing is ever 'published', so this would hide the slide every
-- week). Run once:
--     select cron.schedule('weekly-menu-stale-pause', '0 7,8 * * 1', 'select public.pause_menu_slide_if_stale()');
-- 07:00 and 08:00 UTC Monday: one of the two is midnight Pacific (PDT / PST).
-- The other is 23:00 Sunday (PST: still last week's Monday, already published)
-- or 01:00 Monday (PDT: already paused), so it changes nothing.
create or replace function public.pause_menu_slide_if_stale()
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_today    date := (now() at time zone 'America/Los_Angeles')::date;
  v_monday   date := v_today - (extract(isodow from v_today)::int - 1);
  v_setting  text;
  v_slide_id uuid;
  v_updated  int;
begin
  perform set_config('app.actor_label', 'Weekly menu automation', true);

  if exists (
    select 1
    from public.automation_runs
    where job = 'weekly_menu'
      and status = 'published'
      and report_date = v_monday
  ) then
    return false;
  end if;

  select btrim(value) into v_setting
  from public.automation_settings
  where key = 'menu_slide_id';
  if v_setting is null or v_setting = '' then
    raise exception 'automation_settings has no menu_slide_id';
  end if;
  if v_setting !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'menu_slide_id is not a uuid: %', v_setting;
  end if;
  v_slide_id := v_setting::uuid;

  -- Same template check as automation_set_menu_image. "not is_paused" makes a
  -- second run a no-op that logs nothing.
  update public.slides
     set is_paused = true
   where id = v_slide_id
     and template = 'image-focus'
     and not is_paused;
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke execute on function public.pause_menu_slide_if_stale() from public, anon, authenticated, service_role;


-- D) Workflow dispatcher -----------------------------------------------------------
-- SECURITY DEFINER: it reads vault.decrypted_secrets, which only the owner
-- (postgres) can read. Execute is revoked from every API role below, so only
-- pg_cron (running as postgres) and the SQL Editor can call it.
--
-- Returns the pg_net request id, or NULL when nothing was dispatched (outside
-- the window, or this week is already settled).
create or replace function public.trigger_weekly_menu_workflow()
returns bigint
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  -- >>> HANDOFF: change together with c_repo in trigger_bed_counts_workflow
  -- (0040) when the repo moves. Also update the `if: github.repository == ...`
  -- guard in .github/workflows/weekly-menu.yml to match, or the run is skipped.
  c_repo constant text := 'nickaustinn/SMCS-Website';

  v_local  timestamp := now() at time zone 'America/Los_Angeles';
  v_today  date := v_local::date;
  v_monday date := v_today - (extract(isodow from v_today)::int - 1);
  v_token  text;
begin
  -- Monday or Tuesday, 09:00-14:00 Pacific inclusive. The cron schedule below
  -- is UTC and deliberately wider; this check keeps it right across DST.
  -- Truncated to the minute so the 14:00 tick still counts when pg_cron
  -- starts it a few seconds late.
  if extract(isodow from v_today) not in (1, 2)
     or date_trunc('minute', v_local)::time not between time '09:00' and time '14:00' then
    return null;
  end if;

  -- This week is already settled (menu taken, or the no-email notice sent).
  -- 'error' and 'held' rows do not count, so a later tick still retries.
  if exists (
    select 1
    from public.automation_runs
    where job = 'weekly_menu'
      and status in ('shadow', 'published', 'no_email')
      and report_date = v_monday
  ) then
    return null;
  end if;

  select btrim(decrypted_secret) into v_token
  from vault.decrypted_secrets
  where name = 'github_dispatch_token'
  limit 1;

  if v_token is null or v_token = '' then
    raise exception 'Vault secret "github_dispatch_token" is missing or empty';
  end if;

  return net.http_post(
    url     := 'https://api.github.com/repos/' || c_repo
               || '/actions/workflows/weekly-menu.yml/dispatches',
    body    := jsonb_build_object('ref', 'main'),
    headers := jsonb_build_object(
      'Authorization',        'Bearer ' || v_token,
      'Accept',               'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent',           'smcs-bulletin',
      'Content-Type',         'application/json'
    )
  );
end;
$$;

revoke execute on function public.trigger_weekly_menu_workflow() from public, anon, authenticated, service_role;

-- Every 30 minutes, 16:00-22:30 UTC Mon/Tue = 08:00-14:30 PST / 09:00-15:30
-- PDT; the window check above trims both to 09:00-14:00 Pacific. Unschedule
-- first so a re-run never leaves a duplicate or stale job.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'weekly-menu-trigger') then
    perform cron.unschedule('weekly-menu-trigger');
  end if;
end;
$$;

select cron.schedule(
  'weekly-menu-trigger',
  '*/30 16-22 * * 1,2',
  'select public.trigger_weekly_menu_workflow()'
);


-- E) Close the 0040 grant gap ----------------------------------------------------
-- 0040 revoked execute on trigger_bed_counts_workflow() from public, anon and
-- authenticated, but Supabase's default privileges also grant service_role
-- its own execute on new functions, which revoking from public does not
-- remove. This closes that gap so only pg_cron and the SQL Editor can call it.
-- Guarded because 0040 is production-only, so dev may not have the function.
do $$
begin
  if to_regprocedure('public.trigger_bed_counts_workflow()') is not null then
    revoke execute on function public.trigger_bed_counts_workflow() from service_role;
  end if;
end;
$$;
