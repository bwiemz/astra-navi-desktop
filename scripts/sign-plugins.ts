#!/usr/bin/env node
/**
 * Release signing & offline verification utility for bundled Astra Navi plugins (`F16b`).
 * See docs/RELEASING.md.
 *
 * Usage:
 *   node scripts/sign-plugins.ts --verify
 *   node scripts/sign-plugins.ts --key-file /path/to/ed25519-private.pem
 *   ASTRA_PLUGIN_SIGNING_KEY_PEM="..." node scripts/sign-plugins.ts
 *
 * Signing refuses a private key that is not the one pinned in `src/core/pluginSigning.ts`,
 * before it writes anything. Two flags are for rehearsing a key change and for tests:
 *   --plugins-dir <dir>            sign or verify the plugins in another folder
 *   --public-key-file <public.pem> the key to expect and to verify against, in place of the pinned one
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PluginManifestSchema, signPluginManifest } from "../src/core/pluginSdk.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  loadAndVerifyAllPlugins,
} from "../src/core/pluginSigning.ts";
import {
  assertKeyMatches,
  normalizePrivateKeyPem,
  publicKeyPemOf,
  readPrivateKeyFile,
} from "./sign-release.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGINS_DIR = join(ROOT, "plugins");

function parseFlag(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? (process.argv[idx + 1] ?? null) : null;
}

export async function signBundledPlugins(
  privateKeyPem: string,
  pluginsDir = PLUGINS_DIR,
  options: {
    /** When given, a private key that is not this key's other half is refused, and nothing is written. */
    expectedPublicKeyPem?: string;
  } = {},
): Promise<string[]> {
  const normalizedKeyPem = normalizePrivateKeyPem(privateKeyPem);
  if (!normalizedKeyPem.trim()) {
    throw new Error("Missing Ed25519 private signing key PEM.");
  }
  if (options.expectedPublicKeyPem !== undefined) {
    assertKeyMatches(normalizedKeyPem, options.expectedPublicKeyPem);
  } else {
    publicKeyPemOf(normalizedKeyPem);
  }
  const entries = await readdir(pluginsDir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && existsSync(join(pluginsDir, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const signedIds: string[] = [];
  for (const name of dirs) {
    const dir = join(pluginsDir, name);
    const raw = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as unknown;
    const manifest = PluginManifestSchema.parse(raw);
    const sig = signPluginManifest(manifest, normalizedKeyPem);
    await writeFile(join(dir, "manifest.sig"), `${sig}\n`, "utf8");
    signedIds.push(manifest.id);
  }
  return signedIds;
}

export async function verifyBundledPluginsOffline(
  pluginsDir = PLUGINS_DIR,
  trustedPublicKeysPem: readonly string[] = DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
): Promise<{
  ok: boolean;
  verifiedIds: string[];
  failures: Array<{ id: string; reason: string }>;
}> {
  const results = await loadAndVerifyAllPlugins(pluginsDir, {
    trustedPublicKeysPem,
    evalContext: {
      workspace: ROOT,
      home: process.env["HOME"] ?? "/home/tester",
    },
  });
  const verifiedIds: string[] = [];
  const failures: Array<{ id: string; reason: string }> = [];
  for (const res of results) {
    if (res.ok) verifiedIds.push(res.id);
    else failures.push({ id: res.id, reason: res.reason });
  }
  return {
    ok: results.length > 0 && failures.length === 0,
    verifiedIds,
    failures,
  };
}

async function main(): Promise<number> {
  const pluginsDir = resolve(parseFlag("--plugins-dir") ?? PLUGINS_DIR);
  const publicKeyFile = parseFlag("--public-key-file");
  const trustedKeys = publicKeyFile
    ? [await readFile(publicKeyFile, "utf8")]
    : DEFAULT_TRUSTED_PLUGIN_KEYS_PEM;

  if (process.argv.includes("--verify")) {
    const result = await verifyBundledPluginsOffline(pluginsDir, trustedKeys);
    if (!result.ok) {
      for (const f of result.failures) {
        console.error(`FAIL ${f.id}: ${f.reason}`);
      }
      console.error(
        `Plugin verification failed (${result.verifiedIds.length} passed, ${result.failures.length} failed).`,
      );
      return 1;
    }
    console.log(
      `Verified ${result.verifiedIds.length} bundled plugins (Ed25519 + SHA-256 + evals): ${result.verifiedIds.join(", ")}`,
    );
    return 0;
  }

  const keyFile = parseFlag("--key-file");
  const envKey = process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"] ?? "";
  const privateKeyPem = keyFile ? await readPrivateKeyFile(keyFile) : envKey;
  if (!privateKeyPem.trim()) {
    console.error(
      "Usage: node scripts/sign-plugins.ts --verify | (--key-file <pem> | ASTRA_PLUGIN_SIGNING_KEY_PEM=...) [--plugins-dir <dir>] [--public-key-file <public.pem>]",
    );
    return 2;
  }
  const expectedPublicKeyPem = trustedKeys[0];
  if (expectedPublicKeyPem === undefined)
    throw new Error("No public key to check the signing key against.");
  const signed = await signBundledPlugins(privateKeyPem, pluginsDir, { expectedPublicKeyPem });
  console.log(`Signed ${signed.length} bundled plugins: ${signed.join(", ")}`);
  return 0;
}

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  try {
    process.exitCode = await main();
  } catch (error) {
    // The message only: a stack or the error itself is never the place for key material.
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
