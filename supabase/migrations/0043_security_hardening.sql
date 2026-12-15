-- SMCS, security hardening from the December 2026 audit.
--
--   1) Role checks that treat "no role" as "no access". admin_list_users,
--      admin_update_user_role (0012), push_announcement and end_announcement
--      (0022) compared current_user_role() directly, so a caller with no
--      profile row (role NULL, e.g. a just-deleted user whose access token has
--      not expired yet) passed the check. Same coalesce pattern as 0028, 0034
--      and 0038. Signatures, grants and search_path are unchanged.
--   2) Slide images can no longer be overwritten in place. Nothing in the app
--      or the automations needs it (every upload uses a new random name with
--      upsert: false), and an in-place overwrite changed what the screens show
--      without touching slides.image_path, so the audit log never saw it.
--   3) help bucket: only admins can list, upload, change or delete files under
--      videos/admin/. Employees keep the rest of the bucket.
--   4) Role changes are written to the audit log (category 'Users').
--   5) slides.menu.weekOf must be a real calendar date. An impossible date such
--      as 2026-02-31 used to save fine but break the audit log's wording, which
--      then skipped the entry.
--   6) Upload type and size limits on both buckets.
--   7) The staff email domain rule also applies when an account's email
--      changes, and new sign-ups can't use "+" addresses.
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production. Run after 0042. Safe to re-run.


-- 1) Role checks ----------------------------------------------------------------
create or replace function public.admin_list_users()
returns table (
  id uuid,
  email text,
  role text,
  full_name text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.current_user_role(), '') <> 'admin' then
    raise exception 'Only admins can list users';
  end if;
  return query
    select p.id, u.email::text, p.role, p.full_name, p.created_at
    from public.profiles p
    join auth.users u on u.id = p.id
    order by p.created_at desc;
end;
$$;

revoke all on function public.admin_list_users() from public, anon;
grant execute on function public.admin_list_users() to authenticated;

create or replace function public.admin_update_user_role(
  target_user_id uuid,
  new_role text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_current_role text;
  admin_count int;
begin
  if coalesce(public.current_user_role(), '') <> 'admin' then
    raise exception 'Only admins can change roles';
  end if;

  if new_role not in ('client', 'employee', 'admin') then
    raise exception 'Invalid role: %', new_role;
  end if;

  -- An admin can't remove their own admin access.
  if target_user_id = auth.uid() and new_role <> 'admin' then
    raise exception 'You cannot remove your own admin access';
  end if;

  select role into target_current_role
  from public.profiles where id = target_user_id;
  if target_current_role is null then
    raise exception 'User not found';
  end if;

  -- Never demote the last remaining admin.
  if target_current_role = 'admin' and new_role <> 'admin' then
    select count(*) into admin_count from public.profiles where role = 'admin';
    if admin_count <= 1 then
      raise exception 'Cannot demote the last remaining admin';
    end if;
  end if;

  update public.profiles set role = new_role where id = target_user_id;
end;
$$;

revoke all on function public.admin_update_user_role(uuid, text) from public, anon;
grant execute on function public.admin_update_user_role(uuid, text) to authenticated;

create or replace function public.push_announcement(p_message text)
returns public.announcements
language plpgsql
security definer
set search_path = public
as $$
declare
  v_message text;
  v_row public.announcements;
begin
  if coalesce(public.current_user_role(), '') not in ('employee', 'admin') then
    raise exception 'Only staff can push announcements';
  end if;

  -- Serializes concurrent pushes (see 0022).
  perform pg_advisory_xact_lock(hashtext('smcs_announcements'));

  v_message := btrim(coalesce(p_message, ''));
  if v_message = '' then
    raise exception 'An announcement needs a message';
  end if;
  if char_length(v_message) > 200 then
    raise exception 'An announcement can be at most 200 characters';
  end if;

  update public.announcements
     set expires_at = now()
   where expires_at > now();

  insert into public.announcements (message, expires_at, created_by)
  values (v_message, now() + interval '5 minutes', auth.uid())
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.end_announcement()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.current_user_role(), '') not in ('employee', 'admin') then
    raise exception 'Only staff can end announcements';
  end if;

  perform pg_advisory_xact_lock(hashtext('smcs_announcements'));

  update public.announcements
     set expires_at = now()
   where expires_at > now();
end;
$$;

