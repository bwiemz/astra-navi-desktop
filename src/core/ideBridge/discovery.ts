import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { writeFileDurably } from "../durableFile.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import type { IdeBridgeState } from "./types.ts";

// ---------- Discovery State Path (strictly outside sealed dataDir) ----------

/**
 * Default discovery state file path for Astra's IDE Bridge.
 * Kept strictly outside the sealed data directory (`~/.local/share/astra-navi`),
 * matching `defaultDomBridgeSocketPath()` in `semanticBridge.ts`.
 */
export function defaultIdeBridgeStatePath(platform: NodeJS.Platform = process.platform): string {
  const override = process.env["ASTRA_IDE_BRIDGE_STATE"]?.trim();
  if (override) return override;
  if (platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"]?.trim();
    const base =
      localAppData && isAbsolute(localAppData)
        ? localAppData
        : join(homedir(), "AppData", "Local");
    return join(base, "astra-navi", "ide-bridge.json");
  }
  const runtime = process.env["XDG_RUNTIME_DIR"]?.trim();
  if (runtime && isAbsolute(runtime)) {
    return join(runtime, "astra-navi", "ide-bridge.json");
  }
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "astra-navi", "ide-bridge.json");
  }
  const cache = process.env["XDG_CACHE_HOME"]?.trim();
  const base = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
  return join(base, "astra-navi", "ide-bridge.json");
}

export async function readIdeBridgeState(
  statePath = defaultIdeBridgeStatePath(),
): Promise<IdeBridgeState | null> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const port = parsed["port"];
    const token = parsed["token"];
    const pid = parsed["pid"];
    const protocolVersion = parsed["protocolVersion"];
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof token !== "string" ||
      token.trim().length < 16 ||
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof protocolVersion !== "number"
    ) {
      return null;
    }
    return {
      port,
      token,
      pid,
      protocolVersion,
      host: "127.0.0.1",
      startedAt: typeof parsed["startedAt"] === "string" ? parsed["startedAt"] : "",
    };
  } catch {
    return null;
  }
}

export async function writeIdeBridgeStateFile(
  statePath: string,
  state: IdeBridgeState,
): Promise<void> {
  if (isNetworkPath(statePath, "win32") || isNetworkPath(statePath)) {
    throw new Error("Refused IDE bridge discovery path targeting a network share.");
  }
  const dir = dirname(statePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("Refused unsafe symlinked IDE bridge discovery directory.");
  }
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    if (dirStat.uid !== process.getuid()) {
      throw new Error("Refused IDE bridge discovery directory owned by another user.");
    }
    if ((dirStat.mode & 0o022) !== 0) {
      throw new Error("Refused group- or world-writable IDE bridge discovery directory.");
    }
  }
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFileDurably(statePath, payload, 0o600);
}

export async function removeIdeBridgeStateFileIfOwned(
  statePath: string,
  expectedToken: string,
): Promise<void> {
  try {
    const existing = await readIdeBridgeState(statePath);
    if (existing && existing.pid === process.pid && existing.token === expectedToken) {
      await unlink(statePath);
    }
  } catch {
    // ignore already removed
  }
}
