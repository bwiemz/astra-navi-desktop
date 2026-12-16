import { win32 } from "node:path";
import type { DetailItem } from "../shared/ipc.ts";
import type { IdeDiagnostic, IdeTestFailure } from "./ideBridge.ts";
import { sanitizeVisualText } from "./riskRules/sequenceGuard.ts";
import { withoutSecrets } from "./secrets.ts";
import type { UnrealBuildError } from "./unrealBuildWatch.ts";

const TEXT_CAP = 500;
const FILE_CAP = 260;
const MAX_ITEMS = 5;

function clean(text: string): string {
  return sanitizeVisualText(withoutSecrets(text), TEXT_CAP);
}

/**
 * The name the card shows and the voice reads: a log, an IDE or a plugin can put BiDi or
 * zero-width characters in it to spoof another file. Only the shown name is cleaned; the open
 * path stays the real file, and the jump's own check refuses control characters in it.
 */
function cleanFile(file: string): string {
  return sanitizeVisualText(withoutSecrets(file), FILE_CAP).replace(/[\r\n\t]/g, "");
}

const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || WINDOWS_ABSOLUTE.test(p);
}

/**
 * What the card shows for an IDE path: relative to the longest root it lies under, else just its
 * name, so a home directory never reaches the screen. A relative path stays as given.
 */
function shownFile(file: string, roots: readonly string[] | undefined): string {
  if (!isAbsolutePath(file)) return file;
  const slashed = file.replaceAll("\\", "/");
  const windows = WINDOWS_ABSOLUTE.test(file);
  const fold = (x: string): string => (windows ? x.toLowerCase() : x);
  let best: string | undefined;
  for (const root of roots ?? []) {
    const r = root.replaceAll("\\", "/").replace(/(?<!\/)\/+$/, "");
    if (r === "" || !fold(slashed).startsWith(`${fold(r)}/`)) continue;
    if (best === undefined || r.length > best.length) best = r;
  }
  if (best !== undefined) return slashed.slice(best.length + 1);
  return win32.basename(file);
}

/** The error as the build named it. The shown file follows the build watch's own rule. */
export function detailFromUnrealError(e: UnrealBuildError, root?: string): DetailItem {
  const file = e.file === "" ? undefined : cleanFile(e.relativeFile ?? win32.basename(e.file));
  return {
    source: "build",
    ...(file ? { file } : {}),
    ...(e.code ? { code: e.code } : {}),
    line: e.line,
    column: e.column,
    text: clean(e.message),
    severity: "error",
    ...(e.file !== "" ? { openPath: e.file } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

/** Only errors make items (`roots`: the bridge's allowed workspace roots); warnings, hints and info stay out of the card. */
export function detailFromDiagnostic(
  d: IdeDiagnostic,
  roots?: readonly string[],
): DetailItem | null {
  if (d.severity !== "error") return null;
  return {
    source: "diagnostics",
    ...(d.file !== "" ? { file: cleanFile(shownFile(d.file, roots)) } : {}),
    ...(isAbsolutePath(d.file) ? { openPath: d.file } : {}),
    line: d.line,
    column: d.column,
    text: clean(d.message),
    severity: "error",
  };
}

/** The text leads with the test name, so a failure with no file still says which test. */
export function detailFromTestFailure(f: IdeTestFailure, roots?: readonly string[]): DetailItem {
  return {
    source: "tests",
    ...(f.file ? { file: cleanFile(shownFile(f.file, roots)) } : {}),
    ...(f.file && isAbsolutePath(f.file) ? { openPath: f.file } : {}),
    ...(f.file && f.line !== undefined ? { line: f.line } : {}),
    text: clean(`${f.name}: ${f.message}`),
    severity: "error",
  };
}

/**
 * Held errors first, then warnings, then fixed (resolved) items, each `file|line|text` once, at
 * most five; `more` counts what was left out. A fixed item never pushes a current one off (R78).
 */
export function capDetail(items: readonly DetailItem[]): { items: DetailItem[]; more: number } {
  const seen = new Set<string>();
  const unique: DetailItem[] = [];
  for (const item of items) {
    const key = `${item.file ?? ""}|${item.line ?? ""}|${item.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  const rank = (i: DetailItem): number => {
    if (i.resolved === true) return 2;
    return i.severity === "warning" ? 1 : 0;
  };
  const sorted = unique
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map((x) => x.item);
  return { items: sorted.slice(0, MAX_ITEMS), more: Math.max(0, sorted.length - MAX_ITEMS) };
}
