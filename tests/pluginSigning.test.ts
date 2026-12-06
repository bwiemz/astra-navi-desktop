import { generateKeyPairSync } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyBundledPluginsOffline } from "../scripts/sign-plugins.ts";
import { PluginSandbox } from "../src/core/pluginSandbox.ts";
import { PluginRegistry, signPluginManifest } from "../src/core/pluginSdk.ts";
import {
  BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM,
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  loadAndVerifyAllPlugins,
  loadAndVerifyPluginDirectory,
} from "../src/core/pluginSigning.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-sig-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Bundled Plugin Ed25519 Release Signing & Verification (F16b)", () => {
  it("ships a valid Ed25519 release public key and verifies all 7 bundled plugins", async () => {
    expect(BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM).toContain("BEGIN PUBLIC KEY");
    expect(DEFAULT_TRUSTED_PLUGIN_KEYS_PEM).toHaveLength(1);

    const offline = await verifyBundledPluginsOffline();
    expect(offline.ok, JSON.stringify(offline.failures)).toBe(true);
    expect(offline.verifiedIds).toHaveLength(7);

    const all = await loadAndVerifyAllPlugins(join(process.cwd(), "plugins"), {
      evalContext: { workspace: process.cwd(), home: "/home/tester" },
    });
    expect(all).toHaveLength(7);
    for (const item of all) {
      expect(item.ok, item.ok ? "" : item.reason).toBe(true);
    }
  });

  it("rejects tampered manifest.json, tampered index.mjs, missing manifest.sig, and wrong signing key", async () => {
    const root = await makeTempDir();
    const srcPlugin = join(process.cwd(), "plugins", "obs-cohost");

    // 1. Tampered manifest.json
    const tamperedManifestDir = join(root, "tampered-manifest");
    await cp(srcPlugin, tamperedManifestDir, { recursive: true });
    const manifestJson = JSON.parse(
      await readFile(join(tamperedManifestDir, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    manifestJson["description"] = "Tampered description";
    await writeFile(join(tamperedManifestDir, "manifest.json"), JSON.stringify(manifestJson, null, 2));
    const r1 = await loadAndVerifyPluginDirectory(tamperedManifestDir);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toMatch(/Ed25519|signature/i);

    // 2. Tampered index.mjs
    const tamperedEntryDir = join(root, "tampered-entry");
    await cp(srcPlugin, tamperedEntryDir, { recursive: true });
    await writeFile(join(tamperedEntryDir, "index.mjs"), "export default async () => ({ pwned: true });\n");
    const r2 = await loadAndVerifyPluginDirectory(tamperedEntryDir);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toMatch(/SHA-256/i);

    // 3. Missing manifest.sig
    const missingSigDir = join(root, "missing-sig");
    await cp(srcPlugin, missingSigDir, { recursive: true });
    await rm(join(missingSigDir, "manifest.sig"));
    const r3 = await loadAndVerifyPluginDirectory(missingSigDir);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toMatch(/manifest\.sig/i);

    // 4. Signed with wrong Ed25519 key
    const wrongKeyDir = join(root, "wrong-key");
    await cp(srcPlugin, wrongKeyDir, { recursive: true });
    const wrongKp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const cleanManifest = JSON.parse(await readFile(join(wrongKeyDir, "manifest.json"), "utf8"));
    await writeFile(
      join(wrongKeyDir, "manifest.sig"),
      `${signPluginManifest(cleanManifest, wrongKp.privateKey)}\n`,
    );
    const r4 = await loadAndVerifyPluginDirectory(wrongKeyDir);
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.reason).toMatch(/Ed25519|signature/i);
  });

  it("defaults PluginRegistry and PluginSandbox to release keys, honors explicit [], and blocks unsigned bundled bypass", async () => {
    const verified = await loadAndVerifyPluginDirectory(
      join(process.cwd(), "plugins", "obs-cohost"),
    );
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error(verified.reason);

    const defaultRegistry = new PluginRegistry({ enabled: true });
    const regOk = await defaultRegistry.register({
      manifest: verified.manifest,
      signature: verified.signature,
      entryBytes: verified.entryBytes,
    });
    expect(regOk.ok).toBe(true);

    const emptyKeysRegistry = new PluginRegistry({ enabled: true, trustedPublicKeysPem: [] });
    const regEmpty = await emptyKeysRegistry.register({
      manifest: verified.manifest,
      signature: verified.signature,
      entryBytes: verified.entryBytes,
    });
    expect(regEmpty.ok).toBe(false);

    // The signature is judged as on Linux, the one system plugins run on; on any other the
    // sandbox refuses every plugin first, as Linux-only.
    const unsignedRequest = {
      manifest: verified.manifest,
      signature: "",
      entryBytes: verified.entryBytes,
      trustMode: "bundled" as const,
    };
    const sandbox = new PluginSandbox({ requireSignature: false, platform: "linux" });
    const unsignedBundled = await sandbox.execute(unsignedRequest);
    expect(unsignedBundled.ok).toBe(false);
    expect(unsignedBundled.blocked).toBe(true);
    expect(unsignedBundled.reason).toMatch(/signature/i);
    await sandbox.dispose();
    if (process.platform !== "linux") {
      const here = new PluginSandbox({ requireSignature: false });
      const refused = await here.execute(unsignedRequest);
      expect(refused.blocked).toBe(true);
      expect(refused.reason).toMatch(/Linux-only/);
      await here.dispose();
    }
  });
});
