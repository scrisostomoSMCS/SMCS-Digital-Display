import Link from "next/link";
import { redirect } from "next/navigation";
import { FilePdfIcon, VideoIcon } from "@phosphor-icons/react/ssr";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { listHelpDocs, listHelpVideos } from "@/lib/helpDocs";
import Section from "@/components/Section";

export const metadata = {
  title: "Help & Guides | SMCS",
};

const STAFF_ROLES = ["employee", "admin"];

// Every link in both lists: large, underlined, with its icon beside it.
const itemLinkClass =
  "inline-flex items-center gap-3 rounded text-xl font-semibold text-blue underline hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue";

/*
  Help & Guides for staff using /manage. Same gate as /manage: middleware
  requires sign-in, and this redirects anyone who isn't staff. The sidebar and
  nav bar come from manage/layout.tsx. Videos and documents live in the "help"
  Storage bucket (see lib/helpDocs). Videos open a watch page under
  /manage/help/videos; admin-only videos are listed for admins only.
*/
export default async function HelpPage() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login?redirectTo=/manage/help");

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  if (!profile || !STAFF_ROLES.includes(profile.role)) redirect("/");

  const [videos, docs] = await Promise.all([
    listHelpVideos(supabase, { includeAdmin: profile.role === "admin" }),
    listHelpDocs(supabase),
  ]);

  return (
    <div className="mx-auto max-w-[1600px] px-0 lg:px-6">
      <div className="flex justify-end px-6 pt-6">
        <Link
          href="/manage"
          className="inline-block rounded-full border-2 border-blue px-5 py-2 text-base font-semibold text-blue hover:bg-blue hover:text-paper"
        >
          ← Back to Manage
        </Link>
      </div>

      <Section id="help" title="Help & Guides" wide dense>
        {/* Side by side from lg; stacked below it, videos first. */}
        <div className="grid gap-10 lg:grid-cols-2">
          <div>
            <h3 className="text-2xl font-bold text-blue">Guide Videos</h3>
            {videos.length === 0 ? (
              <p className="mt-4 text-xl">No videos yet.</p>
            ) : (
              <ul className="mt-4 space-y-4">
                {videos.map((video) => (
                  <li key={video.href} className="flex flex-wrap items-center gap-3">
                    <Link href={video.href} className={itemLinkClass}>
                      <VideoIcon size={28} aria-hidden="true" className="shrink-0" />
                      <span>{video.title}</span>
                    </Link>
                    {video.admin && (
                      <span className="rounded-full border border-blue px-2.5 py-0.5 text-sm font-semibold text-blue">
                        Admins only
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="text-2xl font-bold text-blue">Documents</h3>
            {docs.length === 0 ? (
              <p className="mt-4 text-xl">No documents yet.</p>
            ) : (
              <ul className="mt-4 space-y-4">
                {docs.map((doc) => (
                  <li key={doc.url}>
                    <a
                      href={doc.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={itemLinkClass}
                    >
                      <FilePdfIcon size={28} aria-hidden="true" className="shrink-0" />
                      <span>
                        {doc.title}
                        <span className="sr-only"> (opens in a new tab)</span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}
