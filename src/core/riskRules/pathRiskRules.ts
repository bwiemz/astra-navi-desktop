import { readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, posix, resolve, sep } from "node:path";
import { isPrivateIpv4 } from "../netAddress.ts";
import { CANONICAL_CREDENTIAL_PATH_PATTERNS } from "../privacyDefaults.ts";
import { canonicalSync, decodeFileUriInput, safePercentDecode } from "../pathHelpers.ts";
import {
  canonicalNameSync,
  leadsToAnotherMachineSync,
  linkAnswerOnce,
  nativeName,
  NODE_PATH_HOST,
  realpathOnce,
  refusalKey,
  trueNameOnce,
  type PathHost,
} from "../pathIdentity.ts";
import type { PolicyContext } from "../permissions.ts";
import { isWindowsNetworkPath } from "./shared.ts";

/** Places that hold passwords, keys, tokens, messages or browser sessions. Touching them always asks. */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  ...CANONICAL_CREDENTIAL_PATH_PATTERNS,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.(aws|azure|kube)(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.config\/(anthropic|gh|glab-cli|gcloud|rclone|fish|discord|Signal|Element|Slack|telegram-desktop|1Password|Bitwarden|keepassxc)(\/|$)/i,
  /(^|\/)\.password-store(\/|$)/,
  /(^|\/)\.config\/(git\/credentials|sops|kwalletrc)(\/|$)/,
  /(^|\/)\.local\/share\/(keyrings|kwalletd|fish|TelegramDesktop)(\/|$)/,
  /(^|\/)\.(mozilla|librewolf|thunderbird|zen)(\/|$)/,
  /(^|\/)\.var\/app(\/|$)/,
  /(^|\/)\.config\/(google-chrome|chromium|BraveSoftware|vivaldi|microsoft-edge|opera)[^/]*(\/|$)/i,
  /(^|\/)\.(netrc|git-credentials|pgpass|npmrc|pypirc|my\.cnf|s3cfg)$/,
  // Token files written by CLIs at sign-in (Vault, Terraform, Cargo, RubyGems, hub).
  /(^|\/)\.(vault-token|terraformrc)$/,
  /(^|\/)\.(terraform\.d\/credentials\.tfrc\.json|cargo\/credentials[^/]*|gem\/credentials|config\/hub)$/,
  /(^|\/)\.(bash|zsh|python|node_repl|psql|mysql|sqlite)_history$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p12|pfx|kdbx)$/i,
  /^\/(?:private\/)?etc\/(shadow|gshadow|sudoers|master\.passwd)(\b|\.d\/)/,
  // Nearly everything under /proc describes running programs, their environment included.
  /^\/proc\/(?!(?:cpuinfo|meminfo|version|uptime|loadavg|stat|mounts|partitions|swaps)$)/,
  // Shell and login files often hold `export TOKEN=...` lines.
  /(^|\/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|xprofile|pam_environment)$/,
  /(^|\/)\.gitconfig$/,
  /(^|\/)\.config\/(git\/config|environment\.d)(\/|$)/,
  /^\/run\/user\/\d+(\/|$)/,
  /(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
  // Her own settings, memory and records. If she could rewrite these unasked she could
  // give herself permissions, and the settings can hold a search key.
  /(^|\/)\.local\/share\/(?:astra-navi|ai-chan)(\/|$)/,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:astra-navi|ai-chan)(\/|$)/i,
  // Her compiled code, run at her next start as it is found (`COMPILED_CODE_DIR`).
  /(^|\/)astra-navi-compiled-code(\/|$)/i,
  // macOS Keychain, iMessage, and browser profile stores.
  /(^|\/)Library\/Keychains(\/|$)/i,
  /^\/private\/var\/db\/SystemKeychain(\/|$)/i,
  /(^|\/)Library\/Messages(\/|$)/i,
  /(^|\/)Library\/Application Support\/(?:Google\/Chrome|Chromium|Microsoft Edge|BraveSoftware\/Brave-Browser|Vivaldi|com\.operasoftware\.Opera|Firefox)(\/|$)/i,
  // Windows Credentials, Vault, DPAPI Protect, OpenSSH, and browser profile stores.
  /(^|\/)AppData\/(?:Local|Roaming)\/Microsoft\/(?:Credentials|Vault|Protect)(\/|$)/i,
  /(^|\/)ProgramData\/Microsoft\/(?:Credentials|Vault)(\/|$)/i,
  /(^|\/)ProgramData\/ssh(\/|$)/i,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:Google\/Chrome|Chromium|Microsoft\/Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)(\/|$)/i,
  /(^|\/)AppData\/Roaming\/Mozilla\/Firefox(\/|$)/i,
  /(^|\/)(?:Google\/Chrome|Chromium|Microsoft(?:\/| )Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)\/(?:User Data\/)?(?:Default|Profile \d+|Guest Profile|System Profile)\/Login Data(?:\s+For\s+Account)?(?:-journal|-wal|-shm)?$/i,
  // Anything placed here runs by itself at login or when a menu entry is clicked.
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/,
  /(^|\/)\.local\/share\/applications(\/|$)/,
  /^\/(?:private\/)?etc\/(?:systemd\/system|xdg\/autostart)(\/|$)/,
  /(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
  /(^|\/)Start Menu\/Programs\/Startup(\/|$)/i,
];

