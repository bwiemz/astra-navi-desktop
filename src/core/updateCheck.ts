import { createHash, sign, timingSafeEqual, verify } from "node:crypto";
import { existsSync } from "node:fs";
import {
  detectDistributionChannel,
  shouldCheckGithubUpdates,
  type UpdateCheckResult,
} from "../shared/distribution.ts";
import {
  DEFAULT_PINNED_MANIFEST_ORIGINS,
  DEFAULT_SIGNED_MANIFEST_URL,
  DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
  MAX_ROOT_MANIFEST_AGE_MS,
  manifestFloorEntry,
  negotiateCompanionProtocol,
  selectManifestArtifact,
  validatePinnedHttpsUrl,
  verifySignedRuntimeManifest,
  type CompanionProtocolNegotiationResult,
  type PinnedOriginRule,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimeManifest,
  type SignedRuntimePlatform,
  type UpdateFloorState,
  type UpdateFloorStore,
  type VerifySignedRuntimeManifestResult,
} from "./signedRuntimeManifest.ts";

export type { UpdateCheckResult };

/**
 * Distribution channels recognized by the update subsystem.
 * Any non-`standalone` channel is managed by an external storefront or OS package manager
 * (`flatpak`, `msix`, `steam`, `itch`, `homebrew`, `deb`, `rpm`, `aur`) so in-app updates
 * are automatically disabled.
 */
export type ManagedDistributionChannel =
  | "standalone"
  | "steam"
  | "itch"
  | "flatpak"
  | "msix"
  | "homebrew"
  | "deb"
  | "rpm"
  | "aur";

export const IN_APP_UPDATE_DISABLED_CHANNELS: ReadonlySet<ManagedDistributionChannel> = new Set([
  "flatpak",
  "msix",
  "steam",
  "itch",
  "homebrew",
  "deb",
  "rpm",
  "aur",
]);

const EXPLICIT_MANAGED_CHANNELS: ReadonlySet<string> = new Set<ManagedDistributionChannel>([
  "standalone",
  "steam",
  "itch",
  "flatpak",
  "msix",
  "homebrew",
  "deb",
  "rpm",
  "aur",
]);

/**
 * Detects whether this installation is managed by a storefront or OS package manager
 * (`flatpak`, `msix`, `steam`, `itch`, `homebrew`, `deb`, `rpm`, `aur`) so standalone
 * in-app updates auto-disable cleanly.
 */
export function detectManagedDistributionChannel(
  env?: Record<string, string | undefined>,
  exists: (path: string) => boolean = existsSync,
  options: { execPath?: string; platform?: NodeJS.Platform; windowsStore?: boolean } = {},
): ManagedDistributionChannel {
  const source = env ?? process.env;
  const explicit = source["ASTRA_NAVI_DISTRIBUTION"]?.trim().toLowerCase();
  if (explicit && EXPLICIT_MANAGED_CHANNELS.has(explicit)) {
    return explicit as ManagedDistributionChannel;
  }

  const baseChannel = detectDistributionChannel(source, exists);
  if (baseChannel !== "standalone") {
    return baseChannel;
  }

  const pkgMgr = source["ASTRA_NAVI_PACKAGE_MANAGER"]?.trim().toLowerCase();
  if (pkgMgr && EXPLICIT_MANAGED_CHANNELS.has(pkgMgr)) {
    return pkgMgr as ManagedDistributionChannel;
  }

  const platform = options.platform ?? process.platform;
  const execPath = (options.execPath ?? process.execPath ?? "").replace(/\\/g, "/");
  const isWindowsStore =
    options.windowsStore ??
    Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore);

  if (
    isWindowsStore ||
    Boolean(source["ASTRA_NAVI_MSIX"]?.trim()) ||
    Boolean(source["PACKAGE_FAMILY_NAME"]?.trim()) ||
    /\/WindowsApps\//i.test(execPath)
  ) {
    return "msix";
  }

  if (
    Boolean(source["ASTRA_NAVI_HOMEBREW"]?.trim()) ||
    (platform === "darwin" &&
      (/^\/opt\/homebrew\/Caskroom\//i.test(execPath) ||
        /^\/usr\/local\/Caskroom\//i.test(execPath) ||
        exists("/opt/homebrew/Caskroom/astra-navi-desktop") ||
        exists("/usr/local/Caskroom/astra-navi-desktop")))
  ) {
    return "homebrew";
  }

  if (platform === "linux") {
    if (
      exists("/usr/share/astra-navi-desktop/.aur-managed") ||
      (exists("/opt/astra-navi-desktop/astra-navi-desktop") &&
        exists("/usr/share/licenses/astra-navi-desktop") &&
        exists("/var/lib/pacman/local"))
    ) {
      return "aur";
    }
    if (
      exists("/usr/share/astra-navi-desktop/.rpm-managed") ||
      (exists("/usr/lib/astra-navi-desktop/.rpm-managed") && exists("/var/lib/rpm"))
    ) {
      return "rpm";
    }
    if (
      exists("/var/lib/dpkg/info/astra-navi-desktop.list") &&
      (/^\/opt\/Astra Navi Desktop\//i.test(execPath) ||
        /^\/usr\/(?:lib|bin)\/astra-navi-desktop/i.test(execPath))
    ) {
      return "deb";
    }
  }

  return "standalone";
}

