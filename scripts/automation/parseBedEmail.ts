// Parses the daily bed-count email (plain-text body) into structured counts.
// Fails closed: if any shelter or number is missing, `data` is null and
// `errors` explains why. Never returns partial data.

export type BedCounts = {
  reportDate: string; // YYYY-MM-DD, from the date line in the email body
  mensLodge: { bottom: number; top: number };
  tayMale: { bottom: number; top: number };
  womensLodge: { bottom: number; top: number };
  tayFemale: { bottom: number; top: number };
  recuperativeCare: { available: number };
  familyLodge: { rooms: number };
  zeiter: { rooms: number };
  pathways: { double: number; single: number };
};

export type ParseResult =
  | { ok: true; data: BedCounts; errors: [] }
  | { ok: false; data: null; errors: string[] };

const MAX_SANE = 500;

function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[   ]/g, " ") // non-breaking spaces Outlook adds
    .replace(/[‘’ʼ]/g, "'") // curly apostrophes
    .replace(/[–—]/g, "-") // en/em dashes
    .replace(/[·•●]/g, " "); // bullet characters
}

// "0 - bottom bunks", "0 - 0 bottom bunks", "3 bottom bunks" -> nearest number
function bunks(line: string, kind: "bottom" | "top"): number | undefined {
  const m = line.match(new RegExp(`(\\d+)\\s*(?:-\\s*)?${kind}\\s+bunks?`, "i"));
  return m ? Number(m[1]) : undefined;
}

type Section =
  | "mens"
  | "womens"
  | "recuperative"
  | "family"
  | "zeiter"
  | "pathways"
  | null;

const HEADERS: [RegExp, Section][] = [
  [/^men'?s lodge\b/i, "mens"],
  [/^women'?s lodge\b/i, "womens"],
  [/^recuperative care\b/i, "recuperative"],
  [/^family lodge\b/i, "family"],
  [/^zeiter\b/i, "zeiter"],
  [/^pathways\b/i, "pathways"],
];

export function parseBedEmail(body: string): ParseResult {
  const lines = normalize(body)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const found: Record<string, number | undefined> = {};
  let reportDate: string | undefined;
  let section: Section = null;

  for (const line of lines) {
    const date = line.match(
      /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b\s*,?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i
    );
    if (date && !reportDate) {
      const [, mm, dd, yyyy] = date;
      reportDate = `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
      continue;
    }

    const header = HEADERS.find(([re]) => re.test(line));
    if (header) section = header[1];

    // TAY lines sit inside the lodge sections but are counted separately.
    if (/transitional aged youth/i.test(line)) {
      const who = /\bfemale\b/i.test(line) ? "tayFemale" : /\bmale\b/i.test(line) ? "tayMale" : null;
      if (who) {
        found[`${who}.bottom`] ??= bunks(line, "bottom");
        found[`${who}.top`] ??= bunks(line, "top");
      }
      continue;
    }

    switch (section) {
      case "mens":
      case "womens":
        if (/available/i.test(line)) {
          found[`${section}.bottom`] ??= bunks(line, "bottom");
          found[`${section}.top`] ??= bunks(line, "top");
        }
        break;
      case "recuperative": {
        const m = line.match(/(\d+)\s*available/i);
        if (m) found["recuperative.available"] ??= Number(m[1]);
        break;
      }
      case "family":
      case "zeiter": {
        const m = line.match(/available\s*:\s*(\d+)/i);
        if (m) found[`${section}.rooms`] ??= Number(m[1]);
        break;
      }
      case "pathways": {
        const d = line.match(/(\d+)\s*double/i);
        const s = line.match(/(\d+)\s*single/i);
        if (d) found["pathways.double"] ??= Number(d[1]);
        if (s) found["pathways.single"] ??= Number(s[1]);
        break;
      }
    }
  }

  const required = [
    "mens.bottom", "mens.top", "tayMale.bottom", "tayMale.top",
    "womens.bottom", "womens.top", "tayFemale.bottom", "tayFemale.top",
    "recuperative.available", "family.rooms", "zeiter.rooms",
    "pathways.double", "pathways.single",
  ];
  const errors: string[] = [];
  if (!reportDate) errors.push("Missing report date line (e.g. 'WEDNESDAY 11/4/2026')");
  for (const key of required) {
    const v = found[key];
    if (v === undefined) errors.push(`Missing ${key}`);
    else if (!Number.isInteger(v) || v < 0 || v > MAX_SANE) errors.push(`Out of range ${key}=${v}`);
  }
  if (errors.length) return { ok: false, data: null, errors };

  const n = (k: string) => found[k] as number;
  return {
    ok: true,
    errors: [],
    data: {
      reportDate: reportDate!,
      mensLodge: { bottom: n("mens.bottom"), top: n("mens.top") },
      tayMale: { bottom: n("tayMale.bottom"), top: n("tayMale.top") },
      womensLodge: { bottom: n("womens.bottom"), top: n("womens.top") },
      tayFemale: { bottom: n("tayFemale.bottom"), top: n("tayFemale.top") },
      recuperativeCare: { available: n("recuperative.available") },
      familyLodge: { rooms: n("family.rooms") },
      zeiter: { rooms: n("zeiter.rooms") },
      pathways: { double: n("pathways.double"), single: n("pathways.single") },
    },
  };
}