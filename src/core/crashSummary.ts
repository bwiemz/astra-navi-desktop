import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { auditCrashReportPii, scrubCrashText, type ScrubCrashTextOptions } from "./crashReport.ts";
import { redactSupportText, scrubCredentialTokens } from "./supportBundle.ts";
import { userCacheDir } from "./transientDirs.ts";

const execFileAsync = promisify(execFile);

/**
 * Local-First Zero-PII Crashpad Minidump Diagnostics (`src/core/crashSummary.ts`).
 *
 * Privacy & Security Invariants:
 * 1. ZERO outbound network upload EVER (no `fetch`, `http`, or `https` calls).
 * 2. Respects `ASTRA_CRASH_DUMPS_DIR` override so tests/E2E isolate crash dumps cleanly
 *    without touching host home directories.
 * 3. Parses local `.dmp` files via `minidump-stackwalk --json` (`rust-minidump`, MIT) when
 *    installed, falling back to a real built-in binary Minidump (`MDMP` `0x504d444d`)
 *    header/exception/module/thread/frame parser when `minidump-stackwalk` is unavailable.
 * 4. Retains ONLY `{ crashedModule, version, exceptionCode, topFrames, timestampIso, dumpId, scrubbed: true }`.
 * 5. Scrubs all file paths, usernames, home dirs, tokens, emails, IPs, and secret canaries via
 *    `crashReport.ts` + `supportBundle.ts` scrubbers and verifies `auditCrashReportPii`.
 * 6. Immediately purges raw `.dmp` files after summary extraction AND prunes any unprocessed
 *    `.dmp` older than 7 days (`CRASHPAD_RETENTION_MS`).
 */

/** Environment variable overriding the Crashpad `.dmp` directory (for isolated tests/E2E). */
export const CRASH_DUMPS_DIR_ENV = "ASTRA_CRASH_DUMPS_DIR" as const;

/** Raw `.dmp` retention ceiling before forced pruning (7 days). */
export const CRASHPAD_RETENTION_MS = 7 * 86_400_000;

/** Binary Minidump signature (`'MDMP'` in little-endian: 0x504d444d). */
export const MINIDUMP_SIGNATURE = 0x504d444d;

const MINIDUMP_STREAM_THREAD_LIST = 3;
const MINIDUMP_STREAM_MODULE_LIST = 4;
const MINIDUMP_STREAM_EXCEPTION = 6;
const MINIDUMP_STREAM_SYSTEM_INFO = 7;

const MAX_DMP_READ_BYTES = 64 * 1024 * 1024;
const MAX_TOP_FRAMES = 16;
const MAX_STACKWALK_TIMEOUT_MS = 10_000;

export const CrashpadSummarySchema = z.object({
  dumpId: z.string().min(1).max(64),
  crashedModule: z.string().min(1).max(160),
  version: z.string().min(1).max(64),
  exceptionCode: z.string().min(1).max(96),
  topFrames: z.array(z.string().min(1).max(240)).max(MAX_TOP_FRAMES),
  timestampIso: z.string().min(1).max(64),
  scrubbed: z.literal(true),
});

export type CrashpadSummary = z.infer<typeof CrashpadSummarySchema>;

export interface ParsedMinidumpRaw {
  readonly crashedModule: string;
  readonly version: string;
  readonly exceptionCode: string;
  readonly topFrames: readonly string[];
  readonly timestampIso: string;
  readonly parser: "minidump-stackwalk" | "builtin-mdmp";
}

