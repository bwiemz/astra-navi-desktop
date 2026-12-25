import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { FastVoiceTimerManager } from "../src/core/fastVoiceCommands.ts";
import {
  getDefaultMissionInbox,
  MissionInboxStore,
  setDefaultMissionInbox,
  type MissionInboxDeps,
  type MissionInboxSnapshot,
  type MissionInboxStatus,
} from "../src/core/missionInbox.ts";
import type { ApprovalCard } from "../src/core/missionApproval.ts";
import type { DurableMission, MissionCancelOutcome } from "../src/core/missionPlan.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { auditDataDir, textNeedles } from "./helpers/zpDataDir.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  setDefaultMissionInbox(null);
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("MissionInboxStore", () => {
  it("persists durably, separates verified vs drafted outcomes, and binds whereWereWe/stop/undo to the exact same task", async () => {
    const dir = await tempDir("astra-mission-inbox-");
    const inboxFile = join(dir, "mission-inbox.json");
    const targetFile = join(dir, "deploy.yaml");
    await writeFile(targetFile, "replicas: 1\n", "utf8");

    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const snap = await undoMgr.capturePreChange({
      tool: "write_file",
      paths: [targetFile],
      reason: "Scale staging replicas",
      workspace: dir,
    });
    await writeFile(targetFile, "replicas: 3\n", "utf8");
    await undoMgr.recordPostChange(snap.snapshotId);

    const stoppedTasks: string[] = [];
    const seenSnapshots: MissionInboxSnapshot[] = [];

    const inbox = new MissionInboxStore({
      file: inboxFile,
      snapshotUndo: undoMgr,
      onStopTask: (task) => {
        stoppedTasks.push(task.taskId);
      },
    });
    const unsub = inbox.subscribe((s) => seenSnapshots.push(s));
    cleanups.push(async () => unsub());

    await inbox.upsertTask({
      taskId: "task-scale-staging",
      title: "Scale staging replicas",
      summary: "Updating deploy.yaml from 1 to 3 replicas",
      status: "running",
      progress: "Step 1/2",
      source: "desktop",
      snapshotId: snap.snapshotId,
    });
    await inbox.recordVerifiedOutcome({
      taskId: "task-scale-staging",
      label: "Config written and linted",
      detail: "deploy.yaml validated cleanly",
      artifactPath: targetFile,
    });
    await inbox.recordDraftOutcome({
      taskId: "task-scale-staging",
      label: "Drafted Slack rollout notice",
      detail: "Not sent yet",
    });
    await inbox.setNextDecision({
      taskId: "task-scale-staging",
      kind: "approval",
      prompt: "Apply staging rollout now?",
      options: ["Approve", "Deny"],
    });

    // Verified outcomes MUST NOT include drafted/unverified items!
    const beforeSnap = inbox.snapshot();
    expect(beforeSnap.lastActionableTaskId).toBe("task-scale-staging");
    expect(beforeSnap.activeObjective?.title).toBe("Scale staging replicas");
    expect(beforeSnap.verifiedOutcomes).toHaveLength(1);
    expect(beforeSnap.verifiedOutcomes[0]?.label).toBe("Config written and linted");
    expect(beforeSnap.nextDecision?.prompt).toBe("Apply staging rollout now?");

    // "Where were we?" returns structured objective + verified + nextDecision + spokenSummary
    const recap = inbox.whereWereWe();
    expect(recap.taskId).toBe("task-scale-staging");
    expect(recap.objective?.title).toBe("Scale staging replicas");
    expect(recap.verified.map((v) => v.label)).toEqual(["Config written and linted"]);
    expect(recap.nextDecision?.prompt).toBe("Apply staging rollout now?");
    expect(recap.spokenSummary).toContain("Scale staging replicas");
    expect(recap.spokenSummary).toContain("Config written and linted");
    expect(recap.spokenSummary).toContain("Apply staging rollout now?");
    expect(recap.spokenSummary).not.toContain("Slack rollout notice");

    // Reload from disk into a fresh MissionInboxStore to prove durable persistence!
    const reloaded = new MissionInboxStore({
      file: inboxFile,
      snapshotUndo: undoMgr,
      onStopTask: (task) => {
        stoppedTasks.push(task.taskId);
      },
    });
    await reloaded.load();
    expect(reloaded.snapshot().lastActionableTaskId).toBe("task-scale-staging");
    expect(reloaded.whereWereWe().spokenSummary).toBe(recap.spokenSummary);

    // Stop that -> stops task-scale-staging AND preserves binding so "undo that" hits the exact same task
    const stopRes = await reloaded.stopActiveTask({ source: "phone", deviceName: "Pixel 9" });
    expect(stopRes.ok).toBe(true);
    expect(stopRes.taskId).toBe("task-scale-staging");
    expect(stoppedTasks).toEqual(["task-scale-staging"]);
    expect(reloaded.snapshot().activeObjective?.status).toBe("stopped");
    expect(reloaded.snapshot().lastActionableTaskId).toBe("task-scale-staging");

    // Undo that -> rolls back deploy.yaml on disk to original content!
    expect(await readFile(targetFile, "utf8")).toBe("replicas: 3\n");
    const undoRes = await reloaded.undoActiveTask({ source: "phone", deviceName: "Pixel 9" });
    expect(undoRes.ok).toBe(true);
    expect(undoRes.taskId).toBe("task-scale-staging");
    expect(undoRes.undo?.restoredPaths).toContain(targetFile);
    expect(await readFile(targetFile, "utf8")).toBe("replicas: 1\n");
    expect(reloaded.snapshot().activeObjective?.status).toBe("undone");

    // Subscriber received live updates on every mutation
    expect(seenSnapshots.length).toBeGreaterThanOrEqual(4);

    // Default registry wiring works cleanly
    setDefaultMissionInbox(reloaded);
    expect(getDefaultMissionInbox()).toBe(reloaded);
  });

  it("says of a whole task what was put back, and a yes only when all of it was", async () => {
    const dir = await tempDir("astra-mission-inbox-undo-words-");
    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const change = async (name: string): Promise<string> => {
      const path = join(dir, name);
      await writeFile(path, "before\n");
      const { snapshotId } = await undoMgr.capturePreChange({
        tool: "write_file",
        paths: [path],
        reason: "test",
        workspace: dir,
      });
      await writeFile(path, "after\n");
      await undoMgr.recordPostChange(snapshotId);
      return snapshotId;
    };
    const taskOf = async (
      taskId: string,
      snapshotIds: string[],
      deps: Partial<MissionInboxDeps> = {},
    ): Promise<MissionInboxStore> => {
      const inbox = new MissionInboxStore({
        file: join(dir, `${taskId}.json`),
        snapshotUndo: undoMgr,
        ...deps,
      });
      await inbox.upsertTask({ taskId, title: "Tidy", summary: "", status: "running", snapshotIds });
      return inbox;
    };

    const both = await taskOf("both", [await change("a.txt"), await change("b.txt")]);
    expect(await both.undoActiveTask()).toMatchObject({
      ok: true,
      message: '"Tidy": Undone. 2 files are as before.',
    });
    expect(both.snapshot().activeObjective?.status).toBe("undone");

    // One of them is his by now: what came after it is undone, and the rest is not called done.
    const ids = [await change("c.txt"), await change("d.txt")];
    await writeFile(join(dir, "c.txt"), "his\n");
    const some = await taskOf("some", ids);
    expect(await some.undoActiveTask()).toMatchObject({
      ok: false,
      message:
        '"Tidy": Only partly undone: 1 put back. Not as before: "c.txt" (changed again since then).',
    });
    expect(some.snapshot().activeObjective?.status).toBe("running");
    expect(await readFile(join(dir, "c.txt"), "utf8")).toBe("his\n");
    expect(await readFile(join(dir, "d.txt"), "utf8")).toBe("before\n");

    // With his words taken out again, the rest is undone too, and only then all of it.
    await writeFile(join(dir, "c.txt"), "after\n");
    expect(await some.undoActiveTask()).toMatchObject({
      ok: true,
      message: '"Tidy": Undone. One file is as before.',
    });
    expect(some.snapshot().activeObjective?.status).toBe("undone");

    const his = [await change("f.txt")];
    await writeFile(join(dir, "f.txt"), "his\n");
    const none = await taskOf("none", his);
    expect(await none.undoActiveTask()).toMatchObject({
      ok: false,
      message: '"Tidy": Nothing was undone: the files were changed again since then.',
    });
    expect(none.snapshot().activeObjective?.status).toBe("running");

    // Undone from her record already: that is said, and not said to be done now.
    const twice = await taskOf("twice", ids.slice(1));
    expect(await twice.undoActiveTask()).toMatchObject({
      ok: false,
      message: '"Tidy": Nothing was undone: it had been undone before.',
    });

    // One that cannot be tried at all does not pass for one that worked.
    const last = await change("e.txt");
    const broken = await taskOf("broken", ["snap-broken", last], {
      undoSnapshot: (id) =>
        id === last ? undoMgr.undo(id) : Promise.reject(new Error("cannot be read")),
    });
    const said = await broken.undoActiveTask();
    expect(said).toMatchObject({ ok: false, undo: { snapshotIds: [last] } });
    expect(said.message).toMatch(/^"Tidy": Only partly undone: 1 put back\./);
  });

  it("finishes a change that was undone only in part, and what came before it at once", async () => {
    const dir = await tempDir("astra-mission-inbox-undo-part-");
    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const text = (name: string): Promise<string> => readFile(join(dir, name), "utf8");
    const snapshotIds: string[] = [];
    for (const names of [["old.txt"], ["one.txt", "two.txt"]]) {
      const paths = names.map((name) => join(dir, name));
      for (const path of paths) await writeFile(path, "before\n");
      const { snapshotId } = await undoMgr.capturePreChange({
        tool: "run_command",
        paths,
        reason: "test",
        workspace: dir,
      });
      for (const path of paths) await writeFile(path, "after\n");
      await undoMgr.recordPostChange(snapshotId);
      snapshotIds.push(snapshotId);
    }
    await writeFile(join(dir, "two.txt"), "his\n");
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json"), snapshotUndo: undoMgr });
    await inbox.upsertTask({ taskId: "t", title: "Tidy", summary: "", status: "completed", snapshotIds });

    expect(await inbox.undoActiveTask()).toMatchObject({
      ok: false,
      message:
        '"Tidy": Only partly undone: 2 put back. Not as before: "two.txt" (changed again since then).',
    });
    expect([await text("old.txt"), await text("one.txt")]).toEqual(["before\n", "before\n"]);
    expect(inbox.snapshot().activeObjective?.status).toBe("completed");
    expect(await inbox.undoActiveTask()).toMatchObject({ ok: false });
    expect(inbox.snapshot().activeObjective?.status).toBe("completed");

    await writeFile(join(dir, "two.txt"), "after\n");
    expect(await inbox.undoActiveTask()).toMatchObject({ ok: true });
    expect(await text("two.txt")).toBe("before\n");
    expect(inbox.snapshot().activeObjective?.status).toBe("undone");
  });

  it("does not call a task undone of which something never comes back, nor offer it again", async () => {
    const dir = await tempDir("astra-mission-inbox-undo-rest-");
    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const path = join(dir, "a.txt");
    await writeFile(path, "before\n");
    const { snapshotId } = await undoMgr.capturePreChange({
      tool: "run_command",
      paths: [path],
      leftOut: [{ path: join(dir, "link"), reason: "It is a link." }],
      reason: "test",
      workspace: dir,
    });
    await writeFile(path, "after\n");
    await undoMgr.recordPostChange(snapshotId);
    const rollbackMission = vi.fn(() => Promise.resolve(true));
    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      snapshotUndo: undoMgr,
      rollbackMission,
    });
    const task = { taskId: "t", title: "Tidy", summary: "", missionId: "m" };
    await inbox.upsertTask({ ...task, status: "completed", snapshotIds: [snapshotId] });
    expect(await inbox.undoActiveTask()).toMatchObject({
      ok: false,
      message:
        '"Tidy": Only partly undone: 1 put back. Not as before: "link" (there was no copy of it).',
    });
    expect(inbox.snapshot().items[0]).toMatchObject({ status: "completed", snapshotIds: [] });
    expect(await inbox.undoActiveTask()).toMatchObject({
      ok: false,
      message: '"Tidy" can\'t be undone any further than it was.',
    });
    expect(rollbackMission).not.toHaveBeenCalled();
  });

  it("can still be opened after an undo that had much to say", async () => {
    const dir = await tempDir("astra-mission-inbox-undo-long-");
    const undoMgr = new SnapshotUndoManager({
      snapshotRoot: join(dir, "snapshots"),
      unsealedForTestsOnly: true,
    });
    const paths = Array.from({ length: 5 }, (_, at) => join(dir, `${at} ${"long name ".repeat(9)}.txt`));
    for (const path of paths) await writeFile(path, "before\n");
    const { snapshotId } = await undoMgr.capturePreChange({
      tool: "run_command",
      paths,
      reason: "test",
      workspace: dir,
    });
    for (const path of paths) await writeFile(path, "after\n");
    await undoMgr.recordPostChange(snapshotId);
    for (const path of paths.slice(1)) await writeFile(path, "his\n");

    const file = join(dir, "inbox.json");
    const inbox = new MissionInboxStore({ file, snapshotUndo: undoMgr });
    await inbox.upsertTask({ taskId: "other", title: "Another task", summary: "", status: "completed" });
    await inbox.upsertTask({
      taskId: "t",
      title: "Sort the bank statements ".repeat(5),
      summary: "",
      status: "completed",
      snapshotIds: [snapshotId],
    });
    const said = await inbox.undoActiveTask({ taskId: "t" });
    expect(said.message.length).toBeGreaterThan(400);
    expect(said.message).toMatch(/and 1 more\.$/);

    const reloaded = new MissionInboxStore({ file });
    await reloaded.load();
    expect(reloaded.snapshot().items.map((item) => item.taskId).sort()).toEqual(["other", "t"]);
  });

  it("resolves approval decisions and forwards to ApprovalDesk callback", async () => {
    const dir = await tempDir("astra-mission-inbox-decide-");
    const answered: { id: string; allow: boolean }[] = [];
    const inbox = new MissionInboxStore({
      file: join(dir, "inbox.json"),
      answerApproval: (approvalId, allowed) => {
        answered.push({ id: approvalId, allow: allowed });
        return "settled";
      },
    });

    await inbox.syncFromApprovalCard({
      id: "approval_card_sync_001",
      mission: "Nightly Backup",
      missionId: "m-backup",
      step: 2,
      steps: 3,
      title: "Upload archive",
      where: "this PC",
      command: "rclone sync /backup remote:backup",
      reason: "Remote upload requires confirmation",
      askedAt: new Date().toISOString(),
    });

    expect(inbox.snapshot().nextDecision?.approvalId).toBe("approval_card_sync_001");
    const res = await inbox.act(
      { action: "decide", decisionId: "approval:approval_card_sync_001", allow: true },
      { source: "phone", deviceName: "Pixel 9" },
    );
    expect(res.ok).toBe(true);
    expect(answered).toEqual([{ id: "approval_card_sync_001", allow: true }]);
    expect(inbox.snapshot().nextDecision).toBeNull();
    expect(inbox.snapshot().activeObjective?.status).toBe("running");
  });

  function renderCard(): ApprovalCard {
    return {
      id: "approval_card_early_0001",
      mission: "Render",
      missionId: "m-render",
      step: 1,
      steps: 1,
      title: "Run blender",
      where: "this PC",
      command: "blender --background scene.blend",
      reason: "Render frame",
      askedAt: new Date().toISOString(),
    };
  }

  // The daemon offers a step's question to the inbox and takes it down when it is answered,
  // without waiting for either to be saved. A phone can answer within milliseconds.
  it("takes down a step's question answered while the task it belongs to is still being saved", async () => {
    const dir = await tempDir("astra-mission-inbox-early-answer-");
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });

    const offered = inbox.syncFromApprovalCard(renderCard());
    const cleared = inbox.clearDecision(renderCard().id);
    await offered;

    await expect(cleared).resolves.toBe(true);
    expect(inbox.snapshot().nextDecision).toBeNull();
  });

  it("does not return from flush while a step's question it was given is still unsaved", async () => {
    const dir = await tempDir("astra-mission-inbox-flush-question-");
    const file = join(dir, "inbox.json");
    const inbox = new MissionInboxStore({ file });

    const offered = inbox.syncFromApprovalCard(renderCard());
    await inbox.flush();

    const saved = JSON.parse(await readFile(file, "utf8")) as {
      items: { nextDecision: { approvalId?: string } | null }[];
    };
    expect(saved.items[0]?.nextDecision?.approvalId).toBe(renderCard().id);
    await offered;
  });

  it("renders the Mission Inbox card inside desktop Mission Control and wires Where were we? / Stop that / Undo that", async () => {
    const dir = await tempDir("astra-mission-inbox-ui-");
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });
    await inbox.upsertTask({
      taskId: "task-ui-1",
      title: "Migrate shaders",
      summary: "Compiling HLSL lighting graph",
      status: "running",
      progress: "Step 1/2",
    });
    await inbox.recordVerifiedOutcome({
      taskId: "task-ui-1",
      label: "HLSL validated",
      detail: "0 warnings",
    });
    await inbox.setNextDecision({
      taskId: "task-ui-1",
      kind: "approval",
      prompt: "Save compiled PSO cache?",
      options: ["Approve", "Deny"],
    });

    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = win.document;
    cleanups.push(async () => {
      g["document"] = prevDoc;
      await win.happyDOM.close();
    });

    const missionsModUrl = pathToFileURL(
      resolve(import.meta.dirname, "..", "src", "renderer", "src", "mission-control", "missions.ts"),
    ).href;
    const { renderMissionsPanel } = (await import(missionsModUrl)) as {
      renderMissionsPanel: (
        container: HTMLElement,
        missions: readonly unknown[],
        onAction: (id: string, action: string) => Promise<void>,
        extra?: { missionInbox?: MissionInboxSnapshot },
      ) => void;
    };

    const container = win.document.createElement("div") as unknown as HTMLElement;
    const dispatched: { id: string; action: string }[] = [];
    renderMissionsPanel(
      container,
      [],
      async (id, action) => {
        dispatched.push({ id, action });
      },
      { missionInbox: inbox.snapshot() },
    );

    const text = container.textContent ?? "";
    expect(text).toContain("Migrate shaders");
    expect(text).toContain("What she checked");
    expect(text).toContain("HLSL validated");
    expect(text).toContain("Needs your answer");
    expect(text).toContain("Save compiled PSO cache?");

    const buttons = Array.from(container.querySelectorAll("button")) as unknown as HTMLButtonElement[];
    const clickByText = (label: string): void => {
      const btn = buttons.find((b) => b.textContent === label);
      if (!btn) throw new Error(`Missing button "${label}"`);
      btn.click();
    };
    clickByText("Where were we?");
    clickByText("Stop that");
    clickByText("Undo that");
    clickByText("Approve");

    await vi.waitFor(() => {
      expect(dispatched).toHaveLength(4);
    });
    expect(dispatched.map((d) => d.action)).toEqual([
      "inbox:where_were_we",
      "inbox:stop",
      "inbox:undo",
      expect.stringMatching(/^inbox:decide:allow:/),
    ]);
    expect(dispatched.every((d) => d.id === "task-ui-1")).toBe(true);
  });

  it("seals mission-inbox.enc and voice-timers.enc cleanly with zero auditDataDir findings", async () => {
    const root = await tempDir("astra-zp-inbox-timers-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const enc = new EncryptedStore({ dataDir, key });

    const inboxCanary = "CanaryMissionInboxQuokka91";
    const timerCanary = "CanaryVoiceTimerPasta47";

    const inbox = new MissionInboxStore({
      file: join(dataDir, "mission-inbox.json"),
      encryptedStore: enc,
    });
    await inbox.upsertTask({
      taskId: "task-zp-audit",
      title: `Audit ${inboxCanary}`,
      summary: `Sealed objective ${inboxCanary}`,
      status: "running",
      progress: "Step 1/1",
    });
    await inbox.recordVerifiedOutcome({
      taskId: "task-zp-audit",
      label: `Verified ${inboxCanary}`,
      detail: "Ciphertext only on disk",
    });

    const timers = new FastVoiceTimerManager({
      file: join(dataDir, "voice-timers.json"),
      encryptedStore: enc,
    });
    cleanups.push(async () => timers.stop());
    await timers.start();
    timers.setTimer(120_000, timerCanary);
    await timers.flush();

    const files = (await readdir(dataDir)).sort();
    expect(files).toEqual(["mission-inbox.enc", "voice-timers.enc"]);

    const findings = await auditDataDir(dataDir, {
      dataKeys: [key],
      needles: textNeedles([inboxCanary, timerCanary]),
    });
    expect(findings).toEqual([]);
  });

  it("preserves selected multi-option text through desktop Mission Inbox onDecide dispatch", async () => {
    const dir = await tempDir("astra-inbox-multi-opt-");
    const inbox = new MissionInboxStore({ file: join(dir, "mission-inbox.json") });
    await inbox.upsertTask({
      taskId: "task-multi-1",
      title: "Choose test depth",
      summary: "Pick which suite to run next",
      status: "waiting_decision",
    });
    const dec = await inbox.setNextDecision({
      taskId: "task-multi-1",
      prompt: "Which verification suite should I run?",
      kind: "clarification",
      options: ["Run unit tests", "Run full E2E: nightly", "Cancel"],
    });

    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = win.document;
    cleanups.push(async () => {
      g["document"] = prevDoc;
      await win.happyDOM.close();
    });

    const missionsModUrl = pathToFileURL(
      resolve(import.meta.dirname, "..", "src", "renderer", "src", "mission-control", "missions.ts"),
    ).href;
    const { renderMissionsPanel } = (await import(missionsModUrl)) as {
      renderMissionsPanel: (
        container: HTMLElement,
        missions: readonly unknown[],
        onAction: (id: string, action: string) => Promise<void>,
        extra?: { missionInbox?: MissionInboxSnapshot },
      ) => void;
    };

    const container = win.document.createElement("div") as unknown as HTMLElement;
    const dispatched: { id: string; action: string }[] = [];
    renderMissionsPanel(
      container,
      [],
      async (id, action) => {
        dispatched.push({ id, action });
      },
      { missionInbox: inbox.snapshot() },
    );

    const buttons = Array.from(container.querySelectorAll("button")) as unknown as HTMLButtonElement[];
    const targetBtn = buttons.find((b) => b.textContent === "Run full E2E: nightly");
    if (!targetBtn) throw new Error('Missing button "Run full E2E: nightly"');
    targetBtn.click();
    await vi.waitFor(() => {
      expect(dispatched).toHaveLength(1);
    });
    const action = dispatched[0]?.action ?? "";
    expect(action).toBe(
      `inbox:decide:allow:${encodeURIComponent(dec.id)}:${encodeURIComponent("Run full E2E: nightly")}`,
    );

    // Mirror Mission Control IPC parser decoding to verify exact option text survives round-trip.
    const rest = action.slice("inbox:decide:".length);
    const colon = rest.indexOf(":");
    const afterVerdict = rest.slice(colon + 1);
    const optColon = afterVerdict.indexOf(":");
    const parsedDecisionId = decodeURIComponent(afterVerdict.slice(0, optColon));
    const parsedOption = decodeURIComponent(afterVerdict.slice(optColon + 1));

    const actRes = await inbox.act(
      { action: "decide", taskId: "task-multi-1", decisionId: parsedDecisionId, allow: true, option: parsedOption },
      { source: "desktop" },
    );
    expect(actRes.ok).toBe(true);
    expect(actRes.message).toContain("Run full E2E: nightly");
    expect(actRes.decisionResolved).toEqual({
      decisionId: dec.id,
      allowed: true,
      option: "Run full E2E: nightly",
    });
    const taskAfter = inbox.snapshot().items.find((t) => t.taskId === "task-multi-1");
    expect(taskAfter?.nextDecision).toBeNull();
  });
});

