import { constants as fsConstants, readFileSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import { dataDir } from "../paths.ts";
import { isInside, isSensitivePath } from "../riskRules.ts";
import {
  makeLiveConnectorTaint,
  sanitizeUntrustedConnectorText,
  type LiveConnectorTaintEnvelope,
} from "./connectorTransport.ts";

/**
 * SA-8 Live Local Obsidian/Markdown `VaultRagIndex`.
 *
 * SECURITY & PRIVACY INVARIANTS:
 * 1. Strictly READ-ONLY: zero write/create/rename/unlink calls on the user's vault.
 * 2. Hard filesystem safety:
 *    - Rejects UNC/SMB/NFS/network paths via `isNetworkPath` + URI/mount checks.
 *    - Rejects any vault root inside (or equal to) sealed `dataDir` or sensitive directories.
 *    - Refuses symlinks during walk (`lstat`) and enforces `realpath` root confinement.
 *    - Opens EVERY markdown file strictly through `openNoFollow(..., O_RDONLY)` + `fstat` check.
 *    - Skips hidden files/folders (`.git`, `.env`, `.obsidian`, `.ssh`, etc.) and secret files.
 * 3. Strict taint & privacy lock:
 *    - Every retrieved snippet carries `readOutsideText: true`, `localOnly: true`,
 *      `cloudEgressBlocked: true`, `lanOwnerHandoffBlocked: true`, `sourceKind: "vault_rag"`,
 *      `provenanceClass: "outside_tainted"`, `trust: "untrusted"`, `tainted: true`,
 *      `outside: true` — permanently excluded from Dreaming 2.0 (`isCleanForDreamingPromotion === false`).
 * 4. Instantaneous memory wipe on `handsOff` or encrypted vault lock (`clearIndex`).
 */

export const VAULT_RAG_CONNECTOR_KIND = "vault_rag" as const;

const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHUNK_CHARS = 800;
const DEFAULT_MAX_DEPTH = 16;

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown"]);

const SECRET_FILE_NAME_RE =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:credentials|secrets?)\.(?:json|ya?ml|toml|ini|txt|md))$/i;

const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|kdbx|age|crt|cer|der|env)$/i;

const NETWORK_PATH_SCHEME_RE = /^(?:\\\\|\/\/[^/]|smb:\/\/|cifs:\/\/|nfs:\/\/|afp:\/\/|webdav:\/\/|file:\/\/)/i;

const NETWORK_MOUNT_FS_TYPES: ReadonlySet<string> = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb",
  "smb3",
  "smbfs",
  "sshfs",
  "fuse.sshfs",
  "davfs",
  "webdav",
  "glusterfs",
  "ceph",
]);

export type VaultSecurityErrorCode =
  | "NETWORK_PATH_BLOCKED"
  | "VAULT_INSIDE_DATA_DIR"
  | "SENSITIVE_PATH_BLOCKED"
  | "SYMLINK_ESCAPE_BLOCKED"
  | "INVALID_VAULT_ROOT"
  | "HANDS_OFF_ACTIVE"
  | "VAULT_LOCKED";

export class VaultSecurityError extends Error {
  readonly code: VaultSecurityErrorCode;

  constructor(code: VaultSecurityErrorCode, message: string) {
    super(message);
    this.name = "VaultSecurityError";
    this.code = code;
  }
}

export interface VaultRagTaintEnvelope extends LiveConnectorTaintEnvelope {
  readonly readOutsideText: true;
  readonly localOnly: true;
  readonly cloudEgressBlocked: true;
  readonly lanOwnerHandoffBlocked: true;
  readonly sourceKind: "vault_rag";
  readonly provenanceClass: "outside_tainted";
  readonly trust: "untrusted";
  readonly tainted: true;
  readonly outside: true;
  readonly connectorKind: typeof VAULT_RAG_CONNECTOR_KIND;
}

export interface VaultRagDocument {
  id: string;
  relativePath: string;
  title: string;
  tags: string[];
  wikilinks: string[];
  headings: string[];
  chunkCount: number;
  mtimeMs: number;
  sizeBytes: number;
}

export interface VaultRagChunk {
  chunkId: string;
  docId: string;
  relativePath: string;
  title: string;
  heading: string | null;
  tags: string[];
  wikilinks: string[];
  text: string;
  tokens: string[];
  termFreqs: Map<string, number>;
  trigrams: Set<string>;
}

