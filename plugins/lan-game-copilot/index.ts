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

export type OfficialTelemetryGame =
  | "war-thunder"
  | "rimworld"
  | "minecraft"
  | "factorio"
  | "elite-dangerous"
  | "cs2"
  | "dota2"
  | "sim-racing";

export interface TelemetryCombatState {
  inCombat: boolean;
  reason: string;
}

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
  combatState?: TelemetryCombatState;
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
  combatState: TelemetryCombatState;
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

const ELITE_COMBAT_MUSIC_RE = /combat|dogfight|battle|interdict|thargoid/i;
const ELITE_CALM_MUSIC_RE = /exploration|supercruise|docking|starport|station|galaxymap|systemmap|notrack/i;

/** Parses Elite Dangerous `Status.json` (bitmasks `Flags`/`Flags2`, pips, fuel, legal state). */
export function parseEliteDangerousStatus(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
  combatState: TelemetryCombatState;
} {
  const rec = asRecord(payload) ?? {};
  const flags = Math.trunc(finiteNum(rec["Flags"], 0)) >>> 0;
  const flags2 = Math.trunc(finiteNum(rec["Flags2"], 0)) >>> 0;
  const docked = (flags & (1 << 0)) !== 0;
  const landed = (flags & (1 << 1)) !== 0;
  const shieldsUp = (flags & (1 << 3)) !== 0;
  const supercruise = (flags & (1 << 4)) !== 0;
  const hardpointsDeployed = (flags & (1 << 6)) !== 0;
  const silentRunning = (flags & (1 << 10)) !== 0;
  const lowFuel = (flags & (1 << 19)) !== 0;
  const overheating = (flags & (1 << 20)) !== 0;
  const inDanger = (flags & (1 << 22)) !== 0;
  const beingInterdicted = (flags & (1 << 23)) !== 0;
  const onFoot = (flags2 & (1 << 0)) !== 0;
  const fuelRec = asRecord(rec["Fuel"]);
  const fuelMain = Number(finiteNum(fuelRec?.["FuelMain"], 0).toFixed(2));
  const fuelReservoir = Number(finiteNum(fuelRec?.["FuelReservoir"], 0).toFixed(2));
  const legalState = cleanTelemetryText(rec["LegalState"], 48) || "Clean";
  const heading = Math.round(finiteNum(rec["Heading"], -1));
  const altitude = Math.round(finiteNum(rec["Altitude"], -1));
  const pipsRaw = Array.isArray(rec["Pips"]) ? rec["Pips"] : [];
  const pips =
    pipsRaw.length === 3
      ? `${finiteNum(pipsRaw[0], 0)}/${finiteNum(pipsRaw[1], 0)}/${finiteNum(pipsRaw[2], 0)}`
      : "";

  const inCombat =
    !docked &&
    !landed &&
    (beingInterdicted || inDanger || (hardpointsDeployed && !supercruise));
  const reason = beingInterdicted
    ? "elite-interdiction"
    : inDanger
      ? "elite-in-danger"
      : hardpointsDeployed && !supercruise
        ? "elite-hardpoints"
        : docked
          ? "elite-docked"
          : supercruise
            ? "elite-supercruise"
            : landed
              ? "elite-landed"
              : "elite-clear";

  const mode = docked
    ? "docked"
    : landed
      ? "landed"
      : supercruise
        ? "supercruise"
        : onFoot
          ? "on-foot"
          : "normal-space";
  const alerts: string[] = [];
  if (beingInterdicted) alerts.push("INTERDICTED");
  else if (inDanger) alerts.push("IN DANGER");
  if (!shieldsUp && !docked && !onFoot) alerts.push("SHIELDS DOWN");
  if (overheating) alerts.push("OVERHEATING");
  if (lowFuel) alerts.push("LOW FUEL");

  const summary = `Elite Dangerous (${mode}, ${legalState}): fuel ${fuelMain}t${pips ? `, pips ${pips}` : ""}${alerts.length ? ` [${alerts.join(", ")}]` : ""}`;
  return {
    summary,
    metrics: {
      flags,
      flags2,
      docked,
      landed,
      shieldsUp,
      supercruise,
      hardpointsDeployed,
      silentRunning,
      lowFuel,
      overheating,
      inDanger,
      beingInterdicted,
      onFoot,
      fuelMain,
      fuelReservoir,
      legalState,
      ...(heading >= 0 ? { heading } : {}),
      ...(altitude >= 0 ? { altitude } : {}),
      ...(pips ? { pips } : {}),
    },
    combatState: { inCombat, reason },
  };
}

