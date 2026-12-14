import HelpVideoPage from "@/components/manage/HelpVideoPage";

export const metadata = {
  title: "Guide Video | SMCS",
};

// An admin-only guide video, from help/videos/admin/ (see HelpVideoPage).
export default async function AdminVideoPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <HelpVideoPage slug={slug} admin />;
}
