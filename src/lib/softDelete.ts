import { supabase } from "./supabase";
import { pacificToUtc } from "./auditLogs";

/*
  The admin "Restore all" for Recently deleted, through the
  restore_soft_deleted RPC (migrations 0044 and 0045): custom slides, calendar
  events and services pages. The same RPC counts (preview)
  and restores, with the same filters, so the number shown in the confirm
  step is exactly what a restore brings back. Admin-only in the database;
  for anyone else the call fails.

  Restoring one item at a time stays in slides.ts (setSlideHidden),
  manageEvents.ts (restoreEvent) and infoContent.ts (restoreServicePage).
*/

export type RestoreAllFilters = {
  deletedBy: string | null; // profiles.id, or null for anyone
  // Pacific calendar day "YYYY-MM-DD" and optional "HH:MM"; null for any time.
  sinceDay: string | null;
  sinceTime: string | null;
};

export const NO_RESTORE_FILTERS: RestoreAllFilters = {
  deletedBy: null,
  sinceDay: null,
  sinceTime: null,
};

export type RestoreCounts = { slides: number; events: number; servicesPages: number };

async function callRestore(
  filters: RestoreAllFilters,
  preview: boolean,
): Promise<{ counts: RestoreCounts | null; error: string | null }> {
  const { data, error } = await supabase.rpc("restore_soft_deleted", {
    p_deleted_by: filters.deletedBy,
    p_since: filters.sinceDay
      ? pacificToUtc(filters.sinceDay, filters.sinceTime || "00:00")
      : null,
    p_preview: preview,
  });
  if (error) return { counts: null, error: error.message };
  const rows = (data ?? []) as { kind: string; n: number }[];
  const count = (kind: string) => rows.find((r) => r.kind === kind)?.n ?? 0;
  return {
    counts: {
      slides: count("slides"),
      events: count("events"),
      servicesPages: count("services_pages"), // 0 before migration 0045
    },
    error: null,
  };
}

// What a restore with these filters would bring back. Writes nothing.
export const previewRestoreAll = (filters: RestoreAllFilters) => callRestore(filters, true);

// Restores, in one transaction. Each restored item is logged under the admin.
export const restoreAll = (filters: RestoreAllFilters) => callRestore(filters, false);

// "2 slides and 1 event", "1 slide, 2 events and 1 services page", "nothing".
export function describeCounts({ slides, events, servicesPages }: RestoreCounts): string {
  const parts = [
    slides > 0 ? `${slides} slide${slides === 1 ? "" : "s"}` : null,
    events > 0 ? `${events} event${events === 1 ? "" : "s"}` : null,
    servicesPages > 0
      ? `${servicesPages} services page${servicesPages === 1 ? "" : "s"}`
      : null,
  ].filter((p): p is string => p !== null);
  if (parts.length === 0) return "nothing";
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
