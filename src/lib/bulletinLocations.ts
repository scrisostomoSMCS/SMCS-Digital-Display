import { supabase } from "./supabase";

export type BulletinLocation = {
  id: string;
  name: string;
  slug: string;
};

export const FIXED_BULLETIN_PAGE_KEYS = {
  newArrivals: "builtin:new-arrivals",
  demographic: "builtin:demographic",
  eventsToday: "builtin:events-today",
} as const;

export const servicePageKey = (id: string) => `builtin:services:${id}`;

export type BulletinPageLocationMap = Record<string, string[]>;

type LocationRow = BulletinLocation;

export async function fetchBulletinLocations(): Promise<BulletinLocation[]> {
  const { data, error } = await supabase
    .from("bulletin_locations")
    .select("id, name, slug")
    .order("name", { ascending: true });

  if (error) {
    console.warn("Bulletin locations unavailable:", error.message);
    return [];
  }

  return (data ?? []) as LocationRow[];
}

export function locationSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function createBulletinLocation(
  name: string,
): Promise<string | null> {
  const cleanName = name.trim();
  const slug = locationSlug(cleanName);

  if (!cleanName || !slug) return "Enter a location name using letters or numbers.";

  const { error } = await supabase
    .from("bulletin_locations")
    .insert({ name: cleanName, slug });

  if (!error) return null;
  if (error.code === "23505") return "A location with that name or URL already exists.";
  return error.message;
}

/*
  Rename = the display name only. The slug is deliberately left alone: older
  TV URLs, the WordPress embed and previews carry it (?location=<slug>), and
  changing it is what made migrations 0018/0019 send staff around
  re-entering URLs. (Current TV URLs are ?screen= only; see migration 0039.)
*/
export async function renameBulletinLocation(
  id: string,
  name: string,
): Promise<string | null> {
  const cleanName = name.trim();
  if (!cleanName) return "Enter a location name.";

  const { data, error } = await supabase
    .from("bulletin_locations")
    .update({ name: cleanName })
    .eq("id", id)
    .select("id");

  if (error) {
    if (error.code === "23505") return "Another location already has that name.";
    return error.message;
  }
  // An update RLS filtered out "succeeds" with no rows (same as slides.ts).
  return data && data.length > 0
    ? null
    : "You don't have permission to rename this location, or it no longer exists.";
}

/*
  Everything that points at one location, read just before a delete so the
  manage page can say what is in the way. Any failed read fails the whole
  check: a partial answer could make a location look unused when it is not.
  The database re-checks on delete either way (migration 0038).
*/
export type LocationUsage = {
  screens: { id: string; name: string }[];
  // Includes slides in Recently deleted (hidden), which do not block a delete.
  slides: { id: string; title: string; hidden: boolean }[];
  // builtin_page_locations keys (FIXED_BULLETIN_PAGE_KEYS / servicePageKey).
  pageKeys: string[];
  // Live (unexpired) items only; RLS hides expired ones.
  lostFound: { id: string; item: string; expiresAt: string }[];
  // A lost & found slide outside Recently deleted, where items are managed.
  lostFoundSlideId: string | null;
};

type UsageSlideRow = {
  slide: { id: string; title: string | null; hidden: boolean | null } | null;
};

export async function fetchLocationUsage(
  locationId: string,
): Promise<{ usage: LocationUsage | null; error: string | null }> {
  const [screens, slides, pages, lostFound, lostFoundSlide] = await Promise.all([
    supabase.from("screens").select("id, name").eq("location_id", locationId),
    supabase
      .from("slide_locations")
      .select("slide:slides(id, title, hidden)")
      .eq("location_id", locationId),
    supabase
      .from("builtin_page_locations")
      .select("page_key")
      .eq("location_id", locationId),
    supabase
      .from("lost_found_items")
      .select("id, item, expires_at")
      .eq("location_id", locationId)
      .gt("expires_at", new Date().toISOString()),
    supabase
      .from("slides")
      .select("id")
      .eq("template", "lost-found")
      .eq("hidden", false)
      .order("position", { ascending: true })
      .limit(1),
  ]);

  const failed = [screens, slides, pages, lostFound, lostFoundSlide].find((r) => r.error);
  if (failed?.error) return { usage: null, error: failed.error.message };

  return {
    usage: {
      screens: (screens.data ?? []).map((r) => ({ id: r.id as string, name: r.name as string })),
      slides: ((slides.data ?? []) as unknown as UsageSlideRow[])
        .flatMap((r) => (r.slide ? [r.slide] : []))
        .map((s) => ({ id: s.id, title: s.title ?? "", hidden: s.hidden ?? false })),
      pageKeys: (pages.data ?? []).map((r) => r.page_key as string),
      lostFound: (lostFound.data ?? []).map((r) => ({
        id: r.id as string,
        item: (r.item as string | null) ?? "",
        expiresAt: r.expires_at as string,
      })),
      lostFoundSlideId: (lostFoundSlide.data?.[0]?.id as string | undefined) ?? null,
    },
    error: null,
  };
}

