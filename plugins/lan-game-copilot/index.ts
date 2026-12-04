import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { realpath, readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, parse, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.(aws|azure|kube)(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.config\/(anthropic|gh|gcloud|rclone|fish|discord|Signal|Element|Slack|telegram-desktop|1Password|Bitwarden|keepassxc)(\/|$)/i,
  /(^|\/)\.password-store(\/|$)/,
  /(^|\/)\.config\/(git\/credentials|sops|kwalletrc)(\/|$)/,
  /(^|\/)\.local\/share\/(keyrings|kwalletd|fish|TelegramDesktop)(\/|$)/,
  /(^|\/)\.(mozilla|librewolf|thunderbird|zen)(\/|$)/,
  /(^|\/)\.var\/app(\/|$)/,
  /(^|\/)\.config\/(google-chrome|chromium|BraveSoftware|vivaldi|microsoft-edge|opera)[^/]*(\/|$)/i,
  /(^|\/)\.(netrc|git-credentials|pgpass|npmrc|pypirc)$/,
  /(^|\/)\.(bash|zsh|python|node_repl|psql|mysql|sqlite)_history$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p12|pfx|kdbx)$/i,
  /^\/(?:private\/)?etc\/(shadow|gshadow|sudoers|master\.passwd)(\b|\.d\/)/,
  /^\/proc\/(?!(?:cpuinfo|meminfo|version|uptime|loadavg|stat|mounts|partitions|swaps)$)/,
  /(^|\/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|xprofile|pam_environment)$/,
  /(^|\/)\.gitconfig$/,
  /(^|\/)\.config\/(git\/config|environment\.d)(\/|$)/,
  /^\/run\/user\/\d+(\/|$)/,
  /(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
  /(^|\/)\.local\/share\/(?:astra-navi|ai-chan)(\/|$)/,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:astra-navi|ai-chan)(\/|$)/i,
  /(^|\/)Library\/Keychains(\/|$)/i,
  /^\/private\/var\/db\/SystemKeychain(\/|$)/i,
  /(^|\/)Library\/Messages(\/|$)/i,
  /(^|\/)Library\/Application Support\/(?:Google\/Chrome|Chromium|Microsoft Edge|BraveSoftware\/Brave-Browser|Vivaldi|com\.operasoftware\.Opera|Firefox)(\/|$)/i,
  /(^|\/)AppData\/(?:Local|Roaming)\/Microsoft\/(?:Credentials|Vault|Protect)(\/|$)/i,
  /(^|\/)ProgramData\/Microsoft\/(?:Credentials|Vault)(\/|$)/i,
  /(^|\/)ProgramData\/ssh(\/|$)/i,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:Google\/Chrome|Chromium|Microsoft\/Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)(\/|$)/i,
  /(^|\/)AppData\/Roaming\/Mozilla\/Firefox(\/|$)/i,
  /(^|\/)(?:Google\/Chrome|Chromium|Microsoft(?:\/| )Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)\/(?:User Data\/)?(?:Default|Profile \d+|Guest Profile|System Profile)\/Login Data(?:\s+For\s+Account)?(?:-journal|-wal|-shm)?$/i,
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/,
  /(^|\/)\.local\/share\/applications(\/|$)/,
  /^\/(?:private\/)?etc\/(?:systemd\/system|xdg\/autostart)(\/|$)/,
  /(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
  /(^|\/)Start Menu\/Programs\/Startup(\/|$)/i,
];

const CASE_INSENSITIVE_SENSITIVE_PATTERNS: readonly RegExp[] = SENSITIVE_PATTERNS.map((pattern) =>
  pattern.ignoreCase ? pattern : new RegExp(pattern.source, `${pattern.flags}i`),
);

function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      decodedPath = fileURLToPath(candidate);
    } catch {
      try {
        const parsed = new URL(candidate);
        const host = safePercentDecode(parsed.hostname || "");
        if (host === "~") {
          const p = parsed.pathname === "/" && !/\/$/.test(candidate) ? "" : parsed.pathname;
          decodedPath = `~${p}`;
        } else {
          decodedPath =
            parsed.pathname || candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
        }
      } catch {
        decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
      }
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

function resolveCanonicalSync(inputPath: string): { path: string; loop: boolean } {
  const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
  if (!isAbsolute(clean)) return { path: clean, loop: false };
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 64) {
        return { path: candidate, loop: true };
      }
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: candidate, loop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return { path: buildPath(resolvedSegs), loop: false };
}

function canonicalSync(path: string): string {
  return resolveCanonicalSync(path).path;
}

function normalizeComparePath(path: string): string {
  const canon = canonicalSync(path).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? canon.toLowerCase() : canon;
}

