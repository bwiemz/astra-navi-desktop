import { win32 } from "node:path";
import type { DetailItem } from "../shared/ipc.ts";
import type { IdeDiagnostic, IdeTestFailure } from "./ideBridge.ts";
import { sanitizeVisualText } from "./riskRules/sequenceGuard.ts";
import { withoutSecrets } from "./secrets.ts";
import type { UnrealBuildError } from "./unrealBuildWatch.ts";

const TEXT_CAP = 500;
const MAX_ITEMS = 5;

function clean(text: string): string {
  return sanitizeVisualText(withoutSecrets(text), TEXT_CAP);
}

/** The error as the build named it. The shown file follows the build watch's own rule. */
export function detailFromUnrealError(e: UnrealBuildError, root?: string): DetailItem {
  const file = e.file === "" ? undefined : (e.relativeFile ?? win32.basename(e.file));
  return {
    source: "build",
    ...(file ? { file } : {}),
    line: e.line,
    column: e.column,
    text: clean(e.message),
    severity: "error",
    ...(e.file !== "" ? { openPath: e.file } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

/** Only errors make items; warnings, hints and info stay out of the card. */
export function detailFromDiagnostic(d: IdeDiagnostic): DetailItem | null {
  if (d.severity !== "error") return null;
  return {
    source: "diagnostics",
    ...(d.file !== "" ? { file: d.file, openPath: d.file } : {}),
    line: d.line,
    column: d.column,
    text: clean(d.message),
    severity: "error",
  };
}

/** The text leads with the test name, so a failure with no file still says which test. */
export function detailFromTestFailure(f: IdeTestFailure): DetailItem {
  return {
    source: "tests",
    ...(f.file ? { file: f.file, openPath: f.file } : {}),
    ...(f.file && f.line !== undefined ? { line: f.line } : {}),
    text: clean(`${f.name}: ${f.message}`),
    severity: "error",
  };
}

/** Errors first, each `file|line|text` once, at most five; `more` counts what was left out. */
export function capDetail(items: readonly DetailItem[]): { items: DetailItem[]; more: number } {
  const seen = new Set<string>();
  const unique: DetailItem[] = [];
  for (const item of items) {
    const key = `${item.file ?? ""}|${item.line ?? ""}|${item.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  const rank = (i: DetailItem): number => (i.severity === "warning" ? 1 : 0);
  const sorted = unique
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
    .map((x) => x.item);
  return { items: sorted.slice(0, MAX_ITEMS), more: Math.max(0, sorted.length - MAX_ITEMS) };
}
