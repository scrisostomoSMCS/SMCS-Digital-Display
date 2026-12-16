-- SMCS, soft delete for custom slides and calendar events; permanent deletes
-- are admin-only.
--
--   * Staff (employee or admin) "delete" a slide or an event by moving it to
--     Recently deleted, and can restore it from there. Only an admin can
--     delete one permanently. An admin can also restore everything in
--     Recently deleted at once, optionally only what one person deleted
--     and/or only what was deleted since a given time.
--   * Display locations and screens have no soft delete: deleting one becomes
--     admin-only.
--   * Lost & found keeps staff delete (removing an item means it was claimed;
--     every item expires within 30 days) and the expired-item purge
--     (purge_expired_lost_found, 0029). Neither changes here.
--
-- 1) slides: deleted_at and deleted_by next to the existing `hidden` flag
--    (0009), which stays the soft delete everything else checks (the app,
--    automation_set_menu_image in 0041, delete_bulletin_location in 0038).
--    events: deleted_at and deleted_by, the soft delete itself.
-- 2) Both are stamped by the database (now() and auth.uid()), never taken
--    from the client. Writes by an automation or in the SQL Editor have no
--    signed-in user, so deleted_by stays null for those. Slides already in
--    Recently deleted before this migration keep null for both.
-- 3) DELETE policies on slides, events, screens and bulletin_locations become
--    admin-only, and so does delete_bulletin_location(). Staff keep their
--    UPDATE policies, which is how they soft delete and restore.
-- 4) Staff can no longer delete files from the slide-images bucket. Nothing
--    in the app does; the weekly-menu automation's cleanup uses the service
--    role, which policies do not restrict.
-- 5) restore_soft_deleted(): the admin "Restore all", with a preview mode
--    that counts exactly what a restore would bring back.
-- 6) Audit log: event soft deletes and restores get their own wording, and
--    deleted_by is bookkeeping (it always changes together with deleted_at or
--    hidden). Slides need nothing new: audit_describe already words a change
--    to `hidden` as "Deleted slide ... (moved to Recently deleted)" /
--    "Restored slide ...".
--
-- Read policies on events are unchanged: deleted events stay readable, and
-- every reader filters them out itself (deleted_at is null), the same way the
-- slides queries filter on hidden. A soft delete is an ordinary UPDATE, so
-- the existing Realtime subscriptions see it.
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production BEFORE deploying the code that reads events.deleted_at
-- (without the column, every events query fails and the calendars and the
-- "Events today" page come up empty). Run after 0043. Safe to re-run.


-- 1) Columns ----------------------------------------------------------------------
alter table public.slides
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles (id) on delete set null;

alter table public.events
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles (id) on delete set null;

-- Every display query asks for events that are not deleted.
create index if not exists events_not_deleted_idx
  on public.events (starts_at)
  where deleted_at is null;


-- 2) Stamping -----------------------------------------------------------------------
-- events: the client sets deleted_at to any timestamp to delete and to null to
-- restore; the trigger replaces the value with the database clock and the
-- signed-in user. Any other write keeps both columns as they were, so neither
-- can be set, moved or cleared on its own.
create or replace function public.stamp_soft_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.deleted_at := null;
    new.deleted_by := null;
  elsif old.deleted_at is null and new.deleted_at is not null then
    new.deleted_at := now();
    new.deleted_by := auth.uid();
  elsif old.deleted_at is not null and new.deleted_at is null then
    new.deleted_by := null;
  else
    new.deleted_at := old.deleted_at;
    new.deleted_by := old.deleted_by;
  end if;
  return new;
end;
$$;

drop trigger if exists events_stamp_soft_delete on public.events;
create trigger events_stamp_soft_delete
  before insert or update on public.events
  for each row execute function public.stamp_soft_delete();

-- slides: the same rules, driven by `hidden`, which the app keeps writing.
create or replace function public.stamp_slide_soft_delete()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.hidden then
      new.deleted_at := now();
      new.deleted_by := auth.uid();
    else
      new.deleted_at := null;
      new.deleted_by := null;
    end if;
  elsif new.hidden and not old.hidden then
    new.deleted_at := now();
    new.deleted_by := auth.uid();
  elsif old.hidden and not new.hidden then
    new.deleted_at := null;
    new.deleted_by := null;
  else
    new.deleted_at := old.deleted_at;
    new.deleted_by := old.deleted_by;
  end if;
  return new;