/** Parses Elite Dangerous `Journal.*.log` NDJSON events (read-only). */
export function parseEliteDangerousJournal(rawLines: string | readonly unknown[]): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
  combatState: TelemetryCombatState;
} {
  const events: Record<string, unknown>[] = [];
  if (typeof rawLines === "string") {
    for (const line of rawLines.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = asRecord(JSON.parse(trimmed));
        if (parsed) events.push(parsed);
      } catch {
        // Ignore truncated trailing NDJSON lines safely.
      }
    }
  } else {
    for (const item of rawLines) {
      const rec = asRecord(item);
      if (rec) events.push(rec);
    }
  }

  let commander = "";
  let ship = "";
  let system = "";
  let station = "";
  let hullPct = 100;
  let shieldsUp = true;
  let lastEvent = "idle";
  let inCombat = false;
  let reason = "elite-clear";

  for (const ev of events) {
    const type = cleanTelemetryText(ev["event"], 48);
    if (!type) continue;
    lastEvent = type;
    switch (type) {
      case "LoadGame":
        commander = cleanTelemetryText(ev["Commander"], 64) || commander;
        ship = cleanTelemetryText(ev["Ship_Localised"] ?? ev["Ship"], 64) || ship;
        break;
      case "Location":
      case "FSDJump":
        system = cleanTelemetryText(ev["StarSystem"], 80) || system;
        inCombat = false;
        reason = type === "FSDJump" ? "elite-fsd-jump" : "elite-location";
        break;
      case "Docked":
        station = cleanTelemetryText(ev["StationName"], 80) || station;
        inCombat = false;
        reason = "elite-docked";
        break;
      case "Undocked":
        station = "";
        inCombat = false;
        reason = "elite-undocked";
        break;
      case "SupercruiseEntry":
        inCombat = false;
        reason = "elite-supercruise";
        break;
      case "UnderAttack":
        inCombat = true;
        reason = "elite-under-attack";
        break;
      case "HullDamage": {
        const health = finiteNum(ev["Health"], 1);
        hullPct = Math.round(Math.max(0, Math.min(100, health <= 1 ? health * 100 : health)));
        if (ev["PlayerPilot"] !== false) {
          inCombat = true;
          reason = "elite-hull-damage";
        }
        break;
      }
      case "ShieldState":
        shieldsUp = ev["ShieldsUp"] !== false;
        if (!shieldsUp) {
          inCombat = true;
          reason = "elite-shields-down";
        }
        break;
      case "Died":
        inCombat = false;
        reason = "elite-died";
        break;
      case "Music": {
        const track = cleanTelemetryText(ev["MusicTrack"], 64);
        if (ELITE_COMBAT_MUSIC_RE.test(track)) {
          inCombat = true;
          reason = `elite-music-${track.toLowerCase()}`;
        } else if (ELITE_CALM_MUSIC_RE.test(track)) {
          inCombat = false;
          reason = "elite-calm-music";
        }
        break;
      }
      default:
        break;
    }
  }

  const loc = station ? `${station} (${system || "unknown"})` : system || "unknown system";
  const summary = `Elite Dangerous Journal (${events.length} events): ${ship || "ship"} in ${loc}, hull ${hullPct}%, shields ${shieldsUp ? "up" : "down"}, last ${lastEvent}`;
  return {
    summary,
    metrics: {
      eventsRead: events.length,
      commander,
      ship,
      system,
      station,
      hullPct,
      shieldsUp,
      lastEvent,
    },
    combatState: { inCombat, reason },
  };
}

