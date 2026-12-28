import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSubWorkerCowHandlers } from "../src/daemon/handlers/subWorkerCowHandlers.ts";
import { createSubWorkerCowIpc } from "../src/main/subWorkerCowIpc.ts";
import type {
  IsolatedWorkerWorktreeView,
  SubWorkerCowAcceptProgramsRequest,
  SubWorkerCowActionResult,
  SubWorkerCowMergeWorktreeRequest,
  SubWorkerCowSnapshot,
  SubWorkerCowWorkbenchBridge,
} from "../src/shared/v72SubWorkerCowIpc.ts";

/** The Workbench card for a worker's copy: what it says, which button works, and what a click asks. */

const DIGEST = "ab".repeat(32);

const FINISHED: IsolatedWorkerWorktreeView = {
  missionId: "iw-1",
  branch: "astra/mission-iw-1",
  baseBranch: "main",
  repoRoot: "/repo",
  createdAt: "2026-12-24T10:00:00.000Z",
  hasChanges: true,
  changedFiles: ["app.ts", "my notes.txt"],
  stat: "",
  unifiedDiff: "+one line",
  truncated: false,
  diffDigest: DIGEST,
  worktreePath: "/copies/iw-1-00000000",
  running: false,
  onOwnBranch: true,
  actualBranch: "astra/mission-iw-1",
  unshownCommits: 0,
  cutFiles: [],
  unreadableFiles: [],
  ignoredPaths: [],
  ignoredCount: 0,
};

const SNAPSHOT: SubWorkerCowSnapshot = {
  handsOff: false,
  vaultLocked: false,
  vramTier: "16gb",
  maxLocalDecodeSlots: 1,
  decodeSerialized: true,
  constrainedVramMaxDecodeSlots: 1,
  activeWorkers: 0,
  activeChildProcesses: 0,
  pendingCowProposals: 0,
  linuxBwrapAvailable: false,
  wasi03Available: false,
  wasmtimeVersion: null,
  workers: [],
  cowProposals: [],
  isolatedWorktrees: [],
  codeActRuns: [],
  lastAbort: null,
  lastUpdatedAtMs: 0,
};

/** The panel's module needs a browser's types, which this project's tests do not load. */
interface PanelModule {
  renderWorkbenchSubWorkerCowDiffPanel(
    container: HTMLElement,
    snapshot: SubWorkerCowSnapshot,
    uiState: { scriptDraft: string },
    ops: {
      subWorkerCow: SubWorkerCowWorkbenchBridge;
      setStatus(message: string): void;
      refresh(): Promise<void>;
    },
  ): void;
}

const panelPath = "../src/renderer/src/workbench/subWorkerCowDiff.ts";
const { renderWorkbenchSubWorkerCowDiffPanel } = (await import(panelPath)) as PanelModule;

const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
let page: Window;

beforeEach(() => {
  page = new Window();
  Object.defineProperty(globalThis, "document", { value: page.document, configurable: true });
});

afterEach(async () => {
  if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
  else Reflect.deleteProperty(globalThis, "document");
  await page.happyDOM.close();
});

interface Shown {
  row: HTMLElement;
  text(): string;
  button(
    kind: `${"Merge" | "Cleanup" | "Programs"}${"" | "Confirm" | "Keep"}`,
  ): HTMLButtonElement | null;
  merges: SubWorkerCowMergeWorktreeRequest[];
  accepted: SubWorkerCowAcceptProgramsRequest[];
  discarded: string[];
}

