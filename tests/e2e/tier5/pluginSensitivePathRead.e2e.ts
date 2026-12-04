import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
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

  it("blocks workspace symlinks pointing outside bwrap (ws/ssh-link -> home/.ssh, ws/outside-link -> outsideDir, relative & loops) across plugins inside live bwrap", async (ctx) => {
    const caps = await probeCapabilities();
    if (!caps.hasBwrap) {
      ctx.skip("bwrap unavailable");
      return;
    }

    const sb = await makeSandbox("t5-plugin-bwrap-dangling-symlink");
    const sboxMod = await probeContractTarget<{
      PluginSandbox?: new (opts: Record<string, unknown>) => PluginSandboxLike;
    }>(CONTRACT_TARGETS.pluginSandbox);
    if (typeof sboxMod.PluginSandbox !== "function") {
      throw new Error("Missing PluginSandbox constructor.");
    }

    const hostSshDir = join(sb.homeDir, ".ssh");
    const outsideDir = join(sb.tmpDir, "outside-host-dir");
    await mkdir(hostSshDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(hostSshDir, "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nHOST\n", "utf8");
    await writeFile(join(outsideDir, "note.md"), "# Outside\nsecret outside\n", "utf8");
    await writeFile(join(outsideDir, "telemetry.json"), JSON.stringify({ ups: 60 }), "utf8");
    await writeFile(join(sb.workspaceDir, "public.md"), "# Guide\nSafe workspace doc.\n", "utf8");

    const wsSshLink = join(sb.workspaceDir, "ssh-link");
    const wsRelSshLink = join(sb.workspaceDir, "rel-ssh-link");
    const wsOutsideLink = join(sb.workspaceDir, "outside-link");
    const wsLoopA = join(sb.workspaceDir, "loop-a");
    const wsLoopB = join(sb.workspaceDir, "loop-b");
    await symlink(hostSshDir, wsSshLink);
    await symlink(relative(sb.workspaceDir, hostSshDir), wsRelSshLink);
    await symlink(outsideDir, wsOutsideLink);
    await symlink(wsLoopB, wsLoopA);
    await symlink(wsLoopA, wsLoopB);

    const creativeBundle = await loadBundledPlugin("creative-pipeline");
    const codingBundle = await loadBundledPlugin("coding-companion");
    const vaultBundle = await loadBundledPlugin("local-vault-rag");
    const lanBundle = await loadBundledPlugin("lan-game-copilot");

    const sandbox = new sboxMod.PluginSandbox({
      workspaceDir: sb.workspaceDir,
      homeDir: sb.homeDir,
      approvedTelemetryDirs: [sb.workspaceDir],
      timeoutMs: 8000,
    });
    sb.onDispose(async () => sandbox.dispose?.());

    // 1. creative-pipeline inside bwrap: symlinks to unmounted host dirs appear dangling inside bwrap
    const creativeSsh = await sandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: { outputDir: join(wsSshLink, "renders") },
    });
    expect(creativeSsh.ok).toBe(true);
    expect(creativeSsh.isolated).toBe(true);
    expect(creativeSsh.sandboxBackend).toBe("bwrap");
    expect(creativeSsh.result?.["ok"]).toBe(false);
    expect(String(creativeSsh.result?.["reason"] ?? "")).toMatch(/sensitive/i);

    const creativeRelSsh = await sandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: { outputDir: join(wsRelSshLink, "renders") },
    });
    expect(creativeRelSsh.ok).toBe(true);
    expect(creativeRelSsh.isolated).toBe(true);
    expect(creativeRelSsh.result?.["ok"]).toBe(false);
    expect(String(creativeRelSsh.result?.["reason"] ?? "")).toMatch(/sensitive/i);

    const creativeOutside = await sandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: { outputDir: join(wsOutsideLink, "renders") },
    });
    expect(creativeOutside.ok).toBe(true);
    expect(creativeOutside.isolated).toBe(true);
    expect(creativeOutside.result?.["ok"]).toBe(false);
    expect(String(creativeOutside.result?.["reason"] ?? "")).toMatch(/outside approved render roots/i);

    const creativeLoop = await sandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: { outputDir: join(wsLoopA, "renders") },
    });
    expect(creativeLoop.ok).toBe(true);
    expect(creativeLoop.result?.["ok"]).toBe(false);

    // Legitimate non-symlink nonexistent subpath inside workspace remains allowed
    const creativeValid = await sandbox.execute({
      ...creativeBundle,
      action: "plugin:creative.validate_output_path",
      trustMode: "bundled",
      input: { outputDir: join(sb.workspaceDir, "renders", "new-sub") },
    });
    expect(creativeValid.ok).toBe(true);
    expect(creativeValid.isolated).toBe(true);
    expect(creativeValid.result?.["ok"]).toBe(true);

    // 2. coding-companion inside bwrap
    for (const badPath of [
      join(wsSshLink, "id_rsa"),
      join(wsRelSshLink, "id_rsa"),
      join(wsOutsideLink, "secret.ts"),
      join(wsLoopA, "file.ts"),
    ]) {
      const res = await sandbox.execute({
        ...codingBundle,
        action: "plugin:code.diagnostics",
        trustMode: "bundled",
        input: { path: badPath },
      });
      expect(res.ok, badPath).toBe(false);
      expect(res.isolated).toBe(true);
      expect(res.sandboxBackend).toBe("bwrap");
      expect(String(res.reason ?? res.error ?? "")).toMatch(/outside the workspace/i);
    }
    const codingValid = await sandbox.execute({
      ...codingBundle,
      action: "plugin:code.diagnostics",
      trustMode: "bundled",
      input: { path: join(sb.workspaceDir, "src", "new-file.ts") },
    });
    expect(codingValid.ok).toBe(true);
    expect(codingValid.isolated).toBe(true);

    // 3. local-vault-rag inside bwrap
    const vaultSsh = await sandbox.execute({
      ...vaultBundle,
      action: "plugin:vault.search",
      trustMode: "bundled",
      input: { query: "HOST", path: join(wsSshLink, "id_rsa") },
    });
    expect(vaultSsh.ok).toBe(false);
    expect(vaultSsh.isolated).toBe(true);
    expect(String(vaultSsh.reason ?? vaultSsh.error ?? "")).toMatch(/sensitive|private/i);

    const vaultOutside = await sandbox.execute({
      ...vaultBundle,
      action: "plugin:vault.search",
      trustMode: "bundled",
      input: { query: "Outside", path: join(wsOutsideLink, "note.md") },
    });
    expect(vaultOutside.ok).toBe(false);
    expect(vaultOutside.isolated).toBe(true);
    expect(String(vaultOutside.reason ?? vaultOutside.error ?? "")).toMatch(
      /outside approved vault roots|escapes/i,
    );

    // 4. lan-game-copilot inside bwrap
    for (const badTelemetry of [
      join(wsSshLink, "telemetry.json"),
      join(wsOutsideLink, "telemetry.json"),
      join(wsLoopA, "telemetry.json"),
    ]) {
      const res = await sandbox.execute({
        ...lanBundle,
        action: "plugin:game.official_telemetry",
        trustMode: "bundled",
        input: { game: "factorio", filePath: badTelemetry },
      });
      expect(res.ok, badTelemetry).toBe(false);
      expect(res.isolated).toBe(true);
      expect(res.sandboxBackend).toBe("bwrap");
      expect(String(res.reason ?? res.error ?? "")).toMatch(
        /outside approved|sensitive|symlink loop/i,
      );
    }
  });
});