/** Parses Valve Game State Integration (GSI) JSON payload for Counter-Strike 2. */
export function parseCs2GsiTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
  combatState: TelemetryCombatState;
} {
  const rec = asRecord(payload) ?? {};
  const map = asRecord(rec["map"]) ?? {};
  const round = asRecord(rec["round"]) ?? {};
  const player = asRecord(rec["player"]) ?? {};
  const state = asRecord(player["state"]) ?? {};
  const ct = asRecord(map["team_ct"]) ?? {};
  const t = asRecord(map["team_t"]) ?? {};

  const mapName = cleanTelemetryText(map["name"], 64) || "unknown";
  const mapPhase = cleanTelemetryText(map["phase"], 32).toLowerCase() || "unknown";
  const roundPhase = cleanTelemetryText(round["phase"], 32).toLowerCase() || "unknown";
  const bombState = cleanTelemetryText(round["bomb"], 32).toLowerCase() || "none";
  const ctScore = Math.max(0, Math.round(finiteNum(ct["score"], 0)));
  const tScore = Math.max(0, Math.round(finiteNum(t["score"], 0)));
  const health = Math.max(0, Math.min(100, Math.round(finiteNum(state["health"], 0))));
  const armor = Math.max(0, Math.min(100, Math.round(finiteNum(state["armor"], 0))));
  const money = Math.max(0, Math.round(finiteNum(state["money"], 0)));
  const equipValue = Math.max(0, Math.round(finiteNum(state["equip_value"], 0)));
  const flashed = Math.max(0, Math.round(finiteNum(state["flashed"], 0)));
  const burning = Math.max(0, Math.round(finiteNum(state["burning"], 0)));
  const roundKills = Math.max(0, Math.round(finiteNum(state["round_kills"], 0)));
  const alive = health > 0;

  const inCombat =
    mapPhase === "live" &&
    roundPhase === "live" &&
    (alive || bombState === "planted");
  const reason =
    roundPhase === "freezetime"
      ? "cs2-freezetime"
      : roundPhase === "over" || mapPhase === "gameover"
        ? "cs2-round-over"
        : inCombat
          ? bombState === "planted"
            ? "cs2-bomb-live"
            : "cs2-live-round"
          : alive
            ? "cs2-warmup-or-lull"
            : "cs2-spectating";

  const summary = `CS2 (${mapName}, ${roundPhase}, CT ${ctScore}-${tScore} T): HP ${health}, Armor ${armor}, $${money}, equip $${equipValue}${bombState !== "none" ? `, bomb ${bombState}` : ""}`;
  return {
    summary,
    metrics: {
      mapName,
      mapPhase,
      roundPhase,
      bombState,
      ctScore,
      tScore,
      health,
      armor,
      money,
      equipValue,
      flashed,
      burning,
      roundKills,
      alive,
    },
    combatState: { inCombat, reason },
  };
}

