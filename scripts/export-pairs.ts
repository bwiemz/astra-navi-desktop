/**
 * Turns the records kept of her replies into examples for teaching the small brain:
 *
 *   npm run export-pairs -- round4-small round4-standard --out lessons.jsonl
 *   npm run export-pairs -- --format sft --teacher-only round4-standard --out sft.jsonl
 *   npm run export-pairs -- --pairs-out pairs.jsonl --sft-out sft.jsonl --traces ~/.local/share/ai-chan/traces.jsonl
 *   npm run export-pairs -- --format sft --live ~/.local/share/astra-navi --out sft.jsonl
 *
 * `--traces` takes her data folder, or the traces.jsonl in it, or any other file of records.
 * In her data folder the records are sealed (`traces.enc` and its closed segments), so it is
 * opened with her key the way the daemon opens it: ASTRA_NAVI_PASSPHRASE when that is set,
 * otherwise the OS keyring. `--live` adds the examples she set aside herself while records were
 * kept (`TrainingSink`), sealed the same way. Both are only read: nothing in the folder is
 * changed, so it is safe while she runs (a plain copy an older version left is read as it is).
 *
 * Formats:
 * - "raw" (default): corrected and clean trajectory summaries (backward compatible).
 * - "pairs": preference pairs (prompt, rejected_hallucinated_reply, verified_tool_trajectory).
 * - "sft": Qwen ChatML + character spans ready for `train/lora.py`.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { loadReport } from "../evals/files.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import {
  assertExportTargetOutsideDataDir,
  ExportTargetRefusedError,
  writeExportFile,
} from "../src/core/exportFiles.ts";
import { createFleetTools } from "../src/core/fleetTools.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { createKnowledgeTools } from "../src/core/knowledgeTools.ts";
import { createNoticeTools } from "../src/core/noticeTools.ts";
import {
  dataDir as defaultDataDir,
  distilledSftFile,
  tracesFile,
  trainingPairsFile,
} from "../src/core/paths.ts";
import { buildSystemPrompt, EVERY_ABILITY, FORM_TYPED } from "../src/core/persona.ts";
import { createPhoneTools } from "../src/core/phoneTools.ts";
import { sealedNameFor } from "../src/core/sealedFile.ts";
import { resolveDefaultEncryptedStoreOptions } from "../src/core/secrets.ts";
import { createShipTools } from "../src/core/shipTools.ts";
import {
  cleanExamples,
  cleanNoToolExamples,
  correctedPairs,
  type TurnTrace,
} from "../src/core/trace.ts";
import { TraceFile } from "../src/core/traceFile.ts";
import {
  extractReportTrainingData,
  extractSdftData,
  extractTrainingData,
  TrainingSink,
  type PreferencePair,
  type SdftExample,
  type SftExample,
  type SftTemplate,
  type ToolSchemaSummary,
} from "../src/core/trainingExport.ts";

function buildCatalogSchemas(): Record<string, ToolSchemaSummary> {
  const nothing = {} as never;
  const host = { policy: () => ({ workspace: "/tmp" }) } as unknown as ToolHost;
  const all: ChatSessionModelFunctions = {
    ...createTools(host),
    ...createKnowledgeTools(host),
    ...createDesktopTools(host, { sight: nothing, scriptDir: "/tmp", ears: () => nothing }),
    ...createShipTools(host, {
      reminders: nothing,
      missions: nothing,
      deckLogFile: "/tmp/deck-log.md",
      research: nothing,
      selfCheck: nothing,
      orders: nothing,
      agenda: nothing,
    }),
    ...createHandsTools(host, { hands: nothing, scriptDir: "/tmp", ownApps: [] }),
    ...createPhoneTools(host),
    ...createFleetTools(host, nothing),
    ...createNoticeTools(host, () => null),
  };
  const out: Record<string, ToolSchemaSummary> = {};
  for (const [name, fn] of Object.entries(all)) {
    const def = fn as { description?: string; params?: Record<string, unknown> };
    out[name] = {
      ...(def.description ? { description: def.description } : {}),
      ...(def.params ? { parameters: def.params } : {}),
    };
  }
  return out;
}

interface Line {
  kind: "corrected" | "clean";
  from: string;
  [key: string]: unknown;
}

const args = process.argv.slice(2);
let out: string | null = null;
let pairsOut: string | null = null;
let sftOut: string | null = null;
let sdftOut: string | null = null;
let format: "raw" | "pairs" | "sft" | "sdft" = "raw";
let chatTemplate: SftTemplate = "qwen3";
let deduplicate = false;
let teacherOnly = false;
let includeNoTool = false;
let maxOffered: number | undefined;
const reports: string[] = [];
const traceFiles: string[] = [];
const liveFolders: string[] = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index] ?? "";
  if (arg === "--out") out = args[(index += 1)] ?? null;
  else if (arg === "--pairs-out") pairsOut = args[(index += 1)] ?? null;
  else if (arg === "--sft-out") sftOut = args[(index += 1)] ?? null;
  else if (arg === "--sdft-out") sdftOut = args[(index += 1)] ?? null;
  else if (arg === "--format") {
    const given = args[(index += 1)] ?? "";
    if (given !== "raw" && given !== "pairs" && given !== "sft" && given !== "sdft") {
      console.error(`--format must be raw, pairs, sft, or sdft (got ${given}).`);
      process.exit(1);
    }
    format = given;
  } else if (arg === "--template") {
    const given = args[(index += 1)] ?? "";
    if (given !== "qwen3" && given !== "qwen3.5") {
      console.error(`--template must be qwen3 or qwen3.5 (got ${given}).`);
      process.exit(1);
    }
    chatTemplate = given;
    deduplicate = true;
  } else if (arg === "--dedup") {
    deduplicate = true;
  } else if (arg === "--teacher-only") {
    teacherOnly = true;
  } else if (arg === "--include-no-tool") {
    includeNoTool = true;
  } else if (arg === "--max-offered") {
    const raw = Number(args[(index += 1)] ?? "");
    if (!Number.isInteger(raw) || raw <= 0) {
      console.error("--max-offered must be a positive integer.");
      process.exit(1);
    }
    maxOffered = raw;
  } else if (arg === "--traces") traceFiles.push(args[(index += 1)] ?? "");
  else if (arg === "--live") liveFolders.push(args[(index += 1)] ?? "");
  else if (arg.startsWith("--")) {
    console.error(`Unknown option ${arg}.`);
    process.exit(1);
  } else reports.push(arg);
}
if (reports.length === 0 && traceFiles.length === 0 && liveFolders.length === 0) {
  console.error(
    "Name at least one report of her test suite, records with --traces, or her data folder with --live.",
  );
  process.exit(1);
}

const stores = new Map<string, EncryptedStore>();
/** Her data folders: the one she uses on this machine, and each one read from here. */
const dataFolders = new Set<string>([resolve(defaultDataDir())]);

