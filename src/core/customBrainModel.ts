import { createHash, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, rm, type FileHandle } from "node:fs/promises";
import { isIP } from "node:net";
import { totalmem } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { renameReplacing, syncFolder, tempPathBeside } from "./durableFile.ts";
import type { HardwareProfile } from "./hardwareTuner.ts";
import { checkFreeDiskSpace, probeDiskSpace } from "./modelBundle.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import {
  GIB,
  resolveVramBudgetTierId,
  VRAM_TIER_PROFILES,
  type ResourceGovernor,
  type VramBudgetTierId,
} from "./resourceGovernor.ts";
import { isPublicIp } from "./riskRules.ts";

/**
 * Enterprise / BYO Custom HuggingFace & External Brain Model Manager.
 *
 * Lets users on workstation or enterprise hardware (32 GB–192 GB+ VRAM / unified memory)
 * safely inspect, download, and bind their own GGUF brain models from Hugging Face
 * (including multi-part split GGUFs such as `-00001-of-00004.gguf` for large models like
 * Amazon Ergo, MiniMax, Qwen3-122B+, etc.), bind an existing local `.gguf` file on disk
 * (via `openNoFollow`), or register an enterprise LAN/HTTPS OpenAI-compatible endpoint.
 *
 * Security invariants:
 * - Zero mutation of `ROLLING_MODEL_CATALOG` (`npm run check:model-sizes` stays 100% intact).
 * - Strict HTTPS `huggingface.co` / `hf.co` allowlist on every initial URL and redirect hop.
 * - DNS resolution check via `isPublicIp` on every hop to block SSRF / private / metadata IPs.
 * - Strict filename & shard path-traversal rejection (`..`, `\`, control chars, non-`.gguf`).
 * - Explicit user-consent preflight (`inspectHf`) separated from download (`importHf` requires
 *   `userConsented: true`).
 * - Symlink-safe resumable `.part` downloads (`openNoFollow` + `tempPathBeside` + `renameReplacing`),
 *   GGUF magic header check, and constant-time SHA-256 verification (user-supplied & HF LFS ETag).
 * - Zero default-boot network calls (`constructor` and `list()` never touch the network).
 */

const GGUF_MAGIC = Buffer.from("GGUF", "ascii");
const MAX_SPLIT_SHARDS = 64;
const MAX_REDIRECT_HOPS = 5;
const MAX_CUSTOM_MODELS = 32;
const PART_EXTENSION = ".part";
const APPEND_TO_PART = fsConstants.O_WRONLY | fsConstants.O_APPEND;
const NEW_PART = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SPLIT_GGUF_RE = /^(.+)-(\d{2,5})-of-(\d{2,5})\.gguf$/i;
const REPO_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REVISION_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,200}$/;

/** Schema for a persisted BYO custom brain entry stored in sealed `Config`. */
export const CustomBrainModelEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
  label: z.string().trim().min(1).max(120),
  kind: z.enum(["huggingface-gguf", "local-gguf", "enterprise-openai"]),
  /** Local filesystem path to the `.gguf` file (shard 1 for multi-part split GGUFs). */
  localPath: z.string().max(500).optional(),
  /** Canonical HTTPS Hugging Face resolve URL (shard 1 for split GGUFs). */
  sourceUrl: z.string().max(500).optional(),
  /** Hugging Face `<org>/<repo>` identifier when imported from Hugging Face. */
  repoId: z.string().max(160).optional(),
  /** Hugging Face branch, tag, or commit revision. */
  revision: z.string().max(80).optional(),
  /** Primary `.gguf` filename (shard 1 for split GGUFs). */
  fileName: z.string().max(240).optional(),
  /** Number of GGUF shards (`1` for single-file, `2..64` for split GGUFs). */
  shardCount: z.number().int().min(1).max(MAX_SPLIT_SHARDS).default(1),
  /** Total combined size in bytes across all shards. */
  sizeBytes: z.number().int().min(0).default(0),
  /** Computed SHA-256 digest of the primary `.gguf` file (shard 1). */
  sha256: z.string().regex(SHA256_RE).optional(),
  /** Computed SHA-256 digests of every shard in order (for split GGUFs). */
  shardSha256s: z.array(z.string().regex(SHA256_RE)).max(MAX_SPLIT_SHARDS).optional(),
  /** True when the digest matched an explicit user-supplied or publisher-pinned SHA-256. */
  userVerifiedSha256: z.boolean().default(false),
  /** OpenAI-compatible server base URL for `kind === "enterprise-openai"`. */
  baseUrl: z.string().max(300).optional(),
  /** Remote model ID for `kind === "enterprise-openai"`. */
  modelId: z.string().max(200).optional(),
  /** Estimated minimum GPU VRAM in GiB needed for full GPU residency. */
  recommendedMinVramGb: z.number().min(0).max(2048).optional(),
  addedAt: z.string().max(40),
  notes: z.string().max(300).optional(),
});

export type CustomBrainModelEntry = z.infer<typeof CustomBrainModelEntrySchema>;

/** Config shape stored inside sealed `Config.customBrain`. */
export const CustomBrainRegistrySchema = z.object({
  activeCustomBrainId: z.string().max(80).nullable().default(null),
  models: z.array(CustomBrainModelEntrySchema).max(MAX_CUSTOM_MODELS).default([]),
});

export type CustomBrainRegistryConfig = z.infer<typeof CustomBrainRegistrySchema>;

/** Thrown when a downloaded or bound custom GGUF fails SHA-256 verification. */
export class CustomBrainChecksumError extends Error {
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly fileName: string;

