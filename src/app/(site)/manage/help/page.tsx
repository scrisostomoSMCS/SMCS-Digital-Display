import Link from "next/link";
import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import Section from "@/components/Section";

export const metadata = {
  title: "Help & Guides | SMCS",
};

const STAFF_ROLES = ["employee", "admin"];

/*
  Help & Guides for staff using /manage. Same gate as /manage: middleware
  requires sign-in, and this redirects anyone who isn't staff. The sidebar and
  nav bar come from manage/layout.tsx.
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
        <p className="max-w-3xl text-lg">Guides and videos are coming soon.</p>
      </Section>
    </div>
  );
}