end;
$$;

drop trigger if exists slides_stamp_soft_delete on public.slides;
create trigger slides_stamp_soft_delete
  before insert or update on public.slides
  for each row execute function public.stamp_slide_soft_delete();

revoke all on function public.stamp_soft_delete() from public, anon, authenticated;
revoke all on function public.stamp_slide_soft_delete() from public, anon, authenticated;


-- 3) Admin-only permanent deletes ---------------------------------------------------
-- Same "no role means no access" check as 0043.
drop policy if exists "Staff delete slides" on public.slides;
drop policy if exists "Admins delete slides" on public.slides;
create policy "Admins delete slides"
  on public.slides for delete
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin');

drop policy if exists "Staff delete events" on public.events;
drop policy if exists "Admins delete events" on public.events;
create policy "Admins delete events"
  on public.events for delete
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin');

drop policy if exists "Staff delete screens" on public.screens;
drop policy if exists "Admins delete screens" on public.screens;
create policy "Admins delete screens"
  on public.screens for delete
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin');

drop policy if exists "Staff delete bulletin locations" on public.bulletin_locations;
drop policy if exists "Admins delete bulletin locations" on public.bulletin_locations;
create policy "Admins delete bulletin locations"
  on public.bulletin_locations for delete
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin');

-- delete_bulletin_location (0038), unchanged except the role check, which
-- now matches the policy above.
create or replace function public.delete_bulletin_location(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.current_user_role(), '') <> 'admin' then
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


-- 4) slide-images: no staff deletes --------------------------------------------------
-- Public read and staff upload (0008) stay; the update policy is already gone
-- (0043).
drop policy if exists "Staff delete slide images" on storage.objects;


-- 5) Restore all ---------------------------------------------------------------------
-- Admins only. Restores every slide and event in Recently deleted, or only
-- those deleted by p_deleted_by and/or deleted at or after p_since. With
-- p_preview (the default) nothing is written and the counts say what a
-- restore with the same filters would bring back, so the confirm step and the
-- restore can never disagree.
--
-- Either filter leaves out slides deleted before 0044, which have no
-- deleted_at or deleted_by; with no filters they are restored too.
--
-- SECURITY INVOKER: RLS still applies, and admins can already update both
-- tables. Each restored row is an ordinary UPDATE, so the stamping triggers
-- clear deleted_at/deleted_by and the audit log records every restore under
-- the admin's name.
create or replace function public.restore_soft_deleted(
  p_deleted_by uuid default null,
  p_since timestamptz default null,
  p_preview boolean default true
)
returns table (kind text, n integer)
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  v_slides integer;
  v_events integer;
begin
  if coalesce(public.current_user_role(), '') <> 'admin' then
    raise exception 'Only admins can restore everything at once' using errcode = '42501';
  end if;

  if p_preview then
    select count(*) into v_slides
      from public.slides s
     where s.hidden
       and (p_deleted_by is null or s.deleted_by = p_deleted_by)
       and (p_since is null or s.deleted_at >= p_since);
    select count(*) into v_events
      from public.events e
     where e.deleted_at is not null
       and (p_deleted_by is null or e.deleted_by = p_deleted_by)
       and (p_since is null or e.deleted_at >= p_since);
  else
    update public.slides s
       set hidden = false
     where s.hidden
       and (p_deleted_by is null or s.deleted_by = p_deleted_by)
       and (p_since is null or s.deleted_at >= p_since);
    get diagnostics v_slides = row_count;
    update public.events e
       set deleted_at = null
     where e.deleted_at is not null
       and (p_deleted_by is null or e.deleted_by = p_deleted_by)
       and (p_since is null or e.deleted_at >= p_since);
    get diagnostics v_events = row_count;
  end if;

  return query values ('slides'::text, v_slides), ('events'::text, v_events);
