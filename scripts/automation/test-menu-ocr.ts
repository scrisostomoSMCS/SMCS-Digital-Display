// Offline check of the weekly-menu PASS rule on local image files. Runs the
// same detection, size limit, OCR, and scoring as weekly-menu.ts, with no
// network, no env, and no database.
//
// Run: node scripts/automation/test-menu-ocr.ts <monday YYYY-MM-DD> [--text] [file ...]
//   With no files, checks every file in scripts/automation/test-images/
//   (gitignored, so real menus never reach the repo).
//   --text also prints the OCR text, for tuning only. Never paste it anywhere
//   public: menus can carry names.

import fs from "node:fs";
import path from "node:path";
import { isoWeekday } from "./shared.ts";
import {
  MAX_IMAGE_BYTES,
  MIN_IMAGE_SIDE,
  createMenuOcr,
  detectImageType,
  failReason,
  imageSize,
  scoreMenuText,
  tooSmallForMenu,
} from "./menuOcr.ts";

function usage(msg: string): never {
  console.error(`${msg}\nUsage: node scripts/automation/test-menu-ocr.ts <monday YYYY-MM-DD> [--text] [file ...]`);
  process.exit(2);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const showText = args.includes("--text");
  const [monday, ...files] = args.filter((a) => a !== "--text");
  if (!monday || !/^\d{4}-\d{2}-\d{2}$/.test(monday) || Number.isNaN(Date.parse(monday))) {
    usage("First argument must be a date (YYYY-MM-DD).");
  }
  if (isoWeekday(monday) !== 1) usage(`${monday} is not a Monday.`);

  let paths = files;
  if (!paths.length) {
    const dir = path.join(path.dirname(path.resolve(process.argv[1])), "test-images");
    if (!fs.existsSync(dir)) usage(`No files given and ${dir} does not exist.`);
    paths = fs
      .readdirSync(dir)
      .filter((f) => !f.startsWith("."))
      .sort()
      .map((f) => path.join(dir, f));
    if (!paths.length) usage(`No files given and ${dir} is empty.`);
  }

  const ocr = await createMenuOcr();
  let passes = 0;
  try {
    for (const p of paths) {
      const buf = new Uint8Array(fs.readFileSync(p));
      const name = path.basename(p);
      const type = detectImageType(buf);
      if (!type) {
        console.log(`${name}: skipped (not a PNG, JPEG or WebP by file signature)`);
        continue;
      }
      if (buf.length > MAX_IMAGE_BYTES) {
        console.log(`${name}: skipped (${buf.length} bytes, over the ${MAX_IMAGE_BYTES}-byte limit)`);
        continue;
      }
      const size = imageSize(buf, type);
      if (tooSmallForMenu(size)) {
        console.log(`${name}: skipped (${size!.width}x${size!.height}, under ${MIN_IMAGE_SIDE} px on its shorter side)`);
        continue;
      }
      const started = Date.now();
      const text = await ocr.text(buf);
      const s = scoreMenuText(text, monday);
      if (s.verdict === "pass") passes++;
      console.log(
        [
          `${name}: ${s.verdict.toUpperCase()}`,
          `  ${type}, ${size ? `${size.width}x${size.height}` : "unknown size"}, ${buf.length} bytes, OCR ${((Date.now() - started) / 1000).toFixed(1)}s`,
          `  weekdays (${s.weekdays.length}): ${s.weekdays.join(", ") || "none"}`,
          `  dates in week of ${monday} (${s.dates.length}): ${s.dates.join(", ") || "none"}` +
            (s.datesOutsideWeek ? `; ${s.datesOutsideWeek} outside the week` : ""),
          `  meal words (${s.meals.length}): ${s.meals.join(", ") || "none"}`,
          ...(s.verdict === "pass" ? [] : [`  why not PASS: ${failReason(s)}`]),
          ...(showText ? ["  --- OCR text ---", text, "  --- end ---"] : []),
        ].join("\n"),
      );
    }
  } finally {
    await ocr.close();
  }
  console.log(`${passes} of ${paths.length} file(s) PASS for the week of ${monday}.`);
}

void main();