function hasWindowsPathSyntax(candidate: string): boolean {
  return (
    process.platform === "win32" ||
    candidate.includes("\\") ||
    /^(?:[a-zA-Z]:(?:[/\\]|[^/\s:]|$)|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\b))/i.test(
      candidate.trim(),
    )
  );
}

function normalizeWindowsEnvAndPrefixes(raw: string): string {
  let out = raw.trim();
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(out)) {
    out = `//${out.slice(8)}`;
  } else if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(out)) {
    out = out.slice(4);
  }
  out = out.replace(/\\/g, "/");
  out = out
    .replace(
      /^(?:%LOCALAPPDATA%|\$(?:env:LOCALAPPDATA|\{env:LOCALAPPDATA\}))(?=\/|$)/i,
      "~/AppData/Local",
    )
    .replace(/^(?:%APPDATA%|\$(?:env:APPDATA|\{env:APPDATA\}))(?=\/|$)/i, "~/AppData/Roaming")
    .replace(/^(?:%USERPROFILE%|\$(?:env:USERPROFILE|\{env:USERPROFILE\}))(?=\/|$)/i, "~")
    .replace(
      /^(?:%PROGRAMDATA%|\$(?:env:PROGRAMDATA|\{env:PROGRAMDATA\}))(?=\/|$)/i,
      "/ProgramData",
    )
    .replace(
      /^(?:%WINDIR%|%SYSTEMROOT%|\$(?:env:WINDIR|env:SYSTEMROOT|\{env:WINDIR\}|\{env:SYSTEMROOT\}))(?=\/|$)/i,
      "/Windows",
    );
  out = out.replace(/\/{2,}/g, "/");
  return out;
}

function normalizeForSensitiveMatch(candidate: string): string {
  let normalized = normalizeWindowsEnvAndPrefixes(candidate)
    .replace(/^\/([a-zA-Z]:\/)/, "$1")
    .replace(/^[a-zA-Z]:(?=\/)/, "")
    .replace(/^[a-zA-Z]:(?=[^/~])/, "")
    .replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    normalized = normalized.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (normalized === "~") return "~";
  if (normalized.startsWith("~/")) {
    const rest = posix.normalize(normalized.slice(2));
    return rest === "." ? "~" : `~/${rest}`;
  }
  if (normalized.startsWith("//")) {
    return `/${posix.normalize(normalized.slice(1))}`;
  }
  if (normalized) {
    return posix.normalize(normalized);
  }
  return normalized;
}

function isSensitivePath(path: string): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const check = (candidate: string): boolean => {
    const normalized = normalizeForSensitiveMatch(candidate);
    const patterns = hasWindowsPathSyntax(candidate)
      ? CASE_INSENSITIVE_SENSITIVE_PATTERNS
      : SENSITIVE_PATTERNS;
    return patterns.some((pattern) => pattern.test(normalized));
  };
  if (check(path)) return true;
  if (pctDecoded !== path && check(pctDecoded)) return true;
  if (decoded !== path && decoded !== pctDecoded && check(decoded)) return true;
  for (const variant of [pctDecoded, decoded]) {
    if (variant !== path) {
      const winStripped = variant.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
      if (winStripped !== variant && check(winStripped)) return true;
    }
  }
  return false;
}

export interface TelemetryPolicyContext {
  workspace?: string;
  home?: string;
  privateDirs?: readonly string[];
}

export interface TelemetryExclusionPolicy {
  isExcluded(target: { path?: string; url?: string; app?: string }): boolean;
}

function expandHome(path: string, home: string): string {
  let norm = path.replace(/\\/g, "/").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    norm = norm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (norm === "~") return home;
  if (norm.startsWith("~/")) {
    return join(home, norm.slice(2));
  }
  return path;
}

function isPrivatePath(path: string, context: TelemetryPolicyContext = {}): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const slashNorm = normalizeWindowsEnvAndPrefixes(decoded);
  let winStripped = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    winStripped = winStripped.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (
    isSensitivePath(path) ||
    (pctDecoded !== path && isSensitivePath(pctDecoded)) ||
    (decoded !== path && isSensitivePath(decoded)) ||
    (slashNorm !== decoded && isSensitivePath(slashNorm)) ||
    (winStripped !== slashNorm && isSensitivePath(winStripped))
  ) {
    return true;
  }
  const expanded = expandHome(winStripped, context.home ?? homedir());
  const normalized = normalizeComparePath(expanded);
  const isWin = hasWindowsPathSyntax(path) || hasWindowsPathSyntax(decoded);
  return (context.privateDirs ?? []).some((dir) => {
    const folder = normalizeComparePath(dir);
    const strippedLen = folder.replace(/^[a-z]:(?=\/|$)/i, "").length;
    if (strippedLen <= 1) return false;
    if (isWin && /^[a-z]:\//i.test(normalized) && /^[a-z]:\//i.test(folder)) {
      const nLower = normalized.toLowerCase();
      const fLower = folder.toLowerCase();
      return nLower === fLower || nLower.startsWith(`${fLower}/`);
    }
    return normalized === folder || normalized.startsWith(`${folder}/`);
  });
}

