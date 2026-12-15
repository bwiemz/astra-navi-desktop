import type {
  ActiveWindowDirection,
  CustomBrainDebugTelemetry,
  LiveSubtitlesTelemetry,
  PerchTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../src/shared/ipc.ts";
import type { HologramTelemetry } from "../../src/shared/hologramCamera.ts";
import { DEFAULT_LIVE_SUBTITLES_TELEMETRY } from "../../src/shared/liveSubtitles.ts";
import {
  createOffTacticalOfficerStatus,
  type TacticalOfficerStatus,
} from "../../src/shared/tacticalOfficer.ts";
import {
  createOffWindowsAgentPlatformStatus,
  type WindowsAgentPlatformStatus,
} from "../../src/shared/windowsAgentPlatform.ts";
import {
  createDefaultPluginSandboxPlatformSummary,
  type PluginSandboxPlatformSummary,
} from "../../src/shared/wasmPluginSandbox.ts";
import { DEFAULT_PERCH_TELEMETRY } from "../../src/shared/windowPerching.ts";
import {
  clampModelFraming,
  DEFAULT_MODEL_FRAMING,
  type ModelFraming,
} from "../../src/shared/spatialStage.ts";
import { computeComposedIgnoreMouseEvents } from "../../src/renderer/src/conversation.ts";
import { TactileTouchController, type TouchReactionEvent, type TouchRegion } from "../../src/renderer/src/spatialStage.ts";

/**
 * The 3D stage, replaced for a test of her own window: the real one (`src/renderer/src/stage.ts`)
 * needs a graphics card. This one draws nothing. It keeps what the page tells it, in order,
 * and answers the framing calls with the app's own clamping (`clampModelFraming`), so what the
 * page saves after a zoom or a drag is what the real stage would have handed back.
 *
 * In the test file (vi.mock is hoisted there):
 *
 *   vi.mock("../src/renderer/src/stage.ts", async () =>
 *     (await import("./helpers/stageStandIn.ts")).stageStandIn());
 *
 * and read it back with `standInStage()` once a page is open.
 */

export interface StageCall {
  method: string;
  args: unknown[];
}

const KEY = Symbol.for("astra-navi.test.stage");

interface StageRecord {
  stage: StandInStage | null;
  coachSteps: unknown[];
}

function record(): StageRecord {
  const holder = globalThis as unknown as Record<symbol, StageRecord | undefined>;
  return (holder[KEY] ??= { stage: null, coachSteps: [] });
}

export class StandInStage {
  /** Everything the page asked of the stage, in order. */
  readonly calls: StageCall[] = [];
  private framing: ModelFraming = { ...DEFAULT_MODEL_FRAMING };
  private model: string | null = null;
  private webcamStatus: WebcamPresenceStatus = {
    enabled: false,
    state: "off",
    detail: "Off (RAM-only — zero frames written to disk or uploaded).",
    present: false,
    pauseReason: null,
  };
  private hologramEnabled = false;
  private hologramWebcamDriver: unknown = null;
  private lightingMood: "studio" | "warm" | "hologram" | "focus" = "studio";
  private activeWindowDir: ActiveWindowDirection | null = null;
  private perchTelemetry: PerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY };
  private subtitlesTelemetry: LiveSubtitlesTelemetry = { ...DEFAULT_LIVE_SUBTITLES_TELEMETRY };
  private tacticalTelemetry: TacticalOfficerStatus = createOffTacticalOfficerStatus();
  private windowsAgentTelemetry: WindowsAgentPlatformStatus = createOffWindowsAgentPlatformStatus();
  private pluginSandboxTelemetry: PluginSandboxPlatformSummary =
    createDefaultPluginSandboxPlatformSummary();
  private customBrainTelemetry: CustomBrainDebugTelemetry | null = null;
  private readonly webcamListeners = new Set<(status: WebcamPresenceStatus) => void>();
  private readonly reachReadyListeners = new Set<(targetId: string) => void>();
  private readonly touch = new TactileTouchController();

  static create(): Promise<StandInStage> {
    const stage = new StandInStage();
    record().stage = stage;
    return Promise.resolve(stage);
  }

  /** The calls of one method, as their argument lists. */
  callsOf(method: string): unknown[][] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }

  private note(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  get hasModel(): boolean {
    return this.model !== null;
  }
  loadModel(url: string): Promise<boolean> {
    this.note("loadModel", url);
    this.model = url;
    return Promise.resolve(true);
  }
  clearModel(): void {
    this.note("clearModel");
    this.model = null;
  }
  getFraming(): ModelFraming {
    return { ...this.framing };
  }
  setFraming(next: Partial<ModelFraming>): ModelFraming {
    this.note("setFraming", next);
    this.framing = clampModelFraming({ ...this.framing, ...next });
    return { ...this.framing };
  }
  autoFrame(): ModelFraming {
    this.note("autoFrame");
    this.framing = { ...DEFAULT_MODEL_FRAMING };
    return { ...this.framing };
  }
  lookAt(x: number, y: number): void {
    this.note("lookAt", x, y);
  }
  playMotionBytes(...args: unknown[]): Promise<{ ok: false; reason: string }> {
    this.note("playMotionBytes", ...args);
    return Promise.resolve({ ok: false, reason: "The stand-in stage plays no clips." });
  }
  debugSnapshot(): null {
    return null;
  }
  play(...args: unknown[]): void {
    this.note("play", ...args);
  }
  playEmote(...args: unknown[]): void {
    this.note("playEmote", ...args);
  }
  setAsleep(...args: unknown[]): void {
    this.note("setAsleep", ...args);
  }
  setIdleLoopPreset(...args: unknown[]): void {
    this.note("setIdleLoopPreset", ...args);
  }
  setListening(...args: unknown[]): void {
    this.note("setListening", ...args);
  }
  setUserAttention(...args: unknown[]): void {
    this.note("setUserAttention", ...args);
  }
  setLowPowerMode(...args: unknown[]): void {
    this.note("setLowPowerMode", ...args);
  }
  setFullFrameRate(...args: unknown[]): void {
    this.note("setFullFrameRate", ...args);
  }
  setMood(...args: unknown[]): void {
    this.note("setMood", ...args);
  }
  setOnMotionClipEnded(...args: unknown[]): void {
    this.note("setOnMotionClipEnded", ...args);
  }
  setSolidBackdrop(...args: unknown[]): void {
    this.note("setSolidBackdrop", ...args);
  }
  setThinking(...args: unknown[]): void {
    this.note("setThinking", ...args);
  }
  setVisible(...args: unknown[]): void {
    this.note("setVisible", ...args);
  }
  setOccluded(...args: unknown[]): void {
    this.note("setOccluded", ...args);
  }
  suspendRender(...args: unknown[]): void {
    this.note("suspendRender", ...args);
  }
  resumeRender(): void {
    this.note("resumeRender");
  }
  yieldGpuTo2D(...args: unknown[]): Promise<{ yielded: true; mode: "2d-sprite"; webglPaused: true }> {
    this.note("yieldGpuTo2D", ...args);
    return Promise.resolve({ yielded: true, mode: "2d-sprite", webglPaused: true });
  }
  restoreGpuFrom2D(): { yielded: false; webglPaused: boolean } {
    this.note("restoreGpuFrom2D");
    return { yielded: false, webglPaused: false };
  }
  setFocusCompanyMode(active: boolean): { active: boolean; idlePreset: string; fpsCap: number } {
    this.note("setFocusCompanyMode", active);
    return { active, idlePreset: active ? "focused-stand" : "calm-breathe", fpsCap: active ? 15 : 30 };
  }
  setCompanionStateEnums(input: unknown): void {
    this.note("setCompanionStateEnums", input);
  }
  setWhisperPeek(active: boolean, side?: "left" | "right"): void {
    this.note("setWhisperPeek", active, side);
  }
  setReducedMotion(reduced: boolean): void {
    this.note("setReducedMotion", reduced);
  }
  setMissionPropActive(active: boolean): void {
    this.note("setMissionPropActive", active);
  }
  setHologramShader(...args: unknown[]): void {
    this.note("setHologramShader", ...args);
  }
  setLightingMood(mood: "studio" | "warm" | "hologram" | "focus"): void {
    this.lightingMood = mood;
    this.note("setLightingMood", mood);
  }
  getLightingMood(): "studio" | "warm" | "hologram" | "focus" {
    return this.lightingMood;
  }
  setDesktopCursorDirection(...args: unknown[]): boolean {
    this.note("setDesktopCursorDirection", ...args);
    return true;
  }
  clearDesktopCursorDirection(): void {
    this.note("clearDesktopCursorDirection");
  }
  setMusicReactiveEnabled(...args: unknown[]): void {
    this.note("setMusicReactiveEnabled", ...args);
  }
  feedMusicSpectrum(...args: unknown[]): void {
    this.note("feedMusicSpectrum", ...args);
  }
  applyToolActivityChoreography(...args: unknown[]): void {
    this.note("applyToolActivityChoreography", ...args);
  }
  applyToolOutcomeChoreography(...args: unknown[]): void {
    this.note("applyToolOutcomeChoreography", ...args);
  }
  processSpeechTextDelta(...args: unknown[]): null {
    this.note("processSpeechTextDelta", ...args);
    return null;
  }
  resetSpeechChoreography(): void {
    this.note("resetSpeechChoreography");
  }
  setVoiceLevel(...args: unknown[]): void {
    this.note("setVoiceLevel", ...args);
  }
  setAudioClock(...args: unknown[]): void {
    this.note("setAudioClock", ...args);
  }
  enqueueVisemeChunk(...args: unknown[]): void {
    this.note("enqueueVisemeChunk", ...args);
  }
  setVisemes(...args: unknown[]): void {
    this.note("setVisemes", ...args);
  }
  clearVisemes(): void {
    this.note("clearVisemes");
  }
  handlePointerDown(normX: number, normY: number, nowMs = Date.now()): TouchRegion {
    this.note("handlePointerDown", normX, normY, nowMs);
    return this.touch.onPointerDown(normX, normY, nowMs, this.framing);
  }
  handlePointerMove(normX: number, normY: number, nowMs = Date.now()): TouchReactionEvent | null {
    this.note("handlePointerMove", normX, normY, nowMs);
    return this.touch.onPointerMove(normX, normY, nowMs, this.framing);
  }
  handlePointerUp(normX: number, normY: number, nowMs = Date.now()): TouchReactionEvent | null {
    this.note("handlePointerUp", normX, normY, nowMs);
    return this.touch.onPointerUp(normX, normY, nowMs, this.framing);
  }
  triggerPmxExpression(...args: unknown[]): void {
    this.note("triggerPmxExpression", ...args);
  }
  triggerPlayfulCheekReaction(): void {
    this.note("triggerPlayfulCheekReaction");
  }
  hitTestSilhouette(clientX: number, clientY: number): boolean {
    this.note("hitTestSilhouette", clientX, clientY);
    return this.model !== null && this.touch.hitTest(clientX / 280, clientY / 430, this.framing) !== "none";
  }
  async setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: WebcamPauseReason; pauseDetail?: string },
  ): Promise<boolean> {
    this.note("setWebcamPresenceEnabled", enabled);
    if (enabled) {
      this.emitWebcamStatus({
        enabled: true,
        state: "active",
        detail: "Active — waiting for motion in RAM only (zero frames saved).",
        present: false,
        pauseReason: null,
      });
      return true;
    }
    const pauseReason = options?.pauseReason ?? null;
    this.emitWebcamStatus(
      pauseReason !== null
        ? {
            enabled: true,
            state: "paused",
            detail: options?.pauseDetail ?? "Paused (camera released).",
            present: false,
            pauseReason,
          }
        : {
            enabled: false,
            state: "off",
            detail: "Off (RAM-only — zero frames written to disk or uploaded).",
            present: false,
            pauseReason: null,
          },
    );
    return false;
  }
  setHologramModeEnabled(enabled: boolean): void {
    this.note("setHologramModeEnabled", enabled);
    this.hologramEnabled = enabled;
  }
  attachHologramWebcamDriver(driver: unknown): void {
    this.note("attachHologramWebcamDriver", driver);
    this.hologramWebcamDriver = driver;
  }
  getHologramWebcamDriver(): unknown {
    return this.hologramWebcamDriver;
  }
  setResourcePressure(level: unknown): void {
    this.note("setResourcePressure", level);
  }
  setActiveWindowDirection(dir: ActiveWindowDirection | null): void {
    this.note("setActiveWindowDirection", dir);
    this.activeWindowDir = dir;
  }
  setPerchTelemetry(telemetry: PerchTelemetry): void {
    this.note("setPerchTelemetry", telemetry);
    this.perchTelemetry = {
      ...telemetry,
      stageRect: telemetry.stageRect ? { ...telemetry.stageRect } : null,
      targetRect: telemetry.targetRect ? { ...telemetry.targetRect } : null,
      activeWindowRect: telemetry.activeWindowRect ? { ...telemetry.activeWindowRect } : null,
    };
  }
  getPerchTelemetry(): PerchTelemetry {
    const t = this.perchTelemetry;
    return {
      ...t,
      stageRect: t.stageRect ? { ...t.stageRect } : null,
      targetRect: t.targetRect ? { ...t.targetRect } : null,
      activeWindowRect: t.activeWindowRect ? { ...t.activeWindowRect } : null,
    };
  }
  setSubtitlesTelemetry(telemetry: LiveSubtitlesTelemetry): void {
    this.note("setSubtitlesTelemetry", telemetry);
    this.subtitlesTelemetry = {
      ...telemetry,
      overlayRect: telemetry.overlayRect ? { ...telemetry.overlayRect } : null,
      activeCaptions: telemetry.activeCaptions.map((c) => ({ ...c })),
    };
  }
  getSubtitlesTelemetry(): LiveSubtitlesTelemetry {
    const t = this.subtitlesTelemetry;
    return {
      ...t,
      overlayRect: t.overlayRect ? { ...t.overlayRect } : null,
      activeCaptions: t.activeCaptions.map((c) => ({ ...c })),
    };
  }
  setTacticalTelemetry(status: TacticalOfficerStatus): void {
    this.note("setTacticalTelemetry", status);
    this.tacticalTelemetry = { ...status };
  }
  getTacticalTelemetry(): TacticalOfficerStatus {
    return { ...this.tacticalTelemetry };
  }
  setWindowsAgentTelemetry(status: WindowsAgentPlatformStatus): void {
    this.note("setWindowsAgentTelemetry", status);
    this.windowsAgentTelemetry = structuredClone(status);
  }
  getWindowsAgentTelemetry(): WindowsAgentPlatformStatus {
    return structuredClone(this.windowsAgentTelemetry);
  }
  setPluginSandboxTelemetry(status: PluginSandboxPlatformSummary): void {
    this.note("setPluginSandboxTelemetry", status);
    this.pluginSandboxTelemetry = structuredClone(status);
  }
  getPluginSandboxTelemetry(): PluginSandboxPlatformSummary {
    return structuredClone(this.pluginSandboxTelemetry);
  }
  setCustomBrainTelemetry(status: CustomBrainDebugTelemetry): void {
    this.note("setCustomBrainTelemetry", status);
    this.customBrainTelemetry = structuredClone(status);
  }
  getCustomBrainTelemetry(): CustomBrainDebugTelemetry | null {
    return this.customBrainTelemetry ? structuredClone(this.customBrainTelemetry) : null;
  }
  getHologramTelemetry(): HologramTelemetry {
    const active = this.hologramEnabled && this.webcamStatus.state === "active";
    return {
      enabled: this.hologramEnabled,
      active,
      headX: 0,
      headY: 0,
      headZ: 0,
      gazeTarget: active ? "viewer" : "idle",
      activeWindowDir: this.activeWindowDir
        ? { dx: this.activeWindowDir.dx, dy: this.activeWindowDir.dy }
        : null,
      frustumAsymmetry: { horizontal: 0, vertical: 0, depthScale: 1 },
    };
  }
  getWebcamPresenceStatus(): WebcamPresenceStatus {
    return { ...this.webcamStatus };
  }
  getWebcamParallaxOffset(): { offsetX: number; offsetY: number; yawDeg: number } {
    return { offsetX: 0, offsetY: 0, yawDeg: 0 };
  }
  onWebcamStatusChange(listener: (status: WebcamPresenceStatus) => void): () => void {
    this.webcamListeners.add(listener);
    return () => {
      this.webcamListeners.delete(listener);
    };
  }
  emitWebcamStatus(status: WebcamPresenceStatus): void {
    this.webcamStatus = { ...status };
    for (const listener of this.webcamListeners) listener({ ...status });
  }
  setWorkPresence(...args: unknown[]): void {
    this.note("setWorkPresence", ...args);
  }
  /** The stand-in has no arm bones, so there is no reach geometry to report. */
  getReachGeometry(): null {
    return null;
  }
  onReachReady(listener: (targetId: string) => void): () => void {
    this.reachReadyListeners.add(listener);
    return () => {
      this.reachReadyListeners.delete(listener);
    };
  }
  /** Tells the page her hand is in place for `targetId`, as the real stage does. */
  emitReachReady(targetId: string): void {
    for (const listener of this.reachReadyListeners) listener(targetId);
  }
  dispose(): void {
    this.note("dispose");
  }
  showCoachStep(...args: unknown[]): void {
    this.note("showCoachStep", ...args);
  }
  stopMotionClip(...args: unknown[]): void {
    this.note("stopMotionClip", ...args);
  }
  talk(...args: unknown[]): void {
    this.note("talk", ...args);
  }
  triggerEventReaction(...args: unknown[]): void {
    this.note("triggerEventReaction", ...args);
  }
}

/**
 * The stage the open page made, or an error when it made none. (`openCompanionPage` forgets
 * the last page's stage before it opens the next.)
 */
export function standInStage(): StandInStage {
  const { stage } = record();
  if (!stage) throw new Error("The page has not made its stage.");
  return stage;
}

/** What `vi.mock("../src/renderer/src/stage.ts", ...)` returns. */
export function stageStandIn(): Record<string, unknown> {
  return {
    Stage: StandInStage,
    computeComposedIgnoreMouseEvents,
    setCoachGuideState: (step: unknown): void => {
      record().coachSteps.push(step);
    },
  };
}