  constructor(fileName: string, expectedSha256: string, actualSha256: string) {
    super(
      `SHA-256 mismatch for "${fileName}": expected ${expectedSha256}, got ${actualSha256}. Partial download removed.`,
    );
    this.name = "CustomBrainChecksumError";
    this.fileName = fileName;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export interface ParsedSplitGgufInfo {
  isSplit: boolean;
  stem: string;
  shardIndex: number;
  shardCount: number;
  padWidth: number;
  shardFileNames: string[];
  primaryFileName: string;
}

export interface ParsedHuggingFaceGgufSource {
  repoId: string;
  org: string;
  repo: string;
  revision: string;
  /** Relative path within the repository, using forward slashes (shard 1 for split GGUFs). */
  primaryRepoPath: string;
  /** Basename of shard 1 (verified safe, no path traversal). */
  primaryFileName: string;
  /** Canonical `https://huggingface.co/.../resolve/...` URL for shard 1. */
  primaryUrl: string;
  split: ParsedSplitGgufInfo;
  /** All shard targets in order (length 1 for single-file GGUF, length N for split GGUF). */
  shards: {
    shardIndex: number;
    shardCount: number;
    repoPath: string;
    fileName: string;
    url: string;
  }[];
}

export type CustomModelFitStatus =
  | "fits-vram"
  | "tight-vram"
  | "requires-cpu-offload"
  | "exceeds-hardware";

export interface CustomModelShardPreflight {
  shardIndex: number;
  shardCount: number;
  fileName: string;
  url: string;
  sizeBytes: number;
  lfsSha256: string | null;
}

export interface CustomModelPreflightReport {
  source: ParsedHuggingFaceGgufSource;
  suggestedId: string;
  suggestedLabel: string;
  totalSizeBytes: number;
  shardCount: number;
  shards: CustomModelShardPreflight[];
  disk: {
    availableBytes: number;
    requiredBytes: number;
    enough: boolean;
  };
  hardwareFit: {
    status: CustomModelFitStatus;
    detectedTier: VramBudgetTierId;
    estimatedVramGb: number;
    availableVramGb: number;
    systemRamGb: number;
    requiresEnterpriseHardware: boolean;
    requiresCpuOffload: boolean;
    recommendedMinVramGb: number;
  };
  /** True whenever every shard has a verified HF LFS SHA-256 or explicit user SHA-256. */
  hasExpectedDigests: boolean;
  /** Always true: callers must obtain explicit user consent before invoking `importHf`. */
  requiresUserConsent: true;
  consentSummary: string;
  warnings: string[];
}

export interface CustomBrainDownloadProgress {
  shardIndex: number;
  shardCount: number;
  fileName: string;
  receivedBytes: number;
  totalBytes: number;
  overallReceivedBytes: number;
  overallTotalBytes: number;
}

export interface InspectHfCustomModelInput {
  /** `hf://org/repo/file.gguf`, `hf://org/repo@rev/file.gguf`, or `https://huggingface.co/...` URL. */
  source: string;
  /** Optional user-supplied expected SHA-256 for single-file GGUF (or shard 1). */
  expectedSha256?: string;
  /** Optional explicit hardware profile override for fit calculation. */
  hardwareProfile?: HardwareProfile | null;
  signal?: AbortSignal;
}

export interface ImportHfCustomModelInput {
  /** `hf://org/repo/file.gguf` or `https://huggingface.co/...` URL. */
  source: string;
  /** Explicit user consent flag — MUST be `true` or import is refused immediately. */
  userConsented: boolean;
  /** Optional custom registry ID (auto-derived from filename if omitted). */
  id?: string;
  /** Optional display label. */
  label?: string;
  /** Optional user-supplied SHA-256 for single-file GGUF (or shard 1). */
  expectedSha256?: string;
  /** Optional per-shard expected SHA-256 map keyed by `fileName` or 1-based shard index. */
  expectedShardSha256s?: Readonly<Record<string, string>>;
  /** Verify HF `x-linked-etag` LFS SHA-256 when returned by the hub (default `true`). */
  verifyLfsEtag?: boolean;
  /** Automatically mark this model as `activeCustomBrainId` after import (default `false`). */
  activate?: boolean;
  /** Delete partial `.part` file on abort (default `false` so multi-GB downloads resume). */
  cleanupPartialOnAbort?: boolean;
  /** Skip free disk space preflight (tests only; default `false`). */
  skipDiskCheck?: boolean;
  /** Optional notes stored in sealed config metadata. */
  notes?: string;
  signal?: AbortSignal;
  onProgress?: (progress: CustomBrainDownloadProgress) => void;
}

export interface BindLocalGgufInput {
  /** Absolute path to an existing `.gguf` file on disk (shard 1 for split GGUFs). */
  filePath: string;
  id?: string;
  label?: string;
  expectedSha256?: string;
  activate?: boolean;
  notes?: string;
}

export interface BindEnterpriseEndpointInput {
  /** Base URL of an enterprise LAN or HTTPS OpenAI-compatible server (e.g. `http://192.168.1.50:8080/v1`). */
  baseUrl: string;
  /** Model identifier served by the remote endpoint. */
  modelId: string;
  id?: string;
  label?: string;
  recommendedMinVramGb?: number;
  activate?: boolean;
  notes?: string;
}

export interface CustomBrainListItem {
  entry: CustomBrainModelEntry;
  active: boolean;
  onDisk: boolean;
  missingShards: string[];
}

export interface CustomBrainListResult {
  activeCustomBrainId: string | null;
  models: CustomBrainListItem[];
}

export interface CustomBrainConfigAdapter {
  getRegistry(): CustomBrainRegistryConfig;
  setRegistry(next: CustomBrainRegistryConfig): Promise<void>;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>;

export interface CustomBrainModelManagerOptions {
  /** Root models directory (`<dataDir>/models`); HF imports go under `<modelsDir>/custom/<id>/`. */
  modelsDir: string;
  /** Config adapter backed by sealed `ConfigStore` (or in-memory store for unit tests). */
  config: CustomBrainConfigAdapter;
  /** Optional hardware profile provider for VRAM tier fit checks. */
  hardwareProfile?: () => HardwareProfile | null;
  /** Optional `ResourceGovernor` for VRAM tier fit checks. */
  resourceGovernor?: ResourceGovernor;
  /** Injectable `fetch` for offline tests. */
  fetchImpl?: typeof fetch;
  /** Injectable DNS resolver for offline SSRF tests. */
  dnsLookup?: DnsLookupFn;
  /** Injectable clock (default `() => new Date()`). */
  now?: () => Date;
  /** Runs a download when it is its turn: only one brain is fetched at a time. */
  turn?: OwnModelTurn;
}

/** Runs `run` with nothing else being fetched; the signal it is given also ends it for another. */
export type OwnModelTurn = <T>(
  signal: AbortSignal | undefined,
  run: (signal?: AbortSignal) => Promise<T>,
) => Promise<T>;

// --- Host, URL, Path & Split-GGUF Validation Helpers ---------------------

const HF_PRIMARY_HOSTS = new Set(["huggingface.co", "hf.co"]);

/** True when `hostname` is strictly `huggingface.co`, `hf.co`, or a subdomain thereof. */
export function isAllowedHuggingFaceHost(hostname: string, allowSubdomains = false): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || isIP(host) !== 0) return false;
  if (HF_PRIMARY_HOSTS.has(host)) return true;
  if (!allowSubdomains) return false;
  return host.endsWith(".huggingface.co") || host.endsWith(".hf.co");
}

/** Rejects path traversal, backslashes, control characters, empty names, or non-`.gguf` names. */
export function isSafeGgufFileName(fileName: string): boolean {
  if (!fileName || fileName.length > 220) return false;
  if (fileName === "." || fileName === "..") return false;
  if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) return false;
  for (let i = 0; i < fileName.length; i += 1) {
    const code = fileName.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (!fileName.toLowerCase().endsWith(".gguf")) return false;
  return SAFE_PATH_SEGMENT_RE.test(fileName);
}

/** Detects and expands llama.cpp multi-part split GGUF filenames (`*-00001-of-00004.gguf`). */
export function parseSplitGgufFileName(fileName: string): ParsedSplitGgufInfo {
  if (!isSafeGgufFileName(fileName)) {
    throw new Error(`Invalid GGUF filename "${fileName}": unsafe characters or missing .gguf extension.`);
  }
  const match = SPLIT_GGUF_RE.exec(fileName);
  if (!match) {
    return {
      isSplit: false,
      stem: fileName.replace(/\.gguf$/i, ""),
      shardIndex: 1,
      shardCount: 1,
      padWidth: 0,
      shardFileNames: [fileName],
      primaryFileName: fileName,
    };
  }
  const stem = match[1] ?? "";
  const indexStr = match[2] ?? "";
  const countStr = match[3] ?? "";
  const shardIndex = Number.parseInt(indexStr, 10);
  const shardCount = Number.parseInt(countStr, 10);
  if (
    !stem ||
    !Number.isInteger(shardIndex) ||
    !Number.isInteger(shardCount) ||
    shardCount < 2 ||
    shardCount > MAX_SPLIT_SHARDS ||
    shardIndex < 1 ||
    shardIndex > shardCount
  ) {
    throw new Error(
      `Invalid split GGUF shard specification in "${fileName}" (expected 1 <= shard <= count <= ${MAX_SPLIT_SHARDS}).`,
    );
  }
  const padWidth = Math.max(indexStr.length, countStr.length);
  const totalPadded = String(shardCount).padStart(padWidth, "0");
  const shardFileNames: string[] = [];
  for (let i = 1; i <= shardCount; i += 1) {
    const name = `${stem}-${String(i).padStart(padWidth, "0")}-of-${totalPadded}.gguf`;
    if (!isSafeGgufFileName(name)) {
      throw new Error(`Unsafe generated shard filename "${name}".`);
    }
    shardFileNames.push(name);
  }
  return {
    isSplit: true,
    stem,
    shardIndex,
    shardCount,
    padWidth,
    shardFileNames,
    primaryFileName: shardFileNames[0] ?? fileName,
  };
}

function validateRepoRelativePath(rawPath: string): { dirPrefix: string; fileName: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new Error("Invalid percent-encoding in Hugging Face file path.");
  }
  if (!decoded || decoded.includes("\\") || decoded.startsWith("/") || decoded.endsWith("/")) {
    throw new Error(`Refused unsafe Hugging Face file path "${rawPath}".`);
  }
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error("Refused control character in Hugging Face file path.");
    }
  }
  const segments = decoded.split("/");
  if (segments.length === 0 || segments.length > 8) {
    throw new Error("Hugging Face file path has invalid depth.");
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..") || !SAFE_PATH_SEGMENT_RE.test(seg)) {
      throw new Error(`Refused path traversal or unsafe segment "${seg}" in Hugging Face path.`);
    }
  }
  const fileName = segments[segments.length - 1] ?? "";
  if (!isSafeGgufFileName(fileName)) {
    throw new Error(`Custom brain downloads must target a .gguf file (got "${fileName}").`);
  }
  const dirPrefix = segments.slice(0, -1).join("/");
  return { dirPrefix, fileName };
}

