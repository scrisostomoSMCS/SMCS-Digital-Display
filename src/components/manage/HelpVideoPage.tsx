import Link from "next/link";
import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { findHelpVideo } from "@/lib/helpDocs";
import Section from "@/components/Section";

const STAFF_ROLES = ["employee", "admin"];

/*
  One guide video, for /manage/help/videos/[slug] and
  /manage/help/videos/admin/[slug]. Same gate as /manage/help: middleware
  requires sign-in, this redirects anyone who isn't staff, and an admin video
  sends non-admins back to /manage/help. A missing file shows "Video not
  found." rather than an error page.
*/
export default async function HelpVideoPage({
  slug,
  admin,
}: {
  slug: string;
  admin: boolean;
}) {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    const path = `/manage/help/videos/${admin ? "admin/" : ""}${slug}`;
    redirect(`/login?redirectTo=${encodeURIComponent(path)}`);
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  if (!profile || !STAFF_ROLES.includes(profile.role)) redirect("/");
  if (admin && profile.role !== "admin") redirect("/manage/help");

  const video = await findHelpVideo(supabase, slug, admin);

  return (
    <div className="mx-auto max-w-[1600px] px-0 lg:px-6">
      <div className="flex justify-end px-6 pt-6">
        <Link
          href="/manage/help"
          className="inline-block rounded-full border-2 border-blue px-5 py-2 text-base font-semibold text-blue hover:bg-blue hover:text-paper"
        >
          ← Back to Help & Guides
        </Link>
      </div>

      {video ? (
        <Section id="help-video" title={video.title} wide dense>
          {/* Fits the page: full width, but never taller than most of the
              screen, so the controls stay in view. */}
          <video
            controls
            preload="metadata"
            playsInline
            src={video.url}
            className="max-h-[70vh] w-full rounded-xl bg-ink"
          >
            Your browser can&apos;t play this video.{" "}
            <a href={video.url} className="font-semibold text-blue underline">
              Download it instead
            </a>
            .
          </video>
        </Section>
      ) : (
        <Section id="help-video" wide dense>
          <p className="text-xl">Video not found.</p>
        </Section>
      )}
    </div>
  );
}