const ALLOWED_TELEMETRY_EXTENSIONS = new Set([".json", ".log", ".txt"]);
const FORBIDDEN_TELEMETRY_BASENAME_RE =
  /^(?:\.|.*(?:secret|credential|password|token|private[-_]?key|api[-_]?key))/i;

const FORBIDDEN_MEMORY_PATH_PATTERNS: readonly RegExp[] = [
  /^\/proc\/(?:self|\d+)\/(?:mem|pagemap|maps|smaps|auxv|syscall|environ)$/i,
  /^\/dev\/(?:mem|kmem|port)$/i,
  /^\\\\[.?]\\(?:physicaldrive|globalroot|device)/i,
  /^\/[.?]\/(?:physicaldrive|globalroot|device)/i,
  /^\/+(?:\?\/)?device\/(?:physicalmemory|harddisk|ksecdd)/i,
  /^\\+(?:\?\\)?device\\(?:physicalmemory|harddisk|ksecdd)/i,
];

function isForbiddenProcessMemoryPath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(normalized))) return true;
  if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(filePath.trim()))) return true;
  return false;
}

function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIpv6Groups(rawHost: string): number[] | null {
  const stripped = rawHost
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  let addr = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!addr || !addr.includes(":")) return null;
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (!v4) return null;
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColons = addr.split("::");
  if (doubleColons.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(Number.parseInt(s, 16));
    }
    return out;
  };
  if (doubleColons.length === 2) {
    const left = parsePart(doubleColons[0] ?? "");
    const right = parsePart(doubleColons[1] ?? "");
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeros = new Array<number>(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }
  const groups = parsePart(addr);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function isNonMetadataPrivateIpv4(addr: string): boolean {
  if (isIP(addr) !== 4 || !isPrivateIpv4(addr)) return false;
  const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
  if (first === 0 || first >= 224) return false;
  if (addr.startsWith("169.254.")) return false;
  return true;
}

function isPrivateLanHost(host: string): boolean {
  const stripped = host
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  const clean = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".local")) return true;
  if (isIP(clean) === 4) {
    return isNonMetadataPrivateIpv4(clean);
  }
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const allZeroPrefix4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZeroPrefix5 = allZeroPrefix4 && g4 === 0;
  const formatV4 = (hi: number, lo: number): string =>
    `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  if (allZeroPrefix5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return false;
    if (g6 === 0 && g7 === 1) return true;
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix5 && g5 === 0xffff) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix4 && g4 === 0xffff && g5 === 0) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2002) {
    return isNonMetadataPrivateIpv4(formatV4(g1, g2));
  }
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) {
    return false;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return false;
  }
  return (g0 & 0xfe00) === 0xfc00;
}

/**
 * Optional Read-Only Official Game Telemetry & LAN Co-op Plugin (`defaultEnabled: false`).
 *
 * Anti-Cheat Safe Contract:
 * - ZERO game-process memory reads (explicitly blocks `/proc/*`, `/dev/*`, raw device paths).
 * - ZERO DirectX/Vulkan DLL injection or overlay hooks.
 * - Strictly HTTP `GET` (`redirect: "error"`) to loopback/RFC1918 LAN hosts or read-only files
 *   inside user-approved telemetry directories (e.g. War Thunder `http://127.0.0.1:8111`,
 *   RimWorld/Minecraft/Factorio file or localhost HTTP status bridges).
 * - All external game payloads are marked `outsideText: true` so prompt-injection guardrails apply.
 */

export type OfficialTelemetryGame = "war-thunder" | "rimworld" | "minecraft" | "factorio";

export interface TelemetrySafetyBoundary {
  readonly readOnly: true;
  readonly zeroMemoryReads: true;
  readonly zeroDllInjection: true;
  readonly transport: "http-get-localhost" | "file-readonly" | "injected-readonly";
}

export interface LanGameTelemetrySnapshot {
  game: string;
  host: string;
  playersOnline: number;
  tickRateHz: number;
  statusLine: string;
  metrics?: Record<string, number | string | boolean>;
  safetyBoundary?: TelemetrySafetyBoundary;
}

/** game.official_telemetry when the HTTP form cannot work here (no network). */
export interface OfficialTelemetryUnavailable {
  ok: false;
  game: OfficialTelemetryGame;
  reason: string;
}

export interface OfficialTelemetryResult {
  game: OfficialTelemetryGame;
  source: string;
  summary: string;
  metrics: Record<string, number | string | boolean>;
  readOnly: true;
  outsideText: true;
  safetyBoundary: TelemetrySafetyBoundary;
}