function show(
  worktree: Partial<IsolatedWorkerWorktreeView>,
  snapshot: Partial<SubWorkerCowSnapshot> = {},
): Shown {
  const merges: SubWorkerCowMergeWorktreeRequest[] = [];
  const discarded: string[] = [];
  const accepted: SubWorkerCowAcceptProgramsRequest[] = [];
  const done: SubWorkerCowActionResult = { ok: true, code: "OK", message: "done" };
  const bridge = {
    mergeIsolatedWorktree: (request: SubWorkerCowMergeWorktreeRequest) => {
      merges.push(request);
      return Promise.resolve(done);
    },
    cleanupIsolatedWorktree: (missionId: string) => {
      discarded.push(missionId);
      return Promise.resolve(done);
    },
    acceptProjectPrograms: (request: SubWorkerCowAcceptProgramsRequest) => {
      accepted.push(request);
      return Promise.resolve(done);
    },
  } as unknown as SubWorkerCowWorkbenchBridge;
  const container = page.document.createElement("div");
  page.document.body.append(container);
  renderWorkbenchSubWorkerCowDiffPanel(
    container,
    { ...SNAPSHOT, ...snapshot, isolatedWorktrees: [{ ...FINISHED, ...worktree }] },
    { scriptDraft: "" },
    { subWorkerCow: bridge, setStatus: () => undefined, refresh: () => Promise.resolve() },
  );
  const row = container.querySelector("[data-isolated-mission-id]") as HTMLElement | null;
  if (!row) throw new Error("Expected a card for the copy");
  const attribute = {
    Merge: "data-isolated-merge",
    MergeConfirm: "data-isolated-merge-confirm",
    MergeKeep: "data-isolated-merge-keep",
    Cleanup: "data-isolated-cleanup",
    CleanupConfirm: "data-isolated-cleanup-confirm",
    CleanupKeep: "data-isolated-cleanup-keep",
    Programs: "data-isolated-programs",
    ProgramsConfirm: "data-isolated-programs-confirm",
    ProgramsKeep: "data-isolated-programs-keep",
  };
  return {
    row,
    text: () => row.textContent ?? "",
    button: (kind) => row.querySelector(`[${attribute[kind]}]`) as HTMLButtonElement | null,
    merges,
    discarded,
    accepted,
  };
}

