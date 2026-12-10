import ScreenBulletin from "@/components/information/ScreenBulletin";
import BuildVersionWatcher from "@/components/information/BuildVersionWatcher";
import { bulletinFontClass } from "@/lib/bulletinFonts";

export const metadata = {
  title: "Digital Bulletin | SMCS",
};

/*
  Full-screen, auto-rotating informational display for wall-mounted campus
  screens. Lives outside the (site) route group so it renders without site
  chrome (like the Live Calendar). Runs unattended; has its own Back to home.

  This route is embedded as-is in an iframe (the WordPress site, Yodeck), so it
  carries no site header and never scrolls: it fills its box exactly and the
  display scales its canvas to fit. Deliberately one rendering for every
  context — a size-conditional layout here is what previously made an embedded
  bulletin fall apart into a stack of slides.

  ?screen=<id> identifies the physical TV: it checks in for health monitoring
  (ScreenHeartbeat) and, when its screen record names a location, that location
  decides what renders, ahead of ?location= (ScreenBulletin, migration 0039).
  Without it, nothing checks in and ?location= alone decides, as before.

  BuildVersionWatcher reloads the page onto newly deployed code, at a slide
  switch. Data updates on its own; code otherwise never would on an open TV.
*/
export default async function InformationPage({
  searchParams,
}: {
  searchParams: Promise<{
    location?: string | string[];
    screen?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const rawLocation = Array.isArray(params.location) ? params.location[0] : params.location;
  const location = rawLocation?.trim().toLowerCase() || undefined;
  const rawScreen = Array.isArray(params.screen) ? params.screen[0] : params.screen;
  const screen = rawScreen?.trim().toLowerCase() || undefined;

  return (
    <div
      className={`${bulletinFontClass} h-dvh w-full overflow-hidden`}
    >
      {/* Keyed on the params so a client-side change to them starts fresh
          instead of carrying over the previous URL's resolved location. */}
      <ScreenBulletin
        key={`${location ?? ""}|${screen ?? ""}`}
        locationSlug={location}
        screenId={screen}
      />
      <BuildVersionWatcher />
    </div>
  );
}