/** Her key for `folder`, found as the daemon finds it: ASTRA_NAVI_PASSPHRASE, else the OS keyring. */
function storeFor(folder: string): EncryptedStore {
  const dataDir = resolve(folder);
  let enc = stores.get(dataDir);
  if (!enc) {
    try {
      enc = new EncryptedStore(resolveDefaultEncryptedStoreOptions({ dataDir }));
      enc.verifyKeyAccess();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      console.error(`Her sealed records in ${dataDir} could not be opened: ${why}`);
      process.exit(1);
    }
    stores.set(dataDir, enc);
  }
  return enc;
}

/** Whether `folder` holds a sealed segment of the log kept plain in `plainFile` by older versions. */
async function holdsSealed(folder: string, plainFile: string): Promise<boolean> {
  const stem = basename(sealedNameFor(plainFile), ".enc");
  const names = await readdir(folder).catch(() => [] as string[]);
  return names.some(
    (name) =>
      name === `${stem}.enc` ||
      (name.startsWith(`${stem}-`) && /^\d+$/.test(name.slice(stem.length + 1, -".enc".length))),
  );
}

/** One JSON record to a line; lines that are not JSON are skipped. */
function parseLines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
}

/**
 * The records named by `path`: her data folder or the traces.jsonl in it (sealed there, or plain
 * when an older version kept them), or any other file of records, read as it is.
 */