/**
 * Strictly parses and validates a Hugging Face GGUF reference (`hf://org/repo/file.gguf`,
 * `hf://org/repo@rev/file.gguf`, or `https://huggingface.co/<org>/<repo>/resolve/<rev>/<file>.gguf`),
 * rejecting non-HF hosts, non-HTTPS schemes, embedded credentials, non-standard ports, and
 * path traversal, and expanding multi-part split GGUFs automatically.
 */
export function parseHuggingFaceGgufSource(rawInput: string): ParsedHuggingFaceGgufSource {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Hugging Face model URL or hf:// specifier cannot be empty.");
  }

  let org = "";
  let repo = "";
  let revision = "main";
  let rawFilePath: string;

  if (/^hf:\/\//i.test(trimmed)) {
    const rest = trimmed.slice(5);
    if (!rest || rest.includes("\\") || rest.includes("?") || rest.includes("#")) {
      throw new Error("Invalid hf:// specifier (expected hf://org/repo/model.gguf).");
    }
    const parts = rest.split("/");
    if (parts.length < 3) {
      throw new Error("Invalid hf:// specifier (expected hf://org/repo/model.gguf).");
    }
    org = parts[0] ?? "";
    const repoPart = parts[1] ?? "";
    const atIdx = repoPart.indexOf("@");
    if (atIdx >= 0) {
      repo = repoPart.slice(0, atIdx);
      revision = repoPart.slice(atIdx + 1);
    } else {
      repo = repoPart;
      revision = "main";
    }
    rawFilePath = parts.slice(2).join("/");
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid custom brain URL "${trimmed}".`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(
        `Refused custom brain URL "${trimmed}": only https://huggingface.co (or hf://) URLs are allowed.`,
      );
    }
    if (parsed.username || parsed.password) {
      throw new Error("Refused custom brain URL with embedded credentials.");
    }
    if (parsed.port && parsed.port !== "443") {
      throw new Error(`Refused custom brain URL with non-standard port "${parsed.port}".`);
    }
    if (!isAllowedHuggingFaceHost(parsed.hostname, false)) {
      throw new Error(
        `Refused custom brain host "${parsed.hostname}": only huggingface.co and hf.co are allowlisted.`,
      );
    }
    if (parsed.hash) {
      throw new Error("Refused custom brain URL with fragment.");
    }
    // Allow only empty query or harmless `?download=true`.
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!(k === "download" && (v === "true" || v === "1"))) {
        throw new Error(`Refused unexpected query parameter "${k}" in Hugging Face URL.`);
      }
    }
    const rawPath = parsed.pathname.replace(/^\/+/, "");
    // Reject raw percent-encoded traversal BEFORE splitting.
    if (/%2e|%2f|%5c/i.test(rawPath)) {
      throw new Error("Refused encoded path traversal characters in Hugging Face URL.");
    }
    const segs = rawPath.split("/");
    // Expected: <org>/<repo>/(resolve|blob)/<revision>/<file...>
    if (segs.length < 5 || (segs[2] !== "resolve" && segs[2] !== "blob")) {
      throw new Error(
        "Hugging Face URL must match https://huggingface.co/<org>/<repo>/resolve/<revision>/<file>.gguf.",
      );
    }
    org = segs[0] ?? "";
    repo = segs[1] ?? "";
    revision = segs[3] ?? "";
    rawFilePath = segs.slice(4).join("/");
  }

  if (!REPO_SEGMENT_RE.test(org) || !REPO_SEGMENT_RE.test(repo)) {
    throw new Error(`Invalid Hugging Face repository "${org}/${repo}".`);
  }
  if (!REVISION_RE.test(revision) || revision === "." || revision === ".." || revision.includes("..")) {
    throw new Error(`Invalid Hugging Face revision "${revision}".`);
  }
  const { dirPrefix, fileName } = validateRepoRelativePath(rawFilePath);
  const split = parseSplitGgufFileName(fileName);
  const repoId = `${org}/${repo}`;
  const shards = split.shardFileNames.map((shardName, idx) => {
    const repoPath = dirPrefix ? `${dirPrefix}/${shardName}` : shardName;
    const url = `https://huggingface.co/${org}/${repo}/resolve/${revision}/${repoPath}`;
    return {
      shardIndex: idx + 1,
      shardCount: split.shardCount,
      repoPath,
      fileName: shardName,
      url,
    };
  });
  const primary = shards[0];
  if (!primary) {
    throw new Error("Failed to resolve primary GGUF shard.");
  }

  return {
    repoId,
    org,
    repo,
    revision,
    primaryRepoPath: primary.repoPath,
    primaryFileName: primary.fileName,
    primaryUrl: primary.url,
    split,
    shards,
  };
}

/** Validates an enterprise LAN / HTTPS OpenAI-compatible server endpoint URL. */
export function validateEnterpriseEndpointUrl(
  rawUrl: string,
): { ok: true; normalizedUrl: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "Enterprise endpoint URL is empty." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid enterprise endpoint URL." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: `Unsupported protocol "${url.protocol}" (expected https:// or http://).` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Enterprise endpoint URL must not embed credentials." };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "0.0.0.0" || host === "::" || /^0\./.test(host)) {
    return { ok: false, reason: `Refused wildcard host "${host}".` };
  }
  // Always block IPv4-mapped/translated IPv6 & NAT64 literals (e.g. ::ffff:169.254.169.254,
  // ::ffff:a9fe:a9fe, ::ffff:fe80:0, ::ffff:0:*, 64:ff9b::*), IPv4 link-local/metadata
  // (169.254.0.0/16), IPv6 link-local (fe80::/10), site-local (fec0::/10), and multicast (ff00::/8).
  if (
    /^169\.254\./.test(host) ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^fec[0-9a-f]:/i.test(host) ||
    /^ff[0-9a-f]{2}:/i.test(host) ||
    /^64:ff9b:/i.test(host) ||
    host.includes("::ffff:") ||
    /^0+:0+:0+:0+:0+:ffff:/i.test(host)
  ) {
    return { ok: false, reason: `Refused link-local / metadata / IPv4-mapped host "${host}".` };
  }
  if (url.protocol === "http:") {
    const isLoopback =
      host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
    const isPrivateLan =
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host) ||
      host.endsWith(".local") ||
      host.endsWith(".lan") ||
      host.endsWith(".ts.net");
    if (!isLoopback && !isPrivateLan) {
      return {
        ok: false,
        reason: `Refused plain http:// to non-LAN host "${host}"; use https:// for remote enterprise servers.`,
      };
    }
  }
  let normalizedUrl = url.toString();
  while (normalizedUrl.endsWith("/")) {
    normalizedUrl = normalizedUrl.slice(0, -1);
  }
  return { ok: true, normalizedUrl };
}

