import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCowCommandExecutionPlan } from "../src/core/buildFixCowSandbox.ts";
import { cannotDoReason } from "../src/core/durableHtnApproval.ts";
import { executeConfinedWorkspaceResearch } from "../src/core/durableHtnWorkers.ts";
import { DurableHtnEngine, type HtnLeafNodeSpec } from "../src/core/durableHtnEngine.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { sha256Text } from "../src/core/missionDiff.ts";
import { rulesAgainstReading } from "../src/core/missionGoalSteps.ts";
import { isSandboxMissing, stagedChangeState } from "../src/core/missionStaging.ts";
import { createDisposableWorkspaceRoot } from "./helpers/disposableMissionWorkspace.ts";
import { git, makeMissionRig, runGoal, type MissionRig, type MissionRigOptions } from "./helpers/missionGoalRun.ts";
import { testLimit } from "./helpers/testLimit.ts";

const rigs: MissionRig[] = [];
const rigWith = (options: MissionRigOptions = {}): MissionRig => {
  const rig = makeMissionRig(options);
  rigs.push(rig);
  return rig;
};

afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.pool?.getCowRegistry().discardAllPending();
    rmSync(rig.base, { recursive: true, force: true });
  }
});

describe("a mission only says it is done when something was done", () => {
  it("asks for a goal instead of making one up, and refuses a goal it would have to cut", async () => {
    const rig = rigWith();
    for (const request of [undefined, { approvedByUser: true }, { goal: "   " }]) {
      const created = await rig.ctrl.createMission(request);
      expect(created).toMatchObject({ ok: false, code: "GOAL_REQUIRED" });
      expect(created.message).toMatch(/For example/);
    }
    expect(await rig.ctrl.createMission({ goal: `Append "x" to a.txt. ${"y".repeat(2_000)}` })).toMatchObject({ ok: false, code: "GOAL_TOO_LONG" });
    expect((await rig.ctrl.getSnapshot()).missions).toEqual([]);
  });

  it.each(["Tidy the project", "Make a cake", "Delete line 2 of a.txt", "Insert \"x\" after line 1 in a.txt", "Replace foo with bar", "Rename a.txt to b.txt", "Rewrite a.txt"])(
    "says what to write instead, asks nothing and changes nothing: %s",
    async (goal) => {
      const rig = rigWith({ files: { "a.txt": "one\ntwo\n" } });
      const { created, mission, cards } = await runGoal(rig, goal);
      expect(created).toMatchObject({ ok: true, code: "NEEDS_CLEARER_GOAL" });
      expect(created.message).toMatch(/"[^"]+"|For example/);
      expect(mission?.state).toBe("NEEDS_CLEARER_GOAL");
      expect(cards).toEqual([]);
      expect(rig.read("a.txt")).toBe("one\ntwo\n");
    },
  );

  it.each([
    ["Do not change anything. Explain a.txt.", /ask me in the chat/i],
    ["Do not edit anything except a.txt. Replace foo with bar in b.txt.", /Do not edit anything except a\.txt.*forbids.*Replace foo with bar in b\.txt/],
    ["Edit nothing but a.txt. Replace foo with bar in b.txt.", /Edit nothing but a\.txt.*forbids.*Replace foo with bar in b\.txt/],
    ["Delete a.txt and nothing else", /can't delete/],
    ["Do not delete any files. Delete a.txt.", /can't delete/],
  ])("asks about a step beside a rule that rules it out, and does not halt over it: %s", async (goal, reason) => {
    const rig = rigWith({ files: { "a.txt": "foo\n", "b.txt": "foo\n" } });
    const { created, mission, cards } = await runGoal(rig, goal);
    expect(created.code).toBe("NEEDS_CLEARER_GOAL");
    expect(created.message).toMatch(reason);
    expect(mission?.state).toBe("NEEDS_CLEARER_GOAL");
    expect(cards).toEqual([]);
    expect([rig.read("a.txt"), rig.read("b.txt")]).toEqual(["foo\n", "foo\n"]);
  });

  it("does no step of a goal when a later one can't be done", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    const { mission, cards } = await runGoal(rig, "Replace foo with bar in a.txt. Delete line 3 of a.txt.");
    expect(mission?.state).toBe("NEEDS_CLEARER_GOAL");
    expect(cards).toEqual([]);
    expect(rig.read("a.txt")).toBe("foo\n");
  });

  it("tells an edit that changes nothing, and a publish without a command, from work that was done", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    expect((await runGoal(rig, "Replace foo with foo in a.txt")).mission?.state).toBe("NOTHING_DONE");
    const publish = await runGoal(rig, "Publish the release");
    expect(publish.cards[0]?.plainSummary).toMatch(/runs nothing and sends nothing/);
    expect(publish.mission?.state).toBe("NOTHING_DONE");
    // Sending is asked about, and what no step can make for it is named; with a change next to it, the change waits as well.
    const made = await runGoal(rig, "Open Unity Editor, bake the lightmaps, and deploy to Steam");
    expect(made.cards[0]?.notes?.join(" ")).toMatch(/can't work inside another program: "Open Unity Editor", "bake the lightmaps"/);
    expect(made.mission?.state).toBe("NOTHING_DONE");
    const both = await runGoal(rig, "Bake the lightmaps, replace foo with bar in a.txt, and deploy to Steam");
    expect([both.cards.length, rig.read("a.txt")]).toEqual([0, "foo\n"]);
    expect(both.last.message).toMatch(/"Bake the lightmaps".*inside programs/);
    const done = await runGoal(rig, "Replace foo with bar in a.txt");
    expect(done.mission?.state).toBe("COMPLETED");
    expect(rig.read("a.txt")).toBe("bar\n");
  });

  it("does not call a stored mission done when it only looked and skipped the rest", async () => {
    const base = createDisposableWorkspaceRoot("astra-stored-");
    const encryptedStore = new EncryptedStore({ dataDir: base, key: Buffer.alloc(32, 0x42) });
    const engine = new DurableHtnEngine({ dataDir: base, encryptedStore });
    const finish = async (nodes: readonly HtnLeafNodeSpec[]): Promise<string> => {
      const { missionId } = await engine.createMission({ title: "t", goal: "Tidy the project", nodes, approvedByUser: true, maxDurationMs: 3_600_000, maxTokens: 10_000, maxLanCalls: 1, maxRetriesPerNode: 1, allowedWriteRoots: [base] });
      let state = "";
      for (let i = 0; i < 6 && !["COMPLETED", "NOTHING_DONE"].includes(state); i += 1) {
        ({ state } = await engine.stepMission(missionId, (ctx) => ({ ok: true, summary: ctx.nodeTitle, actionSignature: ctx.nodeId, ...(ctx.nodeId === "idle" ? { skipped: true } : {}) })));
      }
      return state;
    };
    const look: HtnLeafNodeSpec = { nodeId: "look", title: "Look", capability: "read_only_research", estimatedDurationMs: 1_000 };
    const build: HtnLeafNodeSpec = { nodeId: "idle", title: "Build", capability: "build_fix", dependsOn: ["look"], estimatedDurationMs: 1_000 };
    try {
      expect(await finish([look, build])).toBe("NOTHING_DONE");
      expect(await finish([look])).toBe("COMPLETED");
      expect(await finish([look, { ...build, nodeId: "run" }])).toBe("COMPLETED");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not count looking when something else was asked, and says so when it was not", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    const sent = await runGoal(rig, "Check a.txt and email it to Bob");
    expect(sent.mission?.state).toBe("NOTHING_DONE");
    expect(sent.mission?.haltReason).toMatch(/Nothing was published or sent/);
    const read = await runGoal(rig, "Read a.txt");
    expect(read.mission?.state).toBe("COMPLETED");
    expect(read.last.message).toMatch(/I only looked/);
    expect((await runGoal(rig, "Read a.txt and replace foo with bar in a.txt")).last.message).toBe("All steps are done.");
  });
});

describe("every approval card says what will happen", () => {
  it("has plain words and a diff for each kind of edit", async () => {
    const rig = rigWith({ files: { "a.ini": "port=1\nhost=a\n", "package.json": '{"version":"1.2.3"}\n', "report.md": "my own words\n" } });
    const goals = [
      "Replace host=a with host=b in a.ini",
      "Set port to 2 in a.ini",
      "Change line 2 of a.ini to host=c",
      "Append END to a.ini",
      'Write "hello" to new.txt',
      "Extract version from package.json into report.md",
    ];
    for (const goal of goals) {
      const { cards, mission } = await runGoal(rig, goal);
      expect(mission?.state, goal).toBe("COMPLETED");
      expect(cards, goal).toHaveLength(1);
      expect(cards[0]?.plainSummary, goal).toMatch(/\w/);
      expect(cards[0]?.unifiedDiff, goal).toMatch(/^\+[^+]/m);
      expect(cards[0]?.changes, goal).toHaveLength(1);
      if (goal.startsWith("Extract")) {
        expect(cards[0]?.sourcePaths).toEqual(["package.json"]);
        expect(cards[0]?.plainSummary).toMatch(/overwritten/);
        expect(cards[0]?.unifiedDiff).toContain("-my own words");
      }
    }
  });

  it("is announced in words the person knows, not by the names inside Astra", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    const { missionId = "" } = await rig.ctrl.createMission({ goal: "Replace foo with bar in a.txt" });
    const said: string[] = [(await rig.ctrl.stepMission(missionId)).message];
    const nodeId = (await rig.ctrl.getSnapshot()).missions[0]?.pendingApprovalNodeId ?? "";
    await rig.ctrl.resolveApproval({ missionId, nodeId, decision: "approve" });
    said.push((await rig.ctrl.stepMission(missionId)).message, (await rig.ctrl.stepMission(missionId)).message);
    expect(said[0]).toMatch(/^"[^"]*a\.txt" waits for your approval/);
    expect(said[1]).toMatch(/^Step "[^"]*a\.txt" is done/);
    expect(said[2]).toBe("All steps are done.");
    expect(said.join(" ")).not.toMatch(/node-\d|[A-Z]+_[A-Z]+/);
  });

  it("shows the command and says that its effect can't be shown", async () => {
    const rig = rigWith({ files: { "ok.mjs": "process.exit(0)\n" } });
    const { cards, mission } = await runGoal(rig, "Run node ok.mjs");
    expect(cards[0]).toMatchObject({ kind: "command", exactCommandLine: "node ok.mjs", cwd: rig.ws });
    expect(cards[0]?.plainSummary).toMatch(/can't show in advance/);
    expect(mission?.state).toBe("COMPLETED");
  }, testLimit(20_000));

  it("is followed by the reason when the step keeps failing, in words the person knows", async () => {
    const rig = rigWith({ files: { "bad.mjs": "process.exit(3)\n" } });
    const { mission, cards } = await runGoal(rig, "Run node bad.mjs");
    expect(cards.length).toBeGreaterThan(0);
    expect(mission?.state).toBe("HALTED_LOOP_BREAKER");
    expect(mission?.haltReason).toMatch(/^Step "[^"]*node bad\.mjs" failed again .*so I stopped: .*code 3/);
    expect(`${mission?.haltReason ?? ""} ${mission?.nodes.map((n) => n.title).join(" ") ?? ""}`).not.toMatch(/node-\d|hash|replan/i);
  }, testLimit(60_000));

  it("opens no file that the goal says not to read, for a report or while it looks around", async () => {
    const files = { "a.txt": "zebra one\n", "notes.txt": "zebra private\n" };
    const refused = rigWith({ files });
    const { created, mission } = await runGoal(refused, "Don't read notes.txt. Write a summary of it to b.md");
    expect(created.code).toBe("NEEDS_CLEARER_GOAL");
    expect(created.message).toContain(`Your goal says "Don't read notes.txt"`);
    // Only the refusal has a result; the step that reads the file never ran.
    expect(mission?.nodes.map((n) => [n.capability, n.state, n.lastOutputSummary !== null])).toEqual([
      ["read_only_research", "pending", false],
      ["CodeAct", "pending", false],
      ["ui_verify", "pending", false],
      ["CodeAct", "failed", true],
    ]);

    const root = refused.ws;
    const seen = async (goal: string): Promise<string> => {
      const ruleFor = rulesAgainstReading(goal);
      const looked = await executeConfinedWorkspaceResearch({ workspaceRoot: root, query: "zebra", mayRead: (path) => ruleFor(path) === undefined });
      return JSON.stringify([looked.highlights, looked.receipts, looked.filesScanned]);
    };
    expect(await seen("Find zebra. Don't read notes.txt.")).not.toMatch(/private|notes\.txt/);
    expect(await seen("Find zebra. Don't read notes.txt.")).toContain("zebra one");
    expect(await seen("Find zebra. Don't change notes.txt.")).toContain("zebra private");
  });

  it("asks about a part of the goal that is no step, before anything is changed", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    const { cards, mission } = await runGoal(rig, "Replace foo with bar in a.txt and book a flight");
    expect([cards, mission?.state, rig.read("a.txt")]).toEqual([[], "NEEDS_CLEARER_GOAL", "foo\n"]);
    expect(mission?.haltReason).toContain('"book a flight"');
  });

  it("names a sentence that it took for a remark", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\n" } });
    const { cards } = await runGoal(rig, "Replace foo with bar in a.txt. The file has 1 line.");
    expect(cards[0]?.notes).toEqual(['I read this as a remark, not as a step: "The file has 1 line".']);
    expect(rig.read("a.txt")).toBe("bar\n");
  });

  it("says that the edit keeps a rule about lines, and that a command may break a rule about files", async () => {
    const rig = rigWith({ files: { "a.txt": "foo\nfoo\n", "ok.mjs": "process.exit(0)\n" } });
    const edit = await runGoal(rig, "Replace foo with bar in a.txt. Don't touch line 2.");
    expect(edit.cards[0]?.notes).toEqual(['This step keeps to what your goal says: "Don\'t touch line 2".']);
    expect(rig.read("a.txt")).toBe("bar\nfoo\n");
    const command = await runGoal(rig, "Run node ok.mjs. Don't touch line 2 and the docs folder.");
    expect(command.cards[0]?.notes?.join(" ")).toMatch(/Your goal also says "Don't touch line 2" and "Don't touch the docs folder"\. I can't be sure/);
    const file = await runGoal(rig, "Replace foo with baz in a.txt. Don't touch the docs folder.");
    expect(file.cards[0]?.notes).toBeUndefined();
    const plain = await runGoal(rig, "Run node ok.mjs. Don't run npm install.");
    expect(plain.cards[0]?.notes).toBeUndefined();
  }, testLimit(20_000));
});

describe("the words behind a command", () => {
  const plan = (goal: string): { commands: unknown[]; asks: string | undefined; steps: number } => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal });
    return {
      commands: nodes.flatMap((n) => n.scopedInputs?.["command"] ?? []),
      asks: nodes.map((n) => cannotDoReason(n.scopedInputs ?? {})).find((reason) => reason !== null) ?? undefined,
      steps: nodes.length,
    };
  };

  it.each([
    ["Run npm run lint and fix errors", "fix errors"],
    ["Run npm test and commit", "commit"],
    ["Run npm test before you commit", "commit"],
    ["Run npm test and make sure port is 9000", "make sure port is 9000"],
  ])("stop the goal when no step covers them: %s", (goal, words) => {
    expect(plan(goal).asks).toContain(`"${words}"`);
  });

  it.each([
    "Run npm test and verify it passes",
    "Run npm test, then make sure it exits 0",
    "Run npm test and make sure all tests still pass",
    "Run npm test and tell me the result",
    "Run npm test, please",
  ])("are no missing step when they ask how it went: %s", (goal) => {
    expect(plan(goal)).toEqual({ commands: ["npm test"], asks: undefined, steps: 1 });
  });

  it("stay part of the command, or become the next step, when they are that", () => {
    expect(plan("Run npm run build --prod")).toEqual({ commands: ["npm run build --prod"], asks: undefined, steps: 1 });
    expect(plan("Run `node a.mjs --name one and two`")).toEqual({ commands: ["node a.mjs --name one and two"], asks: undefined, steps: 1 });
    expect(plan('Run node a.mjs --name "one and two"')).toEqual({ commands: ['node a.mjs --name "one and two"'], asks: undefined, steps: 1 });
    expect(plan("Run npm test and then npm run lint")).toEqual({ commands: ["npm test", "npm run lint"], asks: undefined, steps: 2 });
    expect(plan("Run npm test, then search for TODO in src")).toEqual({ commands: ["npm test"], asks: undefined, steps: 2 });
    expect(plan("Run npm test and set port to 9000 in config.ini")).toMatchObject({ commands: ["npm test"], asks: undefined });
  });
});

