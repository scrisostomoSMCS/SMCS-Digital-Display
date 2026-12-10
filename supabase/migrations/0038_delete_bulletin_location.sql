-- SMCS, safe delete for display locations (bulletin_locations).
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production BEFORE deploying the code that calls
-- delete_bulletin_location(). Safe to re-run. Builds on 0005
-- (current_user_role), 0009 (slides.hidden), 0015/0016 (location targeting),
-- 0026 (screens) and 0028/0029 (lost_found_items).
--
-- What a location delete does after this migration:
--   * Blocked while any slide that is NOT in "Recently deleted", any built-in
--     bulletin page, or any live lost & found item still uses the location.
--   * Slides in "Recently deleted" (slides.hidden) do not block: their
--     slide_locations rows for this location are removed in the same
--     transaction as the delete.
--   * Expired lost & found rows (already invisible through RLS, waiting for
--     purge_expired_lost_found) are removed in the same transaction too.
--   * Screens keep their 0026 rule: location_id is set to null ("No location").
--
-- The manage page checks all of this first so it can show staff what is in
-- the way; this function re-checks inside the transaction, so a stale page or
-- a second staff member cannot slip a delete past it.
--
-- The app falls back to a plain table delete when this function is missing,
-- so the code can deploy before this runs; in that state a location used by a
-- Recently deleted slide is still blocked by the foreign key (0015).

-- 1) Lost & found items must never disappear with their location. 0028 made
-- this foreign key ON DELETE CASCADE; switch it to RESTRICT. The constraint
-- kept its 0028 name (mail_call_entries_location_id_fkey) through the 0029
-- rename, so it is found by what it references rather than by name.
do $$
declare
  c record;
begin
  if to_regclass('public.lost_found_items') is null then
    return;
  end if;

  for c in
    select con.conname
      from pg_constraint con
      join pg_attribute att
        on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.conrelid = 'public.lost_found_items'::regclass
       and con.confrelid = 'public.bulletin_locations'::regclass
       and con.contype = 'f'
       and att.attname = 'location_id'
       and con.confdeltype <> 'r'   -- anything other than RESTRICT
  loop
    execute format('alter table public.lost_found_items drop constraint %I', c.conname);
  end loop;

  if not exists (
    select 1
      from pg_constraint
     where conrelid = 'public.lost_found_items'::regclass
       and confrelid = 'public.bulletin_locations'::regclass
       and contype = 'f'
  ) then
    alter table public.lost_found_items
      add constraint lost_found_items_location_id_fkey
      foreign key (location_id) references public.bulletin_locations (id)
      on delete restrict;
  end if;
end $$;

-- 2) The delete itself. SECURITY DEFINER only because expired lost & found
-- rows are invisible to staff through RLS and so could not be removed (and
-- would block the RESTRICT key above) under the caller's own rights. The role
-- check repeats the 0015 "Staff delete bulletin locations" policy.
create or replace function public.delete_bulletin_location(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.current_user_role(), '') not in ('employee', 'admin') then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  -- Lock the row first: a concurrent insert that targets this location needs
  -- a key-share lock on it, so it waits until this transaction finishes.
  perform 1 from public.bulletin_locations where id = p_id for update;
  if not found then
    return; -- already deleted
  end if;

  if exists (
       select 1
         from public.slide_locations sl
         join public.slides s on s.id = sl.slide_id
        where sl.location_id = p_id
          and not s.hidden
     )
     or exists (
       select 1 from public.builtin_page_locations where location_id = p_id
     ) then
    raise exception 'location_in_use'
      using errcode = 'P0001',
            hint = 'Remove this location from every slide and page first.';
  end if;

  if to_regclass('public.lost_found_items') is not null then
    if exists (
      select 1 from public.lost_found_items
       where location_id = p_id and expires_at > now()
    ) then
      raise exception 'location_in_use'
        using errcode = 'P0001',
              hint = 'Remove this location''s lost & found items first.';
    end if;
    delete from public.lost_found_items
     where location_id = p_id and expires_at <= now();
  end if;

  -- Only rows for slides in Recently deleted are left at this point.
  delete from public.slide_locations where location_id = p_id;

  -- screens.location_id becomes null through its 0026 ON DELETE SET NULL.
  delete from public.bulletin_locations where id = p_id;
end;
$$;

revoke all on function public.delete_bulletin_location(uuid) from public, anon;
grant execute on function public.delete_bulletin_location(uuid) to authenticated;