revoke all on function public.push_announcement(text) from public, anon;
revoke all on function public.end_announcement() from public, anon;
grant execute on function public.push_announcement(text) to authenticated;
grant execute on function public.end_announcement() to authenticated;


-- 2) Slide images: no in-place overwrite -----------------------------------------
-- Staff keep upload (insert) and delete from 0008. Uploading a replacement image
-- creates a new file and changes slides.image_path, which is audited.
drop policy if exists "Staff modify slide images" on storage.objects;


-- 3) help bucket: videos/admin/ is admin-only -------------------------------------
-- Replaces the four 0042 policies. Admins: the whole bucket. Employees:
-- everything except videos/admin/. The update policy checks both the old name
-- (using) and the new one (with check), so a file can't be moved into or out
-- of the admin folder by an employee.
--
-- NOTE: the bucket is still public, so anyone who has a file's URL can still
-- open it. These policies stop employees from finding, replacing or deleting
-- admin videos; they don't make the files secret.
drop policy if exists "Staff list help docs" on storage.objects;
create policy "Staff list help docs"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'help'
    and (
      public.current_user_role() = 'admin'
      or (public.current_user_role() = 'employee' and name not like 'videos/admin/%')
    )
  );

drop policy if exists "Staff upload help docs" on storage.objects;
create policy "Staff upload help docs"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'help'
    and (
      public.current_user_role() = 'admin'
      or (public.current_user_role() = 'employee' and name not like 'videos/admin/%')
    )
  );

drop policy if exists "Staff modify help docs" on storage.objects;
create policy "Staff modify help docs"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'help'
    and (
      public.current_user_role() = 'admin'
      or (public.current_user_role() = 'employee' and name not like 'videos/admin/%')
    )
  )
  with check (
    bucket_id = 'help'
    and (
      public.current_user_role() = 'admin'
      or (public.current_user_role() = 'employee' and name not like 'videos/admin/%')
    )
  );

drop policy if exists "Staff delete help docs" on storage.objects;
create policy "Staff delete help docs"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'help'
    and (
      public.current_user_role() = 'admin'
      or (public.current_user_role() = 'employee' and name not like 'videos/admin/%')
    )
  );


-- 4) Audit log: role changes -------------------------------------------------------
-- Same shape as audit_log_change (0034): SECURITY DEFINER so it can write
-- audit_logs, the same actor rules (signed-in user, else app.actor_label, else
-- "Direct database edit"), and its own BEGIN ... EXCEPTION block so a logging
-- failure never blocks the change. A separate function rather than a profiles
-- branch in audit_describe: profiles also changes on every Logs visit
-- (logs_last_seen_at), and the trigger's WHEN clause below keeps those from
-- ever reaching it.
--
-- Covers every path: admin_update_user_role, an admin's direct update under the
-- 0012 policy, and edits in the Supabase dashboard or SQL Editor.
create or replace function public.audit_log_role_change()
returns trigger
language plpgsql
security definer          -- writes audit_logs, which no API role can write
set search_path = public
as $$
declare
  v_uid uuid;
  v_label text;
  v_actor text;
  v_target text;
begin
  begin
    v_uid := auth.uid();
    v_label := case when v_uid is null
      then nullif(btrim(current_setting('app.actor_label', true)), '') end;

    if v_uid is null then
      v_actor := coalesce(v_label, 'Direct database edit');
    else
      select coalesce(nullif(btrim(p.full_name), ''), u.email::text) into v_actor
      from auth.users u
      left join public.profiles p on p.id = u.id
      where u.id = v_uid;
      v_actor := coalesce(v_actor, 'Unknown user');
    end if;

    -- The email, not full_name: two people can share a name, and the admin
    -- panel lists users by email.
    select u.email::text into v_target from auth.users u where u.id = new.id;
    v_target := coalesce(v_target, nullif(btrim(new.full_name), ''), 'a user');

    insert into public.audit_logs (
      actor_id, actor_name, source, action, category, table_name, record_id,
      summary, old_data, new_data, changed_fields
    ) values (
      v_uid,
      v_actor,
      case when v_uid is null then 'automated' else 'user' end,
      'update',
      'Users',
      'profiles',
      new.id::text,
      'Changed role of ' || v_target || ' from ' || coalesce(old.role, 'none')
        || ' to ' || coalesce(new.role, 'none'),
      jsonb_build_object('role', old.role),
      jsonb_build_object('role', new.role),
      array['role']
    );
  exception when others then
    raise warning 'audit log skipped for profiles.role (%): %', sqlstate, sqlerrm;
  end;
  return null; -- AFTER trigger: the return value is ignored