export interface LanGameCopilotDeps {
  allowedHosts?: readonly string[];
  /** Explicit user-approved local directories permitted for read-only game telemetry files. */
  approvedTelemetryDirs?: readonly string[];
  /** Optional policy context for privateDirs/home checks. */
  policyContext?: TelemetryPolicyContext;
  /** Optional ExclusionPolicy for path exclusion checks. */
  exclusionPolicy?: TelemetryExclusionPolicy;
  /** Optional custom telemetry callback for existing LAN snapshot callers/tests. */
  fetchTelemetry?: (host: string, game: string) => Promise<LanGameTelemetrySnapshot>;
  /** Injectable strictly read-only HTTP GET fetcher for tests and local bridge calls. */
  httpGetJson?: (url: string, timeoutMs: number) => Promise<unknown>;
  /** Injectable strictly read-only file reader for tests. */
  readLocalTextFile?: (absPath: string, maxBytes: number) => Promise<string>;
  /**
   * Set by a host that keeps this plugin object alive between calls, so match timers and
   * overlay notes persist. The sandbox runs each call in a fresh process, so it never sets it.
   */
  persistentTimers?: boolean;
  /**
   * False where this plugin has no network (its manifest declares none, so the sandbox gives it
   * none): the HTTP form of game.official_telemetry then says so instead of failing to connect.
   */
  httpAvailable?: boolean;
}

/** Why game.official_telemetry cannot use a game's local HTTP status endpoint here. */
export const OFFICIAL_TELEMETRY_HTTP_UNAVAILABLE =
  "Needs a configured endpoint: this plugin has no network access, so it cannot read a game's local HTTP status endpoint. Point it at a telemetry file inside an approved telemetry folder instead (filePath).";

const MAX_TELEMETRY_BYTES = 512 * 1024; // 512 KB cap
const DEFAULT_HTTP_TIMEOUT_MS = 2_000;

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function finiteNum(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function cleanTelemetryText(raw: unknown, maxLen = 160): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
    else out += " ";
  }
  return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function isLoopbackHost(host: string): boolean {
  const lower = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

function normalizePort(raw: unknown, fallback: number): number {
  const port = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return fallback;
  return port;
}

async function defaultHttpGetJson(url: string, timeoutMs: number): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported telemetry URL protocol "${parsed.protocol}".`);
  }
  if (!isPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refused non-LAN game telemetry host "${parsed.hostname}". Only loopback or private LAN hosts are allowed.`,
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: { Accept: "application/json, text/plain;q=0.5" },
    });
    if (!response.ok) {
      throw new Error(`Telemetry endpoint returned HTTP ${response.status}.`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_TELEMETRY_BYTES) {
      throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
    }
    let text: string;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_TELEMETRY_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new RangeError(
              `Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`,
            );
          }
          chunks.push(value);
        }
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_TELEMETRY_BYTES) {
        throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
      }
    }
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultReadLocalTextFile(absPath: string, maxBytes: number): Promise<string> {
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error("Telemetry target path must be a regular file.");
  }
  if (info.size > maxBytes) {
    throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
  }
  const text = await readFile(absPath, "utf8");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
  }
  return text;
}

/**
 * Resolves and validates a read-only telemetry file path against an explicit list of
 * approved directories, blocking path traversal, symlinks outside root, and `/proc`/`/dev` memory reads.
 */
