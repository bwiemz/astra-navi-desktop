import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { probeBwrapAvailable } from "./microSandbox.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  PluginManifestSchema,
  verifyThirdPartyPlugin,
  type PluginManifest,
} from "./pluginSdk.ts";
import { isInside } from "./riskRules.ts";

/**
 * Embedded Ed25519 release verification public key for bundled Astra Navi plugins (`F16b`).
 * The corresponding private signing key is never stored in the repository.
 */
export const BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA25P3Q0LZC3X4VNNDp2jI2U2hBu2he+zT22Jz6vqgplw=
-----END PUBLIC KEY-----
`;

export const DEFAULT_TRUSTED_PLUGIN_KEYS_PEM: readonly string[] = [
  BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
];

export type LoadedVerifiedPlugin =
  | {
      ok: true;
      id: string;
      dir: string;
      manifest: PluginManifest;
      signature: string;
      entryBytes: Buffer;
      entryPath: string;
    }
  | {
      ok: false;
      id: string;
      dir: string;
      reason: string;
    };

export interface LoadAndVerifyPluginOptions {
  trustedPublicKeysPem?: readonly string[];
  evalContext?: PolicyContext;
}

export async function loadAndVerifyPluginDirectory(
  pluginDir: string,
  options: LoadAndVerifyPluginOptions = {},
): Promise<LoadedVerifiedPlugin> {
  const absDir = resolve(pluginDir);
  const fallbackId = basename(absDir);
  const manifestPath = join(absDir, "manifest.json");
  const sigPath = join(absDir, "manifest.sig");

  if (!existsSync(manifestPath)) {
    return { ok: false, id: fallbackId, dir: absDir, reason: `Missing manifest.json in ${absDir}.` };
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch (err) {
    return {
      ok: false,
      id: fallbackId,
      dir: absDir,
      reason: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsed = PluginManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return {
      ok: false,
      id: fallbackId,
      dir: absDir,
      reason: `Invalid plugin manifest: ${parsed.error.message}`,
    };
  }
  const manifest = parsed.data;

  if (!existsSync(sigPath)) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: `Missing manifest.sig for plugin "${manifest.id}".`,
    };
  }
  const signature = (await readFile(sigPath, "utf8")).trim();
  if (!signature) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: `Empty manifest.sig for plugin "${manifest.id}".`,
    };
  }

  const realPluginDir = await realpath(absDir).catch(() => absDir);
  const entryPath = resolve(absDir, manifest.entry);
  const realEntryPath = await realpath(entryPath).catch(() => entryPath);
  if (!isInside(realEntryPath, realPluginDir) || !existsSync(realEntryPath)) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: `Plugin entry "${manifest.entry}" is missing or escapes plugin directory.`,
    };
  }

  const entryBytes = await readFile(realEntryPath);
  const trustedKeys = options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;
  const verified = await verifyThirdPartyPlugin({
    manifest: rawManifest,
    signature,
    entryBytes,
    trustedPublicKeysPem: trustedKeys,
    ...(options.evalContext ? { evalContext: options.evalContext } : {}),
  });
  if (!verified.ok) {
    return {
      ok: false,
      id: manifest.id,
      dir: absDir,
      reason: verified.reason,
    };
  }

  return {
    ok: true,
    id: verified.manifest.id,
    dir: absDir,
    manifest: verified.manifest,
    signature,
    entryBytes,
    entryPath: realEntryPath,
  };
}

export async function loadAndVerifyAllPlugins(
  pluginsDir: string,
  options: LoadAndVerifyPluginOptions = {},
): Promise<LoadedVerifiedPlugin[]> {
  if (!existsSync(pluginsDir)) return [];
  const entries = await readdir(pluginsDir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && existsSync(join(pluginsDir, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const results: LoadedVerifiedPlugin[] = [];
  for (const name of dirs) {
    results.push(await loadAndVerifyPluginDirectory(join(pluginsDir, name), options));
  }
  return results;
}

export async function checkPluginPlatformSupport(
  options: {
    platform?: NodeJS.Platform;
    probeBwrap?: () => Promise<boolean>;
  } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      ok: false,
      reason: `Sandboxed plugins are Linux-only (require rootless bubblewrap \`bwrap\`; unsupported on ${platform}).`,
    };
  }
  const probe = options.probeBwrap ?? probeBwrapAvailable;
  if (!(await probe())) {
    return {
      ok: false,
      reason: "Rootless bubblewrap (`bwrap`) is unavailable on this host; refusing plugin activation.",
    };
  }
  return { ok: true };
}
