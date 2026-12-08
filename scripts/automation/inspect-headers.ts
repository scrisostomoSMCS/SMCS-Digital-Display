// ONE-OFF diagnostic (safe to delete afterward). Finds the newest bed-count
// email in GRAPH_MAILBOX's Inbox from the last 7 days and reports which origin
// headers Microsoft Graph exposes for it, from two sources:
//   1. the message's internetMessageHeaders property
//   2. the raw MIME (/$value), header block only: the stream is cancelled at
//      the first blank line, so the body is never read
//
// Prints header NAMES only for X-MS-Exchange-Organization-*,
// X-MS-Exchange-CrossTenant-*, and Authentication-Results. The only values
// printed are the two AuthAs headers. For X-MS-Exchange-CrossTenant-Id it
// prints only whether it matches AZURE_TENANT_ID, never the id itself.
//
// Env: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, GRAPH_MAILBOX.
// Run: node --env-file=<file> scripts/automation/inspect-headers.ts

import { getGraphToken, listMessagesSince, type GraphMessage } from "./graph.ts";
import { parseBedEmail } from "./parseBedEmail.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";
const REPLY_OR_FORWARD = /^\s*(re|fw|fwd)\s*:/i;
const INTERESTING = /^(x-ms-exchange-organization-|x-ms-exchange-crosstenant-|authentication-results$)/i;
const SHOW_VALUE = new Set([
  "x-ms-exchange-organization-authas",
  "x-ms-exchange-crosstenant-authas",
]);
const TENANT_ID_HEADER = "x-ms-exchange-crosstenant-id";

type Header = { name: string; value: string };

async function viaProperty(token: string, mailbox: string, id: string): Promise<Header[] | null> {
  const res = await fetch(
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}` +
      `?$select=internetMessageHeaders`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`internetMessageHeaders request failed: HTTP ${res.status}`);
  const j = (await res.json()) as { internetMessageHeaders?: Header[] | null };
  return j.internetMessageHeaders ?? null;
}

async function viaMime(token: string, mailbox: string, id: string): Promise<Header[]> {
  const res = await fetch(
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}/$value`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok || !res.body) throw new Error(`MIME request failed: HTTP ${res.status}`);

  // Read only until the end of the header block, then stop the download.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let end = -1;
  while (end < 0) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    end = text.search(/\r?\n\r?\n/);
  }
  await reader.cancel().catch(() => {});
  const block = end >= 0 ? text.slice(0, end) : text;

  // Unfold continuation lines, then split "Name: value".
  const headers: Header[] = [];
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) headers.push({ name: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
  }
  return headers;
}

function report(source: string, headers: Header[] | null, tenantId: string): void {
  console.log(`\n== ${source}`);
  if (!headers || headers.length === 0) {
    console.log("  no headers returned");
    return;
  }
  console.log(`  ${headers.length} header(s) total`);
  const counts = new Map<string, number>();
  for (const h of headers) {
    if (INTERESTING.test(h.name)) counts.set(h.name, (counts.get(h.name) ?? 0) + 1);
  }
  if (counts.size === 0) {
    console.log("  none of the Organization / CrossTenant / Authentication-Results headers present");
    return;
  }
  for (const [name, n] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    const lower = name.toLowerCase();
    let extra = "";
    if (SHOW_VALUE.has(lower)) {
      extra = ` = ${headers.filter((h) => h.name.toLowerCase() === lower).map((h) => h.value).join(" | ")}`;
    } else if (lower === TENANT_ID_HEADER) {
      const match = headers
        .filter((h) => h.name.toLowerCase() === lower)
        .every((h) => h.value.toLowerCase() === tenantId.toLowerCase());
      extra = ` (matches AZURE_TENANT_ID: ${match})`;
    }
    console.log(`  ${name}${n > 1 ? ` (x${n})` : ""}${extra}`);
  }
}

async function main(): Promise<void> {
  const need = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "GRAPH_MAILBOX"];
  const missing = need.filter((k) => !process.env[k]?.trim());
  if (missing.length) throw new Error(`Missing env: ${missing.join(", ")}`);
  const tenantId = process.env.AZURE_TENANT_ID!.trim();
  const mailbox = process.env.GRAPH_MAILBOX!.trim();

  const token = await getGraphToken(
    tenantId,
    process.env.AZURE_CLIENT_ID!.trim(),
    process.env.AZURE_CLIENT_SECRET!.trim(),
  );
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const messages = await listMessagesSince(token, mailbox, since);

  let pick: GraphMessage | undefined;
  for (const m of messages) {
    if (REPLY_OR_FORWARD.test(m.subject ?? "")) continue;
    if (parseBedEmail(m.body?.content ?? "").ok) {
      pick = m; // listed newest first
      break;
    }
  }
  if (!pick) {
    console.log(`No parseable bed-count email in the Inbox since ${since} (${messages.length} message(s) checked).`);
    return;
  }
  console.log(`Message id: ${pick.id}`);
  console.log(`Received:   ${pick.receivedDateTime}`);

  report("internetMessageHeaders property", await viaProperty(token, mailbox, pick.id), tenantId);
  report("raw MIME ($value) header block", await viaMime(token, mailbox, pick.id), tenantId);
}

main().catch((err) => {
  console.error(`inspect-headers: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