// Clears one location from one built-in page. Used only for rows left behind
// by a services page that no longer exists, which reach no screen.
export async function deleteBulletinPageLocation(
  pageKey: string,
  locationId: string,
): Promise<string | null> {
  const { error } = await supabase
    .from("builtin_page_locations")
    .delete()
    .eq("page_key", pageKey)
    .eq("location_id", locationId);
  return error ? error.message : null;
}

const IN_USE =
  "Something still uses this location. Close this, reopen Delete to see what, and try again.";

/*
  Deletes through delete_bulletin_location (migration 0038), which re-checks
  usage and clears Recently deleted slides' targeting in the same transaction.
  Until 0038 is applied the function is missing, so this falls back to the
  plain table delete; there the foreign keys still block a location that any
  slide (Recently deleted included) or page uses.
*/
export async function deleteBulletinLocation(id: string): Promise<string | null> {
  const { error: rpcError } = await supabase.rpc("delete_bulletin_location", { p_id: id });
  if (!rpcError) return null;
  if (rpcError.message.includes("location_in_use")) return IN_USE;
  // PGRST202: PostgREST has no such function. 42883: Postgres has none.
  if (rpcError.code !== "PGRST202" && rpcError.code !== "42883") return rpcError.message;

  const { error } = await supabase
    .from("bulletin_locations")
    .delete()
    .eq("id", id);

  if (!error) return null;
  if (error.code === "23503") {
    return "A slide or page still uses this location. If none is listed, it is a slide in Recently deleted: restore it, remove this location from it, then delete the slide again.";
  }
  return error.message;
}

export async function fetchBulletinLocationId(
  slug: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("bulletin_locations")
    .select("id")
    .eq("slug", slug)
    .maybeSingle();
  if (error) {
    console.warn("Bulletin location unavailable:", error.message);
    return null;
  }
  return (data?.id as string | undefined) ?? null;
}

export async function fetchBulletinPageLocations(): Promise<BulletinPageLocationMap> {
  const { data, error } = await supabase
    .from("builtin_page_locations")
    .select("page_key, location_id");
  if (error) {
    console.warn("Built-in page locations unavailable:", error.message);
    return {};
  }

  return (data ?? []).reduce<BulletinPageLocationMap>((map, row) => {
    const key = row.page_key as string;
    const locationId = row.location_id as string;
    map[key] = [...(map[key] ?? []), locationId];
    return map;
  }, {});
}

export async function setBulletinPageLocations(
  pageKey: string,
  locationIds: string[],
): Promise<string | null> {
  const desired = [...new Set(locationIds)];
  const { data, error } = await supabase
    .from("builtin_page_locations")
    .select("location_id")
    .eq("page_key", pageKey);
  if (error) return error.message;

  const current = (data ?? []).map((row) => row.location_id as string);
  const additions = desired.filter((id) => !current.includes(id));
  const removals = current.filter((id) => !desired.includes(id));

  if (additions.length > 0) {
    const { error: insertError } = await supabase
      .from("builtin_page_locations")
      .insert(additions.map((locationId) => ({ page_key: pageKey, location_id: locationId })));
    if (insertError) return insertError.message;
  }

  if (removals.length > 0) {
    const { error: deleteError } = await supabase
      .from("builtin_page_locations")
      .delete()
      .eq("page_key", pageKey)
      .in("location_id", removals);
    if (deleteError) return deleteError.message;
  }

  return null;
}

export async function deleteBulletinPageLocations(
  pageKey: string,
): Promise<string | null> {
  const { error } = await supabase
    .from("builtin_page_locations")
    .delete()
    .eq("page_key", pageKey);
  return error ? error.message : null;
}