async function readTraces(path: string): Promise<TurnTrace[]> {
  const isFolder = (await stat(path).catch(() => null))?.isDirectory() ?? false;
  const folder = isFolder ? path : dirname(path);
  const kept = tracesFile(folder);
  if (isFolder || resolve(path) === resolve(kept)) {
    dataFolders.add(resolve(folder));
    const traceFile = new TraceFile(kept);
    if (await holdsSealed(folder, kept)) {
      await traceFile.useEncryptedStore(storeFor(folder), { readOnly: true });
    }
    return traceFile.readAll();
  }
  return parseLines(await readFile(path, "utf8")) as TurnTrace[];
}

/** The pairs and examples she set aside herself while records were kept in `folder`. */
async function readLive(folder: string): Promise<{ pairs: PreferencePair[]; sft: SftExample[] }> {
  dataFolders.add(resolve(folder));
  const sink = new TrainingSink({
    pairsFile: trainingPairsFile(folder),
    sftFile: distilledSftFile(folder),
  });
  const sealed =
    (await holdsSealed(folder, trainingPairsFile(folder))) ||
    (await holdsSealed(folder, distilledSftFile(folder)));
  if (sealed) await sink.useEncryptedStore(storeFor(folder), { readOnly: true });
  return { pairs: await sink.readPairs(), sft: await sink.readSft() };
}

const toolSchemas = chatTemplate === "qwen3.5" ? buildCatalogSchemas() : undefined;
const sftSystemPrompt =
  chatTemplate === "qwen3.5"
    ? buildSystemPrompt(await detectEnvironment(process.cwd()), "", "en", 1, EVERY_ABILITY)
    : undefined;
const sftUserSuffix = chatTemplate === "qwen3.5" ? `\n\n${FORM_TYPED}` : undefined;

const rawLines: Line[] = [];
const pairs: PreferencePair[] = [];
const sft: SftExample[] = [];
const sdft: SdftExample[] = [];
const takeRaw = (traces: readonly TurnTrace[], from: string, onlyPassed: boolean): void => {
  for (const pair of correctedPairs(traces)) rawLines.push({ kind: "corrected", from, ...pair });
  if (onlyPassed) {
    for (const example of cleanExamples(traces)) rawLines.push({ kind: "clean", from, ...example });
    if (includeNoTool) {
      for (const example of cleanNoToolExamples(traces)) {
        rawLines.push({ kind: "clean", from, ...example });
      }
    }
  }
};

let without = 0;
for (const name of reports) {
  const report = await loadReport(name);
  const extracted = extractReportTrainingData(report, {
    teacherOnlyForClean: teacherOnly,
    includeNoToolClean: includeNoTool,
    maxOfferedTools: maxOffered,
    systemPrompt: sftSystemPrompt,
    userSuffix: sftUserSuffix,
    chatTemplate,
    toolSchemas,
  });
  pairs.push(...extracted.pairs);
  sft.push(...extracted.sft);
  for (const test of report.cases) {
    for (const run of test.runs) {
      if (!run.traces) {
        without += 1;
        continue;
      }
      const from = `${report.label}:${test.id}`;
      const rightInTheEnd = run.failures.every((failure) =>
        failure.includes("follow-through check"),
      );
      if (rightInTheEnd) {
        for (const pair of correctedPairs(run.traces)) {
          rawLines.push({ kind: "corrected", from, ...pair });
        }
      }
      if (run.pass) {
        for (const example of cleanExamples(run.traces)) {
          rawLines.push({ kind: "clean", from, ...example });
        }
        if (includeNoTool) {
          for (const example of cleanNoToolExamples(run.traces)) {
            rawLines.push({ kind: "clean", from, ...example });
          }
        }
      }
      if (format === "sdft" || sdftOut) {
        const sdftExtracted = extractSdftData(run.traces, {
          from,
          includeClean: run.pass,
          includeNoToolClean: includeNoTool,
          maxOfferedTools: maxOffered,
          teacherOnlyForClean: teacherOnly,
          systemPrompt: sftSystemPrompt,
          userSuffix: sftUserSuffix,
          chatTemplate,
          toolSchemas,
        });
        sdft.push(...sdftExtracted.examples);
      }
    }
  }
}
for (const file of traceFiles) {
  const traces = await readTraces(file);
  takeRaw(traces, file, true);
  const extracted = extractTrainingData(traces, {
    from: file,
    includeClean: true,
    includeNoToolClean: includeNoTool,
    maxOfferedTools: maxOffered,
    teacherOnlyForClean: teacherOnly,
    systemPrompt: sftSystemPrompt,
    userSuffix: sftUserSuffix,
    chatTemplate,
    toolSchemas,
  });
  pairs.push(...extracted.pairs);
  sft.push(...extracted.sft);
  if (format === "sdft" || sdftOut) {
    const sdftExtracted = extractSdftData(traces, {
      from: file,
      includeClean: true,
      includeNoToolClean: includeNoTool,
      maxOfferedTools: maxOffered,
      teacherOnlyForClean: teacherOnly,
      systemPrompt: sftSystemPrompt,
      userSuffix: sftUserSuffix,
      chatTemplate,
      toolSchemas,
    });
    sdft.push(...sdftExtracted.examples);
  }
}
if (liveFolders.length > 0 && (format === "sdft" || sdftOut)) {
  if (traceFiles.length === 0 && reports.length === 0) {
    console.error(
      "Cannot export --format sdft from --live alone: --live holds pre-extracted pairs/SFT without raw TurnTrace SA-4 taint metadata. Pass --traces <file> or --report <file> instead.",
    );
    process.exit(1);
  }
  console.error(
    "Note: skipping --live folders for SDFT export (SDFT requires raw TurnTrace records from --traces or --report for SA-4 taint verification).",
  );
}
for (const folder of liveFolders) {
  const live = await readLive(folder);
  pairs.push(...live.pairs);
  sft.push(...live.sft);
}