end;
$$;

revoke all on function public.audit_log_role_change() from public, anon, authenticated;

drop trigger if exists audit_log_role on public.profiles;
create trigger audit_log_role
  after update of role on public.profiles
  for each row
  when (old.role is distinct from new.role)
  execute function public.audit_log_role_change();


-- 5) Weekly menu: weekOf must be a real date ----------------------------------------
-- True for a "YYYY-MM-DD" string naming a real calendar day. 2026-02-31,
-- 2026-13-01 and 0000-01-01 are false.
create or replace function public.is_iso_date(p text)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
begin
  if p is null or p !~ '^\d{4}-\d{2}-\d{2}$' then
    return false;
  end if;
  perform make_date(substr(p, 1, 4)::int, substr(p, 6, 2)::int, substr(p, 9, 2)::int);
  return true;
exception when others then
  return false;
end;
$$;

-- A missing or JSON-null weekOf is still allowed (a menu before a week is
-- picked, see parseMenu in src/lib/weeklyMenu.ts). Anything else must be a
-- real date, so the save itself fails instead of the audit entry going
-- missing. Added NOT VALID, then validated: if an existing row already holds a
-- bad date, the migration still runs and new writes are checked; find such
-- rows with
--     select id, menu ->> 'weekOf' from public.slides
--      where menu ->> 'weekOf' is not null and not public.is_iso_date(menu ->> 'weekOf');
-- then fix them and run: alter table public.slides validate constraint slides_menu_week_of_valid;
alter table public.slides drop constraint if exists slides_menu_week_of_valid;
alter table public.slides
  add constraint slides_menu_week_of_valid
  check ((menu ->> 'weekOf') is null or public.is_iso_date(menu ->> 'weekOf'))
  not valid;

do $$
begin
  alter table public.slides validate constraint slides_menu_week_of_valid;
exception when check_violation then
  raise warning 'slides_menu_week_of_valid left NOT VALID: some existing slides have an invalid menu weekOf (see the query above)';
end $$;


-- 6) Upload limits ----------------------------------------------------------------
-- Checked by Storage on upload, for every role including the service role.
-- Files already stored are not affected.
--   slide-images: PNG, JPEG, WebP only (no SVG). 10 MiB, the same cap the
--     weekly-menu automation already applies to menu images (MAX_IMAGE_BYTES in
--     scripts/automation/menuOcr.ts), so a menu it accepts is never refused here.
--   help: PDF and MP4 only. 50 MB, the Supabase free plan's per-file maximum, so
--     every file already uploaded fits. Raise it if the project moves to a paid
--     plan and longer videos are needed.
update storage.buckets
   set allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'],
       file_size_limit = 10485760          -- 10 MiB
 where id = 'slide-images';

update storage.buckets
   set allowed_mime_types = array['application/pdf', 'video/mp4'],
       file_size_limit = 52428800          -- 50 MiB
 where id = 'help';


-- 7) Staff email domain on email changes; no "+" addresses for new sign-ups ----
-- Replaces the 0020 body. Keep in sync with src/lib/staffSignup.ts.
--   * INSERT (new account): staff domain, and no "+" in the address, so one
--     mailbox can't hold several accounts (name+x@smcares.org).
--   * UPDATE of email: staff domain only. Accounts that already use a "+"
--     address keep working, and so do accounts created before 0020 on another
--     domain until someone changes their email.
create or replace function public.enforce_staff_signup_domain()
returns trigger
language plpgsql
as $$
begin
  if new.email is null or lower(new.email) not like '%@smcares.org' then
    raise exception 'Sign up is only available for SMCS staff email addresses';
  end if;
  if tg_op = 'INSERT' and strpos(new.email, '+') > 0 then
    raise exception 'Sign up needs a staff email address without a "+" tag';
  end if;
  return new;
end;
$$;

-- The 0011 INSERT trigger stays as it is and picks up the new body. This adds
-- the UPDATE half. The WHEN clause skips writes that list email without
-- changing it.
drop trigger if exists enforce_staff_email_change on auth.users;
create trigger enforce_staff_email_change
  before update of email on auth.users
  for each row
  when (old.email is distinct from new.email)
  execute function public.enforce_staff_signup_domain();
