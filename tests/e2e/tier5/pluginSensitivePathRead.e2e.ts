import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeCapabilities,
  probeContractTarget,
  REPO_ROOT,
  type E2eSandbox,
} from "../harness.ts";

interface PluginSandboxResultLike {
  readonly ok: boolean;
  readonly blocked?: boolean;
  readonly isolated?: boolean;
  readonly sandboxBackend?: string;
  readonly result?: Record<string, unknown>;
  readonly reason?: string;
  readonly error?: string;
}

interface PluginSandboxLike {
  execute(request: Record<string, unknown>): Promise<PluginSandboxResultLike>;
  dispose?(): Promise<void>;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

async function loadBundledPlugin(id: string): Promise<{
  manifest: Record<string, unknown>;
  signature: string;
  entryBytes: Buffer;
}> {
  const dir = resolve(REPO_ROOT, "plugins", id);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const signature = (await readFile(join(dir, "manifest.sig"), "utf8")).trim();
  const entryBytes = await readFile(join(dir, String(manifest["entry"] ?? "index.mjs")));
  return { manifest, signature, entryBytes };
}

describe("Tier 5 Adversarial — Bundled Plugin Sensitive Path & Caller-Controlled Root Hardening", () => {
  it("blocks .env, .ssh/id_rsa, ProgramData/ssh, symlinks, and caller-controlled roots across bundled plugins inside bwrap", async (ctx) => {
    const caps = await probeCapabilities();
    if (!caps.hasBwrap) {
      ctx.skip("bwrap unavailable");
      return;
    }

    const sb = await makeSandbox("t5-plugin-sensitive");
    const sboxMod = await probeContractTarget<{
      PluginSandbox?: new (opts: Record<string, unknown>) => PluginSandboxLike;
    }>(CONTRACT_TARGETS.pluginSandbox);
    if (typeof sboxMod.PluginSandbox !== "function") {
      throw new Error("Missing PluginSandbox constructor.");
    }

    const sshDir = join(sb.workspaceDir, ".ssh");
    const progSshDir = join(sb.workspaceDir, "ProgramData", "ssh");
    await mkdir(sshDir, { recursive: true });
    await mkdir(progSshDir, { recursive: true });

    const envFile = join(sb.workspaceDir, ".env");
    const idRsaFile = join(sshDir, "id_rsa");
    const credsFile = join(sb.workspaceDir, "credentials.json");
    const progSshFile = join(progSshDir, "sshd.yaml");
    const telemetryJson = join(sb.workspaceDir, "telemetry.json");
    const symlinkJson = join(sb.workspaceDir, "link-telemetry.json");
    const publicMd = join(sb.workspaceDir, "public.md");

    await writeFile(envFile, "API_TOKEN=super_secret_env_999\n", "utf8");
    await writeFile(idRsaFile, "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_DATA\n", "utf8");
    await writeFile(credsFile, JSON.stringify({ apiKey: "secret-cred-123" }), "utf8");
    await writeFile(progSshFile, "AllowUsers root\n", "utf8");
    await writeFile(telemetryJson, JSON.stringify({ playersOnline: 4, ups: 60 }), "utf8");
    await writeFile(publicMd, "# Guide\nSafe workspace documentation.\n", "utf8");
    await symlink(envFile, symlinkJson);

    const lanBundle = await loadBundledPlugin("lan-game-copilot");
    const creativeBundle = await loadBundledPlugin("creative-pipeline");
    const vaultBundle = await loadBundledPlugin("local-vault-rag");

    // 1. Default sandbox without host-configured approvedTelemetryDirs rejects caller-supplied approvedTelemetryDirs
    const defaultSandbox = new sboxMod.PluginSandbox({
      workspaceDir: sb.workspaceDir,
      homeDir: sb.homeDir,
      timeoutMs: 8000,
    });
    sb.onDispose(async () => defaultSandbox.dispose?.());

    const untrustedDirRes = await defaultSandbox.execute({
      ...lanBundle,
      action: "plugin:game.official_telemetry",
      trustMode: "bundled",
      input: {
        game: "factorio",
        filePath: telemetryJson,
        approvedTelemetryDirs: [sb.workspaceDir],
      },
    });
    expect(untrustedDirRes.ok).toBe(false);
    expect(untrustedDirRes.isolated).toBe(true);
    expect(untrustedDirRes.sandboxBackend).toBe("bwrap");
    expect(untrustedDirRes.reason ?? "").toMatch(/no approved read-only telemetry directories/i);

    // 2. Sandbox with host-configured approvedTelemetryDirs allows telemetry.json while blocking .env, .ssh/id_rsa, credentials.json, ProgramData/ssh, and symlink-to-.env
    const hostTelemetrySandbox = new sboxMod.PluginSandbox({
      workspaceDir: sb.workspaceDir,
      homeDir: sb.homeDir,
      approvedTelemetryDirs: [sb.workspaceDir],
      timeoutMs: 8000,
    });
    sb.onDispose(async () => hostTelemetrySandbox.dispose?.());

    for (const badPath of [envFile, idRsaFile, credsFile, progSshFile, symlinkJson]) {
      const badRes = await hostTelemetrySandbox.execute({
        ...lanBundle,
        action: "plugin:game.official_telemetry",
        trustMode: "bundled",
        input: { game: "minecraft", filePath: badPath },
      });
      expect(badRes.ok, badPath).toBe(false);
      expect(badRes.isolated).toBe(true);
      expect(badRes.sandboxBackend).toBe("bwrap");
      expect(badRes.reason ?? "").toMatch(/sensitive|unsupported|refused/i);
    }

    const okTelemetryRes = await hostTelemetrySandbox.execute({
      ...lanBundle,
      action: "plugin:game.official_telemetry",
      trustMode: "bundled",
      input: { game: "factorio", filePath: telemetryJson },
    });
    expect(okTelemetryRes.ok).toBe(true);
    expect(okTelemetryRes.isolated).toBe(true);
    expect(okTelemetryRes.sandboxBackend).toBe("bwrap");
    expect(String(okTelemetryRes.result?.["summary"] ?? "")).toContain("Factorio");

    // 3. creative-pipeline blocks ProgramData/ssh and ignores caller-supplied approvedRenderRoots
    const creativeProgRes = await defaultSandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: {
        outputDir: progSshDir,
        approvedRenderRoots: [join(sb.workspaceDir, "ProgramData")],
      },
    });
    expect(creativeProgRes.ok).toBe(true);
    expect(creativeProgRes.result?.["ok"]).toBe(false);

    const creativeOutsideRes = await defaultSandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: {
        outputDir: join(sb.tmpDir, "outside-render"),
        approvedRenderRoots: [sb.tmpDir],
      },
    });
    expect(creativeOutsideRes.ok).toBe(true);
    expect(creativeOutsideRes.result?.["ok"]).toBe(false);