describe("words behind a command that may be its arguments or a condition", () => {
  it.each([
    ["Run node a.mjs --name one and two", "and two"],
    ["Run npm test if the build works", "if the build works"],
    ["Run npm test after lunch", "after lunch"],
    ["Run npm test every morning", "every morning"],
  ])("are quoted, and nothing runs: %s", (goal, words) => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal });
    expect(nodes.flatMap((n) => n.scopedInputs?.["command"] ?? [])).toEqual([]);
    expect(nodes.map((n) => (n.scopedInputs?.["editIntent"] as { reason?: string } | undefined)?.reason).join(" ")).toContain(`"${words}"`);
  });
});

describe("what is approved is what runs", () => {
  it.each([
    ["the text moved", "Replace timeout with retries in a.conf", "x=1\ntimeout=5\n", "timeout=PRODUCTION\nx=1\ntimeout=5\n"],
    ["the lines shifted", "Set line 2 of a.conf to debug=false", "a=1\ndebug=true\n", "# header\na=1\ndebug=true\n"],
    ["the file was replaced", 'Append "END" to a.conf', "x\n", "something else\n"],
  ])("asks again with a new card when %s", async (_what, goal, before, after) => {
    const rig = rigWith({ files: { "a.conf": before } });
    const { cards, mission } = await runGoal(rig, goal, (_card, nth) => {
      if (nth === 1) rig.write("a.conf", after);
      else expect(rig.read("a.conf")).toBe(after);
    });
    expect(cards).toHaveLength(2);
    expect(cards[1]?.notes?.join(" ")).toMatch(/changed/);
    expect(cards[1]?.changes).not.toEqual(cards[0]?.changes);
    expect(mission?.state).toBe("COMPLETED");
  });

  it("asks once when the file stays as it is", async () => {
    const rig = rigWith({ files: { "a.conf": "x=1\n" } });
    const { cards, mission } = await runGoal(rig, "Set x to 2 in a.conf", () => rig.write("a.conf", "x=1\n"));
    expect(cards).toHaveLength(1);
    expect(mission?.state).toBe("COMPLETED");
    expect(rig.read("a.conf")).toBe("x=2\n");
  });

  it("leaves a file alone that is not UTF-8", async () => {
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x66, 0x6f, 0x6f, 0x0a]);
    const rig = rigWith({ files: { "a.txt": bytes } });
    const { mission, cards } = await runGoal(rig, "Replace foo with bar in a.txt");
    expect(mission?.state).toBe("NEEDS_CLEARER_GOAL");
    expect(cards).toEqual([]);
    expect(Buffer.from(rig.read("a.txt") ?? "", "utf8").equals(Buffer.from(bytes.toString("utf8"), "utf8"))).toBe(true);
  });
});

