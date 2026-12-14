import HelpVideoPage from "@/components/manage/HelpVideoPage";

export const metadata = {
  title: "Guide Video | SMCS",
};

// A guide video for all staff, from help/videos/ (see HelpVideoPage).
export default async function StaffVideoPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <HelpVideoPage slug={slug} admin={false} />;
}
