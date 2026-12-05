import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HerStore } from "../src/core/store.ts";
import {
  SnapshotSealingUnavailableError,
  SnapshotUndoManager,
  type UndoResult,
} from "../src/core/snapshotUndo.ts";
import type { Brain } from "../src/core/brain.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { createDaemonWorkflowStepExecutor } from "../src/core/workflowRunner.ts";
import type { WorkflowSpec, WorkflowStep } from "../src/core/workflowRecorder.ts";
import {
  cleanUpRigs,
  listFiles,
  makeRig,
  newDaemon,
  rpc,
  scriptModel,
  writeThroughHerTool,
} from "./helpers/keysAndCopiesRig.ts";

/**
 * The undo copies are copies of the user's own files. Her daemon makes its snapshot manager
 * with her store, so they are sealed; should that store ever be missing when the manager is
 * made, no copy may be written plain under her data folder instead: the snapshot is refused,
 * with the reason, and so is an undo. A manager that keeps plain copies exists only for the
 * tests that ask for it by name.
 */

afterEach(cleanUpRigs);

/** Her store as the safety subsystem would see it if it had no key to seal with. */
function withoutItsKey(store: HerStore): HerStore {
  return new Proxy(store, {
    get(target, property) {
      if (property === "getEncryptedStore") return () => null;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** A daemon whose safety subsystem is started without her store (the context it is given lacks it). */
/** What answers her permission prompts in these tests, as the user would; none by default. */
let answerPrompt: ((event: BrainEvent, brain: Brain) => void) | null = null;

function daemonWhoseSafetyHasNoStore(rig: Parameters<typeof newDaemon>[0]): AstraDaemon {
  const daemon = newDaemon(rig, {
    uiBridge: {
      onBrainEvent: (event) => {
        const brain = daemon.getBrain();
        if (answerPrompt && brain) answerPrompt(event, brain);
      },
      // A workflow step that asks is allowed, as the user would.
      onAskUserStep: () => Promise.resolve(true),
    },
  });
  const register = daemon.registerSubsystem.bind(daemon);
  daemon.registerSubsystem = (name, hooks) => {
    if (name !== "safety" || !hooks.start) {
      register(name, hooks);
      return;
    }
    const start = hooks.start.bind(hooks);
    register(name, {
      ...hooks,
      start: (ctx) => start({ ...ctx, encryptedStore: undefined, store: withoutItsKey(ctx.store) }),
    });
  };
  return daemon;
}

/** What her action log recorded for each use of `tool`, newest first. */
function outcomesOf(daemon: AstraDaemon, tool: string): string[] {
  return (daemon.getActionLog()?.query({ tool }) ?? []).map((entry) => entry.outcome);
}

/** Runs `command` through her own command tool, as she would, and returns what the tool said. */
async function commandThroughHerTool(daemon: AstraDaemon, command: string): Promise<string> {
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon did not start her Brain.");
  const script = scriptModel(daemon);
  let said = "";
  script.onPrompt = async ({ functions }) => {
    said = String(await functions["run_command"]?.handler({ command, why: "test" }));
    return "Done.";
  };
  // The user allows the command when asked, so what stops it can only be the missing copy.
  let asked = false;
  answerPrompt = (event, answering) => {
    if (event.type !== "permission") return;
    asked = true;
    answering.answerPermission(event.request.id, "allow");
  };
  try {
    expect(brain.send("Run that please.")).toBe(true);
    await brain.whenIdle();
  } finally {
    answerPrompt = null;
  }
  expect(asked).toBe(true);
  return said;
}

describe("undo copies without her store", () => {
  it("are refused with the reason, and nothing is copied plain under her data folder", async () => {
    const rig = await makeRig("astra-zp-snap-nostore-");
    const daemon = daemonWhoseSafetyHasNoStore(rig);
    await daemon.start();
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, "CanaryNoStoreDraftWalrus\n");

    const { said, snapshotId } = await writeThroughHerTool(daemon, file, "Her rewrite.\n");
    // A change that could not be undone is not made: she says why, and the file is as it was.
    expect(said).toMatch(/^That failed: this write was not made/);
    expect(said).toContain("never kept unsealed");
    expect(snapshotId).toBeNull();
    expect(await readFile(file, "utf8")).toBe("CanaryNoStoreDraftWalrus\n");
    // And it is recorded as not done, so nothing that reads her record takes it for done.
    expect(outcomesOf(daemon, "write_file")).toEqual(["failed"]);

    // Her command tool is held to the same: a command that would change the file is not run.
    const ran = await commandThroughHerTool(
      daemon,
      `printf 'by a command' > ${JSON.stringify(file)}`,
    );
    expect(ran).toMatch(/^That failed: this command was not made/);
    expect(await readFile(file, "utf8")).toBe("CanaryNoStoreDraftWalrus\n");
    // So is one whose files cannot be named before it runs (here a shell variable), which
    // would otherwise run with only a warning that it cannot be undone.
    const unnamed = await commandThroughHerTool(
      daemon,
      `f=${JSON.stringify(file)}; printf 'by a variable' > "$f"`,
    );
    expect(unnamed).toMatch(/^That failed: this command was not made/);
    expect(await readFile(file, "utf8")).toBe("CanaryNoStoreDraftWalrus\n");
    expect(outcomesOf(daemon, "run_command")).toEqual(["failed", "failed"]);

    // A saved workflow's write step stops there too: the step fails, so no later step runs.
    const step = {
      id: "step-write",
      tool: "write_file",
      args: { path: file, content: "by a workflow" },
    } as unknown as WorkflowStep;
    const stepped = await createDaemonWorkflowStepExecutor(daemon)({
      workflow: { id: "wf-nostore", name: "No store", steps: [step] } as unknown as WorkflowSpec,
      step,
      renderedArgs: step.args,
      params: {},
      dryRun: false,
      invocation: { tool: "write_file", input: step.args },
    });
    expect(stepped.ok).toBe(false);
    expect(stepped.error).toMatch(/^That failed: this write was not made/);
    expect(await readFile(file, "utf8")).toBe("CanaryNoStoreDraftWalrus\n");
    const snapshotRoot = join(rig.dataDir, "snapshots");
    expect(listFiles(snapshotRoot)).toEqual([]);

    const manager = daemon.getSafetyHandle()?.snapshotUndo;
    if (!manager) throw new Error("The safety subsystem made no snapshot manager.");
    await expect(
      manager.capturePreChange({
        tool: "write_file",
        paths: [file],
        reason: "write_file",
        workspace: rig.workspace,
      }),
    ).rejects.toBeInstanceOf(SnapshotSealingUnavailableError);
    const undone = (await rpc(daemon, "safety.undo", {
      snapshotId: "snap-0123456789abcdef01234567",
    })) as UndoResult;
    expect(undone.ok).toBe(false);
    expect(undone.error).toMatch(/sealed/i);
    expect(listFiles(snapshotRoot)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("CanaryNoStoreDraftWalrus\n");
  }, 120_000);

  it("a manager made with no store and no opt-in keeps no copy at all", async () => {
    const rig = await makeRig("astra-zp-snap-nostore-direct-");
    const snapshotRoot = join(rig.dataDir, "snapshots");
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, "CanaryNoStoreDirectNarwhal\n");
    const manager = new SnapshotUndoManager({ snapshotRoot, home: rig.root });
    await expect(
      manager.capturePreChange({
        tool: "write_file",
        paths: [file],
        reason: "write_file",
        workspace: rig.workspace,
      }),
    ).rejects.toBeInstanceOf(SnapshotSealingUnavailableError);
    await expect(manager.listSnapshots()).rejects.toBeInstanceOf(SnapshotSealingUnavailableError);
    expect(existsSync(snapshotRoot)).toBe(false);
  });
});
