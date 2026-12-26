import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SENT } from "../src/shared/questionFacts.ts";
import type { DurableHtnMissionView, DurableHtnSnapshotView } from "../src/shared/v83DurableHtnIpc.ts";

const g = globalThis as unknown as { document?: unknown };
let win: Window;
let before: unknown;

beforeEach(() => {
  win = new Window();
  before = g.document;
  g.document = win.document;
});
afterEach(() => {
  g.document = before;
  void win.close();
});

function mission(patch: Partial<DurableHtnMissionView> = {}): DurableHtnMissionView {
  return {
    missionId: "m1",
    title: "Replace foo with bar in a.txt",
    goal: "Replace foo with bar in a.txt",
    state: "AWAITING_USER_APPROVAL",
    elapsedVirtualMs: 0,
    tokensUsed: 0,
    lanCallsUsed: 0,
    replanCount: 0,
    haltReason: null,
    violationDetail: null,
    envelope: {
      missionId: "m1",
      keyId: "k1",
      canonicalSha256Prefix: "abc",
      signatureVerified: true,
      maxDurationMs: 600_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 1,
      allowedWriteRoots: ["/w"],
      thermalGameModeAutoPause: false,
      irreversibilitySuspendGates: true,
    },
    nodes: [
      {
        nodeId: "n1",
        seq: 0,
        title: "Replace text in a.txt",
        capability: "CodeAct",
        estimatedDurationMs: 60_000,
        state: "awaiting_approval",
        retries: 0,
        maxRetries: 1,
        irreversibleGate: true,
        approvalStatus: "pending",
        lastOutputSummary: null,
      },
    ],
    pendingApprovalNodeId: "n1",
    pendingApprovalPreview: null,
    idempotencyKeyCount: 0,
    sideEffectLedgerCount: 0,
    loopBreakerTriggerCount: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

const snapshotOf = (...missions: DurableHtnMissionView[]): DurableHtnSnapshotView => ({
  vaultLocked: false,
  handsOff: false,
  storage: { sealedFile: "durable-htn-missions.enc", persisted: true, sealedBytes: 1, missionCount: missions.length, totalSideEffectsLogged: 0, totalIdempotencyKeys: 0 },
  missions,
  lookaheadCalibration: { rollingBrierScore: null, sampleCount: 0, windowSize: 20, threshold: 0.25, pruningAutoDisabled: false, disableReason: null, calibrationConfidence: 1 },
  lastLookaheadPreview: null,
  lastSelfTestSummary: null,
  lastUpdatedAtMs: 0,
});

async function panel(snapshot: DurableHtnSnapshotView, answer = "MISSION_CREATED") {
  // The renderer is type-checked with DOM types, which the tests do not have.
  const path = "../src/renderer/src/mission-control/durableHtnPanel.ts";
  const { renderDurableHtnPanel } = (await import(path)) as { renderDurableHtnPanel: (container: unknown, snapshot: DurableHtnSnapshotView, actions: unknown) => void };
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const goals: unknown[] = [];
  const draw = (): void =>
    renderDurableHtnPanel(container, snapshot, {
      bridge: {
        createMission: async (request: unknown) => {
          goals.push(request);
          return { ok: true, code: answer, message: "", snapshot };
        },
      },
      setStatus: () => undefined,
      refresh: async () => draw(),
    });
  draw();
  const input = () => container.querySelector("#dhtn-goal-input") as unknown as HTMLTextAreaElementLike;
  const button = () => container.querySelector("#dhtn-create-mission-btn") as unknown as { disabled: boolean; click(): void };
  const type = (text: string): void => {
    input().value = text;
    input().dispatchEvent(new win.Event("input"));
  };
  return { container, draw, goals, input, button, type };
}

interface HTMLTextAreaElementLike {
  value: string;
  placeholder: string;
  selectionStart: number;
  focus(): void;
  setSelectionRange(from: number, to: number): void;
  dispatchEvent(event: unknown): boolean;
}

describe("starting a mission from the panel", () => {
  it("needs a goal: the field shows an example and the button waits for text", async () => {
    const p = await panel(snapshotOf());
    p.type("");
    expect(p.input().placeholder).toMatch(/For example/);
    expect(p.button().disabled).toBe(true);
    p.type("   ");
    expect(p.button().disabled).toBe(true);
    p.type("Append x to a.txt");
    expect(p.button().disabled).toBe(false);
    p.button().click();
    await new Promise((done) => setTimeout(done, 0));
    expect(p.goals).toEqual([{ goal: "Append x to a.txt", approvedByUser: true }]);
    expect(p.input().value).toBe("");
    expect(p.button().disabled).toBe(true);
  });

  it("keeps the text when the goal has to be corrected", async () => {
    const p = await panel(snapshotOf(), "NEEDS_CLEARER_GOAL");
    p.type("Tidy up");
    p.button().click();
    await new Promise((done) => setTimeout(done, 0));
    expect(p.input().value).toBe("Tidy up");
    expect(p.button().disabled).toBe(false);
  });

  it("keeps text, focus and cursor when the panel is drawn anew while someone types", async () => {
    const p = await panel(snapshotOf());
    p.type("Replace foo");
    p.input().focus();
    p.input().setSelectionRange(3, 3);
    p.draw();
    expect(p.input().value).toBe("Replace foo");
    expect(win.document.activeElement?.id).toBe("dhtn-goal-input");
    expect(p.input().selectionStart).toBe(3);
    // Focus elsewhere is not taken away.
    (win.document.activeElement as unknown as { blur(): void }).blur();
    p.draw();
    expect(win.document.activeElement?.id).not.toBe("dhtn-goal-input");
  });
});

describe("the approval card", () => {
  it("is never empty: without a preview it names the step and says so", async () => {
    for (const preview of [null, { kind: "file_edit" as const, targetPaths: [] }, { kind: "other" as const, targetPaths: [], noPreview: true }]) {
      const p = await panel(snapshotOf(mission({ pendingApprovalPreview: preview })));
      const text = p.container.querySelector("#dhtn-approval-preview-m1")?.textContent ?? "";
      expect(text).toContain("Replace text in a.txt");
      expect(text).toContain("No preview available");
      expect(p.container.querySelector("#dhtn-approve-gate-m1")).not.toBeNull();
    }
  });

  it("shows words, source, notes and diff, and does not claim a missing preview", async () => {
    const p = await panel(
      snapshotOf(
        mission({
          pendingApprovalPreview: { kind: "file_edit", targetPaths: ["report.md"], plainSummary: "Create report.md.", sourcePaths: ["package.json"], notes: ["HOST was not found."], unifiedDiff: "--- a\n+++ b\n+<img src=x>" },
        }),
      ),
    );
    const card = p.container.querySelector("#dhtn-approval-preview-m1");
    for (const part of ["Create report.md.", "package.json", "HOST was not found.", "+<img src=x>"]) expect(card?.textContent).toContain(part);
    expect(card?.textContent).not.toContain("No preview available");
    expect(card?.querySelector("img")).toBeNull();
    // Where the project lies is not known here, so this is no plain no.
    expect(card?.textContent).toContain(SENT.changeNotByHer.text);
  });
});

describe("how a mission ended", () => {
  it.each([
    ["COMPLETED", "Done"],
    ["NOTHING_DONE", "Nothing was done"],
    ["NEEDS_CLEARER_GOAL", "I need a clearer goal"],
    ["WAITING_FOR_APPLY", "Waiting for you to apply a change"],
  ] as const)("%s reads as: %s", async (state, label) => {
    const p = await panel(snapshotOf(mission({ state, haltReason: "Because of this.", pendingApprovalNodeId: null })));
    expect(p.container.querySelector("#dhtn-mission-state-m1")?.textContent).toBe(label);
    expect(p.container.textContent).toContain("Because of this.");
    expect(p.container.querySelector("#dhtn-approval-preview-m1")).toBeNull();
    // Only a mission that waits can be taken up again.
    expect(p.container.querySelector("#dhtn-step-m1") !== null).toBe(state === "WAITING_FOR_APPLY");
  });
});
