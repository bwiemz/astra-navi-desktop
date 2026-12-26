import type * as NodeFs from "node:fs";
import type * as NodeOs from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import type { PolicyContext } from "../src/core/permissions.ts";
import { pc, reachedWhile } from "./helpers/windowsPc.ts";

/**
 * On Windows, looking up `\\host\share\...` offers that machine the account's sign-in. She may
 * have been talked into such a path, so nothing that is worked out for a question looks there
 * before the user has said yes: not the rules, not what is touched, the undo or whether anything
 * is sent, not the preview and its comparison, and not a step of a mission that is only planned.
 * The lines of the question then say that they can't tell. After the yes the tool looks.
 *
 * Judged here on a stand-in Windows PC (`helpers/windowsPc.ts`), through the very gate every
 * tool goes through, with every call to the file system counted. How the rules judge a path or
 * a command by itself is in `networkPathNotLookedUp.test.ts`.
 */

vi.hoisted(() => {
  // Some modules ask once, as they load.
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});
vi.mock("node:path", async (original) =>
  (await import("./helpers/windowsPc.ts")).windowsPaths(await original()),
);
vi.mock("node:fs", async (original) =>
  (await import("./helpers/windowsPc.ts")).standIn("fs", await original()),
);
vi.mock("node:fs/promises", async (original) =>
  (await import("./helpers/windowsPc.ts")).standIn("fs/promises", await original()),
);
vi.mock("node:child_process", async (original) =>
  (await import("./helpers/windowsPc.ts")).noPrograms(await original()),
);

const fs = await vi.importActual<typeof NodeFs>("node:fs");
const os = await vi.importActual<typeof NodeOs>("node:os");
const { createWorkspaceAndWebTools } = await import("../src/core/agentTools/workspaceTools.ts");
const { guarded } = await import("../src/core/agentTools.ts");
const { TOOLS } = await import("../src/core/permissions.ts");
const { planCommandCopies, planUndoCopies } = await import(
  "../src/core/snapshotUndo/capturePlan.ts"
);
const { lookAtPicks } = await import("../src/core/questionFacts/diskLook.ts");
const { checkPathWithinMissionEnvelope } = await import("../src/core/missionEnvelope.ts");
const { decomposeGoalToHtnDag, DurableHtnEngine } = await import("../src/core/durableHtnEngine.ts");
const { EncryptedStore } = await import("../src/core/encryptedStore.ts");
const { createSafeReadOnlyScoutTools } = await import("../src/core/orchestrationTools.ts");
const { SENT, UNDO } = await import("../src/shared/questionFacts.ts");

/** 198.51.100.0/24 is set aside for documentation; nothing is reached either way. */
const HOST = "198.51.100.7";

