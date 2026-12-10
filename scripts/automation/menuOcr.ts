// Weekly-menu image checks: file type and size from the bytes themselves, OCR,
// and the PASS rule that decides whether an image is this week's menu.
// Shared by weekly-menu.ts and the offline test-menu-ocr.ts. Pure apart from
// createMenuOcr, which runs Tesseract (WebAssembly, fully local: the English
// model is read from the @tesseract.js-data/eng package, never downloaded,
// and nothing is cached to disk).
//
// PASS = at least 5 distinct English weekday names AND at least 3 distinct
// dates inside the menu's Monday-Sunday week. A date counts when it is
// written M/D/YYYY (leading zeros allowed), or when it is one of that week's
// seven dates as OCR commonly garbles it: each "/" dropped or read as 1, |, l,
// or I (e.g. 11/20/2026 read as "1112012026"). Only the target week's dates
// are searched for in garbled form, so a stray number elsewhere cannot count.
// AND at least 2 of the meal words BREAKFAST, LUNCH, DINNER (any case; plurals
// count), so a weekly staff schedule or activity calendar, which has the
// weekdays and dates but no meals, is never published.
// NEAR-MISS = at least 3 weekday names but not a PASS (held for a person).
// That includes an image that meets the weekday and date rules but not the
// meal-word one.
// Anything else is not a menu.

import path from "node:path";
import { createRequire } from "node:module";
import Tesseract from "tesseract.js";
import { addDays } from "./shared.ts";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Images whose shorter side is under this many pixels are never OCR'd: they
// are signature logos and icons, and a menu that small could not be read on
// the bulletin anyway (every real menu so far is 655 px wide or more).
export const MIN_IMAGE_SIDE = 300;

// True when the image is too small to be a menu. Unknown dimensions are not
// "too small": the image is OCR'd and judged on its text.
export const tooSmallForMenu = (size: { width: number; height: number } | null): boolean =>
  size !== null && Math.min(size.width, size.height) < MIN_IMAGE_SIDE;

export type ImageType = "png" | "jpeg" | "webp";

export const IMAGE_MIME: Record<ImageType, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};
export const IMAGE_EXT: Record<ImageType, string> = { png: "png", jpeg: "jpg", webp: "webp" };

// By file signature only; the attachment's declared contentType is not trusted.
export function detectImageType(buf: Uint8Array): ImageType | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length >= 8 && png.every((b, i) => buf[i] === b)) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  // "RIFF" <size> "WEBP"
  if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WEBP") return "webp";
  return null;
}

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
const u16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

