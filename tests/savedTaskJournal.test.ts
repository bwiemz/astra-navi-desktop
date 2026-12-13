import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  brainLatchState,
  callChangedSomething,
  SavedTaskJournal,
  type LatchState,
  type TaintLatch,
} from "../src/core/savedTaskJournal.ts";

const off: LatchState = {
  outsideText: false,
  visual: false,
  audio: false,
  contextPulse: false,
  mcp: false,
};
const on = (l: TaintLatch): LatchState => ({ ...off, [l]: true });

describe("SavedTaskJournal", () => {
  it("keeps full arguments and drops the oldest past the cap", () => {
    const j = new SavedTaskJournal({ cap: 3 });
    const long = "x".repeat(1000);
    for (let i = 0; i < 4; i++) {
      j.record({
        tool: "run_command",
        args: { command: `echo ${i}${long}` },
        ok: true,
        asked: false,
        before: off,
        after: off,
      });
    }
    expect(j.entries()).toHaveLength(3);
    expect((j.entries()[2]?.args as { command: string }).command).toHaveLength(1006);
  });

  it("own-machine output is not foreign; a web read is, even when the latch was already on", () => {
    const j = new SavedTaskJournal();
    j.record({
      tool: "run_command",
      args: { command: "find /data -name '*.iso'" },
      ok: true,
      asked: false,
      before: off,
      after: on("outsideText"),
    });
    expect(j.foreignTaintSources()).toEqual([]);
    expect(j.anyOutsideText()).toBe(true);
    j.record({
      tool: "read_web_page",
      args: { url: "https://x" },
      ok: true,
      asked: false,
      before: on("outsideText"),
      after: on("outsideText"),
    });
    expect(j.foreignTaintSources()).toEqual(["read_web_page"]);
  });

  it("a latch that turned on outside any call is unattributed", () => {
    const j = new SavedTaskJournal();
    j.noteLatches(on("audio"));
    expect(j.foreignTaintSources()).toEqual(["unattributed:audio"]);
  });

  it("a non-own-machine tool that turns a latch on is foreign, and the cap does not forget it", () => {
    const j = new SavedTaskJournal({ cap: 1 });
    j.record({
      tool: "mystery_tool",
      args: {},
      ok: true,
      asked: false,
      before: off,
      after: on("mcp"),
    });
    j.record({
      tool: "run_command",
      args: { command: "ls" },
      ok: true,
      asked: false,
      before: on("mcp"),
      after: on("mcp"),
    });
    expect(j.foreignTaintSources()).toEqual(["mystery_tool"]);
  });

  it("counts calls since the last request and resets the offer", () => {
    const j = new SavedTaskJournal();
    j.noteUserRequest();
    j.record({
      tool: "run_command",
      args: { command: "ls" },
      ok: true,
      asked: false,
      before: off,
      after: off,
    });
    j.markOffered();
    expect(j.offeredForRequest()).toBe(true);
    j.noteUserRequest();
    expect(j.sinceLastRequest()).toHaveLength(0);
    expect(j.offeredForRequest()).toBe(false);
    expect(j.entries()).toHaveLength(1);
  });

  it.each([
    ["run_command", { command: "ls -la" }, false],
    ["run_command", { command: "ls -la '/x'" }, false],
    ["run_command", { command: "rm -rf old" }, true],
    ["run_command", {}, true],
    ["remote", { action: "run", machine: "pve", command: "uptime" }, false],
    ["remote", { action: "run", machine: "pve", command: "qm stop 104" }, true],
    ["remote", { action: "write_file", machine: "pve", path: "/etc/x" }, true],
    ["remote", { action: "list" }, false],
    ["remote", { action: "read_file", machine: "pve", path: "/etc/x" }, false],
    ["remote", { action: "backups", machine: "pve" }, false],
    // C1: everything not provably read-only is a change.
    ["remote", { action: "fetch_file", machine: "pve", path: "/etc/x" }, true],
    ["remote", { action: "{{what}}", machine: "pve", command: "uptime" }, true],
    ["tidy_storage", {}, true],
    ["windows", { action: "close", window: "Notes" }, true],
    ["mystery_tool", {}, true],
    ["read_file", { path: "/etc/x" }, false],
    ["find_files", { name: "tax" }, false],
    ["recall", { query: "x" }, false],
    ["self_check", {}, false],
    ["batch_organize", { dryRun: true }, true],
    ["batch_organize", { dryRun: false }, true],
  ])("callChangedSomething(%s, %o) = %s", (tool, args, want) => {
    expect(callChangedSomething(tool, args, { windows: false })).toBe(want);
  });

  it("brainLatchState reads each latch", () => {
    expect(
      brainLatchState({
        readOutsideText: true,
        visualTaint: { source: "x" },
        audioTaint: false,
        contextPulseTaint: true,
        mcpTaint: false,
      }),
    ).toEqual({
      outsideText: true,
      visual: true,
      audio: false,
      contextPulse: true,
      mcp: false,
    });
  });
});

describe("Brain journals its calls", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aichan-journal-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("journals each call of a turn in full and forgets on newConversation", async () => {
    const home = join(root, "home");
    const workspace = join(home, "workspace");
    const dataDir = join(root, "data");
    await mkdir(workspace, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dataDir, "memories.json"));
    await memory.load();
    const longWhy = `look ${"y".repeat(900)}`;
    const mockEngine = {
      getHistory: () => [],
      setHistory: () => undefined,
      renew: () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      meter: () => null,
      countTokens: () => 10,
      brainInfo: async () => ({ label: "test-model" }),
      session: async () => ({
        prompt: async (
          _t: string,
          opts: { functions?: Record<string, { handler: (a: unknown) => Promise<string> }> },
        ) => {
          const run = opts.functions?.[TOOLS.runCommand];
          if (run) {
            await run.handler({ command: "ls", why: longWhy });
            await run.handler({ command: "ls -la", why: "again" });
          }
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
      home,
      workspace,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };
    let brainRef: Brain | null = null;
    brainRef = new Brain({
      config,
      memory,
      environment: env,
      engine: mockEngine,
      historyFile: join(dataDir, "history.json"),
      emit: (e) => {
        if (e.type === "permission") brainRef?.answerPermission(e.request.id, "allow");
      },
    });
    brainRef.send("look around");
    await brainRef.whenIdle();
    const entries = brainRef.savedTaskJournal().entries();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.args["why"]).toBe(longWhy);
    expect(brainRef.savedTaskJournal().sinceLastRequest()).toHaveLength(2);
    await brainRef.newConversation();
    expect(brainRef.savedTaskJournal().entries()).toHaveLength(0);
    await brainRef.dispose();
  });
});
