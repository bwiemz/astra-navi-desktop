import { lstatSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, posix, resolve } from "node:path";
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
    .replace(/^(?:%LOCALAPPDATA%|\$(?:env:LOCALAPPDATA|\{env:LOCALAPPDATA\}))(?=\/|$)/i, "~/AppData/Local")
    .replace(/^(?:%APPDATA%|\$(?:env:APPDATA|\{env:APPDATA\}))(?=\/|$)/i, "~/AppData/Roaming")
    .replace(/^(?:%USERPROFILE%|\$(?:env:USERPROFILE|\{env:USERPROFILE\}))(?=\/|$)/i, "~")
    .replace(/^(?:%PROGRAMDATA%|\$(?:env:PROGRAMDATA|\{env:PROGRAMDATA\}))(?=\/|$)/i, "/ProgramData")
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

function isInside(path: string, folder: string): boolean {
  const p = normalizeComparePath(path);
  const f = normalizeComparePath(folder);
  return p === f || p.startsWith(f.endsWith("/") ? f : `${f}/`);
}

/**
 * Optional Creative Pipeline Plugin (`defaultEnabled: false`).
 *
 * Tracks Blender / ComfyUI / FFmpeg render progress and validates output paths inside
 * explicitly approved render workspaces while rejecting sensitive system/credential paths.
 */

export interface RenderJobStatus {
  jobId: string;
  tool: "blender" | "comfyui" | "ffmpeg";
  currentFrame: number;
  totalFrames: number;
  outputDir: string;
  state: "queued" | "rendering" | "done";
}

export interface CreativePipelineDeps {
  approvedRenderRoots: readonly string[];
}

export function createCreativePipelinePlugin(deps: CreativePipelineDeps) {
  const jobs = new Map<string, RenderJobStatus>();

  function validateOutputDir(dirPath: string): { ok: true; resolved: string } | { ok: false; reason: string } {
    const clean = dirPath.trim();
    if (!clean || clean.includes("\0")) return { ok: false, reason: "Empty output directory." };
    if (isSensitivePath(clean)) {
      return { ok: false, reason: `Refused sensitive output path "${clean}".` };
    }
    const baseRoot = deps.approvedRenderRoots[0] ? resolve(deps.approvedRenderRoots[0]) : process.cwd();
    const decodedClean = decodeFileUriInput(clean);
    const abs = isAbsolute(decodedClean) ? resolve(decodedClean) : resolve(baseRoot, decodedClean);
    const rawAbs = isAbsolute(decodedClean) ? decodedClean : join(baseRoot, decodedClean);
    const realRes = resolveCanonicalSync(rawAbs);
    if (realRes.loop) {
      return { ok: false, reason: `Refused unresolvable symlink output path "${clean}".` };
    }
    const realAbs = realRes.path;
    if (isSensitivePath(abs) || isSensitivePath(realAbs)) {
      return { ok: false, reason: `Refused sensitive output path "${clean}".` };
    }
    const allowed = deps.approvedRenderRoots.some((root) => {
      const resolvedRoot = resolve(root);
      const realRootRes = resolveCanonicalSync(resolvedRoot);
      if (realRootRes.loop) return false;
      const realRoot = realRootRes.path;
      if (isSensitivePath(resolvedRoot) || isSensitivePath(realRoot)) return false;
      return isInside(abs, resolvedRoot) && isInside(realAbs, realRoot);
    });
    if (!allowed) {
      return { ok: false, reason: `Render output "${clean}" lies outside approved render roots.` };
    }
    return { ok: true, resolved: realAbs };
  }

  return {
    id: "creative-pipeline",
    async handleTool(toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      const bare = toolName.replace(/^plugin:/, "");
      switch (bare) {
        case "creative.validate_output_path": {
          const path = typeof args["outputDir"] === "string" ? args["outputDir"] : "";
          return validateOutputDir(path);
        }
        case "creative.render_progress": {
          const jobId = typeof args["jobId"] === "string" ? args["jobId"].trim() : "";
          if (!jobId) {
            return { jobs: [...jobs.values()], outsideText: true };
          }
          const job = jobs.get(jobId) ?? null;
          return { job, outsideText: true };
        }
        case "creative.queue_render": {
          const jobId = typeof args["jobId"] === "string" ? args["jobId"].trim() : `job-${Date.now()}`;
          const toolRaw = typeof args["tool"] === "string" ? args["tool"].trim() : "blender";
          const tool: RenderJobStatus["tool"] =
            toolRaw === "comfyui" || toolRaw === "ffmpeg" ? toolRaw : "blender";
          const outputDirRaw = typeof args["outputDir"] === "string" ? args["outputDir"] : "";
          const check = validateOutputDir(outputDirRaw);
          if (!check.ok) {
            throw new Error(check.reason);
          }
          const totalFrames = Math.max(
            1,
            Math.round(typeof args["totalFrames"] === "number" ? args["totalFrames"] : 240),
          );
          const status: RenderJobStatus = {
            jobId,
            tool,
            currentFrame: 0,
            totalFrames,
            outputDir: check.resolved,
            state: "queued",
          };
          jobs.set(jobId, status);
          return { ok: true, job: status };
        }
        default:
          throw new Error(`Unknown plugin tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
  workspaceDir?: string;
  approvedRenderRoots?: readonly string[];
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
        : "plugin:creative.render_progress";
  const contextRoots = Array.isArray(context.approvedRenderRoots)
    ? context.approvedRenderRoots.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : [];
  const roots =
    contextRoots.length > 0
      ? contextRoots
      : typeof context.workspaceDir === "string" && context.workspaceDir.trim()
        ? [context.workspaceDir.trim()]
        : [process.cwd()];
  const plugin = createCreativePipelinePlugin({ approvedRenderRoots: roots });
  return plugin.handleTool(rawAction, args);
}

export default execute;