export interface VaultRagSearchHit extends VaultRagTaintEnvelope {
  chunkId: string;
  relativePath: string;
  title: string;
  heading: string | null;
  snippet: string;
  tags: string[];
  wikilinks: string[];
  score: number;
  bm25Score: number;
  trigramScore: number;
}

export interface VaultRagSkippedEntry {
  relativePath: string;
  reason:
    | "symlink_rejected"
    | "hidden_or_secret_rejected"
    | "outside_vault_root"
    | "inside_data_dir"
    | "network_path_rejected"
    | "excluded_by_policy"
    | "oversized_or_binary"
    | "unreadable";
}

export interface VaultRagIndexReport {
  vaultRoot: string;
  documentsIndexed: number;
  chunksIndexed: number;
  skippedCount: number;
  skipped: VaultRagSkippedEntry[];
  indexedAt: string;
}

export interface VaultRagStatus {
  vaultRoot: string | null;
  indexed: boolean;
  documentCount: number;
  chunkCount: number;
  indexedAt: string | null;
  handsOff: boolean;
  vaultLocked: boolean;
  lastClearReason: string | null;
}

export interface VaultRagIndexOptions {
  /** Override sealed Astra `dataDir` path (defaults to `dataDir()` from `paths.ts`). */
  sealedDataDir?: string;
  /** Optional ExclusionPolicy filtering vault paths and snippets. */
  exclusionPolicy?: ExclusionPolicy | null;
  /** Max markdown files indexed per pass (default 2,000). */
  maxFiles?: number;
  /** Max single markdown file size in bytes (default 2 MiB). */
  maxFileBytes?: number;
  /** Max chunk size in characters (default 800). */
  maxChunkChars?: number;
  /** Optional `/proc/mounts`-formatted mount table provider for testing NFS/SMB rejection. */
  mountTableProvider?: () => string | null;
  /** Initial `handsOff` state (default `false`). */
  handsOff?: boolean;
  /** Initial encrypted vault lock state (default `false`). */
  vaultLocked?: boolean;
  platform?: NodeJS.Platform;
}

export interface VaultRagSearchOptions {
  limit?: number;
  tag?: string;
  wikilink?: string;
}

function makeVaultTaint(): VaultRagTaintEnvelope {
  return makeLiveConnectorTaint(VAULT_RAG_CONNECTOR_KIND) as VaultRagTaintEnvelope;
}

function defaultReadMountTable(platform: NodeJS.Platform): string | null {
  if (platform !== "linux") return null;
  try {
    return readFileSync("/proc/mounts", "utf8");
  } catch {
    return null;
  }
}

function decodeMountEscape(raw: string): string {
  return raw.replace(/\\040/g, " ").replace(/\\011/g, "\t").replace(/\\134/g, "\\");
}

/**
 * A path as the mount table check compares it, by the rules of `platform` rather than of the
 * system this runs on: a Linux mount table names POSIX paths, where `\` is part of a name. On
 * Windows (only a supplied table) `\` and `/` are one separator and case is ignored.
 */
function mountComparable(path: string, platform: NodeJS.Platform): string {
  const spelled =
    platform === "win32" ? win32.resolve(path).replace(/\\/g, "/").toLowerCase() : posix.resolve(path);
  return spelled.replace(/(?<!\/)\/+$/, "") || "/";
}

/**
 * Checks whether a path is a UNC/SMB/NFS network path (on any platform) or resides under a
 * mounted network filesystem (NFS/CIFS/SMB/SSHFS/WebDAV).
 */
export function isVaultNetworkOrRemotePath(
  rawPath: string,
  options: {
    platform?: NodeJS.Platform;
    mountTableProvider?: () => string | null;
  } = {},
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const platform = options.platform ?? process.platform;
  if (
    isNetworkPath(trimmed, "win32") ||
    isNetworkPath(trimmed, platform) ||
    NETWORK_PATH_SCHEME_RE.test(trimmed)
  ) {
    return true;
  }

  const mountTable = options.mountTableProvider
    ? options.mountTableProvider()
    : defaultReadMountTable(platform);
  if (!mountTable) return false;

  const normCandidate = mountComparable(trimmed, platform);
  let bestMountLen = -1;
  let bestFsType = "";

  for (const line of mountTable.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const mountPoint = mountComparable(decodeMountEscape(parts[1] ?? ""), platform);
    const fsType = (parts[2] ?? "").toLowerCase();
    const matches =
      mountPoint === "/"
        ? normCandidate.startsWith("/")
        : normCandidate === mountPoint || normCandidate.startsWith(`${mountPoint}/`);
    if (matches && mountPoint.length > bestMountLen) {
      bestMountLen = mountPoint.length;
      bestFsType = fsType;
    }
  }

  return NETWORK_MOUNT_FS_TYPES.has(bestFsType);
}

