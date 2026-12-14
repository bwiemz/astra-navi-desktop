/**
 * The fingerprint of a `llama-server` install, for G23's engine hold: her built-in engine stands in
 * for a server that would not start, and keeps standing in across restarts only while this reads
 * the same. An update to the server, its libraries or the backends a folder down (Ollama keeps its
 * CUDA and Vulkan ones in `cuda_v12/`, `cuda_v13/`, `vulkan/`) changes it, and the server is tried
 * again.
 *
 * Paths are kept here and in the repair journal only, never in what she says or shows.
 */
import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ExecFileVersionFn } from "../llamaRpcTunnel.ts";

/** More files than this and the reading is unreadable: never a fingerprint that left some out. */
export const SERVER_FINGERPRINT_MAX_FILES = 256;
/** More folders than this inside the binary's own, and it is no server's folder (a home folder). */
export const SERVER_FINGERPRINT_MAX_FOLDERS = 32;

const VERSION_TIMEOUT_MS = 5_000;
const VERSION_MAX_BUFFER = 256 * 1024;
const VERSION_MAX_CHARS = 200;
const LIBRARY = /^lib.+\.so(?:\..+)?$|\.dll$|\.dylib$/i;
/** llama.cpp's own libraries, the only ones read from a shared `lib` folder beside `bin`. */
const LLAMA_LIBRARY = /^lib(?:ggml|llama|mtmd)/i;

export interface FingerprintFile {
  /** Relative to the server's own folder, with `/` between folders, the binary first. */
  name: string;
  /** Where a link leads; "" for a link that leads nowhere. */
  realPath: string;
  /** -1 for a link that leads nowhere. */
  size: number;
  mtimeMs: number;
}

export interface ServerFingerprint {
  /** The line of `--version` that names the version (else its first line), cut to 200 characters. */
  version: string;
  files: FingerprintFile[];
}

/**
 * Reads the fingerprint of the server at `binaryPath`, or null when any of it can't be read: a
 * missing binary, a `--version` run that fails or says nothing, a folder it can't list, or more than
 * SERVER_FINGERPRINT_MAX_FILES files. Never throws.
 */
export async function readServerFingerprint(
  binaryPath: string,
  opts: { runVersion?: ExecFileVersionFn } = {},
): Promise<ServerFingerprint | null> {
  try {
    const real = await realpath(binaryPath);
    const binary = await stat(real);
    if (!binary.isFile()) return null;
    const folder = dirname(real);
    const libraries = await librariesIn(folder, basename(real));
    if (libraries === null) return null;
    const version = await versionLine(binaryPath, opts.runVersion ?? runVersion);
    if (version === null) return null;
    return {
      version,
      files: [
        { name: basename(real), realPath: real, size: binary.size, mtimeMs: binary.mtimeMs },
        ...libraries,
      ],
    };
  } catch {
    return null;
  }
}

/** True only for two readings that were both read and say the same (G23 T2). */
export function fingerprintsMatch(
  a: ServerFingerprint | null | undefined,
  b: ServerFingerprint | null | undefined,
): boolean {
  if (!a || !b || a.version !== b.version || a.files.length !== b.files.length) return false;
  return a.files.every((f, i) => {
    const g = b.files[i];
    return (
      g !== undefined &&
      f.name === g.name &&
      f.realPath === g.realPath &&
      f.size === g.size &&
      f.mtimeMs === g.mtimeMs
    );
  });
}

/**
 * The libraries in `folder` and in each folder directly inside it, and llama.cpp's own in a `lib`
 * or `lib64` folder beside it (an install's `bin/llama-server` with `lib/libllama.so`), by name;
 * null past either limit.
 */
async function librariesIn(folder: string, binaryName: string): Promise<FingerprintFile[] | null> {
  const found: FingerprintFile[] = [];
  const add = async (path: string, name: string): Promise<boolean> => {
    found.push(await fileEntry(path, name));
    return found.length <= SERVER_FINGERPRINT_MAX_FILES;
  };
  let folders = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    // Into real folders only, one deep: never through a link to somewhere else.
    if (entry.isDirectory()) {
      if (++folders > SERVER_FINGERPRINT_MAX_FOLDERS) return null;
      for (const inner of await readdir(path, { withFileTypes: true })) {
        if (inner.isDirectory() || !LIBRARY.test(inner.name)) continue;
        if (!(await add(join(path, inner.name), `${entry.name}/${inner.name}`))) return null;
      }
    } else if (entry.name !== binaryName && LIBRARY.test(entry.name)) {
      if (!(await add(path, entry.name))) return null;
    }
  }
  for (const beside of ["lib", "lib64"]) {
    const path = join(dirname(folder), beside);
    if (path === folder) continue;
    let names: string[];
    try {
      names = await readdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!LIBRARY.test(name) || !LLAMA_LIBRARY.test(name)) continue;
      if (!(await add(join(path, name), `../${beside}/${name}`))) return null;
    }
  }
  return found.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

async function fileEntry(path: string, name: string): Promise<FingerprintFile> {
  try {
    const [real, s] = await Promise.all([realpath(path), stat(path)]);
    return { name, realPath: real, size: s.size, mtimeMs: s.mtimeMs };
  } catch (error) {
    // A link that leads nowhere is still a reading, and the same one each time it is read.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { name, realPath: "", size: -1, mtimeMs: -1 };
    throw error;
  }
}

async function versionLine(binaryPath: string, run: ExecFileVersionFn): Promise<string | null> {
  const { stdout, stderr } = await run(binaryPath, ["--version"], {
    timeout: VERSION_TIMEOUT_MS,
    maxBuffer: VERSION_MAX_BUFFER,
    windowsHide: true,
  });
  const lines = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const line = lines.find((l) => /version/i.test(l)) ?? lines[0];
  return line === undefined ? null : line.slice(0, VERSION_MAX_CHARS);
}

/** `--version`, read only from a run that exits cleanly in time. */
function runVersion(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
}
