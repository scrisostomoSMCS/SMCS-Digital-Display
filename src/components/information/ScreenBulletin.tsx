"use client";

import { useCallback, useEffect, useState } from "react";
import InformationDisplay from "./InformationDisplay";
import ScreenHeartbeat from "./ScreenHeartbeat";
import { SCREEN_ID_PATTERN, type ScreenLocationLookup } from "@/lib/screens";

/*
  Decides which location's rotation /information shows, then hands it to
  InformationDisplay. Exists only so the heartbeat's location answer can reach
  the display; both children are otherwise unchanged.

  Resolution order:
    1. ?screen=<id> whose screen record names a location: that location. The
       record wins over ?location=, so moving a screen on Screen health (or
       deleting its location) reaches the TV without touching Yodeck.
    2. Otherwise (no screen param, a screen that isn't registered or has no
       location, or a failed lookup): ?location=, exactly as before.
    3. Neither: no slug, i.e. "All locations" content only.

  The lookup rides on ScreenHeartbeat's existing 5-minute check-in; there is no
  separate poll. A changed answer changes InformationDisplay's locationSlug,
  which reloads content the same way a different ?location= always has. A
  failed lookup after the first keeps the location already showing (last known
  good) rather than flipping the TV to the URL's location on a network blip.
*/

// How long a TV with ?screen= waits for its first answer before showing the
// ?location= fallback, so a slow or hanging call can never leave it blank.
const FIRST_LOOKUP_TIMEOUT = 8000;

export default function ScreenBulletin({
  locationSlug,
  screenId,
}: {
  locationSlug?: string;
  screenId?: string;
}) {
  const watching = Boolean(screenId && SCREEN_ID_PATTERN.test(screenId));
  const [slug, setSlug] = useState<string | undefined>(locationSlug);
  // A TV with a screen id waits for the first lookup, so a short ?screen= URL
  // doesn't flash "All locations" content before switching to its own.
  const [ready, setReady] = useState(!watching);

  const onLocation = useCallback(
    (result: ScreenLocationLookup) => {
      if (result.ok) setSlug(result.slug ?? locationSlug);
      setReady(true);
    },
    [locationSlug],
  );

  useEffect(() => {
    if (!watching) return;
    const timer = setTimeout(() => setReady(true), FIRST_LOOKUP_TIMEOUT);
    return () => clearTimeout(timer);
  }, [watching]);

  return (
    <>
      {/* Same blank paper stage InformationDisplay draws while it has no pages. */}
      {ready ? <InformationDisplay locationSlug={slug} /> : <div className="h-full w-full bg-paper" />}
      <ScreenHeartbeat screenId={screenId} onLocation={watching ? onLocation : undefined} />
    </>
  );
}