/** Derives a safe lowercase registry ID (`[a-z0-9._-]`) from a GGUF filename or model ID. */
export function slugifyCustomModelId(raw: string): string {
  let base = raw
    .replace(/\.gguf$/i, "")
    .replace(/-\d{2,5}-of-\d{2,5}$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 60);
  while (base.length > 0 && (base.endsWith("-") || base.endsWith(".") || base.endsWith("_"))) {
    base = base.slice(0, -1);
  }
  return base.length >= 2 ? base : `custom-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}

// --- SSRF-Hardened HuggingFace Fetch -------------------------------------

function parseLfsSha256FromEtag(etag: string | null): string | null {
  if (!etag) return null;
  const cleaned = etag.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "").toLowerCase();
  return SHA256_RE.test(cleaned) ? cleaned : null;
}

function parsePositiveIntHeader(val: string | null): number {
  if (!val) return 0;
  const n = Number(val.trim());
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const slash = header.lastIndexOf("/");
  if (slash === -1) return 0;
  const parsed = Number(header.slice(slash + 1));
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

async function assertPublicHuggingFaceUrl(
  url: URL,
  allowSubdomains: boolean,
  dnsLookup: DnsLookupFn,
): Promise<void> {
  if (url.protocol !== "https:") {
    throw new Error(`Refused non-HTTPS URL "${url.origin}" during Hugging Face fetch.`);
  }
  if (url.username || url.password) {
    throw new Error("Refused URL with embedded credentials during Hugging Face fetch.");
  }
  if (url.port && url.port !== "443") {
    throw new Error(`Refused non-standard port "${url.port}" during Hugging Face fetch.`);
  }
  if (!isAllowedHuggingFaceHost(url.hostname, allowSubdomains)) {
    throw new Error(
      `Refused redirect or host "${url.hostname}": outside the huggingface.co / hf.co allowlist.`,
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await dnsLookup(host);
  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${host}".`);
  }
  for (const addr of addresses) {
    if (!isPublicIp(addr.address)) {
      throw new Error(
        `Refused "${host}": resolved to non-public IP address (${addr.address}); blocked SSRF.`,
      );
    }
  }
}

interface SafeHfFetchResult {
  response: Response;
  finalUrl: string;
  linkedSizeBytes: number;
  linkedLfsSha256: string | null;
}

/**
 * Fetches a Hugging Face URL with strict manual redirect handling:
 * - Initial URL must be `https://huggingface.co` or `https://hf.co`.
 * - Every redirect hop must remain HTTPS within `*.huggingface.co` / `*.hf.co`.
 * - Every hop's DNS answers must all be public IPs (`isPublicIp`).
 * - Captures `x-linked-size` and `x-linked-etag` (LFS SHA-256) from hub 302 responses before
 *   following to the CDN/CAS host.
 * - Never sends `Authorization` or `Cookie` headers.
 */
export async function safeHuggingFaceFetch(
  initialUrl: string,
  options: {
    method: "HEAD" | "GET";
    headers?: Record<string, string>;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    dnsLookup?: DnsLookupFn;
    /** Stop on the first 302 if it already provides `x-linked-size` (fast metadata HEAD). */
    stopOnLinkedMetadata?: boolean;
  },
): Promise<SafeHfFetchResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const dnsFn: DnsLookupFn =
    options.dnsLookup ??
    ((hostname: string) => dnsLookupDefault(hostname, { all: true }));

  let current = new URL(initialUrl);
  let linkedSizeBytes = 0;
  let linkedLfsSha256: string | null = null;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    await assertPublicHuggingFaceUrl(current, hop > 0, dnsFn);

    const safeHeaders: Record<string, string> = {};
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        const lower = k.toLowerCase();
        if (lower === "authorization" || lower === "cookie") continue;
        safeHeaders[k] = v;
      }
    }

    const res = await fetchFn(current.toString(), {
      method: options.method,
      headers: Object.keys(safeHeaders).length > 0 ? safeHeaders : undefined,
      redirect: "manual",
      signal: options.signal,
    });

    const xSize = parsePositiveIntHeader(res.headers.get("x-linked-size"));
    if (xSize > 0 && linkedSizeBytes === 0) linkedSizeBytes = xSize;
    const xEtag = parseLfsSha256FromEtag(res.headers.get("x-linked-etag"));
    if (xEtag && !linkedLfsSha256) linkedLfsSha256 = xEtag;

    const isRedirect =
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308;
    const location = isRedirect ? res.headers.get("location") : null;
    if (!location) {
      return {
        response: res,
        finalUrl: current.toString(),
        linkedSizeBytes,
        linkedLfsSha256,
      };
    }

    // Validate the redirect target even if we stop on linked metadata, so an evil redirect is
    // always caught and rejected!
    const nextUrl = new URL(location, current);
    await assertPublicHuggingFaceUrl(nextUrl, true, dnsFn);

    if (options.stopOnLinkedMetadata && options.method === "HEAD" && linkedSizeBytes > 0) {
      await res.body?.cancel().catch(() => undefined);
      return {
        response: res,
        finalUrl: nextUrl.toString(),
        linkedSizeBytes,
        linkedLfsSha256,
      };
    }

    await res.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new Error(`Too many redirects (>${MAX_REDIRECT_HOPS}) while fetching Hugging Face model.`);
    }
    current = nextUrl;
  }

  throw new Error("Exceeded redirect limit while fetching Hugging Face model.");
}

// --- Local File Verification & Durable Resumable Part Helpers ------------

function resumablePartPath(destPath: string): string {
  return destPath + PART_EXTENSION;
}

