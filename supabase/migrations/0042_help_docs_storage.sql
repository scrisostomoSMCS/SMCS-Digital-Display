-- SMCS, Storage bucket for staff help documents (PDFs under docs/), listed on
-- /manage/help. Run in Supabase SQL Editor. Builds on 0005 (roles) and
-- follows the slide-images bucket pattern from 0008. Safe to re-run.

-- Public bucket: files open by URL without signing in. Only staff can list,
-- upload, change or delete them.
insert into storage.buckets (id, name, public)
values ('help', 'help', true)
on conflict (id) do nothing;

drop policy if exists "Staff list help docs" on storage.objects;
create policy "Staff list help docs"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'help'
    and public.current_user_role() in ('employee', 'admin')
  );

drop policy if exists "Staff upload help docs" on storage.objects;
create policy "Staff upload help docs"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'help'
    and public.current_user_role() in ('employee', 'admin')
  );

drop policy if exists "Staff modify help docs" on storage.objects;
create policy "Staff modify help docs"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'help'
    and public.current_user_role() in ('employee', 'admin')
  )
  with check (
    bucket_id = 'help'
    and public.current_user_role() in ('employee', 'admin')
  );

drop policy if exists "Staff delete help docs" on storage.objects;
create policy "Staff delete help docs"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'help'
    and public.current_user_role() in ('employee', 'admin')
  );
