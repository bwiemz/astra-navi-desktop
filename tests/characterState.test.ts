import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTER_STATES,
  CharacterStateMachine,
  OutcomeLedger,
  postureHintForCharacterState,
  type CharacterStateFrame,
} from "../src/core/characterState.ts";
import { MoodStateChannel, MoodStream, type LiveMoodSnapshot } from "../src/core/moodStream.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import type { ActiveWindowDirection, Mood } from "../src/shared/ipc.ts";
import {
  createCharacterStateSubtitlePayload,
  resolveSubtitleCharacterHud,
  type LiveSubtitlesOverlayPayload,
  type SubtitleCharacterHudState,
} from "../src/shared/liveSubtitles.ts";

interface SubtitlesVoiceCueEventLike {
  cue: string;
  prosody: string;
  state: string;
  avatarVisible: boolean;
  sequence: number;
}

interface SubtitlesDebugSnapshotLike {
  visible: boolean;
  avatarVisible: boolean;
  characterHud: SubtitleCharacterHudState;
}

interface StageCharacterApplicationLike {
  state: string;
  avatarVisible: boolean;
  canvasDriven: boolean;
  mood: Mood;
  gazeTarget: string;
  gaze: { x: number; y: number };
  voiceCue: string;
  captionBadge: string;
  captionText: string;
}

interface RealStageCoherenceLike {
  loadAvatarBytes(bytes: Uint8Array, filename: string): Promise<{ ok: boolean; format?: string }>;
  setActiveWindowDirection(dir: ActiveWindowDirection | null): void;
  applyCharacterStateFrame(frame: CharacterStateFrame): StageCharacterApplicationLike;
  getCharacterStateFrame(): CharacterStateFrame | null;
  getAvatarVisible(): boolean;
  onAvatarHiddenFallback(listener: (frame: CharacterStateFrame) => void): () => void;
  load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options?: {
      ctx?: {
        globalAlpha: number;
        clearRect(): void;
        save(): void;
        restore(): void;
        translate(x: number, y: number): void;
        rotate(rad: number): void;
        scale(x: number, y: number): void;
        drawImage(): void;
      } | null;
      loadAsset?: (path: string) => Promise<unknown>;
    },
  ): Promise<boolean>;
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessTestEngine extends NullEngine {
    override getDeltaTime(): number {
      return 33;
    }
  }
  return { Engine: HeadlessTestEngine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
}));

function buildGlbBuffer(jsonObj: Record<string, unknown>, binData: Uint8Array): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPaddedLen = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonPaddedLen, 0x20);
  jsonBytes.copy(jsonChunk);

  const binPaddedLen = Math.ceil(binData.byteLength / 4) * 4;
  const binChunk = Buffer.alloc(binPaddedLen, 0x00);
  Buffer.from(binData).copy(binChunk);

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(totalLength);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);

  let offset = 12;
  out.writeUInt32LE(jsonChunk.length, offset);
  out.writeUInt32LE(0x4e4f534a, offset + 4);
  jsonChunk.copy(out, offset + 8);
  offset += 8 + jsonChunk.length;

  out.writeUInt32LE(binChunk.length, offset);
  out.writeUInt32LE(0x004e4942, offset + 4);
  binChunk.copy(out, offset + 8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function buildTestVrm(): Uint8Array {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.7, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.from([0, 0]),
  ]);

  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1] },
      { name: "neck", translation: [0, 0.5, 0], children: [2] },
      { name: "head", translation: [0, 0.15, 0], mesh: 0, children: [3, 4] },
      { name: "leftEye", translation: [0.03, 0.05, 0.08] },
      { name: "rightEye", translation: [-0.03, 0.05, 0.08] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ name: "AvatarMesh", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "CoherenceTestVrm", version: "1.0.0", authors: ["test"], licenseUrl: "MIT" },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            neck: { node: 1 },
            head: { node: 2 },
            leftEye: { node: 3 },
            rightEye: { node: 4 },
          },
        },
        expressions: { preset: {} },
      },
    },
  };
  return buildGlbBuffer(json, bin);
}

