import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { execute as executeCodingCompanion } from "../plugins/coding-companion/index.ts";
import {
  createCreativePipelinePlugin,
  execute as executeCreativePipeline,
} from "../plugins/creative-pipeline/index.ts";
import { createHomeAssistantMqttPlugin } from "../plugins/home-assistant-mqtt/index.ts";
import { createHomelabOpsPlugin } from "../plugins/homelab-ops/index.ts";
import {
  createLanGameCopilotPlugin,
  execute as executeLanGameCopilot,
} from "../plugins/lan-game-copilot/index.ts";
import {
  createLocalVaultRagPlugin,
  execute as executeLocalVaultRag,
} from "../plugins/local-vault-rag/index.ts";
import { PluginManifestSchema, runPluginBundledEvals } from "../src/core/pluginSdk.ts";

const PLUGIN_IDS = [
  "lan-game-copilot",
  "homelab-ops",
  "home-assistant-mqtt",
  "creative-pipeline",
] as const;

describe("Post-v1 Signed Opt-In Plugin Ecosystem Pack (Track 4)", () => {
  it.each(PLUGIN_IDS)(
    "validates canonical manifest.json, exact SHA-256 of index.ts, and 5/5 evals for %s",
    async (id) => {
      const dir = join(process.cwd(), "plugins", id);
      const manifestRaw = readFileSync(join(dir, "manifest.json"), "utf8");

      const manifest = PluginManifestSchema.parse(JSON.parse(manifestRaw));
      expect(manifest.defaultEnabled).toBe(false);

      const indexBytes = readFileSync(join(dir, manifest.entry));
      const actualSha = createHash("sha256").update(indexBytes).digest("hex");
      expect(manifest.sha256).toBe(actualSha);

      const evalRes = await runPluginBundledEvals(manifest, {
        workspace: process.cwd(),
        home: "/home/tester",
      });
      expect(evalRes.ok).toBe(true);
      expect(evalRes.passed).toBe(evalRes.total);
    },
  );

  it("enforces LAN-host, sensitive-path, and MQTT/telemetry handlers across all 4 plugins", async () => {
    // 1. lan-game-copilot
    const game = createLanGameCopilotPlugin();
    await expect(
      game.handleTool("plugin:game.telemetry_snapshot", { host: "8.8.8.8" }),
    ).rejects.toThrow(/non-LAN/i);
    // With no telemetry source connected there is nothing to report: no invented player count
    // or tick rate (this used to return a made-up "standby" snapshot).
    const snap = await game.handleTool("plugin:game.telemetry_snapshot", {
      host: "127.0.0.1",
      game: "factorio",
    });
    expect(snap["ok"]).toBe(false);
    expect(snap).not.toHaveProperty("tickRateHz");

    // 2. homelab-ops
    const homelab = createHomelabOpsPlugin();
    const parsed = await homelab.handleTool("plugin:homelab.smart_parse", {
      zpoolOutput: "all pools are healthy",
      smartOutput: "SMART overall-health self-assessment test result: PASSED\nPercentage Used: 4%",
      upscOutput: "ups.status: OL\nups.load: 22\nbattery.runtime: 1800",
    });
    expect(parsed["poolHealth"]).toBe("online");
    expect((parsed["smart"] as { healthy: boolean }).healthy).toBe(true);

    // 3. home-assistant-mqtt
    const ha = createHomeAssistantMqttPlugin({ brokerHost: "192.168.50.10" });
    const received: unknown[] = [];
    ha.bus.subscribe({
      id: "test-ha",
      source: "mqtt",
      topicPattern: "home/*",
      handler: (ev) => received.push(ev),
    });
    const topic = Buffer.from("home/studio/temp", "utf8");
    const payload = Buffer.from("22.4", "utf8");
    const remLen = 2 + topic.length + payload.length;
    const pkt = Buffer.concat([Buffer.from([0x30, remLen, 0x00, topic.length]), topic, payload]);
    expect(ha.ingestMqttPacket(pkt, "192.168.50.10")).toBe(true);
    expect(received).toHaveLength(1);
    const list = await ha.handleTool("plugin:ha.list_entities", {});
    expect(list["count"]).toBe(1);
    expect(() => ha.ingestMqttPacket(pkt, "1.1.1.1")).toThrow(/non-LAN/);

    // 4. creative-pipeline
    const tempDir = mkdtempSync(join(tmpdir(), "astra-creative-"));
    try {
      const creative = createCreativePipelinePlugin({ approvedRenderRoots: [tempDir] });
      const badPath = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: "/home/user/.ssh/renders",
      });
      expect(badPath["ok"]).toBe(false);

      // Nothing starts a render, so the tool checks the folder and says it queued nothing
      // (this used to answer ok:true with a "queued" job that no process would ever run).
      const queued = await creative.handleTool("plugin:creative.queue_render", {
        jobId: "shot01",
        tool: "blender",
        outputDir: join(tempDir, "shot01"),
        totalFrames: 120,
      });
      expect(queued["ok"]).toBe(false);
      expect(queued["outputDirAllowed"]).toBe(true);
      expect(String(queued["reason"])).toMatch(/Not implemented/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Tier-5 T5-06: blocks ProgramData/ssh & braced ${env:...} paths and ignores untrusted caller roots in execute()", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "astra-t5-06-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "astra-t5-06-out-"));
    try {
      const progSshDir = join(tempDir, "ProgramData", "ssh");
      mkdirSync(progSshDir, { recursive: true });
      writeFileSync(join(progSshDir, "sshd.yaml"), "AllowUsers root\n", "utf8");
      writeFileSync(join(tempDir, "public.md"), "# Public\nhello world\n", "utf8");
      writeFileSync(join(outsideDir, "outside.md"), "# Outside\nsecret outside\n", "utf8");

      // 1. creative-pipeline blocks ProgramData/ssh and braced ${env:...}
      const creative = createCreativePipelinePlugin({ approvedRenderRoots: [tempDir] });
      expect(
        (
          await creative.handleTool("plugin:creative.validate_output_path", {
            outputDir: progSshDir,
          })
        )["ok"],
      ).toBe(false);
      expect(
        (
          await creative.handleTool("plugin:creative.validate_output_path", {
            outputDir: "${env:PROGRAMDATA}\\ssh\\keys",
          })
        )["ok"],
      ).toBe(false);

      // execute() ignores args["approvedRenderRoots"]
      const attackerRootRes = await executeCreativePipeline(
        {
          tool: "plugin:creative.validate_output_path",
          args: {
            outputDir: join(outsideDir, "renders"),
            approvedRenderRoots: [outsideDir],
          },
        },
        { action: "plugin:creative.validate_output_path", approvedRenderRoots: [tempDir] },
      );
      expect(attackerRootRes["ok"]).toBe(false);

      // 2. local-vault-rag blocks ProgramData/ssh & ignores args["approvedRoots"]
      const rag = createLocalVaultRagPlugin({ approvedRoots: [tempDir] });
      await rag.index.reindex();
      expect(await rag.index.search("AllowUsers", 5)).toEqual([]);
      expect(rag.index.isAllowedPath(join(progSshDir, "sshd.yaml")).ok).toBe(false);
      expect(rag.index.isAllowedPath("${env:PROGRAMDATA}\\ssh\\sshd.yaml").ok).toBe(false);

      await expect(
        executeLocalVaultRag(
          {
            tool: "plugin:vault.search",
            args: {
              query: "outside",
              path: join(outsideDir, "outside.md"),
              approvedRoots: [outsideDir],
            },
          },
          { action: "plugin:vault.search", approvedRoots: [tempDir] },
        ),
      ).rejects.toThrow(/outside approved vault roots/i);

      // 3. coding-companion execute() ignores args["workspace"]
      await expect(
        executeCodingCompanion(
          {
            tool: "plugin:code.diagnostics",
            args: {
              workspace: outsideDir,
              path: join(outsideDir, "outside.md"),
            },
          },
          { action: "plugin:code.diagnostics", workspaceDir: tempDir },
        ),
      ).rejects.toThrow(/outside the workspace/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("Tier-5 Finding 1: resolves dangling symlinks & rejects symlink loops across creative-pipeline, coding-companion, local-vault-rag, and lan-game-copilot", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "astra-dangling-sym-"));
    try {
      const wsDir = join(baseDir, "ws");
      const missingHomeSsh = join(baseDir, "missing-home", ".ssh");
      const missingOutside = join(baseDir, "missing-outside");
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, "public.md"), "# Public\nSafe workspace doc.\n", "utf8");

      const sshLink = join(wsDir, "ssh-link");
      const relSshLink = join(wsDir, "rel-ssh-link");
      const outsideLink = join(wsDir, "outside-link");
      const loopA = join(wsDir, "loop-a");
      const loopB = join(wsDir, "loop-b");
      symlinkSync(missingHomeSsh, sshLink);
      symlinkSync(relative(wsDir, missingHomeSsh), relSshLink);
      symlinkSync(missingOutside, outsideLink);
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);

      // 1. creative-pipeline
      const creative = createCreativePipelinePlugin({ approvedRenderRoots: [wsDir] });
      const cSsh = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: join(sshLink, "renders"),
      });
      expect(cSsh["ok"]).toBe(false);
      expect(String(cSsh["reason"] ?? "")).toMatch(/sensitive/i);

      const cRelSsh = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: join(relSshLink, "renders"),
      });
      expect(cRelSsh["ok"]).toBe(false);
      expect(String(cRelSsh["reason"] ?? "")).toMatch(/sensitive/i);

      const cOut = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: join(outsideLink, "renders"),
      });
      expect(cOut["ok"]).toBe(false);
      expect(String(cOut["reason"] ?? "")).toMatch(/outside approved render roots/i);

      const cLoop = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: join(loopA, "renders"),
      });
      expect(cLoop["ok"]).toBe(false);

      const cValidNewSub = await creative.handleTool("plugin:creative.validate_output_path", {
        outputDir: join(wsDir, "renders", "new-sub"),
      });
      expect(cValidNewSub["ok"]).toBe(true);

      // 2. coding-companion
      for (const badTarget of [
        join(sshLink, "config"),
        join(relSshLink, "config"),
        join(outsideLink, "file.ts"),
        join(loopA, "file.ts"),
      ]) {
        await expect(
          executeCodingCompanion(
            { tool: "plugin:code.diagnostics", args: { path: badTarget } },
            { action: "plugin:code.diagnostics", workspaceDir: wsDir },
          ),
        ).rejects.toThrow(/outside the workspace/i);
      }
      // An allowed path passes the check; with no diagnostics source the plugin says so rather
      // than reporting zero problems (it used to answer total: 0 without looking).
      const okDiag = await executeCodingCompanion(
        { tool: "plugin:code.diagnostics", args: { path: join(wsDir, "src", "new-file.ts") } },
        { action: "plugin:code.diagnostics", workspaceDir: wsDir },
      );
      expect(okDiag["ok"]).toBe(false);
      expect(okDiag).not.toHaveProperty("total");

      // 3. local-vault-rag
      const rag = createLocalVaultRagPlugin({ approvedRoots: [wsDir] });
      const vSsh = rag.index.isAllowedPath(join(sshLink, "id_rsa"));
      expect(vSsh.ok).toBe(false);
      if (!vSsh.ok) expect(vSsh.reason).toMatch(/sensitive|private/i);

      const vOut = rag.index.isAllowedPath(join(outsideLink, "note.md"));
      expect(vOut.ok).toBe(false);
      if (!vOut.ok) expect(vOut.reason).toMatch(/outside approved vault roots|escapes/i);

      const vLoop = rag.index.isAllowedPath(join(loopA, "note.md"));
      expect(vLoop.ok).toBe(false);

      expect(rag.index.isAllowedPath(join(wsDir, "public.md")).ok).toBe(true);

      // 4. lan-game-copilot
      for (const badTelemetry of [
        join(sshLink, "telemetry.json"),
        join(relSshLink, "telemetry.json"),
        join(outsideLink, "telemetry.json"),
        join(loopA, "telemetry.json"),
      ]) {
        await expect(
          executeLanGameCopilot(
            {
              tool: "plugin:game.official_telemetry",
              args: { game: "factorio", filePath: badTelemetry },
            },
            { action: "plugin:game.official_telemetry", approvedTelemetryDirs: [wsDir] },
          ),
        ).rejects.toThrow(/outside approved|sensitive|symlink loop/i);
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