end;
$$;

revoke all on function public.restore_soft_deleted(uuid, timestamptz, boolean) from public, anon;
grant execute on function public.restore_soft_deleted(uuid, timestamptz, boolean) to authenticated;


-- 6) Audit log -----------------------------------------------------------------------
-- deleted_by joins the bookkeeping columns: it only ever changes together with
-- deleted_at (events) or hidden (slides), which carry the story. Otherwise as
-- in 0034.
create or replace function public.audit_changed_fields(p_table text, p_old jsonb, p_new jsonb)
returns text[] language sql immutable set search_path = public as $$
  select case
    when p_old is null or p_new is null then '{}'::text[]
    else coalesce((
      select array_agg(k order by k)
      from jsonb_object_keys(p_new) as k
      where (p_old -> k) is distinct from (p_new -> k)
        and not (k = any (case p_table
          when 'bed_availability' then array['updated_at', 'updated_by']
          when 'screens' then array['updated_at', 'last_seen', 'last_content_sync', 'build_version']
          else array['updated_at', 'deleted_by']
        end))
    ), '{}'::text[])
  end;
$$;

-- The wording for every audited table. Copied whole from 0035 (same
-- signature, so the trigger function keeps calling it by position); ONLY the
-- "Calendar events" block differs: a change to deleted_at reads "Deleted event
-- ... (moved to Recently deleted)" / "Restored event ...", and a real DELETE
-- now reads "Permanently deleted event ...", like slides. Edit both this and
-- any later copy together.
create or replace function public.audit_describe(
  p_table text,
  p_op text,
  p_old jsonb,
  p_new jsonb,
  p_changed text[],
  -- True only when there is no signed-in user AND app.actor_label is set: a
  -- named automation. A "Direct database edit" is a person, so it is false.
  p_labeled_automation boolean,
  out o_category text,
  out o_record_id text,
  out o_summary text,
  out o_old_data jsonb,
  out o_new_data jsonb,
  out o_changed text[]
)
language plpgsql volatile set search_path = public as $$
declare
  v_row jsonb := coalesce(p_new, p_old);
  v_title text;
  v_name text;
  v_target text;
  v_loc text;
  v_fields text[];
  v_parts text[] := '{}';
  v_remaining int;
  v_key text;
  v_keys text[];
  v_page jsonb;
  v_prev jsonb;
  v_idx bigint;
  v_oc jsonb;
  v_nc jsonb;
  v_op jsonb;
  v_np jsonb;
  v_names jsonb;
  v_on jsonb;
  v_nn jsonb;
  v_default text;
  v_sidebar_only boolean := true;
