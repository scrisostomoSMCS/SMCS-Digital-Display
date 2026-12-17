"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { fetchAllUsers } from "@/lib/adminUsers";
import { SLIDES_CHANGED_EVENT } from "@/lib/slides";
import { EVENTS_CHANGED_EVENT } from "@/lib/manageEvents";
import {
  NO_RESTORE_FILTERS,
  describeCounts,
  previewRestoreAll,
  restoreAll,
  type RestoreAllFilters,
  type RestoreCounts,
} from "@/lib/softDelete";

/*
  Admin-only "Restore all" for Recently deleted: every deleted custom slide,
  calendar event and services page, or only those one person deleted and/or
  deleted since a Pacific date and time. The count shown is a preview from the same database
  function and filters as the restore itself (lib/softDelete), and nothing is
  restored until the admin confirms that number.

  The other built-in pages are not included; they keep their own Restore in
  the list. Restored services pages reach the sidebar and the editor through
  the info_content realtime subscriptions they already have.

  Rendered into document.body: the sidebar clips its own contents, and this
  has to sit over the whole page.
*/

type Step = "filters" | "confirm" | "done";

const inputClass =
  "mt-1 w-full border-2 border-ink/30 px-3 py-2 text-base focus:border-blue focus:outline-none";

export default function RestoreAllDialog({
  deleterIds,
  onClose,
}: {
  // profiles.id of everyone who deleted something now in Recently deleted.
  deleterIds: string[];
  onClose: () => void;
}) {
  const [filters, setFilters] = useState<RestoreAllFilters>(NO_RESTORE_FILTERS);
  const [names, setNames] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<RestoreCounts | null>(null);
  const [previewing, setPreviewing] = useState(true);
  const [step, setStep] = useState<Step>("filters");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restored, setRestored] = useState<RestoreCounts | null>(null);

  // Names for the "Deleted by" list. Admins can list every user (0012).
  useEffect(() => {
    fetchAllUsers().then((users) =>
      setNames(
        Object.fromEntries(
          users.map((u) => [u.id, u.full_name?.trim() || u.email || "Unknown user"]),
        ),
      ),
    );
  }, []);

  // Re-count whenever the filters change. A slower, older answer never
  // replaces a newer one.
  useEffect(() => {
    let current = true;
    setPreviewing(true);
    setError(null);
    previewRestoreAll(filters).then(({ counts, error: previewError }) => {
      if (!current) return;
      setPreview(counts);
      setError(previewError);
      setPreviewing(false);
    });
    return () => {
      current = false;
    };
  }, [filters]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const set = <K extends keyof RestoreAllFilters>(k: K, v: RestoreAllFilters[K]) => {
    setStep("filters");
    // Clearing the date clears the time too, rather than leaving it greyed out.
    setFilters((f) => ({
      ...f,
      [k]: v,
      ...(k === "sinceDay" && !v ? { sinceTime: null } : {}),
    }));
  };

  const total = preview ? preview.slides + preview.events + preview.servicesPages : 0;
  const filtered = filters.deletedBy !== null || filters.sinceDay !== null;
  const deleters = deleterIds
    .map((id) => ({ id, name: names[id] ?? "Unknown user" }))
    .sort((a, b) => a.name.localeCompare(b.name));

  async function confirmRestore() {
    setBusy(true);
    setError(null);
    const { counts, error: restoreError } = await restoreAll(filters);
    setBusy(false);
    if (restoreError || !counts) {
      setError(restoreError ?? "Nothing was restored.");
      setStep("filters");
      return;
    }
    setRestored(counts);
    setStep("done");
    // The sidebar, slide editor and calendar reload without waiting for realtime.
    window.dispatchEvent(new Event(SLIDES_CHANGED_EVENT));
    window.dispatchEvent(new Event(EVENTS_CHANGED_EVENT));
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-3 lg:p-4"
      onClick={() => !busy && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label="Restore all from Recently deleted"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[calc(100dvh-1.5rem)] w-full max-w-lg overflow-y-auto border-4 border-blue bg-paper p-4 text-ink lg:p-6"
      >
        <h2 className="text-2xl font-bold text-blue">Restore all</h2>
        <span className="mt-2 block h-1 w-16 bg-teal" />

        {step === "done" && restored ? (
          <>
            <p role="status" className="mt-4 text-lg">
              Restored {describeCounts(restored)}. They are back on the manage
              page and the screens.
            </p>
            <div className="mt-6">
              <button
                type="button"
                onClick={onClose}
                autoFocus
                className="border-2 border-blue bg-blue px-5 py-2 text-base font-semibold text-paper hover:bg-paper hover:text-blue"
              >
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="mt-4 text-base text-ink/80">
              Brings back deleted custom slides, calendar events and services
              pages. The other built-in pages keep their own Restore in the
              list.
            </p>

            <label className="mt-4 block text-base font-semibold">
              Deleted by
              <select
                className={inputClass}
                value={filters.deletedBy ?? ""}
                onChange={(e) => set("deletedBy", e.target.value || null)}
              >
                <option value="">Anyone</option>
                {deleters.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>

            <fieldset className="mt-3">
              <legend className="text-base font-semibold">Deleted since (Pacific time)</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm font-semibold">
                  Date
                  <input
                    type="date"
                    className={inputClass}
                    value={filters.sinceDay ?? ""}
                    onChange={(e) => set("sinceDay", e.target.value || null)}
                  />
                </label>
                <label className="block text-sm font-semibold">
                  Time (optional)
                  <input
                    type="time"
                    className={inputClass}
                    value={filters.sinceTime ?? ""}
                    disabled={!filters.sinceDay}
                    onChange={(e) => set("sinceTime", e.target.value || null)}
                  />
                </label>
              </div>
              <p className="mt-1 text-sm text-ink/60">
                Leave the date empty for any time. Without a time it starts at
                midnight.
              </p>
            </fieldset>

            {filtered && (
              <p className="mt-3 text-sm text-ink/60">
                Slides deleted before this feature was added have no record of
                who deleted them or when, so a filter leaves them out. Restore
                them with no filters, or one at a time.
              </p>
            )}

            <p role="status" className="mt-4 border-l-4 border-blue pl-3 text-base font-semibold">
              {previewing
                ? "Counting…"
                : preview
                  ? total > 0
                    ? `Will restore ${describeCounts(preview)}.`
                    : "Nothing in Recently deleted matches."
                  : "Couldn't count what would be restored."}
            </p>

            {error && (
              <p role="alert" className="mt-3 border-l-4 border-blue pl-3 text-base">
                {error}
              </p>
            )}

            {step === "confirm" && preview && (
              <p className="mt-4 text-base">
                Restore {describeCounts(preview)}? They go back on the screens
                right away.
              </p>
            )}

            <div className="mt-6 flex flex-wrap gap-3">
              {step === "confirm" ? (
                <>
                  <button
                    type="button"
                    onClick={confirmRestore}
                    disabled={busy || previewing || total === 0}
                    autoFocus
                    className="border-2 border-blue bg-blue px-5 py-2 text-base font-semibold text-paper hover:bg-paper hover:text-blue disabled:opacity-60"
                  >
                    {busy ? "Restoring…" : "Yes, restore"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setStep("filters")}
                    disabled={busy}
                    className="border-2 border-ink/30 px-5 py-2 text-base font-semibold hover:border-ink disabled:opacity-60"
                  >
                    Back
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setStep("confirm")}
                    disabled={previewing || total === 0}
                    className="border-2 border-blue bg-blue px-5 py-2 text-base font-semibold text-paper hover:bg-paper hover:text-blue disabled:opacity-60"
                  >
                    Restore…
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="border-2 border-ink/30 px-5 py-2 text-base font-semibold hover:border-ink"
                  >
                    Cancel
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
