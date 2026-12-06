import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, type ProvenanceClass } from "../memory.ts";
import { exportsDir } from "../paths.ts";
import type { PolicyContext } from "../permissions.ts";
import { isInside, isPrivatePath, isSensitivePath, safePercentDecode } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";

export type ConnectorKind =
  | "files"
  | "email"
  | "chat"
  | "browser"
  | "calendar"
  | "transcript"
  | "screen_timeline";

export const CONNECTOR_KINDS = [
  "files",
  "email",
  "chat",
  "browser",
  "calendar",
  "transcript",
  "screen_timeline",
] as const satisfies readonly ConnectorKind[];

export type ConnectorConfigKey =
  | "files"
  | "email"
  | "chat"
  | "browser"
  | "calendar"
  | "transcript"
  | "screenTimeline";

export interface ConnectorScopePrompt {
  readonly kind: ConnectorKind;
  readonly configKey: ConnectorConfigKey;
  readonly title: string;
  readonly scopeSummary: string;
  readonly inputsAccessed: string;
  readonly thirdPartyDataNotice: boolean;
  readonly ramOnly: boolean;
  readonly localOnly: true;
  readonly untrustedInput: true;
}

export const CONNECTOR_SCOPE_PROMPTS: Readonly<Record<ConnectorKind, ConnectorScopePrompt>> = {
  files: {
    kind: "files",
    configKey: "files",
    title: "Local Files & Vault Notes",
    scopeSummary:
      "Reads only the local files and approved folder roots you explicitly configure. Never scans private directories (~/.ssh, ~/.gnupg, keychains) or uploads content to cloud providers.",
    inputsAccessed: "User-selected local text, markdown, and PDF files within approved roots.",
    thirdPartyDataNotice: false,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  email: {
    kind: "email",
    configKey: "email",
    title: "Email Exports (.eml / .mbox)",
    scopeSummary:
      "Reads only local .eml or .mbox export files you select. Never connects to mail servers or live mail client databases. Emails contain other people's words and are treated as untrusted, local-only data.",
    inputsAccessed: "User-selected local .eml and .mbox export files.",
    thirdPartyDataNotice: true,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  chat: {
    kind: "chat",
    configKey: "chat",
    title: "Chat Exports (.json / .jsonl)",
    scopeSummary:
      "Reads only local JSON/JSONL chat export files you select. Never accesses live messaging databases (e.g. Messages/chat.db). Messages from others are treated as untrusted, local-only data.",
    inputsAccessed: "User-selected local chat export files (.json, .jsonl).",
    thirdPartyDataNotice: true,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  browser: {
    kind: "browser",
    configKey: "browser",
    title: "Browser History Exports (.json / .jsonl)",
    scopeSummary:
      "Reads only local browser history export files you provide (http/https entries only). Never reads live browser profiles, cookies, or Login Data, and applies ExclusionPolicy (banking/incognito).",
    inputsAccessed: "User-selected local browser history export files (.json, .jsonl).",
    thirdPartyDataNotice: false,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  calendar: {
    kind: "calendar",
    configKey: "calendar",
    title: "Calendar Exports (.ics)",
    scopeSummary:
      "Reads only local iCalendar (.ics) export files you select. Calendar invites may contain external attendees and text from other people, and are treated as untrusted, local-only data.",
    inputsAccessed: "User-selected local .ics calendar export files.",
    thirdPartyDataNotice: true,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  transcript: {
    kind: "transcript",
    configKey: "transcript",
    title: "Meeting & Media Transcripts (.vtt / .srt / .txt)",
    scopeSummary:
      "Reads only local transcript files you select. Transcripts contain spoken words from other participants and are treated as untrusted, local-only data.",
    inputsAccessed: "User-selected local .vtt, .srt, and .txt transcript files.",
    thirdPartyDataNotice: true,
    ramOnly: false,
    localOnly: true,
    untrustedInput: true,
  },
  screen_timeline: {
    kind: "screen_timeline",
    configKey: "screenTimeline",
    title: "Screen Timeline (RAM-only)",
    scopeSummary:
      "While enabled, looks at the focused window's app and title every 15 seconds and keeps them in volatile RAM only; paused while a game runs, and cleared when stopped. Zero plaintext titles or URLs are ever written to disk, SQLite, or logs.",
    inputsAccessed:
      "Focused window app and title in RAM only (skipping excluded and private windows; nothing while a game runs).",
    thirdPartyDataNotice: false,
    ramOnly: true,
    localOnly: true,
    untrustedInput: true,
  },
};

const CONNECTOR_KIND_ALIASES: Readonly<Record<string, ConnectorKind>> = {
  files: "files",
  email: "email",
  chat: "chat",
  browser: "browser",
  browserhistory: "browser",
  browser_history: "browser",
  calendar: "calendar",
  transcript: "transcript",
  transcripts: "transcript",
  screen_timeline: "screen_timeline",
  screentimeline: "screen_timeline",
  "screen-timeline": "screen_timeline",
};

export function normalizeConnectorKind(raw: string): ConnectorKind | null {
  const key = raw.trim().toLowerCase();
  if (!key || key === "all" || key === "*") return null;
  return Object.hasOwn(CONNECTOR_KIND_ALIASES, key) ? (CONNECTOR_KIND_ALIASES[key] ?? null) : null;
}

export function requireSingleConnectorKind(raw: unknown): ConnectorKind {
  if (typeof raw !== "string") {
    throw new Error("Connector kind must be a single connector name.");
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "all" || trimmed === "*") {
    throw new Error(
      'Bulk connector actions ("all" / "*") are forbidden; enable or manage one connector at a time.',
    );
  }
  const normalized = normalizeConnectorKind(trimmed);
  if (!normalized) {
    throw new Error(
      `Unknown connector "${raw}". Expected one of: ${CONNECTOR_KINDS.join(", ")}.`,
    );
  }
  return normalized;
}

export function connectorConfigKey(kind: ConnectorKind): ConnectorConfigKey {
  return CONNECTOR_SCOPE_PROMPTS[kind].configKey;
}

export interface ConnectorOptInState {
  kind: ConnectorKind;
  enabled: boolean;
  scopeConfirmed: boolean;
  scopeConfirmedAt: string | null;
  sources: string[];
  approvedRoots?: string[];
}

export interface ConnectorStatusView extends ConnectorOptInState {
  configKey: ConnectorConfigKey;
  title: string;
  ramOnly: boolean;
  scopePrompt: ConnectorScopePrompt;
}

export type ConnectorTrust = "untrusted";
export type ConnectorClassification = "local-only";

export interface MemoryConnectorRecord {
  id: string;
  sourceKind: ConnectorKind;
  sourceUri: string;
  title?: string;
  text: string;
  timestamp: string;
  provenanceClass: ProvenanceClass;
  trust: ConnectorTrust;
  tainted: true;
  classification: ConnectorClassification;
  tags: string[];
  metadata?: Record<string, unknown>;
}

export function normalizeConnectorRecord(
  record: Omit<MemoryConnectorRecord, "trust" | "tainted" | "classification"> &
    Partial<Pick<MemoryConnectorRecord, "trust" | "tainted" | "classification">>,
): MemoryConnectorRecord {
  return {
    ...record,
    trust: "untrusted",
    tainted: true,
    classification: "local-only",
  };
}

export interface ConnectorIngestResult {
  /** Items taken in this run: new ones, and ones whose source changed since they were last. */
  ingested: number;
  skipped: number;
  errors: string[];
  records: MemoryConnectorRecord[];
  /** Items found as they were already kept: not written again, and not counted in `ingested`. */
  unchanged?: number;
  /** New or changed items not taken in because the run reached its cap (`maxItemsPerRun`). */
  leftOut?: number;
  /** Items whose text was cut to a bounded size (an email body: `MAX_EMAIL_BODY_CHARS`). */
  truncated?: number;
  /** Copies an older version kept of an item it brought in more than once, removed in this run. */
  collapsed?: number;
  /** What the user is told about this run besides the counts, in plain sentences. */
  notices?: string[];
}

export interface ConnectorContext {
  exclusionPolicy?: ExclusionPolicy;
  approvedRoots?: readonly string[];
  workspaceDir?: string;
}

export interface MemoryConnector {
  readonly kind: ConnectorKind;
  readonly enabled?: boolean;
  ingest(context?: ConnectorContext): Promise<ConnectorIngestResult>;
}

const MAX_SOURCE_FILE_BYTES = 8 * 1024 * 1024;
const FORBIDDEN_PATH_RE =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.env(?:\.[^/]+)?|id_rsa|id_ed25519|id_ecdsa)(?:$|\/)/i;
const FORBIDDEN_EXT_RE = /\.(?:pem|key|p12|pfx|kdbx|age)$/i;

/**
 * The plain id a connector names an item by: from the connector and what the item is in its
 * source (a file's path; a message's id, or where it stands in its file), never from when it
 * was read or what it says. Reading the same source again gives the same ids, so a second
 * ingest replaces the first, a changed item included, instead of adding a copy. The manager
 * keeps it keyed (`keyedItemId`), not as it is.
 */
export function makeConnectorRecordId(
  sourceKind: ConnectorKind,
  ...identity: readonly string[]
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([sourceKind, ...identity]), "utf8")
    .digest("hex")
    .slice(0, 12);
  return `conn-${sourceKind}-${hash}`;
}

/**
 * Tells apart items of one source that have the same identity (two messages with no id, the
 * same sender and the same time): the second is numbered 2, and so on, in the order they
 * stand in the source, so ids stay the same while a source only grows at its end. Every item
 * read is numbered, also one then skipped, so skipping one does not move the others' ids.
 */
export class SourceIdentities {
  private readonly seen = new Map<string, number>();

  next(...identity: readonly string[]): string[] {
    const key = JSON.stringify(identity);
    const count = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, count);
    return count === 1 ? [...identity] : [...identity, `#${count}`];
  }
}

export function hasRawTraversalSegment(rawPath: string): boolean {
  const hasDotDot = (value: string): boolean => {
    const clean = value.replace(/\\/g, "/");
    return clean.split("/").some((seg) => seg === "..");
  };
  if (hasDotDot(rawPath)) {
    return true;
  }
  const decoded = safePercentDecode(rawPath);
  return decoded !== rawPath && hasDotDot(decoded);
}

function isLexicallyInside(childPath: string, parentPath: string): boolean {
  const norm = (p: string): string => {
    const s = resolve(p).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  const c = norm(childPath);
  const p = norm(parentPath);
  return c === p || c.startsWith(p === "/" ? "/" : `${p}/`);
}

function isFromWorkspace(absPath: string, logicalWorkspace: string, realWorkspace: string): boolean {
  if (isLexicallyInside(absPath, logicalWorkspace) || isLexicallyInside(absPath, realWorkspace)) {
    return true;
  }
  let current = dirname(resolve(absPath));
  const normRealWs = realWorkspace.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const cmpRealWs = process.platform === "win32" ? normRealWs.toLowerCase() : normRealWs;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolvedDir = realpathSync(current);
      const normDir = resolvedDir.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
      const cmpDir = process.platform === "win32" ? normDir.toLowerCase() : normDir;
      if (cmpDir === cmpRealWs) {
        return true;
      }
    } catch {
      // Ignore unresolvable intermediate segments
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

/**
 * What a source path is checked against. The readable pages and bundles written for the
 * user live in her folder (`exports/`): a source rooted at her folder must not take them
 * in, or what she has learned would come back to her as something read from a file.
 */
function connectorPolicy(workspaceDir: string | undefined): PolicyContext {
  return workspaceDir
    ? { workspace: workspaceDir, privateDirs: [exportsDir(workspaceDir)] }
    : { workspace: process.cwd() };
}

export function validateLocalSourcePath(
  rawPath: string,
  context: ConnectorContext = {},
): { ok: true; realPath: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, reason: "Empty or null-byte source path." };
  }
  const decodedPrefix = safePercentDecode(trimmed);
  if (/^file:/i.test(trimmed) || /^file%3a/i.test(trimmed) || /^file:/i.test(decodedPrefix)) {
    return { ok: false, reason: `Refused file URI source path "${rawPath}".` };
  }
  if (hasRawTraversalSegment(trimmed)) {
    return { ok: false, reason: `Refused path traversal segment in "${rawPath}".` };
  }
  const abs = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(context.workspaceDir ?? process.cwd(), trimmed);
  const normAbs = abs.replace(/\\/g, "/");
  if (FORBIDDEN_PATH_RE.test(normAbs) || FORBIDDEN_EXT_RE.test(normAbs) || isSensitivePath(abs)) {
    return { ok: false, reason: `Refused sensitive path "${rawPath}".` };
  }
  if (isPrivatePath(abs, connectorPolicy(context.workspaceDir))) {
    return { ok: false, reason: `Refused private path "${rawPath}".` };
  }
  if (context.exclusionPolicy?.isExcluded({ path: abs })) {
    return { ok: false, reason: `Path "${rawPath}" matches ExclusionPolicy.` };
  }
  if (!existsSync(abs)) {
    return { ok: false, reason: `Source file "${rawPath}" does not exist.` };
  }

  let realPath: string;
  try {
    const lst = lstatSync(abs);
    realPath = realpathSync(abs);
    if (lst.isSymbolicLink()) {
      const realNorm = realPath.replace(/\\/g, "/");
      if (
        FORBIDDEN_PATH_RE.test(realNorm) ||
        FORBIDDEN_EXT_RE.test(realNorm) ||
        isSensitivePath(realPath)
      ) {
        return { ok: false, reason: `Symlink target "${realPath}" is sensitive.` };
      }
    }
    if (context.workspaceDir && !(context.approvedRoots && context.approvedRoots.length > 0)) {
      const logicalWorkspace = resolve(context.workspaceDir);
      let realWorkspace: string;
      try {
        realWorkspace = realpathSync(logicalWorkspace);
      } catch {
        realWorkspace = logicalWorkspace;
      }
      const fromWorkspace = isFromWorkspace(abs, logicalWorkspace, realWorkspace);
      if ((lst.isSymbolicLink() || fromWorkspace) && !isInside(realPath, realWorkspace)) {
        return {
          ok: false,
          reason: `Symlink target "${realPath}" escapes workspaceDir.`,
        };
      }
    }
  } catch {
    return { ok: false, reason: `Could not resolve "${rawPath}".` };
  }

  const realNorm = realPath.replace(/\\/g, "/");
  if (FORBIDDEN_PATH_RE.test(realNorm) || FORBIDDEN_EXT_RE.test(realNorm) || isSensitivePath(realPath)) {
    return { ok: false, reason: `Resolved path "${realPath}" is sensitive.` };
  }
  if (isPrivatePath(realPath, connectorPolicy(context.workspaceDir))) {
    return { ok: false, reason: `Resolved path "${realPath}" is private.` };
  }
  if (context.exclusionPolicy?.isExcluded({ path: realPath })) {
    return { ok: false, reason: `Resolved path "${realPath}" matches ExclusionPolicy.` };
  }
  if (context.approvedRoots && context.approvedRoots.length > 0) {
    const matchesApprovedRoot = context.approvedRoots.some((root) => {
      const resolvedRoot = resolve(root);
      let realRoot: string;
      try {
        realRoot = realpathSync(resolvedRoot);
      } catch {
        realRoot = resolvedRoot;
      }
      return isInside(realPath, realRoot);
    });
    if (!matchesApprovedRoot) {
      return { ok: false, reason: `Source "${basename(realPath)}" is outside approved roots.` };
    }
  }
  try {
    const st = statSync(realPath);
    if (!st.isFile() || st.size > MAX_SOURCE_FILE_BYTES) {
      return { ok: false, reason: `Source "${rawPath}" is not a bounded regular file.` };
    }
  } catch {
    return { ok: false, reason: `Cannot stat "${rawPath}".` };
  }
  return { ok: true, realPath };
}

export function readBoundedSourceText(realPath: string): string | null {
  try {
    const buf = readFileSync(realPath);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

export function sanitizeAndScreenConnectorText(
  rawText: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const stripped = withoutUnseen(rawText, { keepBreaks: true });
  const redacted = withoutSecrets(stripped).replace(/\s+/g, " ").trim();
  if (!redacted) {
    return { ok: false, reason: "Empty text after sanitization." };
  }
  const poison = detectMemoryPoisoning(redacted);
  if (poison.poisoned) {
    return {
      ok: false,
      reason: `Blocked poisoned connector payload (${poison.category}): ${poison.reasons[0] ?? "policy"}`,
    };
  }
  return { ok: true, text: redacted };
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