begin
  o_record_id := v_row ->> 'id';
  o_changed := p_changed;
  if p_op = 'UPDATE' then
    o_old_data := public.audit_pick(p_old, p_changed);
    o_new_data := public.audit_pick(p_new, p_changed);
  elsif p_op = 'INSERT' then
    o_new_data := p_new;
  else
    o_old_data := p_old;
  end if;

  -- Custom slides ------------------------------------------------------------
  if p_table = 'slides' then
    o_category := 'Custom slides';
    v_title := '"' || public.audit_slide_title(v_row) || '"';

    if p_op = 'INSERT' then
      o_summary := 'Added slide ' || v_title;
      return;
    elsif p_op = 'DELETE' then
      o_summary := 'Permanently deleted slide ' || v_title;
      return;
    end if;

    if 'hidden' = any (p_changed) then
      o_summary := case when (p_new ->> 'hidden')::boolean
        then 'Deleted slide ' || v_title || ' (moved to Recently deleted)'
        else 'Restored slide ' || v_title end;
      return;
    end if;

    if 'is_paused' = any (p_changed) then
      o_summary := case when (p_new ->> 'is_paused')::boolean
        then 'Hid slide ' || v_title || ' from screens'
        else 'Showed slide ' || v_title || ' on screens again' end;
      return;
    end if;

    if p_changed = array['position'] then
      -- One entry per drag. The lock makes this person's parallel position
      -- writes take turns, so each one sees whether another already logged.
      perform pg_advisory_xact_lock(
        hashtext('smcs_audit_reorder:' || coalesce(auth.uid()::text, '')));
      if exists (
        select 1 from public.audit_logs l
        where l.table_name = 'slides'
          and l.changed_fields = array['position']
          and l.actor_id is not distinct from auth.uid()
          and l.created_at > now() - interval '10 seconds'
      ) then
        return;
      end if;
      o_summary := 'Reordered custom slides';
      return;
    end if;

    v_fields := array_remove(p_changed, 'position');
    if v_fields = array['image_path'] then
      o_summary := case
        when p_old ->> 'image_path' is null then 'Added image to slide '
        when p_new ->> 'image_path' is null then 'Removed image from slide '
        else 'Replaced image on slide ' end || v_title;
    -- A weekly-menu save that moves the week also rewrites the title (and its
    -- Spanish) from the dates, so those ride along without changing the story.
    elsif 'menu' = any (v_fields)
          and v_fields <@ array['menu', 'title', 'title_es']
          and p_new ->> 'template' = 'weekly-menu' then
      o_summary := 'Updated weekly menu on slide ' || v_title || coalesce(
        ' (week of ' || case
          when p_new -> 'menu' ->> 'weekOf' ~ '^\d{4}-\d{2}-\d{2}$'
          then to_char((p_new -> 'menu' ->> 'weekOf')::date, 'Mon FMDD') end || ')',
        '');
    elsif v_fields <@ array['title_es', 'body_es', 'items_es', 'caption_es'] then
      o_summary := 'Updated Spanish text on slide ' || v_title;
    else
      o_summary := 'Edited slide ' || v_title
        || case when 'title' = any (v_fields)
             then ' (was "' || public.audit_slide_title(p_old) || '")' else '' end
        || ': ' || public.audit_field_labels('slides', v_fields);
    end if;
    return;
  end if;

  -- Location targeting (custom slides and built-in pages) ---------------------
  if p_table in ('slide_locations', 'builtin_page_locations') then
    v_loc := public.audit_location_name(v_row ->> 'location_id');

    if p_table = 'slide_locations' then
      o_category := 'Custom slides';
      o_record_id := (v_row ->> 'slide_id') || ':' || (v_row ->> 'location_id');
      select '"' || public.audit_slide_title(to_jsonb(s)) || '"' into v_title
      from public.slides s where s.id::text = v_row ->> 'slide_id';
      -- Gone means the slide itself was deleted, which is already logged.
      if v_title is null then return; end if;
      v_target := 'slide ' || v_title;
      select count(*) into v_remaining
      from public.slide_locations where slide_id::text = v_row ->> 'slide_id';
    else
      o_category := 'Bulletin pages';
      o_record_id := (v_row ->> 'page_key') || ':' || (v_row ->> 'location_id');
      -- A removed services page: its removal is already logged.
      if public.audit_page_default_name(v_row ->> 'page_key') is null then return; end if;
      v_target := '"' || public.audit_page_name(v_row ->> 'page_key') || '"';
      select count(*) into v_remaining
      from public.builtin_page_locations where page_key = v_row ->> 'page_key';
    end if;

    if p_op = 'INSERT' then
      o_summary := 'Added ' || v_loc || ' to the locations for ' || v_target;
    elsif p_op = 'DELETE' then
      o_summary := 'Removed ' || v_loc || ' from the locations for ' || v_target
        || case when v_remaining = 0 then ' (now shows at all locations)' else '' end;
    else
      o_summary := 'Changed the locations for ' || v_target;
    end if;
    return;
  end if;

  -- Display locations ---------------------------------------------------------
  if p_table = 'bulletin_locations' then
    o_category := 'Locations';
    v_title := '"' || coalesce(v_row ->> 'name', '') || '"';
    if p_op = 'INSERT' then
      o_summary := 'Added display location ' || v_title;
    elsif p_op = 'DELETE' then
      o_summary := 'Deleted display location ' || v_title;
    elsif 'name' = any (p_changed) then
      o_summary := 'Renamed display location "' || (p_old ->> 'name') || '" to ' || v_title;
    else
      o_summary := 'Edited display location ' || v_title || ': '
        || public.audit_field_labels(p_table, p_changed);
    end if;
    return;
  end if;

  -- Built-in bulletin pages (one JSON row for all of them) --------------------
  if p_table = 'info_content' then
    o_category := 'Bulletin pages';
    if p_op = 'INSERT' then
      o_summary := 'Saved the bulletin pages for the first time';
      o_new_data := null; -- the whole blob; not worth storing
      return;
    elsif p_op = 'DELETE' then
      o_summary := 'Deleted all bulletin page content';
      o_old_data := null;
      return;
    end if;

    v_oc := public.audit_jobj(p_old -> 'content');
    v_nc := public.audit_jobj(p_new -> 'content');
    v_op := public.audit_jarr(v_oc -> 'services' -> 'pages');
    v_np := public.audit_jarr(v_nc -> 'services' -> 'pages');
    select public.audit_jobj(d.sidebar_names) into v_names
    from public.display_settings d where d.id = 1;
    v_names := coalesce(v_names, '{}'::jsonb);

    -- Store only the pages that changed, keyed by the name staff see.
    o_changed := '{}';
    o_old_data := '{}'::jsonb;
    o_new_data := '{}'::jsonb;

    -- Services pages added or edited.
    for v_page, v_idx in
      select p.page, p.ord from jsonb_array_elements(v_np) with ordinality as p(page, ord)
    loop
      v_name := coalesce(
        nullif(btrim(v_names ->> ('builtin:services:' || (v_page ->> 'id'))), ''),
        'This Week''s Services — Page ' || v_idx);
      v_prev := null;
      select p.page into v_prev
      from jsonb_array_elements(v_op) as p(page)
      where p.page ->> 'id' = v_page ->> 'id'
      limit 1;

      if v_prev is null then
        v_parts := array_append(v_parts, 'Added "' || v_name || '"');
      elsif v_prev is distinct from v_page then
        if (v_prev - 'showWeather') = (v_page - 'showWeather') then
          v_parts := array_append(v_parts, 'Turned weather '
            || case when v_page ->> 'showWeather' = 'false' then 'off' else 'on' end
            || ' for "' || v_name || '"');
        elsif public.audit_strip_es(v_prev) = public.audit_strip_es(v_page) then
          v_parts := array_append(v_parts, 'Updated Spanish text on "' || v_name || '"');
        else
          v_parts := array_append(v_parts, 'Edited "' || v_name || '"');
        end if;
      else
        continue;
      end if;
      o_changed := array_append(o_changed, v_name);
      o_old_data := o_old_data || jsonb_build_object(v_name, v_prev);
      o_new_data := o_new_data || jsonb_build_object(v_name, v_page);
    end loop;

    -- Services pages removed.
    for v_page, v_idx in
      select p.page, p.ord from jsonb_array_elements(v_op) with ordinality as p(page, ord)
    loop
      if not exists (
        select 1 from jsonb_array_elements(v_np) as n(page)
        where n.page ->> 'id' = v_page ->> 'id'
      ) then
        v_name := coalesce(
          nullif(btrim(v_names ->> ('builtin:services:' || (v_page ->> 'id'))), ''),
          'This Week''s Services — Page ' || v_idx);
        v_parts := array_append(v_parts, 'Removed "' || v_name || '"');
        o_changed := array_append(o_changed, v_name || ' (removed)');
        o_old_data := o_old_data || jsonb_build_object(v_name || ' (removed)', v_page);
        o_new_data := o_new_data || jsonb_build_object(v_name || ' (removed)', null);
      end if;
    end loop;

    -- Same pages, new order.
    if cardinality(v_parts) = 0 and
       (select array_agg(p.page ->> 'id' order by p.ord)
          from jsonb_array_elements(v_op) with ordinality as p(page, ord))
       is distinct from
       (select array_agg(p.page ->> 'id' order by p.ord)
          from jsonb_array_elements(v_np) with ordinality as p(page, ord))
    then
      v_parts := array_append(v_parts, 'Reordered the services pages');
      o_changed := array_append(o_changed, 'services page order');
    end if;

    -- The two fixed pages.
    foreach v_key in array array['newArrivals', 'demographic'] loop
      v_prev := v_oc -> v_key;
      v_page := v_nc -> v_key;
      if v_prev is distinct from v_page then
        v_name := public.audit_page_name(case v_key
          when 'newArrivals' then 'builtin:new-arrivals' else 'builtin:demographic' end);
        if public.audit_strip_es(v_prev) = public.audit_strip_es(v_page) then
          v_parts := array_append(v_parts, 'Updated Spanish text on "' || v_name || '"');
        else
          v_parts := array_append(v_parts, 'Edited "' || v_name || '"');
        end if;
        o_changed := array_append(o_changed, v_name);
        o_old_data := o_old_data || jsonb_build_object(v_name, v_prev);
        o_new_data := o_new_data || jsonb_build_object(v_name, v_page);
      end if;
    end loop;

    -- Anything else in the blob (pageUpdatedAt is bookkeeping and ignored).
    if cardinality(v_parts) = 0
       and (v_oc - 'pageUpdatedAt' - 'services' - 'newArrivals' - 'demographic')
           is distinct from
           (v_nc - 'pageUpdatedAt' - 'services' - 'newArrivals' - 'demographic')
    then
      v_parts := array_append(v_parts, 'Edited the bulletin pages');
    end if;

    if cardinality(v_parts) = 0 then return; end if; -- only bookkeeping moved
    o_summary := array_to_string(v_parts, '; ');
    return;
  end if;

  -- Removed/restored pages, hidden pages, sidebar names -----------------------
  if p_table = 'display_settings' then
    if p_op = 'DELETE' then
      o_category := 'Bulletin pages';
      o_summary := 'Cleared the display settings';
      return;
    end if;

    -- Removed from the rotation (Recently deleted) / restored.
    v_keys := array(
      select x from unnest(public.audit_text_array(p_new -> 'hidden_builtins')) as x
      except select y from unnest(public.audit_text_array(p_old -> 'hidden_builtins')) as y);
    foreach v_key in array v_keys loop
      v_parts := array_append(v_parts,
        'Removed "' || public.audit_builtin_label(v_key) || '" from the rotation (moved to Recently deleted)');
    end loop;
    v_keys := array(
      select x from unnest(public.audit_text_array(p_old -> 'hidden_builtins')) as x
      except select y from unnest(public.audit_text_array(p_new -> 'hidden_builtins')) as y);
    foreach v_key in array v_keys loop
      v_parts := array_append(v_parts,
        'Restored "' || public.audit_builtin_label(v_key) || '" to the rotation');
    end loop;

    -- "Hide slide" on built-in pages.
    v_keys := array(
      select x from unnest(public.audit_text_array(p_new -> 'paused_pages')) as x
      except select y from unnest(public.audit_text_array(p_old -> 'paused_pages')) as y);
    foreach v_key in array v_keys loop
      v_parts := array_append(v_parts, 'Hid "' || public.audit_page_name(v_key) || '" from screens');
    end loop;
    v_keys := array(
      select x from unnest(public.audit_text_array(p_old -> 'paused_pages')) as x
      except select y from unnest(public.audit_text_array(p_new -> 'paused_pages')) as y);
    foreach v_key in array v_keys loop
      v_parts := array_append(v_parts, 'Showed "' || public.audit_page_name(v_key) || '" on screens again');
    end loop;

    if cardinality(v_parts) > 0 then v_sidebar_only := false; end if;

    -- Sidebar renames (manage page labels only; never on the screens).
    v_on := public.audit_jobj(p_old -> 'sidebar_names');
    v_nn := public.audit_jobj(p_new -> 'sidebar_names');
    v_keys := array(
      select k from jsonb_object_keys(v_on) as k
      union select k from jsonb_object_keys(v_nn) as k);
    foreach v_key in array v_keys loop
      if (v_on ->> v_key) is distinct from (v_nn ->> v_key) then
        v_default := coalesce(public.audit_page_default_name(v_key), 'a removed page');
        if v_nn ->> v_key is null then
          v_parts := array_append(v_parts, 'Reset "' || (v_on ->> v_key)
            || '" to its default name "' || v_default || '" in the manage sidebar');
        else
          v_parts := array_append(v_parts, 'Renamed "' || coalesce(v_on ->> v_key, v_default)
            || '" to "' || (v_nn ->> v_key) || '" in the manage sidebar');
        end if;
      end if;
    end loop;

    if cardinality(v_parts) = 0 then return; end if; -- e.g. the slide-pause nudge
    o_category := case when v_sidebar_only then 'Manage page' else 'Bulletin pages' end;
    o_summary := array_to_string(v_parts, '; ');
    return;
  end if;

  -- Bed counts ------------------------------------------------------------------
  if p_table = 'bed_availability' then
    o_category := 'Bed counts';
    v_name := (v_row ->> 'program_label')
      || case when v_row ->> 'label' = 'Available' then '' else ' (' || (v_row ->> 'label') || ')' end;
    if p_op = 'UPDATE' and 'count' = any (p_changed) then
      o_summary := 'Bed count updated'
        || case when p_labeled_automation then ' automatically' else '' end
        || ': ' || v_name || ' ' || (p_old ->> 'count') || ' → ' || (p_new ->> 'count');
    elsif p_op = 'UPDATE' then
      o_summary := 'Edited bed count row ' || v_name || ': ' || public.audit_field_labels(p_table, p_changed);
    elsif p_op = 'INSERT' then
      o_summary := 'Added bed count row ' || v_name;
    else
      o_summary := 'Removed bed count row ' || v_name;
    end if;
    return;
  end if;

  -- Announcements ---------------------------------------------------------------
  if p_table = 'announcements' then
    o_category := 'Announcements';
    v_title := '"' || coalesce(v_row ->> 'message', '') || '"';
    if p_op = 'INSERT' then
      o_summary := 'Pushed announcement: ' || v_title;
    elsif p_op = 'DELETE' then
      o_summary := 'Deleted announcement ' || v_title;
    elsif 'expires_at' = any (p_changed)
          and (p_new ->> 'expires_at')::timestamptz < (p_old ->> 'expires_at')::timestamptz then
      -- "End now", or replaced by a newer push (logged right after this).
      o_summary := 'Ended announcement ' || v_title || ' early';
    else
      o_summary := 'Edited announcement ' || v_title;
    end if;
    return;
  end if;

  -- Lost & found ----------------------------------------------------------------
  if p_table = 'lost_found_items' then
    o_category := 'Lost & found';
    v_name := '"' || coalesce(v_row ->> 'item', '') || '" ('
      || public.audit_location_name(v_row ->> 'location_id') || ')';
    if p_op = 'INSERT' then
      o_summary := 'Added lost & found item ' || v_name;
    elsif p_op = 'DELETE' then
      if (p_old ->> 'expires_at')::timestamptz <= now() then return; end if; -- the purge
      o_summary := 'Removed lost & found item ' || v_name;
    else
      o_summary := 'Edited lost & found item ' || v_name;
    end if;
    return;
  end if;

  -- Calendar events ---------------------------------------------------------------
  if p_table = 'events' then
    o_category := 'Calendar';
    v_title := '"' || coalesce(nullif(btrim(v_row ->> 'name'), ''), 'Untitled event') || '"';
    if p_op = 'INSERT' then
      o_summary := 'Added event ' || v_title || ' (' || public.audit_event_when(p_new) || ')';
    elsif p_op = 'DELETE' then
      o_summary := 'Permanently deleted event ' || v_title || ' (' || public.audit_event_when(p_old) || ')';
    elsif 'deleted_at' = any (p_changed) then
      -- Soft delete / restore (0044). Checked before the field-specific
      -- branches below, the same way slides check `hidden` first.
      o_summary := case when p_new ->> 'deleted_at' is not null
        then 'Deleted event ' || v_title || ' (moved to Recently deleted)'
        else 'Restored event ' || v_title end;
    elsif p_changed = array['recurrence_exceptions'] then
      -- Skip / undo-skip of single dates in a weekly series (0035).
      v_keys := array(
        select d from jsonb_array_elements_text(public.audit_jarr(p_new -> 'recurrence_exceptions')) as d
        except
        select d from jsonb_array_elements_text(public.audit_jarr(p_old -> 'recurrence_exceptions')) as d
        order by 1);
      v_fields := array(
        select d from jsonb_array_elements_text(public.audit_jarr(p_old -> 'recurrence_exceptions')) as d
        except
        select d from jsonb_array_elements_text(public.audit_jarr(p_new -> 'recurrence_exceptions')) as d
        order by 1);
      if cardinality(v_keys) > 0 then
        v_parts := v_parts || ('Skipped ' || (
          select string_agg(to_char(d::date, 'Dy Mon FMDD'), ', ' order by d)
          from unnest(v_keys) as d) || ' for ' || v_title);
      end if;
      if cardinality(v_fields) > 0 then
        v_parts := v_parts || ('Undid skip of ' || (
          select string_agg(to_char(d::date, 'Dy Mon FMDD'), ', ' order by d)
          from unnest(v_fields) as d) || ' for ' || v_title);
      end if;
      if cardinality(v_parts) = 0 then return; end if; -- same dates, reordered
      o_summary := array_to_string(v_parts, '; ');
    elsif p_changed <@ array['starts_at', 'ends_at', 'all_day'] then
      o_summary := 'Moved event ' || v_title || ' to ' || public.audit_event_when(p_new);
    elsif p_changed <@ array['all_day', 'ends_at', 'recurrence_days', 'recurrence_exceptions',
                             'recurrence_until', 'starts_at'] then
      -- The repeat schedule changed (0035).
      o_summary := case
        when p_old -> 'recurrence_days' = 'null'::jsonb or p_old -> 'recurrence_days' is null
          then 'Made ' || v_title || ' repeat ' || public.audit_event_when(p_new)
        when p_new -> 'recurrence_days' = 'null'::jsonb or p_new -> 'recurrence_days' is null
          then 'Made ' || v_title || ' a one-time event (' || public.audit_event_when(p_new) || ')'
        else 'Changed the repeat schedule of ' || v_title || ' to ' || public.audit_event_when(p_new)
      end;
    elsif p_changed = array['show_on_dashboard'] then
      o_summary := case when (p_new ->> 'show_on_dashboard')::boolean
        then 'Put ' || v_title || ' on the Live Calendar'
        else 'Took ' || v_title || ' off the Live Calendar' end;
    else
      o_summary := 'Edited event ' || v_title
        || case when 'name' = any (p_changed)
             then ' (was "' || coalesce(p_old ->> 'name', '') || '")' else '' end
        || ': ' || public.audit_field_labels(p_table, p_changed);
    end if;
    return;
  end if;

  -- Screens (/manage/health). Heartbeat columns never reach here. -------------
  if p_table = 'screens' then
    o_category := 'Screens';
    v_title := '"' || coalesce(v_row ->> 'name', '') || '"';
    if p_op = 'INSERT' then
      o_summary := 'Added screen ' || v_title || ' ('
        || public.audit_location_name(p_new ->> 'location_id') || ')';
    elsif p_op = 'DELETE' then
      o_summary := 'Deleted screen ' || v_title;
    else
      if 'name' = any (p_changed) then
        v_parts := array_append(v_parts,
          'Renamed screen "' || coalesce(p_old ->> 'name', '') || '" to ' || v_title);
      end if;
      if 'location_id' = any (p_changed) then
        v_parts := array_append(v_parts, 'Moved screen ' || v_title || ' to '
          || public.audit_location_name(p_new ->> 'location_id'));
      end if;
      o_summary := coalesce(
        nullif(array_to_string(v_parts, '; '), ''),
        'Edited screen ' || v_title || ': ' || public.audit_field_labels(p_table, p_changed));
    end if;
    return;
  end if;

  -- Any other table: no wording, so nothing is logged.
end;
$$;


-- Same lockdown as 0034 and 0035: these are internal to the audit trigger.
revoke all on function public.audit_changed_fields(text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.audit_describe(text, text, jsonb, jsonb, text[], boolean) from public, anon, authenticated;
