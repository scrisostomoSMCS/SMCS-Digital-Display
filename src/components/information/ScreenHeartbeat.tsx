"use client";

import { useEffect, useRef } from "react";
import {
  HEARTBEAT_INTERVAL,
  SCREEN_ID_PATTERN,
  fetchScreenLocationSlug,
  probeContent,
  sendHeartbeat,
  type ScreenLocationLookup,
} from "@/lib/screens";
import { BUILD_VERSION } from "@/lib/buildVersion";

/*
  Invisible check-in for a wall TV running /information?screen=<id>, so staff
  can see on /manage/health which screens are alive.

  Each beat also asks which location this screen belongs to and hands the
  answer to onLocation (ScreenBulletin), which is how a screen moved on Screen
  health reaches the TV within one interval. That is the only thing this
  component reports; the check-in itself still cannot change what the bulletin
  shows. All work happens in an effect and in promise callbacks, where a
  failure can't reach the route's error boundary either; the lib functions
  never throw, and the .catch below is a second guard.

  No screen param (the WordPress embed, a browser tab) or a malformed one means
  no check-ins and no lookups at all. An id that isn't registered is ignored by
  the database, so a typo in a Yodeck URL can't create a phantom screen.

  Each check-in also reports which deploy this page's code came from, so the
  health page can show screens still running old code.
*/
export default function ScreenHeartbeat({
  screenId,
  onLocation,
}: {
  screenId?: string;
  onLocation?: (result: ScreenLocationLookup) => void;
}) {
  // Read through a ref so a new callback identity never restarts the interval.
  const onLocationRef = useRef(onLocation);
  useEffect(() => {
    onLocationRef.current = onLocation;
  }, [onLocation]);

  useEffect(() => {
    if (!screenId || !SCREEN_ID_PATTERN.test(screenId)) return;

    const beat = () => {
      probeContent()
        .then((contentOk) => sendHeartbeat(screenId, contentOk, BUILD_VERSION))
        .catch(() => {
          /* silent by design */
        });
      if (onLocationRef.current) {
        fetchScreenLocationSlug(screenId)
          .then((result) => onLocationRef.current?.(result))
          .catch(() => {
            /* silent by design */
          });
      }
    };

    beat();
    const id = setInterval(beat, HEARTBEAT_INTERVAL);
    return () => clearInterval(id);
  }, [screenId]);

  return null;
}
