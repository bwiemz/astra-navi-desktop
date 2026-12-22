import { existsSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import {
  ALLOWED_FLAG_TAG_SEQUENCES,
  FORBIDDEN_ENV_KEYS,
  MAX_INPUT_SCHEMA_BYTES,
  MAX_INPUT_SCHEMA_DEPTH,
  MAX_TOOL_DESCRIPTION_CHARS,
  MOOD_TAG_RE,
  SAFE_ENV_KEYS,
} from "./constants.ts";

/**
 * Strips non-whitespace control chars, invisible Unicode tag chars (`U+E0000–U+E007F`) except
 * the three RGI regional subdivision flag sequences (`🏴󠁧󠁢󠁥󠁮󠁧󠁿`, `🏴󠁧󠁢󠁳󠁣󠁴󠁿`, `🏴󠁧󠁢󠁷󠁬󠁳󠁿`), BiDi overrides
 * (`U+202A–U+202E`, `U+061C`), unbalanced BiDi isolates, and companion mood tags (`[[happy]]`,
 * `[[ happy ]]`, etc.) from MCP tool *outputs* and *resources* while preserving legitimate TOML
 * tables (`[[servers]]`), nested arrays (`[[1, 2]]`), LRM/RLM (`U+200E`/`U+200F`), ZWJ/ZWNJ
 * (`U+200D`/`U+200C`), and properly balanced BiDi isolate pairs (`U+2066–U+2068`..`U+2069`).
 */
export function sanitizeUntrustedOutput(raw: string): string {
  const chars = [...raw];
  const kept: string[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    const cp = ch.codePointAt(0) ?? 0;

    if (cp === 0x1f3f4) {
      kept.push(ch);
      // Only allow exact RGI subdivision flag sequences: 5 lowercase ASCII tag chars (`gbeng`, `gbsct`, `gbwls`) + U+E007F.
      let j = i + 1;
      let asciiTag = "";
      while (j < chars.length && asciiTag.length < 6) {
        const nextCp = chars[j]?.codePointAt(0) ?? 0;
        if (
          (nextCp >= 0xe0061 && nextCp <= 0xe007a) ||
          (nextCp >= 0xe0030 && nextCp <= 0xe0039)
        ) {
          asciiTag += String.fromCodePoint(nextCp - 0xe0000);
          j += 1;
        } else {
          break;
        }
      }
      if (
        ALLOWED_FLAG_TAG_SEQUENCES.has(asciiTag) &&
        (chars[j]?.codePointAt(0) ?? 0) === 0xe007f
      ) {
        kept.push(...chars.slice(i + 1, j + 1));
        i = j;
      }
      continue;
    }

    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x061c ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    kept.push(ch);
  }

  // Second pass: drop any unmatched BiDi isolate openers (U+2066..U+2068) or closers (U+2069),
  // preserving only properly balanced isolate pairs.
  const openStack: number[] = [];
  const dropIndices = new Set<number>();
  for (let i = 0; i < kept.length; i += 1) {
    const cp = kept[i]?.codePointAt(0) ?? 0;
    if (cp >= 0x2066 && cp <= 0x2068) {
      openStack.push(i);
    } else if (cp === 0x2069) {
      if (openStack.length > 0) {
        openStack.pop();
      } else {
        dropIndices.add(i);
      }
    }
  }
  for (const unmatched of openStack) dropIndices.add(unmatched);

  const balanced =
    dropIndices.size === 0 ? kept.join("") : kept.filter((_, idx) => !dropIndices.has(idx)).join("");
  return balanced.replace(MOOD_TAG_RE, "[$1]");
}

/** Strips control, zero-width, Unicode tag, BiDi override characters, and `[[...]]` mood markers for schema metadata. */
function sanitizeUntrustedText(raw: string, collapseWhitespace: boolean): string {
  const parts: string[] = [];
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x00ad ||
      cp === 0x034f ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    if (collapseWhitespace && (cp === 0x09 || cp === 0x0a || cp === 0x0d)) {
      parts.push(" ");
    } else {
      parts.push(ch);
    }
  }
  const withoutMood = parts.join("").replaceAll("[[", "[").replaceAll("]]", "]");
  return collapseWhitespace ? withoutMood.replace(/\s+/g, " ").trim() : withoutMood;
}

/**
 * Aggressively sanitizes server-supplied MCP tool & parameter descriptions before they
 * enter the model prompt/tool schema: bounds input BEFORE regex stripping (preventing
 * quadratic regex backtracking on huge descriptions), strips control/zero-width/Unicode-tag/
 * BiDi chars, ChatML delimiters, XML tool/system/memory tags (iterated to true fixed point),
 * and mood markers.
 */
