import { describe, expect, it, vi } from "vitest";
import { ProceduralAvatarController } from "../src/renderer/src/avatarAnimator.ts";
import { Canvas2DAvatarRenderer, type Canvas2DContextLike } from "../src/renderer/src/canvas2dStage.ts";
import {
  detectAvatarAssetFormat,
  hasVrmExtension,
  parseDropped2DSpriteManifest,
  parseFallbackGlb,
  parseFallbackGltfJson,
  readFallbackAccessorFloat32,
  readFallbackAccessorIndices,
} from "../src/renderer/src/glbFallbackLoader.ts";
import {
  computeSpectrumBandsFromPcm,
  isWindowMaximizedOnDisplay,
  MusicReactiveController,
  normalizeFpsCap,
  STAGE_FPS_CAPS,
  StrictFrameRateLimiter,
  TactileSittingController,
  TactileTouchController,
  WindPhysicsModulator,
  type ActiveWindowGeometry,
  type DisplayWorkArea,
  type TouchAudioCue,
  type TouchReactionEvent,
} from "../src/renderer/src/spatialStage.ts";
import { VerletSpringSolver } from "../src/shared/vrm.ts";

function buildGlb(jsonObj: Record<string, unknown>, binData: Uint8Array): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPaddedLen = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonPaddedLen, 0x20);
  jsonBytes.copy(jsonChunk);

  const binPaddedLen = Math.ceil(binData.byteLength / 4) * 4;
  const binChunk = Buffer.alloc(binPaddedLen, 0x00);
  Buffer.from(binData).copy(binChunk);

  const totalLength = 12 + 8 + jsonChunk.length + (binPaddedLen > 0 ? 8 + binChunk.length : 0);
  const out = Buffer.alloc(totalLength);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);

  let offset = 12;
  out.writeUInt32LE(jsonChunk.length, offset);
  out.writeUInt32LE(0x4e4f534a, offset + 4);
  jsonChunk.copy(out, offset + 8);
  offset += 8 + jsonChunk.length;

  if (binPaddedLen > 0) {
    out.writeUInt32LE(binChunk.length, offset);
    out.writeUInt32LE(0x004e4942, offset + 4);
    binChunk.copy(out, offset + 8);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

// Valid minimal 1x1 RGBA PNG header + IHDR + IDAT + IEND bytes for texture validation tests.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

describe("Phase 3.3 Tactile Sitting: window-top, taskbar, cursor slide-aside & maximize fallback", () => {
  const displays: DisplayWorkArea[] = [
    { id: "primary", x: 0, y: 0, width: 1920, height: 1040, primary: true, scaleFactor: 1 },
  ];

  const floatingEditor: ActiveWindowGeometry = {
    id: "win-code",
    app: "code",
    title: "index.ts",
    rect: { x: 320, y: 360, width: 960, height: 600 },
    maximized: false,
    fullScreen: false,
  };

  it("sits on top of an active non-maximized window and slides smoothly aside when cursor approaches", () => {
    const ctrl = new TactileSittingController({
      mode: "auto",
      companionSize: { width: 240, height: 320 },
      cursorAvoidRadiusPx: 120,
      maxSlideAsidePx: 180,
      seatOverlapPx: 24,
    });

    const seated = ctrl.step(0, { displays, activeWindow: floatingEditor });
    expect(seated.anchor).toBe("window-top");
    expect(seated.seated).toBe(true);
    expect(seated.slidingAside).toBe(false);
    expect(seated.targetWindowId).toBe("win-code");
    // Bottom edge overlaps top of active window by seatOverlapPx (24px).
    expect(seated.y + seated.height).toBe(floatingEditor.rect.y + 24);

    // Move cursor right onto the companion's seated position -> smooth horizontal slide-aside.
    const cursorNear = { x: seated.x + seated.width / 2, y: seated.y + seated.height / 2 };
    const firstStep = ctrl.step(0.05, { displays, activeWindow: floatingEditor, cursor: cursorNear });
    expect(Math.abs(firstStep.x - seated.x)).toBeGreaterThan(0);

    let settled = firstStep;
    for (let i = 0; i < 40; i += 1) {
      settled = ctrl.step(0.05, { displays, activeWindow: floatingEditor, cursor: cursorNear });
    }
    expect(settled.slidingAside).toBe(true);
    expect(Math.abs(settled.slideAsideOffsetPx)).toBeGreaterThanOrEqual(90);
    expect(settled.x).toBeGreaterThanOrEqual(16);
    expect(settled.x + settled.width).toBeLessThanOrEqual(1920 - 16);

    // Cursor moves far away -> smoothly returns to original seated X.
    let returned = settled;
    for (let i = 0; i < 50; i += 1) {
      returned = ctrl.step(0.05, {
        displays,
        activeWindow: floatingEditor,
        cursor: { x: 20, y: 900 },
      });
    }
    expect(returned.slidingAside).toBe(false);
    expect(Math.abs(returned.x - seated.x)).toBeLessThanOrEqual(2);
  });

  it("shifts smoothly from window-top to taskbar sitting when the active window maximizes", () => {
    const ctrl = new TactileSittingController({
      mode: "auto",
      companionSize: { width: 240, height: 320 },
      seatOverlapPx: 20,
    });

    const onWindow = ctrl.step(0, { displays, activeWindow: floatingEditor });
    expect(onWindow.anchor).toBe("window-top");

    const maximizedWin: ActiveWindowGeometry = {
      ...floatingEditor,
      rect: { x: 0, y: 0, width: 1920, height: 1040 },
      maximized: true,
    };
    const primaryDisplay = displays[0];
    expect(primaryDisplay).toBeDefined();
    if (!primaryDisplay) throw new Error("expected primary display");
    expect(isWindowMaximizedOnDisplay(maximizedWin, primaryDisplay)).toBe(true);

    let afterMax = ctrl.step(0.05, {
      displays,
      activeWindow: maximizedWin,
      taskbarRect: { x: 0, y: 1040, width: 1920, height: 40 },
    });
    for (let i = 0; i < 45; i += 1) {
      afterMax = ctrl.step(0.05, {
        displays,
        activeWindow: maximizedWin,
        taskbarRect: { x: 0, y: 1040, width: 1920, height: 40 },
      });
    }
    expect(afterMax.anchor).toBe("taskbar");
    expect(afterMax.seated).toBe(true);
    expect(afterMax.y).toBe(1040 - 320);

    // Off mode disables sitting cleanly.
    ctrl.setMode("off");
    const parked = ctrl.computeTarget({ displays, activeWindow: floatingEditor });
    expect(parked.anchor).toBe("parked");
    expect(parked.seated).toBe(false);
  });
});

describe("Phase 3.3 Layered Micro-Life: eye -> head -> spine tracking, touch, wind & FFT music", () => {
  it("drives independent eye tracking fastest, leading head turn, which leads spine turn", () => {
    const ctrl = new ProceduralAvatarController();
    ctrl.setCursorTarget(0.85, 0.25);

    // After a single quick 30ms step, eyes must reach a far higher fraction of goal than head,
    // and head must lead spine rotation.
    const early = ctrl.step(0.03);
    const settledCtrl = new ProceduralAvatarController();
    settledCtrl.setCursorTarget(0.85, 0.25);
    let settled = settledCtrl.step(0.05);
    for (let i = 0; i < 80; i += 1) settled = settledCtrl.step(0.05);

    const eyeRatio = Math.abs(early.eyeYawDeg) / Math.max(0.1, Math.abs(settled.eyeYawDeg));
    const headRatio = Math.abs(early.headYawDeg) / Math.max(0.1, Math.abs(settled.headYawDeg));
    const spineRatio = Math.abs(early.spineYawDeg) / Math.max(0.1, Math.abs(settled.spineYawDeg));

    expect(eyeRatio).toBeGreaterThan(headRatio);
    expect(headRatio).toBeGreaterThan(spineRatio);
    expect(early.boneRotations["leftEye"]).toBeDefined();
    expect(early.boneRotations["rightEye"]).toBeDefined();
    expect(Math.abs(settled.spineYawDeg)).toBeGreaterThan(1);
    expect(Math.abs(settled.spineYawDeg)).toBeLessThanOrEqual(ctrl.maxSpineYawDeg);
  });

  it("detects head-pat rubbing and quick pokes on hit regions and emits audio + reaction hooks", () => {
    const touch = new TactileTouchController({ patCooldownMs: 300, pokeCooldownMs: 200 });
    const reactions: TouchReactionEvent[] = [];
    const audioCues: TouchAudioCue[] = [];
    touch.onReaction((ev) => reactions.push(ev));
    touch.onAudioCue((cue) => audioCues.push(cue));

    expect(touch.hitTest(0.5, 0.16)).toBe("head");
    expect(touch.hitTest(0.5, 0.32)).toBe("cheek");
    expect(touch.hitTest(0.5, 0.55)).toBe("torso");
    expect(touch.hitTest(0.02, 0.02)).toBe("none");

    // Simulate horizontal head-pat stroke back and forth across head region.
    touch.onPointerDown(0.4, 0.16, 1000);
    touch.onPointerMove(0.52, 0.16, 1050);
    const pat = touch.onPointerMove(0.44, 0.16, 1100);
    touch.onPointerUp(0.44, 0.16, 1150);

    expect(pat?.kind).toBe("head-pat");
    expect(pat?.region).toBe("head");
    expect(pat?.mood).toBe("happy");
    expect(reactions).toHaveLength(1);
    expect(audioCues).toHaveLength(1);

    // Feed touch reaction into ProceduralAvatarController -> damped squish + happy expression.
    if (!pat) throw new Error("expected head-pat reaction");
    const anim = new ProceduralAvatarController();
    anim.applyTouchReaction(pat);
    const postPat = anim.step(0.04);
    expect(Math.abs(postPat.touchSquishDeg)).toBeGreaterThan(0.5);
    expect(postPat.expressions["happy"]).toBeGreaterThan(0.5);

    // Simulate quick poke on cheek.
    touch.onPointerDown(0.5, 0.32, 2000);
    const poke = touch.onPointerUp(0.51, 0.32, 2080);
    expect(poke?.kind).toBe("poke");
    expect(poke?.region).toBe("cheek");
    expect(poke?.audioCue.id).toBe("gentle-boop");
    expect(audioCues).toHaveLength(2);
  });

  it("modulates VRM SpringBone Verlet chains and MMD gravity safely with wind physics", () => {
    const wind = new WindPhysicsModulator({
      enabled: true,
      baseStrength: 0.8,
      gustStrength: 0.6,
      directionDeg: 0,
    });
    wind.injectImpulse(1.2, 0, 0);
    const sample = wind.step(0.016, { audioEnergy: 0.5, motionVelocityX: -1.5 });
    expect(sample.vector[0]).toBeGreaterThan(0.5);
    expect(sample.magnitude).toBeLessThanOrEqual(3.5);
    expect(sample.mmdGravity[0]).toBeGreaterThan(0);
    expect(sample.mmdGravity[1]).toBeLessThanOrEqual(-82);

    // Verify wind measurably deflects a VerletSpringSolver hair chain while preserving length.
    const positions = new Map<number, [number, number, number]>([
      [0, [0, 1.0, 0]],
      [1, [0, 0.7, 0]],
    ]);
    const chain = [
      {
        name: "hair",
        colliders: [],
        joints: [
          { node: 0, hitRadius: 0.02, stiffness: 0.8, gravityPower: 1.0, gravityDir: [0, -1, 0] as const, dragForce: 0.3 },
          { node: 1, hitRadius: 0.02, stiffness: 0.8, gravityPower: 1.0, gravityDir: [0, -1, 0] as const, dragForce: 0.3 },
        ],
      },
    ];
    const calmSolver = new VerletSpringSolver(chain, (n) => positions.get(n) ?? [0, 0, 0]);
    const windySolver = new VerletSpringSolver(chain, (n) => positions.get(n) ?? [0, 0, 0]);
    for (let i = 0; i < 30; i += 1) {
      calmSolver.step(1 / 60, (n) => positions.get(n) ?? [0, 0, 0], undefined, [0, 0, 0]);
      windySolver.step(1 / 60, (n) => positions.get(n) ?? [0, 0, 0], undefined, sample.vector);
    }
    const calmTail = calmSolver.chains[0]?.joints[0]?.currentTail;
    const windyTail = windySolver.chains[0]?.joints[0]?.currentTail;
    if (!calmTail || !windyTail) throw new Error("expected spring bone tail");
    expect(windyTail[0]).toBeGreaterThan(calmTail[0] + 0.05);
    const len = Math.hypot(windyTail[0], windyTail[1] - 1.0, windyTail[2]);
    expect(len).toBeCloseTo(0.3, 2);

    // Disabled wind returns zero vector and baseline MMD gravity.
    wind.setConfig({ enabled: false });
    const offSample = wind.step(0.016);
    expect(offSample.vector).toEqual([0, 0, 0]);
    expect(offSample.mmdGravity).toEqual([0, -98, 0]);
  });

  it("extracts FFT/PCM music bands, detects beats, and drives bounded dance sway", () => {
    // Pure 140 Hz bass sine wave at 16 kHz.
    const bassPcm = new Float32Array(512);
    for (let i = 0; i < bassPcm.length; i += 1) {
      bassPcm[i] = Math.sin((2 * Math.PI * 140 * i) / 16_000);
    }
    const bands = computeSpectrumBandsFromPcm(bassPcm, 16_000);
    expect(bands.bass).toBeGreaterThan(0.5);
    expect(bands.bass).toBeGreaterThan(bands.treble * 2);

    const music = new MusicReactiveController({ enabled: true });
    // Feed periodic 120 BPM (500ms) heavy bass FFT bins.
    const loudBins = new Uint8Array(32).fill(40);
    loudBins[0] = 240;
    loudBins[1] = 230;
    loudBins[2] = 220;
    music.feedFrequencyBins(loudBins, 1000);
    const beat2 = music.feedFrequencyBins(loudBins, 1500);
    const stepped = music.step(0.08, 1580);
    expect(beat2.active).toBe(true);
    expect(beat2.beatPulse).toBeGreaterThan(0.3);
    expect(Math.abs(stepped.swayYawDeg) + Math.abs(stepped.swayRollDeg)).toBeGreaterThan(0.2);

    // Integrates cleanly into ProceduralAvatarController hips bounce & sway.
    const anim = new ProceduralAvatarController();
    anim.setMusicReactiveFrame(stepped);
    const pose = anim.step(0.05);
    expect(pose.hipsOffset[1]).toBeGreaterThan(0);

    // Silence decays smoothly back to inactive.
    let quiet = stepped;
    for (let i = 0; i < 40; i += 1) {
      quiet = music.step(0.1, 3000 + i * 100);
    }
    expect(quiet.active).toBe(false);
    expect(quiet.swayYawDeg).toBe(0);
  });
});

describe("Phase 3.3 Strict User-Selectable FPS Cap (`15 | 30 | 60`)", () => {
  it.each(STAGE_FPS_CAPS)(
    "never renders more than %d frames/sec even under 240 Hz display RAF ticks",
    (cap) => {
      const limiter = new StrictFrameRateLimiter({ cap });
      expect(limiter.getCap()).toBe(cap);
      let drawn = 0;
      // Simulate 1 full second at 240 Hz (240 ticks from t=0 to t=995.83ms).
      for (let tick = 0; tick < 240; tick += 1) {
        const nowMs = (tick * 1000) / 240;
        if (limiter.shouldRender(nowMs, "lively")) drawn += 1;
      }
      expect(drawn).toBe(cap);
    },
  );

  it("normalizes arbitrary cap inputs strictly to 15 | 30 | 60 and respects idle/lowPower ceilings", () => {
    expect(normalizeFpsCap(15)).toBe(15);
    expect(normalizeFpsCap(30)).toBe(30);
    expect(normalizeFpsCap(60)).toBe(60);
    expect(normalizeFpsCap(12)).toBe(15);
    expect(normalizeFpsCap(40)).toBe(30);
    expect(normalizeFpsCap(144)).toBe(60);
    expect(normalizeFpsCap("invalid", 30)).toBe(30);

    const limiter = new StrictFrameRateLimiter({ cap: 15 });
    expect(limiter.effectiveFps("lively")).toBe(15);
    expect(limiter.effectiveFps("idle")).toBe(15);
    expect(limiter.effectiveFps("asleep")).toBe(6);

    limiter.setCap(60);
    limiter.setLowPower(true);
    expect(limiter.effectiveFps("lively")).toBe(30);
  });
});

describe("Phase 3.3 Drag-and-Drop GLB/GLTF Fallback Loader & Open 2D Sprite Rig Preservation", () => {
  it("parses plain non-VRM .glb meshes, infers humanoid bones & morph names, and distinguishes .vrm", () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1.5, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const bin = Buffer.concat([
      Buffer.from(positions.buffer),
      Buffer.from(indices.buffer),
      Buffer.from([0, 0]),
    ]);
    const glb = buildGlb(
      {
        asset: { version: "2.0", generator: "Blender 5.0" },
        scene: 0,
        scenes: [{ name: "ChibiFallback", nodes: [0] }],
        nodes: [
          { name: "mixamorig:Hips", children: [1] },
          { name: "mixamorig:Spine", children: [2] },
          { name: "mixamorig:Head", mesh: 0 },
        ],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 6 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ],
        meshes: [
          {
            name: "BodyMesh",
            extras: { targetNames: ["jawOpen", "blink"] },
            primitives: [{ attributes: { POSITION: 0 }, indices: 1 }],
          },
        ],
      },
      bin,
    );

    expect(hasVrmExtension(glb)).toBe(false);
    expect(detectAvatarAssetFormat("robot.glb", glb)).toBe("glb");

    const parsed = parseFallbackGlb(glb, "robot.glb");
    expect(parsed.format).toBe("glb");
    expect(parsed.name).toBe("ChibiFallback");
    expect(parsed.humanoidBones["hips"]).toBe(0);
    expect(parsed.humanoidBones["spine"]).toBe(1);
    expect(parsed.humanoidBones["head"]).toBe(2);
    expect(parsed.morphNameSet.has("jawOpen")).toBe(true);
    expect(parsed.morphNameSet.has("blink")).toBe(true);
    expect(readFallbackAccessorFloat32(parsed, 0)).toHaveLength(9);
    expect(Array.from(readFallbackAccessorIndices(parsed, 1))).toEqual([0, 1, 2]);

    // A GLB containing VRMC_vrm is still classified as "vrm".
    const vrmGlb = buildGlb(
      {
        asset: { version: "2.0" },
        nodes: [{ name: "hips" }],
        extensions: { VRMC_vrm: { specVersion: "1.0", meta: { name: "VrmOne" } } },
      },
      new Uint8Array(0),
    );
    expect(hasVrmExtension(vrmGlb)).toBe(true);
    expect(detectAvatarAssetFormat("char.glb", vrmGlb)).toBe("vrm");
  });

  it("parses self-contained embedded .gltf JSON and blocks external/remote buffer or image URIs", () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const b64Buf = Buffer.from(positions.buffer).toString("base64");
    const b64Png = TINY_PNG.toString("base64");
    const gltfJson = JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "Head", mesh: 0 }],
      buffers: [{ uri: `data:application/octet-stream;base64,${b64Buf}`, byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
      images: [{ uri: `data:image/png;base64,${b64Png}` }],
      textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      meshes: [{ name: "Head", primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    });

    expect(detectAvatarAssetFormat("mascot.gltf")).toBe("gltf");
    const doc = parseFallbackGltfJson(gltfJson, "mascot.gltf");
    expect(doc.format).toBe("gltf");
    expect(doc.humanoidBones["head"]).toBe(0);
    expect(doc.images[0]?.decodedData?.mimeType).toBe("image/png");
    expect(readFallbackAccessorFloat32(doc, 0)).toHaveLength(9);

    // External HTTPS / relative / file URIs must be rejected for offline security.
    const remoteGltf = JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ uri: "https://evil.example/payload.bin", byteLength: 36 }],
    });
    expect(() => parseFallbackGltfJson(remoteGltf)).toThrow(/External glTF/i);

    const traversalGltf = JSON.stringify({
      asset: { version: "2.0" },
      images: [{ uri: "../../etc/passwd" }],
    });
    expect(() => parseFallbackGltfJson(traversalGltf)).toThrow(/External glTF/i);
  });

  it("preserves open 2D layered-sprite rig classification, validation, and Canvas2D rendering", async () => {
    const manifestJson = JSON.stringify({
      version: 1,
      name: "Community Open 2D Rig",
      width: 512,
      height: 512,
      layers: [
        { id: "base", asset: "sprites/body.png", zIndex: 0, role: "base" },
        { id: "eyes", asset: "sprites/eyes_open.png", zIndex: 2, role: "eyes" },
        { id: "mouth", asset: "sprites/mouth_closed.png", zIndex: 4, role: "mouth" },
      ],
      visemeAssets: { closed: "sprites/mouth_closed.png", A: "sprites/mouth_a.png" },
      blinkEyeAsset: "sprites/eyes_blink.png",
    });
    const bytes = new TextEncoder().encode(manifestJson);
    expect(detectAvatarAssetFormat("rig.json", bytes)).toBe("sprite2d");

    const parsed = parseDropped2DSpriteManifest(bytes);
    const drawImage = vi.fn();
    const fakeCtx: Canvas2DContextLike = {
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      drawImage,
      globalAlpha: 1,
    };

    const renderer = new Canvas2DAvatarRenderer({ ctx: fakeCtx });
    await renderer.load(parsed);
    renderer.renderFrame({
      mood: "happy",
      visemes: { A: 0.9, I: 0, U: 0, E: 0, O: 0 },
      blink: 0.8,
      gazeX: 0.4,
      gazeY: -0.2,
    });
    expect(drawImage).toHaveBeenCalledTimes(3);
    const layers = renderer.lastEvaluatedLayers();
    expect(layers.find((l) => l.id === "eyes")?.asset).toBe("sprites/eyes_blink.png");
    expect(layers.find((l) => l.id === "mouth")?.asset).toBe("sprites/mouth_a.png");
    await renderer.dispose();
  });
});