export async function validateReadOnlyTelemetryPath(
  filePath: string,
  approvedDirs: readonly string[],
  options: {
    skipRealpath?: boolean;
    policyContext?: TelemetryPolicyContext;
    exclusionPolicy?: TelemetryExclusionPolicy;
  } = {},
): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid telemetry file path.");
  }
  if (isForbiddenProcessMemoryPath(trimmed)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${trimmed}".`,
    );
  }
  const policyCtx = options.policyContext ?? {};
  if (isPrivatePath(trimmed, policyCtx)) {
    throw new Error(`Refused sensitive telemetry file path "${trimmed}".`);
  }
  if (options.exclusionPolicy?.isExcluded({ path: trimmed })) {
    throw new Error(`Refused telemetry file "${trimmed}" excluded by ExclusionPolicy.`);
  }
  if (approvedDirs.length === 0) {
    throw new Error(
      "No approved read-only telemetry directories are configured. Grant an explicit telemetry folder first.",
    );
  }

  const candidate = resolve(trimmed);
  if (isForbiddenProcessMemoryPath(candidate)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${candidate}".`,
    );
  }
  if (isPrivatePath(candidate, policyCtx)) {
    throw new Error(`Refused sensitive telemetry file path "${candidate}".`);
  }
  if (options.exclusionPolicy?.isExcluded({ path: candidate })) {
    throw new Error(`Refused telemetry file "${candidate}" excluded by ExclusionPolicy.`);
  }

  let realCandidate = candidate;
  if (!options.skipRealpath) {
    const rawCandidate = isAbsolute(trimmed) ? trimmed : join(process.cwd(), trimmed);
    const rawRes = resolveCanonicalSync(rawCandidate);
    const resolvedRes = resolveCanonicalSync(candidate);
    if (rawRes.loop || resolvedRes.loop) {
      throw new Error(`Refused telemetry symlink loop "${trimmed}".`);
    }
    realCandidate =
      existsSync(candidate) && rawRes.path === resolvedRes.path
        ? await realpath(candidate).catch(() => rawRes.path)
        : rawRes.path;
  }
  if (isForbiddenProcessMemoryPath(realCandidate)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${realCandidate}".`,
    );
  }

  let matchedRealPath: string | null = null;
  for (const dir of approvedDirs) {
    const resolvedDir = resolve(dir);
    const realDir = options.skipRealpath
      ? resolvedDir
      : await realpath(resolvedDir).catch(() => resolveCanonicalSync(resolvedDir).path);
    if (isPrivatePath(resolvedDir, policyCtx) || isPrivatePath(realDir, policyCtx)) {
      continue;
    }
    const rel = relative(realDir, realCandidate);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      matchedRealPath = realCandidate;
      break;
    }
  }
  if (!matchedRealPath) {
    throw new Error(
      `Refused telemetry file "${trimmed}" outside approved read-only telemetry directories.`,
    );
  }

  if (isPrivatePath(matchedRealPath, policyCtx)) {
    throw new Error(`Refused sensitive telemetry file path "${matchedRealPath}".`);
  }
  if (options.exclusionPolicy?.isExcluded({ path: matchedRealPath })) {
    throw new Error(`Refused telemetry file "${matchedRealPath}" excluded by ExclusionPolicy.`);
  }

  const candBase = basename(candidate);
  const realBase = basename(matchedRealPath);
  const candExt = extname(candBase).toLowerCase();
  const realExt = extname(realBase).toLowerCase();
  if (
    FORBIDDEN_TELEMETRY_BASENAME_RE.test(candBase) ||
    FORBIDDEN_TELEMETRY_BASENAME_RE.test(realBase) ||
    !ALLOWED_TELEMETRY_EXTENSIONS.has(candExt) ||
    !ALLOWED_TELEMETRY_EXTENSIONS.has(realExt)
  ) {
    throw new Error(
      `Refused unsupported or sensitive telemetry filename "${candBase}". Only non-dotfile .json/.log/.txt telemetry files are permitted.`,
    );
  }
  return matchedRealPath;
}

/** Parses official War Thunder `http://127.0.0.1:8111/state` + `/indicators` JSON cleanly. */
export function parseWarThunderTelemetry(
  statePayload: unknown,
  indicatorsPayload?: unknown,
): { summary: string; metrics: Record<string, number | string | boolean> } {
  const state = asRecord(statePayload) ?? {};
  const ind = asRecord(indicatorsPayload) ?? {};
  const valid = state["valid"] !== false;
  const iasKmh = Math.round(finiteNum(state["IAS, km/h"], finiteNum(ind["speed"], 0)));
  const tasKmh = Math.round(finiteNum(state["TAS, km/h"], iasKmh));
  const altM = Math.round(finiteNum(state["H, m"], finiteNum(ind["altitude_10k"], 0)));
  const mach = Number(finiteNum(state["M"], 0).toFixed(2));
  const throttlePct = Math.round(
    finiteNum(state["throttle 1, %"], finiteNum(ind["throttle"], 0) * 100),
  );
  const fuelKg = Math.round(finiteNum(state["Mfuel, kg"], 0));
  const fuelMaxKg = Math.round(finiteNum(state["Mfuel0, kg"], 0));
  const oilTempC = Math.round(finiteNum(state["oil temp 1, C"], 0));
  const waterTempC = Math.round(finiteNum(state["water temp 1, C"], 0));
  const gearPct = Math.round(finiteNum(state["gear, %"], 0));
  const flapsPct = Math.round(finiteNum(state["flaps, %"], 0));
  const aircraft = cleanTelemetryText(ind["type"], 64) || "aircraft";
  const fuelPct = fuelMaxKg > 0 ? Math.round((fuelKg / fuelMaxKg) * 100) : 0;

  const summary = valid
    ? `${aircraft}: IAS ${iasKmh} km/h (M${mach}), Alt ${altM} m, Thr ${throttlePct}%, Fuel ${fuelPct}%`
    : "War Thunder hangar/menu (no active flight telemetry)";
  return {
    summary,
    metrics: {
      valid,
      aircraft,
      iasKmh,
      tasKmh,
      altitudeM: altM,
      mach,
      throttlePct,
      fuelKg,
      fuelPct,
      oilTempC,
      waterTempC,
      gearPct,
      flapsPct,
    },
  };
}

