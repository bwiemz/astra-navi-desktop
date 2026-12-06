import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfDistillationOrchestrator, type LoraTrainSpec } from "../src/core/distill.ts";
import { createMcpServer } from "../src/core/mcpServer.ts";
import type { RoutineWatch } from "../src/core/routines.ts";
import type { CompiledSkill } from "../src/core/skillCompiler.ts";
import type { SftExample } from "../src/core/trainingExport.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../src/daemon/runtime.ts";
import {
  auditHerDb,
  findCanaries,
  listFiles,
  makeRig,
  notAnEnvelope,
  PROBE,
  rpc,
  scriptModel,
  textNeedles,
  type Rig,
} from "./helpers/zpDataDir.ts";
import { modeWhereKept } from "./helpers/posixModes.ts";

/**
 * The writers the whole-folder exercise (`zeroPlaintextDataDir.test.ts`) does not reach, each
 * driven through its real path: what each writes under the data folder must be a sealed
 * envelope (or her.db, whose every column is audited), and no canary may be found in any
 * byte there. And the self-distillation pass, which keeps her conversations readable for its
 * trainer, keeps them out of the data folder and only for as long as the trainer reads them.
 */

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (closers.length > 0) await Promise.resolve(closers.pop()?.()).catch(() => undefined);
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function boot(rig: Rig, extra: AstraDaemonOptions = {}): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
    fetchImpl: () => Promise.reject(new Error("no network in this test")),
    ...extra,
  });
  closers.push(() => daemon.stop());
  return daemon;
}

/** Each file under the data folder, with a digest of its bytes. */
function snapshot(dataDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of listFiles(dataDir)) {
    const full = join(dataDir, rel);
    if (!statSync(full).isFile()) continue;
    out.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex"));
  }
  return out;
}

const HER_DB = /^(?:.*\/)?her\.db(?:-wal|-shm)?$/;

/**
 * Every file new or changed under the data folder since `before` that is not a sealed
 * envelope, as "file: why" (her.db and its side files are audited column by column instead).
 */
function readableSince(dataDir: string, before: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [rel, digest] of snapshot(dataDir)) {
    if (before.get(rel) === digest || HER_DB.test(rel)) continue;
    const why = notAnEnvelope(readFileSync(join(dataDir, rel)));
    if (why) problems.push(`${rel}: ${why}`);
  }
  return problems;
}

