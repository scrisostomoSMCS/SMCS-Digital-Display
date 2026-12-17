-- SMCS, soft delete for "This Week's Services" pages, like custom slides
-- (0044).
--
--   * "Remove this page" (the editor and the sidebar) moves the page from
--     info_content.content.services.pages to services.deletedPages, with
--     everything it had: its text, its location targeting (builtin_page_locations
--     rows, keyed builtin:services:<id>), its "Hide slide" flag and its
--     sidebar name stay as they are, so a restore brings it back unchanged.
--     Every reader of services.pages (the display, the TVs, the home-page
--     preview, the editor) leaves it out without knowing about this list.
--   * Anyone on staff can restore it from Recently deleted. Only admins can
--     delete one for good, which removes it from the JSON entirely.
--   * Admin "Restore all" (restore_soft_deleted) includes these pages.
--
-- 1) A trigger on info_content. Staff can update the whole JSON (0006), so
--    this is where "admins only" is enforced, whatever the write path:
--      - A write by a signed-in user who is not an admin is rejected when a
--        page id that was there before (live or in deletedPages) is in
--        neither list afterwards. Every other write passes through unchanged:
--        edits, reorders, added pages, translation saves, soft deletes and
--        restores. Writes with no signed-in user (SQL Editor, service role,
--        automations) are never rejected.
--      - Entries in deletedPages are stamped by the database: deletedAt
--        (now()), deletedBy (auth.uid()) and position (the page's index in
--        services.pages before the delete). Entries that were already there
--        keep their stored values, whatever the client sends, the same rule
--        as the 0044 slides trigger.
--    It also runs on INSERT, because the save route upserts: Postgres carries a
--    BEFORE INSERT trigger's changes into the row the upsert then writes, so
--    the INSERT branch stamps deleted pages (never strips them) and the
--    UPDATE branch that follows puts back stored values.
-- 2) restore_soft_deleted() (0044) also restores services pages, with the same
--    filters and preview. A restored page goes back to its stored position,
--    clamped to the current number of pages.
-- 3) Audit log: "Deleted services page ... (moved to Recently deleted)",
--    "Restored services page ..." and "Permanently deleted services page ...".
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production right before deploying the matching code. Until that code
-- is live, an employee's "Remove this page" is rejected (it deletes for good,
-- which is now admin-only). Run after 0044. Safe to re-run.


-- 1) Guard and stamp -----------------------------------------------------------------
create or replace function public.guard_services_page_delete()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_new_pages jsonb := new.content -> 'services' -> 'pages';
  v_new_deleted jsonb := new.content -> 'services' -> 'deletedPages';
  v_old_pages jsonb;
  v_old_deleted jsonb;
  v_stamped jsonb;
