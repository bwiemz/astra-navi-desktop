import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSafeAvatarStudioExportDir,
  AVATAR_STUDIO_MANIFEST_FILE,
  AVATAR_STUDIO_RIG2D_FILE,
  detectRasterImageFormat,
  encodeRgbaToPng,
  exportAvatarStudioAnpack,
  rasterizeSvgMarkupToPng,
  validateAvatarStudioAnpack,
} from "../src/core/avatarStudioExport.ts";
import {
  applyAvatarStudioMappingOverrides,
  ARKIT_52_BLENDSHAPES,
  autoMapAvatarDescriptor,
  autoMapAvatarFromBytes,
  computeAvatarBudgetDiagnostics,
} from "../src/core/avatarStudioMapper.ts";
import {
  auditWorkshopPackDirectory,
  buildWorkshopPackSigningPayload,
  signWorkshopPackDirectory,
} from "../src/core/workshopPack.ts";
import { testLimit } from "./helpers/testLimit.ts";
import {
  registerAvatarStudioIpc,
  StageContextYieldController,
} from "../src/main/settingsHandlers/avatarStudioIpc.ts";
import {
  AVATAR_STUDIO_IPC_CHANNELS,
  type AvatarStudioExportRequest,
  type AvatarStudioExportResultView,
  type AvatarStudioStageYieldRequest,
} from "../src/shared/avatarStudioIpc.ts";
import { validateRig2dManifest, type Rig2dManifest } from "../src/shared/rig2dSchema.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

vi.mock("@babylonjs/core/Engines/engine", async () => {
  const { NullEngine: BabylonNull } = await import("@babylonjs/core/Engines/nullEngine");
  class HeadlessP6Engine extends BabylonNull {
    override getDeltaTime(): number {
      return 16;
    }
  }
  return { Engine: HeadlessP6Engine };
});

vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
  SdefInjector: { OverrideEngineCreateEffect: () => undefined },
}));

vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
  GetMmdWasmInstance: () => Promise.reject(new Error("headless test: bullet wasm stub")),
}));

const ROOT = resolve(import.meta.dirname, "..");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  vi.restoreAllMocks();
});

async function makeTempDir(prefix = "astra-p6-studio-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function importRendererMod<T>(relPath: string): Promise<T> {
  return (await import(/* @vite-ignore */ join(ROOT, relPath))) as T;
}

function createHappyDomSandbox(): { window: Window; cleanup: () => void } {
  const win = new Window({ url: "http://127.0.0.1/settings.html" });
  const target = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "Event", "HTMLElement"] as const;
  const saved = keys.map((key) => ({
    key,
    had: Object.prototype.hasOwnProperty.call(target, key),
    value: target[key],
  }));
  target["window"] = win;
  target["document"] = win.document;
  target["Event"] = win.Event;
  target["HTMLElement"] = win.HTMLElement;
  const cleanup = (): void => {
    for (const entry of saved) {
      if (entry.had) target[entry.key] = entry.value;
      else Reflect.deleteProperty(target, entry.key);
    }
    void win.happyDOM.close();
  };
  cleanups.push(cleanup);
  return { window: win, cleanup };
}

function buildGlbContainer(jsonObj: Record<string, unknown>, binBody: Buffer): Buffer {
  const rawJson = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPad = (4 - (rawJson.length % 4)) % 4;
  const jsonChunk = Buffer.concat([rawJson, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (binBody.length % 4)) % 4;
  const binChunk = Buffer.concat([binBody, Buffer.alloc(binPad, 0x00)]);

  const totalLen = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4); // "JSON"

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4); // "BIN\0"

  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
}