/** Parses opt-in read-only RimWorld JSON status bridge payload. */
export function parseRimWorldTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  const rec = asRecord(payload) ?? {};
  const colony = cleanTelemetryText(rec["colonyName"] ?? rec["colony"], 64) || "Colony";
  const colonists = Math.max(0, Math.round(finiteNum(rec["colonists"] ?? rec["colonistCount"], 0)));
  const avgMoodPct = Math.round(finiteNum(rec["averageMoodPct"] ?? rec["moodPct"], 0));
  const foodDays = Number(finiteNum(rec["foodDays"], 0).toFixed(1));
  const powerNetW = Math.round(finiteNum(rec["powerNetW"] ?? rec["powerNet"], 0));
  const raidActive = rec["raidActive"] === true || rec["activeThreat"] === true;
  const biome = cleanTelemetryText(rec["biome"], 48) || "unknown";
  const weather = cleanTelemetryText(rec["weather"], 48) || "clear";

  const summary =
    `${colony} (${biome}, ${weather}): ${colonists} colonists, mood ${avgMoodPct}%, ` +
    `food ${foodDays}d, power ${powerNetW >= 0 ? "+" : ""}${powerNetW}W${raidActive ? " [THREAT ACTIVE]" : ""}`;
  return {
    summary,
    metrics: {
      colony,
      colonists,
      avgMoodPct,
      foodDays,
      powerNetW,
      raidActive,
      biome,
      weather,
    },
  };
}

/** Parses opt-in read-only Minecraft status JSON or sanitized log tail payload. */
export function parseMinecraftTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  if (typeof payload === "string") {
    const lines = payload
      .split(/\r?\n/)
      .map((l) => cleanTelemetryText(l, 140))
      .filter(Boolean);
    const lastLine = lines[lines.length - 1] ?? "idle";
    return {
      summary: `Minecraft log: ${lastLine}`,
      metrics: {
        linesRead: lines.length,
        lastLine,
        tickRateHz: 20,
      },
    };
  }
  const rec = asRecord(payload) ?? {};
  const playersOnline = Math.max(
    0,
    Math.round(finiteNum(rec["playersOnline"] ?? rec["players"], 0)),
  );
  const tps = Number(
    Math.max(0, Math.min(20, finiteNum(rec["tps"] ?? rec["tickRateHz"], 20))).toFixed(1),
  );
  const dimension = cleanTelemetryText(rec["dimension"], 48) || "overworld";
  const biome = cleanTelemetryText(rec["biome"], 48) || "plains";
  const day = Math.max(0, Math.round(finiteNum(rec["day"], 0)));
  const health = Number(finiteNum(rec["health"], 20).toFixed(1));

  return {
    summary: `Minecraft (${dimension}/${biome}, day ${day}): ${playersOnline} player(s), ${tps} TPS, HP ${health}`,
    metrics: {
      playersOnline,
      tickRateHz: tps,
      dimension,
      biome,
      day,
      health,
    },
  };
}

/** Parses opt-in read-only Factorio `script-output` JSON or localhost status payload. */
export function parseFactorioTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  const rec = asRecord(payload) ?? {};
  const playersOnline = Math.max(
    0,
    Math.round(finiteNum(rec["playersOnline"] ?? rec["players"], 0)),
  );
  const ups = Number(
    Math.max(0, Math.min(60, finiteNum(rec["ups"] ?? rec["tickRateHz"], 60))).toFixed(1),
  );
  const rocketsLaunched = Math.max(
    0,
    Math.round(finiteNum(rec["rocketsLaunched"] ?? rec["rockets"], 0)),
  );
  const powerSatisfactionPct = Math.round(
    Math.max(0, Math.min(100, finiteNum(rec["powerSatisfactionPct"] ?? rec["powerPct"], 100))),
  );
  const evolutionPct = Number(
    Math.max(0, Math.min(100, finiteNum(rec["evolutionPct"], 0))).toFixed(1),
  );
  const alerts = Math.max(0, Math.round(finiteNum(rec["alerts"] ?? rec["alertCount"], 0)));

  return {
    summary: `Factorio: ${ups} UPS, ${playersOnline} player(s), power ${powerSatisfactionPct}%, rockets ${rocketsLaunched}, evo ${evolutionPct}%, alerts ${alerts}`,
    metrics: {
      playersOnline,
      tickRateHz: ups,
      rocketsLaunched,
      powerSatisfactionPct,
      evolutionPct,
      alerts,
    },
  };
}

