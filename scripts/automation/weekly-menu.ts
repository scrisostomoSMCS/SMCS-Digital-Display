// Weekly-menu automation. Finds this week's menu image (a PNG, JPEG or WebP emailed
// to GRAPH_MAILBOX), checks it with OCR, and (unless in shadow mode) shows it
// on the bulletin's menu slide: the image is uploaded to the slide-images
// bucket under menu/ and public.automation_set_menu_image (migration 0041)
// points the "Image with caption" slide named by automation_settings
// 'menu_slide_id' at it and un-hides the slide. That RPC labels the change
// "Weekly menu automation" in the admin Logs screen.
//
// Every outcome is recorded in public.automation_runs (job 'weekly_menu'),
// always with report_date = the week's Monday (Pacific), the same date passed
// to the RPC as p_week_start. Supabase starts this job (0041
// trigger_weekly_menu_workflow) every 30 minutes, Mondays and Tuesdays
// 09:00-14:00 Pacific, until the week has a shadow, published, or no_email
// row.
//
// Run: node scripts/automation/weekly-menu.ts   (Node >= 22.18, native type
// stripping; no build step). Standalone: no Next.js or "@/" imports.
//
// Env: the same as bed-counts.ts (AZURE_TENANT_ID, AZURE_CLIENT_ID,
// AZURE_CLIENT_SECRET, GRAPH_MAILBOX, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// BED_SENDER_DOMAINS, NOTIFY_EMAILS), plus MENU_SHADOW_MODE (anything except
// exactly "false" means shadow: record and email what would be published,
// change nothing on the bulletin).
//
// What counts as the menu (see menuOcr.ts):
//   * an image pasted into the email body (the usual case: Graph lists it as
//     an inline attachment and reports hasAttachments=false, so every message
//     is checked, not only those with attachments) or attached as a file,
//     that is a PNG, JPEG or WebP by file signature, at most 10 MB, at least
//     300 px on its shorter side (smaller images, such as signature logos, are
//     not OCR'd), and whose OCR text has >= 5 weekday names, >= 3 dates
//     inside this Monday-Sunday week (dates OCR garbled are allowed), and >= 2
//     of BREAKFAST / LUNCH / DINNER (PASS);
//   * from a TRUSTED sender (same rule as bed counts: see shared.ts);
//   * the newest such email wins, if newer than one already taken this week.
// A trusted NEAR-MISS (>= 3 weekday names, not a PASS; this includes a weekly
// flyer with weekdays and dates but no meal words, held with the reason "no
// meal words found") or an untrusted PASS is recorded as 'held' and emailed
// with the image. Anything else gets no row.
//
// Logs message ids, verdicts, and statuses only. Never logs secrets, subjects,
// senders, file names, bodies, or OCR text.