begin
  if tg_op = 'UPDATE' then
    v_old_pages := old.content -> 'services' -> 'pages';
    v_old_deleted := old.content -> 'services' -> 'deletedPages';
  end if;
  -- Missing or older shapes (see normalizeServices in the app) read as empty;
  -- only page objects with an id take part below.
  if jsonb_typeof(v_new_pages) is distinct from 'array' then v_new_pages := '[]'; end if;
  if jsonb_typeof(v_new_deleted) is distinct from 'array' then v_new_deleted := '[]'; end if;
  if jsonb_typeof(v_old_pages) is distinct from 'array' then v_old_pages := '[]'; end if;
  if jsonb_typeof(v_old_deleted) is distinct from 'array' then v_old_deleted := '[]'; end if;

  -- Deleting a page for good is admin-only. The app shows staff a "reload"
  -- message for this error: besides a direct attempt, it is what a save from
  -- an editor opened before someone else added a page looks like.
  if auth.uid() is not null
     and coalesce(public.current_user_role(), '') <> 'admin'
     and exists (
       select 1
         from jsonb_array_elements(v_old_pages || v_old_deleted) as o(page)
        where jsonb_typeof(o.page) = 'object'
          and o.page ->> 'id' is not null
          and not exists (
            select 1
              from jsonb_array_elements(v_new_pages || v_new_deleted) as n(page)
             where jsonb_typeof(n.page) = 'object'
               and n.page ->> 'id' = o.page ->> 'id'
          )
     )
  then
    raise exception 'services_page_removed'
      using errcode = '42501',
            hint = 'Only admins can permanently delete a services page.';
  end if;

  if jsonb_array_length(v_new_deleted) = 0 then
    return new;
  end if;

  select jsonb_agg(
           case
             when jsonb_typeof(d.page) is distinct from 'object' then d.page
             when prev.page is not null then
               (d.page - 'deletedAt' - 'deletedBy' - 'position')
                 || jsonb_build_object(
                      'deletedAt', prev.page -> 'deletedAt',
                      'deletedBy', prev.page -> 'deletedBy',
                      'position', prev.page -> 'position')
             else
               (d.page - 'deletedAt' - 'deletedBy' - 'position')
                 || jsonb_build_object(
                      'deletedAt', to_jsonb(now()),
                      'deletedBy', to_jsonb(auth.uid()),
                      'position', to_jsonb(coalesce(live.ord - 1, jsonb_array_length(v_new_pages))))
           end
           order by d.ord)
    into v_stamped
    from jsonb_array_elements(v_new_deleted) with ordinality as d(page, ord)
    left join lateral (
      select x.page
        from jsonb_array_elements(v_old_deleted) as x(page)
       where jsonb_typeof(x.page) = 'object'
         and x.page ->> 'id' = d.page ->> 'id'
       limit 1
    ) prev on true
    left join lateral (
      select l.ord
        from jsonb_array_elements(v_old_pages) with ordinality as l(page, ord)
       where jsonb_typeof(l.page) = 'object'
         and l.page ->> 'id' = d.page ->> 'id'
       limit 1
    ) live on true;

  -- Only touch the row when a stamp actually differs.
  if v_stamped is distinct from v_new_deleted then
    new.content := jsonb_set(new.content, '{services,deletedPages}', v_stamped);
  end if;
  return new;
end;
$$;

drop trigger if exists info_content_guard_services_page_delete on public.info_content;
create trigger info_content_guard_services_page_delete
  before insert or update on public.info_content
  for each row execute function public.guard_services_page_delete();

revoke all on function public.guard_services_page_delete() from public, anon, authenticated;


-- 2) Restore all, now with services pages --------------------------------------------
-- As in 0044, plus a third row ('services_pages', n). Same signature, so the
-- grants carry over; they are re-issued below anyway.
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
  v_pages integer := 0;
  v_content jsonb;
  v_live jsonb;
  v_deleted jsonb;
  v_match jsonb;
  v_keep jsonb;
  v_len integer;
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
    select c.content into v_content from public.info_content c where c.id = 1;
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
    -- Locked so a save in between cannot be overwritten.
    select c.content into v_content from public.info_content c where c.id = 1 for update;
  end if;

  -- Services pages in Recently deleted, split into the ones the filters match
  -- and the ones that stay.
  v_live := v_content -> 'services' -> 'pages';
  v_deleted := v_content -> 'services' -> 'deletedPages';
  if jsonb_typeof(v_live) is distinct from 'array' then v_live := '[]'; end if;
  if jsonb_typeof(v_deleted) is distinct from 'array' then v_deleted := '[]'; end if;

  with d as (
    select e.page, e.ord,
           coalesce(
             jsonb_typeof(e.page) = 'object'
             and (p_deleted_by is null or e.page ->> 'deletedBy' = p_deleted_by::text)
             and (p_since is null or (e.page ->> 'deletedAt')::timestamptz >= p_since),
             false) as hit
      from jsonb_array_elements(v_deleted) with ordinality as e(page, ord)
  )
  select count(*) filter (where hit),
         coalesce(jsonb_agg(d.page order by d.ord) filter (where hit), '[]'::jsonb),
         coalesce(jsonb_agg(d.page order by d.ord) filter (where not hit), '[]'::jsonb)
    into v_pages, v_match, v_keep
    from d;

  if not p_preview and v_pages > 0 then
    -- Each restored page goes back to the index it had, clamped to the
    -- current number of pages (pages may have been removed since), and
    -- before the page that now holds that index.
    v_len := jsonb_array_length(v_live);
    select jsonb_agg(x.page order by x.slot, x.tie, x.ord)
      into v_live
      from (
        select l.page, l.ord - 1 as slot, 1 as tie, l.ord
          from jsonb_array_elements(v_live) with ordinality as l(page, ord)
        union all
        select m.page - 'deletedAt' - 'deletedBy' - 'position',
               -- No stored position: at the end.
               least(greatest(coalesce(
                 case when jsonb_typeof(m.page -> 'position') = 'number'
                   then floor((m.page ->> 'position')::numeric)::bigint end,
                 v_len), 0), v_len),
               0,
               m.ord
          from jsonb_array_elements(v_match) with ordinality as m(page, ord)
      ) x;

    update public.info_content c
       set content = jsonb_set(
             jsonb_set(c.content, '{services,pages}', v_live),
             '{services,deletedPages}', v_keep)
     where c.id = 1;
  end if;

  return query values
    ('slides'::text, v_slides),
    ('events'::text, v_events),
    ('services_pages'::text, v_pages);
