// Shared plumbing for the automation jobs (bed-counts.ts, weekly-menu.ts):
// Pacific time, env, the run log, notifications, sender trust, and the
// once-a-day error email. Standalone like the jobs: no Next.js or "@/"
// imports, runs under Node's native type stripping.
//
// Logs message ids and statuses only. Never logs secrets, subjects, senders,
// or bodies.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  getGraphToken,
  getInternetMessageHeaders,
  sendMail,
  type GraphMessage,
  type MessageHeader,
  type OutgoingAttachment,
} from "./graph.ts";

export const TZ = "America/Los_Angeles";
export const REPLY_OR_FORWARD = /^\s*(re|fw|fwd)\s*:/i;

export const makeLog = (prefix: string) => (line: string) => console.log(`[${prefix}] ${line}`);

// ---------------------------------------------------------------------------
// Pacific time

export function pacificParts(at: Date) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    wallIso: `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`,
  };
}

// The UTC instant of 00:00 Pacific on `date` (YYYY-MM-DD). Converges in two
// steps, using the offset in effect at midnight itself, so DST-switch days are
// right.
export function pacificMidnightUtc(date: string): Date {
  const target = Date.parse(`${date}T00:00:00Z`);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    guess += target - Date.parse(pacificParts(new Date(guess)).wallIso);
  }
  return new Date(guess);
}

// ISO weekday of a plain calendar date (YYYY-MM-DD): 1 = Monday ... 7 = Sunday.
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

// Plain calendar date arithmetic on YYYY-MM-DD, no time zone involved.
export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

// The Monday of the week (Monday-Sunday) containing `date`.
export function mondayOf(date: string): string {
  return addDays(date, 1 - isoWeekday(date));
}

// ---------------------------------------------------------------------------
// Env

export type Env = {
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  mailbox?: string;
  supabaseUrl?: string;
  serviceRoleKey?: string;
  domains: string[];
  notifyTo: string[];
  shadow: boolean;
  missing: string[];
};

