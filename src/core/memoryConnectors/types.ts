import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, type ProvenanceClass } from "../memory.ts";
import { isInside, isPrivatePath, isSensitivePath } from "../riskRules.ts";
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

export interface MemoryConnectorRecord {
  id: string;
  sourceKind: ConnectorKind;
  sourceUri: string;
  title?: string;
  text: string;
  timestamp: string;
  provenanceClass: ProvenanceClass;
  tags: string[];
  metadata?: Record<string, unknown>;
}

export interface ConnectorIngestResult {
  ingested: number;
  skipped: number;
  errors: string[];
  records: MemoryConnectorRecord[];
}

export interface ConnectorContext {
  exclusionPolicy?: ExclusionPolicy;
  approvedRoots?: readonly string[];
  workspaceDir?: string;
}

export interface MemoryConnector {
  readonly kind: ConnectorKind;
  ingest(context?: ConnectorContext): Promise<ConnectorIngestResult>;
}

const MAX_SOURCE_FILE_BYTES = 8 * 1024 * 1024;
const FORBIDDEN_PATH_RE =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.env(?:\.[^/]+)?|id_rsa|id_ed25519|id_ecdsa)(?:$|\/)/i;
const FORBIDDEN_EXT_RE = /\.(?:pem|key|p12|pfx|kdbx|age)$/i;

export function makeConnectorRecordId(
  sourceKind: ConnectorKind,
  sourceUri: string,
  timestamp: string,
  text: string,
): string {
  const hash = createHash("sha256")
    .update(`${sourceKind}\u0000${sourceUri}\u0000${timestamp}\u0000${text}`, "utf8")
    .digest("hex")
    .slice(0, 12);
  return `conn-${sourceKind}-${hash}`;
}

export function hasRawTraversalSegment(rawPath: string): boolean {
  const clean = rawPath.replace(/\\/g, "/");
  return clean.split("/").some((seg) => seg === "..");
}

export function validateLocalSourcePath(
  rawPath: string,
  context: ConnectorContext = {},
): { ok: true; realPath: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, reason: "Empty or null-byte source path." };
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
  if (isPrivatePath(abs, { workspace: context.workspaceDir ?? process.cwd() })) {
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
  } catch {
    return { ok: false, reason: `Could not resolve "${rawPath}".` };
  }

  const realNorm = realPath.replace(/\\/g, "/");
  if (FORBIDDEN_PATH_RE.test(realNorm) || FORBIDDEN_EXT_RE.test(realNorm) || isSensitivePath(realPath)) {
    return { ok: false, reason: `Resolved path "${realPath}" is sensitive.` };
  }
  if (context.exclusionPolicy?.isExcluded({ path: realPath })) {
    return { ok: false, reason: `Resolved path "${realPath}" matches ExclusionPolicy.` };
  }
  if (context.approvedRoots && context.approvedRoots.length > 0) {
    if (!context.approvedRoots.some((root) => isInside(realPath, root))) {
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
