"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  ChevronDown,
  MapPin,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import {
  FIXED_BULLETIN_PAGE_KEYS,
  createBulletinLocation,
  deleteBulletinLocation,
  deleteBulletinPageLocation,
  fetchBulletinLocations,
  fetchBulletinPageLocations,
  fetchLocationUsage,
  locationSlug,
  renameBulletinLocation,
  servicePageKey,
  type BulletinLocation,
  type BulletinPageLocationMap,
  type LocationUsage,
} from "@/lib/bulletinLocations";
import {
  customSlideNameKey,
  fetchHiddenBuiltins,
  fetchSidebarNames,
  locationRotationIsEmpty,
  type BuiltinKey,
} from "@/lib/displaySettings";
import { fetchScreens } from "@/lib/screens";
import { fetchSlides, type Slide } from "@/lib/slides";
import {
  defaultInfoContent,
  fetchInfoContent,
  fetchInfoContentOrNull,
  type InfoContent,
} from "@/lib/infoContent";
import { inputClass } from "./editorFields";
import { usePausedPages } from "./usePausedPages";

/*
  Locations are labels for targeting: they decide which pages and slides show
  where, and group the screens. They deliberately carry no URLs here; the
  physical TVs, their URLs and their monitoring live on Screen health.

  Each location is a pill. Clicking one opens a small menu with Rename and
  Delete (large targets, no tiny × on the pill). Rename changes the display
  name only, never the slug, so no TV's URL breaks. Delete first reads what
  uses the location (fetchLocationUsage) and is blocked, with links to fix
  each item, while any slide, page, or lost & found item still uses it.
  Delete is admin-only (RLS and delete_bulletin_location, migration 0044), so
  only admins see it; employees get Rename alone.
*/

const PILL_FOCUS =
  "focus-visible:outline-4 focus-visible:outline-offset-2 focus-visible:outline-teal";
const PRIMARY_BTN = `min-h-12 border-2 border-blue bg-blue px-5 py-2 text-base font-semibold text-paper hover:bg-paper hover:text-blue disabled:opacity-50 ${PILL_FOCUS}`;
const SECONDARY_BTN = `min-h-12 border-2 border-ink/30 bg-paper px-5 py-2 text-base font-semibold text-ink hover:border-blue hover:text-blue ${PILL_FOCUS}`;

const FIXED_PAGES: { key: string; builtin: BuiltinKey; label: string; anchor: string }[] = [
  {
    key: FIXED_BULLETIN_PAGE_KEYS.newArrivals,
    builtin: "new-arrivals",
    label: "New arrivals page",
    anchor: "new-arrivals",
  },
  {
    key: FIXED_BULLETIN_PAGE_KEYS.demographic,
    builtin: "demographic",
    label: "Featured group page (currently expecting mothers)",
    anchor: "demographic",
  },
  {
    key: FIXED_BULLETIN_PAGE_KEYS.eventsToday,
    builtin: "events-today",
    label: "Events happening today",
    anchor: "events-today",
  },
];

const SERVICES_PREFIX = servicePageKey("");

// One thing that keeps a location from being deleted, and where to fix it.
type Blocker = { key: string; label: string; note: string | null; anchor: string | null };

type DeleteCheck =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      usage: LocationUsage;
      blockers: Blocker[];
      // Rows left by services pages that no longer exist; cleared on delete.
      orphanPageKeys: string[];
    };