// `shadowVar`: the env var whose value must be exactly "false" to go live
// (bed counts: SHADOW_MODE; weekly menu: MENU_SHADOW_MODE).
export function readEnv(shadowVar: string): Env {
  const get = (k: string) => process.env[k]?.trim() || undefined;
  const list = (k: string) =>
    (get(k) ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  const env: Env = {
    tenantId: get("AZURE_TENANT_ID"),
    clientId: get("AZURE_CLIENT_ID"),
    clientSecret: get("AZURE_CLIENT_SECRET"),
    mailbox: get("GRAPH_MAILBOX"),
    supabaseUrl: get("SUPABASE_URL"),
    serviceRoleKey: get("SUPABASE_SERVICE_ROLE_KEY"),
    domains: list("BED_SENDER_DOMAINS").map((d) => d.replace(/^@+/, "")).filter(Boolean),
    notifyTo: list("NOTIFY_EMAILS"),
    shadow: process.env[shadowVar] !== "false",
    missing: [],
  };
  const required: [string, unknown][] = [
    ["AZURE_TENANT_ID", env.tenantId],
    ["AZURE_CLIENT_ID", env.clientId],
    ["AZURE_CLIENT_SECRET", env.clientSecret],
    ["GRAPH_MAILBOX", env.mailbox],
    ["SUPABASE_URL", env.supabaseUrl],
    ["SUPABASE_SERVICE_ROLE_KEY", env.serviceRoleKey],
    ["BED_SENDER_DOMAINS", env.domains.length ? true : undefined],
    ["NOTIFY_EMAILS", env.notifyTo.length ? true : undefined],
  ];
  env.missing = required.filter(([, v]) => v === undefined).map(([k]) => k);
  return env;
}

// Service-role client, or undefined when its env is missing (the error path
// then logs instead of recording).
export function serviceClient(env: Env): SupabaseClient | undefined {
  if (!env.supabaseUrl || !env.serviceRoleKey) return undefined;
  return createClient(env.supabaseUrl, env.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

// ---------------------------------------------------------------------------
// Shared context: whatever is available, so the error path can still record
// and notify when only part of the setup succeeded.

export type Job = {
  name: string; // automation_runs.job
  subject: string; // notification subject: "[Bulletin] <subject>: <tail>"
  log: (line: string) => void;
};

export type Ctx = {
  job: Job;
  env: Env;
  today: string;
  db?: SupabaseClient;
  token?: string;
};

export type RunStatus = "shadow" | "published" | "held" | "no_email" | "error";

export async function recordRun(
  ctx: Ctx,
  row: {
    status: RunStatus;
    source_message_id?: string | null;
    report_date?: string | null;
    payload?: unknown;
    errors?: unknown;
  },
): Promise<void> {
  if (!ctx.db) throw new Error("Supabase client not available");
  const { error } = await ctx.db.from("automation_runs").insert({ job: ctx.job.name, ...row });
  if (error) throw new Error(`Recording ${row.status} run failed: ${error.message}`);
  ctx.job.log(`run: ${row.status}${row.source_message_id ? ` (msg ${row.source_message_id})` : ""}`);
}

export async function notify(
  ctx: Ctx,
  subjectTail: string,
  lines: string[],
  attachments: OutgoingAttachment[] = [],
): Promise<void> {
  const { env } = ctx;
  if (!env.mailbox || !env.notifyTo.length) throw new Error("Notify settings missing");
  if (!ctx.token) {
    if (!env.tenantId || !env.clientId || !env.clientSecret) {
      throw new Error("Graph credentials missing");
    }
    ctx.token = await getGraphToken(env.tenantId, env.clientId, env.clientSecret);
  }
  await sendMail(
    ctx.token,
    env.mailbox,
    env.notifyTo,
    `[Bulletin] ${ctx.job.subject}: ${subjectTail}`,
    lines.join("\n"),
    attachments,
  );
  ctx.job.log(`notified: ${subjectTail}`);
}

export const messageKey = (m: GraphMessage) => m.internetMessageId || m.id;
export const senderOf = (m: GraphMessage) =>
  (m.from?.emailAddress?.address ?? "").trim().toLowerCase();

// ---------------------------------------------------------------------------
// Sender trust
//
// A sender is TRUSTED only when both hold:
//   * the From address's domain exactly equals one of BED_SENDER_DOMAINS
//     (case-insensitive; subdomains and look-alikes do not match), and
//   * the message originated inside our Microsoft 365 tenant: in its
//     internetMessageHeaders, X-MS-Exchange-Organization-AuthAs and
//     X-MS-Exchange-CrossTenant-AuthAs are "Internal" and
//     X-MS-Exchange-CrossTenant-Id equals AZURE_TENANT_ID. Fails closed: a
//     missing header means untrusted.

export type Trust = {
  trusted: boolean;
  domainOk: boolean;
  internal: boolean | null; // null: not checked because the domain already failed
  reason: string | null; // why untrusted, for the held notification
};

// Domain of a single-"@" address, or null. "a@b@smcares.org" is rejected.
function domainOf(address: string): string | null {
  const at = address.indexOf("@");
  if (at <= 0 || at !== address.lastIndexOf("@") || at === address.length - 1) return null;
  return address.slice(at + 1);
}

// null when the message provably originated inside our tenant, else the reason.
function originProblem(headers: MessageHeader[], tenantId: string): string | null {
  const values = (name: string) =>
    headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value.trim().toLowerCase());
  const orgAuthAs = values("x-ms-exchange-organization-authas");
  const tenantAuthAs = values("x-ms-exchange-crosstenant-authas");
  const tenantIds = values("x-ms-exchange-crosstenant-id");

  if (!orgAuthAs.length || !tenantAuthAs.length || !tenantIds.length) {
    return "origin headers missing, so it cannot be confirmed as sent from inside SMCS";
  }
  if (!tenantIds.every((v) => v === tenantId.toLowerCase())) {
    return "sent from a different Microsoft 365 organization";
  }
  if (!orgAuthAs.every((v) => v === "internal") || !tenantAuthAs.every((v) => v === "internal")) {
    return "not sent by a signed-in SMCS Microsoft 365 account";
  }
  return null;
}

export async function checkTrust(ctx: Ctx, msg: GraphMessage, sender: string): Promise<Trust> {
  const domain = domainOf(sender);
  if (!domain || !ctx.env.domains.includes(domain)) {
    return {
      trusted: false,
      domainOk: false,
      internal: null,
      reason: `sender domain is not one of: ${ctx.env.domains.join(", ")}`,
    };
  }
  const headers = await getInternetMessageHeaders(ctx.token!, ctx.env.mailbox!, msg.id);
  const problem = originProblem(headers, ctx.env.tenantId!);
  return { trusted: problem === null, domainOk: true, internal: problem === null, reason: problem };
}

// True when this sender has never been taken as a shadow/published source
// for `job`.
export async function isNewSender(db: SupabaseClient, job: string, sender: string): Promise<boolean> {
  const { data, error } = await db
    .from("automation_runs")
    .select("id")
    .eq("job", job)
    .in("status", ["shadow", "published"])
    .eq("payload->>sender", sender)
    .limit(1);
  if (error) throw new Error(`Reading automation_runs failed: ${error.message}`);
  return (data ?? []).length === 0;
}

// ---------------------------------------------------------------------------
// Error path: record, notify, exit 1. Each step is best-effort so a failure
// here never hides the original error.
//
// Once-a-day email: Supabase dispatches the jobs repeatedly, so a persistent
// failure would otherwise email on every run. Every error is still recorded.
// "Already emailed today" means an earlier error row for this job with
// report_date = `reportDate` (and, when given, ran_at >= `sinceIso`, for jobs
// whose report_date is not today). Checked before recording this one; if the
// check itself fails, notify anyway.

export async function handleRunError(
  ctx: Ctx,
  err: unknown,
  opts: { reportDate: string; sinceIso?: string; failedLine: string },
): Promise<void> {
  const log = ctx.job.log;
  const message = err instanceof Error ? err.message : String(err);
  log(`run: error (${message})`);

  let notifiedToday = false;
  if (ctx.db) {
    try {
      let query = ctx.db
        .from("automation_runs")
        .select("id")
        .eq("job", ctx.job.name)
        .eq("status", "error")
        .eq("report_date", opts.reportDate);
      if (opts.sinceIso) query = query.gte("ran_at", opts.sinceIso);
      const { data, error } = await query.limit(1);
      if (error) throw new Error(error.message);
      notifiedToday = (data ?? []).length > 0;
    } catch (e) {
      log(`could not check earlier errors: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  try {
    await recordRun(ctx, { status: "error", report_date: opts.reportDate, errors: { message } });
  } catch (e) {
    log(`could not record error run: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (notifiedToday) {
    log("error notification skipped (already sent today)");
  } else {
    try {
      await notify(ctx, "error", [
        opts.failedLine,
        "",
        `Error: ${message}`,
        "",
        "Further errors today are recorded but not emailed.",
      ]);
    } catch (e) {
      log(`could not send error notification: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  process.exitCode = 1;
}