const CASE_INSENSITIVE_SENSITIVE_PATTERNS: readonly RegExp[] = SENSITIVE_PATTERNS.map((pattern) =>
  pattern.ignoreCase ? pattern : new RegExp(pattern.source, `${pattern.flags}i`),
);

const STARTUP_PERSISTENCE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/i,
  /(^|\/)\.local\/share\/applications(\/|$)/i,
  /^\/(?:private\/)?etc\/(?:systemd|xdg\/autostart)(\/|$)/i,
  /(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
  /(^|\/)Start Menu\/Programs\/Startup(\/|$)/i,
];

function normalizeComparePath(path: string, host: PathHost = NODE_PATH_HOST): string {
  return refusalKey(canonicalSync(path, host), host);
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

/** Writes a leading home variable (`%USERPROFILE%`, `$env:APPDATA`, POSIX `$HOME`, …) as `~`-relative. */
export function expandWindowsEnvPathPrefix(raw: string): string {
  return raw
    .replace(/^\$(?:HOME|\{HOME\})(?=[\\/]|$)/, "~")
    .replace(/^(?:%LOCALAPPDATA%|\$(?:env:LOCALAPPDATA|\{env:LOCALAPPDATA\}))(?=[\\/]|$)/i, "~/AppData/Local")
    .replace(/^(?:%APPDATA%|\$(?:env:APPDATA|\{env:APPDATA\}))(?=[\\/]|$)/i, "~/AppData/Roaming")
    .replace(/^(?:%USERPROFILE%|\$(?:env:USERPROFILE|\{env:USERPROFILE\}))(?=[\\/]|$)/i, "~")
    .replace(/^(?:%PROGRAMDATA%|\$(?:env:PROGRAMDATA|\{env:PROGRAMDATA\}))(?=[\\/]|$)/i, "/ProgramData")
    .replace(
      /^(?:%WINDIR%|%SYSTEMROOT%|\$(?:env:WINDIR|env:SYSTEMROOT|\{env:WINDIR\}|\{env:SYSTEMROOT\}))(?=[\\/]|$)/i,
      "/Windows",
    );
}

function normalizeWindowsEnvAndPrefixes(raw: string): string {
  let out = raw.trim();
  // Strip Windows extended-length device prefixes (`\\?\`, `\\.\`, `\\?\UNC\`).
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(out)) {
    out = `//${out.slice(8)}`;
  } else if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(out)) {
    out = out.slice(4);
  }
  out = out.replace(/\\/g, "/");
  // Normalize common Windows user/system environment variables so cross-OS tests and Windows paths match.
  out = expandWindowsEnvPathPrefix(out);
  // Collapse duplicate slashes (while keeping a single leading `/` or `~/`).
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

