import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeBwrapAvailable } from "../src/core/microSandbox.ts";
import { PluginSandbox } from "../src/core/pluginSandbox.ts";
import { signPluginManifest, type PluginPermissionScope } from "../src/core/pluginSdk.ts";

const tempDirs: string[] = [];
const sandboxes: PluginSandbox[] = [];

afterEach(async () => {
  while (sandboxes.length > 0) await sandboxes.pop()?.dispose();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const bwrapReady = await probeBwrapAvailable();

/**
 * Why an entry in a private place is refused. Plugins run only on Linux: on any other system
 * every plugin is refused as Linux-only before its entry is looked at, which is the refusal
 * there.
 */
const REFUSED_FOR_ITS_PATH = process.platform === "linux" ? /private path/i : /Linux-only/;

async function writePlugin(dir: string, privateKey: string) {
  const entryBytes = Buffer.from("export default async () => ({ ran: true });\n", "utf8");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.mjs"), entryBytes);
  const manifest = {
    id: "com.astra.entry-path",
    name: "Entry path",
    version: "1.0.0",
    author: "Tester",
    description: "Entry path probe",
    entry: "index.mjs",
    permissions: ["register_tool"] as PluginPermissionScope[],
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  };
  return {
    manifest,
    signature: signPluginManifest(manifest, privateKey),
    entryBytes,
    entryPath: join(dir, "index.mjs"),
  };
}

describe("PluginSandbox entry path checks judge what the bundle controls, not where the host put it", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  it.skipIf(!bwrapReady)(
    "runs a bundled plugin whose plugins folder lives under a .claude worktree",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "astra-entry-path-"));
      tempDirs.push(base);
      const pluginsDir = join(base, ".claude", "worktrees", "agent-x", "plugins");
      const plugin = await writePlugin(join(pluginsDir, "entry-path"), privateKey);
      const sandbox = new PluginSandbox({
        trustedPublicKeysPem: [publicKey],
        pluginsDir,
        workspaceDir: base,
        timeoutMs: 15_000,
      });
      sandboxes.push(sandbox);
      const res = await sandbox.execute(plugin);
      expect(res.reason ?? "").toBe("");
      expect(res.ok).toBe(true);
      expect(res.result).toEqual({ ran: true });
    },
  );

  it("still refuses an entry whose own path inside the plugins folder is sensitive", async () => {
    const base = await mkdtemp(join(tmpdir(), "astra-entry-path-"));
    tempDirs.push(base);
    const pluginsDir = join(base, "plugins");
    const plugin = await writePlugin(join(pluginsDir, "evil", ".ssh"), privateKey);
    const sandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      pluginsDir,
      workspaceDir: base,
      probeBwrap: async () => true,
    });
    sandboxes.push(sandbox);
    const res = await sandbox.execute(plugin);
    expect(res.ok).toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.reason).toMatch(REFUSED_FOR_ITS_PATH);
  });

  it("still refuses an entry inside her own data folder even when the plugins folder is there", async () => {
    const base = await mkdtemp(join(tmpdir(), "astra-entry-path-"));
    tempDirs.push(base);
    const dataDir = join(base, "data");
    const pluginsDir = join(dataDir, "plugins");
    const plugin = await writePlugin(join(pluginsDir, "entry-path"), privateKey);
    const sandbox = new PluginSandbox({
      trustedPublicKeysPem: [publicKey],
      pluginsDir,
      workspaceDir: base,
      policyContext: { workspace: base, home: base, privateDirs: [dataDir] },
      probeBwrap: async () => true,
    });
    sandboxes.push(sandbox);
    const res = await sandbox.execute(plugin);
    expect(res.ok).toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.reason).toMatch(REFUSED_FOR_ITS_PATH);
  });
});
