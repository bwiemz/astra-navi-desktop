import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { EncryptedStore } from "../encryptedStore.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import type { PolicyContext } from "../permissions.ts";
import type { PluginNetBrokerEvent } from "../pluginNetBroker.ts";
import {
  ensurePrivateRuntimeDir,
  privateRuntimeDirSync,
  type PrivateRuntimeDir,
} from "../ramDir.ts";
import { withoutSecrets } from "../secrets.ts";
import { isInsideDataDir, type TransientDirs } from "../transientDirs.ts";
import type { PreparedWasmStaging, WasmPluginExecutionOutcome } from "./types.ts";

export function blockedOutcome(
  reason: string,
  netEvents: PluginNetBrokerEvent[] = [],
): WasmPluginExecutionOutcome {
  const clean = withoutSecrets(reason);
  return {
    ok: false,
    blocked: true,
    timedOut: false,
    isolated: false,
    sandboxBackend: "none",
    reason: clean,
    error: clean,
    netEvents,
  };
}

export function resolveChecksumManifestDigest(
  manifest: Readonly<Record<string, string>> | undefined,
  version: string | null,
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (!manifest) return undefined;
  const keys = [
    ...(version ? [`${version}:${platform}-${arch}`] : []),
    `${platform}-${arch}`,
    platform,
  ];
  for (const key of keys) {
    const val = manifest[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().toLowerCase();
    }
  }
  return undefined;
}

export async function assertOwnStagingDir(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Refused WASM transient scratch path "${dir}": not a plain directory.`);
  }
  if (typeof process.getuid === "function") {
    if (info.uid !== process.getuid()) {
      throw new Error(`Refused WASM transient scratch path "${dir}": belongs to another user.`);
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error(
        `Refused WASM transient scratch path "${dir}": permissions 0${(info.mode & 0o777).toString(8)} expose scratch to other users (expected 0700).`,
      );
    }
  }
}

/**
 * Stages the verified `.wasm` bytes inside `TransientDirs.scratch` (or the repo's canonical
 * RAM-backed / user-private runtime scratch helper `privateRuntimeDirSync`), failing closed
 * if the staging location would ever fall inside sealed `dataDir` or any `privateDir`.
 */

export async function stageWasmInTransientScratch(options: {
  entryBytes: Uint8Array;
  transientDirs?: Pick<TransientDirs, "scratch"> | null;
  transientScratchDir?: string;
  policyContext: PolicyContext;
  encryptedStore?: EncryptedStore | null;
  workspaceDir?: string;
}): Promise<PreparedWasmStaging> {
  const protectedDirs = new Set<string>();
  const resolvedTransientScratch =
    !options.transientScratchDir?.trim() && options.transientDirs?.scratch?.trim()
      ? resolve(options.transientDirs.scratch.trim())
      : null;
  const isCanonicalTransientScratch =
    resolvedTransientScratch !== null &&
    basename(resolvedTransientScratch) === "scratch" &&
    /^i-\d+-[0-9a-f]{8}$/.test(basename(dirname(resolvedTransientScratch)));
  for (const d of options.policyContext.privateDirs ?? []) {
    if (typeof d !== "string" || d.trim().length <= 1) continue;
    const trimmedDir = d.trim();
    // `AstraDaemon.getPrivateDirs()` includes `TransientDirs.scratch` so guest tools cannot
    // inspect Astra's own scratch folder. Do not reject the host's own canonical `TransientDirs`
    // scratch handle against itself, while still blocking `dataDir`, exports, and all other private dirs.
    if (isCanonicalTransientScratch && resolve(trimmedDir) === resolvedTransientScratch) {
      continue;
    }
    protectedDirs.add(trimmedDir);
  }
  if (options.encryptedStore?.dataDir) {
    protectedDirs.add(options.encryptedStore.dataDir);
  }

  const explicitScratchBase = (
    options.transientScratchDir?.trim() ||
    options.transientDirs?.scratch?.trim() ||
    ""
  );

  let stagingParent: string;
  let privateRuntimeDir: PrivateRuntimeDir | null = null;
  if (explicitScratchBase) {
    if (!isAbsolute(explicitScratchBase) || explicitScratchBase.includes("\0")) {
      throw new Error("Transient WASM scratch directory must be a valid absolute local path.");
    }
    stagingParent = join(resolve(explicitScratchBase), "wasm-sbox");
  } else {
    const anchor =
      options.encryptedStore?.dataDir ??
      options.workspaceDir ??
      options.policyContext.workspace ??
      process.cwd();
    privateRuntimeDir = privateRuntimeDirSync(anchor, "wasm-sbox");
    stagingParent = privateRuntimeDir.path;
  }

  for (const dataDir of protectedDirs) {
    if (await isInsideDataDir(stagingParent, dataDir)) {
      throw new Error(
        "Refused staging WebAssembly plugin inside sealed dataDir; transient scratch must live outside private data folders.",
      );
    }
  }

  if (privateRuntimeDir) {
    await ensurePrivateRuntimeDir(privateRuntimeDir);
  } else {
    const resolvedBase = resolve(explicitScratchBase);
    for (const dir of [resolvedBase, stagingParent]) {
      let exists = false;
      try {
        await lstat(dir);
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
      if (!exists) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }
      await assertOwnStagingDir(dir);
    }
  }

  const runDir = join(stagingParent, `run-${randomBytes(8).toString("hex")}`);
  await mkdir(runDir, { recursive: false, mode: 0o700 });
  const wasmFilePath = join(runDir, "plugin.wasm");
  try {
    const handle = await openNoFollow(
      wasmFilePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await handle.chmod(0o600).catch(() => undefined);
      await handle.writeFile(options.entryBytes);
    } finally {
      await handle.close();
    }
  } catch (err) {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  return { runDir, wasmFilePath, privateRuntimeDir };
}