beforeAll(() => {
  pc.disk = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/astra-windows-pc-`));
  for (const folder of ["ws", "Users/me", "links", "Windows/System32", "app"]) {
    fs.mkdirSync(`${pc.disk}/${folder}`, { recursive: true });
  }
  fs.writeFileSync(`${pc.disk}/ws/plain.txt`, "here\n");
  fs.writeFileSync(`${pc.disk}/ws/README.md`, "here\n");
  fs.writeFileSync(`${pc.disk}/Users/me/notes.txt`, "old\n");
  // Each with its type: made with none, Windows looks its target up to choose one.
  fs.symlinkSync(`\\\\${HOST}\\share`, `${pc.disk}/links/share`, "dir");
  fs.symlinkSync(`\\\\?\\UNC\\${HOST}\\share`, `${pc.disk}/ws/away`, "dir");
  fs.symlinkSync(`\\\\${HOST}\\share\\one.txt`, `${pc.disk}/ws/one.txt`, "file");
  pc.linksAway = ["c:/links/share", "c:/ws/away", "c:/ws/one.txt"];
});
afterAll(() => {
  fs.rmSync(pc.disk, { recursive: true, force: true });
});
beforeEach(() => {
  vi.spyOn(process, "cwd").mockReturnValue("C:\\app");
  vi.stubEnv("PATH", "C:\\Windows\\System32");
  // A home folder kept on a share and mapped to a drive letter, as a domain sets it up.
  vi.stubEnv("HOMEDRIVE", "H:");
  vi.stubEnv("HOMESHARE", `\\\\${HOST}\\home\\someone`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Every way to name a file on another machine, or one a name on `C:\` leads to there. */
const ELSEWHERE = [
  `\\\\${HOST}\\share\\notes.txt`,
  `//${HOST}/share/notes.txt`,
  `\\/${HOST}/share\\notes.txt`,
  `\\\\?\\UNC\\${HOST}\\share\\notes.txt`,
  `\\\\.\\UNC\\${HOST}\\share\\notes.txt`,
  `\\??\\UNC\\${HOST}\\share\\notes.txt`,
  `file://${HOST}/share/notes.txt`,
  `file:////${HOST}/share/notes.txt`,
  "file:///C:/links/share/notes.txt",
  // A Linux in Windows and its older name, and the other end of a remote session.
  "\\\\wsl.localhost\\Ubuntu\\home\\me\\notes.txt",
  "\\\\wsl$\\Ubuntu\\home\\me\\notes.txt",
  "\\\\tsclient\\C\\notes.txt",
  "H:\\notes.txt",
  "C:\\links\\share\\notes.txt",
  "C:/links/share/notes.txt",
  "C:\\links\\share",
  "C:\\ws\\..\\links\\share\\notes.txt",
  "away\\notes.txt",
  "one.txt",
];

type Call = readonly [tool: string, input: Record<string, unknown>];

const commands = (path: string): string[] => [
  `type ${path}`,
  `type < ${path}`,
  `del ${path}`,
  `rmdir /s /q ${path}`,
  `rm -rf ${path}`,
  `move plain.txt ${path}`,
  `move ${path} plain.txt`,
  `copy plain.txt ${path}`,
  `ren ${path} b.txt`,
  `mkdir ${path}`,
  `echo hi > ${path}`,
  `echo hi >> ${path}`,
  `sed -i s/a/b/ ${path}`,
  `mklink C:\\ws\\n.txt ${path}`,
  `cd ${path} && del a.txt`,
  `git -C ${path} log`,
  `python ${path}`,
  path,
  `powershell -c "Remove-Item ${path}"`,
];

const callsWith = (path: string): Call[] => [
  [TOOLS.writeFile, { path, content: "new" }],
  [TOOLS.readFile, { path }],
  [TOOLS.findFiles, { folder: path, query: "x" }],
  [TOOLS.open, { target: path }],
  [TOOLS.phone, { action: "send_file", path }],
  [TOOLS.remote, { action: "send_file", machine: "nas", local: path, path: "/tmp/n" }],
  ...commands(path).map((command): Call => [TOOLS.runCommand, { command }]),
  [TOOLS.remote, { action: "run", machine: "nas", command: `type ${path}` }],
  [TOOLS.startMission, { title: "x", command: `del ${path}` }],
  [TOOLS.spawnIsolatedWorker, { title: "x", command: `del ${path}` }],
  [TOOLS.rlmPythonRepl, { code: "RESULT = 1", files: [path] }],
  [TOOLS.summarizeLecture, { path }],
  [TOOLS.batchOrganize, { scope: "custom", path, dryRun: false }],
  ["plugin:com.example.kind:step", { path }],
  ["mcp:files.edit_file", { path, oldText: "a", newText: "b" }],
];

type Question = Parameters<ToolHost["ask"]>[0];

interface Place {
  workspace: string;
  home: string;
}
const HERE: Place = { workspace: "C:\\ws", home: "C:\\Users\\me" };

/** A host whose user answers `yes`, and the questions put to him. */
function hostAt(place: Place, yes = false): { host: ToolHost; asked: Question[]; before: string[] } {
  const asked: Question[] = [];
  const before: string[] = [];
  const machine = { name: "nas", host: "127.0.0.1", user: "tester" };
  const policy = {
    ...place,
    maySeeScreen: true,
    windows: () => Promise.resolve([]),
    ownApps: [],
    findMachine: () => machine,
    machines: () => [machine],
    pluginAction: () => ({ readsLocalData: false, reachesOffMachine: false }),
    pluginPolicy: () => ({ decision: "ask", reason: "x", sensitive: false }),
  } as unknown as PolicyContext;
  const host = {
    policy: () => policy,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    step: () => 1,
    snapshotBeforeChange: () => Promise.resolve(null),
    snapshotsAvailable: () => Promise.resolve(),
    ask: (question: Question) => {
      asked.push(question);
      before.push(...pc.reached);
      return Promise.resolve(yes);
    },
  } as unknown as ToolHost;
  return { host, asked, before };
}

/** Puts a call to the gate, with a no to every question; what it reached on another machine. */
async function put([tool, input]: Call, place = HERE): Promise<{ reached: string[]; asked: Question[] }> {
  const { host, asked } = hostAt(place);
  const call = guarded<Record<string, unknown>>(host, tool, () => tool, () => Promise.resolve("ran"));
  return { reached: await reachedWhile(() => call(input)), asked };
}

describe("before the user has said yes, nothing looks at another machine", () => {
  it.each(ELSEWHERE)("whatever she wants to do with %s", async (path) => {
    for (const call of callsWith(path)) {
      const { reached, asked } = await put(call);
      expect({ call, reached, asked: asked.length }).toEqual({ call, reached: [], asked: 1 });
    }
  });

  it("nor when her own folder or the user's is on one", async () => {
    const places: Place[] = [
      { ...HERE, workspace: `\\\\${HOST}\\share\\ws` },
      { ...HERE, workspace: "C:\\links\\share" },
      { ...HERE, home: `\\\\${HOST}\\home\\me` },
      { ...HERE, home: "H:\\" },
    ];
    for (const place of places) {
      for (const path of ["notes.txt", "~\\notes.txt", "C:\\ws\\plain.txt", ELSEWHERE[0] ?? ""]) {
        for (const call of callsWith(path)) {
          expect({ place, call, ...(await put(call, place)) }).toMatchObject({ place, call, reached: [] });
        }
      }
    }
  });

  it("and the question to save a file there says that it can't tell", async () => {
    for (const path of ELSEWHERE) {
      const { asked } = await put([TOOLS.writeFile, { path, content: "new text" }]);
      const [question] = asked;
      expect({ path, title: question?.title, facts: question?.facts }).toMatchObject({
        path,
        title: "Save this file?",
        facts: { title: "Save this file?", undo: UNDO.unknown, sent: SENT.unknown },
      });
      // The whole new text is shown, and nothing is said of what stands there now.
      expect(question?.facts?.exact.text).toContain("new text");
      const card = question?.actionPreview?.impactCard;
      expect(card).toMatchObject({ snapshotAvailable: false, counterfactualSummary: expect.stringContaining("not looked at") });
      expect(card?.blastRadiusLabel).not.toMatch(/local only/i);
    }
  });

  it("while a file on this PC is still looked at, compared and copied", async () => {
    const [replaced] = (await put([TOOLS.writeFile, { path: "~\\notes.txt", content: "new\n" }])).asked;
    expect(replaced?.facts).toMatchObject({ title: 'Replace "notes.txt" with a new version?', undo: UNDO.copy });
    expect(replaced?.diff).toMatch(/-old\n\+new/);
    expect(replaced?.actionPreview?.impactCard).toMatchObject({
      snapshotAvailable: true,
      counterfactualDiff: expect.stringMatching(/-old\n\+new/),
    });
    const [made] = (await put([TOOLS.writeFile, { path: "C:\\Users\\me\\new.txt", content: "new\n" }])).asked;
    expect(made?.facts).toMatchObject({ title: 'Save "new.txt" as a new file?', undo: UNDO.copy });
  });
});

describe("after the user has said yes", () => {
  it.each([
    ["write_file", { path: ELSEWHERE[0], content: "new" }],
    ["write_file", { path: "C:\\links\\share\\notes.txt", content: "new" }],
    ["read_file", { path: ELSEWHERE[0] }],
  ])("%s looks where it has to, and not before", async (tool, input) => {
    const { host, asked, before } = hostAt(HERE, true);
    const made = createWorkspaceAndWebTools(host)[tool] as { handler: (input: unknown) => Promise<string> };
    const reached = await reachedWhile(() => made.handler(input));
    expect(asked).toHaveLength(1);
    expect(before).toEqual([]);
    expect(reached.length).toBeGreaterThan(0);
  });
});

describe("the undo copies of a change", () => {
  const policy: PolicyContext = { ...HERE };
  const there = "C:\\links\\share\\a.txt";
  const plans: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    [
      "a place there",
      () => planUndoCopies([{ path: there, includeIfMissing: true }], policy, { beforeYes: true }),
      () => planUndoCopies([{ path: there, includeIfMissing: true }], policy),
    ],
    [
      "a source there",
      () => planUndoCopies([{ path: "b.txt", from: [there], includeIfMissing: true }], policy, { beforeYes: true }),
      () => planUndoCopies([{ path: "b.txt", from: [there], includeIfMissing: true }], policy),
    ],
    [
      "a file that is read there",
      () => planUndoCopies([{ path: "b.txt", includeIfMissing: true }], policy, { reads: [there], beforeYes: true }),
      () => planUndoCopies([{ path: "b.txt", includeIfMissing: true }], policy, { reads: [there] }),
    ],
  ];
  it.each(plans)("are planned for a question without a look at %s, and with one after the yes", async (_, question, change) => {
    let plan: unknown;
    expect(await reachedWhile(async () => (plan = await question()))).toEqual([]);
    expect(plan).toMatchObject({ whole: false });
    expect(await reachedWhile(change)).not.toEqual([]);
  });

  it("are planned the same way for a command", async () => {
    const command = `del ${there}`;
    expect(await reachedWhile(() => planCommandCopies(command, policy, null, { beforeYes: true }))).toEqual([]);
    // What is on this PC is promised as ever.
    expect(await planCommandCopies("del plain.txt", policy, null, { beforeYes: true })).toEqual(
      await planCommandCopies("del plain.txt", policy, null),
    );
  });
});

