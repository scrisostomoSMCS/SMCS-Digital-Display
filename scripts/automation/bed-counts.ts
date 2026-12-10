// Daily bed-count automation. Reads today's bed-count email from GRAPH_MAILBOX,
// parses it, and (unless in shadow mode) publishes the counts to
// public.bed_availability through automation_set_bed_counts (migration 0037),
// which labels the writes "Bed count automation" in the admin Logs screen.
// Every outcome is recorded in public.automation_runs (job 'bed_counts').
//
// Run: node scripts/automation/bed-counts.ts   (Node >= 22.18, native type
// stripping; no build step). Standalone: no Next.js or "@/" imports.
//
// Env: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, GRAPH_MAILBOX,
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BED_SENDER_DOMAINS (comma-
// separated, e.g. "smcares.org"), NOTIFY_EMAILS (comma-separated), SHADOW_MODE
// (anything except exactly "false" means shadow: record what would be
// published, change nothing).
//
// A sender is TRUSTED only when both hold:
//   * the From address's domain exactly equals one of BED_SENDER_DOMAINS
//     (case-insensitive; subdomains and look-alikes do not match), and
//   * the message originated inside our Microsoft 365 tenant: in its
//     internetMessageHeaders, X-MS-Exchange-Organization-AuthAs and
//     X-MS-Exchange-CrossTenant-AuthAs are "Internal" and
//     X-MS-Exchange-CrossTenant-Id equals AZURE_TENANT_ID. Fails closed: a
//     missing header means untrusted.
// Untrusted candidates are recorded as 'held' and notified, never published.
//
// Logs message ids and statuses only. Never logs secrets, subjects, senders,
// or bodies.

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseBedEmail, type BedCounts } from "./parseBedEmail.ts";
import { getGraphToken, listMessagesSince, type GraphMessage } from "./graph.ts";
import {
  REPLY_OR_FORWARD,
  checkTrust,
  handleRunError,
  isNewSender as isNewJobSender,
  makeLog,
  messageKey,
  notify,
  pacificMidnightUtc,
  pacificParts,
  readEnv,
  recordRun,
  senderOf,
  serviceClient,
  type Ctx,
  type Job,
  type Trust,
} from "./shared.ts";

const JOB = "bed_counts";
const NO_EMAIL_AFTER_HOUR = 12;

type Mapped = { id: string; count: number }[];

// bed_availability ids in display (position) order, with notification labels.
const BED_LABELS: Record<string, string> = {
  "mens-lodge": "Men's Lodge",
  "womens-lodge": "Women's Lodge",
  "tay-male": "TAY (Male)",
  "tay-female": "TAY (Female)",
  "recuperative-care": "Recuperative Care Units",
  "family-lodge": "Family Lodge",
  "zeiter": "Zeiter Family Navigation Center",
  "pathways-double": "Pathways (Double rooms)",
  "pathways-single": "Pathways (Single rooms)",
};

function mapCounts(d: BedCounts): Mapped {
  return [
    { id: "mens-lodge", count: d.mensLodge.bottom + d.mensLodge.top },
    { id: "womens-lodge", count: d.womensLodge.bottom + d.womensLodge.top },
    { id: "tay-male", count: d.tayMale.bottom + d.tayMale.top },
    { id: "tay-female", count: d.tayFemale.bottom + d.tayFemale.top },
    { id: "recuperative-care", count: d.recuperativeCare.available },
    { id: "family-lodge", count: d.familyLodge.rooms },
    { id: "zeiter", count: d.zeiter.rooms },
    { id: "pathways-double", count: d.pathways.double },
    { id: "pathways-single", count: d.pathways.single },
  ];
}

const log = makeLog("bed-counts");
const JOB_CONFIG: Job = { name: JOB, subject: "Bed counts", log };

const countLines = (mapped: Mapped) =>
  mapped.map(({ id, count }) => `  ${BED_LABELS[id] ?? id}: ${count}`);

