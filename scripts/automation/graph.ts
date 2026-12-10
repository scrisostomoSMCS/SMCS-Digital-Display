// Minimal Microsoft Graph helpers for the automation scripts. Built-in fetch,
// no SDK. Errors carry the HTTP status and Graph's error code only: never the
// token, a response body, or message content.

const GRAPH = "https://graph.microsoft.com/v1.0";

export type GraphMessage = {
  id: string;
  internetMessageId?: string | null;
  subject?: string | null;
  from?: { emailAddress?: { address?: string | null; name?: string | null } | null } | null;
  receivedDateTime: string;
  body?: { contentType?: string; content?: string | null } | null;
};

async function errorCode(res: Response): Promise<string> {
  try {
    const j = (await res.json()) as { error?: string | { code?: string } };
    const code = typeof j.error === "string" ? j.error : j.error?.code;
    return code ? ` ${code}` : "";
  } catch {
    return "";
  }
}

async function graphRequest(
  token: string,
  op: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    throw new Error(`Graph ${op} failed: HTTP ${res.status}${await errorCode(res)}`);
  }
  return res;
}

// App-only token via the client-credentials flow.
export async function getGraphToken(
  tenantId: string,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const res = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
      }),
    },
  );
  if (!res.ok) {
    throw new Error(`Graph token request failed: HTTP ${res.status}${await errorCode(res)}`);
  }
  const j = (await res.json()) as { access_token?: string };
  if (!j.access_token) throw new Error("Graph token response had no access_token");
  return j.access_token;
}

// Inbox messages received at or after `sinceIso`, newest first, with plain-text
// bodies. Follows paging up to a fixed cap.
export async function listMessagesSince(
  token: string,
  mailbox: string,
  sinceIso: string,
): Promise<GraphMessage[]> {
  const select = "id,internetMessageId,subject,from,receivedDateTime,body";
  let url: string | undefined =
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages` +
    `?$filter=${encodeURIComponent(`receivedDateTime ge ${sinceIso}`)}` +
    `&$select=${select}` +
    `&$orderby=${encodeURIComponent("receivedDateTime desc")}` +
    `&$top=50`;

  const out: GraphMessage[] = [];
  for (let page = 0; url && page < 20; page++) {
    const res = await graphRequest(token, "list messages", url, {
      headers: { Prefer: 'outlook.body-content-type="text"' },
    });
    const j = (await res.json()) as { value?: GraphMessage[]; "@odata.nextLink"?: string };
    out.push(...(j.value ?? []));
    url = j["@odata.nextLink"];
  }
  return out;
}

export type MessageHeader = { name: string; value: string };

// Transport headers of one message (internetMessageHeaders). Graph exposes the
// X-MS-Exchange-Organization-* and X-MS-Exchange-CrossTenant-* origin headers
// here (confirmed with inspect-headers.ts), unlike the raw MIME, which lacks
// the CrossTenant ones.
export async function getInternetMessageHeaders(
  token: string,
  mailbox: string,
  id: string,
): Promise<MessageHeader[]> {
  const res = await graphRequest(
    token,
    "get message headers",
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}` +
      `?$select=internetMessageHeaders`,
  );
  const j = (await res.json()) as { internetMessageHeaders?: MessageHeader[] | null };
  return j.internetMessageHeaders ?? [];
}

export type FileAttachment = {
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  contentBytes: string; // base64
};

// A message's file attachments, with their bytes. Includes images pasted into
// the body (isInline: true), which Graph does NOT count in hasAttachments.
// Item and reference attachments (attached emails, cloud links) are left out.
export async function listAttachments(
  token: string,
  mailbox: string,
  messageId: string,
): Promise<FileAttachment[]> {
  const res = await graphRequest(
    token,
    "list attachments",
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}` +
      `/attachments`,
  );
  const j = (await res.json()) as {
    value?: {
      "@odata.type"?: string;
      name?: string | null;
      contentType?: string | null;
      size?: number | null;
      isInline?: boolean | null;
      contentBytes?: string | null;
    }[];
  };
  const out: FileAttachment[] = [];
  for (const a of j.value ?? []) {
    if (a["@odata.type"] !== "#microsoft.graph.fileAttachment" || !a.contentBytes) continue;
    out.push({
      name: a.name ?? "",
      contentType: a.contentType ?? "",
      size: a.size ?? 0,
      isInline: a.isInline ?? false,
      contentBytes: a.contentBytes,
    });
  }
  return out;
}

export type OutgoingAttachment = { name: string; contentType: string; contentBytes: string };

// Plain-text mail from `mailbox`, not kept in Sent Items. Graph refuses a
// sendMail request over about 4 MB, so callers keep attachments small.
export async function sendMail(
  token: string,
  mailbox: string,
  to: string[],
  subject: string,
  text: string,
  attachments: OutgoingAttachment[] = [],
): Promise<void> {
  await graphRequest(
    token,
    "sendMail",
    `${GRAPH}/users/${encodeURIComponent(mailbox)}/sendMail`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: "Text", content: text },
          toRecipients: to.map((address) => ({ emailAddress: { address } })),
          ...(attachments.length
            ? {
                attachments: attachments.map((a) => ({
                  "@odata.type": "#microsoft.graph.fileAttachment",
                  name: a.name,
                  contentType: a.contentType,
                  contentBytes: a.contentBytes,
                })),
              }
            : {}),
        },
        saveToSentItems: false,
      }),
    },
  );
}
