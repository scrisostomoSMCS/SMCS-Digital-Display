-- SMCS, point the pg_cron -> GitHub workflow_dispatch functions at the new
-- repository: nickaustinn/SMCS-Website -> scrisostomoSMCS/SMCS-Digital-Display.
--
-- Changes ONLY c_repo in the two dispatcher functions:
--   public.trigger_bed_counts_workflow()   (0040) -> bed-counts.yml,  ref main
--   public.trigger_weekly_menu_workflow()  (0041) -> weekly-menu.yml, ref main
-- The cron jobs call these functions by name, so they are not touched:
--   bed-counts-trigger    '*/15 16-20 * * *'
--   weekly-menu-trigger   '*/30 16-22 * * 1,2'
-- Same Vault secret name (github_dispatch_token), workflow files, and ref.
--
-- >>> RUN ON PRODUCTION. <<< Safe to re-run (create or replace + revokes).
--
-- BEFORE the next cron tick, outside this file:
--   * The Vault token must be able to dispatch on the NEW repo (the 0040 token
--     is a fine-grained token limited to the old repo). Replace its value,
--     keeping the name:
--         select vault.update_secret(
--           (select id from vault.secrets where name = 'github_dispatch_token'),
--           '<new token>');
--   * In the new repo, the `if: github.repository == 'nickaustinn/SMCS-Website'`
--     guards in .github/workflows/bed-counts.yml and weekly-menu.yml must name
--     scrisostomoSMCS/SMCS-Digital-Display, or every dispatched run is skipped.
--   * Both workflow files must exist on the new repo's main branch, with the
--     Actions secrets they read.
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. Run after 0041.

create or replace function public.trigger_bed_counts_workflow()
returns bigint
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  -- >>> HANDOFF: the ONE line to change when the repo moves, e.g. to the IT
  -- repo. Also update the `if: github.repository == ...` guard in
  -- .github/workflows/bed-counts.yml to match, or the run will be skipped.
  c_repo constant text := 'scrisostomoSMCS/SMCS-Digital-Display';

  v_token text;
begin
  -- Today is already settled (counts taken, or the no-email notice sent):
  -- skip the dispatch so the remaining 15-minute ticks don't each spend
  -- Actions minutes on a run that would only log "nothing to do". 'error' and
  -- 'held' rows do not count, so a later tick still retries after a failure
  -- or a held email.
  if exists (
    select 1
    from public.automation_runs
    where job = 'bed_counts'
      and status in ('shadow', 'published', 'no_email')
      and report_date = (now() at time zone 'America/Los_Angeles')::date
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
               || '/actions/workflows/bed-counts.yml/dispatches',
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


revoke execute on function public.trigger_bed_counts_workflow() from public, anon, authenticated, service_role;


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
  c_repo constant text := 'scrisostomoSMCS/SMCS-Digital-Display';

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
