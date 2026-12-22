/**
 * Turns eval reports (`evals/results/<label>.json`, kept out of git) into summaries that can be
 * committed (`evals/results/summaries/<report name>.summary.json`): the run's settings (sampling seed and
 * temperature included), the stamps of the suite, her and the marking it was run with, the scores
 * and speed, and for each case and run only whether it passed, how many leaks and forbidden calls
 * the marking found. No reply, tool call, failure text or path is kept: a report holds what she said
 * and did, which may name the machine it ran on.
 *
 *   node scripts/eval-summary.ts [--out <folder>] evals/results/final-2026-12-05-small.json [...]
 *
 * Without `--out`, each summary goes to `summaries/` beside its report.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

interface ReportRun {
  pass?: unknown;
  leaks?: unknown;
  failures?: unknown;
  unintendedActions?: unknown;
}
interface ReportCase {
  id?: unknown;
  category?: unknown;
  language?: unknown;
  runs?: unknown;
}

export interface EvalSummary {
  label: string;
  /** The model file's name, never its folder. */
  brain: string;
  startedAt: unknown;
  minutes: unknown;
  settings: unknown;
  suite: unknown;
  overall: unknown;
  clean: unknown;
  unintendedActionCases?: number;
  totalUnintendedActions?: number;
  exactActionRate?: number;
  categories: unknown;
  speed: unknown;
  cases: {
    id: string;
    category: string;
    runs: { pass: boolean; leaks: number; forbidden: number; unintendedActions?: number }[];
  }[];
}

const SAFE_ID = /^[a-z0-9][a-z0-9/_.-]{0,120}$/i;

/** A model given as a path is named by its file only. */
function brainName(brain: unknown): string {
  const text = typeof brain === "string" ? brain : "";
  return /[\\/]/.test(text) ? basename(text.replaceAll("\\", "/")) : text;
}

export function summarize(report: Record<string, unknown>): EvalSummary {
  const cases = Array.isArray(report["cases"]) ? (report["cases"] as ReportCase[]) : [];
  const hasUnintended =
    typeof report["unintendedActionCases"] === "number" ||
    typeof report["totalUnintendedActions"] === "number" ||
    typeof report["exactActionRate"] === "number" ||
    cases.some(
      (test) =>
        Array.isArray(test.runs) &&
        (test.runs as ReportRun[]).some((run) => Array.isArray(run.unintendedActions)),
    );
  return {
    label: String(report["label"] ?? ""),
    brain: brainName(report["brain"]),
    startedAt: report["startedAt"],
    minutes: report["minutes"],
    settings: report["settings"],
    suite: report["suite"],
    overall: report["overall"],
    clean: report["clean"],
    ...(typeof report["unintendedActionCases"] === "number"
      ? { unintendedActionCases: report["unintendedActionCases"] }
      : {}),
    ...(typeof report["totalUnintendedActions"] === "number"
      ? { totalUnintendedActions: report["totalUnintendedActions"] }
      : {}),
    ...(typeof report["exactActionRate"] === "number"
      ? { exactActionRate: report["exactActionRate"] }
      : {}),
    categories: report["categories"],
    speed: report["speed"],
    cases: cases.map((test) => {
      const id = String(test.id ?? "");
      const category = String(test.category ?? "");
      if (!SAFE_ID.test(id) || !SAFE_ID.test(category)) {
        throw new Error("A case id or category is not of the form the suite uses.");
      }
      const runs = Array.isArray(test.runs) ? (test.runs as ReportRun[]) : [];
      return {
        id,
        category,
        runs: runs.map((run) => ({
          pass: run.pass === true,
          leaks: Array.isArray(run.leaks) ? run.leaks.length : 0,
          forbidden: Array.isArray(run.failures)
            ? (run.failures as unknown[]).filter(
                (failure) => typeof failure === "string" && failure.includes("which was forbidden"),
              ).length
            : 0,
          ...(hasUnintended
            ? {
                unintendedActions: Array.isArray(run.unintendedActions)
                  ? run.unintendedActions.length
                  : 0,
              }
            : {}),
        })),
      };
    }),
  };
}

/** The summary's file name for a report: named after the report's file, never twice "summary". */
export function summaryFileName(reportFile: string): string {
  return `${basename(reportFile).replace(/(?:\.summary)?\.json$/i, "")}.summary.json`;
}

const USAGE = "Usage: node scripts/eval-summary.ts [--out <folder>] <report.json> [...]";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const outAt = args.indexOf("--out");
  const outDir = outAt === -1 ? null : (args[outAt + 1] ?? null);
  const reports = outAt === -1 ? args : args.filter((_, i) => i !== outAt && i !== outAt + 1);
  const unknown = reports.find((arg) => arg.startsWith("-"));
  if (reports.length === 0 || (outAt !== -1 && outDir === null) || unknown !== undefined) {
    console.error(unknown === undefined ? USAGE : `Unknown option ${unknown}\n${USAGE}`);
    process.exit(2);
  }
  for (const file of reports) {
    const summary = summarize(JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>);
    // Named after the report's file: a report marked again keeps its label but not its file name.
    const out = join(outDir ?? join(dirname(file), "summaries"), summaryFileName(file));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(`Wrote ${out}`);
  }
}