describe("a report only holds what it may", () => {
  const report = async (goal: string, files: Record<string, string>, options: MissionRigOptions = {}) => {
    const rig = rigWith({ files, ...options });
    const run = await runGoal(rig, goal);
    return { ...run, text: rig.read("report.md") };
  };

  it("never reads a file the person excluded, or one that holds secrets", async () => {
    const policy = (workspace: string): ExclusionPolicy => new ExclusionPolicy({ home: workspace, workspace, paths: [join(workspace, "private/**")] });
    const excluded = await report("Write a summary of private/diary.txt to report.md", { "private/diary.txt": "Dear diary\n" }, { exclusionPolicy: policy });
    const secret = await report("Extract version from secrets.json into report.md", { "secrets.json": '{"version":"1"}\n' });
    for (const run of [excluded, secret]) {
      expect(run.mission?.state).toBe("NEEDS_CLEARER_GOAL");
      expect(run.cards).toEqual([]);
      expect(run.text).toBeNull();
    }
    const allowed = await report("Write a summary of notes.txt to report.md", { "notes.txt": "Dear diary\n" }, { exclusionPolicy: policy });
    expect(allowed.text).toContain("Dear diary");
  });

  it("hides secrets in a source that also holds other things", async () => {
    const run = await report("Write a report to report.md with the settings from settings.ini", { "settings.ini": "[db]\nhost=h1\npassword=hunter2correct\n" });
    expect(run.text).toContain("h1");
    expect(run.text).not.toContain("hunter2correct");
    expect(JSON.stringify(run.cards)).not.toContain("hunter2correct");
  });

  it("says which of the wanted values it did not find, on the card and in the report", async () => {
    const run = await report("Create report.md with PORT, HOST and TIMEOUT from app.env", { "app.env": "PORT=8080\n" });
    expect(run.text).toContain("PORT: 8080");
    expect(run.text).toContain("HOST: not found");
    expect(run.cards[0]?.notes?.join(" ")).toMatch(/HOST/);
    const none = await report("Create report.md with HOST from app.env", { "app.env": "PORT=8080\n" });
    expect(none.mission?.state).toBe("NEEDS_CLEARER_GOAL");
    expect(none.text).toBeNull();
  });

  it("keeps sections apart, and takes the one that is named", async () => {
    const ini = "[debug]\nport=1\n\n[server]\nport=8080\n";
    const both = await report("Create report.md with port from a.ini", { "a.ini": ini });
    expect(both.text).toContain("debug.port: 1");
    expect(both.text).toContain("server.port: 8080");
    const one = await report("Create report.md with the server port from a.ini", { "a.ini": ini });
    expect(one.text).toContain("server.port: 8080");
    expect(one.text).not.toContain("debug.port");
  });

  it("takes the last error when the last one is asked for, and all of them otherwise", async () => {
    const log = { "server.log": "error: first\nok\nerror: second\n" };
    const last = await report("Create report.md with the last error from server.log", log);
    expect(last.text).toContain("error: second");
    expect(last.text).not.toContain("error: first");
    const all = await report("Create report.md with the errors from server.log", log);
    expect(all.text).toContain("error: first");
    expect(all.text).not.toMatch(/^- ok$/m);
  });

  it.each(["Extract version from package.json into report.md", "Extract version from package.json and save it to report.md", "Write a report to report.md with the version from package.json"])("understands: %s", async (goal) => {
    const run = await report(goal, { "package.json": '{"name":"x","version":"1.2.3"}\n' });
    expect(run.text).toContain("version: 1.2.3");
    expect(run.text).not.toContain("name: x");
  });
});