import { randomUUID } from "node:crypto";
import {
  getGraphToken,
  listAttachments,
  listMessagesSince,
  type GraphMessage,
  type OutgoingAttachment,
} from "./graph.ts";
import {
  REPLY_OR_FORWARD,
  checkTrust,
  handleRunError,
  isNewSender,
  isoWeekday,
  makeLog,
  messageKey,
  mondayOf,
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
import {
  IMAGE_EXT,
  IMAGE_MIME,
  MAX_IMAGE_BYTES,
  createMenuOcr,
  detectImageType,
  failReason,
  imageSize,
  scoreMenuText,
  tooSmallForMenu,
  type ImageType,
  type MenuOcr,
  type MenuScore,
} from "./menuOcr.ts";

const JOB = "weekly_menu";
const BUCKET = "slide-images";
const NO_EMAIL_WEEKDAY = 2; // Tuesday
const NO_EMAIL_AFTER_HOUR = 14; // Pacific; the dispatcher's last tick
// Graph refuses a sendMail request over about 4 MB; base64 adds a third.
const MAX_MAIL_IMAGE_BYTES = 3 * 1024 * 1024;

const log = makeLog("weekly-menu");
const JOB_CONFIG: Job = { name: JOB, subject: "Weekly menu", log };

type MenuCtx = Ctx & { monday: string };

type Image = {
  bytes: Buffer;
  type: ImageType;
  width: number | null;
  height: number | null;
  inline: boolean;
  score: MenuScore;
};

type Candidate = {
  msg: GraphMessage;
  key: string;
  sender: string;
  image: Image;
  trust: Trust;
};

const payloadFor = (c: Candidate, extra: Record<string, unknown> = {}) => ({
  sender: c.sender,
  receivedDateTime: c.msg.receivedDateTime,
  trust: c.trust,
  ocr: {
    verdict: c.image.score.verdict,
    weekdays: c.image.score.weekdays,
    dates: c.image.score.dates,
    datesOutsideWeek: c.image.score.datesOutsideWeek,
    meals: c.image.score.meals,
  },
  image: {
    type: c.image.type,
    bytes: c.image.bytes.length,
    width: c.image.width,
    height: c.image.height,
    inline: c.image.inline,
  },
  ...extra,
});

// Detail lines shared by every notification about one image, plus the image
// itself when it is small enough to attach. Too large to attach: a published
// image is linked at its public bulletin URL; otherwise (shadow, held) nothing
// was uploaded, so the email says where the original is.
function imageDetails(
  ctx: MenuCtx,
  c: Candidate,
  publicUrl: string | null = null,
): { lines: string[]; attachments: OutgoingAttachment[] } {
  const { image } = c;
  const dims = image.width && image.height ? `${image.width}x${image.height}` : "unknown size";
  const fits = image.bytes.length <= MAX_MAIL_IMAGE_BYTES;
  const tooLarge = publicUrl
    ? `The image is too large to attach to this email. View it here: ${publicUrl}`
    : "The image is too large to attach to this email. It is in the shared mailbox's Inbox, " +
      `in the email received ${c.msg.receivedDateTime}.`;
  return {
    lines: [
      `Sender: ${c.sender || "(none)"}`,
      `Received: ${c.msg.receivedDateTime}`,
      `Week of: ${ctx.monday}`,
      "",
      `Weekday names found (${image.score.weekdays.length}/7): ${image.score.weekdays.join(", ") || "none"}`,
      `Dates in this week found (${image.score.dates.length}): ${image.score.dates.join(", ") || "none"}`,
      `Meal words found (${image.score.meals.length}/3): ${image.score.meals.join(", ") || "none"}`,
      `Image: ${image.type.toUpperCase()}, ${dims}, ${image.bytes.length} bytes`,
      fits ? "The image is attached." : tooLarge,
    ],
    attachments: fits
      ? [
          {
            name: `menu-${ctx.monday}.${IMAGE_EXT[image.type]}`,
            contentType: IMAGE_MIME[image.type],
            contentBytes: image.bytes.toString("base64"),
          },
        ]
      : [],
  };
}

// The best menu image in one message, pasted or attached: the first PASS,
// else the first NEAR-MISS, else null. OCR stops at the first PASS. `checked`
// counts the images that were OCR'd (for the log).
async function bestImage(
  ctx: MenuCtx,
  msg: GraphMessage,
  getOcr: () => Promise<MenuOcr>,
): Promise<{ image: Image | null; checked: number }> {
  const attachments = await listAttachments(ctx.token!, ctx.env.mailbox!, msg.id);
  let nearMiss: Image | null = null;
  let checked = 0;
  for (const a of attachments) {
    const bytes = Buffer.from(a.contentBytes, "base64");
    if (bytes.length > MAX_IMAGE_BYTES) continue;
    const type = detectImageType(bytes);
    if (!type) continue;
    const size = imageSize(bytes, type);
    if (tooSmallForMenu(size)) continue;
    checked++;
    const score = scoreMenuText(await (await getOcr()).text(bytes), ctx.monday);
    const image: Image = {
      bytes,
      type,
      width: size?.width ?? null,
      height: size?.height ?? null,
      inline: a.isInline,
      score,
    };
    if (score.verdict === "pass") return { image, checked };
    if (score.verdict === "near-miss") nearMiss ??= image;
  }
  return { image: nearMiss, checked };
}

// ---------------------------------------------------------------------------

async function run(ctx: MenuCtx): Promise<void> {
  const { env, today, monday } = ctx;
  if (env.missing.length) throw new Error(`Missing env: ${env.missing.join(", ")}`);
  const db = ctx.db!;

  ctx.token = await getGraphToken(env.tenantId!, env.clientId!, env.clientSecret!);
  const since = pacificMidnightUtc(monday).toISOString();
  // Every message, not only those with hasAttachments: a pasted image does
  // not count as an attachment there, and pasting is how the menu usually
  // arrives.
  const messages = await listMessagesSince(ctx.token, env.mailbox!, since);
  log(
    `mode: ${env.shadow ? "shadow" : "live"}; week of ${monday}; ` +
      `${messages.length} message(s) since ${since}`,
  );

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

  // This week's existing runs: the no_email guard and the "already
  // superseded" cutoff both come from here.
  const { data: weekRuns, error: weekErr } = await db
    .from("automation_runs")
    .select("status, payload")
    .eq("job", JOB)
    .eq("report_date", monday);
  if (weekErr) throw new Error(`Reading automation_runs failed: ${weekErr.message}`);
  const weekSettled = (weekRuns ?? []).some((r) =>
    ["shadow", "published", "no_email"].includes(r.status as string),
  );
  // Newest email already taken as this week's menu (shadow or published). Any
  // trusted email received at or before it was superseded by it.
  let cutoff = 0;
  for (const r of weekRuns ?? []) {
    if (r.status !== "shadow" && r.status !== "published") continue;
    const t = Date.parse((r.payload as { receivedDateTime?: string } | null)?.receivedDateTime ?? "");
    if (!Number.isNaN(t) && t > cutoff) cutoff = t;
  }

  // 3) OCR each message's images; the OCR worker starts only if an image needs it.
  let ocr: MenuOcr | null = null;
  const getOcr = async () => (ocr ??= await createMenuOcr());
  const passes: Candidate[] = [];
  const held: { c: Candidate; reason: string }[] = [];
  try {
    for (const m of fresh) {
      const key = messageKey(m);
      if (processed.has(key)) {
        log(`msg ${key}: skipped (already recorded)`);
        continue;
      }
      const { image, checked } = await bestImage(ctx, m, getOcr);
      if (!image) {
        log(`msg ${key}: not a menu (${checked} image(s) checked)`);
        continue;
      }
      const sender = senderOf(m);
      const trust = await checkTrust(ctx, m, sender);
      const c: Candidate = { msg: m, key, sender, image, trust };
      const counts =
        `${image.score.weekdays.length} weekday(s), ${image.score.dates.length} date(s), ` +
        `${image.score.meals.length} meal word(s)`;
      if (image.score.verdict === "pass" && trust.trusted) {
        log(`msg ${key}: menu (${counts})`);
        passes.push(c);
      } else if (image.score.verdict === "pass") {
        log(`msg ${key}: menu from untrusted sender (${trust.domainOk ? "origin check failed" : "domain"})`);
        held.push({ c, reason: `untrusted sender: ${trust.reason}` });
      } else if (trust.trusted) {
        log(`msg ${key}: near-miss (${counts})`);
        held.push({ c, reason: `did not pass the menu check: ${failReason(image.score)}` });
      } else {
        log(`msg ${key}: not a menu (${checked} image(s) checked)`);
      }
    }
  } finally {
    if (ocr) await (ocr as MenuOcr).close();
  }
  passes.sort((a, b) => Date.parse(b.msg.receivedDateTime) - Date.parse(a.msg.receivedDateTime));

  // 4a) Held: recorded and emailed for a person to look at, never published.
  for (const { c, reason } of held) {
    await recordRun(ctx, {
      status: "held",
      source_message_id: c.key,
      report_date: monday,
      payload: payloadFor(c, { reason }),
    });
    const details = imageDetails(ctx, c);
    await notify(
      ctx,
      "held",
      ["A possible weekly menu was NOT put on the bulletin.", "", `Reason: ${reason}`, "", ...details.lines],
      details.attachments,
    );
  }

  // 4b) Newest trusted PASS newer than what this week already used.
  const pick = passes.find((c) => Date.parse(c.msg.receivedDateTime) > cutoff);
  for (const c of passes) {
    if (c !== pick) log(`msg ${c.key}: skipped (superseded by a newer email)`);
  }

  if (pick) {
    // Checked before this run's row is written, so it compares against history.
    const newSender = await isNewSender(db, JOB, pick.sender);
    let published: { imagePath: string; slideId: string; publicUrl: string } | null = null;
    if (env.shadow) {
      await recordRun(ctx, {
        status: "shadow",
        source_message_id: pick.key,
        report_date: monday,
        payload: payloadFor(pick),
      });
    } else {
      // A new path every week: the bucket is public and cached, so replacing
      // one file in place could keep last week's menu on screens, and an
      // unchanged image_path would not reach them over Realtime.
      const imagePath = `menu/${monday}-${randomUUID()}.${IMAGE_EXT[pick.image.type]}`;
      const { error: upErr } = await db.storage
        .from(BUCKET)
        .upload(imagePath, pick.image.bytes, { contentType: IMAGE_MIME[pick.image.type], upsert: false });
      if (upErr) throw new Error(`Uploading menu image failed: ${upErr.message}`);

      const { data, error } = await db.rpc("automation_set_menu_image", {
        p_image_path: imagePath,
        p_week_start: monday,
      });
      if (error) {
        const { error: rmErr } = await db.storage.from(BUCKET).remove([imagePath]);
        if (rmErr) log(`could not remove uploaded image ${imagePath}: ${rmErr.message}`);
        throw new Error(`Publishing menu failed: ${error.message}`);
      }
      if (typeof data !== "string") {
        throw new Error(`Publishing menu returned ${JSON.stringify(data)}, expected the slide id`);
      }
      published = {
        imagePath,
        slideId: data,
        publicUrl: db.storage.from(BUCKET).getPublicUrl(imagePath).data.publicUrl,
      };
      await recordRun(ctx, {
        status: "published",
        source_message_id: pick.key,
        report_date: monday,
        payload: payloadFor(pick, { image_path: imagePath, slide_id: data }),
      });
    }

    const details = imageDetails(ctx, pick, published?.publicUrl ?? null);
    const tail = (env.shadow ? "would publish (shadow)" : "published") + (newSender ? " (new sender)" : "");
    await notify(
      ctx,
      tail,
      [
        env.shadow
          ? "SHADOW MODE: this menu was NOT put on the bulletin."
          : "This menu is now on the bulletin's menu slide.",
        ...(newSender
          ? ["", "This sender has not supplied a weekly menu before. Please check the image."]
          : []),
        "",
        ...details.lines,
        ...(published ? [`Stored as: ${BUCKET}/${published.imagePath}`] : []),
      ],
      details.attachments,
    );
    return;
  }

  // 5) Nothing taken this week by Tuesday's last tick: report it once.
  const now = pacificParts(new Date());
  if (!weekSettled && isoWeekday(today) === NO_EMAIL_WEEKDAY && now.hour >= NO_EMAIL_AFTER_HOUR) {
    await recordRun(ctx, { status: "no_email", report_date: monday });
    await notify(ctx, "No new menu this week — menu slide stays hidden", [
      "No new menu this week — menu slide stays hidden.",
      "",
      `No usable menu image for the week of ${monday} had arrived by Tuesday ${now.hour}:00 Pacific.`,
    ]);
    return;
  }
  log("run: nothing to do");
}

async function main(): Promise<void> {
  const env = readEnv("MENU_SHADOW_MODE");
  const today = pacificParts(new Date()).date;
  const ctx: MenuCtx = { job: JOB_CONFIG, env, today, monday: mondayOf(today) };
  ctx.db = serviceClient(env);

  try {
    await run(ctx);
  } catch (err) {
    // Record, notify, exit 1. Error rows carry the week's Monday like every
    // other row, so "already emailed today" also needs ran_at since midnight.
    await handleRunError(ctx, err, {
      reportDate: ctx.monday,
      sinceIso: pacificMidnightUtc(today).toISOString(),
      failedLine: "The weekly menu automation failed.",
    });
  }
}

void main();
