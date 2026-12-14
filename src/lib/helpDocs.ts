import type { SupabaseClient } from "@supabase/supabase-js";

/*
  Staff help content in the "help" Storage bucket (migration 0042), shown on
  /manage/help:
    docs/           PDFs
    videos/         MP4 guide videos for all staff
    videos/admin/   MP4 guide videos listed for admins only

  Listing is staff-only in RLS, so pass a client that carries the signed-in
  user (createSupabaseServerClient on the server). The files themselves are
  public, so each link is a plain public URL. Admin videos are hidden from
  non-admins on the page, not locked: anyone with the URL can play them.
*/

const HELP_BUCKET = "help";
const DOCS_FOLDER = "docs";
const VIDEOS_FOLDER = "videos";
const ADMIN_VIDEOS_FOLDER = "videos/admin";

export type HelpDoc = {
  title: string;
  url: string;
};

export type HelpVideo = {
  title: string;
  slug: string;
  admin: boolean;
  // The watch page on this site.
  href: string;
  // The file itself, for the player.
  url: string;
};

// Kept lowercase in titles unless they are the first word.
const SMALL_WORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "and",
  "or",
  "for",
  "on",
  "in",
  "at",
  "with",
]);

/*
  A title from a filename: "02-how-to-set-up-a-new-screen.mp4" →
  "How to Set Up a New Screen" (with `stripNumber`, which videos use to drop
  their ordering prefix). Other words keep any capitals they already have.
*/
export function helpTitle(filename: string, { stripNumber = false } = {}): string {
  const base = filename.replace(/\.(pdf|mp4)$/i, "");
  const name = stripNumber ? base.replace(/^\d+[-_\s]*/, "") || base : base;
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word, i) => {
      const lower = word.toLowerCase();
      if (i > 0 && SMALL_WORDS.has(lower)) return lower;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function publicUrl(supabase: SupabaseClient, path: string): string {
  return supabase.storage.from(HELP_BUCKET).getPublicUrl(path).data.publicUrl;
}

// The names of the files in one folder that match `ext`, in filename order
// with numbers compared as numbers ("2-" before "10-"). Empty on any error.
async function listFiles(
  supabase: SupabaseClient,
  folder: string,
  ext: RegExp,
): Promise<string[]> {
  const { data, error } = await supabase.storage
    .from(HELP_BUCKET)
    .list(folder, { limit: 1000 });
  if (error || !data) {
    if (error) console.error(`Help files in ${folder}/ failed to load:`, error.message);
    return [];
  }
  return data
    .map((file) => file.name)
    .filter((name) => ext.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// The PDFs in docs/, sorted by title. Empty if there are none or the list
// can't be read, so the page never shows an error.
export async function listHelpDocs(supabase: SupabaseClient): Promise<HelpDoc[]> {
  const names = await listFiles(supabase, DOCS_FOLDER, /\.pdf$/i);
  return names
    .map((name) => ({
      title: helpTitle(name),
      url: publicUrl(supabase, `${DOCS_FOLDER}/${name}`),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

function toVideo(supabase: SupabaseClient, filename: string, admin: boolean): HelpVideo {
  const slug = filename.replace(/\.mp4$/i, "");
  const folder = admin ? ADMIN_VIDEOS_FOLDER : VIDEOS_FOLDER;
  return {
    title: helpTitle(filename, { stripNumber: true }),
    slug,
    admin,
    href: `/manage/help/${folder}/${encodeURIComponent(slug)}`,
    url: publicUrl(supabase, `${folder}/${filename}`),
  };
}

// The guide videos in filename order: everyone's first, then (for admins)
// the admin-only ones. Empty if there are none or the list can't be read.
export async function listHelpVideos(
  supabase: SupabaseClient,
  { includeAdmin }: { includeAdmin: boolean },
): Promise<HelpVideo[]> {
  const [staff, admin] = await Promise.all([
    listFiles(supabase, VIDEOS_FOLDER, /\.mp4$/i),
    includeAdmin ? listFiles(supabase, ADMIN_VIDEOS_FOLDER, /\.mp4$/i) : [],
  ]);
  return [
    ...staff.map((name) => toVideo(supabase, name, false)),
    ...admin.map((name) => toVideo(supabase, name, true)),
  ];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/*
  One video, by the slug in its watch page's URL. Looked up in the folder's
  listing rather than trusted as a path, so a missing file (or a slug that
  tries to reach outside the folder) is simply not found.
*/
export async function findHelpVideo(
  supabase: SupabaseClient,
  slug: string,
  admin: boolean,
): Promise<HelpVideo | null> {
  const wanted = new Set([slug, safeDecode(slug)]);
  const names = await listFiles(
    supabase,
    admin ? ADMIN_VIDEOS_FOLDER : VIDEOS_FOLDER,
    /\.mp4$/i,
  );
  const match = names.find((name) => wanted.has(name.replace(/\.mp4$/i, "")));
  return match ? toVideo(supabase, match, admin) : null;
}