describe("a missing sandbox", () => {
  const planError = (platform: NodeJS.Platform): string => {
    try {
      resolveCowCommandExecutionPlan({ platform, worktreePath: "/w", hostRepoPath: "/r", command: "true", args: [], bwrapBinaryPath: null, sandboxExecBinaryPath: null });
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  it("is recognised by the words the sandbox itself uses, and a refusal is not taken for one", () => {
    expect(isSandboxMissing(planError("linux"))).toBe(true);
    expect(isSandboxMissing(planError("win32"))).toBe(true);
    for (const refusal of ['Refused CoW edit through symlink: "a".', 'Refused CoW edit escaping worktree via parent directory: "a".', "test failed", undefined]) {
      expect(isSandboxMissing(refusal)).toBe(false);
    }
  });
});

describe("a staged change after Astra was restarted", () => {
  const expected = { beforeSha256: sha256Text("foo\n"), afterSha256: sha256Text("bar\n") };
  const state = (now: string | null): string => stagedChangeState(null, { stagedProposalId: "p1" }, expected, now);

  it("is judged by the file alone", () => {
    expect(state("bar\n")).toBe("applied");
    expect(state("foo\n")).toBe("lost");
    expect(state("bar\nmine\n")).toBe("different");
    expect(state(null)).toBe("different");
  });
});

// The stand-in for the sandbox is a shell script that only Linux uses.
describe.skipIf(process.platform !== "linux")("in a git project", () => {
  const files = { "demo.txt": "foo\nx\n" };

  it("waits for the person to apply the staged change, then checks it", async () => {
    const rig = rigWith({ files, git: true });
    const waiting = await runGoal(rig, "Replace foo with bar in demo.txt");
    expect(waiting.cards).toHaveLength(1);
    expect(waiting.mission?.state).toBe("WAITING_FOR_APPLY");
    expect(waiting.last.message).toMatch(/Waiting for you to apply/);
    expect(rig.read("demo.txt")).toBe("foo\nx\n");

    const id = waiting.mission?.missionId ?? "";
    expect((await rig.ctrl.stepMission(id)).code).toBe("WAITING_FOR_APPLY");

    const registry = rig.pool?.getCowRegistry();
    const [proposal] = registry?.listProposals() ?? [];
    const applied = await registry?.approveAndApply(proposal?.proposalId ?? "", { ownerConfirmed: true, expectedDiffDigest: proposal?.diffDigest ?? "" });
    expect(applied?.ok).toBe(true);
    const done = await rig.ctrl.stepMission(id);
    expect(done.snapshot.missions.find((m) => m.missionId === id)?.state).toBe("COMPLETED");
    expect(rig.read("demo.txt")).toBe("bar\nx\n");
  }, testLimit(30_000));

  it("is done when the applied file was edited again by the person", async () => {
    const rig = rigWith({ files, git: true });
    const { mission } = await runGoal(rig, "Replace foo with bar in demo.txt");
    const registry = rig.pool?.getCowRegistry();
    const [proposal] = registry?.listProposals() ?? [];
    await registry?.approveAndApply(proposal?.proposalId ?? "", { ownerConfirmed: true, expectedDiffDigest: proposal?.diffDigest ?? "" });
    rig.write("demo.txt", "bar\nx\nmy own line\n");
    const last = await rig.ctrl.stepMission(mission?.missionId ?? "");
    expect(last.snapshot.missions[0]?.state).toBe("COMPLETED");
    expect(rig.read("demo.txt")).toBe("bar\nx\nmy own line\n");
  }, testLimit(30_000));

  it("keeps waiting when the file is edited but the change is not applied", async () => {
    const rig = rigWith({ files, git: true });
    const { mission } = await runGoal(rig, "Replace foo with bar in demo.txt");
    rig.write("demo.txt", "foo\nx\nmy own line\n");
    expect((await rig.ctrl.stepMission(mission?.missionId ?? "")).code).toBe("WAITING_FOR_APPLY");
  }, testLimit(30_000));

  it("stops without a claim of success when the person discards the change", async () => {
    const rig = rigWith({ files, git: true });
    const { mission } = await runGoal(rig, "Replace foo with bar in demo.txt");
    const registry = rig.pool?.getCowRegistry();
    await registry?.discard(registry.listProposals()[0]?.proposalId ?? "");
    const last = await rig.ctrl.stepMission(mission?.missionId ?? "");
    const state = last.snapshot.missions[0]?.state;
    expect(state).not.toBe("COMPLETED");
    expect(state).not.toBe("HALTED_LOOP_BREAKER");
    expect(rig.read("demo.txt")).toBe("foo\nx\n");
  }, testLimit(30_000));

  it.each([
    ["the file has changes that are not committed", (rig: MissionRig) => rig.write("demo.txt", "foo\nx\nmy own line\n"), {}],
    ["git ignores the file", (rig: MissionRig) => {
      rig.write(".gitignore", "demo.txt\n");
      git(rig.ws, "rm", "-q", "--cached", "demo.txt");
      git(rig.ws, "add", "-A");
      git(rig.ws, "commit", "-qm", "ignore it");
    }, {}],
    ["this computer has no sandbox to stage in", () => undefined, { sandbox: "missing" as const }],
  ])("writes the approved change itself when %s", async (_why, prepare, options) => {
    const rig = rigWith({ files, git: true, ...options });
    prepare(rig);
    const { mission, cards } = await runGoal(rig, "Replace foo with bar in demo.txt");
    expect(cards).toHaveLength(1);
    expect(mission?.state).toBe("COMPLETED");
    expect(rig.read("demo.txt")).toMatch(/^bar\nx\n/);
    expect(rig.pool?.getCowRegistry().listProposals().filter((p) => p.status === "pending_review")).toEqual([]);
  }, testLimit(30_000));

  it("does not change what git runs or how it reads files", async () => {
    const rig = rigWith({ files: { ...files, ".gitattributes": "foo\n" }, git: true });
    writeFileSync(join(rig.ws, ".git", "description"), "foo\n");
    for (const name of [".gitattributes", ".git/description"]) {
      const { mission } = await runGoal(rig, `Replace foo with bar in ${name}`);
      expect(mission?.state, name).not.toBe("COMPLETED");
      expect(rig.read(name), name).toBe("foo\n");
    }
  }, testLimit(30_000));
});