interface FakeDomElement {
  tagName: string;
  id: string;
  className: string;
  hidden: boolean;
  textContent: string;
  dataset: Record<string, string>;
  children: FakeDomElement[];
  classList: { add(...cls: string[]): void };
  appendChild(child: FakeDomElement): FakeDomElement;
  insertBefore(child: FakeDomElement, ref: FakeDomElement | null): FakeDomElement;
  replaceChildren(...nodes: FakeDomElement[]): void;
}

function makeFakeElement(tagName: string, id = ""): FakeDomElement {
  const el: FakeDomElement = {
    tagName: tagName.toUpperCase(),
    id,
    className: "",
    hidden: false,
    textContent: "",
    dataset: {},
    children: [],
    classList: {
      add(...cls: string[]) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        el.className = [...set].join(" ");
      },
    },
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx === -1) el.children.push(child);
      else el.children.splice(idx, 0, child);
      return child;
    },
    replaceChildren(...nodes) {
      el.children = [...nodes];
    },
  };
  return el;
}

function installSubtitlesDom(): {
  stageEl: FakeDomElement;
  pillEl: FakeDomElement;
  stackEl: FakeDomElement;
  restore: () => void;
} {
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  const stageEl = makeFakeElement("main", "subtitles-stage");
  const pillEl = makeFakeElement("div", "subtitles-character-pill");
  pillEl.hidden = true;
  const stackEl = makeFakeElement("div", "subtitles-stack");
  stageEl.appendChild(pillEl);
  stageEl.appendChild(stackEl);

  const byId: Record<string, FakeDomElement> = {
    "subtitles-stage": stageEl,
    "subtitles-character-pill": pillEl,
    "subtitles-stack": stackEl,
  };

  (globalThis as Record<string, unknown>)["document"] = {
    getElementById: (id: string) => byId[id] ?? null,
    createElement: (tag: string) => makeFakeElement(tag),
  };

  return {
    stageEl,
    pillEl,
    stackEl,
    restore: () => {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
      else (globalThis as Record<string, unknown>)["document"] = prevDoc;
    },
  };
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.restoreAllMocks();
});

