-- SMCS, a wall TV's location comes from its screen record.
--
-- A TV loads /information?screen=<id>. The display asks this function which
-- location that screen belongs to (on boot and again at every 5-minute health
-- check-in), so moving a screen to another location, or deleting its location,
-- reaches the TV without anyone editing its URL in Yodeck. Older
-- /information?location=<slug>&screen=<id> URLs keep working: the screen
-- record wins when it names a location, and the URL's location= is the
-- fallback when it does not (or when this lookup fails).
--
-- Run in Supabase: SQL Editor -> New query -> paste -> Run. DEV PROJECT FIRST,
-- then production BEFORE deploying the code that hands out ?screen=-only URLs.
-- Safe to re-run. Builds on 0015 (bulletin_locations) and 0026 (screens).
--
-- The screens table stays staff-only (0026). The display is not signed in, so
-- this is SECURITY DEFINER and returns exactly one value: the slug of the
-- screen's location, or null when the screen does not exist or has no
-- location. Nothing else from screens (name, check-in times, build version)
-- is reachable through it. Slugs are already public (bulletin_locations is
-- readable by anon) and screen ids are already in the TVs' URLs.

create or replace function public.screen_location_slug(p_screen_id text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select l.slug
    from public.screens s
    join public.bulletin_locations l on l.id = s.location_id
   where s.id = p_screen_id;
$$;

revoke all on function public.screen_location_slug(text) from public;
grant execute on function public.screen_location_slug(text) to anon, authenticated;