export function sanitizeMcpMetadataText(raw: string, maxChars = MAX_TOOL_DESCRIPTION_CHARS): string {
  const safeMax = Math.max(16, maxChars);
  // Pre-slice before running regexes so adversarial 200K+ descriptions stay O(safeMax).
  const preLimit = Math.max(1024, safeMax * 4);
  const clipped = raw.length > preLimit ? raw.slice(0, preLimit) : raw;
  let cleaned = sanitizeUntrustedText(clipped, true);
  // Loop until true fixed point: every non-noop pass strictly shrinks the bounded string.
  for (;;) {
    const next = cleaned
      .replaceAll("<|im_start|>", "")
      .replaceAll("<|im_end|>", "")
      .replace(/<\/?(?:tool_call|tool_response|system|memories|assistant|user)[^>]{0,256}>/gi, "")
      .replace(/<function=[^>]{0,256}>/gi, "")
      .replaceAll("[[", "[")
      .replaceAll("]]", "]")
      .replace(/\s+/g, " ")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > safeMax ? `${cleaned.slice(0, safeMax).trim()}…` : cleaned;
}

/**
 * Resolves a stdio MCP command safely while keeping `shell: false` (never spawning `cmd.exe`).
 * On Windows, Node 20+ rejects `.cmd`/`.bat` shims like `npx` with `EINVAL` under `shell: false`;
 * this resolves `npx`/`npm` directly to `node.exe` + `npx-cli.js`/`npm-cli.js` when present
 * (marking `useElectronAsNode: true` if falling back to Electron's `process.execPath`).
 */
export function resolveStdioCommand(
  command: string,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    envPath?: string;
    env?: Record<string, string | undefined>;
    nodeExecPath?: string;
    fileExists?: (path: string) => boolean;
  } = {},
): { command: string; args: string[]; useElectronAsNode?: boolean; prependPathDir?: string } {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args] };
  }
  const pathLib = win32Path;
  const exists = options.fileExists ?? existsSync;
  const envSource = options.env ?? process.env;
  const envPath = options.envPath ?? envSource["PATH"] ?? "";
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const trimmed = command.trim();
  const baseLower = pathLib.basename(trimmed).toLowerCase();
  const extLower = pathLib.extname(trimmed).toLowerCase();
  const pathDirs = envPath.split(";").map((d) => d.trim()).filter(Boolean);
  const standardWinDirs = [
    envSource["ProgramFiles"] ? pathLib.join(envSource["ProgramFiles"], "nodejs") : "",
    envSource["NVM_SYMLINK"] ?? "",
    envSource["VOLTA_HOME"] ? pathLib.join(envSource["VOLTA_HOME"], "bin") : "",
    envSource["LOCALAPPDATA"] ? pathLib.join(envSource["LOCALAPPDATA"], "Volta", "bin") : "",
    envSource["USERPROFILE"] ? pathLib.join(envSource["USERPROFILE"], "scoop", "apps", "nodejs", "current") : "",
    envSource["USERPROFILE"] ? pathLib.join(envSource["USERPROFILE"], "scoop", "shims") : "",
  ].filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...standardWinDirs])];
  const nodeDirs = [pathLib.dirname(nodeExec), ...searchDirs];

  const findNativeExe = (exeName: string): string | null => {
    for (const dir of searchDirs) {
      const cand = pathLib.join(dir, exeName);
      if (exists(cand)) return cand;
    }
    return null;
  };

  const findNodeCliScript = (scriptName: "npx-cli.js" | "npm-cli.js"): string | null => {
    const candidates: string[] = [];
    if (trimmed.includes("\\") || trimmed.includes("/")) {
      const cmdDir = pathLib.dirname(trimmed);
      candidates.push(pathLib.join(cmdDir, "node_modules", "npm", "bin", scriptName));
    }
    for (const dir of nodeDirs) {
      candidates.push(pathLib.join(dir, "node_modules", "npm", "bin", scriptName));
    }
    for (const cand of candidates) {
      if (exists(cand)) return cand;
    }
    return null;
  };

  const findNodeExe = (
    cliPath?: string,
  ): { command: string; useElectronAsNode: boolean; prependPathDir?: string } => {
    if (cliPath) {
      // Prefer a real `node.exe` colocated with the discovered `npx-cli.js` / `npm-cli.js` install root.
      const installRoot = pathLib.resolve(pathLib.dirname(cliPath), "..", "..", "..");
      const siblingNode = pathLib.join(installRoot, "node.exe");
      if (exists(siblingNode)) {
        return { command: siblingNode, useElectronAsNode: false, prependPathDir: installRoot };
      }
    }
    if (pathLib.basename(nodeExec).toLowerCase() === "node.exe" && exists(nodeExec)) {
      return { command: nodeExec, useElectronAsNode: false, prependPathDir: pathLib.dirname(nodeExec) };
    }
    for (const dir of searchDirs) {
      const cand = pathLib.join(dir, "node.exe");
      if (exists(cand)) {
        return { command: cand, useElectronAsNode: false, prependPathDir: dir };
      }
    }
    // Electron fallback (`ELECTRON_RUN_AS_NODE=1`): still prepend the npm root dir so bin shims resolve.
    const fallbackDir = cliPath ? pathLib.resolve(pathLib.dirname(cliPath), "..", "..", "..") : undefined;
    return {
      command: nodeExec,
      useElectronAsNode: pathLib.basename(nodeExec).toLowerCase() !== "node.exe",
      ...(fallbackDir ? { prependPathDir: fallbackDir } : {}),
    };
  };

  if (baseLower === "npx" || baseLower === "npx.cmd") {
    const cli = findNodeCliScript("npx-cli.js");
    if (cli) {
      const node = findNodeExe(cli);
      return {
        command: node.command,
        args: [cli, ...args],
        ...(node.useElectronAsNode ? { useElectronAsNode: true } : {}),
        ...(node.prependPathDir ? { prependPathDir: node.prependPathDir } : {}),
      };
    }
    // Volta and similar Node managers ship a native `npx.exe` shim directly on PATH (no npx-cli.js).
    const nativeNpx = findNativeExe("npx.exe");
    if (nativeNpx) {
      return {
        command: nativeNpx,
        args: [...args],
        prependPathDir: pathLib.dirname(nativeNpx),
      };
    }
    throw new Error(
      `Windows cannot run "${trimmed}" directly without a shell and neither npx-cli.js nor npx.exe was found on PATH. Install Node.js (with npm) or Volta, or configure "node" with the server script path, or use "uvx".`,
    );
  }
  if (baseLower === "npm" || baseLower === "npm.cmd") {
    const cli = findNodeCliScript("npm-cli.js");
    if (cli) {
      const node = findNodeExe(cli);
      return {
        command: node.command,
        args: [cli, ...args],
        ...(node.useElectronAsNode ? { useElectronAsNode: true } : {}),
        ...(node.prependPathDir ? { prependPathDir: node.prependPathDir } : {}),
      };
    }
    const nativeNpm = findNativeExe("npm.exe");
    if (nativeNpm) {
      return {
        command: nativeNpm,
        args: [...args],
        prependPathDir: pathLib.dirname(nativeNpm),
      };
    }
    throw new Error(
      `Windows cannot run "${trimmed}" directly without a shell and neither npm-cli.js nor npm.exe was found on PATH.`,
    );
  }
  if (extLower === ".cmd" || extLower === ".bat") {
    throw new Error(
      `Windows batch/shim script "${trimmed}" cannot be executed safely with shell: false. Point the MCP server command at a native .exe (such as "node", "python", or "uvx") instead.`,
    );
  }
  // For bare executable names without extension (e.g. "uvx", "python"), prefer a concrete `.exe` on PATH.
  if (!extLower && !trimmed.includes("\\") && !trimmed.includes("/")) {
    for (const dir of pathDirs) {
      const exeCandidate = pathLib.join(dir, `${trimmed}.exe`);
      if (exists(exeCandidate)) {
        return { command: exeCandidate, args: [...args] };
      }
    }
  }
  return { command: trimmed, args: [...args] };
}

function assertSafeEnvOverrides(env: Record<string, string> | undefined): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") base[key] = val;
  }
  if (!env) return base;
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (FORBIDDEN_ENV_KEYS.has(upper) || k.includes("\0") || v.includes("\0")) {
      throw new Error(`Refused unsafe MCP environment override "${k}".`);
    }
    base[k] = v;
  }
  return base;
}

function hasUnsafeCommandChars(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i += 1) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>]/.test(cmd);
}

function jsonDepthWithinLimit(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!jsonDepthWithinLimit(item, maxDepth, depth + 1)) return false;
    }
    return true;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (!jsonDepthWithinLimit(v, maxDepth, depth + 1)) return false;
  }
  return true;
}

function sanitizeInputSchema(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  if (!jsonDepthWithinLimit(raw, MAX_INPUT_SCHEMA_DEPTH)) return undefined;
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return undefined;
  }
  if (!serialized || serialized.length > MAX_INPUT_SCHEMA_BYTES) return undefined;
  return raw as Record<string, unknown>;
}

export { assertSafeEnvOverrides, hasUnsafeCommandChars, jsonDepthWithinLimit, sanitizeInputSchema };