export function createLanGameCopilotPlugin(deps: LanGameCopilotDeps = {}) {
  const timers = new Map<string, { label: string; startedAt: number; durationSec: number }>();
  const notes: string[] = [];
  const httpGetJson = deps.httpGetJson ?? defaultHttpGetJson;
  const readLocalTextFile = deps.readLocalTextFile ?? defaultReadLocalTextFile;
  const approvedDirs = deps.approvedTelemetryDirs ?? [];

  function assertLanHost(host: string, requireLoopback = false): string {
    const clean = host.trim() || "127.0.0.1";
    if (!isPrivateLanHost(clean)) {
      throw new Error(
        `Refused non-LAN game telemetry host "${clean}". Only loopback or private LAN hosts are allowed.`,
      );
    }
    if (requireLoopback && !isLoopbackHost(clean)) {
      throw new Error(
        `Official localhost telemetry requires a loopback host (127.0.0.1 / localhost / ::1); refused "${clean}".`,
      );
    }
    if (deps.allowedHosts && deps.allowedHosts.length > 0 && !deps.allowedHosts.includes(clean)) {
      throw new Error(`Game host "${clean}" is not in the approved LAN host list.`);
    }
    return clean;
  }

  async function readOfficialTelemetry(
    args: Record<string, unknown>,
  ): Promise<OfficialTelemetryResult | OfficialTelemetryUnavailable> {
    const rawGame = typeof args["game"] === "string" ? args["game"].trim().toLowerCase() : "";
    const gameMap: Record<string, OfficialTelemetryGame> = {
      "war-thunder": "war-thunder",
      warthunder: "war-thunder",
      wt: "war-thunder",
      rimworld: "rimworld",
      minecraft: "minecraft",
      factorio: "factorio",
    };
    const game = gameMap[rawGame];
    if (!game) {
      throw new Error(
        `Unsupported official telemetry game "${rawGame}". Supported read-only bridges: war-thunder, rimworld, minecraft, factorio.`,
      );
    }

    const filePath = typeof args["filePath"] === "string" ? args["filePath"].trim() : "";
    if (filePath) {
      if (game === "war-thunder") {
        throw new Error(
          "War Thunder uses its official read-only localhost HTTP API (http://127.0.0.1:8111), not file reads.",
        );
      }
      const safePath = await validateReadOnlyTelemetryPath(filePath, approvedDirs, {
        skipRealpath: Boolean(deps.readLocalTextFile),
        policyContext: deps.policyContext,
        exclusionPolicy: deps.exclusionPolicy,
      });
      if (game !== "minecraft" && extname(safePath).toLowerCase() !== ".json") {
        throw new Error(`Telemetry file for "${game}" must have a .json extension.`);
      }
      const rawText = await readLocalTextFile(safePath, MAX_TELEMETRY_BYTES);
      let payload: unknown = rawText;
      if (game !== "minecraft" || rawText.trimStart().startsWith("{")) {
        payload = JSON.parse(rawText) as unknown;
      }
      const parsed =
        game === "rimworld"
          ? parseRimWorldTelemetry(payload)
          : game === "minecraft"
            ? parseMinecraftTelemetry(payload)
            : parseFactorioTelemetry(payload);
      return {
        game,
        source: `file:${safePath}`,
        summary: parsed.summary,
        metrics: parsed.metrics,
        readOnly: true,
        outsideText: true,
        safetyBoundary: {
          readOnly: true,
          zeroMemoryReads: true,
          zeroDllInjection: true,
          transport: "file-readonly",
        },
      };
    }

    if (deps.httpAvailable === false) {
      return { ok: false, game, reason: OFFICIAL_TELEMETRY_HTTP_UNAVAILABLE };
    }
    const host = assertLanHost(
      typeof args["host"] === "string" ? args["host"] : "127.0.0.1",
      game === "war-thunder",
    );
    const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

    if (game === "war-thunder") {
      const port = normalizePort(args["port"], 8111);
      const base = `http://${urlHost}:${port}`;
      const state = await httpGetJson(`${base}/state`, DEFAULT_HTTP_TIMEOUT_MS);
      const indicators = await httpGetJson(`${base}/indicators`, DEFAULT_HTTP_TIMEOUT_MS).catch(
        () => undefined,
      );
      const parsed = parseWarThunderTelemetry(state, indicators);
      return {
        game: "war-thunder",
        source: `${base}/state`,
        summary: parsed.summary,
        metrics: parsed.metrics,
        readOnly: true,
        outsideText: true,
        safetyBoundary: {
          readOnly: true,
          zeroMemoryReads: true,
          zeroDllInjection: true,
          transport: "http-get-localhost",
        },
      };
    }

    const defaultPorts: Record<Exclude<OfficialTelemetryGame, "war-thunder">, number> = {
      rimworld: 8112,
      minecraft: 8113,
      factorio: 8114,
    };
    const port = normalizePort(args["port"], defaultPorts[game]);
    const rawEndpointPath =
      typeof args["endpointPath"] === "string" ? args["endpointPath"].trim() : "/status.json";
    if (
      !rawEndpointPath.startsWith("/") ||
      rawEndpointPath.includes("..") ||
      rawEndpointPath.includes("://")
    ) {
      throw new Error(`Invalid read-only telemetry endpointPath "${rawEndpointPath}".`);
    }
    const url = `http://${urlHost}:${port}${rawEndpointPath}`;
    const payload = await httpGetJson(url, DEFAULT_HTTP_TIMEOUT_MS);
    const parsed =
      game === "rimworld"
        ? parseRimWorldTelemetry(payload)
        : game === "minecraft"
          ? parseMinecraftTelemetry(payload)
          : parseFactorioTelemetry(payload);
    return {
      game,
      source: url,
      summary: parsed.summary,
      metrics: parsed.metrics,
      readOnly: true,
      outsideText: true,
      safetyBoundary: {
        readOnly: true,
        zeroMemoryReads: true,
        zeroDllInjection: true,
        transport: "http-get-localhost",
      },
    };
  }

  return {
    id: "lan-game-copilot",
    async handleTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const bare = toolName.replace(/^plugin:/, "");
      switch (bare) {
        case "game.official_telemetry": {
          const result = await readOfficialTelemetry(args);
          return { ...result };
        }
        case "game.telemetry_snapshot": {
          const host = assertLanHost(typeof args["host"] === "string" ? args["host"] : "127.0.0.1");
          const game =
            typeof args["game"] === "string" && args["game"].trim()
              ? args["game"].trim()
              : "local-game";
          if (!deps.fetchTelemetry) {
            return {
              ok: false,
              host,
              game,
              reason:
                "Not configured: no telemetry source is connected for this game. Use game.official_telemetry for games with an official local status endpoint.",
            };
          }
          const snap = await deps.fetchTelemetry(host, game);
          return {
            ...snap,
            readOnly: true,
            outsideText: true,
            safetyBoundary: snap.safetyBoundary ?? {
              readOnly: true,
              zeroMemoryReads: true,
              zeroDllInjection: true,
              transport: "injected-readonly",
            },
          };
        }
        case "game.match_timer": {
          if (!deps.persistentTimers) {
            return {
              ok: false,
              reason:
                "Not implemented: each plugin call runs in a fresh sandbox, so a timer started here would be gone by the next call. Use Astra's own reminders instead.",
            };
          }
          const label = typeof args["label"] === "string" ? args["label"].trim() : "objective";
          const action = typeof args["action"] === "string" ? args["action"].trim() : "read";
          if (action === "start") {
            const secRaw = typeof args["durationSec"] === "number" ? args["durationSec"] : 180;
            const durationSec = Math.max(5, Math.min(86_400, Math.round(secRaw)));
            const startedAt = Date.now();
            timers.set(label, { label, startedAt, durationSec });
            return { label, durationSec, remainingSec: durationSec, status: "running" };
          }
          const entry = timers.get(label);
          if (!entry) return { label, status: "idle", remainingSec: 0 };
          const elapsed = (Date.now() - entry.startedAt) / 1000;
          const remainingSec = Math.max(0, Math.round(entry.durationSec - elapsed));
          return {
            label: entry.label,
            durationSec: entry.durationSec,
            remainingSec,
            status: remainingSec > 0 ? "running" : "expired",
          };
        }
        case "game.overlay_note": {
          const text =
            typeof args["text"] === "string"
              ? args["text"].replace(/\s+/g, " ").trim().slice(0, 160)
              : "";
          if (!text) throw new Error("game.overlay_note requires non-empty `text`.");
          if (!deps.persistentTimers) {
            return {
              ok: false,
              reason:
                "Not implemented: there is no game overlay connected to this plugin, and notes kept here would be gone by the next call.",
            };
          }
          notes.push(text);
          if (notes.length > 10) notes.shift();
          return { ok: true, count: notes.length, latest: text };
        }
        default:
          throw new Error(`Unknown plugin tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
  approvedTelemetryDirs?: readonly string[];
}

export async function execute(
  input: Record<string, unknown> = {},
  context: PluginExecuteContext = {},
): Promise<Record<string, unknown>> {
  const args =
    typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"])
      ? (input["args"] as Record<string, unknown>)
      : input;
  const rawAction =
    typeof context.action === "string" && context.action.trim() && context.action !== "run"
      ? context.action.trim()
      : typeof input["tool"] === "string" && input["tool"].trim()
        ? input["tool"].trim()
        : "plugin:game.telemetry_snapshot";
  const approvedTelemetryDirs = Array.isArray(context.approvedTelemetryDirs)
    ? context.approvedTelemetryDirs.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : [];
  // The manifest declares no network, so the sandbox gives this plugin none.
  const plugin = createLanGameCopilotPlugin({ approvedTelemetryDirs, httpAvailable: false });
  return plugin.handleTool(rawAction, args);
}

export default execute;