function normalizePosixNoTrail(p: string): string {
  const s = p.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isSameOrSubpath(child: string, parent: string): boolean {
  const c = normalizePosixNoTrail(child);
  const p = normalizePosixNoTrail(parent);
  return c === p || c.startsWith(p === "/" ? "/" : `${p}/`) || isInside(child, parent);
}

async function resolveBestCanonical(rawPath: string): Promise<string> {
  const abs = resolve(rawPath);
  try {
    return await realpath(abs);
  } catch {
    return abs;
  }
}

function isHiddenOrSecretName(name: string): boolean {
  if (!name) return true;
  if (name.startsWith(".")) return true; // blocks .git, .env, .obsidian, .ssh, .gnupg, .trash, etc.
  if (SECRET_FILE_NAME_RE.test(name)) return true;
  if (SECRET_EXT_RE.test(name)) return true;
  return false;
}

function tokenizeForSearch(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((t) => t.length >= 2);
}

function buildTrigrams(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const out = new Set<string>();
  if (normalized.length < 3) {
    if (normalized.length > 0) out.add(normalized);
    return out;
  }
  const capped = normalized.slice(0, 1200);
  for (let i = 0; i <= capped.length - 3; i += 1) {
    out.add(capped.slice(i, i + 3));
  }
  return out;
}

interface ParsedMarkdownNote {
  title: string;
  tags: string[];
  wikilinks: string[];
  headings: string[];
  sections: { heading: string | null; text: string }[];
}

/** Parses Obsidian YAML frontmatter, inline `#tags`, `[[wikilinks]]`, and Markdown headings. */
export function parseObsidianMarkdown(rawMarkdown: string, fallbackTitle: string): ParsedMarkdownNote {
  const text = rawMarkdown.replace(/\r\n?/g, "\n");
  let body = text;
  let title = fallbackTitle;
  const tagSet = new Set<string>();

  // 1. Parse YAML frontmatter block if present at start of file
  if (text.startsWith("---\n")) {
    const endIdx = text.indexOf("\n---", 4);
    if (endIdx > 0) {
      const fm = text.slice(4, endIdx);
      body = text.slice(endIdx + 4).replace(/^\s*\n/, "");

      const lines = fm.split("\n");
      let inTagsList = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (inTagsList) {
          if (/^-\s+(.+)$/.test(trimmed)) {
            const rawTag = trimmed.replace(/^-\s+/, "").replace(/^["'#]+|["']+$/g, "").trim();
            if (rawTag) tagSet.add(rawTag.toLowerCase());
            continue;
          }
          if (trimmed && !trimmed.startsWith("#")) {
            inTagsList = false;
          }
        }
        const titleMatch = /^title\s*:\s*(.+)$/i.exec(trimmed);
        if (titleMatch?.[1]) {
          const cleanTitle = titleMatch[1].replace(/^["']|["']$/g, "").trim();
          if (cleanTitle) title = cleanTitle.slice(0, 160);
          continue;
        }
        const tagsInline = /^tags?\s*:\s*\[([^\]]*)\]$/i.exec(trimmed);
        if (tagsInline?.[1] !== undefined) {
          for (const part of tagsInline[1].split(",")) {
            const t = part.replace(/^[\s"'#]+|[\s"']+$/g, "").trim();
            if (t) tagSet.add(t.toLowerCase());
          }
          continue;
        }
        const tagsSingle = /^tags?\s*:\s*(.+)$/i.exec(trimmed);
        if (tagsSingle?.[1]) {
          for (const part of tagsSingle[1].split(/[,\s]+/)) {
            const t = part.replace(/^["'#]+|["']+$/g, "").trim();
            if (t) tagSet.add(t.toLowerCase());
          }
          continue;
        }
        if (/^tags?\s*:\s*$/i.test(trimmed)) {
          inTagsList = true;
        }
      }
    }
  }

  // 2. Extract inline Obsidian #tags (avoiding Markdown headings and code/URL fragments)
  const bodyWithoutCodeFences = body.replace(/```[\s\S]*?```/g, " ");
  for (const m of bodyWithoutCodeFences.matchAll(/(?:^|[\s(])#([A-Za-z][A-Za-z0-9_/-]{1,63})/g)) {
    const t = m[1]?.trim().toLowerCase();
    if (t) tagSet.add(t);
  }

  // 3. Extract Obsidian [[wikilinks]] (supporting [[Target|Alias]] and [[Target#Heading]])
  const linkSet = new Set<string>();
  for (const m of bodyWithoutCodeFences.matchAll(/\[\[([^\]]{1,200})\]\]/g)) {
    const raw = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim();
    if (raw) linkSet.add(raw);
  }

  // 4. Split by headings into structured sections
  const headings: string[] = [];
  const sections: { heading: string | null; text: string }[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  const flush = (): void => {
    const joined = currentLines.join("\n").trim();
    if (joined) {
      sections.push({ heading: currentHeading, text: joined });
    }
    currentLines = [];
  };

  for (const line of body.split("\n")) {
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch?.[2]) {
      flush();
      const h = headingMatch[2].trim().slice(0, 160);
      headings.push(h);
      if (headingMatch[1] === "#" && title === fallbackTitle) {
        title = h;
      }
      currentHeading = h;
      continue;
    }
    currentLines.push(line);
  }
  flush();

  return {
    title: sanitizeUntrustedConnectorText(title, 160) || fallbackTitle,
    tags: [...tagSet].slice(0, 64),
    wikilinks: [...linkSet].slice(0, 128),
    headings: headings.slice(0, 64),
    sections,
  };
}

function splitSectionIntoChunks(
  sectionText: string,
  maxChunkChars: number,
): string[] {
  const sanitized = sanitizeUntrustedConnectorText(sectionText, 32_000);
  if (!sanitized) return [];
  if (sanitized.length <= maxChunkChars) return [sanitized];

  const paragraphs = sanitized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if (para.length > maxChunkChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < para.length; i += maxChunkChars) {
        chunks.push(para.slice(i, i + maxChunkChars).trim());
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length > maxChunkChars && current) {
      chunks.push(current);
      current = para;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}

/**
 * Live Local Obsidian/Markdown `VaultRagIndex`.
 *
 * Strictly read-only, `openNoFollow` + `isNetworkPath` + `dataDir`-confinement hardened,
 * BM25 + trigram search, and instant memory wipe on `handsOff` or vault lock.
 */
export class VaultRagIndex {
  readonly connectorKind = VAULT_RAG_CONNECTOR_KIND;
  readonly readOnly = true as const;

  private readonly sealedDataDirRaw: string;
  private readonly exclusionPolicy: ExclusionPolicy | null;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxChunkChars: number;
  private readonly mountTableProvider?: () => string | null;
  private readonly platform: NodeJS.Platform;

  private vaultRoot: string | null = null;
  private indexedAt: string | null = null;
  private handsOff: boolean;
  private vaultLocked: boolean;
  private lastClearReason: string | null = null;

  private documents = new Map<string, VaultRagDocument>();
  private chunks: VaultRagChunk[] = [];
  private docFreq = new Map<string, number>();
  private avgChunkLen = 0;

  constructor(options: VaultRagIndexOptions = {}) {
    this.sealedDataDirRaw = options.sealedDataDir ?? dataDir();
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.maxFiles = Math.min(10_000, Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES));
    this.maxFileBytes = Math.min(8 * 1024 * 1024, Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
    this.maxChunkChars = Math.min(4_000, Math.max(120, options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS));
    this.mountTableProvider = options.mountTableProvider;
    this.platform = options.platform ?? process.platform;
    this.handsOff = options.handsOff === true;
    this.vaultLocked = options.vaultLocked === true;
  }

  /** Instantaneously wipes all in-memory documents, chunks, BM25 terms, and trigrams. */
  clearIndex(reason = "manual_clear"): void {
    this.documents.clear();
    this.chunks = [];
    this.docFreq.clear();
    this.avgChunkLen = 0;
    this.indexedAt = null;
    this.lastClearReason = reason;
  }

  /** Updates Hands-Off state; enabling `handsOff` immediately wipes the in-memory index! */
  setHandsOff(active: boolean): void {
    this.handsOff = active;
    if (active) {
      this.clearIndex("handsOff");
    }
  }

  /** Updates encrypted vault lock state; locking immediately wipes the in-memory index! */
  setVaultLocked(locked: boolean): void {
    this.vaultLocked = locked;
    if (locked) {
      this.clearIndex("vault_locked");
    }
  }

  /** Convenience callback for vault lock hooks. */
  onVaultLocked(): void {
    this.setVaultLocked(true);
  }

  getStatus(): VaultRagStatus {
    return {
      vaultRoot: this.vaultRoot,
      indexed: this.indexedAt !== null && this.chunks.length > 0,
      documentCount: this.documents.size,
      chunkCount: this.chunks.length,
      indexedAt: this.indexedAt,
      handsOff: this.handsOff,
      vaultLocked: this.vaultLocked,
      lastClearReason: this.lastClearReason,
    };
  }

  private assertOperational(action: string): void {
    if (this.handsOff) {
      this.clearIndex("handsOff");
      throw new VaultSecurityError(
        "HANDS_OFF_ACTIVE",
        `Refused ${action}: Hands-Off mode is active and VaultRagIndex cache has been cleared.`,
      );
    }
    if (this.vaultLocked) {
      this.clearIndex("vault_locked");
      throw new VaultSecurityError(
        "VAULT_LOCKED",
        `Refused ${action}: encrypted data vault is locked and VaultRagIndex cache has been cleared.`,
      );
    }
  }

  /**
   * Validates the user-selected vault root before opening any directory or file:
   * - Rejects empty/relative/null-byte/network/UNC/SMB/NFS paths
   * - Rejects symlinks at the vault root itself
   * - Rejects any vault root inside or equal to sealed `dataDir` or sensitive directories
   */
  async validateVaultRoot(rawVaultRoot: string): Promise<{ realVaultRoot: string; realDataDir: string }> {
    const trimmed = rawVaultRoot.trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new VaultSecurityError("INVALID_VAULT_ROOT", "Vault path is empty or contains NUL bytes.");
    }
    if (
      isVaultNetworkOrRemotePath(trimmed, {
        platform: this.platform,
        mountTableProvider: this.mountTableProvider,
      })
    ) {
      throw new VaultSecurityError(
        "NETWORK_PATH_BLOCKED",
        `Refused network/UNC/SMB/NFS vault path "${trimmed}". Only local directories are permitted.`,
      );
    }
    if (!isAbsolute(trimmed)) {
      throw new VaultSecurityError(
        "INVALID_VAULT_ROOT",
        `Vault root must be an absolute local directory path (got "${trimmed}").`,
      );
    }

    const absVault = resolve(trimmed);
    const realDataDir = await resolveBestCanonical(this.sealedDataDirRaw);
    const absDataDir = resolve(this.sealedDataDirRaw);

    if (isSameOrSubpath(absVault, absDataDir) || isSameOrSubpath(absVault, realDataDir)) {
      throw new VaultSecurityError(
        "VAULT_INSIDE_DATA_DIR",
        "Refused vault root inside sealed Astra dataDir.",
      );
    }
    if (isSensitivePath(absVault)) {
      throw new VaultSecurityError(
        "SENSITIVE_PATH_BLOCKED",
        `Refused sensitive directory as vault root: "${basename(absVault)}".`,
      );
    }

    let rootStat;
    try {
      rootStat = await lstat(absVault);
    } catch {
      throw new VaultSecurityError("INVALID_VAULT_ROOT", `Vault directory does not exist or is unreadable.`);
    }
    if (rootStat.isSymbolicLink()) {
      throw new VaultSecurityError(
        "SYMLINK_ESCAPE_BLOCKED",
        "Refused symlink as vault root; select the real local vault folder directly.",
      );
    }
    if (!rootStat.isDirectory()) {
      throw new VaultSecurityError("INVALID_VAULT_ROOT", "Selected vault path is not a directory.");
    }

    const realVaultRoot = await realpath(absVault);
    if (
      isVaultNetworkOrRemotePath(realVaultRoot, {
        platform: this.platform,
        mountTableProvider: this.mountTableProvider,
      })
    ) {
      throw new VaultSecurityError(
        "NETWORK_PATH_BLOCKED",
        "Refused vault root resolving onto a network/SMB/NFS filesystem.",
      );
    }
    if (isSameOrSubpath(realVaultRoot, absDataDir) || isSameOrSubpath(realVaultRoot, realDataDir)) {
      throw new VaultSecurityError(
        "VAULT_INSIDE_DATA_DIR",
        "Refused vault root resolving inside sealed Astra dataDir.",
      );
    }
    if (isSensitivePath(realVaultRoot)) {
      throw new VaultSecurityError(
        "SENSITIVE_PATH_BLOCKED",
        "Refused vault root resolving to a sensitive directory.",
      );
    }
    if (this.exclusionPolicy?.isExcluded({ path: realVaultRoot })) {
      throw new VaultSecurityError(
        "SENSITIVE_PATH_BLOCKED",
        "Refused vault root matched by ExclusionPolicy.",
      );
    }

    return { realVaultRoot, realDataDir };
  }

  /**
   * Builds or refreshes the strictly read-only in-memory BM25 + trigram index over `.md`/`.markdown`
   * files inside `rawVaultRoot`. Opens every file strictly via `openNoFollow`.
   */
  async indexVault(rawVaultRoot: string): Promise<VaultRagIndexReport> {
    this.assertOperational("indexing Obsidian/Markdown vault");
    const { realVaultRoot, realDataDir } = await this.validateVaultRoot(rawVaultRoot);

    const nextDocuments = new Map<string, VaultRagDocument>();
    const nextChunks: VaultRagChunk[] = [];
    const skipped: VaultRagSkippedEntry[] = [];

    const walk = async (dirPath: string, depth: number): Promise<void> => {
      if (depth > DEFAULT_MAX_DEPTH || nextDocuments.size >= this.maxFiles) return;
      if (this.handsOff || this.vaultLocked) return;

      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        skipped.push({
          relativePath: relative(realVaultRoot, dirPath) || ".",
          reason: "unreadable",
        });
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (nextDocuments.size >= this.maxFiles || this.handsOff || this.vaultLocked) break;
        const fullPath = join(dirPath, entry.name);
        const relPath = relative(realVaultRoot, fullPath).replace(/\\/g, "/");

        if (isHiddenOrSecretName(entry.name)) {
          skipped.push({ relativePath: relPath, reason: "hidden_or_secret_rejected" });
          continue;
        }

        let lst;
        try {
          lst = await lstat(fullPath);
        } catch {
          skipped.push({ relativePath: relPath, reason: "unreadable" });
          continue;
        }

        // Hard symlink ban: NEVER follow symlinks anywhere inside the vault!
        if (lst.isSymbolicLink()) {
          skipped.push({ relativePath: relPath, reason: "symlink_rejected" });
          continue;
        }

        if (
          isVaultNetworkOrRemotePath(fullPath, {
            platform: this.platform,
            mountTableProvider: this.mountTableProvider,
          })
        ) {
          skipped.push({ relativePath: relPath, reason: "network_path_rejected" });
          continue;
        }

        let realEntry: string;
        try {
          realEntry = await realpath(fullPath);
        } catch {
          skipped.push({ relativePath: relPath, reason: "unreadable" });
          continue;
        }

        if (!isSameOrSubpath(realEntry, realVaultRoot)) {
          skipped.push({ relativePath: relPath, reason: "outside_vault_root" });
          continue;
        }
        if (isSameOrSubpath(realEntry, realDataDir)) {
          skipped.push({ relativePath: relPath, reason: "inside_data_dir" });
          continue;
        }
        if (isSensitivePath(fullPath) || isSensitivePath(realEntry)) {
          skipped.push({ relativePath: relPath, reason: "hidden_or_secret_rejected" });
          continue;
        }
        if (this.exclusionPolicy?.isExcluded({ path: realEntry })) {
          skipped.push({ relativePath: relPath, reason: "excluded_by_policy" });
          continue;
        }

        if (lst.isDirectory()) {
          await walk(realEntry, depth + 1);
          continue;
        }

        if (!lst.isFile()) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!MARKDOWN_EXTENSIONS.has(ext)) continue;

        if (lst.size > this.maxFileBytes) {
          skipped.push({ relativePath: relPath, reason: "oversized_or_binary" });
          continue;
        }

        // Open strictly via `openNoFollow` (`O_RDONLY`) and verify `fstat` before reading bytes!
        let handle;
        try {
          handle = await openNoFollow(realEntry, fsConstants.O_RDONLY, undefined, this.platform);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          skipped.push({
            relativePath: relPath,
            reason: code === "ELOOP" ? "symlink_rejected" : "unreadable",
          });
          continue;
        }

        let rawText: string;
        let fileMtimeMs: number;
        let fileSizeBytes: number;
        try {
          const fstat = await handle.stat();
          if (!fstat.isFile() || fstat.size > this.maxFileBytes) {
            skipped.push({ relativePath: relPath, reason: "oversized_or_binary" });
            continue;
          }
          fileMtimeMs = fstat.mtimeMs;
          fileSizeBytes = fstat.size;
          const buf = Buffer.allocUnsafe(fstat.size);
          let offset = 0;
          while (offset < fstat.size) {
            const { bytesRead } = await handle.read(buf, offset, fstat.size - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          const slice = buf.subarray(0, offset);
          if (slice.includes(0)) {
            skipped.push({ relativePath: relPath, reason: "oversized_or_binary" });
            continue;
          }
          rawText = slice.toString("utf8");
        } catch {
          skipped.push({ relativePath: relPath, reason: "unreadable" });
          continue;
        } finally {
          await handle.close().catch(() => undefined);
        }

        if (this.exclusionPolicy?.isMemoryExcluded({ text: rawText, tags: ["vault_rag"] })) {
          skipped.push({ relativePath: relPath, reason: "excluded_by_policy" });
          continue;
        }

        const fallbackTitle = basename(entry.name, ext);
        const parsed = parseObsidianMarkdown(rawText, fallbackTitle);
        const docId = relPath;

        let docChunks = 0;
        for (const section of parsed.sections) {
          const pieces = splitSectionIntoChunks(section.text, this.maxChunkChars);
          for (const piece of pieces) {
            const searchable = [
              parsed.title,
              section.heading ?? "",
              parsed.tags.join(" "),
              parsed.wikilinks.join(" "),
              piece,
            ]
              .filter(Boolean)
              .join("\n");
            const tokens = tokenizeForSearch(searchable);
            const termFreqs = new Map<string, number>();
            for (const tok of tokens) {
              termFreqs.set(tok, (termFreqs.get(tok) ?? 0) + 1);
            }
            const chunkId = `${docId}#${docChunks}`;
            nextChunks.push({
              chunkId,
              docId,
              relativePath: relPath,
              title: parsed.title,
              heading: section.heading,
              tags: parsed.tags,
              wikilinks: parsed.wikilinks,
              text: piece,
              tokens,
              termFreqs,
              trigrams: buildTrigrams(searchable),
            });
            docChunks += 1;
          }
        }

        nextDocuments.set(docId, {
          id: docId,
          relativePath: relPath,
          title: parsed.title,
          tags: parsed.tags,
          wikilinks: parsed.wikilinks,
          headings: parsed.headings,
          chunkCount: docChunks,
          mtimeMs: fileMtimeMs,
          sizeBytes: fileSizeBytes,
        });
      }
    };

    await walk(realVaultRoot, 0);

    // Re-check Hands-Off / Vault Lock before committing to RAM (race-safe)!
    if (this.handsOff || this.vaultLocked) {
      this.clearIndex(this.handsOff ? "handsOff" : "vault_locked");
      this.assertOperational("committing VaultRagIndex");
    }

    // Build BM25 corpus statistics
    const nextDocFreq = new Map<string, number>();
    let totalTokens = 0;
    for (const chunk of nextChunks) {
      totalTokens += chunk.tokens.length;
      for (const term of chunk.termFreqs.keys()) {
        nextDocFreq.set(term, (nextDocFreq.get(term) ?? 0) + 1);
      }
    }

    this.vaultRoot = realVaultRoot;
    this.documents = nextDocuments;
    this.chunks = nextChunks;
    this.docFreq = nextDocFreq;
    this.avgChunkLen = nextChunks.length > 0 ? totalTokens / nextChunks.length : 0;
    this.indexedAt = new Date().toISOString();
    this.lastClearReason = null;

    return {
      vaultRoot: realVaultRoot,
      documentsIndexed: nextDocuments.size,
      chunksIndexed: nextChunks.length,
      skippedCount: skipped.length,
      skipped,
      indexedAt: this.indexedAt,
    };
  }

  /**
   * Hybrid BM25 + character trigram chunk search over the in-memory vault index.
   * Every returned hit is stamped `readOutsideText: true`, `localOnly: true`,
   * `cloudEgressBlocked: true`, `lanOwnerHandoffBlocked: true`, `sourceKind: "vault_rag"`,
   * `tainted: true` — permanently excluded from Dreaming 2.0!
   */
  search(query: string, options: VaultRagSearchOptions = {}): VaultRagSearchHit[] {
    this.assertOperational("searching VaultRagIndex");
    const limit = Math.min(30, Math.max(1, options.limit ?? 8));
    if (this.chunks.length === 0) return [];

    const queryTokens = tokenizeForSearch(query);
    const queryTrigrams = buildTrigrams(query);
    const tagFilter = options.tag?.trim().replace(/^#/, "").toLowerCase();
    const linkFilter = options.wikilink?.trim().toLowerCase();

    if (queryTokens.length === 0 && queryTrigrams.size === 0 && !tagFilter && !linkFilter) {
      return [];
    }

    const N = this.chunks.length;
    const avgdl = Math.max(1, this.avgChunkLen);
    const k1 = 1.5;
    const b = 0.75;
    const taint = makeVaultTaint();

    const scored: VaultRagSearchHit[] = [];

    for (const chunk of this.chunks) {
      if (tagFilter && !chunk.tags.some((t) => t === tagFilter || t.startsWith(`${tagFilter}/`))) {
        continue;
      }
      if (linkFilter && !chunk.wikilinks.some((l) => l.toLowerCase() === linkFilter)) {
        continue;
      }

      // BM25 score
      let bm25Score = 0;
      const dl = Math.max(1, chunk.tokens.length);
      for (const term of queryTokens) {
        const tf = chunk.termFreqs.get(term) ?? 0;
        if (tf === 0) continue;
        const df = this.docFreq.get(term) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        bm25Score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgdl)));
      }

      // Trigram overlap score (handles partial words, typos, wikilinks, camelCase)
      let trigramHits = 0;
      if (queryTrigrams.size > 0) {
        for (const tri of queryTrigrams) {
          if (chunk.trigrams.has(tri)) trigramHits += 1;
        }
      }
      const trigramScore = queryTrigrams.size > 0 ? trigramHits / queryTrigrams.size : 0;

      // Boost exact title / heading / tag / wikilink hits
      let boost = 0;
      const qLower = query.trim().toLowerCase();
      if (qLower) {
        if (chunk.title.toLowerCase().includes(qLower)) boost += 1.5;
        if (chunk.heading && chunk.heading.toLowerCase().includes(qLower)) boost += 1.0;
        if (chunk.tags.some((t) => t === qLower.replace(/^#/, ""))) boost += 1.2;
        if (chunk.wikilinks.some((l) => l.toLowerCase() === qLower)) boost += 1.0;
      }

      const filterOnlyHit = !qLower && (Boolean(tagFilter) || Boolean(linkFilter));
      const score = filterOnlyHit ? 1.0 : bm25Score + trigramScore * 2.5 + boost;
      if (score <= 0.15) continue;

      scored.push({
        ...taint,
        chunkId: chunk.chunkId,
        relativePath: chunk.relativePath,
        title: chunk.title,
        heading: chunk.heading,
        snippet: chunk.text,
        tags: [...chunk.tags],
        wikilinks: [...chunk.wikilinks],
        score: Number(score.toFixed(4)),
        bm25Score: Number(bm25Score.toFixed(4)),
        trigramScore: Number(trigramScore.toFixed(4)),
      });
    }

    scored.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
    return scored.slice(0, limit);
  }

  /** Lists indexed documents metadata (empty when cleared/locked/handsOff). */
  listDocuments(): VaultRagDocument[] {
    this.assertOperational("listing VaultRagIndex documents");
    return [...this.documents.values()];
  }
}