describe("CharacterStateMachine — Synchronized 4-Modality Transitions", () => {
  it("transitions deterministically across every operational state with synchronized gaze, expression, voice cue, and caption", () => {
    let tick = 0;
    const now = () => `2026-12-07T12:00:${String(tick++).padStart(2, "0")}.000Z`;
    const machine = new CharacterStateMachine({ avatarVisible: true, now });
    const seenStates = new Set<string>([machine.state]);
    const emitted: CharacterStateFrame[] = [];
    machine.subscribe((f) => emitted.push(f));

    // Initial idle state
    const init = machine.snapshot();
    expect(init.state).toBe("idle");
    expect(init.gaze).toEqual({ target: "user", weight: 0.35 });
    expect(init.expression).toEqual({ mood: "neutral", expression: "calm", posture: "neutral" });
    expect(init.voice).toEqual({ cue: "none", prosody: "warm" });
    expect(init.caption.badge).toBe("[Ready]");

    // 1. listening
    const fListen = machine.dispatch({ type: "voice_listening", hearing: true });
    seenStates.add(fListen.state);
    expect(fListen.state).toBe("listening");
    expect(fListen.previousState).toBe("idle");
    expect(fListen.gaze).toEqual({ target: "user", weight: 0.95 });
    expect(fListen.expression).toEqual({
      mood: "neutral",
      expression: "attentive",
      posture: "lean-in",
    });
    expect(fListen.voice).toEqual({ cue: "listen_chime", prosody: "attentive" });
    expect(fListen.caption.badge).toBe("[Listening]");

    // 2. thinking
    const fThink = machine.dispatch({ type: "turn_thinking", spoken: true });
    seenStates.add(fThink.state);
    expect(fThink.state).toBe("thinking");
    expect(fThink.gaze).toEqual({ target: "down_thinking", weight: 0.8 });
    expect(fThink.expression).toEqual({ mood: "thinking", expression: "thinking", posture: "tilt" });
    expect(fThink.voice).toEqual({ cue: "none", prosody: "attentive" });
    expect(fThink.caption.badge).toBe("[Thinking]");

    // 3. working
    const fWork = machine.dispatch({
      type: "tool_started",
      tool: "mcp:gmail.create_draft",
      label: "Drafting email to Mom",
    });
    seenStates.add(fWork.state);
    expect(fWork.state).toBe("working");
    expect(fWork.gaze).toEqual({ target: "active_window", weight: 0.85 });
    expect(fWork.expression).toEqual({
      mood: "thinking",
      expression: "focused",
      posture: "lean-in",
    });
    expect(fWork.voice).toEqual({ cue: "none", prosody: "crisp" });
    expect(fWork.caption.badge).toBe("[Working]");
    expect(fWork.caption.text).toContain("Drafting email to Mom");

    // 4. waiting_approval
    const fApprove = machine.dispatch({
      type: "approval_requested",
      id: "perm-1",
      title: "Send email to Mom?",
      detail: "To: mom@example.com",
    });
    seenStates.add(fApprove.state);
    expect(fApprove.state).toBe("waiting_approval");
    expect(fApprove.gaze).toEqual({ target: "approval_card", weight: 0.95 });
    expect(fApprove.expression).toEqual({
      mood: "surprised",
      expression: "awaiting-approval",
      posture: "lean-in",
    });
    expect(fApprove.voice).toEqual({ cue: "approval_ping", prosody: "cautious" });
    expect(fApprove.caption.badge).toBe("[Approval needed]");

    // 5. drafted_only (drafted email — NOT sent yet!)
    const draftLedger = new OutcomeLedger();
    draftLedger.recordToolResult({
      tool: "mcp:gmail.create_draft",
      input: { to: "Mom", subject: "Sunday dinner" },
      result: { status: "draft", sent: false, draftId: "dr_77" },
    });
    const fDraft = machine.dispatch({ type: "turn_completed", ledger: draftLedger });
    seenStates.add(fDraft.state);
    expect(fDraft.state).toBe("drafted_only");
    expect(fDraft.gaze).toEqual({ target: "approval_card", weight: 0.8 });
    expect(fDraft.expression).toEqual({
      mood: "thinking",
      expression: "draft-ready",
      posture: "tilt",
    });
    expect(fDraft.voice).toEqual({ cue: "draft_soft", prosody: "cautious" });
    expect(fDraft.caption.badge).toBe("[Draft ready]");
    expect(fDraft.caption.avatarHiddenFallback).toContain("not sent yet");

    // 6. verified_complete (confirmed delivery receipt!)
    const sentLedger = new OutcomeLedger();
    sentLedger.recordToolResult({
      tool: "mcp:gmail.send_email",
      input: { to: "Mom" },
      result: { status: "sent", sent: true, messageId: "msg_991", verified: true },
    });
    const fVerified = machine.dispatch({ type: "turn_completed", ledger: sentLedger });
    seenStates.add(fVerified.state);
    expect(fVerified.state).toBe("verified_complete");
    expect(fVerified.gaze).toEqual({ target: "user", weight: 0.9 });
    expect(fVerified.expression).toEqual({ mood: "happy", expression: "verified", posture: "nod" });
    expect(fVerified.voice).toEqual({ cue: "verified_chime", prosody: "crisp" });
    expect(fVerified.caption.badge).toBe("[Verified]");

    // 7. speaking
    const fSpeak = machine.dispatch({ type: "speaking_started", text: "I sent it to Mom." });
    seenStates.add(fSpeak.state);
    expect(fSpeak.state).toBe("speaking");
    expect(fSpeak.gaze).toEqual({ target: "user", weight: 0.9 });
    expect(fSpeak.caption.badge).toBe("[Speaking]");

    // 8. recap
    const fRecap = machine.dispatch({
      type: "recap_ready",
      summary: "2 builds passed while you were in game",
      count: 2,
    });
    seenStates.add(fRecap.state);
    expect(fRecap.state).toBe("recap");
    expect(fRecap.expression).toEqual({ mood: "happy", expression: "recap", posture: "perk" });
    expect(fRecap.voice).toEqual({ cue: "none", prosody: "warm" });
    expect(fRecap.caption.badge).toBe("[Recap]");

    // 9. error_alert
    const fError = machine.dispatch({ type: "error_raised", message: "Build failed on line 42" });
    seenStates.add(fError.state);
    expect(fError.state).toBe("error_alert");
    expect(fError.gaze).toEqual({ target: "alert", weight: 1.0 });
    expect(fError.expression).toEqual({ mood: "worried", expression: "alert", posture: "slump" });
    expect(fError.voice).toEqual({ cue: "alert_pulse", prosody: "cautious" });
    expect(fError.caption.badge).toBe("[Attention]");

    // 10. back to idle
    const fIdle = machine.dispatch({ type: "idle" });
    seenStates.add(fIdle.state);
    expect(fIdle.state).toBe("idle");
    expect(fIdle.sequence).toBe(emitted.length);

    // Every single one of the 10 operational states was exercised and emitted deterministically.
    expect([...seenStates].sort()).toEqual([...CHARACTER_STATES].sort());
  });

  it("wires CharacterStateMachine directly into MoodStateChannel and MoodStream for desktop and Pocket Astra", () => {
    const machine = new CharacterStateMachine({ avatarVisible: true });
    const moodChannel = new MoodStateChannel("neutral");
    const moodSnapshots: LiveMoodSnapshot[] = [];
    const stateFrames: CharacterStateFrame[] = [];

    const unsubMood = moodChannel.subscribe((snap) => moodSnapshots.push(snap));
    const unsubState = moodChannel.subscribeCharacterState((frame) => stateFrames.push(frame));
    const disconnect = moodChannel.connectCharacterStateMachine(machine);

    machine.dispatch({ type: "approval_requested", title: "Run deploy script?" });
    machine.dispatch({
      type: "tool_outcome",
      outcome: {
        id: "o1",
        tool: "create_draft",
        kind: "drafted",
        target: "release notes",
        summary: "Drafted release notes",
        domain: "message",
        recordedAt: "2026-12-07T12:00:00.000Z",
      },
    });
    machine.dispatch({
      type: "tool_outcome",
      outcome: {
        id: "o2",
        tool: "send_email",
        kind: "verified_sent",
        target: "release notes",
        summary: "Sent release notes",
        receipt: "msg_12",
        domain: "message",
        recordedAt: "2026-12-07T12:00:01.000Z",
      },
    });

    // Initial sync + 3 transitions = 4 broadcasts
    expect(moodSnapshots).toHaveLength(4);
    expect(stateFrames).toHaveLength(4);
    expect(moodSnapshots[1]).toMatchObject({
      mood: "surprised",
      expression: "awaiting-approval",
      posture: "lean-in",
    });
    expect(moodSnapshots[2]).toMatchObject({
      mood: "thinking",
      expression: "draft-ready",
      posture: "tilt",
    });
    expect(moodSnapshots[2]?.characterState?.state).toBe("drafted_only");
    expect(moodSnapshots[3]).toMatchObject({
      mood: "happy",
      expression: "verified",
      posture: "nod",
    });
    expect(moodChannel.characterStateSnapshot()?.state).toBe("verified_complete");

    // MoodStream.pushCharacterState forwards mood, posture hint, and frame cleanly
    const sinkMoods: string[] = [];
    const sinkPostures: unknown[] = [];
    const sinkFrames: CharacterStateFrame[] = [];
    const stream = new MoodStream({
      text: () => undefined,
      mood: (m) => sinkMoods.push(m),
      posture: (p) => sinkPostures.push(p),
      characterState: (f) => sinkFrames.push(f),
    });
    const latestFrame = machine.snapshot();
    stream.pushCharacterState(latestFrame);
    expect(sinkMoods).toEqual(["happy"]);
    expect(sinkPostures).toEqual([postureHintForCharacterState(latestFrame)]);
    expect(sinkFrames[0]?.state).toBe("verified_complete");

    disconnect();
    unsubMood();
    unsubState();
  });
});