function buildTestVrm10Bytes(): Buffer {
  const positions = new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0, 1.6, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.alloc(2),
  ]);
  const json: Record<string, unknown> = {
    asset: { version: "2.0", generator: "AstraStudioTest" },
    scene: 0,
    scenes: [{ name: "AstraVrmTest", nodes: [0] }],
    nodes: [
      { name: "Root", children: [1, 2] },
      { name: "HipsNode", children: [3] },
      { name: "BodyMeshNode", mesh: 0 },
      { name: "SpineNode", children: [4] },
      { name: "ChestNode", children: [5] },
      { name: "NeckNode", children: [6] },
      { name: "HeadNode", children: [7, 8] },
      { name: "LeftEyeNode" },
      { name: "RightEyeNode" },
    ],
    meshes: [
      {
        name: "Astra_Body_Mesh",
        extras: {
          targetNames: [
            "eyeBlinkLeft",
            "eyeBlinkRight",
            "jawOpen",
            "mouthSmileLeft",
            "mouthSmileRight",
            "browInnerUp",
            "cheekPuff",
            "tongueOut",
          ],
        },
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    materials: [{ name: "MToon_Outfit_Primary" }, { name: "MToon_Jacket" }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    buffers: [{ byteLength: bin.length }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: {
          name: "Astra VRM 1.0 Studio Sample",
          version: "1.0",
          authors: ["Astra Community"],
          licenseUrl: "https://opensource.org/licenses/MIT",
        },
        humanoid: {
          humanBones: {
            hips: { node: 1 },
            spine: { node: 3 },
            chest: { node: 4 },
            neck: { node: 5 },
            head: { node: 6 },
            leftEye: { node: 7 },
            rightEye: { node: 8 },
          },
        },
        expressions: {
          preset: {
            aa: { morphTargetBinds: [] },
            ih: { morphTargetBinds: [] },
            ou: { morphTargetBinds: [] },
            ee: { morphTargetBinds: [] },
            oh: { morphTargetBinds: [] },
            happy: { morphTargetBinds: [] },
            surprised: { morphTargetBinds: [] },
            sad: { morphTargetBinds: [] },
            angry: { morphTargetBinds: [] },
            relaxed: { morphTargetBinds: [] },
            neutral: { morphTargetBinds: [] },
          },
        },
      },
      VRMC_springBone: {
        specVersion: "1.0",
        springs: [
          { name: "HairFront", joints: [{ node: 6 }, { node: 7 }] },
          { name: "RibbonBack", joints: [{ node: 6 }, { node: 8 }] },
        ],
      },
    },
  };
  return buildGlbContainer(json, bin);
}

function buildTestPmxBytes(): Buffer {
  const chunks: Buffer[] = [];
  const pushU8 = (v: number): void => {
    const b = Buffer.alloc(1);
    b.writeUInt8(v, 0);
    chunks.push(b);
  };
  const pushU16 = (v: number): void => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v, 0);
    chunks.push(b);
  };
  const pushI32 = (v: number): void => {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v, 0);
    chunks.push(b);
  };
  const pushF32 = (v: number): void => {
    const b = Buffer.alloc(4);
    b.writeFloatLE(v, 0);
    chunks.push(b);
  };
  const pushText = (s: string): void => {
    const utf8 = Buffer.from(s, "utf8");
    pushI32(utf8.length);
    chunks.push(utf8);
  };

  chunks.push(Buffer.from("PMX ", "ascii"));
  pushF32(2.0);
  // Globals (8 bytes): utf8(1), addVec4(0), vertIdx(2), texIdx(1), matIdx(1), boneIdx(2), morphIdx(2), rigidIdx(1)
  pushU8(8);
  chunks.push(Buffer.from([1, 0, 2, 1, 1, 2, 2, 1]));

  pushText("アストラMMDテスト");
  pushText("Astra MMD Test");
  pushText("JP comment");
  pushText("EN comment");

  // 0 vertices, 9 surface indices (= 3 triangles), 2 textures, 2 materials
  pushI32(0);
  pushI32(9);
  chunks.push(Buffer.alloc(9 * 2));
  pushI32(2);
  pushText("tex/face.png");
  pushText("tex/outfit.png");

  pushI32(2);
  for (const [jp, en] of [
    ["制服", "Uniform"],
    ["ヘイロー材質", "Halo_Material"],
  ] as const) {
    pushText(jp);
    pushText(en);
    chunks.push(Buffer.alloc(65 + 1 * 2 + 1)); // diffuse..sphereMode
    pushU8(1); // toonFlag = shared
    pushU8(0); // toon index
    pushText(""); // memo
    pushI32(3); // surface count
  }

  // Bones (JP + EN)
  const bones: Array<[string, string]> = [
    ["全ての親", "mother"],
    ["センター", "center"],
    ["上半身", "upper body"],
    ["上半身2", "upper body2"],
    ["首", "neck"],
    ["頭", "head"],
    ["左目", "left eye"],
    ["右目", "right eye"],
    ["左腕", "left arm"],
    ["右腕", "right arm"],
    ["ヘイロー", "halo"],
  ];
  pushI32(bones.length);
  for (const [jp, en] of bones) {
    pushText(jp);
    pushText(en);
    chunks.push(Buffer.alloc(12 + 2 + 4)); // pos + parent + layer
    pushU16(0); // flags (tail offset vector)
    chunks.push(Buffer.alloc(12)); // tail offset
  }

  // Morphs (JP + EN)
  const morphs: Array<[string, string]> = [
    ["まばたき", "blink"],
    ["ウィンク", "wink"],
    ["ウィンク右", "wink_right"],
    ["あ", "a"],
    ["い", "i"],
    ["う", "u"],
    ["え", "e"],
    ["お", "o"],
    ["にこり", "smile"],
    ["困る", "troubled"],
    ["びっくり", "surprised"],
    ["怒り", "angry"],
    ["照れ", "blush"],
    ["ヘイロー", "halo"],
  ];
  pushI32(morphs.length);
  for (const [jp, en] of morphs) {
    pushText(jp);
    pushText(en);
    pushU8(1); // panel
    pushU8(1); // vertex morph
    pushI32(0); // 0 elements
  }

  // 0 display frames, 6 rigid bodies
  pushI32(0);
  pushI32(6);

  return Buffer.concat(chunks);
}

function buildMixamoGlbBytes(): Buffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(indices.buffer),
    Buffer.alloc(2),
  ]);
  return buildGlbContainer(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ name: "MixamoHero", nodes: [0] }],
      nodes: [
        { name: "mixamorig:Hips" },
        { name: "mixamorig:Spine" },
        { name: "mixamorig:Spine2" },
        { name: "mixamorig:Neck" },
        { name: "mixamorig:Head" },
        { name: "mixamorig:LeftShoulder" },
        { name: "mixamorig:LeftArm" },
        { name: "mixamorig:LeftForeArm" },
        { name: "mixamorig:LeftHand" },
        { name: "mixamorig:RightArm" },
        { name: "mixamorig:LeftUpLeg" },
        { name: "mixamorig:LeftLeg" },
        { name: "mixamorig:LeftFoot" },
        { name: "HeroMeshNode", mesh: 0 },
      ],
      meshes: [
        {
          name: "Mixamo_Outfit_Coat",
          extras: {
            targetNames: [...ARKIT_52_BLENDSHAPES],
          },
          primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
        },
      ],
      materials: [{ name: "Coat_PBR" }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 6 },
      ],
      buffers: [{ byteLength: bin.length }],
    },
    bin,
  );
}