end;
$$;

revoke all on function public.restore_soft_deleted(uuid, timestamptz, boolean) from public, anon;
grant execute on function public.restore_soft_deleted(uuid, timestamptz, boolean) to authenticated;


-- 3) Audit log -----------------------------------------------------------------------
-- The wording for every audited table. Copied whole from 0044 (same
-- signature, so the trigger function keeps calling it by position); ONLY the
-- services pages part of the info_content block differs: a page moved to
-- services.deletedPages reads "Deleted services page ... (moved to Recently
-- deleted)", one moved back reads "Restored services page ...", and one gone
-- from both lists reads "Permanently deleted services page ...". Edit both
-- this and any later copy together.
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
  v_od jsonb;
  v_nd jsonb;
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
    -- Services pages in Recently deleted (0045).
    v_od := public.audit_jarr(v_oc -> 'services' -> 'deletedPages');
    v_nd := public.audit_jarr(v_nc -> 'services' -> 'deletedPages');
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
        -- Back from Recently deleted, or brand new.
        if exists (
          select 1 from jsonb_array_elements(v_od) as d(page)
          where d.page ->> 'id' = v_page ->> 'id'
        ) then
          v_parts := array_append(v_parts, 'Restored services page "' || v_name || '"');
        else
          v_parts := array_append(v_parts, 'Added "' || v_name || '"');
        end if;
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

    -- Services pages taken out of the rotation: moved to Recently deleted
    -- (0045), or deleted outright.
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
        if exists (
          select 1 from jsonb_array_elements(v_nd) as d(page)
          where d.page ->> 'id' = v_page ->> 'id'
        ) then
          v_parts := array_append(v_parts,
            'Deleted services page "' || v_name || '" (moved to Recently deleted)');
          v_name := v_name || ' (deleted)';
        else
          v_parts := array_append(v_parts, 'Permanently deleted services page "' || v_name || '"');
          v_name := v_name || ' (permanently deleted)';
        end if;
        o_changed := array_append(o_changed, v_name);
        o_old_data := o_old_data || jsonb_build_object(v_name, v_page);
        o_new_data := o_new_data || jsonb_build_object(v_name, null);
      end if;
    end loop;

    -- Services pages deleted for good from Recently deleted (0045). Named by
    -- the place they had when they were deleted.
    for v_page in
      select d.page from jsonb_array_elements(v_od) as d(page)
    loop
      if not exists (
        select 1 from jsonb_array_elements(v_np || v_nd) as n(page)
        where n.page ->> 'id' = v_page ->> 'id'
      ) then
        v_name := coalesce(
          nullif(btrim(v_names ->> ('builtin:services:' || (v_page ->> 'id'))), ''),
          'This Week''s Services — Page ' || coalesce(
            case when jsonb_typeof(v_page -> 'position') = 'number'
              then ((v_page ->> 'position')::numeric::int + 1)::text end,
            '?'));
        v_parts := array_append(v_parts, 'Permanently deleted services page "' || v_name || '"');
        v_name := v_name || ' (permanently deleted)';
        o_changed := array_append(o_changed, v_name);
        o_old_data := o_old_data || jsonb_build_object(v_name, v_page);
        o_new_data := o_new_data || jsonb_build_object(v_name, null);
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
