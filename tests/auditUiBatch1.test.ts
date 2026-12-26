import { join } from "node:path";
import { Window, type Document, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import type { AichanBridge } from "../src/shared/ipc.ts";
import type {
  McpElicitationBridge,
  McpElicitationPendingPrompt,
  McpElicitationResolvedEvent,
} from "../src/shared/v6MountedIpc.ts";
import type { ReflexHudOverlayPayload } from "../src/shared/v75RealtimeReflexIpc.ts";

const ROOT = process.cwd();

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("Audit UI Batch 1 regressions", () => {
  it("mcpElicitationModal does not double-advance when resolved arrives before respond() settles", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const host = doc.createElement("div");
    host.id = "mcp-elicitation-modal";
    host.hidden = true;
    doc.body.appendChild(host);

    let onResolvedCb: ((ev: McpElicitationResolvedEvent) => void) | null = null;
    const api: McpElicitationBridge = {
      pending: async () => [],
      onPrompt: () => () => undefined,
      onResolved: (cb) => {
        onResolvedCb = cb;
        return () => {
          onResolvedCb = null;
        };
      },
      respond: async (payload) => {
        // Mirror main/mcpElicitationIpc.ts: broadcast resolved BEFORE respond() resolves.
        onResolvedCb?.({ requestId: payload.requestId, action: payload.action, ok: true });
        return { ok: true, requestId: payload.requestId };
      },
    };

    const { mountMcpElicitationModal } = (await import(
      join(ROOT, "src/renderer/src/main/mcpElicitationModal.ts")
    )) as {
      mountMcpElicitationModal: (
        bridge: { mcpElicitation?: McpElicitationBridge },
        d?: Document,
      ) => {
        showPrompt(prompt: McpElicitationPendingPrompt): void;
        getActivePrompt(): McpElicitationPendingPrompt | null;
        dispose(): void;
      } | null;
    };

    const modal = mountMcpElicitationModal({ mcpElicitation: api }, doc);
    expect(modal).not.toBeNull();
    const field = {
      key: "name",
      type: "string" as const,
      maxLength: 80,
      required: false,
      sensitiveFlagged: false,
    };
    modal?.showPrompt({
      requestId: "req-1",
      serverId: "srv",
      mode: "form",
      message: "First?",
      fields: [field],
      highImpact: false,
      stepUpRequired: false,
      createdAtIso: new Date().toISOString(),
    });
    modal?.showPrompt({
      requestId: "req-2",
      serverId: "srv",
      mode: "form",
      message: "Second?",
      fields: [field],
      highImpact: false,
      stepUpRequired: false,
      createdAtIso: new Date().toISOString(),
    });
    expect(modal?.getActivePrompt()?.requestId).toBe("req-1");

    // A prompt takes no answer in its first moment.
    const later = performance.now() + 500;
    const clock = vi.spyOn(performance, "now").mockReturnValue(later);
    (doc.getElementById("mcp-elicit-decline") as HTMLButtonElement | null)?.click();
    clock.mockRestore();
    await flushMicrotasks();

    // Must still show req-2, NOT skip past it to hidden/null!
    expect(modal?.getActivePrompt()?.requestId).toBe("req-2");
    expect(host.hidden).toBe(false);
    modal?.dispose();
  });

  it("taintProvenanceDrawer keeps pill visible and reports error on cleared:false or reject", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = doc;
    try {
      const { createTaintProvenanceDrawer } = (await import(
        join(ROOT, "src/renderer/src/main/taintProvenanceDrawer.ts")
      )) as {
        createTaintProvenanceDrawer: (deps: Record<string, unknown>) => {
          setBooleanTainted(t: boolean): void;
        };
      };
      const pill = doc.createElement("div");
      const toggleBtn = doc.createElement("button");
      const labelEl = doc.createElement("span");
      const startFreshBtn = doc.createElement("button");
      const drawer = doc.createElement("div");
      const summaryEl = doc.createElement("p");
      const modeEl = doc.createElement("p");
      const listEl = doc.createElement("ul");
      doc.body.append(pill, drawer);

      let mode: "false" | "reject" | "true" | "custom" = "false";
      const ctrl = createTaintProvenanceDrawer({
        bridge: {} as AichanBridge,
        pill,
        toggleBtn,
        labelEl,
        startFreshBtn,
        drawer,
        summaryEl,
        modeEl,
        listEl,
        onVisibilityChange: () => undefined,
        onClearTaint: async () => {
          if (mode === "reject") throw new Error("daemon offline");
          if (mode === "custom") return { cleared: false, error: "Vault locked by host." };
          return { cleared: mode === "true" };
        },
      });
      ctrl.setBooleanTainted(true);

      startFreshBtn.click();
      await flushMicrotasks();
      expect(pill.hidden).toBe(false);
      expect(startFreshBtn.disabled).toBe(false);
      expect(summaryEl.textContent).toContain("I still ask you more often");

      mode = "custom";
      startFreshBtn.click();
      await flushMicrotasks();
      expect(pill.hidden).toBe(false);
      expect(summaryEl.textContent).toContain("Vault locked by host.");

      mode = "reject";
      startFreshBtn.click();
      await flushMicrotasks();
      expect(pill.hidden).toBe(false);
      expect(summaryEl.textContent).toContain("daemon offline");

      mode = "true";
      startFreshBtn.click();
      await flushMicrotasks();
      expect(pill.hidden).toBe(true);
    } finally {
      g["document"] = prevDoc;
    }
  });

  it("stageHud guards async cancel/pause and preserves grant shield count on failure", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const root = doc.createElement("div");
    const toggleBtn = doc.createElement("button");
    const stepLabel = doc.createElement("span");
    const controlsWrap = doc.createElement("div");
    const pauseResumeBtn = doc.createElement("button");
    const cancelBtn = doc.createElement("button");
    root.append(toggleBtn, stepLabel, controlsWrap, pauseResumeBtn, cancelBtn);
    doc.body.append(root);

    const { createMissionHudController, createStatusPillGrantShield } = (await import(
      join(ROOT, "src/renderer/src/stageHud.ts")
    )) as {
      createMissionHudController: (
        els: Record<string, unknown>,
        opts: Record<string, unknown>,
      ) => {
        update(ev: Record<string, unknown>): void;
        isVisible(): boolean;
        unmount(): void;
      };
      createStatusPillGrantShield: (
        btn: HTMLButtonElement,
        opts: Record<string, unknown>,
      ) => {
        setActiveCount(n: number): void;
        getActiveCount(): number;
      };
    };

    let rejectCancel: (err: Error) => void = () => undefined;
    const onAction = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancel = reject;
        }),
    );
    const hud = createMissionHudController(
      { root, toggleBtn, stepLabel, controlsWrap, pauseResumeBtn, cancelBtn },
      { onAction },
    );
    hud.update({ missionId: "m-1", status: "running", activeStepTitle: "Sync" });
    cancelBtn.click();
    cancelBtn.click();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(cancelBtn.textContent).toBe("Working…");
    expect(pauseResumeBtn.textContent).toBe("Pause");
    rejectCancel(new Error("rpc failed"));
    await flushMicrotasks();
    expect(hud.isVisible()).toBe(true);
    expect(cancelBtn.disabled).toBe(false);
    expect(cancelBtn.textContent).toBe("Cancel");
    expect(stepLabel.textContent).toContain("Could not cancel: rpc failed");

    pauseResumeBtn.click();
    expect(pauseResumeBtn.textContent).toBe("Working…");
    expect(cancelBtn.textContent).toBe("Cancel");
    rejectCancel(new Error("pause failed"));
    await flushMicrotasks();
    expect(pauseResumeBtn.textContent).toBe("Pause");
    hud.unmount();

    const shieldBtn = doc.createElement("button");
    const onError = vi.fn();
    const shield = createStatusPillGrantShield(shieldBtn, {
      onRevokeAll: async () => ({ ok: false, activeCount: 0, error: "unavailable" }),
      onError,
    });
    shield.setActiveCount(2);
    shieldBtn.click();
    await flushMicrotasks();
    expect(shield.getActiveCount()).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(shieldBtn.title).toContain("unavailable");
  });

  it("reflexHudOverlay disables E-Stop while pending and reports ok:false", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const host = doc.createElement("div");
    host.id = "reflex-hud-overlay";
    host.hidden = true;
    doc.body.append(host);

    let resolveEstop: (val: { ok: boolean; code: string; message: string }) => void = () =>
      undefined;
    const estop = vi.fn(
      () =>
        new Promise<{ ok: boolean; code: string; message: string }>((resolve) => {
          resolveEstop = resolve;
        }),
    );
    const { mountReflexHudOverlay } = (await import(
      join(ROOT, "src/renderer/src/main/reflexHudOverlay.ts")
    )) as {
      mountReflexHudOverlay: (
        bridge: Record<string, unknown>,
        d?: Document,
      ) => { update(p: ReflexHudOverlayPayload): void; dispose(): void } | null;
    };

    const overlay = mountReflexHudOverlay(
      { reflexHud: { estop, onTelemetry: () => () => undefined } },
      doc,
    );
    const btn = doc.getElementById("reflex-hud-estop-btn") as HTMLButtonElement;
    const badge = doc.getElementById("reflex-hud-status-badge") as HTMLElement;
    btn.click();
    btn.click();
    expect(estop).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    resolveEstop({ ok: false, code: "LOCKED", message: "daemon offline" });
    await flushMicrotasks();
    expect(btn.disabled).toBe(false);
    expect(badge.textContent).toContain("That did not stop her: daemon offline");
    overlay?.dispose();
  });

  it("coachPracticeCard disables buttons on send and re-enables on next render", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = doc;
    try {
      const actions = doc.createElement("div");
      actions.id = "coach-practice-actions";
      const hintBtn = doc.createElement("button");
      hintBtn.id = "coach-practice-hint";
      actions.appendChild(hintBtn);
      const answer = doc.createElement("div");
      answer.id = "coach-practice-answer";
      const parts = doc.createElement("div");
      parts.id = "coach-practice-parts";
      doc.body.append(actions, answer, parts);

      const { renderCoachPracticeCard, wireCoachPracticeButtons } = (await import(
        join(ROOT, "src/renderer/src/coachPracticeCard.ts")
      )) as {
        renderCoachPracticeCard: (step: Record<string, unknown> | null, send: () => void) => void;
        wireCoachPracticeButtons: (send: (action: string) => void) => void;
      };
      const send = vi.fn();
      wireCoachPracticeButtons(send);
      hintBtn.click();
      expect(send).toHaveBeenCalledTimes(1);
      expect(hintBtn.disabled).toBe(true);

      renderCoachPracticeCard({ practice: { over: false, say: "Next" } }, send);
      expect(hintBtn.disabled).toBe(false);
    } finally {
      g["document"] = prevDoc;
    }
  });

  it("controlsIsland displays model-missing error when subtitles fail to start", async () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = doc;
    try {
      const container = doc.createElement("div");
      doc.body.append(container);
      const { mountControlsIslandQuickPills } = (await import(
        join(ROOT, "src/renderer/src/controlsIsland.ts")
      )) as {
        mountControlsIslandQuickPills: (
          el: HTMLElement,
          opts: Record<string, unknown>,
        ) => { syncState(p: Record<string, unknown>): void; unmount(): void };
      };
      const island = mountControlsIslandQuickPills(container, {
        initialState: { liveSubtitles: false, subtitlesError: "model-missing" },
      });
      const btn = doc.getElementById("ci-pill-subtitles") as HTMLButtonElement;
      expect(btn.textContent).toBe("Subtitles: No model");
      expect(btn.title).toContain("model-missing");
      island.syncState({ liveSubtitles: false, subtitlesError: null });
      expect(btn.textContent).toBe("Subtitles");
      island.unmount();
    } finally {
      g["document"] = prevDoc;
    }
  });

  it("extractWorkflowDiffText extracts WorkflowDiffResult.text and preserves strings", async () => {
    const { extractWorkflowDiffText } = (await import(
      join(ROOT, "src/renderer/src/mission-control/missions.ts")
    )) as {
      extractWorkflowDiffText: (result: unknown) => string;
    };
    expect(
      extractWorkflowDiffText({
        same: false,
        addedSteps: ["s2"],
        text: "+ step s2",
      }),
    ).toBe("+ step s2");
    expect(extractWorkflowDiffText("raw diff")).toBe("raw diff");
    expect(extractWorkflowDiffText({ same: true })).toBe("");
    expect(extractWorkflowDiffText(null)).toBe("");
  });

  it("MmdAnimeShaderController keeps constant WebGL2 UBO layout across holo and lash materials", async () => {
    const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine.js");
    const { Scene } = await import("@babylonjs/core/scene.js");
    const { StandardMaterial } = await import("@babylonjs/core/Materials/standardMaterial.js");
    const { MmdAnimeShaderController } = (await import(
      join(ROOT, "src/renderer/src/hologramShader.ts")
    )) as {
      MmdAnimeShaderController: new () => {
        attachToMaterials(mats: readonly unknown[]): void;
        getState(): { attachedMaterialCount: number };
        dispose(): void;
      };
    };
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const bodyMat = new StandardMaterial("Mat_Body", scene);
      const holoMat = new StandardMaterial("Mat_Holo", scene);
      const lashMat = new StandardMaterial("Mat_LashLine", scene);
      const ctrl = new MmdAnimeShaderController();
      ctrl.attachToMaterials([bodyMat, holoMat, lashMat]);
      expect(ctrl.getState().attachedMaterialCount).toBe(3);
      expect(holoMat.pluginManager?.getPlugin("MmdAnimeRimPlugin")).not.toBeNull();
      expect(lashMat.pluginManager?.getPlugin("MmdAnimeRimPlugin")).not.toBeNull();
      ctrl.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});