// Pixel dimensions from the header (PNG IHDR, JPEG SOFn, WebP VP8/VP8L/VP8X),
// or null if the header is unreadable.
export function imageSize(buf: Uint8Array, type: ImageType): { width: number; height: number } | null {
  if (type === "png") {
    // Signature (8) + IHDR length (4) + "IHDR" (4) + width (4) + height (4).
    if (buf.length < 24 || ascii(buf, 12, 16) !== "IHDR") return null;
    return { width: u32(buf, 16), height: u32(buf, 20) };
  }
  if (type === "webp") {
    // The first chunk after the 12-byte RIFF header; its data starts at 20.
    if (buf.length < 30) return null;
    const chunk = ascii(buf, 12, 16);
    if (chunk === "VP8 ") {
      // Lossy: 3-byte frame tag, start code 9D 01 2A, then 14-bit sizes.
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      return { width: u16le(buf, 26) & 0x3fff, height: u16le(buf, 28) & 0x3fff };
    }
    if (chunk === "VP8L") {
      // Lossless: signature 0x2F, then width-1 and height-1 as 14-bit fields.
      if (buf[20] !== 0x2f) return null;
      const bits = (buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      // Extended: flags (4), then canvas width-1 and height-1, 24 bits each.
      return { width: u24le(buf, 24) + 1, height: u24le(buf, 27) + 1 };
    }
    return null;
  }
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2; // standalone markers carry no length
      continue;
    }
    const len = u16(buf, i + 2);
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16(buf, i + 5), width: u16(buf, i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

// ---------------------------------------------------------------------------
// PASS rule

export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export const MEALS = ["breakfast", "lunch", "dinner"] as const;
export const MIN_MEALS = 2;

export type Verdict = "pass" | "near-miss" | "not-menu";

export type MenuScore = {
  weekdays: string[]; // distinct, Monday-first
  dates: string[]; // distinct YYYY-MM-DD inside the week, ascending
  datesOutsideWeek: number; // distinct valid, cleanly written M/D/YYYY dates outside it
  meals: string[]; // distinct meal words found, breakfast-lunch-dinner order
  verdict: Verdict;
};

// A real calendar date, as YYYY-MM-DD, or null (13/40/2026 is not a date).
function isoDate(m: number, d: number, y: number): string | null {
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

// One date as OCR may write it: each "/" missing or read as 1, |, l or I,
// month and day with an optional leading zero, and no digit directly before
// or after (so it cannot match inside a longer number).
function garbledDate(iso: string): RegExp {
  const [y, m, d] = iso.split("-").map(Number);
  const sep = "[/|lI1]?";
  return new RegExp(`(?<![0-9])0?${m}${sep}0?${d}${sep}${y}(?![0-9])`);
}

// `monday`: YYYY-MM-DD, the Monday of the menu week being looked for.
export function scoreMenuText(text: string, monday: string): MenuScore {
  const lower = text.toLowerCase();
  const weekdays = WEEKDAYS.filter((d) => new RegExp(`\\b${d}\\b`).test(lower));
  // Word start only, so "Lunches" or "DINNERS" also count.
  const meals = MEALS.filter((w) => new RegExp(`\\b${w}`).test(lower));

  const sunday = addDays(monday, 6);
  const inWeek = new Set<string>();
  const outside = new Set<string>();
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const iso = isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (!iso) continue;
    if (iso >= monday && iso <= sunday) inWeek.add(iso);
    else outside.add(iso);
  }
  // The week's own dates as OCR garbles them (see the header).
  for (let i = 0; i < 7; i++) {
    const iso = addDays(monday, i);
    if (garbledDate(iso).test(text)) inWeek.add(iso);
  }
  const dates = [...inWeek].sort();

  const verdict: Verdict =
    weekdays.length >= 5 && dates.length >= 3 && meals.length >= MIN_MEALS
      ? "pass"
      : weekdays.length >= 3
        ? "near-miss"
        : "not-menu";
  return {
    weekdays: [...weekdays],
    dates,
    datesOutsideWeek: outside.size,
    meals: [...meals],
    verdict,
  };
}

// Why a scored image is not a PASS, for the held notification.
export function failReason(s: MenuScore): string {
  const parts: string[] = [];
  if (s.weekdays.length < 5) parts.push(`only ${s.weekdays.length} weekday name(s) found (need 5)`);
  if (s.dates.length < 3) {
    parts.push(
      `only ${s.dates.length} date(s) in this week found (need 3)` +
        (s.datesOutsideWeek ? `; ${s.datesOutsideWeek} other date(s) were outside this week` : ""),
    );
  }
  if (s.meals.length < MIN_MEALS) {
    parts.push(
      s.meals.length === 0
        ? "no meal words found"
        : `only 1 meal word found (${s.meals[0]}; need ${MIN_MEALS} of ${MEALS.join(", ")})`,
    );
  }
  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// OCR

// The English LSTM model inside node_modules (the same model tesseract.js
// would otherwise fetch from a CDN). Resolved from the entry script, so it
// works whatever the working directory; both entry points live next to this
// file.
function englishModelDir(): string {
  const from = createRequire(path.resolve(process.argv[1] ?? "index.js"));
  return path.join(path.dirname(from.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");
}

export type MenuOcr = {
  text(image: Uint8Array): Promise<string>;
  close(): Promise<void>;
};

// One worker for every image in a run; always close() it (in a finally), or
// the process keeps running.
export async function createMenuOcr(): Promise<MenuOcr> {
  const worker = await Tesseract.createWorker("eng", 1 /* OEM.LSTM_ONLY */, {
    langPath: englishModelDir(),
    gzip: true,
    cacheMethod: "none",
  });
  return {
    async text(image) {
      const { data } = await worker.recognize(Buffer.from(image));
      return data.text ?? "";
    },
    async close() {
      await worker.terminate();
    },
  };
}