/** Parses Valve Game State Integration (GSI) JSON payload for Dota 2. */
export function parseDota2GsiTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
  combatState: TelemetryCombatState;
} {
  const rec = asRecord(payload) ?? {};
  const map = asRecord(rec["map"]) ?? {};
  const hero = asRecord(rec["hero"]) ?? {};
  const player = asRecord(rec["player"]) ?? {};

  const gameState = cleanTelemetryText(map["game_state"], 64) || "unknown";
  const clockTime = Math.round(finiteNum(map["clock_time"], 0));
  const radiantScore = Math.max(0, Math.round(finiteNum(map["radiant_score"], 0)));
  const direScore = Math.max(0, Math.round(finiteNum(map["dire_score"], 0)));
  const roshanState = cleanTelemetryText(map["roshan_state"], 32).toLowerCase() || "unknown";
  const heroName = cleanTelemetryText(hero["name"], 64) || "hero";
  const alive = hero["alive"] !== false;
  const hpPct = Math.max(0, Math.min(100, Math.round(finiteNum(hero["health_percent"], alive ? 100 : 0))));
  const manaPct = Math.max(0, Math.min(100, Math.round(finiteNum(hero["mana_percent"], 0))));
  const level = Math.max(0, Math.round(finiteNum(hero["level"], 0)));
  const respawnSeconds = Math.max(0, Math.round(finiteNum(hero["respawn_seconds"], 0)));
  const buybackCost = Math.max(0, Math.round(finiteNum(hero["buyback_cost"], 0)));
  const stunned = hero["stunned"] === true;
  const silenced = hero["silenced"] === true;
  const hexed = hero["hexed"] === true;
  const kills = Math.max(0, Math.round(finiteNum(player["kills"], 0)));
  const deaths = Math.max(0, Math.round(finiteNum(player["deaths"], 0)));
  const assists = Math.max(0, Math.round(finiteNum(player["assists"], 0)));
  const gold = Math.max(0, Math.round(finiteNum(player["gold"], 0)));
  const gpm = Math.max(0, Math.round(finiteNum(player["gpm"], 0)));
  const xpm = Math.max(0, Math.round(finiteNum(player["xpm"], 0)));

  const isInProgress = gameState.includes("GAME_IN_PROGRESS");
  const isPaused = map["paused"] === true;
  const inCombat =
    isInProgress &&
    !isPaused &&
    alive &&
    (stunned || silenced || hexed || hpPct < 70);
  const reason = !alive
    ? "dota2-respawning"
    : isPaused
      ? "dota2-paused"
      : inCombat
        ? stunned || silenced || hexed
          ? "dota2-under-cc"
          : "dota2-engagement"
        : isInProgress
          ? "dota2-lull"
          : "dota2-pre-or-post";

  const summary = `Dota 2 (${heroName} L${level}, ${radiantScore}-${direScore}, ${clockTime}s): ${alive ? `HP ${hpPct}% Mana ${manaPct}%` : `dead (${respawnSeconds}s)`}, KDA ${kills}/${deaths}/${assists}, gold ${gold} (${gpm} GPM)`;
  return {
    summary,
    metrics: {
      gameState,
      clockTime,
      radiantScore,
      direScore,
      roshanState,
      heroName,
      alive,
      hpPct,
      manaPct,
      level,
      respawnSeconds,
      buybackCost,
      kills,
      deaths,
      assists,
      gold,
      gpm,
      xpm,
    },
    combatState: { inCombat, reason },
  };
}

/** Parses read-only Sim-racing telemetry snapshot (Forza/F1/SimHub/AC JSON). */
export function parseSimRacingTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
  combatState: TelemetryCombatState;
} {
  const rec = asRecord(payload) ?? {};
  const speedKmh = Math.max(0, Math.round(finiteNum(rec["speedKmh"] ?? rec["speed"], 0)));
  const rpm = Math.max(0, Math.round(finiteNum(rec["rpm"] ?? rec["currentRpm"], 0)));
  const gear = Math.round(finiteNum(rec["gear"], 0));
  const lap = Math.max(0, Math.round(finiteNum(rec["lap"] ?? rec["currentLap"], 0)));
  const position = Math.max(0, Math.round(finiteNum(rec["position"] ?? rec["racePosition"], 0)));
  const fuelPct = Math.max(0, Math.min(100, Math.round(finiteNum(rec["fuelPct"] ?? rec["fuel"], 100))));
  const tireWearPct = Math.max(
    0,
    Math.min(100, Math.round(finiteNum(rec["maxTireWearPct"] ?? rec["tireWearPct"], 0))),
  );
  const damagePct = Math.max(0, Math.min(100, Math.round(finiteNum(rec["damagePct"], 0))));
  const lateralG = Number(Math.abs(finiteNum(rec["lateralG"], 0)).toFixed(2));
  const steerAbs = Number(Math.abs(finiteNum(rec["steer"] ?? rec["steering"], 0)).toFixed(2));
  const brake = Number(Math.max(0, Math.min(1, finiteNum(rec["brake"], 0))).toFixed(2));
  const inPit = rec["inPit"] === true || rec["pitStatus"] === 1 || rec["pitStatus"] === 2;
  const wheelToWheel = rec["wheelToWheel"] === true;
  const flag = cleanTelemetryText(rec["flag"], 32).toLowerCase() || "green";

  const inCombat =
    !inPit &&
    speedKmh >= 40 &&
    (wheelToWheel || lateralG >= 0.9 || steerAbs >= 0.35 || brake >= 0.55);
  const reason = inPit
    ? "sim-pit-lane"
    : wheelToWheel
      ? "sim-wheel-to-wheel"
      : lateralG >= 0.9 || steerAbs >= 0.35
        ? "sim-mid-corner"
        : brake >= 0.55
          ? "sim-heavy-braking"
          : "sim-straight-lull";

  const summary = `Sim-racing (Lap ${lap}, P${position || "-"}, ${flag}): ${speedKmh} km/h, G${gear}, ${rpm} RPM, fuel ${fuelPct}%, tire wear ${tireWearPct}%${inPit ? " [PIT]" : ""}`;
  return {
    summary,
    metrics: {
      speedKmh,
      rpm,
      gear,
      lap,
      position,
      fuelPct,
      tireWearPct,
      damagePct,
      lateralG,
      steerAbs,
      brake,
      inPit,
      wheelToWheel,
      flag,
    },
    combatState: { inCombat, reason },
  };
}