// True when this sender has never been taken as a shadow/published source.
const isNewSender = (db: SupabaseClient, sender: string) => isNewJobSender(db, JOB, sender);

type Candidate = {
  msg: GraphMessage;
  key: string;
  sender: string;
  data: BedCounts;
  mapped: Mapped;
  trust: Trust;
};

const payloadFor = (c: Candidate) => ({
  parsed: c.data,
  mapped: c.mapped,
  receivedDateTime: c.msg.receivedDateTime,
  sender: c.sender,
  trust: c.trust,
});

// ---------------------------------------------------------------------------

async function run(ctx: Ctx): Promise<void> {
  const { env, today } = ctx;
  if (env.missing.length) throw new Error(`Missing env: ${env.missing.join(", ")}`);
  const db = ctx.db!;

  ctx.token = await getGraphToken(env.tenantId!, env.clientId!, env.clientSecret!);
  const since = pacificMidnightUtc(today).toISOString();
  const messages = await listMessagesSince(ctx.token, env.mailbox!, since);
  log(`mode: ${env.shadow ? "shadow" : "live"}; ${messages.length} message(s) since ${since}`);

  // 1) Drop replies/forwards.
  const fresh: GraphMessage[] = [];
  for (const m of messages) {
    if (REPLY_OR_FORWARD.test(m.subject ?? "")) log(`msg ${messageKey(m)}: skipped (reply/forward)`);
    else fresh.push(m);
  }

  // 2) Drop messages already recorded for this job.
  const processed = new Set<string>();
  if (fresh.length) {
    const { data, error } = await db
      .from("automation_runs")
      .select("source_message_id")
      .eq("job", JOB)
      .in("source_message_id", fresh.map(messageKey));
    if (error) throw new Error(`Reading automation_runs failed: ${error.message}`);
    for (const r of data ?? []) if (r.source_message_id) processed.add(r.source_message_id);
  }

  // Today's existing runs: the no_email guard and the "already superseded"
  // cutoff both come from here.
  const { data: todayRuns, error: todayErr } = await db
    .from("automation_runs")
    .select("status, payload")
    .eq("job", JOB)
    .eq("report_date", today);
  if (todayErr) throw new Error(`Reading automation_runs failed: ${todayErr.message}`);
  const hasNonErrorRunToday = (todayRuns ?? []).some((r) => r.status !== "error");
  // Newest email already taken as today's counts (shadow or published). Any
  // trusted email received at or before it was superseded by it.
  let cutoff = 0;
  for (const r of todayRuns ?? []) {
    if (r.status !== "shadow" && r.status !== "published") continue;
    const t = Date.parse((r.payload as { receivedDateTime?: string } | null)?.receivedDateTime ?? "");
    if (!Number.isNaN(t) && t > cutoff) cutoff = t;
  }

  // 3) Parse; candidates are complete parses dated today.
  const candidates: Candidate[] = [];
  for (const m of fresh) {
    const key = messageKey(m);
    if (processed.has(key)) {
      log(`msg ${key}: skipped (already recorded)`);
      continue;
    }
    const result = parseBedEmail(m.body?.content ?? "");
    if (!result.ok) {
      log(`msg ${key}: not a bed-count email or incomplete (${result.errors.length} issue(s))`);
      continue;
    }
    if (result.data.reportDate !== today) {
      log(`msg ${key}: report date is not today`);
      continue;
    }
    const sender = senderOf(m);
    const trust = await checkTrust(ctx, m, sender);
    if (!trust.trusted) log(`msg ${key}: untrusted (${trust.domainOk ? "origin check failed" : "domain"})`);
    candidates.push({ msg: m, key, sender, data: result.data, mapped: mapCounts(result.data), trust });
  }
  candidates.sort((a, b) => Date.parse(b.msg.receivedDateTime) - Date.parse(a.msg.receivedDateTime));

  let recordedThisRun = false;

  // 4a) Untrusted senders: hold every one, never publish.
  for (const c of candidates.filter((c) => !c.trust.trusted)) {
    await recordRun(ctx, {
      status: "held",
      source_message_id: c.key,
      report_date: c.data.reportDate,
      payload: payloadFor(c),
    });
    recordedThisRun = true;
    await notify(ctx, "held - untrusted sender", [
      "A bed-count email from an untrusted sender was NOT published.",
      "",
      `Reason: ${c.trust.reason}`,
      `Sender: ${c.sender || "(none)"}`,
      `Received: ${c.msg.receivedDateTime}`,
      `Report date: ${c.data.reportDate}`,
      "",
      "Counts in that email:",
      ...countLines(c.mapped),
    ]);
  }

  // 4b) Newest trusted candidate newer than what today already used.
  const pick = candidates.find(
    (c) => c.trust.trusted && Date.parse(c.msg.receivedDateTime) > cutoff,
  );
  for (const c of candidates) {
    if (c !== pick && c.trust.trusted) log(`msg ${c.key}: skipped (superseded by a newer email)`);
  }

  if (pick) {
    // Checked before this run's row is written, so it compares against history.
    const newSender = await isNewSender(db, pick.sender);
    if (env.shadow) {
      await recordRun(ctx, {
        status: "shadow",
        source_message_id: pick.key,
        report_date: pick.data.reportDate,
        payload: payloadFor(pick),
      });
    } else {
      const { data, error } = await db.rpc("automation_set_bed_counts", { p_counts: pick.mapped });
      if (error) throw new Error(`Publishing bed counts failed: ${error.message}`);
      if (data !== pick.mapped.length) {
        throw new Error(`Publishing bed counts updated ${String(data)} rows, expected ${pick.mapped.length}`);
      }
      await recordRun(ctx, {
        status: "published",
        source_message_id: pick.key,
        report_date: pick.data.reportDate,
        payload: payloadFor(pick),
      });
    }
    recordedThisRun = true;
    const tail =
      (env.shadow ? "would publish (shadow)" : "published") +
      (newSender ? ` (new sender: ${pick.sender})` : "");
    await notify(ctx, tail, [
      env.shadow
        ? "SHADOW MODE: these counts were NOT written to the bulletin."
        : "These counts are now live on the bulletin.",
      ...(newSender
        ? ["", "This sender has not supplied bed counts before. Please confirm the numbers."]
        : []),
      "",
      `Sender: ${pick.sender} (trusted domain, sent from inside SMCS's Microsoft 365)`,
      `Received: ${pick.msg.receivedDateTime}`,
      `Report date: ${pick.data.reportDate}`,
      "",
      ...countLines(pick.mapped),
    ]);
    return;
  }

  // 5) Nothing usable: after noon Pacific, report it once per day.
  const hour = pacificParts(new Date()).hour;
  if (!recordedThisRun && !hasNonErrorRunToday && hour >= NO_EMAIL_AFTER_HOUR) {
    await recordRun(ctx, { status: "no_email", report_date: today });
    await notify(ctx, "no email today", [
      `No usable bed-count email for ${today} had arrived by ${hour}:00 Pacific.`,
      "The bulletin is still showing the previous counts.",
    ]);
    return;
  }
  log("run: nothing to do");
}

async function main(): Promise<void> {
  const env = readEnv("SHADOW_MODE");
  if (process.env.BED_SENDER_ALLOWLIST?.trim()) {
    log("note: BED_SENDER_ALLOWLIST is no longer used; trust comes from BED_SENDER_DOMAINS");
  }
  const ctx: Ctx = { job: JOB_CONFIG, env, today: pacificParts(new Date()).date };
  ctx.db = serviceClient(env);

  try {
    await run(ctx);
  } catch (err) {
    // 6) Record, notify, exit 1 (see handleRunError in shared.ts): at most one
    // error email per day; every error is recorded.
    await handleRunError(ctx, err, {
      reportDate: ctx.today,
      failedLine: "The bed-count automation failed.",
    });
  }
}

void main();