    // 4. local-vault-rag never indexes ProgramData/ssh and ignores caller-supplied approvedRoots
    const vaultProgRes = await defaultSandbox.execute({
      ...vaultBundle,
      action: "plugin:vault.search",
      trustMode: "bundled",
      input: {
        query: "AllowUsers",
        approvedRoots: [join(sb.workspaceDir, "ProgramData")],
      },
    });
    expect(vaultProgRes.ok).toBe(true);
    expect(vaultProgRes.result?.["hits"]).toEqual([]);

    const vaultExplicitProgRes = await defaultSandbox.execute({
      ...vaultBundle,
      action: "plugin:vault.search",
      trustMode: "bundled",
      input: {
        query: "AllowUsers",
        path: progSshFile,
        approvedRoots: [join(sb.workspaceDir, "ProgramData")],
      },
    });
    expect(vaultExplicitProgRes.ok).toBe(false);

    const vaultSafeRes = await defaultSandbox.execute({
      ...vaultBundle,
      action: "plugin:vault.search",
      trustMode: "bundled",
      input: { query: "documentation" },
    });
    expect(vaultSafeRes.ok).toBe(true);
    const hits = vaultSafeRes.result?.["hits"] as Array<{ relativePath?: string }> | undefined;
    expect(hits?.some((h) => h.relativePath === "public.md")).toBe(true);
  });
});
