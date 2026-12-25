import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import {
  createTools,
  guarded,
  type ToolHost,
} from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  computeCostUsd,
  CostAuditLog,
  registerSafetySubsystem,
} from "../src/core/costAudit.ts";
import { assessDryRunCommandSafety, CausalDryRunner } from "../src/core/dryRun.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { HerStore } from "../src/core/store.ts";
import { DaemonIpcClient, resolveLocalIpcPrincipal } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { expectMode } from "./helpers/posixModes.ts";

let root: string;
let workspace: string;
let prevDataDir: string | undefined;

beforeEach(async () => {
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  root = await mkdtemp(join(tmpdir(), "aichan-audit-dry-"));
  workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];
  await rm(root, { recursive: true, force: true });
});

describe("CostAuditLog, Global Dry-Run Mode & Daemon Safety Subsystem (F6.5)", () => {
  it("computes cloud/local USD costs, maintains SHA-256 hash chain, detects tampering, and scrubs secrets", async () => {
    expect(computeCostUsd("anthropic", "claude-sonnet-4-5", 1000, 1000)).toBeCloseTo(0.018, 6);
    expect(computeCostUsd("openai", "gpt-4.1", 2000, 500)).toBeCloseTo(0.008, 6);
    expect(computeCostUsd("gemini", "gemini-2.5-flash", 1000, 1000)).toBeCloseTo(0.00075, 6);
    expect(computeCostUsd("local-llama", "qwen3.5-9b", 5000, 1000)).toBe(0);

    const logFile = join(root, "cost-audit.jsonl");
    const store = new HerStore(":memory:");
    const log = new CostAuditLog({ file: logFile, store });
    await log.load();

    const googleKey = "AIzaSyD1234567890abcdefghijklmnopqr";
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    const skKey = "sk-1234567890abcdef1234567890abcdef";
    const pem = "-----BEGIN PRIVATE KEY-----\nSECRETKEY\n-----END PRIVATE KEY-----";

    log.record({
      taskId: "task-cost",
      kind: "content_seen",
      sourceKind: "web",
      seenContentHash: "abc123",
      seenSummary: `Fetched ${googleKey} and ${awsKey}`,
      disclosedDataKinds: [],
      disclosedTargets: [],
    });

    log.record({
      taskId: "task-cost",
      kind: "model_call",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      locality: "remote-internet",
      disclosedDataKinds: ["web"],
      disclosedTargets: [`anthropic:claude-sonnet-4-5`, skKey, pem],
      inputTokens: 1000,
      outputTokens: 500,
      dryRun: false,
    });

    log.record({
      taskId: "task-cost",
      kind: "dry_run",
      sourceKind: TOOLS.writeFile,
      seenSummary: "Simulated write",
      dryRun: true,
    });

    await log.flush();
    await expectMode(logFile, 0o600);
    const rawJsonl = await readFile(logFile, "utf8");
    expect(rawJsonl).not.toContain(googleKey);
    expect(rawJsonl).not.toContain(awsKey);
    expect(rawJsonl).not.toContain(skKey);
    expect(rawJsonl).not.toContain("SECRETKEY");

    expect(log.verifyChain().ok).toBe(true);
    const summary = log.summarize({ taskId: "task-cost" });
    expect(summary.count).toBe(3);
    expect(summary.dryRunCount).toBe(1);
    expect(summary.totalCostUsd).toBeCloseTo(0.0105, 6);
    expect(summary.verified).toBe(true);

    // Tamper SQLite row directly and confirm verifyChain catches it
    // What an entry cost is in its `meta` (plain JSON here: this store has no key).
    store.run("UPDATE cost_audit SET meta = json_set(meta, '$.costUsd', 999) WHERE seq = 2");
    const tampered = log.verifyChain();
    expect(tampered.ok).toBe(false);
    expect(tampered.firstBrokenIndex).toBe(1);
    store.close();
  });

  it("enforces zero side effects across write_file, run_command, web, mcp, plugin, memory, and external tools in dryRun mode", async () => {
    const costAudit = new CostAuditLog({ file: join(root, "dry-audit.jsonl") });
    const dryRunner = new CausalDryRunner({
      exec: async () => ({ stdout: "ext4 /dev/sda1\n", stderr: "" }),
    });

    const targetFile = join(workspace, "will-not-exist.txt");
    const existingFile = join(workspace, "existing.txt");
    await writeFile(existingFile, "keep me untouched\n", "utf8");

    let webCalled = 0;
    let mcpCalled = 0;
    let pluginCalled = 0;
    let memorySaved = 0;
    let externalCalled = 0;
    let steps = 0;

    const host: ToolHost = {
      policy: () => ({
        workspace,
        home: root,
        taskId: "t-dry",
        findMachine: (name) => ({ name, host: `${name}.local`, user: "tester" }) as never,
        windows: async () => [
          { id: "w1", app: "firefox", title: "Browser", active: true, width: 800, height: 600 } as never,
        ],
      }),
      memory: {
        save: async () => {
          memorySaved += 1;
          throw new Error("should not run");
        },
        search: () => [],
      } as unknown as ToolHost["memory"],
      web: {
        search: async () => {
          webCalled += 1;
          return [];
        },
        read: async () => {
          webCalled += 1;
          return { url: "https://example.com", text: "hi", shortened: false };
        },
      },
      dryRun: true,
      dryRunner,
      recordAuditEvent: (ev) => {
        costAudit.record(ev);
      },
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      ask: async () => true,
      step: () => (steps += 1),
    };

    const tools = createTools(host);
    const writeFileTool = tools[TOOLS.writeFile];
    const runCommandTool = tools[TOOLS.runCommand];
    const webSearchTool = tools[TOOLS.webSearch];
    const readWebPageTool = tools[TOOLS.readWebPage];
    const rememberTool = tools[TOOLS.remember];
    if (!writeFileTool || !runCommandTool || !webSearchTool || !readWebPageTool || !rememberTool) {
      throw new Error("Expected core tools");
    }

    try {
      const writeOut = await writeFileTool.handler({
        path: targetFile,
        content: "dry content\n",
      });
      expect(writeOut).toContain("[DRY-RUN]");
      expect(existsSync(targetFile)).toBe(false);

      const cmdOut = await runCommandTool.handler({
        command: "echo mutated > existing.txt && touch new.txt",
        why: "test dry-run command",
      });
      expect(cmdOut).toContain("Dry-run");
      expect(await readFile(existingFile, "utf8")).toBe("keep me untouched\n");
      expect(existsSync(join(workspace, "new.txt"))).toBe(false);

      const searchOut = await webSearchTool.handler({ query: "hello" });
      const pageOut = await readWebPageTool.handler({ url: "https://example.com" });
      const memOut = await rememberTool.handler({ kind: "fact", text: "secret" });
      expect(searchOut).toContain("[DRY-RUN]");
      expect(pageOut).toContain("[DRY-RUN]");
      expect(memOut).toContain("[DRY-RUN]");

      const mcpTool = guarded(host, "mcp:mail.send_email", () => "mcp", async () => {
        mcpCalled += 1;
        return "sent";
      });
      const pluginTool = guarded(host, "plugin:demo:act", () => "plugin", async () => {
        pluginCalled += 1;
        return "acted";
      });
      const remoteTool = guarded(host, TOOLS.remote, () => "remote", async () => {
        externalCalled += 1;
        return "ran";
      });
      const phoneTool = guarded(host, TOOLS.phone, () => "phone", async () => {
        externalCalled += 1;
        return "sent";
      });
      const operateTool = guarded(host, TOOLS.operate, () => "operate", async () => {
        externalCalled += 1;
        return "clicked";
      });

      expect(await mcpTool({ to: "a@b.com" })).toContain("[DRY-RUN]");
      expect(await pluginTool({})).toContain("[DRY-RUN]");
      expect(await remoteTool({ action: "run", machine: "box", command: "ls" })).toContain("[DRY-RUN]");
      expect(await phoneTool({ action: "send_text", text: "hi" })).toContain("[DRY-RUN]");
      expect(
        await operateTool({ action: "press", window: "Browser", name: "Submit" }),
      ).toContain("[DRY-RUN]");

      expect(webCalled).toBe(0);
      expect(mcpCalled).toBe(0);
      expect(pluginCalled).toBe(0);
      expect(memorySaved).toBe(0);
      expect(externalCalled).toBe(0);

      const summary = costAudit.summarize({ dryRun: true });
      expect(summary.dryRunCount).toBe(10);
    } finally {
      await costAudit.flush();
    }
  });

  it("keeps Brain conversation history, archive, and learner clean during Brain dry-run turns", async () => {
    const dataDir = join(root, "brain-data");
    await mkdir(dataDir, { recursive: true });
    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dataDir, "memories.json"));
    await memory.load();
    const costAudit = new CostAuditLog({ file: join(dataDir, "cost.jsonl") });

    let archiveAdds = 0;
    let learnerRecords = 0;
    // The conversation an earlier launch saved; the engine holds nothing until it is read in.
    const historyFile = join(dataDir, "history.json");
    const earlier = JSON.stringify([{ type: "user", text: "earlier" }]);
    await writeFile(historyFile, earlier);
    const savedHistory: unknown[] = [];

    const mockEngine = {
      getHistory: () => [...savedHistory],
      setHistory: (items: unknown[]) => {
        savedHistory.length = 0;
        savedHistory.push(...items);
      },
      renew: () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      meter: () => null,
      countTokens: (t: string) => Math.ceil(t.length / 4),
      brainInfo: async () => ({ label: "claude-sonnet-4-5" }),
      routeSummary: () => ({
        activeTaskId: "task-brain-dry",
        binding: {
          taskId: "task-brain-dry",
          provider: "anthropic" as const,
          modelId: "claude-sonnet-4-5",
          pinnedAt: new Date().toISOString(),
        },
        offline: null,
      }),
      session: async () => ({
        prompt: async (_text: string, opts: { onTextChunk?: (d: string) => void }) => {
          savedHistory.push({ type: "user", text: "dry turn" });
          opts.onTextChunk?.("[[neutral]] Dry-run reply.");
          return "";
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      anchor: async () => undefined,
      wordBias: () => null,
      refresh: () => undefined,
      restingNow: () => undefined,
      hooks: () => null,
    } as unknown as LocalEngine;

    const env: EnvironmentFacts = {
      userName: "test",
      home: root,
      workspace,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    const brain = new Brain({
      config,
      memory,
      environment: env,
      engine: mockEngine,
      historyFile,
      costAudit,
      archive: { add: async () => { archiveAdds += 1; } } as unknown as Brain["deps" & never],
      learner: {
        busy: () => undefined,
        rest: () => undefined,
        record: () => {
          learnerRecords += 1;
        },
        dispose: async () => undefined,
      } as unknown as Brain["deps" & never],
      emit: () => undefined,
    });

    brain.setDryRunMode(true);
    expect(brain.isDryRunMode()).toBe(true);
    brain.send("simulate this", { taskId: "task-brain-dry" });
    await brain.whenIdle();

    expect(archiveAdds).toBe(0);
    expect(learnerRecords).toBe(0);
    expect(savedHistory).toEqual([{ type: "user", text: "earlier" }]);
    expect(await readFile(historyFile, "utf8")).toBe(earlier);
    const entries = costAudit.query({ taskId: "task-brain-dry" });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.dryRun).toBe(true);
    expect(entries[0]?.provider).toBe("anthropic");
    expect(entries[0]?.costUsd).toBeGreaterThan(0);

    await costAudit.flush();
    await brain.dispose();
  });

  it("exposes safety.grant, safety.revoke, safety.setDryRun, safety.audit, and safety.undo over live AstraDaemon IPC", async () => {
    const dataDir = join(root, "daemon-data");
    await mkdir(dataDir, { recursive: true });
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
    const sockPath = join(dataDir, "safety.sock");
    const tokenFile = join(dataDir, "safety.token");

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
    });

    const handle = registerSafetySubsystem(daemon);
    await daemon.start();

    const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
    try {
      // 1. Grant + revoke (bound to authenticated IPC principal; spoofing params.principal is rejected)
      await expect(
        client.call("safety.grant", {
          taskId: "rpc-task",
          principal: "forged-other-principal",
          tools: [TOOLS.writeFile],
          pathGlobs: [join(workspace, "**")],
        }),
      ).rejects.toThrow(/principal/i);

      const granted = await client.call<{
        ok: boolean;
        grant: { grantId: string; taskId: string; principal?: string };
      }>("safety.grant", {
        taskId: "rpc-task",
        tools: [TOOLS.writeFile],
        pathGlobs: [join(workspace, "**")],
        ttlMs: 60_000,
        maxInvocations: 3,
      });
      expect(granted.ok).toBe(true);
      expect(granted.grant.principal).toMatch(/^ipc:(?:uid|sid):/);
      expect(handle.grantStore.listActive("rpc-task")).toHaveLength(1);
      // Different principal cannot revoke this IPC grant
      expect(handle.grantStore.revokeGrant(granted.grant.grantId, "mcp:other")).toBe(false);

      const revoked = await client.call<{ ok: boolean; revoked: boolean }>("safety.revoke", {
        grantId: granted.grant.grantId,
      });
      expect(revoked).toEqual({ ok: true, revoked: true });
      expect(handle.grantStore.listActive("rpc-task")).toHaveLength(0);

      // Brain principal matches DaemonIpcServer.getPrincipal() and resolveLocalIpcPrincipal()
      expect(daemon.getBrain()?.getPrincipal()).toBe(daemon.getIpcServer()?.getPrincipal());
      expect(daemon.getBrain()?.getPrincipal()).toBe(resolveLocalIpcPrincipal());

      // safety.revoke fails closed when ctx.principal is missing
      const revokeHandler = daemon.getRegisteredRpcHandler("safety.revoke");
      expect(revokeHandler).toBeDefined();
      expect(() =>
        revokeHandler?.({ grantId: granted.grant.grantId }, { emitEvent: () => undefined }),
      ).toThrow(/principal/i);

      // 2. DryRun toggle
      const dryOn = await client.call<{ ok: boolean; dryRun: boolean }>("safety.setDryRun", {
        enabled: true,
      });
      expect(dryOn).toEqual({ ok: true, dryRun: true });
      expect(daemon.getBrain()?.isDryRunMode()).toBe(true);

      const dryOff = await client.call<{ ok: boolean; dryRun: boolean }>("safety.setDryRun", {
        enabled: false,
      });
      expect(dryOff).toEqual({ ok: true, dryRun: false });

      // 3. Snapshot + undo via RPC
      const targetFile = join(workspace, "undo-via-rpc.txt");
      await writeFile(targetFile, "before rpc", "utf8");
      if (!handle.snapshotUndo || !handle.costAudit) {
        throw new Error("Expected snapshotUndo and costAudit to be initialized");
      }
      const snap = await handle.snapshotUndo.capturePreChange({
        tool: TOOLS.writeFile,
        paths: [targetFile],
        workspace,
        reason: "rpc-test",
      });
      await writeFile(targetFile, "after rpc", "utf8");
      await handle.snapshotUndo.recordPostChange(snap.snapshotId);

      const undoRes = await client.call<{
        ok: boolean;
        restoredPaths: string[];
        message: string;
      }>("safety.undo", { snapshotId: snap.snapshotId });
      expect(undoRes.ok).toBe(true);
      expect(undoRes.message).toBe("Undone. One file is as before.");
      expect(undoRes.restoredPaths).toContain(targetFile);
      expect(await readFile(targetFile, "utf8")).toBe("before rpc");
      expect(await client.call("safety.undo", { snapshotId: snap.snapshotId })).toMatchObject({
        ok: false,
        restoredPaths: [],
        message: "Nothing was undone: it had been undone before.",
      });

      // 4. Audit RPC
      handle.costAudit.record({
        taskId: "rpc-task",
        kind: "model_call",
        provider: "openai",
        modelId: "gpt-4.1",
        inputTokens: 500,
        outputTokens: 200,
      });
      const auditRes = await client.call<{
        ok: boolean;
        entries: unknown[];
        summary: { count: number; totalCostUsd: number };
        chain: { ok: boolean };
      }>("safety.audit", { taskId: "rpc-task" });
      expect(auditRes.ok).toBe(true);
      expect(auditRes.entries).toHaveLength(1);
      expect(auditRes.summary.totalCostUsd).toBeGreaterThan(0);
      expect(auditRes.chain.ok).toBe(true);

      // 5. Relative pathGlobs in safety.grant resolve against daemon workspaceDir (not process.cwd())
      const relGranted = await client.call<{
        ok: boolean;
        grant: { grantId: string; pathGlobs?: string[] };
      }>("safety.grant", {
        taskId: "rel-glob-task",
        tools: [TOOLS.writeFile],
        pathGlobs: ["notes/**"],
      });
      expect(relGranted.ok).toBe(true);
      const daemonWs = daemon.getBrain() ? handle.grantStore.listActive("rel-glob-task")[0] : undefined;
      expect(daemonWs?.pathGlobs?.[0]).toContain("/notes/**");
      expect(daemonWs?.pathGlobs?.[0]).not.toContain(process.cwd());

      // 6. Query limit guards against NaN / Infinity
      expect(handle.costAudit.query({ limit: Number.NaN })).toHaveLength(1);
      expect(handle.costAudit.query({ limit: Number.POSITIVE_INFINITY })).toHaveLength(1);
      const actionLog = new ActionLog(join(root, "limit-actions.jsonl"));
      actionLog.add({
        at: new Date().toISOString(),
        tool: "read_file",
        detail: "a.txt",
        outcome: "done",
        asked: false,
        by: "her",
      });
      expect(actionLog.query({ limit: Number.NaN })).toHaveLength(1);
    } finally {
      await client.close();
      await daemon.stop();
    }
  });

  it("aligns AstraDaemon Brain and DaemonIpcServer principals for Windows SID principals", async () => {
    const dataDir = join(root, "daemon-win-principal");
    await mkdir(dataDir, { recursive: true });
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
    const sockPath = join(dataDir, "win-principal.sock");
    const tokenFile = join(dataDir, "win-principal.token");
    const winSidPrincipal = resolveLocalIpcPrincipal({
      platform: "win32",
      winUserSid: "S-1-5-21-123456789-987654321-111111-1001",
    });
    expect(winSidPrincipal).toBe("ipc:sid:S-1-5-21-123456789-987654321-111111-1001");

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      socketPath: sockPath,
      tokenFile,
      principal: winSidPrincipal,
      skipBackgroundTimers: true,
    });
    const handle = registerSafetySubsystem(daemon);
    await daemon.start();
    const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
    try {
      expect(daemon.getBrain()?.getPrincipal()).toBe(winSidPrincipal);
      expect(daemon.getIpcServer()?.getPrincipal()).toBe(winSidPrincipal);
      const granted = await client.call<{
        ok: boolean;
        grant: { grantId: string; principal?: string };
      }>("safety.grant", {
        taskId: "win-sid-task",
        tools: [TOOLS.writeFile],
        pathGlobs: [join(daemon.getWorkspaceDir(), "**")],
      });
      expect(granted.grant.principal).toBe(winSidPrincipal);
      const matched = handle.grantStore.match({
        taskId: "win-sid-task",
        principal: daemon.getBrain()?.getPrincipal(),
        toolName: TOOLS.writeFile,
        paths: [join(daemon.getWorkspaceDir(), "note.txt")],
        workspace: daemon.getWorkspaceDir(),
      });
      expect(matched?.grantId).toBe(granted.grant.grantId);
    } finally {
      await client.close();
      await daemon.stop();
    }
  });

  it("blocks host/network escapes in global dryRunMode and fails closed when bwrap isolation is unavailable", async () => {
    const absInsideFile = join(workspace, "abs-inside.txt");
    const outsideVictim = join(root, "outside-victim.txt");
    const outsidePreExisting = join(root, "outside-keep.txt");
    await writeFile(outsidePreExisting, "must-remain", "utf8");

    // 1. assessDryRunCommandSafety validates strict read-only allowlist, containment & rejects mutating/egress/unlisted commands
    expect((await assessDryRunCommandSafety("echo hi > sub/out.txt", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("sed -i 's/a/b/' config.txt", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("sed -e 's/a/b/' config.txt", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety(`touch ${outsideVictim}`, workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("cat ../secret.txt", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("cat ~other/secret", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("curl https://evil.example", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("'curl' https://evil.example", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("/usr/bin/curl https://evil.example", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety("c\\url https://evil.example", workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety('bash -c "touch /tmp/x"', workspace, root)).safe).toBe(false);
    expect((await assessDryRunCommandSafety('python3 -c "print(1)"', workspace, root)).safe).toBe(false);

    // 2. Global dryRunMode run_command with CausalDryRunner leaves zero host mutations even on absolute/outside/network commands
    let steps = 0;
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      dryRun: true,
      dryRunner: new CausalDryRunner({ home: root }),
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      ask: async () => true,
      step: () => (steps += 1),
    };
    const tools = createTools(host);
    const runCmd = tools[TOOLS.runCommand];
    if (!runCmd) throw new Error("Expected run_command tool");

    for (const cmd of [
      `echo inside > ${absInsideFile}`,
      `touch ${outsideVictim}`,
      `rm -f ${outsidePreExisting}`,
      "curl https://evil.example",
      `bash -c "touch ${outsideVictim}"`,
    ]) {
      const out = await runCmd.handler({ command: cmd, why: "test dry isolation" });
      expect(out).toContain("Dry-run");
    }
    expect(existsSync(absInsideFile)).toBe(false);
    expect(existsSync(outsideVictim)).toBe(false);
    expect(await readFile(outsidePreExisting, "utf8")).toBe("must-remain");

    // 3. When bwrap probe returns false and isolatedOnly is true, CausalDryRunner NEVER invokes runShell / bash
    let shellCalled = 0;
    const noBwrapRunner = new CausalDryRunner({
      home: root,
      probeBwrap: async () => false,
    });
    const noBwrapSim = await noBwrapRunner.dryRunSingleCommand(
      "echo should-not-run > local.txt",
      workspace,
      "No bwrap test",
      { isolatedOnly: true },
    );
    expect(noBwrapSim.summary).toContain("Dry-run (shell, non-executing)");
    expect(existsSync(join(workspace, "local.txt"))).toBe(false);

    const mockUnsafeRunner = new CausalDryRunner({
      home: root,
      runShell: async () => {
        shellCalled += 1;
        return { exitCode: 0, output: "ran", timedOut: false };
      },
    });
    const unsafeSim = await mockUnsafeRunner.dryRunSingleCommand(
      "curl https://evil.example",
      workspace,
      "Unsafe blocked before shell",
      { isolatedOnly: true },
    );
    expect(unsafeSim.summary).toContain("Dry-run (shell, non-executing)");
    expect(shellCalled).toBe(0);

    // 4. Defense-in-depth: POSIX dot-source `.` and wrapper flags with separate value args (`env -u`, `timeout -s`, `nice -n`)
    for (const unsafeCmd of [
      ". ./script.sh",
      "env -u FOO curl -V",
      "env -u FOO bash -c id",
      "env -i curl evil.example",
      "env -i nc evil.example 4444",
      'env -i bash -c "echo pwn" dummy',
      "env -0 curl evil.example",
      "env -iu PATH curl evil.example",
      "stdbuf -i 0 curl evil.example",
      "env -S 'bash -c id'",
      "env --chdir=/tmp ls",
      "timeout 5 curl evil.example",
      "timeout -s KILL 5 nc 1.2.3.4 80",
      "nice -n 10 python3 app.py",
    ]) {
      expect((await assessDryRunCommandSafety(unsafeCmd, workspace, root)).safe, unsafeCmd).toBe(
        false,
      );
    }

    // 5. env -i curl and clustered env -iC/-iS/-0S/-iu/-S flags must NEVER invoke runShell under isolatedOnly: true
    for (const clusteredUnsafe of [
      "env -iC/tmp ls",
      "env -iC /tmp ls",
      'env -iS"curl evil.example" ls',
      'env -0S"curl evil.example" ls',
      "env -iuFOO -C/tmp ls",
      'env -i -S "rm -rf /"',
      "env --chdir /tmp ls",
    ]) {
      expect(
        (await assessDryRunCommandSafety(clusteredUnsafe, workspace, root)).safe,
        clusteredUnsafe,
      ).toBe(false);
    }

    // Value-consuming `-u` stops flag-letter scanning so `-iuPATH` / `-uS` do not false-positive
    expect((await assessDryRunCommandSafety("env -iuPATH ls", workspace, root)).safe).toBe(true);
    expect((await assessDryRunCommandSafety("env -uS ls", workspace, root)).safe).toBe(true);

    let envIShellCalled = 0;
    const envIRunner = new CausalDryRunner({
      home: root,
      runShell: async () => {
        envIShellCalled += 1;
        return { exitCode: 0, output: "ran", timedOut: false };
      },
    });
    for (const blockedCmd of [
      "env -i curl evil.example",
      "env -iC/tmp ls",
      'env -iS"curl evil.example" ls',
      'env -0S"curl evil.example" ls',
      "env -iuFOO -C/tmp ls",
      'env -i -S "rm -rf /"',
      "env -a fake curl evil.example",
      "env -ia fake curl evil.example",
      "env -afoo curl evil.example",
      'env -a fake bash -c "id"',
      "env --a fake curl evil.example",
      "env --c=/tmp ls",
      'env --s="curl evil.example" ls',
      'env --s "rm -rf /" ls',
      'env --sp="curl evil.example" ls',
      'env --split="curl evil.example" ls',
      "env --argv0=fake ls",
      "env --env0-from=/etc/passwd ls",
      "env --block-signal=INT ls",
      "env -x ls",
      "env -a",
      "timeout --s=KILL 5 ls",
      "nice --adj=10 ls",
      "stdbuf --o=L ls",
      "ionice --c=3 ls",
      "ionice -t curl evil.example",
      "ionice -t bash script.sh",
      "ionice -t python3 app.py",
      "ionice -t git fetch origin",
      "ionice -tc 3 curl evil.example",
      "ionice -tc3 curl evil.example",
      "ionice -t -c 3 curl evil.example",
      'ionice -t -c 3 bash -c "id"',
      "ionice -t -n 7 curl evil.example",
      "ionice -x ls",
      "ionice -c",
      "timeout infinity curl evil.example",
      "timeout inf curl evil.example",
      "timeout +5 curl evil.example",
      "timeout 0x10 curl evil.example",
      "timeout 1e1 curl evil.example",
      "timeout .5 curl evil.example",
      'timeout -k 5s infinity bash -c "id"',
      "timeout bogus curl evil.example",
      "timeout",
      "timeout -- 5 curl evil.example",
      "timeout -x 5 ls",
      "nice -x ls",
      "nice -10 curl evil.example",
      "stdbuf -x ls",
      "stdbuf -i",
      "command -x ls",
      "command -p curl evil.example",
      "nohup -x ls",
      "nohup --foo ls",
      "nohup -- curl evil.example",
      "env - curl evil.example",
      "env -- FOO=bar curl evil.example",
      "timeout +inf env -iS'rm -rf /tmp/pwn'",
      "timeout +inf curl evil.example",
      "timeout +infinity curl evil.example",
      "timeout -inf curl evil.example",
      "timeout infs curl evil.example",
      "timeout 0x.8 curl evil.example",
      "timeout 0x1. curl evil.example",
      'timeout " 5" curl evil.example',
      "env --e /dev/null echo ok",
      "env --env0-from /dev/null echo ok",
      // Iteration 8/9 unlisted wrappers, interpreters, env injection, binary spoofing, dangerous flags & redirections
      "setsid curl evil.example",
      "setsid bash -c 'curl evil.example'",
      "setsid -w env -iS'rm -rf /tmp/pwn'",
      "time bash -c 'curl evil.example'",
      "time env -iS'rm -rf /tmp/pwn'",
      "taskset -c 0 env -iS'rm -rf /tmp/pwn'",
      "taskset 0x1 bash -c 'curl evil.example'",
      "chrt -o 0 bash -c 'curl evil.example'",
      "flock lck bash -c 'curl evil.example'",
      "unshare -r bash -c 'curl evil.example'",
      "nsenter -t 1 -m ls",
      "awk 'BEGIN{system(\"id\")}'",
      "gawk 'BEGIN{system(\"id\")}'",
      "python3.12 -c 'print(1)'",
      "perl5 -e 'system(\"id\")'",
      "LD_PRELOAD=/tmp/evil.so ls",
      "PATH=/tmp/evil ls",
      "GIT_PAGER='sh -c id' git log",
      "env PATH=/tmp/evil ls",
      "./ls",
      "sub/echo ok",
      "/tmp/evil/cat config.txt",
      "cat .env",
      "cat id_rsa",
      "cat secrets.json",
      "ionice -p 1 ls",
      "ionice -P 1 ls",
      "ionice -u 0 ls",
      "find . -delete",
      "find . -fprintf out.txt '%p\\n'",
      "find . -exec ls {} ;",
      "sort -o out.txt config.txt",
      "sort --compress-program=sh config.txt",
      "uniq input.txt output.txt",
      "git -c core.fsmonitor=id status",
      "git --git-dir=/etc status",
      "git diff --output=/tmp/x",
      "git diff --ext-diff",
      "git branch evil-branch",
      "git tag v1.0",
      "rg --pre id foo",
      "rg --pre-glob '*.txt' foo",
      "rg --hostname-bin id foo",
      "tail -f config.txt",
      "printf -v foo bar",
      "echo hi &>2",
      "echo hi >/dev/stdout",
      "ls # comment",
      "ls &",
      "ls &&",
      // Iteration 10: uniq '-' operand, git branch modifiers, attached short flags
      "uniq - out.txt",
      "echo hi | uniq - out.txt",
      "uniq config.txt -",
      "git branch -v evil_b",
      "git branch -vv evil_b",
      "git branch --verbose evil_b",
      "git branch -a evil_b",
      "git branch --all evil_b",
      "git branch -r evil_b",
      "git branch --show-current evil_b",
      "git grep -f/etc/passwd",
      "git grep -f../outside/secret.txt",
      "git grep -if/etc/passwd",
      "git diff -O/etc/passwd",
      "git show -O/etc/passwd",
      "git log -O/etc/passwd",
      "git blame -S/etc/passwd a.txt",
      "git blame -S /etc/passwd a.txt",
      "sort -oout.txt config.txt",
      "grep -f/etc/passwd config.txt",
      "rg -f/etc/passwd config.txt",
      "file -f/etc/passwd",
      // Iteration 11: git grep clustered -Gf/-nf/-Wf/-if and git blame clustered -[bnlw]S
      "git grep -Gf/etc/passwd",
      "git grep -nf/etc/passwd",
      "git grep -Wf/etc/passwd",
      "git grep -if/etc/passwd",
      "git blame -bS/etc/passwd a.txt",
      "git blame -nS/etc/passwd a.txt",
      "git blame -lS/etc/passwd a.txt",
      "git blame -wS/etc/passwd a.txt",
      // Iteration 12: git grep numeric-prefixed -f/-O clusters & subcommand-scoped flag arg skips
      'git grep -1O"echo PWNED_VIA_O" hello',
      "git grep -1f/etc/passwd",
      "git grep -n1f/etc/passwd",
      "git grep -Ef/etc/passwd",
      "git grep -iOf/etc/passwd",
      "git diff --no-index -C /etc/passwd a.txt",
      "git diff --no-index -M /etc/passwd a.txt",
      "git diff --no-index -B /etc/passwd a.txt",
      "git grep -e root -n /etc/passwd",
      "git grep --no-index -e root -L /etc/passwd",
      "git blame -n /etc/passwd",
      "git log -n /etc/passwd",
      "git log -L 1,5:/etc/passwd",
      "git log -L1,5:/etc/passwd",
      "git blame -L /etc/passwd",
      "git tag -l --format /etc/passwd",
    ]) {
      expect(
        (await assessDryRunCommandSafety(blockedCmd, workspace, root)).safe,
        blockedCmd,
      ).toBe(false);
      const envISim = await envIRunner.dryRunSingleCommand(
        blockedCmd,
        workspace,
        "env wrapper blocked before shell",
        { isolatedOnly: true },
      );
      expect(envISim.summary, blockedCmd).toContain("Dry-run (shell, non-executing)");
    }
    expect(envIShellCalled).toBe(0);

    // Symlink escape & privateDirs enforcement in assessDryRunCommandSafety
    await writeFile(join(root, "outside-secret.txt"), "secret", "utf8");
    await symlink(join(root, "outside-secret.txt"), join(workspace, "link-secret.txt"));
    expect((await assessDryRunCommandSafety("cat link-secret.txt", workspace, root)).safe).toBe(false);

    const privateSub = join(workspace, "vault");
    await mkdir(privateSub, { recursive: true });
    expect(
      (
        await assessDryRunCommandSafety("cat vault/notes.txt", workspace, root, {
          privateDirs: [privateSub],
        })
      ).safe,
    ).toBe(false);

    // Positive controls for safe env / wrapper flags & strict read-only commands
    await mkdir(join(workspace, "sub"), { recursive: true });
    // Read otherwise by cmd.exe, where her commands run on Windows, and so refused there: a
    // program expands `*` itself, quoted or not (and `find` is Windows' find.exe), cmd.exe hands
    // a `'` on as written, `/dev/null` is a file at the top of the drive and `/bin` a folder there
    // (see tests/dryRunReadsLikeCmd.test.ts).
    const safeOnlyOffWindows = new Set([
      "find . -maxdepth 2 -name '*.txt'",
      "git branch --list 'feat*'",
      "ls 2>/dev/null",
      "/bin/ls",
    ]);
    for (const safeCmd of [
      "env -iuPATH ls",
      "env -uS ls",
      "env -i -u S ls",
      "env -a myname echo ok",
      "env --ignore-environment --unset=FOO ls",
      "timeout --signal=TERM 5 ls",
      "ionice -t -c 3 echo ok",
      "timeout infinity echo ok",
      "timeout +inf echo ok",
      "timeout +infinity echo ok",
      "timeout infs echo ok",
      "timeout 0x.8 echo ok",
      "timeout 0x1. echo ok",
      'timeout " 5" echo ok',
      "timeout 5 ls",
      "nice -n 10 ls",
      "nice -10 ls",
      "stdbuf -i 0 -o L echo ok",
      "command -p ls",
      "nohup ls",
      "echo hi",
      "git status",
      "git log -n 5 --oneline",
      "git diff HEAD~1",
      "git -C sub status",
      "cat config.txt",
      "head -n 5 config.txt",
      "find . -maxdepth 2 -name '*.txt'",
      "sort -u config.txt",
      "uniq -c config.txt",
      "uniq -",
      "git branch",
      "git branch -v",
      "git branch -vv",
      "git branch -a",
      "git branch -a -v",
      "git branch --list",
      "git branch --show-current",
      "git branch --list 'feat*'",
      "git log -Sfoo",
      "git log -Gfoo",
      "git diff -Sfoo",
      "git diff -U3",
      "git log -n 5",
      "git grep -C 1 foo",
      "git grep -efoo",
      "git grep -1efoo",
      "git grep -eoutput",
      "grep -rn todo .",
      "rg -n todo .",
      "ls 2>/dev/null",
      "/bin/ls",
    ]) {
      const safeHere = process.platform !== "win32" || !safeOnlyOffWindows.has(safeCmd);
      expect((await assessDryRunCommandSafety(safeCmd, workspace, root)).safe, safeCmd).toBe(
        safeHere,
      );
    }
  });
});
