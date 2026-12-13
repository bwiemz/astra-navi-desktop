import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { createPluginTools, type ToolHost } from "../src/core/agentTools.ts";
import type { MemoryStore } from "../src/core/memory.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import { testLimit } from "./helpers/testLimit.ts";

function makeStubHost(dir: string, memory: MemoryStore): ToolHost {
  return {
    policy: () => ({ workspace: dir, home: dir, handsOff: false }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: async () => true,
    step: () => 1,
  };
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-wiring-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Default-Off Per-Plugin Approval Across Daemon, Brain, and CLI (F16b)", () => {
  it("loads/approves 0 plugins on default boot and requires explicit per-plugin approval even when signedPlugins=true", async () => {
    const dir = await makeTempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      const reg = daemon.getPluginRegistry();
      expect(reg?.enabled).toBe(false);
      expect(reg?.list()).toEqual([]);
      expect(reg?.listApprovedDeclaredTools()).toEqual([]);

      // Turning on signedPlugins alone must NOT approve any plugin or expose any tools
      await daemon.getConfigStore().update({
        tier10: { ...daemon.getConfigStore().value.tier10, signedPlugins: true },
      });
      await daemon.syncPluginsFromConfig();
      expect(reg?.enabled).toBe(true);
      expect(reg?.list().length).toBe(7);
      expect(reg?.listApprovedDeclaredTools()).toEqual([]);

      const memory = daemon.getMemoryStore();
      if (reg && memory) {
        expect(
          Object.keys(createPluginTools(makeStubHost(dir, memory), reg, daemon.getPluginExecutors())),
        ).toEqual([]);
      }

      // Unapproved plugin execution fails closed
      const execBlocked = (await daemon.getRegisteredRpcHandler("plugins.execute")?.(
        { pluginId: "obs-cohost", toolName: "plugin:obs.highlight_chat", input: { sender: "Alex" } },
        { emitEvent: () => undefined },
      )) as { ok: boolean; blocked: boolean; reason?: string };
      expect(execBlocked.ok).toBe(false);
      expect(execBlocked.blocked).toBe(true);
      expect(execBlocked.reason).toMatch(/approved/i);
    } finally {
      await daemon.stop();
    }
  }, testLimit(20_000));

  it("approves, executes in bwrap with CostAuditLog attribution, enforces handsOff, and revokes via RPC and CLI", async (ctx) => {
    await requireBwrap(ctx);
    const dir = await makeTempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      // Approval is for what was shown: the first call shows it and approves nothing, the
      // second names it by its fingerprint.
      const shown = (await daemon.getRegisteredRpcHandler("plugins.approve")?.(
        { pluginId: "obs-cohost" },
        { emitEvent: () => undefined },
      )) as { ok: boolean; message: string; fingerprint?: string };
      expect(shown.ok).toBe(false);
      expect(shown.message).toContain("127.0.0.1:4455, on this computer");
      expect(daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
      const approveRes = (await daemon.getRegisteredRpcHandler("plugins.approve")?.(
        { pluginId: "obs-cohost", fingerprint: shown.fingerprint },
        { emitEvent: () => undefined },
      )) as { ok: boolean; message: string };
      expect(approveRes.ok, approveRes.message).toBe(true);
      expect(daemon.getConfigStore().value.wave2.enabledPlugins).toEqual(["obs-cohost"]);

      const approvedTools = daemon.getPluginRegistry()?.listApprovedDeclaredTools() ?? [];
      expect(approvedTools.map((t) => t.spec.name)).toEqual([
        "plugin:obs.get_status",
        "plugin:obs.switch_scene",
        "plugin:obs.highlight_chat",
      ]);
      const reg = daemon.getPluginRegistry();
      const memory = daemon.getMemoryStore();
      if (!reg || !memory) throw new Error("Expected PluginRegistry and MemoryStore");
      expect(
        Object.keys(createPluginTools(makeStubHost(dir, memory), reg, daemon.getPluginExecutors())),
      ).toEqual(["plugin:obs.get_status", "plugin:obs.switch_scene", "plugin:obs.highlight_chat"]);

      const execOk = (await daemon.getRegisteredRpcHandler("plugins.execute")?.(
        {
          pluginId: "obs-cohost",
          toolName: "plugin:obs.highlight_chat",
          input: { sender: "Alex" },
          taskId: "task-obs-1",
        },
        { emitEvent: () => undefined },
      )) as {
        ok: boolean;
        isolated: boolean;
        sandboxBackend: string;
        result?: Record<string, unknown>;
      };
      expect(execOk.ok).toBe(true);
      expect(execOk.isolated).toBe(true);
      expect(execOk.sandboxBackend).toBe("bwrap");
      expect(execOk.result?.["gesture"]).toBe("nod");

      const auditEntries =
        daemon.getSafetyHandle()?.costAudit?.query({ taskId: "task-obs-1" }) ?? [];
      expect(
        auditEntries.some(
          (e) => e.sourceKind === "plugin" && e.disclosedTargets.includes("obs-cohost"),
        ),
      ).toBe(true);

      // handsOff blocks plugin execution even when approved
      await daemon.getConfigStore().update({ handsOff: true });
      const handsOffBlocked = (await daemon.getRegisteredRpcHandler("plugins.execute")?.(
        {
          pluginId: "obs-cohost",
          toolName: "plugin:obs.highlight_chat",
          input: { sender: "Alex" },
        },
        { emitEvent: () => undefined },
      )) as { ok: boolean; blocked: boolean; reason?: string };
      expect(handsOffBlocked.ok).toBe(false);
      expect(handsOffBlocked.blocked).toBe(true);
      expect(handsOffBlocked.reason).toMatch(/Hands-off/i);
      await daemon.getConfigStore().update({ handsOff: false });

      // Revoke via RPC
      const revokeRes = (await daemon.getRegisteredRpcHandler("plugins.revoke")?.(
        { pluginId: "obs-cohost" },
        { emitEvent: () => undefined },
      )) as { ok: boolean };
      expect(revokeRes.ok).toBe(true);
      expect(daemon.getPluginRegistry()?.listApprovedDeclaredTools()).toEqual([]);

      // CLI list, approve, and revoke
      let outText = "";
      let errText = "";
      const cliDeps = {
        stdout: {
          write: (s: string) => {
            outText += s;
          },
        },
        stderr: {
          write: (s: string) => {
            errText += s;
          },
        },
        createDaemon: () =>
          new AstraDaemon({
            dataDirOverride: dir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          }),
      };

      expect(await runCli(["plugin", "list", "--standalone", "--json"], cliDeps)).toBe(0);
      const listJson = JSON.parse(outText) as { plugins: Array<{ id: string; approved: boolean }> };
      expect(listJson.plugins).toHaveLength(7);
      expect(listJson.plugins.every((p) => !p.approved)).toBe(true);

      // `astra plugin approve <id>` shows what it can reach and exits non-zero; with the
      // fingerprint it printed, it approves.
      outText = "";
      expect(await runCli(["plugin", "approve", "coding-companion", "--standalone"], cliDeps)).toBe(
        1,
      );
      const command = /astra plugin approve coding-companion --fingerprint ([0-9a-f]{16})/.exec(
        errText,
      );
      expect(command, errText).not.toBeNull();
      errText = "";
      expect(
        await runCli(
          [
            "plugin",
            "approve",
            "coding-companion",
            "--fingerprint",
            command?.[1] ?? "",
            "--standalone",
          ],
          cliDeps,
        ),
      ).toBe(0);
      expect(outText).toContain("coding-companion");
      expect(errText).toBe("");

      outText = "";
      expect(await runCli(["plugin", "revoke", "coding-companion", "--standalone"], cliDeps)).toBe(
        0,
      );
      expect(outText).toContain("Revoked");
    } finally {
      await daemon.stop();
    }
  }, testLimit(20_000));

  it("rejects non-Linux hosts and tampered plugins fail-closed across daemon and CLI", async () => {
    const dir = await makeTempDir();
    const pluginsCopy = join(dir, "plugins");
    await cp(join(process.cwd(), "plugins", "obs-cohost"), join(pluginsCopy, "obs-cohost"), {
      recursive: true,
    });

    // Tamper entry
    await writeFile(join(pluginsCopy, "obs-cohost", "index.mjs"), "export default () => ({});\n");

    // The host check comes before the signature check, so say this is a Linux host with a
    // working sandbox: the tampered entry must then be what refuses it, on any machine.
    const daemonTampered = new AstraDaemon({
      dataDirOverride: join(dir, "d1"),
      pluginsDir: pluginsCopy,
      startIpcServer: false,
      skipBackgroundTimers: true,
      pluginSandboxOptions: { platform: "linux", probeBwrap: async () => true },
    });
    await daemonTampered.start();
    try {
      const res = await daemonTampered.approvePlugin("obs-cohost");
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/SHA-256/i);
    } finally {
      await daemonTampered.stop();
    }

    const daemonWin = new AstraDaemon({
      dataDirOverride: join(dir, "d2"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      pluginSandboxOptions: { platform: "win32" },
    });
    await daemonWin.start();
    try {
      const res = await daemonWin.approvePlugin("obs-cohost");
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/Linux-only/i);
    } finally {
      await daemonWin.stop();
    }
  });
});