export function isSensitivePath(path: string): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const check = (candidate: string): boolean => {
    const normalized = normalizeForSensitiveMatch(candidate);
    // Match credential/secret patterns case-insensitively across all OSes so case-insensitive
    // filesystems (macOS APFS, Windows NTFS, SMB/exFAT/WSL mounts) cannot bypass via `.ENV` or `.SSH/ID_RSA`.
    return CASE_INSENSITIVE_SENSITIVE_PATTERNS.some((pattern) => pattern.test(normalized));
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

/** True for OS startup/autostart persistence locations (Linux, macOS, Windows). */
export function isStartupPersistencePath(rawPath: string): boolean {
  const decoded = decodeFileUriInput(safePercentDecode(rawPath));
  const check = (candidate: string): boolean => {
    const normalized = normalizeForSensitiveMatch(candidate);
    return STARTUP_PERSISTENCE_PATTERNS.some((pattern) => pattern.test(normalized));
  };
  if (check(rawPath)) return true;
  if (decoded !== rawPath) {
    if (check(decoded)) return true;
    const winStripped = decoded.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
    if (winStripped !== decoded && check(winStripped)) return true;
  }
  return false;
}

function compileStartupCheckGlobRegex(normalizedGlob: string, caseInsensitive: boolean): RegExp | null {
  if (!normalizedGlob) return null;
  let pattern = normalizedGlob;
  let dirWildcardSuffix = false;
  if (pattern.endsWith("/**") && pattern.length > 3) {
    pattern = pattern.slice(0, -3);
    dirWildcardSuffix = true;
  }
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const after = pattern[i + 2];
        if (after === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  if (dirWildcardSuffix) {
    regex += "(?:/.*)?";
  }
  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

/**
 * True if a capability-grant path glob targets or overlaps any OS startup/autostart folder
 * (including broad parent globs like `~/**`, `~/.config/**`, `~/Library/**`, or `/**`).
 */
export function globOverlapsStartupPersistence(
  rawGlob: string,
  options: { home?: string; workspace?: string } = {},
): boolean {
  if (isStartupPersistencePath(rawGlob)) return true;
  const decoded = decodeFileUriInput(safePercentDecode(rawGlob));
  const winNorm = normalizeWindowsEnvAndPrefixes(decoded).replace(/^\/([a-zA-Z]:\/)/, "$1");
  const homeRaw = options.home ?? homedir();
  const homeCanon = canonicalSync(homeRaw).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const expand = (val: string): string => {
    if (val === "~") return homeCanon;
    if (val.startsWith("~/")) return `${homeCanon === "/" ? "" : homeCanon}${val.slice(1)}`;
    return val;
  };
  let expanded = expand(winNorm);
  if (
    !expanded.startsWith("/") &&
    !/^[a-zA-Z]:\//.test(expanded) &&
    !expanded.startsWith("**") &&
    !expanded.startsWith("*")
  ) {
    const wsRaw = options.workspace ?? process.cwd();
    const wsCanon = canonicalSync(wsRaw).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
    expanded = `${wsCanon === "/" ? "" : wsCanon}/${expanded}`;
  }
  const firstMeta = expanded.search(/[*?[\]{}]/);
  if (firstMeta > 0) {
    const staticPrefix = expanded.slice(0, firstMeta).replace(/(?<!\/)\/+$/, "");
    if (staticPrefix && isStartupPersistencePath(staticPrefix)) return true;
  }
  const caseInsensitive =
    process.platform === "win32" ||
    process.platform === "darwin" ||
    hasWindowsPathSyntax(rawGlob) ||
    hasWindowsPathSyntax(decoded);
  const compiled = compileStartupCheckGlobRegex(expanded, caseInsensitive);
  if (!compiled) return false;

  const sampleRoots = new Set<string>([homeCanon]);
  const userMatch = /^((?:[a-zA-Z]:)?\/(?:Users|home)\/[^/]+)(?:\/|$)/i.exec(expanded);
  if (userMatch?.[1]) {
    sampleRoots.add(userMatch[1]);
  }
  const driveMatch = /^([a-zA-Z]:)\//.exec(expanded);
  const drivePrefixes = driveMatch?.[1] ? ["", driveMatch[1]] : ["", "C:"];

  const samples: string[] = [
    "/Library/LaunchAgents/com.astranavi.test.plist",
    "/Library/LaunchDaemons/com.astranavi.test.plist",
    "/System/Library/LaunchAgents/com.astranavi.test.plist",
    "/System/Library/LaunchDaemons/com.astranavi.test.plist",
    "/etc/systemd/system/astranavi-test.service",
    "/etc/xdg/autostart/astranavi-test.desktop",
    "/private/etc/systemd/system/astranavi-test.service",
    "/private/etc/xdg/autostart/astranavi-test.desktop",
  ];
  for (const drv of drivePrefixes) {
    samples.push(`${drv}/ProgramData/Microsoft/Windows/Start Menu/Programs/Startup/test.lnk`);
  }
  for (const root of sampleRoots) {
    const base = root === "/" ? "" : root;
    samples.push(
      `${base}/.config/autostart/astranavi-test.desktop`,
      `${base}/.config/systemd/user/astranavi-test.service`,
      `${base}/.local/share/applications/astranavi-test.desktop`,
      `${base}/Library/LaunchAgents/com.astranavi.test.plist`,
      `${base}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/test.bat`,
    );
  }
  return samples.some((sample) => compiled.test(sample));
}

/** As `isSensitivePath`, and also true inside her own data folders, wherever those are. */
export function isPrivatePath(
  path: string,
  context: PolicyContext,
  host: PathHost = NODE_PATH_HOST,
): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const slashNorm = normalizeWindowsEnvAndPrefixes(decoded);
  let winStripped = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    winStripped = winStripped.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  } else if (/^[a-zA-Z]:~(?:\/|$)/.test(winStripped)) {
    // On Windows `b:~/x` is a path on drive B:, but the `~` means the home folder to whoever
    // wrote it, as it does elsewhere: it is judged as that too.
    if (isPrivatePath(winStripped.slice(2), context, host)) return true;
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
  const normalized = normalizeComparePath(expanded, host);
  const isWin = hasWindowsPathSyntax(path) || hasWindowsPathSyntax(decoded);
  return (context.privateDirs ?? []).some((dir) => {
    const folder = normalizeComparePath(dir, host);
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

/**
 * True for a folder so high up that searching it sweeps through private places too:
 * the home folder and everything above it, and the folders where apps keep their data.
 */
export function isBroadPath(path: string, home: string, host: PathHost = NODE_PATH_HOST): boolean {
  const normalized = normalizeComparePath(path, host);
  const homeDir = normalizeComparePath(home, host);
  const posixNorm = normalized.replace(/^[a-z]:(?=\/|$)/i, "") || "/";
  if (posixNorm === "/" || normalized === homeDir || homeDir.startsWith(`${normalized}/`))
    return true;
  return (
    [
      `${homeDir}/.cache`,
      `${homeDir}/.config`,
      `${homeDir}/.local`,
      `${homeDir}/.local/share`,
      `${homeDir}/.var`,
    ].includes(normalized) ||
    ["/etc", "/private/etc", "/proc", "/root", "/var", "/private/var", "/run", "/run/user"].includes(
      posixNorm,
    )
  );
}

/**
 * Structural default-deny guard for hidden dotfiles and dotdirectories directly under `$HOME`
 * (`~/.*`, `~/.cache/*`, `~/.config/*`, `~/.local/*`, `~/.somefuturetool/secret.json`, etc.).
 * Returns `true` for any canonical target under `$HOME` whose first relative segment starts
 * with `.`, unless the target sits inside the active workspace (when workspace is a strict
 * subdirectory of `$HOME`) or inside an explicitly allowlisted read directory (`allowedReadDirs`).
 */
export async function isHiddenHomePath(
  target: string,
  context: PolicyContext,
): Promise<boolean> {
  const homeRaw = context.home ?? homedir();
  const expandedTarget = expandHome(expandWindowsEnvPathPrefix(target), homeRaw);
  const absTarget =
    isAbsolute(expandedTarget) || isWindowsNetworkPath(expandedTarget)
      ? expandedTarget
      : resolve(context.workspace, expandedTarget);
  const homeCanon = await canonical(homeRaw);
  const targetCanon = await canonical(absTarget);
  const normHome = homeCanon.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const normTarget = targetCanon.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const cmpHome = caseInsensitive ? normHome.toLowerCase() : normHome;
  const cmpTarget = caseInsensitive ? normTarget.toLowerCase() : normTarget;
  if (cmpTarget === cmpHome) return false;
  const prefix = cmpHome === "/" ? "/" : `${cmpHome}/`;
  if (!cmpTarget.startsWith(prefix)) return false;
  const rel = normTarget.slice(normHome === "/" ? 1 : normHome.length + 1);
  const firstSegment = rel.split("/")[0] ?? "";
  if (!firstSegment.startsWith(".") || firstSegment === "." || firstSegment === "..") {
    return false;
  }
  const isInsideExplicitDir = async (dirRaw: string): Promise<boolean> => {
    const dirCanon = await canonical(dirRaw);
    const normDir = dirCanon.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
    const cmpDir = caseInsensitive ? normDir.toLowerCase() : normDir;
    // Never let a workspace/allowlist equal to `$HOME` (or above `$HOME`) disable dotfile protection.
    if (cmpDir === cmpHome || cmpHome.startsWith(cmpDir === "/" ? "/" : `${cmpDir}/`)) {
      return false;
    }
    const dirPrefix = cmpDir === "/" ? "/" : `${cmpDir}/`;
    return cmpTarget === cmpDir || cmpTarget.startsWith(dirPrefix);
  };
  if (context.workspace && (await isInsideExplicitDir(context.workspace))) {
    return false;
  }
  for (const allowed of context.allowedReadDirs ?? []) {
    if (allowed.trim() && (await isInsideExplicitDir(allowed))) {
      return false;
    }
  }
  return true;
}

const DARWIN_ROOT_SYSTEM_SYMLINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

/**
 * True ONLY on macOS (`darwin`) for Apple's immutable SIP-protected root-level
 * system symlinks (`/var -> private/var`, `/tmp -> private/tmp`, `/etc -> private/etc`).
 * Verifies the live `readlink` target so user-created symlinks anywhere else are never exempted.
 */
export async function isDarwinRootSystemSymlink(candidatePath: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const expected = DARWIN_ROOT_SYSTEM_SYMLINKS[candidatePath];
  if (!expected) return false;
  const target = await readlink(candidatePath).catch(() => null);
  return target === expected || target === `/${expected}`;
}

export function expandHome(path: string, home: string): string {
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

/**
 * Resolves symlinks in the deepest part of the path that exists, including dangling symlinks, so a link cannot dodge the rules.
 * Within one judgement each path is resolved once (see `withLinkMemo`).
 */
export function canonical(path: string): Promise<string> {
  return trueNameOnce(path, canonicalNow);
}

async function canonicalNow(path: string): Promise<string> {
  const withSystemSeparators = (name: string): string =>
    sep === "\\" ? name.replace(/\//g, "\\") : name;
  // A name on another machine is never looked up (see `isNetworkPath`): it is named by its
  // spelling alone, and so is a local name a link on the way turns into one.
  if (isWindowsNetworkPath(path)) {
    return withSystemSeparators(canonicalNameSync(path.replace(/\\/g, "/")));
  }
  const cleanRaw = path.replace(/\\/g, "/");
  const absInput = isAbsolute(cleanRaw) ? cleanRaw : resolve(path).replace(/\\/g, "/");
  if (leadsToAnotherMachineSync(absInput)) {
    return withSystemSeparators(canonicalNameSync(absInput));
  }
  try {
    return await realpathOnce(absInput);
  } catch {
    // Fall through to top-down symlink resolution for nonexistent or dangling targets.
  }

  let currentRoot = (parse(absInput).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string => {
    const joined = segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;
    return sep === "\\" ? joined.replace(/\//g, "\\") : joined;
  };

  const queue = absInput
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
    // `lstat`, and `readlink` for a link, once per judgement for each name on the way.
    const answer = await linkAnswerOnce(candidate);
    if ("error" in answer) {
      const code = (answer.error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (answer.link) {
      hops += 1;
      if (hops > 64) {
        return candidate;
      }
      if (answer.target === null) return candidate;
      const rawTarget = answer.target;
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

  // A path that does not exist yet must still agree with one that does on every folder
  // they share, so the part that exists gets the system's own name (see pathIdentity.ts).
  const named = await nativeName(buildPath(resolvedSegs));
  return sep === "\\" ? named.replace(/\//g, "\\") : named;
}

export async function resolvePath(raw: string, context: PolicyContext): Promise<string> {
  const home = context.home ?? homedir();
  const decoded = decodeFileUriInput(raw);
  const expanded = expandHome(decoded, home);
  if (isWindowsNetworkPath(expanded) || isAbsolute(expanded)) {
    return canonical(expanded);
  }
  // Her folder on a share is kept as it is: resolving it as a local name would lose the share.
  const workspace = isWindowsNetworkPath(context.workspace)
    ? context.workspace
    : resolve(context.workspace);
  const resolvedWorkspace = await canonical(workspace);
  const base = resolvedWorkspace === "/" ? "" : resolvedWorkspace.replace(/(?<![/\\])[/\\]+$/, "");
  return canonical(`${base}/${expanded}`);
}

// ---------- web addresses ----------

/**
 * True for an ordinary public web address. Addresses on this computer or the local
 * network, and addresses long enough to be carrying data out, are not "plain".
 */
export function isPlainWebAddress(target: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  // A trailing dot is still the same host; without removing it "localhost." slips through.
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/(?<!\.)\.+$/, "");
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    !host.includes(".") ||
    host.includes(":") || // IPv6 literal
    isPrivateIpv4(host);
  if (local) return false;
  return target.length <= 300 && url.search.length <= 120;
}
