import { createSupabaseServerClient } from "@/lib/supabase-server";
import { translateChangedFields } from "@/lib/translateInfoContent.server";
import {
  MAX_SERVICES_PER_PAGE,
  SERVICES_PAGES_CHANGED,
  stampPageUpdates,
  type InfoContent,
} from "@/lib/infoContent";

const STAFF_ROLES = ["employee", "admin"];

/*
  Saves public.info_content, auto-translating any English that changed since
  the editor's `loaded` snapshot into Spanish (see translateInfoContent.server
  for the diff/translate rules). Runs server-side, not a client Supabase call
  like the rest of the manage page, so translate-on-save (the translation call in
  translate.server.ts) only ever runs from the server, never the browser.

  Auth mirrors the manage page's role gate; RLS on info_content is still the
  real enforcement, this just returns a clean 401/403 instead of a write error.
*/
export async function POST(req: Request) {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return Response.json({ error: "Not signed in." }, { status: 401 });
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();
  if (!profile || !STAFF_ROLES.includes(profile.role)) {
    return Response.json({ error: "Not authorized." }, { status: 403 });
  }

  let body: { content?: InfoContent; loaded?: InfoContent };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!body.content || !body.loaded) {
    return Response.json({ error: "Missing content." }, { status: 400 });
  }

  const { merged, warnings } = await translateChangedFields(body.loaded, body.content);

  const normalized: InfoContent = {
    ...merged,
    services: {
      ...merged.services,
      pages: merged.services.pages.map((p) => ({
        ...p,
        services: p.services.slice(0, MAX_SERVICES_PER_PAGE),
      })),
    },
  };

  /*
    Record WHICH pages this save actually changed, diffed against the editor's
    snapshot of the last saved state. All the built-in pages share this one
    row, so the table's updated_at cannot tell them apart; the per-page stamps
    ride inside the content itself. Stamped here rather than in the browser so
    the time is the server's, not a staff laptop's.
  */
  const stamped = stampPageUpdates(
    body.loaded,
    normalized,
    new Date().toISOString(),
  );

  // The row's own updated_at is stamped by the trigger in migration 0023.
  const { error } = await supabase
    .from("info_content")
    .upsert({ id: 1, content: stamped });

  if (error) {
    // The database refused to delete a services page for good (admins only,
    // migration 0045). For staff this almost always means the editor is out
    // of date, so say that rather than the raw error.
    if (error.message === "services_page_removed") {
      return Response.json({ error: SERVICES_PAGES_CHANGED }, { status: 409 });
    }
    return Response.json({ error: error.message }, { status: 500 });
  }

  // Returning the stamped content is what makes the panels the employee just
  // saved read "Updated just now" without a refetch.
  return Response.json({ content: stamped, warnings });
}