describe("the card of a worker's copy", () => {
  it("merges finished work on one click, bound to what was shown", () => {
    const card = show({});
    const merge = card.button("Merge");
    expect(merge?.textContent).toBe("Approve & Merge (PC-Only)");
    expect(merge?.disabled).toBe(false);
    expect(card.text()).not.toMatch(/still running|left its own branch|Not shown|can't|Ignored/);
    merge?.click();
    expect(card.merges).toEqual([
      { missionId: "iw-1", expectedDiffDigest: DIGEST, ownerConfirmed: true },
    ]);
  });

  it("asks once before it discards, and names what would be lost", () => {
    const card = show({ ignoredPaths: ["out/"] });
    expect(card.text()).not.toContain("Discard this copy for good?");
    card.button("Cleanup")?.click();
    expect(card.discarded).toEqual([]);
    expect(card.text()).toContain("You will lose the changes to: app.ts, my notes.txt.");
    expect(card.text()).toContain("Files git ignores go too: out/.");
    // One thing to answer at a time: the merge button is not beside the question.
    expect(card.button("Merge")).toBeNull();

    card.button("CleanupKeep")?.click();
    expect(card.discarded).toEqual([]);
    expect(card.text()).not.toContain("Discard this copy for good?");
    expect(card.button("Merge")).not.toBeNull();

    card.button("Cleanup")?.click();
    card.button("CleanupConfirm")?.click();
    expect(card.discarded).toEqual(["iw-1"]);
  });

  it("lets programs run only after it showed each one and he said that they are his", () => {
    const programs = [
      { name: "filter.x.clean", value: "sh x.sh" },
      { name: "gpg.program", value: "gpg\u202e\nmore" },
    ];
    const card = show({ laterPrograms: programs });
    expect(card.text()).toContain("a worker may have put there: filter.x.clean, gpg.program.");
    expect(card.text()).not.toContain("sh x.sh");
    // It stands in the way of nothing.
    expect(card.button("Merge")?.disabled).toBe(false);
    card.button("Programs")?.click();
    expect(card.accepted).toEqual([]);
    expect(card.button("Merge")).toBeNull();
    const list = [...card.row.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(list).toContain("filter.x.clean = sh x.sh\ngpg.program = gpg\\u{202e}\\u{a}more");
    card.button("ProgramsKeep")?.click();
    expect(card.accepted).toEqual([]);
    card.button("Programs")?.click();
    card.button("ProgramsConfirm")?.click();
    expect(card.accepted).toEqual([{ missionId: "iw-1", programs, ownerConfirmed: true }]);

    expect(show({ laterPrograms: [] }).button("Programs")).toBeNull();
    expect(show({}).button("Programs")).toBeNull();
    for (const off of [{ vaultLocked: true }, { handsOff: true }]) {
      expect(show({ laterPrograms: programs }, off).button("Programs")?.disabled).toBe(true);
    }
  });

  it("shortens a long list of files, and says so when nothing or something unknown is lost", () => {
    const many = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);
    const long = show({ changedFiles: many });
    long.button("Cleanup")?.click();
    expect(long.text()).toMatch(/lose the changes to: f00\.txt, .*f19\.txt and 5 more\./);

    expect(long.text()).toMatch(/Files: f00\.txt, .*f19\.txt and 5 more/);

    // The list of ignored files comes cut already, with the number of them all.
    const logs = Array.from({ length: 50 }, (_, i) => `r${i}.log`);
    const ignored = show({ ignoredPaths: logs, ignoredCount: 400 });
    ignored.button("Cleanup")?.click();
    expect(ignored.text()).toContain("r19.log and 380 more.");
    const older = show({ ignoredPaths: logs.slice(0, 21), ignoredCount: undefined });
    expect(older.text()).toContain("r19.log and 1 more");

    const empty = show({ hasChanges: false, changedFiles: [], unifiedDiff: "" });
    expect(empty.button("Merge")).toMatchObject({ disabled: true, textContent: "Nothing to Merge" });
    empty.button("Cleanup")?.click();
    expect(empty.text()).toContain("It holds no changes to your project.");

    const broken = show({ problem: "not a git repository", diffDigest: "", changedFiles: [] });
    expect(broken.button("Merge")?.disabled).toBe(true);
    expect(broken.text()).toContain("CAN'T BE READ");
    broken.button("Cleanup")?.click();
    expect(broken.text()).toContain("what you would lose is not known");
    expect(broken.button("CleanupConfirm")?.disabled).toBe(false);
  });

  it("asks once before it merges what the diff does not show in full", () => {
    const cut = show({ truncated: true, cutFiles: ["package-lock.json"], onOwnBranch: false });
    expect(cut.button("Merge")).toMatchObject({
      disabled: false,
      textContent: "Merge Without Seeing All…",
    });
    cut.button("Merge")?.click();
    expect(cut.merges).toEqual([]);
    expect(cut.text()).toContain(
      'Not shown in full: package-lock.json. You can look at them in /copies/iw-1-00000000 first. Merge everything into "main" as it is?',
    );
    cut.button("MergeKeep")?.click();
    expect(cut.merges).toEqual([]);
    cut.button("Merge")?.click();
    cut.button("MergeConfirm")?.click();
    expect(cut.merges).toEqual([
      {
        missionId: "iw-1",
        expectedDiffDigest: DIGEST,
        ownerConfirmed: true,
        mergeInspectedCommit: true,
        mergeNotShownInFull: true,
      },
    ]);

    // An older daemon does not say what is cut, and would refuse.
    expect(show({ truncated: true, cutFiles: undefined }).button("Merge")?.disabled).toBe(true);
    for (const held of [{ running: true }, { hasChanges: false }, { diffDigest: "" }]) {
      const card = show({ truncated: true, cutFiles: ["a.js"], ...held });
      expect(card.button("Merge")?.disabled, JSON.stringify(held)).toBe(true);
    }
  });

  it("says what is left running or on no branch, and what that means for a merge and a discard", () => {
    const background = show({ backgroundRunning: true, ignoredPaths: ["out/"], ignoredCount: 1 });
    expect(background.text()).toContain("something it started is still running in this copy");
    expect(background.text()).toContain("Ignored by git, so not merged: out/");
    expect(background.button("Merge")?.disabled).toBe(false);
    background.button("Cleanup")?.click();
    expect(background.text()).toContain("still running and will be stopped");

    const loose = show({ looseCommits: ["0123456789abcdef0123456789abcdef01234567"] });
    expect(loose.text()).toContain("on no branch, not shown and not merged: 0123456789ab.");
    loose.button("Cleanup")?.click();
    expect(loose.text()).toContain("Commits that are on no branch go too: 0123456789ab.");
    expect(show({ looseCommits: [] }).text()).not.toMatch(/on no branch|still running/);
  });

  it("holds back the merge while the worker runs or a file can't be carried, and says why", () => {
    const running = show({ running: true });
    expect(running.button("Merge")).toMatchObject({
      disabled: true,
      textContent: "Worker Still Running",
    });
    running.button("Cleanup")?.click();
    expect(running.text()).toContain("still running and will be stopped");

    const cut = show({ truncated: true, cutFiles: ["big.js"] });
    expect(cut.text()).toContain(
      "Not shown in full: big.js. Look at them in /copies/iw-1-00000000.",
    );
    const unreadable = show({
      truncated: true,
      cutFiles: ["big.js"],
      unreadableFiles: ["locked.db"],
    });
    expect(unreadable.button("Merge")?.disabled).toBe(true);
    expect(unreadable.text()).toMatch(/A merge can't carry these files.*locked\.db/);

    for (const state of [{ handsOff: true }, { vaultLocked: true }]) {
      const held = show({}, state);
      expect(held.button("Merge")?.disabled).toBe(true);
      expect(held.button("Cleanup")?.disabled).toBe(true);
    }
  });

  it("says before a merge that it deletes what git ignores", () => {
    const card = show({ ignoredPaths: ["out/"], ignoredCount: 1 });
    expect(card.text()).toContain(
      "Ignored by git, so not merged, and deleted with this copy after a merge: out/",
    );
    expect(card.button("Merge")?.disabled).toBe(false);
  });

  it("says when it can't tell whether a worker has ended, and leaves the choice to the owner", () => {
    const card = show({ workerUnknown: true });
    expect(card.text()).toContain("can't tell whether this worker ended");
    expect(card.button("Merge")?.disabled).toBe(false);
    card.button("Cleanup")?.click();
    expect(card.text()).toContain("Its worker may still be at work.");
    expect(show({}).text()).not.toContain("can't tell");
  });

  it("explains a worker that left its branch, and merges what is shown when told to", () => {
    const moved = show({ onOwnBranch: false, actualBranch: "fix/login", unshownCommits: 2 });
    expect(moved.text()).toContain('worked on "fix/login"');
    expect(moved.text()).toMatch(/not shown here: 2/);
    const merge = moved.button("Merge");
    expect(merge?.textContent).toBe("Merge What Is Shown (PC-Only)");
    merge?.click();
    expect(moved.merges).toEqual([
      {
        missionId: "iw-1",
        expectedDiffDigest: DIGEST,
        ownerConfirmed: true,
        mergeInspectedCommit: true,
      },
    ]);
    moved.button("Cleanup")?.click();
    expect(moved.text()).toContain('What was committed on "fix/login" stays on that branch.');
    expect(show({ onOwnBranch: false, actualBranch: null }).text()).toContain("worked without one");
  });

  it("works with the few fields an older daemon sends", () => {
    const { missionId, branch, baseBranch, repoRoot, createdAt, stat, unifiedDiff } = FINISHED;
    const old = show({});
    expect(old.button("Merge")?.disabled).toBe(false);
    const container = page.document.createElement("div");
    renderWorkbenchSubWorkerCowDiffPanel(
      container,
      {
        ...SNAPSHOT,
        isolatedWorktrees: [
          {
            missionId,
            branch,
            baseBranch,
            repoRoot,
            createdAt,
            stat,
            unifiedDiff,
            hasChanges: true,
            changedFiles: ["app.ts"],
            truncated: false,
            diffDigest: DIGEST,
          },
        ],
      },
      { scriptDraft: "" },
      {
        subWorkerCow: {} as SubWorkerCowWorkbenchBridge,
        setStatus: () => undefined,
        refresh: () => Promise.resolve(),
      },
    );
    expect(container.textContent).toContain("PENDING MERGE");
    expect(container.textContent).toContain("Approve & Merge (PC-Only)");
  });

  it("carries the owner's word through the main process, and only a true one", async () => {
    const seen: SubWorkerCowMergeWorktreeRequest[] = [];
    const ipc = createSubWorkerCowIpc({
      config: {} as never,
      isAuthorizedSender: () => true,
      subWorkerCow: () =>
        ({
          mergeIsolatedWorktree: (request: SubWorkerCowMergeWorktreeRequest) => {
            seen.push(request);
            return Promise.resolve({ ok: true, code: "MERGED", message: "" });
          },
        }) as never,
    });
    const click = { missionId: "iw-1", expectedDiffDigest: DIGEST, ownerConfirmed: true };
    for (const word of ["mergeInspectedCommit", "mergeNotShownInFull"] as const) {
      seen.length = 0;
      await ipc.mergeIsolatedWorktree({ ...click, [word]: true });
      await ipc.mergeIsolatedWorktree({ ...click, [word]: "yes" });
      await ipc.mergeIsolatedWorktree(click);
      expect(seen).toEqual([{ ...click, [word]: true }, click, click]);
    }
  });
});

describe("the owner's word on the programs of his project", () => {
  const programs = [{ name: "filter.x.clean", value: "sh x.sh" }];

  it("reaches the daemon as he gave it, and nothing else does", async () => {
    const seen: unknown[] = [];
    const ipc = createSubWorkerCowIpc({
      config: {} as never,
      isAuthorizedSender: () => true,
      subWorkerCow: () =>
        ({
          acceptProjectPrograms: (request: unknown) => {
            seen.push(request);
            return Promise.resolve({ ok: true, code: "ACCEPTED", message: "" });
          },
        }) as never,
    });
    const click = { missionId: "iw-1", programs, ownerConfirmed: true };
    await ipc.acceptProjectPrograms(click);
    await ipc.acceptProjectPrograms({ ...click, ownerConfirmed: "yes" });
    expect(seen).toEqual([click, { ...click, ownerConfirmed: false }]);
    for (const wrong of [
      null,
      { ...click, missionId: "" },
      { ...click, programs: "all" },
      { ...click, programs: [{ name: "filter.x.clean" }] },
      { ...click, programs: [null] },
    ]) {
      expect((await ipc.acceptProjectPrograms(wrong)).code).toBe("INVALID_REQUEST");
    }
    expect(seen).toHaveLength(2);
  });

  it("counts only from him, with his data open and his hands on the controls", async () => {
    const accepted: unknown[] = [];
    const state = { locked: false, handsOff: false, same: true };
    const controller = createSubWorkerCowHandlers({
      config: {
        get value() {
          return { handsOff: state.handsOff };
        },
      } as never,
      isLocked: () => state.locked,
      getWorkspaceDir: () => process.cwd(),
      getMissions: () =>
        ({
          restorePersistedWorktrees: () => Promise.resolve(),
          getIsolatedWorkspace: () => ({
            acceptProjectPrograms: (...args: unknown[]) => {
              accepted.push(args);
              return Promise.resolve(state.same);
            },
          }),
        }) as never,
    });
    const call = async (params: Record<string, unknown>): Promise<string> => {
      const handler = controller.buildRpcHandlers()["subWorkerCow.acceptProjectPrograms"];
      const answer = (await handler?.(params, undefined as never)) as SubWorkerCowActionResult;
      return answer.code;
    };
    const word = { missionId: "iw-1", programs, ownerConfirmed: true };
    expect(await call({ ...word, ownerConfirmed: 1 })).toBe("OWNER_CONFIRMATION_REQUIRED");
    expect(await call({ ...word, programs: [] })).toBe("INVALID_REQUEST");
    expect(await call({ ...word, programs: [{ name: 1, value: "x" }] })).toBe("INVALID_REQUEST");
    state.locked = true;
    expect(await call(word)).toBe("VAULT_LOCKED");
    state.locked = false;
    state.handsOff = true;
    expect(await call(word)).toBe("HANDS_OFF");
    state.handsOff = false;
    expect(accepted).toEqual([]);
    expect(await call(word)).toBe("ACCEPTED");
    state.same = false;
    expect(await call(word)).toBe("PROGRAMS_CHANGED");
    expect(accepted).toEqual([
      ["iw-1", programs],
      ["iw-1", programs],
    ]);
    await controller.dispose();
  });
});

describe("the ways a worker's copy can be deleted", () => {
  it("the app keeps unmerged copies on Hands off and on closing", () => {
    const source = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");
    expect(source("src/daemon/bootstrap/shipServices.ts")).toContain(
      "preserveUnmergedWorktreesOnStop: true",
    );
    expect(source("src/core/workflowRunner/daemonSubsystem.ts")).toContain(
      "preservePendingWorktreesOnDispose: true",
    );
  });
});