const finalSft: SftExample[] = [];
if (deduplicate) {
  const seen = new Set<string>();
  for (const item of sft) {
    const userIdx = item.text.indexOf("<|im_start|>user\n");
    const keySource = userIdx === -1 ? item.text : item.text.slice(userIdx);
    const hash = createHash("sha256").update(keySource).digest("hex");
    if (seen.has(hash)) continue;
    seen.add(hash);
    finalSft.push(item);
  }
} else {
  finalSft.push(...sft);
}

const toJsonl = (rows: readonly unknown[]): string =>
  rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");

/**
 * Writes one file of readable examples, for this user only. Never into one of her data
 * folders, where only sealed files are kept.
 */
async function writeOut(target: string, text: string): Promise<void> {
  await writeExportFile(resolve(target), text, { dataDir: resolve(defaultDataDir()) });
}

// Decided for every file asked for before any is written: a target inside a data folder (the
// one she uses on this machine, or one read from here) is refused and nothing is written.
try {
  for (const target of [out, pairsOut, sftOut, sdftOut]) {
    if (target === null) continue;
    for (const folder of dataFolders) {
      await assertExportTargetOutsideDataDir(resolve(target), folder);
    }
  }
} catch (error) {
  if (!(error instanceof ExportTargetRefusedError)) throw error;
  console.error(error.message);
  process.exit(1);
}

if (pairsOut) await writeOut(pairsOut, toJsonl(pairs));
if (sftOut) await writeOut(sftOut, toJsonl(finalSft));
if (sdftOut) await writeOut(sdftOut, toJsonl(sdft));
if (!pairsOut && !sftOut && !sdftOut) {
  const selected =
    format === "pairs"
      ? pairs
      : format === "sft"
        ? finalSft
        : format === "sdft"
          ? sdft
          : rawLines;
  const text = toJsonl(selected);
  if (out) await writeOut(out, text);
  else process.stdout.write(text);
} else if (out) {
  const selected =
    format === "pairs"
      ? pairs
      : format === "sft"
        ? finalSft
        : format === "sdft"
          ? sdft
          : rawLines;
  await writeOut(out, toJsonl(selected));
}

console.error(
  `${pairs.length} preference pairs, ${finalSft.length} SFT examples, and ${sdft.length} SA-4 taint-clean SDFT examples${
    pairsOut || sftOut || sdftOut
      ? ` written (${[pairsOut, sftOut, sdftOut].filter(Boolean).join(", ")})`
      : out
        ? ` written to ${out}`
        : ""
  }.` + (without > 0 ? ` ${without} runs had no records kept (made before records were kept).` : ""),
);