describe("Avatar-Hidden Mode (avatarVisible: false) — Coherent Subtitles HUD & Voice Cues", () => {
  it("renders complete self-explanatory state captions and dispatches voice cues on subtitles HUD even when avatar canvas is hidden and live captions are empty", async () => {
    const dom = installSubtitlesDom();
    cleanups.push(dom.restore);

    const subsModPath = pathToFileURL(
      join(import.meta.dirname, "../src/renderer/src/subtitles.ts"),
    ).href;
    const subs = (await import(subsModPath)) as {
      renderSubtitlesOverlay(payload: LiveSubtitlesOverlayPayload): void;
      getSubtitlesDebugSnapshot(): SubtitlesDebugSnapshotLike;
      onSubtitleVoiceCue(listener: (event: SubtitlesVoiceCueEventLike) => void): () => void;
    };

    const voiceCues: Array<{
      cue: string;
      prosody: string;
      state: string;
      avatarVisible: boolean;
      sequence: number;
    }> = [];
    cleanups.push(subs.onSubtitleVoiceCue((ev) => voiceCues.push(ev)));

    const machine = new CharacterStateMachine({ avatarVisible: false });

    // 1. Listening while avatar is hidden -> HUD forces visible, renders self-explanatory fallback + listen_chime!
    const listenFrame = machine.dispatch({ type: "voice_listening" });
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(listenFrame));
    expect(dom.stageEl.dataset["visible"]).toBe("true");
    expect(dom.stageEl.dataset["hasCaptions"]).toBe("true");
    expect(dom.stageEl.dataset["avatarVisible"]).toBe("false");
    expect(dom.stageEl.dataset["characterState"]).toBe("listening");
    expect(dom.stageEl.dataset["voiceCue"]).toBe("listen_chime");
    expect(dom.pillEl.hidden).toBe(false);
    expect(dom.pillEl.dataset["avatarHidden"]).toBe("true");
    expect(dom.pillEl.children[0]?.textContent).toBe("[Listening]");
    expect(dom.pillEl.children[1]?.textContent).toContain("listening");
    expect(subs.getSubtitlesDebugSnapshot().avatarVisible).toBe(false);
    expect(subs.getSubtitlesDebugSnapshot().characterHud.forceOverlayVisible).toBe(true);

    // Re-rendering the exact same sequence must NOT double-fire the voice cue!
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(listenFrame));
    expect(voiceCues).toHaveLength(1);

    // 2. Waiting for approval while avatar hidden -> approval_ping + cautious prosody + clear badge
    const approvalFrame = machine.dispatch({
      type: "approval_requested",
      title: "Send invoice email to Acme",
    });
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(approvalFrame));
    expect(dom.pillEl.children[0]?.textContent).toBe("[Approval needed]");
    expect(dom.pillEl.children[1]?.textContent).toContain("Send invoice email to Acme");
    expect(dom.pillEl.dataset["voiceCue"]).toBe("approval_ping");

    // 3. Drafted only while avatar hidden -> draft_soft + explicit "(not sent yet)" caption!
    const draftLedger = new OutcomeLedger();
    draftLedger.recordToolResult({
      tool: "create_draft",
      input: { to: "Mom" },
      result: { status: "draft", sent: false },
    });
    const draftFrame = machine.dispatch({ type: "turn_completed", ledger: draftLedger });
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(draftFrame));
    expect(dom.pillEl.dataset["state"]).toBe("drafted_only");
    expect(dom.pillEl.children[0]?.textContent).toBe("[Draft ready]");
    expect(dom.pillEl.children[1]?.textContent).toContain("not sent yet");

    // 4. Verified complete while avatar hidden -> verified_chime + crisp prosody + [Verified] badge!
    const sentLedger = new OutcomeLedger();
    sentLedger.recordToolResult({
      tool: "send_email",
      input: { to: "Mom" },
      result: { status: "sent", sent: true, messageId: "msg-500" },
    });
    const verifiedFrame = machine.dispatch({ type: "turn_completed", ledger: sentLedger });
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(verifiedFrame));
    expect(dom.pillEl.dataset["state"]).toBe("verified_complete");
    expect(dom.pillEl.children[0]?.textContent).toBe("[Verified]");
    expect(dom.pillEl.children[1]?.textContent).toContain("Confirmed complete");

    // 5. Return to idle while avatar hidden & no captions -> overlay hides cleanly
    const idleFrame = machine.dispatch({ type: "idle" });
    subs.renderSubtitlesOverlay(createCharacterStateSubtitlePayload(idleFrame));
    expect(dom.pillEl.hidden).toBe(true);
    expect(dom.stageEl.dataset["visible"]).toBe("false");

    expect(voiceCues.map((c) => [c.state, c.cue, c.prosody, c.avatarVisible])).toEqual([
      ["listening", "listen_chime", "attentive", false],
      ["waiting_approval", "approval_ping", "cautious", false],
      ["drafted_only", "draft_soft", "cautious", false],
      ["verified_complete", "verified_chime", "crisp", false],
    ]);

    // Pure helper verifies avatarVisible: true uses concise text while avatarVisible: false uses full fallback
    const visibleHud = resolveSubtitleCharacterHud({
      characterState: draftFrame,
      avatarVisible: true,
    });
    const hiddenHud = resolveSubtitleCharacterHud({
      characterState: draftFrame,
      avatarVisible: false,
    });
    expect(visibleHud.text).toBe(draftFrame.caption.text);
    expect(visibleHud.forceOverlayVisible).toBe(false);
    expect(hiddenHud.text).toBe(draftFrame.caption.avatarHiddenFallback);
    expect(hiddenHud.forceOverlayVisible).toBe(true);
  });
});