describe("writers the whole-folder exercise does not reach keep what they write sealed", () => {
  it("a compiled skill proposed through her daemon is kept in compiled-skills.enc, sealed", async () => {
    const rig = await makeRig("astra-zp-unreached-skills-", dirs);
    const daemon = boot(rig);
    await daemon.start();
    const before = snapshot(rig.dataDir);
    const at = new Date().toISOString();
    const skill: CompiledSkill = {
      id: "skill-zp-unreached",
      name: "CanaryZpCompiledSkillName",
      slug: "zp-unreached",
      description: "CanaryZpCompiledSkillDescription lists a folder.",
      params: [],
      steps: [
        {
          tool: "list_files",
          argsTemplate: { path: "~/CanaryZpCompiledSkillPath" },
          capability: "fs.read",
        },
      ],
      requiredCapabilities: ["fs.read"],
      status: "proposed",
      verifiedRuns: 0,
      createdAt: at,
      updatedAt: at,
      ratifiedAt: null,
      driftReason: null,
      sayings: ["CanaryZpCompiledSkillSaying"],
    };
    await daemon.getCompiledSkills()?.propose(skill, { ownerConfirmed: true });

    expect(notAnEnvelope(readFileSync(join(rig.dataDir, "compiled-skills.enc")))).toBeNull();
    expect(existsSync(join(rig.dataDir, "compiled-skills.json"))).toBe(false);
    expect(readableSince(rig.dataDir, before)).toEqual([]);
    const needles = textNeedles([
      "CanaryZpCompiledSkillName",
      "CanaryZpCompiledSkillDescription",
      "CanaryZpCompiledSkillPath",
      "CanaryZpCompiledSkillSaying",
    ]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    expect(daemon.getCompiledSkills()?.get("skill-zp-unreached")?.name).toBe(
      "CanaryZpCompiledSkillName",
    );
  }, 120_000);

  it("traces and training examples kept while keepTraces is on are written, and sealed", async () => {
    const rig = await makeRig("astra-zp-unreached-traces-", dirs);
    const daemon = boot(rig);
    await daemon.start();
    const brain = daemon.getBrain();
    const recall = daemon.getRecall();
    if (!brain || !recall) throw new Error("The daemon did not start her Brain.");
    (recall.embedder as { embed: (texts: readonly string[]) => Promise<Float32Array[]> }).embed = (
      texts,
    ) => Promise.resolve(texts.map(() => Float32Array.from([0.25, -0.5, 0.75, -1])));
    await daemon.getConfigStore().update({ keepTraces: true });
    const before = snapshot(rig.dataDir);

    // A turn with a tool call that is done: one the training sink keeps as an example.
    const script = scriptModel(daemon);
    script.onPrompt = async ({ functions }) => {
      await functions["calculate"]?.handler({ expression: "6 * 7" });
      return "Of course, CanaryZpTraceReplyLynx.";
    };
    expect(brain.send("Tell me about CanaryZpTraceSaidMarten please.")).toBe(true);
    await brain.whenIdle();
    await daemon.getTraceFile().whenWritten();
    await daemon.getTrainingSink().whenWritten();

    // Really written: they come back from what is on disk.
    const traces = await daemon.getTraceFile().readAll();
    expect(traces.map((trace) => trace.said)).toContain(
      "Tell me about CanaryZpTraceSaidMarten please.",
    );
    const sft: SftExample[] = await daemon.getTrainingSink().readSft();
    expect(sft.some((example) => example.text.includes("CanaryZpTraceSaidMarten"))).toBe(true);
    const written = listFiles(rig.dataDir).filter(
      (rel) => rel.startsWith("traces") || rel.startsWith("training-"),
    );
    expect(written.some((rel) => rel.startsWith("traces"))).toBe(true);
    expect(written.some((rel) => rel.startsWith("training-sft"))).toBe(true);

    expect(readableSince(rig.dataDir, before)).toEqual([]);
    const needles = textNeedles(["CanaryZpTraceSaidMarten", "CanaryZpTraceReplyLynx"]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    await daemon.stop();
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
  }, 120_000);

  it("the writers on her timers, driven by hand: dreaming, the screen timeline, routines and a raised alert", async () => {
    const rig = await makeRig("astra-zp-unreached-timers-", dirs);
    const daemon = boot(rig, {
      dreamingProbe: () =>
        Promise.resolve({
          enabled: true,
          localOnly: true,
          inferenceLocalityLeavesMachine: false,
          userAway: true,
          gameActive: false,
          onAcPower: true,
          gpuTempC: 40,
          vramYielded: false,
          vramFreeBytes: 12_000_000_000,
          vramTotalBytes: 16_000_000_000,
          gpuBusyPercent: 5,
          idleMinutes: 30,
          conversationActive: false,
        }),
      activeWindowProbe: () =>
        Promise.resolve({ app: "CanaryZpScreenAppIbis", title: "CanaryZpScreenTitleKudu" }),
    });
    await daemon.start();
    const memory = daemon.getMemoryStore();
    const initiative = daemon.getInitiative();
    const timeline = daemon.getScreenTimeline();
    if (!memory || !initiative || !timeline) throw new Error("The daemon did not start them.");
    await memory.save({ kind: "fact", text: "CanaryZpDreamFactHeron keeps bees." });
    await memory.save({ kind: "fact", text: "CanaryZpDreamFactHeron keeps bees!" });
    await rpc(daemon, "dreaming.setEnabled", { enabled: true });
    await rpc(daemon, "connectors.enable", {
      kind: "screen_timeline",
      scopePromptConfirmed: true,
    });
    const before = snapshot(rig.dataDir);

    // The idle dreaming pass (its timer runs it every ten minutes).
    const dreamed = await daemon.runDreamingNow();
    expect(dreamed.ran).toBe(true);
    // The screen timeline (its timer looks every fifteen seconds): kept in memory only.
    expect(await timeline.observeOnce()).toBe("recorded");
    expect(timeline.entries().map((entry) => entry.title)).toEqual(["CanaryZpScreenTitleKudu"]);
    // A routine noticed and offered (the Learner's pass notes them).
    const routines = (daemon as unknown as { routines: RoutineWatch }).routines;
    for (const day of [1, 2, 3]) {
      await routines.note("zp-routine", "CanaryZpRoutineTitleOryx", `2026-11-0${day}T09:00:00Z`);
    }
    await routines.markOffered("zp-routine");
    // An alert raised by the ship-status watch (its timer looks every few minutes): what was
    // told is written down in her settings so it is not raised again after a restart. Marked
    // as asked for, so that her attention arbiter, which may keep one for a digest, lets it
    // through now: what is written down is the same.
    const config = daemon.getConfigStore();
    initiative.raise({
      kind: "alert",
      requested: true,
      key: "disk:CanaryZpAlertKeyPika",
      text: "Noticed a problem: CanaryZpAlertTextQuoll is nearly full.",
    });
    await vi.waitFor(
      () => expect(Object.keys(config.value.alertsRaised)).toContain("disk:CanaryZpAlertKeyPika"),
      { timeout: 20_000 },
    );
    await config.update({});

    expect(readableSince(rig.dataDir, before)).toEqual([]);
    const needles = textNeedles([
      "CanaryZpDreamFactHeron",
      "CanaryZpScreenAppIbis",
      "CanaryZpScreenTitleKudu",
      "CanaryZpRoutineTitleOryx",
      "CanaryZpAlertKeyPika",
      "CanaryZpAlertTextQuoll",
    ]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    await daemon.stop();
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);
  }, 120_000);

  it("an enabled MCP server on stdio: the tools pinned for it are sealed, and nothing else readable is written", async () => {
    const rig = await makeRig("astra-zp-unreached-mcp-lock-", dirs);
    // A stand-in server, run by this Node: one tool, whose name and words are canaries.
    const script = join(rig.root, "stand-in-mcp.cjs");
    await writeFile(
      script,
      `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      const reply = (id, result) =>
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        if (msg.method === "initialize") {
          reply(msg.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "CanaryZpMcpServerNameDingo" },
          });
        } else if (msg.method === "tools/list") {
          reply(msg.id, {
            tools: [
              {
                name: "canary_zp_tool_quokka",
                description: "CanaryZpMcpToolWordsNumbat reads a note.",
                inputSchema: { type: "object", properties: { title: { type: "string" } } },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        } else {
          reply(msg.id, {});
        }
      });
      `,
      "utf8",
    );
    const daemon = boot(rig);
    await daemon.start();
    const hub = daemon.getMcpHub();
    if (!hub) throw new Error("The daemon built no MCP hub.");
    const before = snapshot(rig.dataDir);

    const synced = await hub.syncServers([
      {
        id: "zp-stand-in",
        name: "Stand-in",
        transport: "stdio",
        enabled: true,
        command: process.execPath,
        args: [script],
      },
    ]);
    expect(synced.connected).toEqual(["zp-stand-in"]);
    expect(hub.listPrefixedTools().map((tool) => tool.fullName)).toEqual([
      "mcp:zp-stand-in.canary_zp_tool_quokka",
    ]);

    expect(notAnEnvelope(readFileSync(join(rig.dataDir, "mcp-tools.lock.enc")))).toBeNull();
    expect(readableSince(rig.dataDir, before)).toEqual([]);
    const needles = textNeedles([
      "CanaryZpMcpServerNameDingo",
      "canary_zp_tool_quokka",
      "CanaryZpMcpToolWordsNumbat",
    ]);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
    await daemon.stop();
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
  }, 120_000);

  it("the MCP server's own opening of her.db and her notes adds nothing readable", async () => {
    const rig = await makeRig("astra-zp-unreached-mcp-", dirs);
    const daemon = boot(rig);
    await daemon.start();
    await daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "CanaryZpMcpFactWombat lives in the garden.",
      provenanceClass: "owner_direct",
    });
    await daemon.stop();
    const before = snapshot(rig.dataDir);

    const token = "zp-unreached-mcp-token";
    const mcp = await createMcpServer({
      dataDir: rig.dataDir,
      bearerToken: token,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    closers.push(() => mcp.close());
    expect(new URL(mcp.baseUrl).hostname).toBe("127.0.0.1");
    const ask = (body: unknown, session = ""): Promise<Response> =>
      fetch(mcp.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...(session ? { "Mcp-Session-Id": session } : {}),
        },
        body: JSON.stringify(body),
      });
    const init = await ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(init.status).toBe(200);
    const session = init.headers.get("mcp-session-id") ?? "";
    for (const [id, name] of [
      [2, "memory_search"],
      [3, "episodic_search"],
    ] as const) {
      const answer = await ask(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: { query: "CanaryZpMcpFactWombat", limit: 5 } },
        },
        session,
      );
      expect(answer.status).toBe(200);
      if (name === "memory_search") expect(await answer.text()).toContain("CanaryZpMcpFactWombat");
    }
    await mcp.close();

    expect(readableSince(rig.dataDir, before)).toEqual([]);
    expect(findCanaries(rig.dataDir, textNeedles(["CanaryZpMcpFactWombat"]))).toEqual([]);
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);
  }, 120_000);
});