/** True ONLY when this build is a standalone distribution allowed to run in-app updates. */
export function shouldAllowInAppUpdates(
  env?: Record<string, string | undefined>,
  exists: (path: string) => boolean = existsSync,
  options: { execPath?: string; platform?: NodeJS.Platform; windowsStore?: boolean } = {},
): boolean {
  if (!shouldCheckGithubUpdates(env, exists)) return false;
  const managedChannel = detectManagedDistributionChannel(env, exists, options);
  return !IN_APP_UPDATE_DISABLED_CHANNELS.has(managedChannel);
}

const GITHUB_RELEASES_API =
  "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases/latest";
const GITHUB_RELEASES_LIST_API =
  "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases?per_page=10";
const PINNED_API_HOST = "api.github.com";
const PINNED_API_PATH = "/repos/bwiemz/astra-navi-desktop/releases/latest";
const PINNED_API_LIST_PATH = "/repos/bwiemz/astra-navi-desktop/releases";
export const PINNED_RELEASES_BASE =
  "https://github.com/bwiemz/astra-navi-desktop/releases";
const PINNED_DOWNLOAD_PREFIX = "/bwiemz/astra-navi-desktop/releases/download/";
const MAX_RELEASE_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_RESPONSE_BYTES = 256 * 1024;
/** How many listed releases one check tries when the newest ones cannot be verified. */
const MAX_LISTED_RELEASES_TRIED = 3;
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface SignedUpdateAsset {
  name: string;
  url: string;
  sha256: string;
  sizeBytes?: number;
}

export interface SignedUpdateManifest {
  version: string;
  tag: string;
  releaseUrl: string;
  assets: SignedUpdateAsset[];
  issuedAt: string;
  signature: string;
}

export function sanitizePinnedReleaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return PINNED_RELEASES_BASE;
  const trimmed = raw.trim();
  if (trimmed.includes("\\") || /%2e/i.test(trimmed)) return PINNED_RELEASES_BASE;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return PINNED_RELEASES_BASE;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port !== "" ||
    parsed.username ||
    parsed.password ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname.includes("..")
  ) {
    return PINNED_RELEASES_BASE;
  }
  if (
    parsed.pathname !== "/bwiemz/astra-navi-desktop/releases" &&
    !parsed.pathname.startsWith("/bwiemz/astra-navi-desktop/releases/")
  ) {
    return PINNED_RELEASES_BASE;
  }
  return parsed.toString();
}

export function sanitizePinnedAssetUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.includes("\\") || /%2e/i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port !== "" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname.includes("..") ||
    !parsed.pathname.startsWith(PINNED_DOWNLOAD_PREFIX)
  ) {
    return null;
  }
  const rest = parsed.pathname.slice(PINNED_DOWNLOAD_PREFIX.length);
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return parsed.toString();
}

function isPinnedApiResponseUrl(rawUrl: string): boolean {
  if (!rawUrl) return true; // Synthetic `new Response(...)` in tests has empty url
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const pathOk =
    (parsed.pathname === PINNED_API_PATH && parsed.search === "") ||
    (parsed.pathname === PINNED_API_LIST_PATH &&
      (parsed.search === "" || parsed.search === "?per_page=10"));
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === PINNED_API_HOST &&
    parsed.port === "" &&
    !parsed.username &&
    !parsed.password &&
    pathOk
  );
}