/** Generates a KeyValues-safe drop-in `gamestate_integration_astranavi.cfg` file for CS2 or Dota 2. */
export function generateValveGsiConfig(
  game: "cs2" | "dota2",
  port = 47826,
  tokenPlaceholder = "<YOUR_GSI_TOKEN>",
): { filename: string; suggestedRelativePath: string; content: string } {
  const safePort = normalizePort(port, 47826);
  const safeToken = tokenPlaceholder.replace(/["\\\r\n]/g, "");
  const isCs2 = game === "cs2";
  const dataBlock = isCs2
    ? [
        '    "provider"            "1"',
        '    "map"                 "1"',
        '    "round"               "1"',
        '    "player_id"           "1"',
        '    "player_state"        "1"',
        '    "player_weapons"      "1"',
        '    "player_match_stats"  "1"',
      ]
    : [
        '    "provider"            "1"',
        '    "map"                 "1"',
        '    "player"              "1"',
        '    "hero"                "1"',
        '    "abilities"           "1"',
        '    "items"               "1"',
      ];
  return {
    filename: "gamestate_integration_astranavi.cfg",
    suggestedRelativePath: isCs2
      ? "game/csgo/cfg/gamestate_integration_astranavi.cfg"
      : "game/dota/cfg/gamestate_integration_astranavi.cfg",
    content: [
      `"Astra Navi Tactical Officer (${isCs2 ? "CS2" : "Dota 2"})"`,
      "{",
      `  "uri"         "http://127.0.0.1:${safePort}/gsi"`,
      '  "timeout"     "5.0"',
      '  "buffer"      "0.1"',
      '  "throttle"    "0.5"',
      '  "heartbeat"   "15.0"',
      '  "auth"',
      "  {",
      `    "token"     "${safeToken}"`,
      "  }",
      '  "data"',
      "  {",
      ...dataBlock,
      "  }",
      "}",
      "",
    ].join("\n"),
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
      "elite-dangerous": "elite-dangerous",
      elite: "elite-dangerous",
      ed: "elite-dangerous",
      cs2: "cs2",
      "counter-strike-2": "cs2",
      csgo: "cs2",
      dota2: "dota2",
      dota: "dota2",
      "dota-2": "dota2",
      "sim-racing": "sim-racing",
      simracing: "sim-racing",
      racing: "sim-racing",
      forza: "sim-racing",
      f1: "sim-racing",
    };
    const game = gameMap[rawGame];
    if (!game) {
      throw new Error(
        `Unsupported official telemetry game "${rawGame}". Supported read-only bridges: war-thunder, rimworld, minecraft, factorio, elite-dangerous, cs2, dota2, sim-racing.`,
      );
    }

    const legacyCombatState = (
      g: "war-thunder" | "rimworld" | "minecraft" | "factorio",
      metrics: Record<string, number | string | boolean>,
    ): TelemetryCombatState => {
      if (g === "rimworld") {
        return metrics["raidActive"] === true
          ? { inCombat: true, reason: "rimworld-raid" }
          : { inCombat: false, reason: "rimworld-calm" };
      }
      if (g === "factorio") {
        const alerts = finiteNum(metrics["alerts"], 0);
        return alerts > 0
          ? { inCombat: true, reason: "factorio-alerts" }
          : { inCombat: false, reason: "factorio-calm" };
      }
      if (g === "war-thunder") {
        const valid = metrics["valid"] === true;
        const thr = finiteNum(metrics["throttlePct"], 0);
        return valid && thr >= 95
          ? { inCombat: true, reason: "war-thunder-high-energy" }
          : { inCombat: false, reason: valid ? "war-thunder-cruise" : "war-thunder-hangar" };
      }
      const hp = finiteNum(metrics["health"], 20);
      return hp > 0 && hp <= 10
        ? { inCombat: true, reason: "minecraft-low-health" }
        : { inCombat: false, reason: "minecraft-calm" };
    };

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
      const ext = extname(safePath).toLowerCase();
      if (game === "elite-dangerous") {
        if (ext !== ".json" && ext !== ".log") {
          throw new Error(
            'Telemetry file for "elite-dangerous" must be Status.json (.json) or Journal.*.log (.log).',
          );
        }
      } else if (game !== "minecraft" && ext !== ".json") {
        throw new Error(`Telemetry file for "${game}" must have a .json extension.`);
      }
      const rawText = await readLocalTextFile(safePath, MAX_TELEMETRY_BYTES);
      let parsed: {
        summary: string;
        metrics: Record<string, number | string | boolean>;
        combatState: TelemetryCombatState;
      };
      if (game === "elite-dangerous") {
        parsed =
          ext === ".log"
            ? parseEliteDangerousJournal(rawText)
            : parseEliteDangerousStatus(JSON.parse(rawText) as unknown);
      } else if (game === "cs2") {
        parsed = parseCs2GsiTelemetry(JSON.parse(rawText) as unknown);
      } else if (game === "dota2") {
        parsed = parseDota2GsiTelemetry(JSON.parse(rawText) as unknown);
      } else if (game === "sim-racing") {
        parsed = parseSimRacingTelemetry(JSON.parse(rawText) as unknown);
      } else {
        let payload: unknown = rawText;
        if (game !== "minecraft" || rawText.trimStart().startsWith("{")) {
          payload = JSON.parse(rawText) as unknown;
        }
        const legacy =
          game === "rimworld"
            ? parseRimWorldTelemetry(payload)
            : game === "minecraft"
              ? parseMinecraftTelemetry(payload)
              : parseFactorioTelemetry(payload);
        parsed = { ...legacy, combatState: legacyCombatState(game, legacy.metrics) };
      }
      return {
        game,
        source: `file:${safePath}`,
        summary: parsed.summary,
        metrics: parsed.metrics,
        combatState: parsed.combatState,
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
    if (game === "elite-dangerous") {
      throw new Error(
        "Elite Dangerous uses local read-only Journal.*.log and Status.json files (pass filePath inside an approved folder).",
      );
    }
    const host = assertLanHost(
      typeof args["host"] === "string" ? args["host"] : "127.0.0.1",
      game === "war-thunder" || game === "cs2" || game === "dota2" || game === "sim-racing",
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
        combatState: legacyCombatState("war-thunder", parsed.metrics),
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

    const defaultPorts: Record<
      Exclude<OfficialTelemetryGame, "war-thunder" | "elite-dangerous">,
      number
    > = {
      rimworld: 8112,
      minecraft: 8113,
      factorio: 8114,
      cs2: 47826,
      dota2: 47826,
      "sim-racing": 47827,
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
      game === "cs2"
        ? parseCs2GsiTelemetry(payload)
        : game === "dota2"
          ? parseDota2GsiTelemetry(payload)
          : game === "sim-racing"
            ? parseSimRacingTelemetry(payload)
            : (() => {
                const legacy =
                  game === "rimworld"
                    ? parseRimWorldTelemetry(payload)
                    : game === "minecraft"
                      ? parseMinecraftTelemetry(payload)
                      : parseFactorioTelemetry(payload);
                return { ...legacy, combatState: legacyCombatState(game, legacy.metrics) };
              })();
    return {
      game,
      source: url,
      summary: parsed.summary,
      metrics: parsed.metrics,
      combatState: parsed.combatState,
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