it("a source that lies on another machine is not looked at to see whether it is a link", async () => {
  const pick = { path: "C:\\ws\\plain.txt", pattern: null, namesMayBeOptions: false, from: ["C:\\links\\share\\a.txt"] };
  const reached = await reachedWhile(() =>
    lookAtPicks([{ kind: "write", picks: [pick], folders: false }], { ...HERE, mayLook: () => true }),
  );
  expect(reached).toEqual([]);
});

describe("work that is planned or run without a question", () => {
  const envelope = (...allowedWriteRoots: string[]): Parameters<typeof checkPathWithinMissionEnvelope>[0] =>
    ({ payload: { allowedWriteRoots } }) as unknown as Parameters<typeof checkPathWithinMissionEnvelope>[0];

  it("a mission's step does not look outside the folders the user signed for", async () => {
    for (const path of ELSEWHERE.filter((one) => /^(?:[\\/]|[A-Z]:)/.test(one))) {
      let within: { allowed: boolean; reason: string | null } | undefined;
      const reached = await reachedWhile(() => {
        within = checkPathWithinMissionEnvelope(envelope("C:\\ws"), path);
      });
      expect({ path, reached, allowed: within?.allowed }).toEqual({ path, reached: [], allowed: false });
      expect(within?.reason).toContain("is outside signed Mission Envelope CoW write bounds");
    }
    expect(checkPathWithinMissionEnvelope(envelope("C:\\ws"), "C:\\ws\\new\\a.txt")).toMatchObject({ allowed: true });
    // The user's own choice of a folder on a share is one to work in, and no other one there is.
    const share = `\\\\${HOST}\\share\\project`;
    expect(checkPathWithinMissionEnvelope(envelope(share), `${share}\\a.txt`).allowed).toBe(true);
    const outside = await reachedWhile(() => {
      expect(checkPathWithinMissionEnvelope(envelope(share), `\\\\${HOST}\\share\\other\\a.txt`).allowed).toBe(false);
      expect(checkPathWithinMissionEnvelope(envelope(share), "\\\\203.0.113.9\\share\\project\\a.txt").allowed).toBe(false);
    });
    expect(outside).toEqual([]);
  });

  it("a goal is taken apart without following a link that leads away", async () => {
    const goal = "Write a summary of README.md to away/notes.md";
    const reached = await reachedWhile(() => decomposeGoalToHtnDag({ goal, workspaceRoots: ["C:\\ws"] }));
    expect(reached).toEqual([]);
  });

  it("a mission's look over its folder names a link that leads away, and does not follow it", async () => {
    const dataDir = "C:\\app\\data";
    fs.mkdirSync(`${pc.disk}/app/data`);
    const encryptedStore = new EncryptedStore({ dataDir, passphrase: "a test only" });
    const engine = new DurableHtnEngine({ dataDir, encryptedStore });
    await engine.createMission({
      missionId: "m1",
      title: "x",
      goal: "Update plain.txt",
      approvedByUser: true,
      maxDurationMs: 30 * 60_000,
      maxTokens: 100_000,
      maxLanCalls: 10,
      maxRetriesPerNode: 3,
      allowedWriteRoots: ["C:\\ws"],
    });
    let seen: readonly string[] = [];
    const reached = await reachedWhile(async () => {
      seen = (await engine.reconcileMissionGroundTruth("m1")).violations;
    });
    expect(reached).toEqual([]);
    // Both links are named by where they lead, and neither place is one the user signed for.
    expect(seen).toHaveLength(2);
    for (const line of seen) expect(line).toMatch(/^Path "\/\/198\.51\.100\.7\/share.*is outside signed/);
  });

  it("a scout refuses a link that leads away, and does not follow it to find out", async () => {
    const scouts = createSafeReadOnlyScoutTools({ workspaceDir: "C:\\ws", policyContext: { ...HERE } });
    const run = async (tool: string, input: unknown): Promise<string> =>
      String((await scouts[tool]?.(input, {} as never) as { output: unknown } | undefined)?.output);
    for (const path of ["away\\notes.txt", "one.txt", "C:\\links\\share\\notes.txt", ELSEWHERE[0] ?? ""]) {
      let said = "";
      const reached = await reachedWhile(async () => (said = await run("read_file", { path })));
      expect({ path, reached, said }).toEqual({ path, reached: [], said: expect.stringContaining("Network/UNC paths are refused") });
    }
    expect(await run("read_file", { path: "plain.txt" })).toContain("here");
  });
});