type Menu = { id: string; mode: "menu" | "rename" | "delete" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// "A", "A and B", "A, B and C"
function listPhrase(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

const shortDay = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(iso));

/*
  Same trick as the sidebar's Edit: the hash is what tells InfoContentEditor
  and CustomSlidesEditor to open a panel, and assigning the hash already in
  the URL fires no hashchange, so clear it first (out of the back button).
*/
function openEditor(anchor: string) {
  if (window.location.hash === `#${anchor}`) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  window.location.hash = anchor;
}

export default function BulletinLocationsManager({ isAdmin = false }: { isAdmin?: boolean }) {
  const [locations, setLocations] = useState<BulletinLocation[]>([]);
  // Screens per location id; null until loaded or if the read failed, in
  // which case the pills simply leave the count off.
  const [screenCounts, setScreenCounts] = useState<Record<string, number> | null>(null);
  const [loaded, setLoaded] = useState(false);
  // Collapsed by default. Once the locations exist this panel is reference
  // material, and expanded it pushed the bulletin pages down on every visit.
  const [open, setOpen] = useState(false);

  // "+ Add location" pill, which turns into an inline form.
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // The open pill menu (one at a time) and what it is showing.
  const [menu, setMenu] = useState<Menu | null>(null);
  // Horizontal nudge (px) that keeps the popover inside the window.
  const [popoverShift, setPopoverShift] = useState(0);
  const [renameValue, setRenameValue] = useState("");
  const [menuError, setMenuError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<DeleteCheck>({ status: "loading" });

  const pillRefs = useRef(new Map<string, HTMLButtonElement>());
  const popoverRef = useRef<HTMLDivElement>(null);
  const addInputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  /*
    Everything the empty-location check reads. Held here rather than derived
    from the bulletin itself: a location in this state still shows the built-ins
    on the TV (the display's last-resort fallback puts them back), so the only
    way to see that it is misconfigured is to read the saved config directly.
  */
  const [hidden, setHidden] = useState<BuiltinKey[]>([]);
  // Paused built-in pages reach no screen, so they cannot keep one filled.
  const paused = usePausedPages("bulletin-locations-manager");
  const [pageLocations, setPageLocations] = useState<BulletinPageLocationMap>({});
  const [slides, setSlides] = useState<Slide[]>([]);
  const [content, setContent] = useState<InfoContent>(defaultInfoContent);
  const [configLoaded, setConfigLoaded] = useState(false);

  const load = useCallback(async () => {
    const [nextLocations, { screens, error: screensError }] = await Promise.all([
      fetchBulletinLocations(),
      fetchScreens(),
    ]);
    setLocations(nextLocations);
    setScreenCounts(
      screensError
        ? null
        : screens.reduce<Record<string, number>>((counts, screen) => {
            if (screen.locationId) counts[screen.locationId] = (counts[screen.locationId] ?? 0) + 1;
            return counts;
          }, {}),
    );
    setLoaded(true);
  }, []);

  const loadConfig = useCallback(async () => {
    const [nextHidden, nextPageLocations, nextSlides, nextContent] =
      await Promise.all([
        fetchHiddenBuiltins(),
        fetchBulletinPageLocations(),
        fetchSlides(), // no slug: every visible, unpaused slide, with its own targeting
        fetchInfoContent(),
      ]);
    setHidden(nextHidden);
    setPageLocations(nextPageLocations);
    setSlides(nextSlides);
    setContent(nextContent);
    setConfigLoaded(true);
  }, []);

  useEffect(() => {
    load();
    loadConfig();
    const channel = supabase
      .channel("bulletin-locations-manager")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bulletin_locations" },
        load,
      )
      // Every table the banner condition depends on, so a hide/unhide or a
      // targeting change on another part of the manage page updates it live.
      .on("postgres_changes", { event: "*", schema: "public", table: "display_settings" }, loadConfig)
      .on("postgres_changes", { event: "*", schema: "public", table: "slides" }, loadConfig)
      .on("postgres_changes", { event: "*", schema: "public", table: "slide_locations" }, loadConfig)
      .on("postgres_changes", { event: "*", schema: "public", table: "builtin_page_locations" }, loadConfig)
      .on("postgres_changes", { event: "*", schema: "public", table: "info_content" }, loadConfig)
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [load, loadConfig]);

  // The sidebar links here by hash, so open before the browser scrolls to it.
  useEffect(() => {
    const onHash = () => {
      if (location.hash === "#display-locations") setOpen(true);
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // The location the menu is open on; null if it was deleted meanwhile
  // (by this tab or another staff member), which hides the popover; the next
  // click anywhere clears the leftover state.
  const menuLocation = menu ? (locations.find((l) => l.id === menu.id) ?? null) : null;

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      const id = menu?.id;
      setMenu(null);
      setMenuError(null);
      if (restoreFocus && id) pillRefs.current.get(id)?.focus();
    },
    [menu?.id],
  );

  // Escape closes the menu (focus back on its pill); a click outside it closes
  // it without moving focus.
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu(true);
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target)) return;
      if (pillRefs.current.get(menu.id)?.contains(target)) return;
      closeMenu(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menu, closeMenu]);

  // Open the popover toward whichever side of the pill has room, so it never
  // runs off the right edge of the window.
  useLayoutEffect(() => {
    if (!menu) return;
    const pill = pillRefs.current.get(menu.id);
    const pop = popoverRef.current;
    if (!pill || !pop) return;
    const left = pill.getBoundingClientRect().left;
    const overflow = left + pop.offsetWidth - (window.innerWidth - 16);
    setPopoverShift(overflow > 0 ? -Math.min(overflow, Math.max(left - 16, 0)) : 0);
  }, [menu]);

  // Move focus into the popover whenever it opens or changes view, so it is
  // usable from the keyboard straight away.
  useEffect(() => {
    if (!menu) return;
    const pop = popoverRef.current;
    const target =
      pop?.querySelector<HTMLElement>("[data-autofocus]") ??
      pop?.querySelector<HTMLElement>("input, button, a[href]");
    target?.focus();
  }, [menu, check.status]);

  useEffect(() => {
    if (adding) addInputRef.current?.focus();
  }, [adding]);

  function toggleMenu(location: BulletinLocation) {
    setMenuError(null);
    setMenu((current) => (current?.id === location.id ? null : { id: location.id, mode: "menu" }));
  }

  function startRename(location: BulletinLocation) {
    setMenuError(null);
    setRenameValue(location.name);
    setMenu({ id: location.id, mode: "rename" });
  }

  async function saveRename(e: React.FormEvent, location: BulletinLocation) {
    e.preventDefault();
    if (renameValue.trim() === location.name) {
      closeMenu(true);
      return;
    }
    setBusy(true);
    setMenuError(null);
    const nextError = await renameBulletinLocation(location.id, renameValue);
    setBusy(false);
    if (nextError) {
      setMenuError(nextError);
      return;
    }
    await load();
    closeMenu(true);
  }

  // Reads what uses the location and sorts it into what blocks the delete and
  // what does not (screens; slides in Recently deleted).
  const runDeleteCheck = useCallback(async (location: BulletinLocation) => {
    setCheck({ status: "loading" });
    const [{ usage, error: usageError }, info, names, hiddenNow] = await Promise.all([
      fetchLocationUsage(location.id),
      fetchInfoContentOrNull(),
      fetchSidebarNames(),
      fetchHiddenBuiltins(),
    ]);
    if (!usage) {
      setCheck({
        status: "error",
        message: `Couldn't check what uses this location${usageError ? ` (${usageError})` : ""}. Try again.`,
      });
      return;
    }
    if (!info && usage.pageKeys.some((key) => key.startsWith(SERVICES_PREFIX))) {
      setCheck({
        status: "error",
        message: "Couldn't load the bulletin pages to check them. Try again.",
      });
      return;
    }

    const blockers: Blocker[] = [];
    const orphanPageKeys: string[] = [];

    for (const slide of usage.slides) {
      if (slide.hidden) continue; // Recently deleted: cleared on delete
      blockers.push({
        key: `slide:${slide.id}`,
        label: names[customSlideNameKey(slide.id)] || slide.title.trim() || "Untitled slide",
        note: "Custom slide",
        anchor: `slide-${slide.id}`,
      });
    }

    for (const key of usage.pageKeys) {
      const fixed = FIXED_PAGES.find((p) => p.key === key);
      if (fixed) {
        blockers.push({
          key,
          label: names[key] || fixed.label,
          note: hiddenNow.includes(fixed.builtin)
            ? "Bulletin page, currently in Recently deleted"
            : "Bulletin page",
          anchor: fixed.anchor,
        });
        continue;
      }
      if (key.startsWith(SERVICES_PREFIX) && info) {
        const index = info.services.pages.findIndex(
          (page) => page.id === key.slice(SERVICES_PREFIX.length),
        );
        if (index === -1) {
          orphanPageKeys.push(key); // the page is gone; its row reaches no screen
          continue;
        }
        blockers.push({
          key,
          label: names[key] || `This Week's Services — Page ${index + 1}`,
          note: hiddenNow.includes("services")
            ? "Bulletin page, currently in Recently deleted"
            : "Bulletin page",
          anchor: `services-page-${index + 1}`,
        });
        continue;
      }
      blockers.push({ key, label: "A bulletin page", note: null, anchor: null });
    }

    for (const item of usage.lostFound) {
      blockers.push({
        key: `lost-found:${item.id}`,
        label: `Lost & found: ${item.item || "item"}`,
        note: usage.lostFoundSlideId
          ? `Remove it in the Lost & found slide, or it comes down on its own ${shortDay(item.expiresAt)}`
          : `Comes down on its own ${shortDay(item.expiresAt)}. Add a Lost & found slide to remove it sooner.`,
        anchor: usage.lostFoundSlideId ? `slide-${usage.lostFoundSlideId}` : null,
      });
    }

    setCheck({ status: "ready", usage, blockers, orphanPageKeys });
  }, []);

  function startDelete(location: BulletinLocation) {
    setMenuError(null);
    setMenu({ id: location.id, mode: "delete" });
    runDeleteCheck(location);
  }

  async function confirmDelete(location: BulletinLocation) {
    if (check.status !== "ready" || check.blockers.length > 0) return;
    setBusy(true);
    setMenuError(null);
    // Leftovers from removed services pages reach no screen; clearing them
    // first changes nothing visible even if the delete below then fails.
    for (const key of check.orphanPageKeys) {
      const cleanupError = await deleteBulletinPageLocation(key, location.id);
      if (cleanupError) {
        setBusy(false);
        setMenuError(cleanupError);
        return;
      }
    }
    const nextError = await deleteBulletinLocation(location.id);
    setBusy(false);
    if (nextError) {
      setMenuError(nextError);
      return;
    }
    setMenu(null);
    await load();
    // The pill (and the menu holding focus) is gone; land somewhere sensible.
    addButtonRef.current?.focus();
  }

  async function addLocation(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setAddError(null);
    const nextError = await createBulletinLocation(newName);
    setSaving(false);
    if (nextError) {
      setAddError(nextError);
      return;
    }
    setNewName("");
    setAdding(false);
    await load();
  }

  function cancelAdd() {
    setAdding(false);
    setNewName("");
    setAddError(null);
  }

  // Suppressed until the config has actually arrived, so a slow query cannot
  // flash a red warning on a perfectly healthy location.
  const isEmpty = (location: BulletinLocation) =>
    configLoaded &&
    locationRotationIsEmpty({
      locationId: location.id,
      hidden,
      paused,
      pageLocations,
      slides,
      content,
    });
  const emptyLocations = locations.filter(isEmpty);

  function usageSummary(usage: LocationUsage, name: string): string {
    const visibleSlides = usage.slides.filter((s) => !s.hidden).length;
    const parts = [
      usage.screens.length ? plural(usage.screens.length, "screen") : null,
      visibleSlides ? plural(visibleSlides, "slide") : null,
      usage.pageKeys.length ? plural(usage.pageKeys.length, "page") : null,
      usage.lostFound.length ? plural(usage.lostFound.length, "lost & found item") : null,
    ].filter((p): p is string => p !== null);
    if (parts.length === 0) return `Nothing uses ${name}.`;
    const total =
      usage.screens.length + visibleSlides + usage.pageKeys.length + usage.lostFound.length;
    return `${listPhrase(parts)} ${total === 1 ? "uses" : "use"} ${name}.`;
  }

  function renderPopover(location: BulletinLocation) {
    const panelId = `location-menu-${location.id}`;
    return (
      <div
        ref={popoverRef}
        id={panelId}
        role="dialog"
        aria-label={`${location.name} options`}
        style={{ left: popoverShift }}
        className="absolute top-full z-30 mt-2 w-[min(32rem,calc(100vw-2rem))] border-2 border-blue bg-paper p-4 text-base shadow-lg"
      >
        {menu?.mode === "menu" && (
          <div className="grid gap-2">
            <p className="text-lg font-bold text-ink">{location.name}</p>
            <button
              type="button"
              onClick={() => startRename(location)}
              className={`flex min-h-12 items-center gap-3 border-2 border-blue px-4 py-2 text-left text-lg font-semibold text-blue hover:bg-blue hover:text-paper ${PILL_FOCUS}`}
            >
              <Pencil size={22} aria-hidden="true" />
              Rename
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => startDelete(location)}
                className={`flex min-h-12 items-center gap-3 border-2 border-ink/30 px-4 py-2 text-left text-lg font-semibold text-ink hover:border-red hover:text-red ${PILL_FOCUS}`}
              >
                <Trash2 size={22} aria-hidden="true" />
                Delete
              </button>
            )}
          </div>
        )}

        {menu?.mode === "rename" && (
          <form onSubmit={(e) => saveRename(e, location)} className="grid gap-3">
            <label className="block">
              <span className="block text-lg font-bold text-ink">Rename {location.name}</span>
              <input
                className={inputClass}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                maxLength={80}
              />
            </label>
            <p className="text-sm text-ink/70">
              Only the name changes. TVs already set up for this location keep
              working without any changes.
            </p>
            {menuError && (
              <p role="alert" className="border-l-4 border-blue bg-blue/5 px-3 py-2 font-semibold text-blue">
                {menuError}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                disabled={busy || !renameValue.trim()}
                className={PRIMARY_BTN}
              >
                {busy ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => closeMenu(true)}
                className={SECONDARY_BTN}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {menu?.mode === "delete" && (
          <div className="grid gap-3" aria-live="polite">
            {check.status === "loading" && (
              <p className="text-base text-ink/70">Checking what uses {location.name}…</p>
            )}

            {check.status === "error" && (
              <>
                <p role="alert" className="border-l-4 border-blue bg-blue/5 px-3 py-2 font-semibold text-blue">
                  {check.message}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-autofocus
                    onClick={() => runDeleteCheck(location)}
                    className={PRIMARY_BTN}
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    onClick={() => closeMenu(true)}
                    className={SECONDARY_BTN}
                  >
                    Close
                  </button>
                </div>
              </>
            )}

            {check.status === "ready" && check.blockers.length > 0 && (
              <>
                <p className="text-lg font-bold text-ink">
                  {location.name} can&rsquo;t be deleted yet
                </p>
                <p>
                  {usageSummary(check.usage, location.name)} Remove {location.name} from
                  each item below (for lost &amp; found, remove the item), then
                  try again.
                </p>
                <ul className="grid max-h-72 gap-2 overflow-y-auto">
                  {check.blockers.map((b) => {
                    const anchor = b.anchor;
                    return (
                    <li key={b.key}>
                      {anchor ? (
                        <a
                          href={`#${anchor}`}
                          data-autofocus={b === check.blockers[0] ? true : undefined}
                          onClick={(e) => {
                            e.preventDefault();
                            closeMenu(false);
                            openEditor(anchor);
                          }}
                          className={`flex min-h-12 items-center justify-between gap-3 border-2 border-placeholder px-3 py-2 hover:border-blue hover:bg-blue/5 ${PILL_FOCUS}`}
                        >
                          <span className="min-w-0">
                            <span className="block font-semibold text-blue underline">{b.label}</span>
                            {b.note && <span className="block text-sm text-ink/70">{b.note}</span>}
                          </span>
                          <ArrowRight size={20} className="shrink-0 text-blue" aria-hidden="true" />
                        </a>
                      ) : (
                        <div className="border-2 border-placeholder px-3 py-2">
                          <span className="block font-semibold">{b.label}</span>
                          {b.note && <span className="block text-sm text-ink/70">{b.note}</span>}
                        </div>
                      )}
                    </li>
                    );
                  })}
                </ul>
                {check.usage.screens.length > 0 && (
                  <p className="text-sm text-ink/70">
                    Screens don&rsquo;t block a delete. They become &ldquo;No location&rdquo;.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => runDeleteCheck(location)}
                    className={PRIMARY_BTN}
                  >
                    Check again
                  </button>
                  <button
                    type="button"
                    onClick={() => closeMenu(true)}
                    className={SECONDARY_BTN}
                  >
                    Close
                  </button>
                </div>
              </>
            )}

            {check.status === "ready" && check.blockers.length === 0 && (
              <>
                <p className="text-lg font-bold text-ink">Delete {location.name}?</p>
                <p>{usageSummary(check.usage, location.name)}</p>
                {check.usage.screens.length > 0 && (
                  <p>
                    {listPhrase(check.usage.screens.map((s) => s.name))}{" "}
                    {check.usage.screens.length === 1 ? "will become" : "will each become"}{" "}
                    &ldquo;No location&rdquo; and show only All locations content
                    until {check.usage.screens.length === 1 ? "it is" : "they are"} given a
                    new location on Screen health.
                  </p>
                )}
                {check.usage.slides.some((s) => s.hidden) && (
                  <p className="text-sm text-ink/70">
                    {plural(check.usage.slides.filter((s) => s.hidden).length, "slide")} in
                    Recently deleted will lose this location too.
                  </p>
                )}
                {menuError && (
                  <p role="alert" className="border-l-4 border-blue bg-blue/5 px-3 py-2 font-semibold text-blue">
                    {menuError}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => confirmDelete(location)}
                    disabled={busy}
                    className={`flex min-h-12 items-center gap-2 border-2 border-red bg-red px-5 py-2 font-semibold text-paper hover:bg-paper hover:text-red disabled:opacity-50 ${PILL_FOCUS}`}
                  >
                    <Trash2 size={20} aria-hidden="true" />
                    {busy ? "Deleting…" : "Delete location"}
                  </button>
                  <button
                    type="button"
                    data-autofocus
                    onClick={() => closeMenu(true)}
                    className={SECONDARY_BTN}
                  >
                    Cancel
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      id="display-locations"
      className="scroll-mt-8 border-2 border-placeholder"
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-start gap-3 px-4 pt-4 pb-2 text-left hover:bg-ink/5 lg:px-6 lg:pt-6"
      >
        <span aria-hidden="true" className="mt-1 w-4 shrink-0 text-lg text-ink/50">
          {open ? "▾" : "▸"}
        </span>
        <Building2 className="mt-1 shrink-0 text-teal" size={30} aria-hidden="true" />
        <h3 className="text-2xl font-bold text-blue">
          Display locations
          {!open && loaded && (
            <span className="ml-3 text-base font-semibold text-ink/50">
              {locations.length === 0
                ? "None yet"
                : plural(locations.length, "location")}
            </span>
          )}
        </h3>
      </button>
      {/* Outside the toggle button, because it holds a link. Indented to line
          up with the heading (arrow + gap + icon + gap). */}
      <p className="max-w-3xl pr-4 pb-4 pl-[calc(1rem+1rem+0.75rem+30px+0.75rem)] text-base text-ink/70 lg:pr-6 lg:pb-6 lg:pl-[calc(1.5rem+1rem+0.75rem+30px+0.75rem)]">
        Locations group your screens and decide where pages and slides appear.
        To set up a wall TV, go to{" "}
        <Link href="/manage/health" className="font-semibold text-blue underline hover:text-teal">
          Screen health
        </Link>
        .
      </p>

      {open && (
        <div className="px-4 pb-4 lg:px-6 lg:pb-6">
          {loaded && locations.length === 0 && (
            <p className="mb-4 text-base text-ink/60">
              No locations yet. Every screen shows all pages and slides until you add one.
            </p>
          )}

          <ul className="flex flex-wrap items-start gap-3" aria-label="Locations">
            {locations.map((location) => {
              const selected = menu?.id === location.id && menuLocation !== null;
              const count = screenCounts ? (screenCounts[location.id] ?? 0) : null;
              const empty = isEmpty(location);
              return (
                <li key={location.id} className="relative">
                  <button
                    type="button"
                    ref={(el) => {
                      if (el) pillRefs.current.set(location.id, el);
                      else pillRefs.current.delete(location.id);
                    }}
                    onClick={() => toggleMenu(location)}
                    aria-expanded={selected}
                    aria-controls={selected ? `location-menu-${location.id}` : undefined}
                    aria-haspopup="dialog"
                    className={`flex min-h-12 items-center gap-2 rounded-full border-2 px-5 py-2 text-lg font-semibold ${PILL_FOCUS} ${
                      selected
                        ? "border-blue bg-blue text-paper"
                        : empty
                          ? "border-red bg-paper text-ink hover:bg-red/5"
                          : "border-blue/40 bg-paper text-ink hover:border-blue hover:bg-blue/5"
                    }`}
                  >
                    {empty ? (
                      <AlertTriangle
                        size={20}
                        className={selected ? "text-paper" : "text-red"}
                        role="img"
                        aria-label="Showing default information"
                      />
                    ) : (
                      <MapPin
                        size={20}
                        className={selected ? "text-paper" : "text-teal"}
                        aria-hidden="true"
                      />
                    )}
                    <span>{location.name}</span>
                    {count !== null && (
                      <span className={`font-normal ${selected ? "text-paper/90" : "text-ink/60"}`}>
                        · {plural(count, "screen")}
                      </span>
                    )}
                    <ChevronDown
                      size={20}
                      className={`transition-transform ${selected ? "rotate-180" : ""}`}
                      aria-hidden="true"
                    />
                  </button>
                  {selected && renderPopover(location)}
                </li>
              );
            })}

            <li>
              {adding ? (
                <form
                  onSubmit={addLocation}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") cancelAdd();
                  }}
                  className="flex flex-wrap items-center gap-2 rounded-full border-2 border-blue bg-blue/5 py-1 pr-1 pl-4"
                >
                  <label className="sr-only" htmlFor="new-location-name">
                    New location name
                  </label>
                  <input
                    id="new-location-name"
                    ref={addInputRef}
                    className="min-h-11 w-56 max-w-full rounded-full border-2 border-ink/30 bg-paper px-4 text-lg focus:border-blue focus:outline-none"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Dining Room"
                    maxLength={80}
                  />
                  <button
                    type="submit"
                    disabled={saving || !locationSlug(newName)}
                    className={`min-h-11 rounded-full border-2 border-blue bg-blue px-5 text-base font-semibold text-paper hover:bg-paper hover:text-blue disabled:opacity-50 ${PILL_FOCUS}`}
                  >
                    {saving ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    onClick={cancelAdd}
                    className={`min-h-11 rounded-full border-2 border-ink/30 bg-paper px-5 text-base font-semibold text-ink hover:border-blue hover:text-blue ${PILL_FOCUS}`}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  ref={addButtonRef}
                  onClick={() => {
                    setMenu(null);
                    setAdding(true);
                  }}
                  className={`flex min-h-12 items-center gap-2 rounded-full border-2 border-dashed border-blue px-5 py-2 text-lg font-semibold text-blue hover:bg-blue hover:text-paper ${PILL_FOCUS}`}
                >
                  <Plus size={20} aria-hidden="true" />
                  Add location
                </button>
              )}
            </li>
          </ul>

          {addError && (
            <p role="alert" className="mt-3 border-l-4 border-blue bg-blue/5 px-3 py-2 text-base font-semibold text-blue">
              {addError}
            </p>
          )}

          {emptyLocations.length > 0 && (
            <p
              role="alert"
              className="mt-4 flex max-w-3xl items-start gap-2 border-2 border-red bg-red/5 px-3 py-2 text-base font-semibold text-red"
            >
              <AlertTriangle size={20} className="mt-1 shrink-0" aria-hidden="true" />
              <span>
                {listPhrase(emptyLocations.map((l) => l.name))}{" "}
                {emptyLocations.length === 1 ? "is" : "are"} showing default
                information. None of {emptyLocations.length === 1 ? "its" : "their"}{" "}
                own slides or pages are set to appear there. Add a slide, or
                restore a page under &ldquo;Recently deleted&rdquo;.
              </span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
