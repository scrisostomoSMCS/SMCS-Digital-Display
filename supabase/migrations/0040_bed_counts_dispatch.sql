-- SMCS, trigger the bed-counts GitHub workflow from Supabase on a schedule.
-- GitHub's own cron for .github/workflows/bed-counts.yml has run 13+ hours
-- late, so pg_cron calls GitHub's workflow_dispatch API instead. The workflow's
-- GitHub schedule stays as a backup: automation_runs dedupe plus the
-- workflow's concurrency group make duplicate runs harmless.
--
-- >>> RUN ON PRODUCTION ONLY <<< (the dev project must not trigger the job).
-- >>> FIRST create the Vault secret, in the dashboard (Project Settings ->
--     Vault) or the SQL Editor:
--         select vault.create_secret('<token>', 'github_dispatch_token');
--     NEVER put the token in this file or any committed file. Use a
--     fine-grained GitHub token limited to the one repository, with
--     "Actions: Read and write" and nothing else.
--
-- Checking results: net.http_post is asynchronous. GitHub answers 204 on
-- success; see recent responses with
--     select id, status_code, created from net._http_response order by created desc limit 10;
-- and the cron history with
--     select * from cron.job_run_details order by start_time desc limit 10;
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. Run after 0037
-- (the script it starts writes automation_runs). Safe to re-run.

create extension if not exists pg_cron;
create extension if not exists pg_net;


-- 1) The trigger function -------------------------------------------------------
-- SECURITY DEFINER: it reads vault.decrypted_secrets, which only the owner
-- (postgres) can read. Execute is revoked from every API role below, so only
-- pg_cron (running as postgres) and the SQL Editor can call it.
--
-- Returns the pg_net request id, or NULL when today is already settled and
-- nothing was dispatched.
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
  c_repo constant text := 'nickaustinn/SMCS-Website';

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

revoke execute on function public.trigger_bed_counts_workflow() from public, anon, authenticated;


-- 2) The schedule -------------------------------------------------------------
-- pg_cron is UTC: every 15 minutes, 16:00-20:45 UTC = 8:00-12:45 Pacific in
-- winter (9:00-13:45 in summer). Unschedule first so a re-run never leaves a
-- duplicate or stale job.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'bed-counts-trigger') then
    perform cron.unschedule('bed-counts-trigger');
  end if;
end;
$$;

select cron.schedule(
  'bed-counts-trigger',
  '*/15 16-20 * * *',
  'select public.trigger_bed_counts_workflow()'
);