export interface ProcessCrashpadDumpsOptions {
  readonly dumpsDir?: string;
  readonly appVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowMs?: () => number;
  readonly retentionMs?: number;
  readonly stackwalkBinary?: string | null;
  readonly runStackwalk?: (
    bin: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<string>;
  readonly scrubOptions?: ScrubCrashTextOptions;
  readonly forbiddenLiterals?: readonly string[];
  /** Optional sink called for each extracted scrubbed summary before raw `.dmp` deletion. */
  readonly onSummaryExtracted?: (summary: CrashpadSummary) => Promise<void> | void;
}

export interface ProcessCrashpadDumpsResult {
  readonly dumpsDir: string;
  readonly summaries: CrashpadSummary[];
  readonly purgedRawDumps: number;
  readonly prunedExpiredDumps: number;
  readonly skippedEntries: number;
  readonly parserCounts: {
    readonly minidumpStackwalk: number;
    readonly builtinMdmp: number;
  };
}

const KNOWN_EXCEPTION_NAMES: Readonly<Record<number, string>> = {
  0x00000004: "SIGILL (0x00000004)",
  0x00000005: "SIGTRAP (0x00000005)",
  0x00000006: "SIGABRT (0x00000006)",
  0x00000007: "SIGBUS (0x00000007)",
  0x00000008: "SIGFPE (0x00000008)",
  0x0000000b: "SIGSEGV (0x0000000b)",
  0xc0000005: "EXCEPTION_ACCESS_VIOLATION (0xc0000005)",
  0xc000001d: "EXCEPTION_ILLEGAL_INSTRUCTION (0xc000001d)",
  0xc0000094: "EXCEPTION_INT_DIVIDE_BY_ZERO (0xc0000094)",
  0xc00000fd: "EXCEPTION_STACK_OVERFLOW (0xc00000fd)",
  0x80000003: "EXCEPTION_BREAKPOINT (0x80000003)",
};

/** Resolves the local Crashpad dump directory (respecting `ASTRA_CRASH_DUMPS_DIR`). */
export function resolveCrashDumpsDir(options?: {
  overrideDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string {
  const env = options?.env ?? process.env;
  const rawOverride = options?.overrideDir?.trim() || env[CRASH_DUMPS_DIR_ENV]?.trim();
  if (rawOverride) return resolve(rawOverride);
  return join(
    userCacheDir({
      ...(options?.platform ? { platform: options.platform } : {}),
      env,
    }),
    "crash-dumps",
  );
}

function formatHex32(code: number): string {
  const unsigned = code >>> 0;
  return `0x${unsigned.toString(16).padStart(8, "0")}`;
}

function formatHex64(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function formatExceptionCode(code: number): string {
  const unsigned = code >>> 0;
  return KNOWN_EXCEPTION_NAMES[unsigned] ?? formatHex32(unsigned);
}

function safeModuleBasename(rawName: string): string {
  const normalized = rawName.replaceAll("\\", "/").trim();
  if (!normalized) return "unknown";
  const base = basename(normalized).trim();
  return base || "unknown";
}

function scrubFieldValue(
  raw: string,
  maxLen: number,
  scrubOptions?: ScrubCrashTextOptions,
  forbiddenLiterals: readonly string[] = [],
): string {
  const opts: ScrubCrashTextOptions = {
    ...(scrubOptions ?? {}),
    extraSecrets: [...(scrubOptions?.extraSecrets ?? []), ...forbiddenLiterals],
  };
  let cleaned = scrubCrashText(raw, opts);
  cleaned = scrubCredentialTokens(cleaned);
  cleaned = redactSupportText(
    cleaned,
    [...(opts.extraHostnames ?? []), ...(opts.extraUsernames ?? [])],
    [],
    opts.extraSecrets ?? [],
  ).text;
  // Strip any remaining filesystem directory segments that might leak usernames/dirs.
  cleaned = cleaned
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, "<PATH>/$1")
    .replace(/[A-Za-z]:(?:\\[^\\\s"'<>|]+)+\\([^\\\s"'<>|]+)/g, "<PATH>\\$1")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen);
}

function readMinidumpUtf16String(buf: Buffer, rva: number): string | null {
  if (rva <= 0 || rva + 4 > buf.length) return null;
  const byteLen = buf.readUInt32LE(rva);
  if (byteLen === 0 || byteLen > 4096 || rva + 4 + byteLen > buf.length) return null;
  const raw = buf.subarray(rva + 4, rva + 4 + byteLen).toString("utf16le");
  const nulIdx = raw.indexOf("\0");
  return nulIdx >= 0 ? raw.slice(0, nulIdx) : raw;
}

interface MdmpModuleEntry {
  baseOfImage: bigint;
  sizeOfImage: bigint;
  moduleName: string;
  version: string | null;
}

function parseModuleListStream(buf: Buffer, rva: number, size: number): MdmpModuleEntry[] {
  if (rva < 0 || size < 4 || rva + 4 > buf.length) return [];
  const count = Math.min(buf.readUInt32LE(rva), 1024);
  const entrySize = 108; // sizeof(MINIDUMP_MODULE)
  const modules: MdmpModuleEntry[] = [];
  let cursor = rva + 4;
  for (let i = 0; i < count; i += 1) {
    if (cursor + entrySize > buf.length || cursor + entrySize > rva + size) break;
    const baseOfImage = buf.readBigUInt64LE(cursor);
    const sizeOfImage = BigInt(buf.readUInt32LE(cursor + 8));
    const moduleNameRva = buf.readUInt32LE(cursor + 20);
    // VS_FIXEDFILEINFO starts at offset 24 (signature 0xFEEF04BD at +24, FileVersionMS at +32, LS at +36)
    const vsSig = buf.readUInt32LE(cursor + 24);
    let version: string | null = null;
    if (vsSig === 0xfeef04bd) {
      const ms = buf.readUInt32LE(cursor + 32);
      const ls = buf.readUInt32LE(cursor + 36);
      const v1 = (ms >>> 16) & 0xffff;
      const v2 = ms & 0xffff;
      const v3 = (ls >>> 16) & 0xffff;
      const v4 = ls & 0xffff;
      if (v1 || v2 || v3 || v4) {
        version = `${v1}.${v2}.${v3}.${v4}`;
      }
    }
    const rawName = readMinidumpUtf16String(buf, moduleNameRva) ?? "unknown";
    modules.push({
      baseOfImage,
      sizeOfImage,
      moduleName: safeModuleBasename(rawName),
      version,
    });
    cursor += entrySize;
  }
  return modules;
}

function resolveAddressFrame(
  addr: bigint,
  modules: readonly MdmpModuleEntry[],
): { moduleName: string; frame: string } {
  for (const mod of modules) {
    if (addr >= mod.baseOfImage && addr < mod.baseOfImage + mod.sizeOfImage) {
      const offset = addr - mod.baseOfImage;
      return {
        moduleName: mod.moduleName,
        frame: `${mod.moduleName}+${formatHex64(offset)}`,
      };
    }
  }
  return {
    moduleName: "unknown",
    frame: `unknown@${formatHex64(addr)}`,
  };
}

function parseThreadStackAddresses(
  buf: Buffer,
  rva: number,
  size: number,
  targetThreadId: number | null,
  modules: readonly MdmpModuleEntry[],
): string[] {
  if (rva < 0 || size < 4 || rva + 4 > buf.length) return [];
  const count = Math.min(buf.readUInt32LE(rva), 256);
  const threadSize = 48; // sizeof(MINIDUMP_THREAD)
  const frames: string[] = [];
  let cursor = rva + 4;
  for (let i = 0; i < count; i += 1) {
    if (cursor + threadSize > buf.length || cursor + threadSize > rva + size) break;
    const threadId = buf.readUInt32LE(cursor);
    // Stack MINIDUMP_MEMORY_DESCRIPTOR starts at offset 24: StartOfMemoryRange (u64), DataSize (u32), Rva (u32)
    const stackSize = buf.readUInt32LE(cursor + 32);
    const stackRva = buf.readUInt32LE(cursor + 36);
    if (targetThreadId === null || threadId === targetThreadId) {
      if (stackRva > 0 && stackSize >= 8 && stackRva + stackSize <= buf.length) {
        const scanEnd = Math.min(stackRva + stackSize, stackRva + 4096);
        for (let p = stackRva; p + 8 <= scanEnd && frames.length < MAX_TOP_FRAMES; p += 8) {
          const word = buf.readBigUInt64LE(p);
          const matched = modules.find(
            (m) => word >= m.baseOfImage && word < m.baseOfImage + m.sizeOfImage,
          );
          if (matched) {
            const label = `${matched.moduleName}+${formatHex64(word - matched.baseOfImage)}`;
            if (!frames.includes(label)) frames.push(label);
          }
        }
      }
      if (targetThreadId !== null) break;
    }
    cursor += threadSize;
  }
  return frames;
}

/**
 * Pure-TypeScript binary Minidump (`MDMP` `0x504d444d`) parser fallback when
 * `minidump-stackwalk` is unavailable on PATH. Extracts timestamp, exception code/address,
 * module table (basenames only), crashed module resolution, and stack frame offsets.
 */
export function parseMinidumpBuffer(
  bytes: Uint8Array,
  options?: { appVersion?: string; fallbackTimestampMs?: number },
): ParsedMinidumpRaw | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 32) return null;
  const sig = buf.readUInt32LE(0);
  if (sig !== MINIDUMP_SIGNATURE) return null;

  const streamCount = Math.min(buf.readUInt32LE(8), 256);
  const streamDirRva = buf.readUInt32LE(12);
  const timeDateStamp = buf.readUInt32LE(20);

  if (streamDirRva < 32 || streamDirRva + streamCount * 12 > buf.length) {
    return null;
  }

  let exceptionCodeNum: number | null = null;
  let exceptionAddress: bigint | null = null;
  let crashingThreadId: number | null = null;
  let modules: MdmpModuleEntry[] = [];
  let threadListDir: { rva: number; size: number } | null = null;
  let hasSystemInfo = false;

  for (let i = 0; i < streamCount; i += 1) {
    const entryOff = streamDirRva + i * 12;
    const streamType = buf.readUInt32LE(entryOff);
    const dataSize = buf.readUInt32LE(entryOff + 4);
    const dataRva = buf.readUInt32LE(entryOff + 8);
    if (dataRva === 0 || dataSize === 0 || dataRva + dataSize > buf.length) continue;

    if (streamType === MINIDUMP_STREAM_EXCEPTION && dataSize >= 32) {
      // MINIDUMP_EXCEPTION_STREAM: ThreadId(u32 @ 0), __alignment(u32 @ 4),
      // ExceptionRecord: ExceptionCode(u32 @ 8), ExceptionFlags(u32 @ 12),
      // ExceptionRecord(u64 @ 16), ExceptionAddress(u64 @ 24)
      crashingThreadId = buf.readUInt32LE(dataRva);
      exceptionCodeNum = buf.readUInt32LE(dataRva + 8);
      exceptionAddress = buf.readBigUInt64LE(dataRva + 24);
    } else if (streamType === MINIDUMP_STREAM_MODULE_LIST) {
      modules = parseModuleListStream(buf, dataRva, dataSize);
    } else if (streamType === MINIDUMP_STREAM_THREAD_LIST) {
      threadListDir = { rva: dataRva, size: dataSize };
    } else if (streamType === MINIDUMP_STREAM_SYSTEM_INFO) {
      hasSystemInfo = true;
    }
  }

  const topFrames: string[] = [];
  let crashedModule = modules[0]?.moduleName ?? "unknown";

  if (exceptionAddress !== null) {
    const resolved = resolveAddressFrame(exceptionAddress, modules);
    if (resolved.moduleName !== "unknown") {
      crashedModule = resolved.moduleName;
    }
    topFrames.push(resolved.frame);
  }

  if (threadListDir && modules.length > 0) {
    const stackFrames = parseThreadStackAddresses(
      buf,
      threadListDir.rva,
      threadListDir.size,
      crashingThreadId,
      modules,
    );
    for (const f of stackFrames) {
      if (!topFrames.includes(f) && topFrames.length < MAX_TOP_FRAMES) {
        topFrames.push(f);
      }
    }
  }

  if (topFrames.length === 0) {
    topFrames.push(hasSystemInfo ? `${crashedModule}+0x0` : "unknown+0x0");
  }

  const tsMs =
    timeDateStamp > 0
      ? timeDateStamp * 1000
      : (options?.fallbackTimestampMs ?? Date.now());

  const version =
    options?.appVersion?.trim() ||
    modules.find((m) => m.moduleName === crashedModule && m.version)?.version ||
    "unknown";

  return {
    crashedModule,
    version,
    exceptionCode:
      exceptionCodeNum !== null ? formatExceptionCode(exceptionCodeNum) : "UNKNOWN_EXCEPTION",
    topFrames,
    timestampIso: new Date(tsMs).toISOString(),
    parser: "builtin-mdmp",
  };
}

/** Parses JSON emitted by `minidump-stackwalk --json <dmpPath>`. */
export function parseMinidumpStackwalkJson(
  stdout: string,
  options?: { appVersion?: string; fallbackTimestampMs?: number },
): ParsedMinidumpRaw | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const crashInfo =
    typeof obj["crash_info"] === "object" && obj["crash_info"] !== null
      ? (obj["crash_info"] as Record<string, unknown>)
      : null;
  const crashingThread =
    typeof obj["crashing_thread"] === "object" && obj["crashing_thread"] !== null
      ? (obj["crashing_thread"] as Record<string, unknown>)
      : null;

  const rawFrames = Array.isArray(crashingThread?.["frames"])
    ? (crashingThread["frames"] as Record<string, unknown>[])
    : [];

  const topFrames: string[] = [];
  let firstModule: string | null = null;
  for (const frame of rawFrames.slice(0, MAX_TOP_FRAMES)) {
    if (typeof frame !== "object" || frame === null) continue;
    const modRaw = typeof frame["module"] === "string" ? frame["module"] : "";
    const mod = modRaw ? safeModuleBasename(modRaw) : "unknown";
    if (!firstModule && mod !== "unknown") firstModule = mod;
    const fnName = typeof frame["function"] === "string" && frame["function"].trim()
      ? frame["function"].trim()
      : null;
    const modOff = typeof frame["module_offset"] === "string" && frame["module_offset"].trim()
      ? frame["module_offset"].trim()
      : null;
    const formatted = fnName
      ? `${mod}!${fnName}`
      : modOff
        ? `${mod}+${modOff}`
        : mod;
    topFrames.push(formatted);
  }

  const exceptionCode =
    typeof crashInfo?.["type"] === "string" && crashInfo["type"].trim()
      ? crashInfo["type"].trim()
      : "UNKNOWN_EXCEPTION";
  const mainModuleName =
    typeof obj["main_module"] === "number" &&
    Array.isArray(obj["modules"]) &&
    typeof (obj["modules"][obj["main_module"]] as Record<string, unknown> | undefined)?.["filename"] === "string"
      ? safeModuleBasename(
          String((obj["modules"][obj["main_module"]] as Record<string, unknown>)["filename"]),
        )
      : null;
  const crashedModule = firstModule ?? mainModuleName ?? "unknown";
  if (topFrames.length === 0) {
    topFrames.push(`${crashedModule}+0x0`);
  }

  const tsSec =
    typeof obj["system_info"] === "object" &&
    obj["system_info"] !== null &&
    typeof (obj["system_info"] as Record<string, unknown>)["cpu_count"] === "number" &&
    typeof obj["crash_time"] === "number"
      ? (obj["crash_time"] as number)
      : typeof obj["crash_time"] === "number"
        ? (obj["crash_time"] as number)
        : null;
  const tsMs =
    tsSec !== null && Number.isFinite(tsSec) && tsSec > 0
      ? tsSec * 1000
      : (options?.fallbackTimestampMs ?? Date.now());

  return {
    crashedModule,
    version: options?.appVersion?.trim() || "unknown",
    exceptionCode,
    topFrames,
    timestampIso: new Date(tsMs).toISOString(),
    parser: "minidump-stackwalk",
  };
}

/**
 * Scrubs a raw parsed minidump summary into a zero-PII `CrashpadSummary` retaining ONLY
 * `{ crashedModule, version, exceptionCode, topFrames, timestampIso, dumpId, scrubbed: true }`.
 */
export function buildScrubbedCrashpadSummary(
  parsed: ParsedMinidumpRaw,
  options?: {
    dumpId?: string;
    scrubOptions?: ScrubCrashTextOptions;
    forbiddenLiterals?: readonly string[];
  },
): CrashpadSummary {
  const forbidden = options?.forbiddenLiterals ?? [];
  const scrub = (text: string, maxLen: number): string =>
    scrubFieldValue(text, maxLen, options?.scrubOptions, forbidden);

  let crashedModule = scrub(safeModuleBasename(parsed.crashedModule), 160) || "unknown";
  let version = scrub(parsed.version || "unknown", 64) || "unknown";
  let exceptionCode = scrub(parsed.exceptionCode || "UNKNOWN_EXCEPTION", 96) || "UNKNOWN_EXCEPTION";
  let topFrames = parsed.topFrames
    .slice(0, MAX_TOP_FRAMES)
    .map((f) => scrub(f, 240))
    .filter((f) => f.length > 0);
  if (topFrames.length === 0) topFrames = ["unknown+0x0"];

  const dumpId =
    options?.dumpId && /^[A-Za-z0-9._-]{1,64}$/.test(options.dumpId)
      ? options.dumpId
      : `dmp-${randomUUID().slice(0, 12)}`;
  const timestampIso = Number.isFinite(Date.parse(parsed.timestampIso))
    ? new Date(parsed.timestampIso).toISOString()
    : new Date().toISOString();

  // Independent zero-PII audit fail-safe: if any field still trips PII/forbidden literal checks,
  // replace that field with a redacted placeholder so ZERO secrets/PII ever escape.
  const auditField = (val: string, fallback: string): string => {
    const audit = auditCrashReportPii(val, forbidden);
    return audit.passed ? val : fallback;
  };
  crashedModule = auditField(crashedModule, "<REDACTED_MODULE>");
  version = auditField(version, "unknown");
  exceptionCode = auditField(exceptionCode, "UNKNOWN_EXCEPTION");
  topFrames = topFrames.map((f, idx) => auditField(f, `<REDACTED_FRAME_${idx}>`));

  return CrashpadSummarySchema.parse({
    dumpId,
    crashedModule,
    version,
    exceptionCode,
    topFrames,
    timestampIso,
    scrubbed: true,
  });
}

async function defaultRunStackwalk(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync(bin, [...args], {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function collectDmpFiles(rootDir: string): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  const subdirsToScan = [rootDir, join(rootDir, "completed"), join(rootDir, "pending"), join(rootDir, "new")];
  for (const dir of subdirsToScan) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith(".dmp")) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      found.push(join(dir, entry.name));
    }
  }
  return found.sort();
}

/**
 * Scans local Crashpad `.dmp` files, prunes any unprocessed `.dmp` older than 7 days,
 * extracts zero-PII summaries (via `minidump-stackwalk --json` with pure-TS `MDMP` fallback),
 * and IMMEDIATELY purges each processed raw `.dmp` file from disk.
 *
 * Strictly local-first: performs ZERO outbound network requests and ZERO disk writes when
 * no `.dmp` files are present (preserving `CLM-60` cold-boot silence).
 */
export async function processCrashpadDumps(
  options: ProcessCrashpadDumpsOptions = {},
): Promise<ProcessCrashpadDumpsResult> {
  const env = options.env ?? process.env;
  const dumpsDir = resolveCrashDumpsDir({
    ...(options.dumpsDir ? { overrideDir: options.dumpsDir } : {}),
    env,
  });
  const nowFn = options.nowMs ?? Date.now;
  const nowMs = nowFn();
  const retentionMs = Math.max(1_000, options.retentionMs ?? CRASHPAD_RETENTION_MS);
  const runStackwalk = options.runStackwalk ?? defaultRunStackwalk;
  const stackwalkBin =
    options.stackwalkBinary === null
      ? null
      : (options.stackwalkBinary?.trim() || "minidump-stackwalk");

  const dmpFiles = await collectDmpFiles(dumpsDir);
  const summaries: CrashpadSummary[] = [];
  let purgedRawDumps = 0;
  let prunedExpiredDumps = 0;
  let skippedEntries = 0;
  let minidumpStackwalkCount = 0;
  let builtinMdmpCount = 0;

  for (const dmpPath of dmpFiles) {
    let st;
    try {
      st = await lstat(dmpPath);
    } catch {
      skippedEntries += 1;
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      skippedEntries += 1;
      continue;
    }

    // 1. Prune any unprocessed `.dmp` older than 7 days immediately (along with sibling `.meta`).
    if (nowMs - st.mtimeMs > retentionMs) {
      await unlink(dmpPath).catch(() => undefined);
      await unlink(dmpPath.replace(/\.dmp$/i, ".meta")).catch(() => undefined);
      prunedExpiredDumps += 1;
      purgedRawDumps += 1;
      continue;
    }

    if (st.size === 0 || st.size > MAX_DMP_READ_BYTES) {
      await unlink(dmpPath).catch(() => undefined);
      purgedRawDumps += 1;
      skippedEntries += 1;
      continue;
    }

    let parsed: ParsedMinidumpRaw | null = null;
    if (stackwalkBin) {
      try {
        const stdout = await runStackwalk(
          stackwalkBin,
          ["--json", dmpPath],
          MAX_STACKWALK_TIMEOUT_MS,
        );
        parsed = parseMinidumpStackwalkJson(stdout, {
          ...(options.appVersion ? { appVersion: options.appVersion } : {}),
          fallbackTimestampMs: st.mtimeMs,
        });
        if (parsed) minidumpStackwalkCount += 1;
      } catch {
        parsed = null;
      }
    }

    let rawBytes: Buffer | null = null;
    if (!parsed) {
      try {
        rawBytes = await readFile(dmpPath);
        parsed = parseMinidumpBuffer(rawBytes, {
          ...(options.appVersion ? { appVersion: options.appVersion } : {}),
          fallbackTimestampMs: st.mtimeMs,
        });
        if (parsed) builtinMdmpCount += 1;
      } catch {
        parsed = null;
      }
    }

    // Deterministic non-identifying dump ID hashed from file name + mtime (never raw filename/path).
    const dumpHash = createHash("sha256")
      .update(`${basename(dmpPath)}:${st.mtimeMs}:${st.size}`, "utf8")
      .digest("hex")
      .slice(0, 12);
    const dumpId = `dmp-${dumpHash}`;

    const summary = parsed
      ? buildScrubbedCrashpadSummary(parsed, {
          dumpId,
          ...(options.scrubOptions ? { scrubOptions: options.scrubOptions } : {}),
          ...(options.forbiddenLiterals ? { forbiddenLiterals: options.forbiddenLiterals } : {}),
        })
      : buildScrubbedCrashpadSummary(
          {
            crashedModule: "unknown",
            version: options.appVersion?.trim() || "unknown",
            exceptionCode: "UNPARSED_MINIDUMP",
            topFrames: ["unknown+0x0"],
            timestampIso: new Date(st.mtimeMs).toISOString(),
            parser: "builtin-mdmp",
          },
          {
            dumpId,
            ...(options.scrubOptions ? { scrubOptions: options.scrubOptions } : {}),
            ...(options.forbiddenLiterals ? { forbiddenLiterals: options.forbiddenLiterals } : {}),
          },
        );

    if (options.onSummaryExtracted) {
      await options.onSummaryExtracted(summary);
    }
    summaries.push(summary);

    // Immediately purge raw `.dmp` file (and sibling Crashpad `.meta`) after summary extraction!
    await unlink(dmpPath).catch(() => undefined);
    await unlink(dmpPath.replace(/\.dmp$/i, ".meta")).catch(() => undefined);
    purgedRawDumps += 1;
    if (rawBytes) rawBytes.fill(0);
  }

  return {
    dumpsDir,
    summaries,
    purgedRawDumps,
    prunedExpiredDumps,
    skippedEntries,
    parserCounts: {
      minidumpStackwalk: minidumpStackwalkCount,
      builtinMdmp: builtinMdmpCount,
    },
  };
}