describe("Real Babylon NullEngine Stage — Synchronized Gaze, Expression & Avatar-Hidden Fallback", () => {
  it("drives real VRM 3D gaze/expression, 2D sprite rig, and avatar-hidden fallback cleanly from CharacterStateFrame", async () => {
    const stageModPath = pathToFileURL(
      join(import.meta.dirname, "../src/renderer/src/stage.ts"),
    ).href;
    const mod = (await import(stageModPath)) as {
      Stage: {
        create(canvas: unknown): Promise<RealStageCoherenceLike>;
      };
    };

    const fakeCanvas = {
      width: 280,
      height: 430,
      toDataURL: () => "data:image/png;base64,",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const stage = await mod.Stage.create(fakeCanvas);
    cleanups.push(() => stage.dispose());

    const loaded = await stage.loadAvatarBytes(buildTestVrm(), "coherence-test.vrm");
    expect(loaded.ok).toBe(true);

    const machine = new CharacterStateMachine({ avatarVisible: true });

    // Working state with active window direction -> looks toward the active window
    stage.setActiveWindowDirection({ dx: 0.8, dy: 0.2, windowSeq: 1 });
    const workFrame = machine.dispatch({
      type: "tool_started",
      tool: "write_file",
      label: "Editing PlayerHealth.cpp",
    });
    const workApplied = stage.applyCharacterStateFrame(workFrame);
    expect(workApplied.canvasDriven).toBe(true);
    expect(workApplied.gazeTarget).toBe("active_window");
    expect(workApplied.gaze.x).toBeGreaterThan(0.4);
    expect(workApplied.mood).toBe("thinking");

    // Step animation and verify eye gaze moves positive toward the active window
    for (let i = 0; i < 10; i += 1) stage.debugSnapshot();
    const workSnap = stage.debugSnapshot().info;
    const workEye = workSnap["eyeGaze"] as [number, number];
    expect(workEye[0]).toBeGreaterThan(0.25);

    // Waiting for approval -> gaze shifts toward approval card (negative x, slightly down) & mood surprised
    const approvalFrame = machine.dispatch({
      type: "approval_requested",
      title: "Send email to Mom?",
    });
    const approvalApplied = stage.applyCharacterStateFrame(approvalFrame);
    expect(approvalApplied.gazeTarget).toBe("approval_card");
    expect(approvalApplied.gaze.x).toBeLessThan(-0.3);
    expect(approvalApplied.mood).toBe("surprised");

    for (let i = 0; i < 12; i += 1) stage.debugSnapshot();
    const approvalSnap = stage.debugSnapshot().info;
    const approvalEye = approvalSnap["eyeGaze"] as [number, number];
    expect(approvalEye[0]).toBeLessThan(-0.2);

    // Verified complete -> returns gaze to user (centered) with happy mood & verified chime
    const sentLedger = new OutcomeLedger();
    sentLedger.recordToolResult({
      tool: "send_email",
      input: { to: "Mom" },
      result: { status: "sent", sent: true, messageId: "msg_777" },
    });
    const verifiedFrame = machine.dispatch({ type: "turn_completed", ledger: sentLedger });
    const verifiedApplied = stage.applyCharacterStateFrame(verifiedFrame);
    expect(verifiedApplied.gazeTarget).toBe("user");
    expect(verifiedApplied.mood).toBe("happy");
    expect(verifiedApplied.voiceCue).toBe("verified_chime");
    expect(stage.getCharacterStateFrame()?.state).toBe("verified_complete");

    // Switch to avatar-hidden mode (`avatarVisible: false`): canvas is NOT driven, fallback fires coherently!
    const fallbacks: CharacterStateFrame[] = [];
    cleanups.push(stage.onAvatarHiddenFallback((frame) => fallbacks.push(frame)));

    const hiddenDraftFrame = machine.setAvatarVisible(false);
    stage.applyCharacterStateFrame(hiddenDraftFrame);
    expect(stage.getAvatarVisible()).toBe(false);

    const draftLedger = new OutcomeLedger();
    draftLedger.recordToolResult({
      tool: "create_draft",
      input: { to: "Mom" },
      result: { status: "draft", sent: false },
    });
    const draftedHidden = machine.dispatch({ type: "turn_completed", ledger: draftLedger });
    const hiddenApplied = stage.applyCharacterStateFrame(draftedHidden);
    expect(hiddenApplied.avatarVisible).toBe(false);
    expect(hiddenApplied.canvasDriven).toBe(false);
    expect(hiddenApplied.voiceCue).toBe("draft_soft");
    expect(hiddenApplied.captionBadge).toBe("[Draft ready]");
    expect(hiddenApplied.captionText).toContain("not sent yet");
    expect(fallbacks.at(-1)?.state).toBe("drafted_only");
    expect(fallbacks.at(-1)?.caption.avatarHiddenFallback).toContain("not sent yet");

    // Also verify 2D layered sprite rig responds to synchronized mood/gaze when visible again
    const draws: number[] = [];
    const spriteManifest: LayeredSpriteRigManifest = {
      version: 1,
      name: "coherence-2d",
      width: 256,
      height: 256,
      layers: [
        { id: "base", asset: "base.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "base" },
        { id: "eyes", asset: "eyes.png", zIndex: 1, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "eyes" },
      ],
      visemeAssets: {},
      moodOverlays: {},
    };
    await stage.load2DSpriteRig(spriteManifest, {
      ctx: {
        globalAlpha: 1,
        clearRect: () => undefined,
        save: () => undefined,
        restore: () => undefined,
        translate: () => undefined,
        rotate: () => undefined,
        scale: () => undefined,
        drawImage: () => draws.push(1),
      },
      loadAsset: async () => ({ width: 256, height: 256 }),
    });
    const visibleAgain = machine.setAvatarVisible(true);
    stage.applyCharacterStateFrame(visibleAgain);
    stage.debugSnapshot();
    expect(draws.length).toBeGreaterThan(0);
  });
});