function buildValidThirdPartyRig2d(rigId = "custom-raster-2d"): Rig2dManifest {
  return {
    schemaVersion: 1,
    rigId,
    name: "Custom Raster 2D Rig",
    license: "MIT",
    canvas: { width: 256, height: 256 },
    layers: [
      { id: "base", asset: "layers/base.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1, role: "base" },
      { id: "eyes", asset: "layers/eyes_open.png", zIndex: 10, anchorX: 0.5, anchorY: 0.45, opacity: 1, role: "eyes" },
      { id: "mouth", asset: "layers/mouth_closed.png", zIndex: 20, anchorX: 0.5, anchorY: 0.6, opacity: 1, role: "mouth" },
    ],
    expressions: {
      neutral: "layers/expr_neutral.png",
      happy: "layers/expr_happy.png",
      warm: "layers/expr_warm.png",
      focused: "layers/expr_focused.png",
      thinking: "layers/expr_thinking.png",
      surprised: "layers/expr_surprised.png",
      sleepy: "layers/expr_sleepy.png",
      alert: "layers/expr_alert.png",
    },
    mouthVisemes: {
      closed: "layers/mouth_closed.png",
      aa: "layers/mouth_aa.png",
      ih: "layers/mouth_ih.png",
      ou: "layers/mouth_ou.png",
      ee: "layers/mouth_ee.png",
      oh: "layers/mouth_oh.png",
    },
    blinkFrames: {
      open: "layers/eyes_open.png",
      closed: "layers/eyes_closed.png",
    },
    idleBob: {
      amplitudePx: 3,
      periodSec: 3.4,
      swayDeg: 1.5,
    },
  };
}

function makeMockCanvas(id = "stage") {
  return {
    id,
    width: 320,
    height: 480,
    clientWidth: 320,
    clientHeight: 480,
    hidden: false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 480 }),
    getContext: () => null,
    toDataURL: () => "data:image/png;base64,AA==",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

describe("Phase 6 EM-9: Avatar Studio Mapper, 1-Click .anpack Exporter, Stage 3D Yield & Guarded IPC", () => {
  // ---------- 1. Auto-Mapper & VRAM Tier Diagnostics ----------

  it("auto-maps VRM 1.0 binary container with humanoid bones, ARKit-52, Astra visemes/expressions, and spring chains", () => {
    expect(ARKIT_52_BLENDSHAPES).toHaveLength(52);
    const vrmBytes = buildTestVrm10Bytes();
    const mapped = autoMapAvatarFromBytes(vrmBytes, { filename: "astra.vrm" });

    expect(mapped.ok).toBe(true);
    expect(mapped.format).toBe("vrm");
    expect(mapped.mode).toBe("3d");
    expect(mapped.bones["hips"]?.sourceName).toBe("HipsNode");
    expect(mapped.bones["head"]?.sourceName).toBe("HeadNode");
    expect(mapped.bones["leftEye"]?.sourceName).toBe("LeftEyeNode");
    expect(mapped.bones["rightEye"]?.sourceName).toBe("RightEyeNode");
    expect(mapped.visemeCoverageCount).toBe(5);
    expect(mapped.visemes.aa?.sourceName).toBe("aa");
    expect(mapped.visemes.oh?.sourceName).toBe("oh");
    expect(mapped.arkit52["eyeBlinkLeft"]?.sourceName).toBe("eyeBlinkLeft");
    expect(mapped.arkit52["jawOpen"]?.sourceName).toBe("jawOpen");
    expect(mapped.arkit52["tongueOut"]?.sourceName).toBe("tongueOut");
    expect(mapped.expressions.happy).toBeDefined();
    expect(mapped.expressions.surprised).toBeDefined();
    expect(mapped.budget.springChains).toBe(2);
    expect(mapped.budget.triangles).toBe(1);
    expect(mapped.budget.tiers["8gb"].status).toBe("pass");
    expect(mapped.outfitTargets).toContain("Astra_Body_Mesh");
    expect(mapped.outfitTargets).toContain("MToon_Jacket");

    // Manual override updates mappings & coverage cleanly
    const overridden = applyAvatarStudioMappingOverrides(mapped, {
      bones: { head: "CustomHeadBone" },
      arkit52: { cheekSquintLeft: "CustomBlushL" },
    });
    expect(overridden.bones["head"]).toEqual({ sourceName: "CustomHeadBone", confidence: "manual" });
    expect(overridden.arkit52["cheekSquintLeft"]).toEqual({
      sourceName: "CustomBlushL",
      confidence: "manual",
    });
    expect(overridden.arkitCoverageCount).toBe(mapped.arkitCoverageCount + 1);
  });

  it("auto-maps binary MMD .pmx (JP & EN bone/morph names including 全ての親, センター, 上半身, 頭, まばたき, あ..お, ヘイロー)", () => {
    const pmxBytes = buildTestPmxBytes();
    const mapped = autoMapAvatarFromBytes(pmxBytes, { filename: "astra-mmd.pmx" });

    expect(mapped.ok).toBe(true);
    expect(mapped.format).toBe("pmx");
    expect(mapped.bones["root"]?.sourceName).toBe("全ての親");
    expect(mapped.bones["hips"]?.sourceName).toBe("センター");
    expect(mapped.bones["chest"]?.sourceName).toBe("上半身");
    expect(mapped.bones["upperChest"]?.sourceName).toBe("上半身2");
    expect(["頭", "head"]).toContain(mapped.bones["head"]?.sourceName);
    expect(["左目", "left eye"]).toContain(mapped.bones["leftEye"]?.sourceName);
    expect(["ヘイロー", "halo"]).toContain(mapped.bones["halo"]?.sourceName);

    // Pure-Japanese PMX bones/morphs (zero English strings) also map deterministically
    const jpOnly = autoMapAvatarDescriptor({
      format: "pmx",
      boneNames: ["全ての親", "センター", "上半身", "首", "頭", "左目", "右目", "ヘイロー"],
      morphNames: ["まばたき", "ウィンク", "あ", "い", "う", "え", "お", "にこり", "ヘイロー"],
    });
    expect(jpOnly.bones["head"]?.sourceName).toBe("頭");
    expect(jpOnly.bones["leftEye"]?.sourceName).toBe("左目");
    expect(jpOnly.bones["halo"]?.sourceName).toBe("ヘイロー");
    expect(jpOnly.visemeCoverageCount).toBe(5);
    expect(mapped.visemeCoverageCount).toBe(5);
    expect(mapped.visemes.aa?.sourceName).toBe("あ");
    expect(mapped.visemes.ih?.sourceName).toBe("い");
    expect(mapped.visemes.ou?.sourceName).toBe("う");
    expect(mapped.visemes.ee?.sourceName).toBe("え");
    expect(mapped.visemes.oh?.sourceName).toBe("お");
    expect(mapped.arkit52["eyeBlinkLeft"]).toBeDefined();
    expect(mapped.arkit52["eyeBlinkRight"]).toBeDefined();
    expect(mapped.arkit52["jawOpen"]?.sourceName).toBe("あ");
    expect(["にこり", "smile"]).toContain(mapped.expressions.happy?.sourceName);
    expect(["びっくり", "surprised"]).toContain(mapped.expressions.surprised?.sourceName);
    expect(mapped.expressions.alert).toBeDefined();
    expect(jpOnly.expressions.happy?.sourceName).toBe("にこり");
    expect(mapped.budget.triangles).toBe(3);
    expect(mapped.budget.springChains).toBe(6);
    expect(mapped.outfitTargets).toContain("制服");
  });

  it("auto-maps .glb Mixamo binary (full 52/52 ARKit-52 coverage) and Blender Rigify descriptors", () => {
    const mixamoBytes = buildMixamoGlbBytes();
    const mixamo = autoMapAvatarFromBytes(mixamoBytes, { filename: "mixamo.glb" });
    expect(mixamo.ok).toBe(true);
    expect(mixamo.format).toBe("glb");
    expect(mixamo.bones["hips"]?.sourceName).toBe("mixamorig:Hips");
    expect(mixamo.bones["head"]?.sourceName).toBe("mixamorig:Head");
    expect(mixamo.bones["leftUpperArm"]?.sourceName).toBe("mixamorig:LeftArm");
    expect(mixamo.bones["leftLowerArm"]?.sourceName).toBe("mixamorig:LeftForeArm");
    expect(mixamo.arkitCoverageCount).toBe(52);
    expect(mixamo.arkitCoveragePct).toBe(100);

    const rigify = autoMapAvatarDescriptor({
      format: "glb",
      name: "Rigify Character",
      boneNames: [
        "root",
        "DEF-hips",
        "DEF-spine.001",
        "DEF-spine.002",
        "DEF-spine.003",
        "DEF-neck",
        "DEF-head",
        "DEF-eye.L",
        "DEF-eye.R",
        "DEF-shoulder.L",
        "DEF-upper_arm.L",
        "DEF-forearm.L",
        "DEF-hand.L",
        "DEF-thigh.R",
        "DEF-shin.R",
        "DEF-foot.R",
      ],
      morphNames: ["Key.eyeBlinkLeft", "Key.eyeBlinkRight", "Key.jawOpen", "Key.mouthFunnel"],
      triangleCount: 48_000,
      textureMemoryMb: 180,
      springChainCount: 16,
    });
    expect(rigify.ok).toBe(true);
    expect(rigify.bones["hips"]?.sourceName).toBe("DEF-hips");
    expect(rigify.bones["head"]?.sourceName).toBe("DEF-head");
    expect(rigify.bones["leftUpperArm"]?.sourceName).toBe("DEF-upper_arm.L");
    expect(rigify.bones["rightLowerLeg"]?.sourceName).toBe("DEF-shin.R");
    expect(rigify.arkit52["eyeBlinkLeft"]?.sourceName).toBe("Key.eyeBlinkLeft");
    expect(rigify.budget.tiers["8gb"].status).toBe("warn");
    expect(rigify.budget.tiers["12gb"].status).toBe("pass");
  });

  it("strictly validates 2D rig.json via rig2dSchema.ts (accepts .png/.webp, rejects third-party .svg) and computes VRAM tier diagnostics", () => {
    const validRig = buildValidThirdPartyRig2d();
    const mapped2d = autoMapAvatarFromBytes(Buffer.from(JSON.stringify(validRig), "utf8"), {
      filename: "rig.json",
    });
    expect(mapped2d.ok).toBe(true);
    expect(mapped2d.format).toBe("rig2d");
    expect(mapped2d.mode).toBe("2d");
    expect(mapped2d.visemeCoverageCount).toBe(5);
    expect(mapped2d.expressionCoverageCount).toBe(8);
    expect(mapped2d.budget.tiers["8gb"].status).toBe("pass");

    // Third-party rig.json with .svg MUST fail closed
    const firstLayer = validRig.layers[0];
    expect(firstLayer).toBeDefined();
    const badSvgRig = {
      ...validRig,
      layers: [{ ...(firstLayer as Rig2dManifest["layers"][number]), asset: "layers/evil.svg" }],
    };
    const rejected2d = autoMapAvatarFromBytes(Buffer.from(JSON.stringify(badSvgRig), "utf8"), {
      filename: "rig.json",
    });
    expect(rejected2d.ok).toBe(false);
    expect(rejected2d.errors.some((e) => /\.svg/i.test(e))).toBe(true);

    // VRAM tier boundaries across 8gb / 12gb / 16gb / 24gb / 32gb
    const heavy = computeAvatarBudgetDiagnostics({
      triangles: 175_000,
      bones: 260,
      textureMemoryMb: 520,
      springChains: 42,
      morphCount: 64,
      materialCount: 24,
    });
    expect(heavy.tiers["8gb"].status).toBe("over-budget");
    expect(heavy.tiers["12gb"].status).toBe("over-budget");
    expect(heavy.tiers["16gb"].status).toBe("over-budget");
    expect(heavy.tiers["24gb"].status).toBe("pass");
    expect(heavy.tiers["32gb"].status).toBe("pass");
    expect(heavy.recommendedMinTier).toBe("24gb");
  });

  // ---------- 2. 1-Click Data-Only MIT .anpack Exporter & Security ----------

  it("exports valid 3D .anpack and rasterized 2D .anpack (pure PNG, zero .svg) passing rig2dSchema & workshopPack security audits", async () => {
    const tempRoot = await makeTempDir("astra-p6-export-");
    const fakeDataDir = join(tempRoot, "sealed-data");
    await mkdir(fakeDataDir, { recursive: true });

    // A) 3D VRM export with Ed25519 signature
    const out3d = join(tempRoot, "out-3d.anpack");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const exported3d = await exportAvatarStudioAnpack({
      outDir: out3d,
      mode: "3d",
      id: "astra-studio-vrm",
      name: "Astra Studio VRM",
      author: "Community Creator",
      license: "MIT",
      modelBytes: buildTestVrm10Bytes(),
      modelFilename: "astra.vrm",
      mapping: {
        bones: { head: "HeadNode", hips: "HipsNode" },
        arkit52: { eyeBlinkLeft: "eyeBlinkLeft", jawOpen: "jawOpen" },
        visemes: { aa: "aa", oh: "oh" },
        expressions: { happy: "happy" },
      },
      outfitToggles: { Astra_Body_Mesh: true, MToon_Jacket: false },
      cortanaHologram: {
        enabled: true,
        tintHex: "#22d3ee",
        rimIntensity: 1.6,
        showFootRing: true,
        showDataMotes: true,
      },
      defaultExpression: "warm",
      emotePresets: ["wave", "cheer"],
      privateKeyPem: privPem,
      dataDir: fakeDataDir,
    });

    expect(exported3d.ok).toBe(true);
    expect(exported3d.signed).toBe(true);
    expect(exported3d.studioMetadata.mitCommunityFree).toBe(true);
    expect(exported3d.filesWritten).toContain("manifest.json");
    expect(exported3d.filesWritten).toContain(AVATAR_STUDIO_MANIFEST_FILE);
    expect(exported3d.filesWritten).toContain("assets/astra.vrm");

    const audit3d = await auditWorkshopPackDirectory(out3d, {
      requireSignature: true,
      trustedPublicKeysPem: [pubPem],
    });
    expect(audit3d.ok).toBe(true);
    expect(audit3d.signatureStatus).toBe("verified");
    expect(audit3d.manifest?.kind).toBe("avatar");
    expect(audit3d.manifest?.dataOnly).toBe(true);

    // B) 2D Bundled Sample Rig rasterized export (converts EVERY internal SVG -> real PNG, ZERO .svg emitted!)
    const out2d = join(tempRoot, "out-2d-raster.anpack");
    const exported2d = await exportAvatarStudioAnpack({
      outDir: out2d,
      mode: "2d",
      id: "astra-raster-2d",
      name: "Astra Raster 2D",
      author: "Community Creator",
      useBundledSample2dRig: true,
      bundledRootDir: ROOT,
      dataDir: fakeDataDir,
    });

    expect(exported2d.ok).toBe(true);
    expect(exported2d.mode).toBe("2d");
    expect(exported2d.rasterizedSprites.length).toBeGreaterThanOrEqual(15);
    expect(exported2d.filesWritten.every((f) => !f.toLowerCase().endsWith(".svg"))).toBe(true);

    // Inspect exported rig.json strictly as third-party-anpack
    const rawRigJson = JSON.parse(await readFile(join(out2d, AVATAR_STUDIO_RIG2D_FILE), "utf8")) as unknown;
    const strictCheck = validateRig2dManifest(rawRigJson, { source: "third-party-anpack" });
    expect(strictCheck.ok).toBe(true);

    // Every emitted layer file must be real PNG bytes and ZERO .svg files exist anywhere in out2d
    const layersDirFiles = await readdir(join(out2d, "layers"));
    expect(layersDirFiles.length).toBeGreaterThanOrEqual(15);
    for (const f of layersDirFiles) {
      expect(f.endsWith(".png")).toBe(true);
      const bytes = await readFile(join(out2d, "layers", f));
      expect(detectRasterImageFormat(bytes)).toBe("png");
    }

    const audit2d = await validateAvatarStudioAnpack(out2d);
    expect(audit2d.ok).toBe(true);
    expect(audit2d.audit.ok).toBe(true);

    // C) Pure-TS RGBA -> PNG encoder sanity check
    const rgba = new Uint8Array(4 * 4 * 4).fill(200);
    const pngBuf = encodeRgbaToPng(4, 4, rgba);
    expect(detectRasterImageFormat(pngBuf)).toBe("png");
    const svgPng = rasterizeSvgMarkupToPng('<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" fill="#38e0ff"/></svg>', 64, 64);
    expect(detectRasterImageFormat(svgPng)).toBe("png");
  });

  // ---------- manifest.sig is a signature, not a program ----------
  // The signature is base64 text, and "MZ" (a Windows program's first two bytes) is two base64 letters,
  // so before this the program check refused 1 good signed pack in 4,096, at export and on import.
  it(
    'keeps a signed pack whose signature happens to start with "MZ", and the signature still verifies',
    async () => {
      const tempRoot = await makeTempDir("astra-p6-sig-");
      const fakeDataDir = join(tempRoot, "sealed-data");
      await mkdir(fakeDataDir, { recursive: true });
      const outDir = join(tempRoot, "out-mz.anpack");
      await exportAvatarStudioAnpack({
        outDir,
        mode: "3d",
        id: "astra-sig-mz",
        name: "Astra Sig MZ",
        author: "Community Creator",
        modelBytes: buildTestVrm10Bytes(),
        modelFilename: "astra.vrm",
        dataDir: fakeDataDir,
      });

      // Ed25519 is deterministic, so try fresh keys over this pack until one signs it as "MZ…" (about 4,096 tries).
      const first = generateKeyPairSync("ed25519")
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      const payload = buildWorkshopPackSigningPayload(
        (await signWorkshopPackDirectory(outDir, first)).files,
      );
      let found: { sigBase64: string; pubPem: string } | null = null;
      for (let tries = 0; tries < 200_000 && found === null; tries += 1) {
        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const sigBase64 = sign(null, payload, privateKey).toString("base64");
        if (sigBase64.startsWith("MZ")) {
          found = {
            sigBase64,
            pubPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
          };
        }
      }
      if (found === null) throw new Error("No key signed this pack as MZ in 200,000 tries.");
      await writeFile(join(outDir, "manifest.sig"), `${found.sigBase64}\n`, "utf8");

      const checked = await validateAvatarStudioAnpack(outDir, {
        requireSignature: true,
        trustedPublicKeysPem: [found.pubPem],
      });
      expect(checked.violations).toEqual([]);
      expect(checked.ok).toBe(true);
      expect(checked.audit.signatureStatus).toBe("verified");
    },
    testLimit(30_000),
  );

  it("refuses a manifest.sig that is not one base64 signature, also when the signature is handed in apart from it", async () => {
    const tempRoot = await makeTempDir("astra-p6-sig-");
    const fakeDataDir = join(tempRoot, "sealed-data");
    await mkdir(fakeDataDir, { recursive: true });
    const outDir = join(tempRoot, "out-signed.anpack");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    await exportAvatarStudioAnpack({
      outDir,
      mode: "3d",
      id: "astra-sig-shape",
      name: "Astra Sig Shape",
      author: "Community Creator",
      modelBytes: buildTestVrm10Bytes(),
      modelFilename: "astra.vrm",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      dataDir: fakeDataDir,
    });
    const realSig = (await readFile(join(outDir, "manifest.sig"), "utf8")).trim();
    // Handed in this way, the workshop audit checks the signature given and not the file on disk.
    const handedIn = { signatureBase64: realSig, trustedPublicKeysPem: [pubPem] };
    expect((await validateAvatarStudioAnpack(outDir, handedIn)).ok).toBe(true);

    const notOneSignature: ReadonlyArray<readonly [string, Buffer]> = [
      ["a Windows program", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])],
      ["a script", Buffer.from("#!/bin/sh\nrm -rf ~\n")],
      ["plain words", Buffer.from("hello\n")],
      ["two signatures", Buffer.from(`${realSig}\n${realSig}\n`)],
      ["a signature cut short", Buffer.from(`${realSig.slice(0, 40)}\n`)],
    ];
    for (const [label, bytes] of notOneSignature) {
      await writeFile(join(outDir, "manifest.sig"), bytes);
      const checked = await validateAvatarStudioAnpack(outDir, handedIn);
      expect(checked.ok, label).toBe(false);
      expect(checked.violations, label).toContain(
        'Signature file "manifest.sig" is not one base64 Ed25519 signature.',
      );
    }
  });

  it("still refuses a Windows program under any other name", async () => {
    const tempRoot = await makeTempDir("astra-p6-sig-");
    const fakeDataDir = join(tempRoot, "sealed-data");
    await mkdir(fakeDataDir, { recursive: true });
    const outDir = join(tempRoot, "out-unsigned.anpack");
    await exportAvatarStudioAnpack({
      outDir,
      mode: "3d",
      id: "astra-sig-other",
      name: "Astra Sig Other",
      author: "Community Creator",
      modelBytes: buildTestVrm10Bytes(),
      modelFilename: "astra.vrm",
      dataDir: fakeDataDir,
    });
    await writeFile(
      join(outDir, "notes.txt"),
      Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
    );
    const checked = await validateAvatarStudioAnpack(outDir);
    expect(checked.ok).toBe(false);
    expect(checked.violations).toContain(
      'Forbidden binary payload (PE/MZ executable header) detected in "notes.txt".',
    );
  });

  it("strictly rejects .svg, executable code extensions, traversal, symlinks, hardlinks, dataDir targets, and symlink-into-dataDir", async () => {
    const tempRoot = await makeTempDir("astra-p6-sec-");
    const fakeDataDir = join(tempRoot, "sealed-data");
    await mkdir(fakeDataDir, { recursive: true });

    // 1. Direct target inside sealed dataDir MUST be refused
    await expect(
      assertSafeAvatarStudioExportDir(join(fakeDataDir, "evil-pack.anpack"), fakeDataDir),
    ).rejects.toThrow(/dataDir|sealed data folder/i);

    // 2. Symlink pointing INTO sealed dataDir MUST be refused
    const symlinkIntoData = join(tempRoot, "innocent-link");
    await symlink(fakeDataDir, symlinkIntoData);
    await expect(
      assertSafeAvatarStudioExportDir(join(symlinkIntoData, "escape.anpack"), fakeDataDir),
    ).rejects.toThrow(/symlink|dataDir/i);

    // 3. Path traversal in raw outDir MUST be refused
    await expect(
      assertSafeAvatarStudioExportDir(`${tempRoot}/../escape.anpack`, fakeDataDir),
    ).rejects.toThrow(/traversal/i);

    // 4. Forbidden extensions (.svg, .js, .mjs, .cjs, .ts, .wasm, .html, .exe, .sh, .dll, .so, .dylib) MUST be refused
    const forbiddenExts = [".svg", ".js", ".mjs", ".cjs", ".ts", ".wasm", ".html", ".exe", ".sh", ".dll", ".so", ".dylib"];
    for (const ext of forbiddenExts) {
      await expect(
        exportAvatarStudioAnpack({
          outDir: join(tempRoot, `bad-ext-${ext.slice(1)}`),
          mode: "3d",
          id: "bad-ext-pack",
          name: "Bad Ext Pack",
          author: "Tester",
          modelBytes: buildTestVrm10Bytes(),
          modelFilename: "ok.vrm",
          extraAssets: { [`assets/payload${ext}`]: Buffer.from("payload") },
          dataDir: fakeDataDir,
        }),
      ).rejects.toThrow(/forbidden|blocked|outside/i);
    }

    // 5. Disguised <svg> bytes inside a .png sprite MUST be rejected
    const rig2d = buildValidThirdPartyRig2d();
    await expect(
      exportAvatarStudioAnpack({
        outDir: join(tempRoot, "fake-png-svg"),
        mode: "2d",
        id: "fake-png-svg",
        name: "Fake PNG",
        author: "Tester",
        rig2dManifest: rig2d,
        spriteLayers: {
          "layers/base.png": { kind: "raster", bytes: Buffer.from("<svg><script>alert(1)</script></svg>") },
        },
        dataDir: fakeDataDir,
      }),
    ).rejects.toThrow(/magic verification|SVG|disguised/i);

    // 6. Symlink & hardlink source model files MUST be rejected
    const realVrm = join(tempRoot, "real.vrm");
    await writeFile(realVrm, buildTestVrm10Bytes());
    const symVrm = join(tempRoot, "sym.vrm");
    await symlink(realVrm, symVrm);
    await expect(
      exportAvatarStudioAnpack({
        outDir: join(tempRoot, "out-sym-src"),
        mode: "3d",
        id: "sym-src",
        name: "Sym Src",
        author: "Tester",
        sourceModelPath: symVrm,
        dataDir: fakeDataDir,
      }),
    ).rejects.toThrow(/symlink/i);

    const hardVrm = join(tempRoot, "hard.vrm");
    await link(realVrm, hardVrm);
    await expect(
      exportAvatarStudioAnpack({
        outDir: join(tempRoot, "out-hard-src"),
        mode: "3d",
        id: "hard-src",
        name: "Hard Src",
        author: "Tester",
        sourceModelPath: hardVrm,
        dataDir: fakeDataDir,
      }),
    ).rejects.toThrow(/hard-linked|nlink/i);
  });

  // ---------- 3. Main Stage 3D Context Yield & Guaranteed Restore ----------

  it("yields main Stage 3D context before Studio opens and guarantees restore on close, 2D switch, error, or crash", async () => {
    const events: string[] = [];
    const yieldCtrl = new StageContextYieldController({
      onYield: ({ sessionId }) => events.push(`yield:${sessionId}`),
      onRestore: ({ reason }) => events.push(`restore:${reason}`),
    });

    // Real Stage instance stageContextYield hook test
    const stageMod = await importRendererMod<{
      Stage: {
        create(
          canvas: unknown,
          canvas2d?: unknown,
        ): Promise<{
          stageContextYield: {
            acquire(
              id: string,
              reason?: string,
            ): Promise<{ yielded: true; webglPaused: true; activeSessions: string[] }>;
            release(id: string): { yielded: boolean; webglPaused: boolean; activeSessions: string[] };
            releaseAll(): { yielded: boolean; webglPaused: boolean; activeSessions: string[] };
            status(): {
              active: boolean;
              mainStageYielded: boolean;
              activeSessions: string[];
              reason: string | null;
            };
          };
          dispose(): void;
        }>;
      };
    }>("src/renderer/src/stage.ts");

    const mainStage = await stageMod.Stage.create(
      makeMockCanvas("stage"),
      makeMockCanvas("stage-2d"),
    );
    cleanups.push(() => mainStage.dispose());

    const acquired = await mainStage.stageContextYield.acquire("studio-1", "studio-open");
    expect(acquired.yielded).toBe(true);
    expect(acquired.webglPaused).toBe(true);
    expect(mainStage.stageContextYield.status().mainStageYielded).toBe(true);

    const released = mainStage.stageContextYield.release("studio-1");
    expect(released.yielded).toBe(false);
    expect(mainStage.stageContextYield.status().mainStageYielded).toBe(false);

    // AvatarStudioViewport strict ordering: yield acquire BEFORE createEngine, guaranteed release on close & error!
    interface StudioViewportLike {
      open(mode?: "3d" | "2d"): Promise<{ open: boolean; webglActive: boolean; stageYieldHeld: boolean }>;
      setMode(mode: "3d" | "2d"): Promise<{ open: boolean; webglActive: boolean; stageYieldHeld: boolean }>;
      close(reason?: string): Promise<{ open: boolean; webglActive: boolean; stageYieldHeld: boolean }>;
      dispose(): Promise<void>;
      getSnapshot(): {
        open: boolean;
        mode: "3d" | "2d";
        webglActive: boolean;
        stageYieldHeld: boolean;
        activeExpression: string;
        activeEmote: string | null;
        cortanaHologram: { enabled: boolean; tintHex: string };
      };
    }
    const { AvatarStudioViewport } = await importRendererMod<{
      AvatarStudioViewport: new (opts: Record<string, unknown>) => StudioViewportLike;
    }>("src/renderer/src/avatarStudio/studioViewport.ts");

    const canvas3d = makeMockCanvas("studio-3d");
    const canvas2d = makeMockCanvas("studio-2d");

    const viewport = new AvatarStudioViewport({
      canvas3d,
      canvas2d,
      sessionId: "sess-a",
      stageContextYield: {
        acquire: (sid: string, reason: string) => {
          events.push(`hook-acquire:${sid}`);
          yieldCtrl.acquire(sid, reason);
        },
        release: (sid: string, reason: string) => {
          events.push(`hook-release:${sid}:${reason}`);
          yieldCtrl.release(sid, reason);
        },
      },
      createEngine: () => {
        events.push("engine-created");
        return new NullEngine();
      },
    });

    await viewport.open("3d");
    expect(events.indexOf("hook-acquire:sess-a")).toBeLessThan(events.indexOf("engine-created"));
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(true);
    expect(viewport.getSnapshot().webglActive).toBe(true);

    // Switching to 2D tears down WebGL and restores Stage 3D immediately
    await viewport.setMode("2d");
    expect(viewport.getSnapshot().webglActive).toBe(false);
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(false);

    // Switching back to 3D re-acquires yield, and close() restores Stage 3D
    await viewport.setMode("3d");
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(true);
    await viewport.close("user-closed");
    expect(viewport.getSnapshot().webglActive).toBe(false);
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(false);
    await viewport.dispose();

    // Error during WebGL Engine creation MUST automatically restore main Stage 3D!
    const failingViewport = new AvatarStudioViewport({
      canvas3d,
      canvas2d,
      sessionId: "sess-crash",
      stageContextYield: {
        acquire: (sid: string, reason: string) => yieldCtrl.acquire(sid, reason),
        release: (sid: string, reason: string) => yieldCtrl.release(sid, reason),
      },
      createEngine: () => {
        throw new Error("Simulated WebGL2 context allocation failure");
      },
    });
    await expect(failingViewport.open("3d")).rejects.toThrow(/WebGL2 context allocation failure/);
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(false);
    expect(yieldCtrl.getStatus().activeSessions).toEqual([]);

    // Renderer crash recovery via releaseAll
    yieldCtrl.acquire("sess-live", "studio-open");
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(true);
    yieldCtrl.releaseAll("settings-renderer-crashed");
    expect(yieldCtrl.getStatus().mainStageYielded).toBe(false);
  });

  // ---------- 4. Guarded IPC (assertSettingsWindow, assertDataUnlocked, dataDir confinement) ----------

  it("enforces assertSettingsWindow, locked-boot assertDataUnlocked refusal, and dataDir confinement on Avatar Studio IPC", async () => {
    const { ipcMain } = (await import("electron")) as unknown as {
      ipcMain: {
        _handlers?: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
        removeHandler?: (ch: string) => void;
      };
    };
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const origHandle = (ipcMain as unknown as { handle: (ch: string, fn: unknown) => void }).handle;
    vi.spyOn(ipcMain as unknown as { handle: (ch: string, fn: unknown) => void }, "handle").mockImplementation(
      (ch: string, fn: unknown) => {
        handlers.set(ch, fn as (event: unknown, ...args: unknown[]) => Promise<unknown>);
      },
    );
    cleanups.push(() => {
      (ipcMain as unknown as { handle: typeof origHandle }).handle = origHandle;
    });

    const tempRoot = await makeTempDir("astra-p6-ipc-");
    const fakeDataDir = join(tempRoot, "data");
    await mkdir(fakeDataDir, { recursive: true });

    let locked = true;
    const trustedSender = { id: 99 };
    const yieldLog: boolean[] = [];

    const { stageContextYield } = registerAvatarStudioIpc({
      assertSettingsWindow: (ev) => {
        if ((ev as { sender?: unknown })?.sender !== trustedSender) {
          throw new Error("Not allowed from here.");
        }
      },
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Encrypted data locked before ${label}`);
      },
      dataDir: () => fakeDataDir,
      bundledRootDir: () => ROOT,
      onStageContextYieldChanged: (req) => yieldLog.push(req.yield),
    });

    const exportHandler = handlers.get(AVATAR_STUDIO_IPC_CHANNELS.exportAnpack);
    const inspectHandler = handlers.get(AVATAR_STUDIO_IPC_CHANNELS.inspectSource);
    const yieldHandler = handlers.get(AVATAR_STUDIO_IPC_CHANNELS.setStageContextYield);
    if (!exportHandler || !inspectHandler || !yieldHandler) {
      throw new Error("Expected Avatar Studio IPC handlers to be registered.");
    }

    // 1. Unauthorized sender MUST be rejected
    await expect(
      exportHandler({ sender: { id: 1 } }, { outDir: join(tempRoot, "x"), mode: "2d", id: "x", name: "X", author: "A" }),
    ).rejects.toThrow(/Not allowed from here/);

    // 2. Locked boot MUST refuse export, inspect, and acquiring 3D yield
    await expect(
      exportHandler({ sender: trustedSender }, { outDir: join(tempRoot, "x"), mode: "2d", id: "x", name: "X", author: "A" }),
    ).rejects.toThrow(/locked/i);
    await expect(
      inspectHandler({ sender: trustedSender }, { descriptor: { format: "glb", boneNames: ["head"] } }),
    ).rejects.toThrow(/locked/i);
    await expect(
      yieldHandler({ sender: trustedSender }, { active: true, sessionId: "s1" }),
    ).rejects.toThrow(/locked/i);

    // 3. Unlock and test live IPC export + dataDir refusal + yield lifecycle
    locked = false;
    const yieldOn = (await yieldHandler(
      { sender: trustedSender },
      { active: true, sessionId: "s1", reason: "open" },
    )) as { mainStageYielded: boolean };
    expect(yieldOn.mainStageYielded).toBe(true);
    expect(yieldLog).toEqual([true]);

    // Refuses export inside sealed dataDir cleanly via IPC
    const refusedDataDir = (await exportHandler(
      { sender: trustedSender },
      {
        outDir: join(fakeDataDir, "inside-data.anpack"),
        mode: "2d",
        id: "inside-data",
        name: "Inside Data",
        author: "Tester",
        useBundledSample2dRig: true,
      },
    )) as AvatarStudioExportResultView;
    expect(refusedDataDir.ok).toBe(false);
    expect(refusedDataDir.violations[0]).toMatch(/dataDir|sealed data folder/i);

    // Valid 2D export outside dataDir succeeds (100% MIT Community free!)
    const okOut = join(tempRoot, "ipc-valid-2d.anpack");
    const okRes = (await exportHandler(
      { sender: trustedSender },
      {
        outDir: okOut,
        mode: "2d",
        id: "ipc-valid-2d",
        name: "IPC Valid 2D",
        author: "Tester",
        useBundledSample2dRig: true,
      },
    )) as AvatarStudioExportResultView;
    expect(okRes.ok).toBe(true);
    expect(existsSync(join(okOut, "manifest.json"))).toBe(true);
    expect(existsSync(join(okOut, "rig.json"))).toBe(true);

    // Release yield cleanly
    const yieldOff = (await yieldHandler(
      { sender: trustedSender },
      { active: false, sessionId: "s1", reason: "close" },
    )) as { mainStageYielded: boolean };
    expect(yieldOff.mainStageYielded).toBe(false);
    expect(stageContextYield.getStatus().mainStageYielded).toBe(false);
    expect(yieldLog).toEqual([true, false]);
  });

  // ---------- 5. Interactive Avatar Studio UI Panel + Static Security / Open-Core Audits ----------

  it("mounts DOM-safe Avatar Studio panel with interactive expressions, Cortana presets, outfits, emotes, and zero XSS / zero paywall / zero writeFileSync", async () => {
    const { window: win } = createHappyDomSandbox();
    const host = win.document.createElement("div");
    win.document.body.append(host);

    interface StudioPanelHandleLike {
      openStudio(mode?: "3d" | "2d"): Promise<{ open: boolean; stageYieldHeld: boolean }>;
      getViewportSnapshot(): {
        activeExpression: string;
        activeEmote: string | null;
        cortanaHologram: { enabled: boolean; tintHex: string };
      };
      unmount(): Promise<void>;
    }
    const { mountAvatarStudioPanel } = await importRendererMod<{
      mountAvatarStudioPanel: (
        container: unknown,
        bridge: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ) => StudioPanelHandleLike;
    }>("src/renderer/src/settings/avatarStudioPanel.ts");

    const yieldCalls: Array<{ active: boolean; sessionId: string }> = [];
    const panel = mountAvatarStudioPanel(
      host,
      {
        avatarStudio: {
          inspectSource: async () =>
            autoMapAvatarDescriptor({
              format: "vrm",
              name: '<script>alert("xss")</script>',
              boneNames: ["hips", "head"],
              morphNames: ["aa", "eyeBlinkLeft", "eyeBlinkRight"],
            }),
          exportAnpack: async (req: AvatarStudioExportRequest) => ({
            ok: true,
            outDir: req.outDir,
            packId: req.id,
            mode: req.mode,
            entryFile: "rig.json",
            filesWritten: ["manifest.json", "rig.json", "avatar-studio.json"],
            rasterizedSprites: ["layers/base.png"],
            violations: [],
            message: "Exported OK",
          }),
          validateAnpack: async (packDir: string) => ({
            ok: true,
            outDir: packDir,
            packId: "ok",
            mode: "2d",
            entryFile: "rig.json",
            filesWritten: [],
            rasterizedSprites: [],
            violations: [],
            message: "Audit OK",
          }),
          setStageContextYield: async (req: AvatarStudioStageYieldRequest) => {
            yieldCalls.push({ active: req.active, sessionId: req.sessionId });
            return {
              active: req.active,
              mainStageYielded: req.active,
              activeSessions: req.active ? [req.sessionId] : [],
              reason: req.reason ?? null,
            };
          },
          getStageContextYieldStatus: async () => ({
            active: false,
            mainStageYielded: false,
            activeSessions: [],
            reason: null,
          }),
        },
      },
      {
        createEngine: () => new NullEngine(),
      },
    );

    const opened = await panel.openStudio("3d");
    expect(opened.open).toBe(true);
    expect(opened.stageYieldHeld).toBe(true);
    expect(yieldCalls.at(-1)?.active).toBe(true);

    // Click expression, emote, Cortana hologram controls
    (host.querySelector("#avatar-studio-expr-happy") as unknown as { click(): void }).click();
    (host.querySelector("#avatar-studio-emote-cheer") as unknown as { click(): void }).click();
    const holoBox = host.querySelector("#avatar-studio-holo-enabled") as unknown as {
      checked: boolean;
      dispatchEvent(ev: unknown): boolean;
    };
    holoBox.checked = true;
    holoBox.dispatchEvent(new win.Event("change"));
    const tintInput = host.querySelector("#avatar-studio-holo-tint") as unknown as {
      value: string;
      dispatchEvent(ev: unknown): boolean;
    };
    tintInput.value = "#7c3aed";
    tintInput.dispatchEvent(new win.Event("change"));

    const snap = panel.getViewportSnapshot();
    expect(snap.activeExpression).toBe("happy");
    expect(snap.activeEmote).toBe("cheer");
    expect(snap.cortanaHologram.enabled).toBe(true);
    expect(snap.cortanaHologram.tintHex).toBe("#7c3aed");

    await panel.unmount();
    expect(yieldCalls.at(-1)?.active).toBe(false);

    // Static invariants audit across all new P6 Avatar Studio files:
    const uiFiles = [
      "src/renderer/src/settings/avatarStudioPanel.ts",
      "src/renderer/src/avatarStudio/studioViewport.ts",
    ];
    const forbiddenHtmlSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    for (const rel of uiFiles) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(forbiddenHtmlSink.test(src), `Unsafe HTML sink found in ${rel}`).toBe(false);
    }

    const backendFiles = [
      "src/core/avatarStudioMapper.ts",
      "src/core/avatarStudioExport.ts",
      "src/main/settingsHandlers/avatarStudioIpc.ts",
    ];
    for (const rel of backendFiles) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      // Zero plain fs.writeFileSync
      expect(/\bwriteFileSync\b/.test(src), `Plain writeFileSync found in ${rel}`).toBe(false);
      // Zero static top-level sharp / ML imports
      expect(
        /^import\s+(?!type\b).*?from\s+["'](sharp|onnxruntime-node|@huggingface\/transformers|kokoro-js|node-llama-cpp)["']/m.test(
          src,
        ),
        `Static ML/sharp import found in ${rel}`,
      ).toBe(false);
    }

    // Lazy dynamic import check on avatarStudioIpc.ts (no top-level static import of avatarStudioExport)
    const ipcSrc = readFileSync(join(ROOT, "src/main/settingsHandlers/avatarStudioIpc.ts"), "utf8");
    expect(
      /^import\s+(?!type\b).*avatarStudioExport/m.test(ipcSrc),
      "avatarStudioIpc.ts must lazy-load avatarStudioExport.ts dynamically",
    ).toBe(false);
    expect(ipcSrc).toContain('await import("../../core/avatarStudioExport.ts")');
  });
});