describe("MissionInboxStore stop: says a task stopped only when that is confirmed", () => {
  const UNCONFIRMED = `I couldn't confirm "Render" stopped.`;

  /** A temporary inbox holding one running task, "Render", bound to a board mission. */
  async function renderInbox(
    deps: Omit<MissionInboxDeps, "file"> = {},
    status: MissionInboxStatus = "running",
  ): Promise<{ inbox: MissionInboxStore; file: string; seen: MissionInboxSnapshot[] }> {
    const dir = await tempDir("astra-inbox-stop-");
    const file = join(dir, "mission-inbox.json");
    const inbox = new MissionInboxStore({ file, ...deps });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status,
      progress: "Step 1/3",
      source: "mission",
    });
    const seen: MissionInboxSnapshot[] = [];
    const unsub = inbox.subscribe((snap) => seen.push(snap));
    cleanups.push(async () => unsub());
    return { inbox, file, seen };
  }

  function quietWarnings(): void {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => warn.mockRestore());
  }

  function statusOf(snap: MissionInboxSnapshot): MissionInboxStatus | undefined {
    return snap.items.find((item) => item.taskId === "mission:m-abc123")?.status;
  }

  it("answers the reviewer's three cancellation callbacks truthfully (success, false, throw)", async () => {
    quietWarnings();
    const confirmed = await renderInbox({ stopMission: () => "cancelled" });
    const stopped = await confirmed.inbox.stopActiveTask();
    expect(stopped).toMatchObject({
      ok: true,
      taskId: "mission:m-abc123",
      message: 'Stopped "Render".',
      stopOutcome: "stopped",
    });
    expect(statusOf(confirmed.inbox.snapshot())).toBe("stopped");

    const unconfirmedCallbacks: NonNullable<MissionInboxDeps["stopMission"]>[] = [
      // A caller still on the old boolean contract: false says nothing about why.
      () => false as never,
      () => {
        throw new Error("mission board unreachable");
      },
    ];
    for (const stopMission of unconfirmedCallbacks) {
      const { inbox, file, seen } = await renderInbox({ stopMission });
      const res = await inbox.stopActiveTask();
      expect(res).toMatchObject({
        ok: false,
        taskId: "mission:m-abc123",
        message: UNCONFIRMED,
        stopOutcome: "unconfirmed",
      });
      // Desktop, phone and the file on disk all keep the task's real status.
      expect(statusOf(res.snapshot)).toBe("running");
      expect(statusOf(inbox.snapshot())).toBe("running");
      expect(seen.map(statusOf)).not.toContain("stopped");
      expect(inbox.snapshot().items[0]?.stoppedAt).toBeUndefined();
      await inbox.flush();
      const reloaded = new MissionInboxStore({ file });
      await reloaded.load();
      expect(statusOf(reloaded.snapshot())).toBe("running");
    }
  });

  it("maps every board outcome to the truth, marking stopped only for a confirmed cancel", async () => {
    const cases: {
      outcome: MissionCancelOutcome;
      ok: boolean;
      message: string;
      stopOutcome: string;
      status: MissionInboxStatus;
    }[] = [
      {
        outcome: "cancelled",
        ok: true,
        message: 'Stopped "Render".',
        stopOutcome: "stopped",
        status: "stopped",
      },
      {
        outcome: "already_cancelled",
        ok: true,
        message: '"Render" was already stopped.',
        stopOutcome: "already_stopped",
        status: "stopped",
      },
      {
        outcome: "already_finished",
        ok: true,
        message: '"Render" had already finished.',
        stopOutcome: "already_finished",
        status: "completed",
      },
      {
        // The board holds nothing to cancel: settled, not left "unconfirmed" forever.
        outcome: "missing",
        ok: true,
        message: `"Render" wasn't running any more, so I've marked it stopped.`,
        stopOutcome: "nothing_running",
        status: "stopped",
      },
      {
        outcome: "failed",
        ok: false,
        message: UNCONFIRMED,
        stopOutcome: "unconfirmed",
        status: "running",
      },
    ];
    for (const expected of cases) {
      const { inbox, seen } = await renderInbox({ stopMission: () => expected.outcome });
      const res = await inbox.stopActiveTask();
      expect(res, expected.outcome).toMatchObject({
        ok: expected.ok,
        message: expected.message,
        stopOutcome: expected.stopOutcome,
      });
      expect(statusOf(inbox.snapshot()), expected.outcome).toBe(expected.status);
      const item = inbox.snapshot().items[0];
      expect(item?.stoppedAt !== undefined, expected.outcome).toBe(expected.status === "stopped");
      if (expected.status !== "stopped") {
        expect(seen.map(statusOf), expected.outcome).not.toContain("stopped");
      }
    }
  });

  it("reaches the mission's cancel once per stop, and a repeated stop after a lost reply is idempotent", async () => {
    const cancels: { missionId: string; source?: string; deviceName?: string }[] = [];
    let localHalts = 0;
    const { inbox } = await renderInbox({
      onStopTask: () => {
        localHalts += 1;
      },
      stopMission: (missionId, ctx) => {
        cancels.push({ missionId, ...ctx });
        return "cancelled";
      },
    });

    const first = await inbox.act({ action: "stop" }, { source: "phone", deviceName: "Pixel 9" });
    expect(first).toMatchObject({ ok: true, message: 'Stopped "Render".', stopOutcome: "stopped" });
    expect(cancels).toEqual([{ missionId: "m-abc123", source: "phone", deviceName: "Pixel 9" }]);

    // The phone never got the answer, so the user asks again.
    const again = await inbox.act({ action: "stop" }, { source: "phone", deviceName: "Pixel 9" });
    expect(again).toMatchObject({
      ok: true,
      taskId: "mission:m-abc123",
      message: '"Render" was already stopped.',
      stopOutcome: "already_stopped",
    });
    expect(cancels).toHaveLength(1);
    // Speech and the brain turn are cut on every stop, whatever the task's state.
    expect(localHalts).toBe(2);
    expect(inbox.snapshot().lastActionableTaskId).toBe("mission:m-abc123");
    expect(statusOf(inbox.snapshot())).toBe("stopped");
  });

  it("does not cancel or relabel a task that had already finished", async () => {
    let cancels = 0;
    const { inbox } = await renderInbox(
      {
        stopMission: () => {
          cancels += 1;
          return "cancelled";
        },
      },
      "completed",
    );
    const res = await inbox.stopActiveTask();
    expect(res).toMatchObject({
      ok: true,
      message: '"Render" had already finished.',
      stopOutcome: "already_finished",
    });
    expect(cancels).toBe(0);
    expect(statusOf(inbox.snapshot())).toBe("completed");
  });

  it("keeps a mission task's status when there is no way to confirm its cancel", async () => {
    const { inbox } = await renderInbox({ onStopTask: () => undefined });
    const res = await inbox.stopActiveTask();
    expect(res).toMatchObject({ ok: false, message: UNCONFIRMED, stopOutcome: "unconfirmed" });
    expect(statusOf(inbox.snapshot())).toBe("running");
  });

  it("lets the board's confirmation decide for a mission task even if the local halt hook throws", async () => {
    quietWarnings();
    const { inbox } = await renderInbox({
      onStopTask: () => {
        throw new Error("speech engine gone");
      },
      stopMission: () => "cancelled",
    });
    const res = await inbox.stopActiveTask();
    expect(res).toMatchObject({ ok: true, message: 'Stopped "Render".', stopOutcome: "stopped" });
    expect(statusOf(inbox.snapshot())).toBe("stopped");
  });

  it("marks a task with no outside work stopped as before, unless its halt hook throws", async () => {
    quietWarnings();
    const dir = await tempDir("astra-inbox-stop-local-");
    const plain = new MissionInboxStore({ file: join(dir, "plain.json") });
    await plain.upsertTask({ taskId: "task-notes", title: "Tidy notes", status: "running" });
    expect(await plain.stopActiveTask()).toMatchObject({
      ok: true,
      message: 'Stopped "Tidy notes".',
      stopOutcome: "stopped",
    });

    const broken = new MissionInboxStore({
      file: join(dir, "broken.json"),
      onStopTask: () => {
        throw new Error("brain turn would not stop");
      },
    });
    await broken.upsertTask({ taskId: "task-notes", title: "Tidy notes", status: "running" });
    const res = await broken.stopActiveTask();
    expect(res).toMatchObject({
      ok: false,
      message: `I couldn't confirm "Tidy notes" stopped.`,
      stopOutcome: "unconfirmed",
    });
    expect(broken.snapshot().items[0]?.status).toBe("running");
  });
});

