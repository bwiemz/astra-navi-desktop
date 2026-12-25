import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { userCacheDir } from "../transientDirs.ts";
import type { FindLlamaServerBinaryOptions, LlamaVisionServerArgsInput } from "./types.ts";

/**
 * Builds deterministic `llama-server` CLI arguments for the loopback vision sidecar,
 * cleanly appending optional native MTP (`--spec-type draft-mtp`) and MoE expert CPU
 * offload (`--n-cpu-moe`) flags without conflicting with `-ngl 0` CPU-only mode.
 */
export function buildLlamaVisionServerArgs(input: LlamaVisionServerArgsInput): string[] {
  const args: string[] = [
    "--model",
    input.modelPath,
    "--mmproj",
    input.mmprojPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(input.port),
    "--api-key",
    input.apiKey,
    "--ctx-size",
    String(input.ctxSize ?? 4096),
    "-ngl",
    input.gpuLayers,
  ];
  if (input.gpuLayers === "0") {
    args.push("--no-mmproj-offload");
  }
  if (input.enableMtp === true) {
    args.push("--spec-type", "draft-mtp");
  }
  if (
    input.gpuLayers !== "0" &&
    typeof input.cpuMoeLayers === "number" &&
    Number.isFinite(input.cpuMoeLayers) &&
    input.cpuMoeLayers >= 1
  ) {
    const clamped = Math.min(256, Math.floor(input.cpuMoeLayers));
    args.push("--n-cpu-moe", String(clamped));
  }
  // Every picture is a new prompt, asked for one at a time (`TurnQueue`). Left to itself the
  // server opens four slots and keeps up to 8 GiB of old prompts and 32 states a slot for them.
  // The one slot has the whole `--ctx-size`; two states keep the instructions' prefix reusable.
  if (input.serverFlags?.parallel === true) args.push("-np", "1");
  if (input.serverFlags?.cacheRam === true) args.push("--cache-ram", "0");
  if (input.serverFlags?.ctxCheckpoints === true) args.push("--ctx-checkpoints", "2");
  return args;
}

function hasUnsafeBinaryChars(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i += 1) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>]/.test(cmd);
}

function isLegacyOllamaBinDir(dir: string): boolean {
  const slashed = dir.replace(/\\/g, "/");
  let end = slashed.length;
  while (end > 0 && slashed[end - 1] === "/") {
    end -= 1;
  }
  const norm = slashed.slice(0, end).toLowerCase();
  return (
    norm === "/usr/local/lib/ollama" ||
    norm === "/usr/lib/ollama" ||
    norm.endsWith("/lib/ollama")
  );
}

/** Extracts an upstream `llama.cpp` build number (e.g. `13559` from `.../b13559/llama-b13559/llama-server`). */
export function parseLlamaBinaryBuildFromPathImpl(candidatePath: string): number {
  let highest = 0;
  const re = /(?:^|[\\/._-])b(\d{4,6})(?=$|[\\/._-])/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(candidatePath)) !== null) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(parsed) && parsed > highest) {
      highest = parsed;
    }
  }
  return highest;
}

function isContainedNonSymlinkFile(rootCanonical: string, candidatePath: string): boolean {
  if (hasUnsafeBinaryChars(candidatePath)) return false;
  try {
    const st = lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const candCanonical = realpathSync(candidatePath);
    const rel = relative(rootCanonical, candCanonical);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
    return true;
  } catch {
    return false;
  }
}

function discoverManagedCacheLlamaBinaries(
  exeName: string,
  platform: NodeJS.Platform,
  options?: FindLlamaServerBinaryOptions,
): string[] {
  const home = options?.homeDir ?? homedir();
  const roots: string[] = [];
  if (options?.managedCacheRoots && options.managedCacheRoots.length > 0) {
    roots.push(...options.managedCacheRoots);
  } else {
    try {
      const astraCache = userCacheDir({
        platform,
        homeDir: home,
        ...(options?.cacheDir ? { cacheDir: options.cacheDir } : {}),
      });
      roots.push(join(astraCache, "llama-runtime"));
      roots.push(join(dirname(astraCache), "astra-llama-bench"));
    } catch {
      // Fall back to home cache dir if env override was invalid.
    }
    if (!options?.cacheDir) {
      roots.push(join(home, ".cache", "astra-llama-bench"));
    }
  }

  const found: { path: string; build: number; rootIdx: number }[] = [];
  const seen = new Set<string>();
  const uniqueRoots = [...new Set(roots.map((r) => resolve(r)))];

  for (let rootIdx = 0; rootIdx < uniqueRoots.length; rootIdx += 1) {
    const root = uniqueRoots[rootIdx];
    if (!root) continue;
    let rootCanonical: string;
    try {
      const rootStat = lstatSync(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      rootCanonical = realpathSync(root);
    } catch {
      continue;
    }

    const scanDir = (dir: string, depth: number): void => {
      const direct = join(dir, exeName);
      if (isContainedNonSymlinkFile(rootCanonical, direct)) {
        const canonical = realpathSync(direct);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          found.push({
            path: direct,
            build: parseLlamaBinaryBuildFromPathImpl(direct),
            rootIdx,
          });
        }
      }
      if (depth >= 2) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        scanDir(join(dir, entry.name), depth + 1);
      }
    };

    scanDir(root, 0);
  }

  found.sort((a, b) => b.build - a.build || a.rootIdx - b.rootIdx || a.path.localeCompare(b.path));
  return found.map((item) => item.path);
}