async function createFreshPartFile(partPath: string): Promise<FileHandle> {
  const staged = tempPathBeside(partPath);
  const handle = await openNoFollow(staged, NEW_PART, 0o600);
  try {
    await renameReplacing(staged, partPath);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  return handle;
}

/** Reads and hashes a regular file without following symlinks, verifying optional GGUF magic header. */
async function hashAndInspectRegularFileNoFollow(
  filePath: string,
  requireGgufMagic: boolean,
): Promise<{ sizeBytes: number; sha256: string }> {
  const handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Refused "${basename(filePath)}": not a regular file.`);
    }
    if (requireGgufMagic && st.size < GGUF_MAGIC.length) {
      throw new Error(`Refused "${basename(filePath)}": file is too small to be a valid GGUF model.`);
    }
    const hash = createHash("sha256");
    const chunkBuf = Buffer.allocUnsafe(1024 * 1024);
    let totalRead = 0;
    let checkedMagic = !requireGgufMagic;
    for (;;) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      const slice = chunkBuf.subarray(0, bytesRead);
      if (!checkedMagic) {
        if (bytesRead < GGUF_MAGIC.length || !slice.subarray(0, 4).equals(GGUF_MAGIC)) {
          throw new Error(
            `Refused "${basename(filePath)}": missing GGUF magic header (not a valid GGUF file).`,
          );
        }
        checkedMagic = true;
      }
      hash.update(slice);
      totalRead += bytesRead;
    }
    return { sizeBytes: totalRead, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

function sha256EqualsConstantTime(actualHex: string, expectedHex: string): boolean {
  const normExpected = expectedHex.trim().toLowerCase();
  const normActual = actualHex.trim().toLowerCase();
  if (!SHA256_RE.test(normExpected) || !SHA256_RE.test(normActual)) return false;
  const a = Buffer.from(normActual, "hex");
  const b = Buffer.from(normExpected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function evaluateHardwareFit(
  totalSizeBytes: number,
  hw: HardwareProfile | null,
): CustomModelPreflightReport["hardwareFit"] {
  const weightGb = totalSizeBytes / GIB;
  // Working VRAM = weights + ~1.5 GiB KV/activation margin (minimum 0.6 GiB for tiny models).
  const estimatedVramGb = Number((weightGb + Math.min(2.5, Math.max(0.6, weightGb * 0.1))).toFixed(2));
  const totalVramBytes = hw?.totalVramBytes ?? 0;
  const availableVramGb = Number(
    (
      (hw?.unifiedMemory && totalVramBytes <= 0
        ? (hw.systemRamBytes || totalmem()) * 0.75
        : totalVramBytes) / GIB
    ).toFixed(2),
  );
  const systemRamGb = Number(((hw?.systemRamBytes || totalmem()) / GIB).toFixed(2));
  const detectedTier = resolveVramBudgetTierId(totalVramBytes > 0 ? totalVramBytes : null, "auto");
  const tierProfile = VRAM_TIER_PROFILES[detectedTier];
  const recommendedMinVramGb = Math.ceil(estimatedVramGb + 2.0);
  const requiresEnterpriseHardware = recommendedMinVramGb > 32;

  let status: CustomModelFitStatus;
  if (availableVramGb >= estimatedVramGb + tierProfile.osAndStageNominalGb) {
    status = "fits-vram";
  } else if (availableVramGb >= estimatedVramGb + tierProfile.osAndStageYieldedGb) {
    status = "tight-vram";
  } else if (systemRamGb >= weightGb + 4.0) {
    status = "requires-cpu-offload";
  } else {
    status = "exceeds-hardware";
  }

  return {
    status,
    detectedTier,
    estimatedVramGb,
    availableVramGb,
    systemRamGb,
    requiresEnterpriseHardware,
    requiresCpuOffload: status === "requires-cpu-offload" || status === "exceeds-hardware",
    recommendedMinVramGb,
  };
}

// --- CustomBrainModelManager ---------------------------------------------

/**
 * Manages BYO custom Hugging Face GGUFs (single & multi-part split), local `.gguf` bindings,
 * and enterprise LAN/HTTPS OpenAI-compatible server bindings.
 *
 * Maps 1:1 to `models.custom.list`, `models.custom.inspectHf`, `models.custom.importHf`,
 * and `models.custom.remove` for Settings → Mind UI & `astra models import-hf` CLI.
 */
export class CustomBrainModelManager {
  private readonly modelsDir: string;
  private readonly customRootDir: string;
  private readonly config: CustomBrainConfigAdapter;
  private readonly hardwareProfileFn?: () => HardwareProfile | null;
  private readonly resourceGovernor?: ResourceGovernor;
  private readonly fetchImpl?: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly now: () => Date;
  private readonly turn: OwnModelTurn;

  constructor(options: CustomBrainModelManagerOptions) {
    this.modelsDir = resolve(options.modelsDir);
    this.customRootDir = join(this.modelsDir, "custom");
    this.config = options.config;
    this.hardwareProfileFn = options.hardwareProfile;
    this.resourceGovernor = options.resourceGovernor;
    this.fetchImpl = options.fetchImpl;
    this.dnsLookup = options.dnsLookup;
    this.now = options.now ?? (() => new Date());
    this.turn = options.turn ?? ((signal, run) => run(signal));
  }

  /**
   * Maps 1:1 to `models.custom.list`.
   * Purely local — performs zero network calls.
   */
  list(): CustomBrainListResult {
    const reg = this.config.getRegistry();
    const models: CustomBrainListItem[] = reg.models.map((entry) => {
      let onDisk = true;
      const missingShards: string[] = [];
      if (entry.kind === "huggingface-gguf" || entry.kind === "local-gguf") {
        if (!entry.localPath) {
          onDisk = false;
        } else {
          const primaryName = basename(entry.localPath);
          const dir = dirname(entry.localPath);
          let expectedFiles: string[];
          try {
            const split = parseSplitGgufFileName(primaryName);
            expectedFiles = split.shardFileNames;
          } catch {
            expectedFiles = [primaryName];
          }
          for (const fname of expectedFiles) {
            if (!existsSync(join(dir, fname))) {
              missingShards.push(fname);
            }
          }
          onDisk = missingShards.length === 0;
        }
      }
      return {
        entry,
        active: reg.activeCustomBrainId === entry.id,
        onDisk,
        missingShards,
      };
    });
    return {
      activeCustomBrainId: reg.activeCustomBrainId,
      models,
    };
  }

  /**
   * Maps 1:1 to `models.custom.inspectHf`.
   * Explicit user-consent preflight: resolves single or split GGUF shard sizes & LFS SHA-256
   * digests via HEAD, checks free disk space and VRAM/RAM tier fit, and returns clear warnings.
   * Never writes or downloads model weights.
   */
  async inspectHf(input: InspectHfCustomModelInput): Promise<CustomModelPreflightReport> {
    const source = parseHuggingFaceGgufSource(input.source);
    if (input.expectedSha256 !== undefined && !SHA256_RE.test(input.expectedSha256.trim().toLowerCase())) {
      throw new Error("Invalid expectedSha256: must be a 64-character hexadecimal SHA-256 string.");
    }

    const shards: CustomModelShardPreflight[] = [];
    let totalSizeBytes = 0;

    for (const shard of source.shards) {
      const head = await safeHuggingFaceFetch(shard.url, {
        method: "HEAD",
        signal: input.signal,
        fetchImpl: this.fetchImpl,
        dnsLookup: this.dnsLookup,
        stopOnLinkedMetadata: true,
      });
      await head.response.body?.cancel().catch(() => undefined);
      if (
        !head.response.ok &&
        head.response.status !== 301 &&
        head.response.status !== 302 &&
        head.response.status !== 307 &&
        head.response.status !== 308
      ) {
        throw new Error(
          `Hugging Face preflight failed for "${shard.fileName}" with HTTP ${head.response.status}.`,
        );
      }
      const sizeBytes =
        head.linkedSizeBytes || parsePositiveIntHeader(head.response.headers.get("content-length"));
      totalSizeBytes += sizeBytes;
      shards.push({
        shardIndex: shard.shardIndex,
        shardCount: shard.shardCount,
        fileName: shard.fileName,
        url: shard.url,
        sizeBytes,
        lfsSha256: head.linkedLfsSha256,
      });
    }

    const disk = await probeDiskSpace(this.modelsDir, totalSizeBytes, 1.1);
    const hw =
      input.hardwareProfile !== undefined
        ? input.hardwareProfile
        : this.hardwareProfileFn
          ? this.hardwareProfileFn()
          : this.resourceGovernor
            ? (() => {
                const snap = this.resourceGovernor.getSnapshot();
                const derivedFree =
                  typeof snap.freeVramBytes === "number" && Number.isFinite(snap.freeVramBytes)
                    ? Math.max(0, Math.min(snap.totalVramBytes, snap.freeVramBytes))
                    : Math.max(
                        0,
                        snap.totalVramBytes -
                          Math.max(snap.usedVramBytes ?? 0, snap.allocatedVramBytes),
                      );
                return {
                  gpuName: null,
                  totalVramBytes: snap.totalVramBytes,
                  ...(snap.usedVramBytes !== undefined
                    ? { usedVramBytes: snap.usedVramBytes }
                    : {}),
                  freeVramBytes: derivedFree,
                  systemRamBytes: snap.systemRamBytes,
                  cpuThreads: 8,
                  activeGameOrRender: false,
                };
              })()
            : null;
    const hardwareFit = evaluateHardwareFit(totalSizeBytes, hw);

    const warnings: string[] = [];
    if (!disk.enough) {
      warnings.push(
        `Insufficient disk space: ${(disk.availableBytes / GIB).toFixed(2)} GiB free, need ${(disk.requiredBytes / GIB).toFixed(2)} GiB (with 10% headroom).`,
      );
    }
    if (source.split.isSplit) {
      warnings.push(
        `Multi-part split GGUF (${source.split.shardCount} shards, ${(totalSizeBytes / GIB).toFixed(2)} GiB total). All shards will be downloaded into one folder and loaded from part 1.`,
      );
    }
    if (hardwareFit.status === "exceeds-hardware") {
      warnings.push(
        `Enterprise hardware required: estimated ~${hardwareFit.estimatedVramGb.toFixed(1)} GiB VRAM (recommended >= ${hardwareFit.recommendedMinVramGb} GiB) exceeds this machine's ${hardwareFit.availableVramGb.toFixed(1)} GiB VRAM and ${hardwareFit.systemRamGb.toFixed(1)} GiB RAM.`,
      );
    } else if (hardwareFit.status === "requires-cpu-offload") {
      warnings.push(
        `Model (~${hardwareFit.estimatedVramGb.toFixed(1)} GiB) exceeds GPU VRAM (${hardwareFit.availableVramGb.toFixed(1)} GiB) and will require CPU RAM offload (slower generation).`,
      );
    } else if (hardwareFit.status === "tight-vram") {
      warnings.push(
        `Tight VRAM fit (~${hardwareFit.estimatedVramGb.toFixed(1)} GiB on ${hardwareFit.availableVramGb.toFixed(1)} GiB GPU); Q8_0 KV and 3D stage yielding recommended.`,
      );
    }
    const allHaveLfs = shards.every((s) => s.lfsSha256 !== null);
    const hasExpectedDigests = Boolean(input.expectedSha256) || allHaveLfs;
    if (!hasExpectedDigests) {
      warnings.push(
        "No publisher LFS SHA-256 or user SHA-256 was available during preflight; Astra will compute and record the downloaded SHA-256 locally.",
      );
    }
    if (source.revision === "main") {
      warnings.push(
        'Source points to floating branch "main" rather than an immutable commit hash; consider pinning a commit SHA or supplying expectedSha256.',
      );
    }

    const suggestedId = slugifyCustomModelId(source.primaryFileName);
    const suggestedLabel = `${source.repo} (${source.split.stem})`;
    const sizeText =
      totalSizeBytes > 0 ? `${(totalSizeBytes / GIB).toFixed(2)} GiB` : "unknown size";
    const consentSummary = `Download ${suggestedLabel} from huggingface.co/${source.repoId} (${source.split.shardCount} file${source.split.shardCount === 1 ? "" : "s"}, ${sizeText}). Fit: ${hardwareFit.status}.`;

    return {
      source,
      suggestedId,
      suggestedLabel,
      totalSizeBytes,
      shardCount: source.split.shardCount,
      shards,
      disk,
      hardwareFit,
      hasExpectedDigests,
      requiresUserConsent: true,
      consentSummary,
      warnings,
    };
  }

  /** Alias matching the Phase 0 brief naming (`inspectCustomModel`). */
  inspectCustomModel(input: InspectHfCustomModelInput): Promise<CustomModelPreflightReport> {
    return this.inspectHf(input);
  }

  /**
   * Maps 1:1 to `models.custom.importHf`.
   * Downloads a single or multi-part split GGUF from Hugging Face into `<modelsDir>/custom/<id>/`
   * using symlink-safe resumable `.part` writes, GGUF magic header checks, and constant-time
   * SHA-256 verification, then records metadata in sealed config.
   */
  async importHf(input: ImportHfCustomModelInput): Promise<CustomBrainModelEntry> {
    if (input.userConsented !== true) {
      throw new Error(
        "Explicit user consent is required before downloading a custom Hugging Face model (inspectHf first, then pass userConsented: true).",
      );
    }
    return this.turn(input.signal, (signal) => this.fetchHf({ ...input, signal }));
  }

  private async fetchHf(input: ImportHfCustomModelInput): Promise<CustomBrainModelEntry> {
    const source = parseHuggingFaceGgufSource(input.source);
    const modelId = input.id ? slugifyCustomModelId(input.id) : slugifyCustomModelId(source.primaryFileName);
    const label = (input.label?.trim() || `${source.repo} (${source.split.stem})`).slice(0, 120);
    const verifyLfs = input.verifyLfsEtag !== false;

    if (input.expectedSha256 !== undefined) {
      const norm = input.expectedSha256.trim().toLowerCase();
      if (!SHA256_RE.test(norm)) {
        throw new Error("Invalid expectedSha256: must be a 64-character hex SHA-256 digest.");
      }
    }

    const targetDir = resolve(this.customRootDir, modelId);
    if (!targetDir.startsWith(`${this.customRootDir}${sep}`)) {
      throw new Error(`Refused unsafe custom model directory for id "${modelId}".`);
    }
    await mkdir(targetDir, { recursive: true, mode: 0o700 });

    // Preflight shard sizes (and LFS digests) so multi-part progress and disk check are accurate.
    const shardSizes: number[] = [];
    const shardLfsPins: (string | null)[] = [];
    let overallTotalBytes = 0;

    for (const shard of source.shards) {
      const head = await safeHuggingFaceFetch(shard.url, {
        method: "HEAD",
        signal: input.signal,
        fetchImpl: this.fetchImpl,
        dnsLookup: this.dnsLookup,
        stopOnLinkedMetadata: true,
      });
      await head.response.body?.cancel().catch(() => undefined);
      if (
        !head.response.ok &&
        head.response.status !== 301 &&
        head.response.status !== 302 &&
        head.response.status !== 307 &&
        head.response.status !== 308
      ) {
        throw new Error(
          `Hugging Face preflight failed for "${shard.fileName}" with HTTP ${head.response.status}.`,
        );
      }
      const sz =
        head.linkedSizeBytes || parsePositiveIntHeader(head.response.headers.get("content-length"));
      shardSizes.push(sz);
      shardLfsPins.push(head.linkedLfsSha256);
      overallTotalBytes += sz;
    }

    if (!input.skipDiskCheck && overallTotalBytes > 0) {
      await checkFreeDiskSpace(targetDir, overallTotalBytes, 1.1);
    }

    const shardSha256s: string[] = [];
    let totalDownloadedBytes = 0;
    let verifiedCount = 0;
    let completedBeforeCurrent = 0;

    for (let i = 0; i < source.shards.length; i += 1) {
      const shard = source.shards[i];
      if (!shard) continue;
      if (!isSafeGgufFileName(shard.fileName)) {
        throw new Error(`Refused unsafe shard filename "${shard.fileName}".`);
      }
      const destPath = resolve(targetDir, shard.fileName);
      if (!destPath.startsWith(`${targetDir}${sep}`)) {
        throw new Error(`Refused path traversal in shard destination "${shard.fileName}".`);
      }

      const explicitPin =
        input.expectedShardSha256s?.[shard.fileName] ??
        input.expectedShardSha256s?.[String(shard.shardIndex)] ??
        (shard.shardIndex === 1 ? input.expectedSha256 : undefined);
      const lfsPin = verifyLfs ? shardLfsPins[i] ?? null : null;
      const expectedPin = explicitPin?.trim().toLowerCase() ?? lfsPin;

      const downloaded = await this.downloadSingleShard({
        url: shard.url,
        destPath,
        fileName: shard.fileName,
        shardIndex: shard.shardIndex,
        shardCount: shard.shardCount,
        expectedSizeBytes: shardSizes[i] ?? 0,
        expectedSha256: expectedPin,
        verifyLfsEtag: verifyLfs,
        requireGgufMagic: shard.shardIndex === 1,
        cleanupPartialOnAbort: input.cleanupPartialOnAbort === true,
        signal: input.signal,
        onShardProgress: input.onProgress
          ? (receivedBytes, totalBytes) => {
              input.onProgress?.({
                shardIndex: shard.shardIndex,
                shardCount: shard.shardCount,
                fileName: shard.fileName,
                receivedBytes,
                totalBytes,
                overallReceivedBytes: completedBeforeCurrent + receivedBytes,
                overallTotalBytes: Math.max(overallTotalBytes, completedBeforeCurrent + totalBytes),
              });
            }
          : undefined,
      });

      shardSha256s.push(downloaded.sha256);
      totalDownloadedBytes += downloaded.sizeBytes;
      completedBeforeCurrent += downloaded.sizeBytes;
      if (downloaded.verifiedAgainstPin) verifiedCount += 1;
    }

    const primaryPath = resolve(targetDir, source.primaryFileName);
    const weightGb = totalDownloadedBytes / GIB;
    const entry: CustomBrainModelEntry = CustomBrainModelEntrySchema.parse({
      id: modelId,
      label,
      kind: "huggingface-gguf",
      localPath: primaryPath,
      sourceUrl: source.primaryUrl,
      repoId: source.repoId,
      revision: source.revision,
      fileName: source.primaryFileName,
      shardCount: source.split.shardCount,
      sizeBytes: totalDownloadedBytes,
      sha256: shardSha256s[0],
      ...(source.split.isSplit ? { shardSha256s } : {}),
      userVerifiedSha256: verifiedCount === source.shards.length && verifiedCount > 0,
      recommendedMinVramGb: Math.max(2, Math.ceil(weightGb + 2.0)),
      addedAt: this.now().toISOString(),
      ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 300) } : {}),
    });

    await this.upsertEntry(entry, input.activate === true);
    return entry;
  }

  /** Alias matching the Phase 0 brief naming (`downloadCustomModel`). */
  downloadCustomModel(input: ImportHfCustomModelInput): Promise<CustomBrainModelEntry> {
    return this.importHf(input);
  }

  /**
   * Binds an existing local `.gguf` file on disk (single-file or multi-part split GGUF)
   * without following symlinks (`openNoFollow`), verifies GGUF magic header and optional
   * user-provided SHA-256, and records metadata in sealed config.
   */
  async bindLocalGguf(input: BindLocalGgufInput): Promise<CustomBrainModelEntry> {
    const rawPath = input.filePath.trim();
    if (!isAbsolute(rawPath)) {
      throw new Error(`Local GGUF path must be absolute (got "${rawPath}").`);
    }
    const resolvedInput = resolve(rawPath);
    const inputName = basename(resolvedInput);
    const split = parseSplitGgufFileName(inputName);
    const folder = dirname(resolvedInput);

    if (input.expectedSha256 !== undefined && !SHA256_RE.test(input.expectedSha256.trim().toLowerCase())) {
      throw new Error("Invalid expectedSha256: must be a 64-character hex SHA-256 digest.");
    }

    const shardSha256s: string[] = [];
    let totalSizeBytes = 0;

    for (let i = 0; i < split.shardFileNames.length; i += 1) {
      const fname = split.shardFileNames[i];
      if (!fname) continue;
      const shardPath = join(folder, fname);
      const inspected = await hashAndInspectRegularFileNoFollow(shardPath, i === 0);
      shardSha256s.push(inspected.sha256);
      totalSizeBytes += inspected.sizeBytes;
    }

    let userVerifiedSha256 = false;
    if (input.expectedSha256 !== undefined) {
      const actualPrimary = shardSha256s[0] ?? "";
      const expected = input.expectedSha256.trim().toLowerCase();
      if (!sha256EqualsConstantTime(actualPrimary, expected)) {
        throw new CustomBrainChecksumError(split.primaryFileName, expected, actualPrimary);
      }
      userVerifiedSha256 = true;
    }

    const primaryPath = join(folder, split.primaryFileName);
    const modelId = input.id ? slugifyCustomModelId(input.id) : slugifyCustomModelId(split.primaryFileName);
    const label = (input.label?.trim() || split.stem).slice(0, 120);
    const weightGb = totalSizeBytes / GIB;

    const entry: CustomBrainModelEntry = CustomBrainModelEntrySchema.parse({
      id: modelId,
      label,
      kind: "local-gguf",
      localPath: primaryPath,
      fileName: split.primaryFileName,
      shardCount: split.shardCount,
      sizeBytes: totalSizeBytes,
      sha256: shardSha256s[0],
      ...(split.isSplit ? { shardSha256s } : {}),
      userVerifiedSha256,
      recommendedMinVramGb: Math.max(2, Math.ceil(weightGb + 2.0)),
      addedAt: this.now().toISOString(),
      ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 300) } : {}),
    });

    await this.upsertEntry(entry, input.activate === true);
    return entry;
  }

  /** Registers an enterprise LAN or HTTPS OpenAI-compatible server entry in sealed config. */
  async bindEnterpriseEndpoint(input: BindEnterpriseEndpointInput): Promise<CustomBrainModelEntry> {
    const check = validateEnterpriseEndpointUrl(input.baseUrl);
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const modelIdStr = input.modelId.trim();
    if (!modelIdStr || modelIdStr.length > 200) {
      throw new Error("Enterprise endpoint modelId must be 1..200 characters.");
    }
    const id = input.id ? slugifyCustomModelId(input.id) : slugifyCustomModelId(modelIdStr);
    const label = (input.label?.trim() || `${modelIdStr} (Enterprise Endpoint)`).slice(0, 120);

    const entry: CustomBrainModelEntry = CustomBrainModelEntrySchema.parse({
      id,
      label,
      kind: "enterprise-openai",
      baseUrl: check.normalizedUrl,
      modelId: modelIdStr,
      shardCount: 1,
      sizeBytes: 0,
      userVerifiedSha256: false,
      ...(input.recommendedMinVramGb !== undefined
        ? { recommendedMinVramGb: input.recommendedMinVramGb }
        : {}),
      addedAt: this.now().toISOString(),
      ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 300) } : {}),
    });

    await this.upsertEntry(entry, input.activate === true);
    return entry;
  }

  /**
   * Maps 1:1 to `models.custom.remove`.
   * Removes the entry from sealed config, clears `activeCustomBrainId` if it was active,
   * and optionally deletes downloaded files ONLY inside `<modelsDir>/custom/<id>/`.
   */
  async remove(
    id: string,
    options?: { deleteFiles?: boolean },
  ): Promise<{ removed: boolean; deletedFiles: boolean }> {
    const reg = this.config.getRegistry();
    const target = reg.models.find((m) => m.id === id);
    if (!target) {
      return { removed: false, deletedFiles: false };
    }
    const nextModels = reg.models.filter((m) => m.id !== id);
    const nextActive = reg.activeCustomBrainId === id ? null : reg.activeCustomBrainId;
    await this.config.setRegistry({
      activeCustomBrainId: nextActive,
      models: nextModels,
    });

    let deletedFiles = false;
    if (options?.deleteFiles === true && target.kind === "huggingface-gguf") {
      const managedDir = resolve(this.customRootDir, target.id);
      if (managedDir.startsWith(`${this.customRootDir}${sep}`) && existsSync(managedDir)) {
        await rm(managedDir, { recursive: true, force: true });
        deletedFiles = true;
      }
    }
    return { removed: true, deletedFiles };
  }

  /** Sets or clears `activeCustomBrainId` in sealed config. */
  async setActive(id: string | null): Promise<CustomBrainModelEntry | null> {
    const reg = this.config.getRegistry();
    if (id === null) {
      await this.config.setRegistry({ ...reg, activeCustomBrainId: null });
      return null;
    }
    const found = reg.models.find((m) => m.id === id);
    if (!found) {
      throw new Error(`Custom brain model "${id}" is not registered.`);
    }
    await this.config.setRegistry({ ...reg, activeCustomBrainId: found.id });
    return found;
  }

  private async upsertEntry(entry: CustomBrainModelEntry, activate: boolean): Promise<void> {
    const reg = this.config.getRegistry();
    const without = reg.models.filter((m) => m.id !== entry.id);
    if (without.length >= MAX_CUSTOM_MODELS) {
      throw new Error(`At most ${MAX_CUSTOM_MODELS} custom brain models may be registered.`);
    }
    const nextModels = [...without, entry];
    const nextActive = activate ? entry.id : reg.activeCustomBrainId;
    await this.config.setRegistry({
      activeCustomBrainId: nextActive,
      models: nextModels,
    });
  }

  private async downloadSingleShard(opts: {
    url: string;
    destPath: string;
    fileName: string;
    shardIndex: number;
    shardCount: number;
    expectedSizeBytes: number;
    expectedSha256: string | null;
    verifyLfsEtag: boolean;
    requireGgufMagic: boolean;
    cleanupPartialOnAbort: boolean;
    signal?: AbortSignal;
    onShardProgress?: (receivedBytes: number, totalBytes: number) => void;
  }): Promise<{ path: string; sizeBytes: number; sha256: string; verifiedAgainstPin: boolean }> {
    const partPath = resumablePartPath(opts.destPath);
    const destDir = dirname(opts.destPath);

    // Multi-part resume: if an earlier shard already finished and sits cleanly at `destPath`,
    // verify it without following links and reuse it instead of re-downloading gigabytes.
    try {
      const existingFinal = await lstat(opts.destPath);
      if (existingFinal.isFile()) {
        const inspected = await hashAndInspectRegularFileNoFollow(
          opts.destPath,
          opts.requireGgufMagic,
        );
        const matchesPin = opts.expectedSha256
          ? sha256EqualsConstantTime(inspected.sha256, opts.expectedSha256)
          : opts.expectedSizeBytes === 0 || inspected.sizeBytes >= opts.expectedSizeBytes * 0.98;
        if (matchesPin) {
          opts.onShardProgress?.(inspected.sizeBytes, inspected.sizeBytes);
          return {
            path: opts.destPath,
            sizeBytes: inspected.sizeBytes,
            sha256: inspected.sha256,
            verifiedAgainstPin: opts.expectedSha256 !== null,
          };
        }
      }
    } catch {
      // Final shard absent or unreadable; proceed with resumable download below.
    }

    let existingBytes = 0;
    try {
      const st = await lstat(partPath);
      if (st.isFile()) existingBytes = st.size;
    } catch {
      existingBytes = 0;
    }

    const issueGet = (offset: number): Promise<SafeHfFetchResult> =>
      safeHuggingFaceFetch(opts.url, {
        method: "GET",
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : undefined,
        signal: opts.signal,
        fetchImpl: this.fetchImpl,
        dnsLookup: this.dnsLookup,
      });

    let fetched = await issueGet(existingBytes);
    let effectiveExpectedSha256 =
      opts.expectedSha256 ?? (opts.verifyLfsEtag ? fetched.linkedLfsSha256 : null);

    const finalizePart = async (): Promise<{
      path: string;
      sizeBytes: number;
      sha256: string;
      verifiedAgainstPin: boolean;
    }> => {
      let inspected: { sizeBytes: number; sha256: string };
      try {
        inspected = await hashAndInspectRegularFileNoFollow(partPath, opts.requireGgufMagic);
      } catch (err) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw err;
      }
      if (effectiveExpectedSha256) {
        if (!sha256EqualsConstantTime(inspected.sha256, effectiveExpectedSha256)) {
          await rm(partPath, { force: true }).catch(() => undefined);
          throw new CustomBrainChecksumError(opts.fileName, effectiveExpectedSha256, inspected.sha256);
        }
      }
      await renameReplacing(partPath, opts.destPath);
      await syncFolder(destDir);
      return {
        path: opts.destPath,
        sizeBytes: inspected.sizeBytes,
        sha256: inspected.sha256,
        verifiedAgainstPin: effectiveExpectedSha256 !== null,
      };
    };

    if (fetched.response.status === 416 && existingBytes > 0) {
      await fetched.response.body?.cancel().catch(() => undefined);
      if (opts.expectedSizeBytes > 0 && existingBytes >= opts.expectedSizeBytes * 0.98) {
        return finalizePart();
      }
      await rm(partPath, { force: true }).catch(() => undefined);
      existingBytes = 0;
      fetched = await issueGet(0);
      if (!effectiveExpectedSha256 && opts.verifyLfsEtag && fetched.linkedLfsSha256) {
        effectiveExpectedSha256 = fetched.linkedLfsSha256;
      }
    }

    if (!fetched.response.ok) {
      await fetched.response.body?.cancel().catch(() => undefined);
      if (fetched.response.status === 404 || fetched.response.status === 410) {
        await rm(partPath, { force: true }).catch(() => undefined);
      }
      throw new Error(
        `Custom model download failed for "${opts.fileName}" with HTTP ${fetched.response.status}.`,
      );
    }

    const append = existingBytes > 0 && fetched.response.status === 206;
    if (!append) existingBytes = 0;

    const contentLength = parsePositiveIntHeader(fetched.response.headers.get("content-length"));
    const totalBytes =
      parseContentRangeTotal(fetched.response.headers.get("content-range")) ||
      (contentLength > 0
        ? existingBytes + contentLength
        : fetched.linkedSizeBytes || opts.expectedSizeBytes);

    let received = existingBytes;
    opts.onShardProgress?.(received, totalBytes);

    let handle: FileHandle;
    try {
      handle = append
        ? await openNoFollow(partPath, APPEND_TO_PART)
        : await createFreshPartFile(partPath);
    } catch (error) {
      await fetched.response.body?.cancel().catch(() => undefined);
      throw error;
    }

    try {
      if (fetched.response.body) {
        const reader = fetched.response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await handle.write(value);
            received += value.byteLength;
            opts.onShardProgress?.(received, totalBytes);
          }
        }
      } else {
        const buf = Buffer.from(await fetched.response.arrayBuffer());
        if (buf.byteLength > 0) {
          await handle.write(buf);
          received += buf.byteLength;
          opts.onShardProgress?.(received, totalBytes);
        }
      }
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      const shouldClean = !opts.signal?.aborted || opts.cleanupPartialOnAbort;
      if (shouldClean) {
        await rm(partPath, { force: true }).catch(() => undefined);
      }
      throw error;
    }
    await handle.close();

    if (opts.expectedSizeBytes > 0 && received < opts.expectedSizeBytes * 0.98) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw new Error(
        `Downloaded "${opts.fileName}" appears incomplete (${received} bytes < expected ${opts.expectedSizeBytes} bytes); partial file removed.`,
      );
    }

    return finalizePart();
  }
}

/** Creates a `CustomBrainConfigAdapter` bound to a live `ConfigStore`. */
export function createConfigStoreCustomBrainAdapter(store: {
  readonly value: { customBrain: CustomBrainRegistryConfig };
  update(patch: { customBrain: CustomBrainRegistryConfig }): Promise<void>;
}): CustomBrainConfigAdapter {
  return {
    getRegistry: () => store.value.customBrain,
    setRegistry: (next) => store.update({ customBrain: next }),
  };
}