describe("MissionInboxStore stop: a task whose mission is not on the board", () => {
  /** A step-up card as the browser bridge makes one: its mission id is no board mission. */
  function stepUpCard(id = "browser-stepup-0a1b2c3d4e5f"): ApprovalCard {
    return {
      id,
      mission: "Browser Action Step-Up",
      missionId: "browser-step-up",
      step: 1,
      steps: 1,
      title: "Confirm browser submit",
      where: "this PC",
      command: "[browser] submit https://example.test/form",
      reason: "Step-up confirmation required for browser write.",
      askedAt: "2026-12-11T10:00:00.000Z",
    };
  }

  async function stepUpInbox(
    answerApproval: MissionInboxDeps["answerApproval"],
  ): Promise<{ inbox: MissionInboxStore; cancels: string[]; answers: unknown[][] }> {
    const dir = await tempDir("astra-inbox-stop-missing-");
    const cancels: string[] = [];
    const answers: unknown[][] = [];
    const inbox = new MissionInboxStore({
      file: join(dir, "mission-inbox.json"),
      stopMission: (missionId) => {
        cancels.push(missionId);
        return "missing";
      },
      ...(answerApproval
        ? {
            answerApproval: (approvalId: string, allowed: boolean, ctx: object) => {
              answers.push([approvalId, allowed, ctx]);
              return answerApproval(approvalId, allowed, ctx);
            },
          }
        : {}),
    });
    await inbox.syncFromApprovalCard(stepUpCard());
    return { inbox, cancels, answers };
  }

  it("declines the step-up approval through the approval path, marks the task stopped, and repeats truthfully", async () => {
    const { inbox, cancels, answers } = await stepUpInbox(() => "settled");
    expect(inbox.snapshot().nextDecision?.approvalId).toBe("browser-stepup-0a1b2c3d4e5f");

    const res = await inbox.stopActiveTask({ source: "voice" });
    expect(res).toMatchObject({
      ok: true,
      taskId: "mission:browser-step-up",
      message: 'Stopped "Browser Action Step-Up".',
      stopOutcome: "stopped",
    });
    expect(answers).toEqual([["browser-stepup-0a1b2c3d4e5f", false, { source: "voice" }]]);
    // No live approval is left behind a stopped task.
    expect(inbox.snapshot().items[0]?.status).toBe("stopped");
    expect(inbox.snapshot().items[0]?.nextDecision).toBeNull();
    expect(inbox.snapshot().nextDecision).toBeNull();

    const again = await inbox.stopActiveTask({ source: "voice" });
    expect(again).toMatchObject({
      ok: true,
      message: '"Browser Action Step-Up" was already stopped.',
      stopOutcome: "already_stopped",
    });
    expect(cancels).toEqual(["browser-step-up"]);
    expect(answers).toHaveLength(1);
  });

  it("clears an approval that was no longer open and says nothing was running", async () => {
    const { inbox, answers } = await stepUpInbox(() => "absent");
    const res = await inbox.stopActiveTask({ source: "desktop" });
    expect(res).toMatchObject({
      ok: true,
      message: `"Browser Action Step-Up" wasn't running any more, so I've marked it stopped.`,
      stopOutcome: "nothing_running",
    });
    expect(answers).toHaveLength(1);
    expect(inbox.snapshot().items[0]?.status).toBe("stopped");
    expect(inbox.snapshot().items[0]?.nextDecision).toBeNull();
  });

  it("keeps the task and its approval when the approval cannot be declined", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => warn.mockRestore());
    const cases: { name: string; answerApproval: MissionInboxDeps["answerApproval"] }[] = [
      {
        name: "throws",
        answerApproval: () => {
          throw new Error("approval desk unreachable");
        },
      },
      { name: "no approval path", answerApproval: undefined },
      // Not this surface's to answer: the approval is still open elsewhere.
      { name: "refused", answerApproval: () => "refused" },
      // An answer that says nothing about which case it was.
      { name: "unclassified", answerApproval: () => false as never },
    ];
    for (const { name, answerApproval } of cases) {
      const { inbox } = await stepUpInbox(answerApproval);
      const res = await inbox.stopActiveTask();
      expect(res, name).toMatchObject({
        ok: false,
        message: `I couldn't confirm "Browser Action Step-Up" stopped.`,
        stopOutcome: "unconfirmed",
      });
      expect(inbox.snapshot().items[0]?.status, name).toBe("waiting_decision");
      expect(inbox.snapshot().nextDecision?.approvalId, name).toBe("browser-stepup-0a1b2c3d4e5f");
    }
  });

  it("keeps a PC-only decision loaded from disk when a phone's decline is refused", async () => {
    const dir = await tempDir("astra-inbox-stop-pconly-");
    const file = join(dir, "mission-inbox.json");
    const at = "2026-12-11T10:00:00.000Z";
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        lastActionableTaskId: "mission:m-0f0f0f",
        updatedAt: at,
        items: [
          {
            taskId: "mission:m-0f0f0f",
            missionId: "m-0f0f0f",
            title: "Rotate keys",
            summary: "",
            status: "waiting_decision",
            progress: "Step 1/1",
            snapshotIds: [],
            verifiedOutcomes: [],
            draftOutcomes: [],
            nextDecision: {
              id: "approval:pc-only-1",
              taskId: "mission:m-0f0f0f",
              kind: "approval",
              prompt: "Allow step 1/1?",
              options: ["Allow", "Deny"],
              approvalId: "pc-only-1",
              pcOnly: true,
              createdAt: at,
            },
            source: "mission",
            createdAt: at,
            updatedAt: at,
          },
        ],
        recoveryProposals: [],
      }),
    );
    const inbox = new MissionInboxStore({
      file,
      stopMission: () => "missing",
      // As the approval desk answers a device about a PC-only card.
      answerApproval: () => "refused",
    });
    await inbox.load();
    const res = await inbox.stopActiveTask({ source: "phone", deviceName: "Pixel 9" });
    expect(res).toMatchObject({ ok: false, stopOutcome: "unconfirmed" });
    expect(inbox.snapshot().items[0]?.status).toBe("waiting_decision");
    expect(inbox.snapshot().items[0]?.nextDecision?.approvalId).toBe("pc-only-1");
  });

  it("leaves recovery proposals alone when the approval decline fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => warn.mockRestore());
    const dir = await tempDir("astra-inbox-stop-order-");
    const inbox = new MissionInboxStore({
      file: join(dir, "mission-inbox.json"),
      stopMission: () => "missing",
      answerApproval: () => {
        throw new Error("approval desk unreachable");
      },
    });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status: "waiting_decision",
      source: "mission",
    });
    await inbox.proposeHybridRecovery({
      proposalId: "rec-order-01",
      missionId: "m-abc123",
      taskId: "mission:m-abc123",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: "Encode frames",
      failureReason: "disk full",
      proposedStepTitle: "Encode frames to the spare disk",
      proposedToolName: "run_command",
      proposedCommandPreview: "encode --out /tmp/spare",
      recoveryAttempt: 1,
      maxAttempts: 2,
    });
    await inbox.syncFromApprovalCard({
      id: "card-order-0001",
      mission: "Render",
      missionId: "m-abc123",
      step: 2,
      steps: 2,
      title: "Publish frames",
      where: "this PC",
      command: "publish /tmp/frames",
      reason: "It changes things.",
      askedAt: "2026-12-11T10:00:00.000Z",
    });
    const res = await inbox.stopActiveTask();
    expect(res).toMatchObject({ ok: false, stopOutcome: "unconfirmed" });
    // Nothing was settled, so nothing was expired.
    expect(inbox.getPendingRecoveryProposals().map((entry) => entry.proposalId)).toEqual([
      "rec-order-01",
    ]);
  });

  it("stamps a sensitive card's flags on the decision it syncs", async () => {
    const dir = await tempDir("astra-inbox-sensitive-card-");
    const inbox = new MissionInboxStore({ file: join(dir, "mission-inbox.json") });
    await inbox.syncFromApprovalCard({ ...stepUpCard(), sensitive: true });
    expect(inbox.snapshot().nextDecision).toMatchObject({ sensitive: true, pcOnly: true });
    await inbox.syncFromApprovalCard(stepUpCard("browser-stepup-ffffffffffff"));
    expect(inbox.snapshot().nextDecision?.sensitive).toBeUndefined();
    expect(inbox.snapshot().nextDecision?.pcOnly).toBeUndefined();
  });

  it("expires recovery proposals for a mission the board no longer holds", async () => {
    const dir = await tempDir("astra-inbox-stop-recovery-");
    const inbox = new MissionInboxStore({
      file: join(dir, "mission-inbox.json"),
      stopMission: () => "missing",
    });
    await inbox.upsertTask({
      taskId: "mission:m-abc123",
      missionId: "m-abc123",
      title: "Render",
      status: "waiting_decision",
      source: "mission",
    });
    await inbox.proposeHybridRecovery({
      proposalId: "rec-missing-01",
      missionId: "m-abc123",
      taskId: "mission:m-abc123",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: "Encode frames",
      failureReason: "disk full",
      proposedStepTitle: "Encode frames to the spare disk",
      proposedToolName: "run_command",
      proposedCommandPreview: "encode --out /tmp/spare",
      recoveryAttempt: 1,
      maxAttempts: 2,
    });
    const res = await inbox.stopActiveTask();
    expect(res).toMatchObject({ ok: true, stopOutcome: "nothing_running" });
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(0);
    expect(inbox.snapshot().items[0]?.nextDecision).toBeNull();
    expect(inbox.snapshot().items[0]?.status).toBe("stopped");
  });
});

