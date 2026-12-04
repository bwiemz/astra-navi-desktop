#!/usr/bin/env node
/**
 * Release signing & offline verification utility for bundled Astra Navi plugins (`F16b`).
 *
 * Usage:
 *   node scripts/sign-plugins.ts --verify
 *   ASTRA_PLUGIN_SIGNING_KEY_PEM="..." node scripts/sign-plugins.ts
 *   node scripts/sign-plugins.ts --key-file /path/to/ed25519-private.pem
 */
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PluginManifestSchema, signPluginManifest } from "../src/core/pluginSdk.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  loadAndVerifyAllPlugins,
} from "../src/core/pluginSigning.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGINS_DIR = join(ROOT, "plugins");

function parseFlag(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? (process.argv[idx + 1] ?? null) : null;
}

export async function signBundledPlugins(
  privateKeyPem: string,
  pluginsDir = PLUGINS_DIR,
): Promise<string[]> {
  if (!privateKeyPem.trim()) {
    throw new Error("Missing Ed25519 private signing key PEM.");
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
    const sig = signPluginManifest(manifest, privateKeyPem);
    await writeFile(join(dir, "manifest.sig"), `${sig}\n`, "utf8");
    signedIds.push(manifest.id);
  }
  return signedIds;
}

export async function verifyBundledPluginsOffline(pluginsDir = PLUGINS_DIR): Promise<{
  ok: boolean;
  verifiedIds: string[];
  failures: Array<{ id: string; reason: string }>;
}> {
  const results = await loadAndVerifyAllPlugins(pluginsDir, {
    trustedPublicKeysPem: DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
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

const isCli =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  if (process.argv.includes("--verify")) {
    const result = await verifyBundledPluginsOffline();
    if (!result.ok) {
      for (const f of result.failures) {
        console.error(`FAIL ${f.id}: ${f.reason}`);
      }
      console.error(
        `Plugin verification failed (${result.verifiedIds.length} passed, ${result.failures.length} failed).`,
      );
      process.exit(1);
    }
    console.log(
      `Verified ${result.verifiedIds.length} bundled plugins (Ed25519 + SHA-256 + evals): ${result.verifiedIds.join(", ")}`,
    );
    process.exit(0);
  }

  const keyFile = parseFlag("--key-file");
  const envKey = process.env["ASTRA_PLUGIN_SIGNING_KEY_PEM"] ?? "";
  const privateKeyPem = keyFile ? await readFile(keyFile, "utf8") : envKey;
  if (!privateKeyPem.trim()) {
    console.error(
      "Usage: node scripts/sign-plugins.ts --verify | (--key-file <pem> | ASTRA_PLUGIN_SIGNING_KEY_PEM=...)",
    );
    process.exit(2);
  }
  const signed = await signBundledPlugins(privateKeyPem);
  console.log(`Signed ${signed.length} bundled plugins: ${signed.join(", ")}`);
}