/**
 * Finds an installed `llama-server` binary from explicit path, `ASTRA_NAVI_LLAMA_SERVER`,
 * non-Ollama `extraDirs`, modern Astra managed/benchmark caches (e.g. `~/.cache/astra-llama-bench/b<N>`
 * or `<userCacheDir>/llama-runtime`, preferring highest build number `b<N>` with strict symlink
 * containment), `PATH`, and finally legacy Ollama directories (`/usr/local/lib/ollama`,
 * `/usr/lib/ollama`) so stale `0.4.1-dev` installs never shadow modern `llama.cpp` releases.
 */
export function findLlamaServerBinaryImpl(
  explicitPath?: string,
  extraDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  envPath: string = process.env["PATH"] ?? "",
  options?: FindLlamaServerBinaryOptions,
): string | null {
  const exeName = platform === "win32" ? "llama-server.exe" : "llama-server";
  const explicit = (explicitPath ?? "").trim();
  if (explicit) {
    if (!hasUnsafeBinaryChars(explicit) && existsSync(explicit)) return explicit;
    return null;
  }
  const envOverride = (process.env["ASTRA_NAVI_LLAMA_SERVER"] ?? "").trim();
  if (envOverride && !hasUnsafeBinaryChars(envOverride) && existsSync(envOverride)) {
    return envOverride;
  }

  const nonOllamaExtraDirs: string[] = [];
  const legacyOllamaDirs: string[] = [];
  for (const dir of extraDirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    if (isLegacyOllamaBinDir(trimmed)) {
      legacyOllamaDirs.push(trimmed);
    } else {
      nonOllamaExtraDirs.push(trimmed);
    }
  }

  // 1. Caller-supplied non-Ollama extraDirs (e.g. `<dataDir>/bin` or custom install dirs).
  for (const dir of nonOllamaExtraDirs) {
    const candidate = join(dir, exeName);
    if (!hasUnsafeBinaryChars(candidate) && existsSync(candidate)) return candidate;
  }

  // 2. Modern Astra managed & benchmark user caches (highest `b<N>` first, symlink-contained).
  if (options?.includeManagedCaches !== false) {
    const managed = discoverManagedCacheLlamaBinaries(exeName, platform, options);
    if (managed[0]) return managed[0];
  }

  // 3. System PATH directories (preferring non-Ollama installs over legacy Ollama fallbacks).
  for (const dir of envPath.split(delimiter).filter(Boolean)) {
    if (isLegacyOllamaBinDir(dir)) {
      legacyOllamaDirs.push(dir);
      continue;
    }
    const candidate = join(dir, exeName);
    if (!hasUnsafeBinaryChars(candidate) && existsSync(candidate)) return candidate;
  }

  // 4. Legacy Ollama fallback directories (only when no modern llama-server is available).
  for (const dir of legacyOllamaDirs) {
    const candidate = join(dir, exeName);
    if (!hasUnsafeBinaryChars(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Builds spawn environment for `llama-server`, automatically discovering sibling GGML GPU
 * backend directories (`cuda_v13`, `cuda_v12`, `vulkan`) when `llama-server` is bundled
 * alongside split backend plugins (such as Ollama's `/usr/local/lib/ollama/llama-server`),
 * as well as upstream `llama.cpp` tarball layouts where `libggml-cuda.so` lives directly
 * beside `llama-server` with optional sibling `cudart-*` runtime libraries.
 */
export function buildLlamaServerEnvImpl(
  binaryPath: string,
  gpuLayers: "0" | "99" | number,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (gpuLayers === "0" || gpuLayers === 0 || process.platform !== "linux") {
    return baseEnv;
  }
  const binDir = dirname(binaryPath);
  const candidates: readonly [string, string][] = [
    ["cuda_v13", "libggml-cuda.so"],
    ["cuda_v12", "libggml-cuda.so"],
    ["vulkan", "libggml-vulkan.so"],
  ];
  let foundDir: string | null = null;
  let foundLib: string | null = null;
  for (const [sub, lib] of candidates) {
    const dir = join(binDir, sub);
    const full = join(dir, lib);
    if (existsSync(full)) {
      foundDir = dir;
      foundLib = full;
      break;
    }
  }
  if (foundDir && foundLib) {
    const existingLd = baseEnv["LD_LIBRARY_PATH"] ?? "";
    const ldParts = [foundDir, binDir, ...existingLd.split(delimiter).filter(Boolean)];
    return {
      ...baseEnv,
      ...(baseEnv["GGML_BACKEND_PATH"] ? {} : { GGML_BACKEND_PATH: foundLib }),
      LD_LIBRARY_PATH: [...new Set(ldParts)].join(delimiter),
    };
  }

  // Upstream `llama.cpp` release layout: `libggml-cuda.so` / `libggml-vulkan.so` directly in `binDir`
  // alongside optional sibling `cudart-*` runtime directory in `dirname(binDir)`.
  const directLibs = ["libggml-cuda.so", "libggml-vulkan.so", "libggml-hip.so"];
  if (directLibs.some((lib) => existsSync(join(binDir, lib)))) {
    const ldDirs: string[] = [binDir];
    const parentDir = dirname(binDir);
    try {
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isSymbolicLink() && entry.isDirectory() && /^cudart-/i.test(entry.name)) {
          ldDirs.push(join(parentDir, entry.name));
        }
      }
    } catch {
      // Unreadable parent dir: proceed with binDir only.
    }
    const existingLd = baseEnv["LD_LIBRARY_PATH"] ?? "";
    const ldParts = [...ldDirs, ...existingLd.split(delimiter).filter(Boolean)];
    return {
      ...baseEnv,
      LD_LIBRARY_PATH: [...new Set(ldParts)].join(delimiter),
    };
  }
  return baseEnv;
}

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr && addr.port > 0) {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not allocate loopback port for llama-server.")));
      }
    });
  });
}