// The board tells the inbox of each change to a mission (syncFromMission) and does not wait
// for it to be saved; the daemon's stop waits on the inbox's flush.
describe("MissionInboxStore syncFromMission: what the board said last is what the inbox keeps", () => {
  function mission(state: DurableMission["state"], doneSteps: number): DurableMission {
    return {
      id: "m-sync-order",
      title: "Nightly render",
      goal: "Render the scene",
      createdAt: "2026-12-13T10:00:00.000Z",
      state,
      steps: [0, 1].map((i) => ({
        title: `Step ${i + 1}`,
        where: "here",
        whereName: "this PC",
        command: `render --part ${i}`,
        state: i < doneSteps ? ("done" as const) : ("waiting" as const),
        retries: 0,
        tried: 0,
        output: i < doneSteps ? `part ${i} rendered` : "",
        approved: null,
        finishedAt: i < doneSteps ? "2026-12-13T10:05:00.000Z" : null,
      })),
      notBefore: null,
      yieldToGames: false,
      note: null,
      finishedAt: null,
    };
  }

  it("keeps the later of two changes the board sent one after the other", async () => {
    const dir = await tempDir("astra-mission-inbox-sync-order-");
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });

    const running = inbox.syncFromMission(mission("running", 1));
    const blocked = inbox.syncFromMission(mission("blocked", 1));
    await Promise.all([running, blocked]);

    expect(inbox.snapshot().items[0]?.status).toBe("paused");
  });

  it("does not return from flush while a change the board sent is still unsaved", async () => {
    const dir = await tempDir("astra-mission-inbox-sync-flush-");
    const file = join(dir, "inbox.json");
    const inbox = new MissionInboxStore({ file });

    const synced = inbox.syncFromMission(mission("running", 2));
    await inbox.flush();

    const saved = JSON.parse(await readFile(file, "utf8")) as {
      items: { status: string; verifiedOutcomes: unknown[] }[];
    };
    expect(saved.items[0]?.status).toBe("running");
    expect(saved.items[0]?.verifiedOutcomes).toHaveLength(2);
    await synced;
  });
});