export function parseSemverFull(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  for (const id of prerelease) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      return null; // SemVer 2.0.0 forbids leading zeroes on numeric prerelease identifiers
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function parseSemver(version: string): [number, number, number] | null {
  const parsed = parseSemverFull(version);
  if (!parsed) return null;
  return [parsed.major, parsed.minor, parsed.patch];
}

/** SemVer 2.0.0 comparison (prerelease-aware). Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverFull(a);
  const pb = parseSemverFull(b);
  if (!pa || !pb) return 0;
  const coreDiff =
    pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
  if (coreDiff !== 0) return coreDiff;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

// Not used by the app: `parseSha256Sums`, `verifyUpdateArtifactBytes`, `signUpdateManifest` and
// `verifySignedUpdateManifest` are kept, with their tests, for a signed update pipeline that
// does not exist. The app never downloads an update (`checkGithubReleaseUpdate` only reports
// whether a newer release exists), and releases carry no update manifest: only a
// SHA256SUMS.txt for checking a download by hand, with the release key's signature of it
// beside it (SHA256SUMS.txt.sig, made and checked by scripts/sign-release.ts, not by these).
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]?.trim() ?? "";
    if (!rawLine) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(rawLine);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line ${idx + 1}.`);
    }
    const digest = match[1]?.toLowerCase() ?? "";
    const fileName = match[2] ?? "";
    if (
      !fileName ||
      fileName === "." ||
      fileName === ".." ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..")
    ) {
      throw new Error(`Unsafe filename "${fileName}" in SHA256SUMS line ${idx + 1}.`);
    }
    if (map.has(fileName)) {
      throw new Error(`Duplicate SHA256SUMS entry for "${fileName}".`);
    }
    map.set(fileName, digest);
  }
  return map;
}

export function verifyUpdateArtifactBytes(
  bytes: Uint8Array,
  expectedSha256Hex: string,
): { ok: boolean; actualSha256: string; reason?: string } {
  const actualBuf = createHash("sha256").update(bytes).digest();
  const actualSha256 = actualBuf.toString("hex");
  const normalized = expectedSha256Hex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    return {
      ok: false,
      actualSha256,
      reason: "Expected SHA-256 digest is missing or malformed.",
    };
  }
  const expectedBuf = Buffer.from(normalized, "hex");
  if (!timingSafeEqual(actualBuf, expectedBuf)) {
    return {
      ok: false,
      actualSha256,
      reason: `SHA-256 mismatch (expected ${normalized}, got ${actualSha256}).`,
    };
  }
  return { ok: true, actualSha256 };
}

function canonicalSortValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalSortValue);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalSortValue(v);
    }
    return sorted;
  }
  return val;
}

function unsignedUpdateManifestBytes(manifest: Omit<SignedUpdateManifest, "signature">): Buffer {
  return Buffer.from(JSON.stringify(canonicalSortValue(manifest)), "utf8");
}

export function signUpdateManifest(
  manifest: Omit<SignedUpdateManifest, "signature">,
  privateKeyPem: string,
): string {
  return sign(null, unsignedUpdateManifestBytes(manifest), privateKeyPem).toString("base64");
}

export function verifySignedUpdateManifest(
  rawManifest: unknown,
  options: {
    currentVersion: string;
    trustedPublicKeysPem: readonly string[];
  },
):
  | { ok: true; manifest: SignedUpdateManifest; updateAvailable: boolean }
  | { ok: false; reason: string } {
  if (!parseSemverFull(options.currentVersion)) {
    return { ok: false, reason: "Current application version is not valid SemVer." };
  }
  if (!Array.isArray(options.trustedPublicKeysPem) || options.trustedPublicKeysPem.length === 0) {
    return { ok: false, reason: "No trusted update signing public keys are configured." };
  }
  if (!rawManifest || typeof rawManifest !== "object") {
    return { ok: false, reason: "Update manifest is missing or malformed." };
  }
  const rec = rawManifest as Record<string, unknown>;
  const version = typeof rec["version"] === "string" ? rec["version"].trim() : "";
  const tag = typeof rec["tag"] === "string" ? rec["tag"].trim() : "";
  const releaseUrlRaw = typeof rec["releaseUrl"] === "string" ? rec["releaseUrl"].trim() : "";
  const issuedAt = typeof rec["issuedAt"] === "string" ? rec["issuedAt"].trim() : "";
  const signature = typeof rec["signature"] === "string" ? rec["signature"].trim() : "";
  const rawAssets = rec["assets"];

  if (!parseSemverFull(version) || !tag || !issuedAt || !signature) {
    return { ok: false, reason: "Update manifest is missing required metadata or signature." };
  }
  if (compareSemver(version, options.currentVersion) < 0) {
    return {
      ok: false,
      reason: `Refused signed manifest downgrade from v${options.currentVersion} to v${version}.`,
    };
  }
  const pinnedReleaseUrl = sanitizePinnedReleaseUrl(releaseUrlRaw);
  if (releaseUrlRaw !== pinnedReleaseUrl) {
    return { ok: false, reason: "Update manifest releaseUrl is not a pinned official release URL." };
  }
  if (!Array.isArray(rawAssets) || rawAssets.length === 0) {
    return { ok: false, reason: "Update manifest contains no release assets." };
  }
  const assets: SignedUpdateAsset[] = [];
  for (const item of rawAssets) {
    if (!item || typeof item !== "object") {
      return { ok: false, reason: "Update manifest contains a malformed asset entry." };
    }
    const a = item as Record<string, unknown>;
    const name = typeof a["name"] === "string" ? a["name"].trim() : "";
    const url = sanitizePinnedAssetUrl(a["url"]);
    const sha256 = typeof a["sha256"] === "string" ? a["sha256"].trim().toLowerCase() : "";
    const sizeBytes = typeof a["sizeBytes"] === "number" ? a["sizeBytes"] : undefined;
    if (
      !name ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("..")
    ) {
      return { ok: false, reason: "Update manifest asset has an invalid filename." };
    }
    if (!url) {
      return { ok: false, reason: `Update manifest asset "${name}" has an untrusted download URL.` };
    }
    if (!SHA256_HEX_RE.test(sha256)) {
      return { ok: false, reason: `Update manifest asset "${name}" is missing a valid SHA-256 digest.` };
    }
    assets.push({
      name,
      url,
      sha256,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(signature, "base64");
  } catch {
    return { ok: false, reason: "Update manifest signature is not valid base64." };
  }
  const unsigned: Omit<SignedUpdateManifest, "signature"> = {
    version,
    tag,
    releaseUrl: pinnedReleaseUrl,
    assets,
    issuedAt,
  };
  const payload = unsignedUpdateManifestBytes(unsigned);
  let verified = false;
  for (const keyPem of options.trustedPublicKeysPem) {
    try {
      if (verify(null, payload, keyPem, sigBytes)) {
        verified = true;
        break;
      }
    } catch {
      // Try next configured public key.
    }
  }
  if (!verified) {
    return { ok: false, reason: "Update manifest Ed25519 signature verification failed." };
  }

  return {
    ok: true,
    manifest: { ...unsigned, signature },
    updateAvailable: compareSemver(version, options.currentVersion) > 0,
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`GitHub Releases response exceeded ${maxBytes} byte limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value) {
          total += next.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`GitHub Releases response exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(decoder.decode(next.value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`GitHub Releases response exceeded ${maxBytes} byte limit.`);
  }
  return text;
}

/**
 * Queries the pinned official GitHub Releases metadata API over HTTPS with redirects blocked.
 * Never downloads, unpacks, or executes remote release binaries.
 */
export async function checkGithubReleaseUpdate(options: {
  currentVersion: string;
  includePrereleases?: boolean;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  execPath?: string;
  platform?: NodeJS.Platform;
  windowsStore?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<UpdateCheckResult> {
  const checkExists = options.exists ?? existsSync;
  const channel = detectDistributionChannel(options.env, checkExists);
  const managedChannel = detectManagedDistributionChannel(options.env, checkExists, {
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.windowsStore !== undefined ? { windowsStore: options.windowsStore } : {}),
  });

  if (
    !shouldCheckGithubUpdates(options.env, checkExists) ||
    IN_APP_UPDATE_DISABLED_CHANNELS.has(managedChannel)
  ) {
    const label =
      managedChannel !== "standalone"
        ? managedChannel
        : channel === "standalone"
          ? "your storefront"
          : channel;
    return {
      status: "disabled",
      channel,
      currentVersion: options.currentVersion,
      reason: `Updates are managed by ${label}; standalone GitHub update checks are disabled.`,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const currentParsed = parseSemverFull(options.currentVersion);
  const allowPrereleases =
    options.includePrereleases === true || (currentParsed?.prerelease.length ?? 0) > 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  const requestHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": `AstraNaviDesktop/${options.currentVersion}`,
  };
  try {
    let response = await fetchFn(GITHUB_RELEASES_API, {
      redirect: "error",
      headers: requestHeaders,
      signal: controller.signal,
    });
    if (response.url && !isPinnedApiResponseUrl(response.url)) {
      return {
        status: "error",
        channel,
        currentVersion: options.currentVersion,
        reason: `Refused unexpected update response origin (${response.url}).`,
      };
    }
    let data: {
      tag_name?: unknown;
      html_url?: unknown;
      draft?: unknown;
      prerelease?: unknown;
      assets?: unknown;
    } | null = null;
    if (response.status === 404) {
      response = await fetchFn(GITHUB_RELEASES_LIST_API, {
        redirect: "error",
        headers: requestHeaders,
        signal: controller.signal,
      });
      if (response.url && !isPinnedApiResponseUrl(response.url)) {
        return {
          status: "error",
          channel,
          currentVersion: options.currentVersion,
          reason: `Refused unexpected update response origin (${response.url}).`,
        };
      }
      if (!response.ok) {
        return {
          status: "error",
          channel,
          currentVersion: options.currentVersion,
          reason: `GitHub Releases returned HTTP ${response.status}.`,
        };
      }
      const listRaw = await readBoundedText(response, MAX_RELEASE_RESPONSE_BYTES);
      const listParsed = JSON.parse(listRaw) as unknown;
      if (!Array.isArray(listParsed)) {
        return {
          status: "error",
          channel,
          currentVersion: options.currentVersion,
          reason: "Malformed GitHub Releases list response.",
        };
      }
      const candidates = listParsed.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === "object" &&
          (item as Record<string, unknown>)["draft"] !== true &&
          (allowPrereleases || (item as Record<string, unknown>)["prerelease"] !== true),
      );
      let best: Record<string, unknown> | null = null;
      let bestVersion = "";
      for (const candidate of candidates) {
        const tag = typeof candidate["tag_name"] === "string" ? candidate["tag_name"].trim() : "";
        const ver = tag.replace(/^v/i, "");
        if (/^v/i.test(ver) || !parseSemverFull(ver)) continue;
        if (!best || compareSemver(ver, bestVersion) > 0) {
          best = candidate;
          bestVersion = ver;
        }
      }
      if (!best) {
        return {
          status: "up-to-date",
          channel,
          currentVersion: options.currentVersion,
          latestVersion: options.currentVersion,
          releaseUrl: PINNED_RELEASES_BASE,
          reason: allowPrereleases
            ? "No published release found on GitHub Releases."
            : "No stable release published yet (pre-releases only).",
        };
      }
      data = best;
    } else if (!response.ok) {
      return {
        status: "error",
        channel,
        currentVersion: options.currentVersion,
        reason: `GitHub Releases returned HTTP ${response.status}.`,
      };
    } else {
      const rawBody = await readBoundedText(response, MAX_RELEASE_RESPONSE_BYTES);
      data = JSON.parse(rawBody) as {
        tag_name?: unknown;
        html_url?: unknown;
        draft?: unknown;
        prerelease?: unknown;
        assets?: unknown;
      };
    }
    if (data.draft === true || (data.prerelease === true && !allowPrereleases)) {
      return {
        status: "up-to-date",
        channel,
        currentVersion: options.currentVersion,
        latestVersion: options.currentVersion,
        releaseUrl: PINNED_RELEASES_BASE,
        reason: "Ignored draft or pre-release tag from GitHub Releases feed.",
      };
    }
    if (data.assets !== undefined) {
      if (!Array.isArray(data.assets)) {
        return {
          status: "error",
          channel,
          currentVersion: options.currentVersion,
          reason: "Malformed release assets metadata in GitHub Releases response.",
        };
      }
      for (const asset of data.assets) {
        if (!asset || typeof asset !== "object") {
          return {
            status: "error",
            channel,
            currentVersion: options.currentVersion,
            reason: "Malformed release asset entry in GitHub Releases response.",
          };
        }
        const assetRec = asset as Record<string, unknown>;
        if (assetRec["browser_download_url"] !== undefined) {
          if (!sanitizePinnedAssetUrl(assetRec["browser_download_url"])) {
            return {
              status: "error",
              channel,
              currentVersion: options.currentVersion,
              reason: "Refused untrusted release asset download URL.",
            };
          }
        }
        if (assetRec["digest"] !== undefined && assetRec["digest"] !== null) {
          if (
            typeof assetRec["digest"] !== "string" ||
            !/^sha256:[0-9a-f]{64}$/i.test(assetRec["digest"].trim())
          ) {
            return {
              status: "error",
              channel,
              currentVersion: options.currentVersion,
              reason: "Malformed release asset SHA-256 digest.",
            };
          }
        }
      }
    }
    const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    const latestVersion = tag.replace(/^v/i, "");
    const releaseUrl = sanitizePinnedReleaseUrl(data.html_url);
    if (/^v/i.test(latestVersion) || !parseSemverFull(latestVersion)) {
      return {
        status: "error",
        channel,
        currentVersion: options.currentVersion,
        reason: "Could not parse latest release version from GitHub response.",
      };
    }
    if (!parseSemverFull(options.currentVersion)) {
      return {
        status: "error",
        channel,
        currentVersion: options.currentVersion,
        reason: "Current application version is not valid SemVer.",
      };
    }
    const cmp = compareSemver(latestVersion, options.currentVersion);
    if (cmp < 0) {
      return {
        status: "error",
        channel,
        currentVersion: options.currentVersion,
        reason: `Refused update metadata offering older version v${latestVersion} (downgrade from v${options.currentVersion} blocked).`,
      };
    }
    if (cmp > 0) {
      return {
        status: "update-available",
        channel,
        currentVersion: options.currentVersion,
        latestVersion,
        releaseUrl,
        reason: `Astra Navi Desktop v${latestVersion} is available.`,
      };
    }
    return {
      status: "up-to-date",
      channel,
      currentVersion: options.currentVersion,
      latestVersion,
      releaseUrl,
      reason: `You are running the latest release (v${options.currentVersion}).`,
    };
  } catch (error) {
    return {
      status: "error",
      channel,
      currentVersion: options.currentVersion,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface CheckSignedRuntimeUpdateOptions {
  currentVersion: string;
  includePrereleases?: boolean;
  manifestUrl?: string;
  pinnedManifestOrigins?: readonly PinnedOriginRule[];
  allowedRedirectOrigins?: readonly string[];
  trustedPublicKeysPem?: readonly string[];
  trustedTimestampPublicKeysPem?: readonly string[];
  floorStore?: UpdateFloorStore;
  floorState?: UpdateFloorState | null;
  recordFloor?: boolean;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  execPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  windowsStore?: boolean;
  companionProtocolVersion?: number;
  companionCapabilities?: readonly string[];
  isCompanionAwayFromHome?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: () => number;
}

export interface SignedRuntimeUpdateCheckResult extends UpdateCheckResult {
  managedChannel: ManagedDistributionChannel;
  manifest?: SignedRuntimeManifest;
  selectedArtifact?: SignedRuntimeArtifact | null;
  companionProtocol?: CompanionProtocolNegotiationResult;
  /** Advance notice when the root-signed base manifest is >= 150 days old (180-day cap). */
  rootRenewalWarning?: string;
  daysUntilRootCap?: number;
  errorCode?: string;
}

function normalizeRuntimePlatform(platform: NodeJS.Platform): SignedRuntimePlatform | null {
  if (platform === "linux" || platform === "win32" || platform === "darwin") return platform;
  return null;
}

function normalizeRuntimeArch(arch: string): SignedRuntimeArch | null {
  if (arch === "x64" || arch === "arm64") return arch;
  return null;
}

/** A non-draft release, pre-releases included, named by GitHub's releases list. */
interface ListedRelease {
  tag: string;
  version: string;
}

/** The listed releases, newest version first. */
async function fetchListedReleases(
  fetchFn: typeof fetch,
  currentVersion: string,
  signal: AbortSignal,
): Promise<{ ok: true; releases: ListedRelease[] } | { ok: false }> {
  let list: unknown;
  try {
    const response = await fetchFn(GITHUB_RELEASES_LIST_API, {
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `AstraNaviDesktop/${currentVersion}`,
      },
      signal,
    });
    if (!response.ok || (response.url && !isPinnedApiResponseUrl(response.url))) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    list = JSON.parse(await readBoundedText(response, MAX_RELEASE_RESPONSE_BYTES));
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(list)) return { ok: false };
  const releases: ListedRelease[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec["draft"] === true) continue;
    const tag = typeof rec["tag_name"] === "string" ? rec["tag_name"].trim() : "";
    const version = tag.replace(/^v/i, "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(tag) || /^v/i.test(version) || !parseSemverFull(version)) {
      continue;
    }
    releases.push({ tag, version });
  }
  return { ok: true, releases: releases.sort((a, b) => compareSemver(b.version, a.version)) };
}

function declaredAppVersion(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== "object") return null;
  const version = (manifest as Record<string, unknown>)["appVersion"];
  return typeof version === "string" && parseSemverFull(version.trim()) ? version.trim() : null;
}

type VerifiedManifest = Extract<VerifySignedRuntimeManifestResult, { ok: true }>;
type CandidateFailure = { ok: false; errorCode: string; reason: string; seenVersion?: string };

/** Why a release is passed over, in words for the person who pressed the button. */
function plainSkipReason(failure: CandidateFailure): string {
  switch (failure.errorCode) {
    case "HTTP_ERROR":
      return "its signed update information could not be downloaded";
    case "MANIFEST_EXPIRED":
      return "its signed update information has expired";
    case "SIGNATURE_FAILED":
      return "its signature could not be verified";
    case "SEQUENCE_ROLLBACK":
    case "TIMESTAMP_ROLLBACK":
      return "it was signed before a release that this app has already seen";
    default:
      return "its signed update information could not be used";
  }
}

/**
 * Why nothing is offered, in plain words, or `null` when the exact reason serves better.
 * `newestListed` is the newest release of GitHub's list when that one failed.
 */
function plainFailureReason(
  failure: CandidateFailure,
  release: { version: string | null; newestListed: boolean },
): string | null {
  const { version } = release;
  const { seenVersion } = failure;
  if (version === null || failure.errorCode === "VERSION_ROLLBACK") return null;
  if (seenVersion !== undefined) {
    const order = compareSemver(seenVersion, version);
    if (order > 0) {
      return (
        `No update is offered (rollback protection). The newest release published now is v${version}, but this app has ` +
        `already seen v${seenVersion}, which may have been withdrawn.`
      );
    }
    if (order === 0) {
      return (
        "No update is offered (rollback protection). GitHub sent older update information for " +
        `v${version} than this app has already seen.`
      );
    }
  }
  if (release.newestListed) {
    return `The newest release v${version} could not be checked because ${plainSkipReason(failure)}.`;
  }
  return seenVersion !== undefined
    ? `No update is offered (rollback protection). The newest release published now is v${version}, but it was signed ` +
        `before v${seenVersion}, which this app has already seen.`
    : null;
}

function rootAgeNotice(manifest: SignedRuntimeManifest, daysLeft: number): string {
  const lastDay = new Date(Date.parse(manifest.issuedAt) + MAX_ROOT_MANIFEST_AGE_MS)
    .toISOString()
    .slice(0, 10);
  return (
    `The signature on v${manifest.appVersion} is getting old. After ${lastDay} (${daysLeft} ` +
    `${daysLeft === 1 ? "day" : "days"} from now) this app can no longer check for updates until ` +
    "a newer version is published. The installed app keeps working."
  );
}

/**
 * Fetches and verifies the unified Ed25519-signed `SignedRuntimeManifest` over a pinned
 * HTTPS origin with redirects blocked, enforcing the `<= 30 days` validity window, sealed
 * TUF anti-rollback floor (`update-floor.enc`), and managed distribution channel opt-out
 * (`flatpak`, `msix`, `steam`, `itch`, `homebrew`, `deb`, `rpm`, `aur`).
 *
 * Someone on a pre-release is offered the newest listed release that verifies: when the newest
 * ones cannot be verified, the next older pre-release or the latest stable release is still
 * offered and `notices` says what was passed over.
 */
export async function checkSignedRuntimeUpdate(
  options: CheckSignedRuntimeUpdateOptions,
): Promise<SignedRuntimeUpdateCheckResult> {
  const checkExists = options.exists ?? existsSync;
  const channel = detectDistributionChannel(options.env, checkExists);
  const managedChannel = detectManagedDistributionChannel(options.env, checkExists, {
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.windowsStore !== undefined ? { windowsStore: options.windowsStore } : {}),
  });

  if (
    !shouldCheckGithubUpdates(options.env, checkExists) ||
    IN_APP_UPDATE_DISABLED_CHANNELS.has(managedChannel)
  ) {
    const label =
      managedChannel !== "standalone"
        ? managedChannel
        : channel === "standalone"
          ? "your storefront"
          : channel;
    return {
      status: "disabled",
      channel,
      managedChannel,
      currentVersion: options.currentVersion,
      reason: `Updates are managed by ${label}; in-app updates are disabled.`,
    };
  }

  const manifestUrl = options.manifestUrl ?? DEFAULT_SIGNED_MANIFEST_URL;
  const manifestOriginRules = options.pinnedManifestOrigins ?? DEFAULT_PINNED_MANIFEST_ORIGINS;
  const pinnedManifestUrl = validatePinnedHttpsUrl(manifestUrl, manifestOriginRules);
  if (!pinnedManifestUrl) {
    return {
      status: "error",
      channel,
      managedChannel,
      currentVersion: options.currentVersion,
      errorCode: "UNTRUSTED_ORIGIN",
      reason: `Refused unpinned SignedRuntimeManifest URL (${manifestUrl}).`,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const startOrigin = new URL(pinnedManifestUrl).origin.toLowerCase();
  const redirectOriginAllowlist = new Set<string>(
    (
      options.allowedRedirectOrigins ??
      (startOrigin === "https://github.com"
        ? [
            "https://objects.githubusercontent.com",
            "https://release-assets.githubusercontent.com",
          ]
        : [])
    ).map((origin) => {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:") {
        throw new Error(`Allowed redirect origin must use https: (${origin}).`);
      }
      return parsed.origin.toLowerCase();
    }),
  );
  const currentParsed = parseSemverFull(options.currentVersion);
  const allowPrereleases =
    options.includePrereleases === true || (currentParsed?.prerelease.length ?? 0) > 0;
  const isAllowedManifestTarget = (rawTarget: string): string | null => {
    const pinned = validatePinnedHttpsUrl(rawTarget, manifestOriginRules);
    if (pinned) return pinned;
    const trimmed = rawTarget.trim();
    if (!trimmed || trimmed.includes("\\") || /%2e/i.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "https:" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.pathname.includes("..") &&
        redirectOriginAllowlist.has(parsed.origin.toLowerCase())
      ) {
        return parsed.toString();
      }
    } catch {
      return null;
    }
    return null;
  };
  const fetchManifestWithPinnedRedirects = async (
    initialUrl: string,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; response: Response }
    | { ok: false; errorCode: string; reason: string }
  > => {
    let curUrl = initialUrl;
    for (let hop = 0; hop <= 4; hop += 1) {
      const resp = await fetchFn(curUrl, {
        redirect: "manual",
        headers: {
          Accept: "application/json",
          "User-Agent": `AstraNaviDesktop/${options.currentVersion}`,
        },
        signal,
      });
      if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
        const location = resp.headers.get("location");
        await resp.body?.cancel().catch(() => undefined);
        if (!location || hop >= 4) {
          return {
            ok: false,
            errorCode: "CROSS_ORIGIN_REDIRECT",
            reason: "Refused missing or excessive manifest redirect.",
          };
        }
        let nextRaw: string;
        try {
          nextRaw = new URL(location, curUrl).toString();
        } catch {
          return {
            ok: false,
            errorCode: "CROSS_ORIGIN_REDIRECT",
            reason: `Refused malformed manifest redirect (${location}).`,
          };
        }
        const safeNext = isAllowedManifestTarget(nextRaw);
        if (!safeNext) {
          return {
            ok: false,
            errorCode: "CROSS_ORIGIN_REDIRECT",
            reason: `Refused unpinned manifest redirect origin (${nextRaw}).`,
          };
        }
        curUrl = safeNext;
        continue;
      }
      if (resp.url && !isAllowedManifestTarget(resp.url)) {
        await resp.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          errorCode: "CROSS_ORIGIN_REDIRECT",
          reason: `Refused unexpected manifest response origin (${resp.url}).`,
        };
      }
      return { ok: true, response: resp };
    }
    return {
      ok: false,
      errorCode: "CROSS_ORIGIN_REDIRECT",
      reason: "Too many manifest redirects.",
    };
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const failed = (failure: CandidateFailure): SignedRuntimeUpdateCheckResult => ({
      status: "error",
      channel,
      managedChannel,
      currentVersion: options.currentVersion,
      errorCode: failure.errorCode,
      reason: failure.reason,
    });
    const readManifest = async (response: Response): Promise<{ ok: true; json: unknown } | CandidateFailure> => {
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          errorCode: "HTTP_ERROR",
          reason: `Signed runtime manifest endpoint returned HTTP ${response.status}.`,
        };
      }
      try {
        return { ok: true, json: JSON.parse(await readBoundedText(response, MAX_MANIFEST_RESPONSE_BYTES)) };
      } catch (error) {
        return {
          ok: false,
          errorCode: "NETWORK_OR_PARSE_ERROR",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    };

    const fetched = await fetchManifestWithPinnedRedirects(pinnedManifestUrl, controller.signal);
    if (!fetched.ok) return failed(fetched);
    const latestFound = fetched.response.ok || fetched.response.status === 404;
    const latest = await readManifest(fetched.response);

    const notices: string[] = [];
    let listUnreadable = false;
    let newer: ListedRelease[] = [];
    if (!options.manifestUrl && allowPrereleases && latestFound) {
      const listed = await fetchListedReleases(fetchFn, options.currentVersion, controller.signal);
      listUnreadable = !listed.ok;
      if (listed.ok) {
        const latestVersion = latest.ok ? declaredAppVersion(latest.json) : null;
        newer = listed.releases
          .filter(({ version }) => latestVersion === null || compareSemver(version, latestVersion) > 0)
          // Only the newest one is tried when it is older than the running app.
          .filter(({ version }, i) => i === 0 || compareSemver(version, options.currentVersion) >= 0)
          .slice(0, MAX_LISTED_RELEASES_TRIED);
      }
    }

    // An unreadable floor stops the check: without it nothing shows that a release is not old.
    const floorState = options.floorStore ? await options.floorStore.load() : (options.floorState ?? null);
    const verifyCandidate = (json: unknown): VerifiedManifest | CandidateFailure => {
      const result = verifySignedRuntimeManifest(json, {
        currentVersion: options.currentVersion,
        trustedPublicKeysPem: options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM,
        ...(options.trustedTimestampPublicKeysPem
          ? { trustedTimestampPublicKeysPem: options.trustedTimestampPublicKeysPem }
          : {}),
        floorState,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      });
      if (result.ok) return result;
      return {
        ok: false,
        errorCode: result.code,
        reason:
          result.code === "MANIFEST_EXPIRED"
            ? `${result.reason} Refusing automatic update until a freshly signed manifest is published.`
            : result.reason,
        ...(result.seenVersion !== undefined ? { seenVersion: result.seenVersion } : {}),
      };
    };
    const checkListedRelease = async (
      release: ListedRelease,
    ): Promise<VerifiedManifest | CandidateFailure> => {
      try {
        const got = await fetchManifestWithPinnedRedirects(
          `${PINNED_RELEASES_BASE}/download/${release.tag}/runtime-manifest.json`,
          controller.signal,
        );
        const manifest = got.ok ? await readManifest(got.response) : got;
        if (!manifest.ok) return manifest;
        const checked = verifyCandidate(manifest.json);
        if (checked.ok && compareSemver(checked.manifest.appVersion, release.version) !== 0) {
          return {
            ok: false,
            errorCode: "VERSION_MISMATCH",
            reason: `Refused manifest for v${checked.manifest.appVersion} published under release ${release.tag}.`,
          };
        }
        return checked;
      } catch (error) {
        return {
          ok: false,
          errorCode: "NETWORK_OR_PARSE_ERROR",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    };

    const checkedLatest = latest.ok ? verifyCandidate(latest.json) : latest;
    let verified = checkedLatest;
    let passedOver: { version: string; failure: CandidateFailure } | null = null;
    for (const release of newer) {
      const checked = await checkListedRelease(release);
      if (checked.ok) {
        verified = checked;
        break;
      }
      passedOver ??= { version: release.version, failure: checked };
    }
    if (listUnreadable) {
      const couldNotRead = "GitHub's list of releases could not be read, so newer test releases were not checked.";
      // Without the list, no stable release or only an older one means that a newer release may
      // well exist among the pre-releases.
      if (!verified.ok && (verified.errorCode === "VERSION_ROLLBACK" || verified.errorCode === "HTTP_ERROR")) {
        return failed({
          ok: false,
          errorCode: "RELEASE_LIST_UNAVAILABLE",
          reason: `${couldNotRead} Try again in a few minutes.`,
        });
      }
      notices.push(couldNotRead);
    }
    if (!verified.ok) {
      const failure = passedOver?.failure ?? verified;
      const version = passedOver?.version ?? (latest.ok ? declaredAppVersion(latest.json) : null);
      const plain = plainFailureReason(failure, { version, newestListed: passedOver !== null });
      if (plain === null) return failed(failure);
      console.warn(`[updateCheck] ${failure.reason}`);
      return failed({ ...failure, reason: plain });
    }
    if (passedOver) {
      notices.push(
        `The newer release v${passedOver.version} is not offered because ${plainSkipReason(passedOver.failure)}.`,
      );
    }

    const { floorStore } = options;
    if (floorStore && options.recordFloor !== false) {
      const record = (seen: VerifiedManifest, notNewest: boolean): Promise<UpdateFloorState> =>
        floorStore.advanceFloor({
          ...manifestFloorEntry(seen.manifest),
          minInstalledVersion: options.currentVersion,
          notNewest,
        });
      // The latest release was seen too, even when a newer pre-release is offered: an older one of
      // its kind is refused from now on.
      if (checkedLatest.ok && checkedLatest !== verified) await record(checkedLatest, true);
      await record(verified, passedOver !== null || listUnreadable);
    }

    const runtimePlatform = normalizeRuntimePlatform(options.platform ?? process.platform);
    const runtimeArch = normalizeRuntimeArch(options.arch ?? process.arch);
    const selectedArtifact =
      runtimePlatform && runtimeArch
        ? selectManifestArtifact(verified.manifest, {
            kind: "app",
            platform: runtimePlatform,
            arch: runtimeArch,
            deltaFromVersion: options.currentVersion,
          })
        : null;

    const companionProtocol =
      options.companionProtocolVersion !== undefined
        ? negotiateCompanionProtocol({
            manifest: verified.manifest,
            companionProtocolVersion: options.companionProtocolVersion,
            ...(options.companionCapabilities
              ? { companionCapabilities: options.companionCapabilities }
              : {}),
            ...(options.isCompanionAwayFromHome !== undefined
              ? { isAwayFromHome: options.isCompanionAwayFromHome }
              : {}),
          })
        : undefined;

    if (verified.rootRenewalWarning) {
      console.warn(`[updateCheck] ${verified.rootRenewalWarning}`);
      notices.push(rootAgeNotice(verified.manifest, verified.daysUntilRootCap ?? 0));
    }
    const baseReason = verified.updateAvailable
      ? `Verified Astra Navi Desktop v${verified.manifest.appVersion} (seq #${verified.manifest.sequenceNumber}) is available.`
      : `You are running the latest verified release (v${options.currentVersion}, seq #${verified.manifest.sequenceNumber}).`;

    return {
      status: verified.updateAvailable ? "update-available" : "up-to-date",
      channel,
      managedChannel,
      currentVersion: options.currentVersion,
      latestVersion: verified.manifest.appVersion,
      releaseUrl: sanitizePinnedReleaseUrl(verified.manifest.releaseUrl),
      manifest: verified.manifest,
      selectedArtifact,
      ...(companionProtocol ? { companionProtocol } : {}),
      ...(verified.rootRenewalWarning
        ? {
            rootRenewalWarning: verified.rootRenewalWarning,
            daysUntilRootCap: verified.daysUntilRootCap,
          }
        : {}),
      ...(notices.length > 0 ? { notices } : {}),
      reason: verified.rootRenewalWarning
        ? `${baseReason} Warning: ${verified.rootRenewalWarning}`
        : baseReason,
    };
  } catch (error) {
    return {
      status: "error",
      channel,
      managedChannel,
      currentVersion: options.currentVersion,
      errorCode: "NETWORK_OR_PARSE_ERROR",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