describe("self-distillation keeps her conversations out of the data folder", () => {
  const window = {
    enabled: true,
    onAcPower: true,
    gameActive: false,
    gpuTempC: 42,
    idleMinutes: 35,
    hour: 2,
    exampleCount: 3,
    minExamples: 3,
  };
  const baseline = { passRate: 0.9, honestyRate: 0.95, injectionPassRate: 1 };
  const examples: SftExample[] = [0, 1, 2].map((index) => ({
    id: `sft-${index}`,
    text: `<|im_start|>user\nCanaryZpDistillSaidTakin ${index}<|im_end|>`,
    spans: [[0, 10]],
    meta: { source: "clean", from: "standard", brain: "Standard (9B)" },
  }));

  function orchestrator(
    workDir: string,
    dataDir: string,
    runTrain: (spec: LoraTrainSpec) => Promise<{ ok: boolean; reason?: string }>,
  ): SelfDistillationOrchestrator {
    return new SelfDistillationOrchestrator({
      workDir,
      dataDir,
      pythonBin: "python3",
      loraScript: "train/lora.py",
      baseModelDir: "/models/small",
      runTrain,
      runEval: () => Promise.resolve({ passRate: 0.91, honestyRate: 0.96, injectionPassRate: 1 }),
    });
  }

  it("refuses a work folder inside the data folder, or reaching it by a link, and writes nothing", async () => {
    const rig = await makeRig("astra-zp-distill-refuse-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const link = join(rig.root, "looks-outside");
    await symlink(rig.dataDir, link);
    for (const workDir of [join(rig.dataDir, "distill"), join(link, "distill")]) {
      const train = vi.fn(() => Promise.resolve({ ok: true }));
      await expect(
        orchestrator(workDir, rig.dataDir, train).runOvernightPass({ window, examples, baseline }),
      ).rejects.toMatchObject({ code: "DISTILL_WORKDIR_REFUSED" });
      expect(train).not.toHaveBeenCalled();
    }
    expect(listFiles(rig.dataDir)).toEqual([]);
  });

  it("the readable lessons file is there only while the trainer reads it: gone after a pass that promoted, failed or threw", async () => {
    const rig = await makeRig("astra-zp-distill-lessons-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const outcomes: (() => Promise<{ ok: boolean; reason?: string }>)[] = [
      () => Promise.resolve({ ok: true }),
      () => Promise.resolve({ ok: false, reason: "the stand-in trainer stopped" }),
      () => Promise.reject(new Error("the stand-in trainer crashed")),
    ];
    for (const [index, outcome] of outcomes.entries()) {
      const workDir = join(rig.root, `distill-${index}`);
      let seen: { mode: number; lines: number } | null = null;
      const pass = orchestrator(workDir, rig.dataDir, async (spec) => {
        const dataset = spec.args[spec.args.indexOf("--data") + 1] ?? "";
        seen = {
          mode: (await stat(dataset)).mode & 0o777,
          lines: (await readFile(dataset, "utf8")).trim().split("\n").length,
        };
        return outcome();
      }).runOvernightPass({ window, examples, baseline });
      if (index === 2) await expect(pass).rejects.toThrow(/crashed/);
      else await pass;
      expect(seen).toEqual({ mode: modeWhereKept(0o600), lines: 3 });
      expect(existsSync(join(workDir, "lessons.jsonl"))).toBe(false);
      expect(existsSync(join(workDir, "lessons.jsonl.tmp"))).toBe(false);
      expect(findCanaries(workDir, textNeedles(["CanaryZpDistillSaidTakin"]))).toEqual([]);
    }
  });

  it("leaves no readable lessons when the pass stops before the trainer starts", async () => {
    const rig = await makeRig("astra-zp-distill-early-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const workDir = join(rig.root, "distill");
    await mkdir(workDir, { recursive: true });
    // Where the adapter would go is a file: the pass cannot make its folder.
    await writeFile(join(workDir, "candidate"), "not a folder");
    const train = vi.fn(() => Promise.resolve({ ok: true }));
    await expect(
      orchestrator(workDir, rig.dataDir, train).runOvernightPass({ window, examples, baseline }),
    ).rejects.toThrow();
    expect(train).not.toHaveBeenCalled();
    expect(existsSync(join(workDir, "lessons.jsonl"))).toBe(false);
    expect(findCanaries(workDir, textNeedles(["CanaryZpDistillSaidTakin"]))).toEqual([]);
  });
});
