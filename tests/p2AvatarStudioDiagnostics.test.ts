import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Window, type HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLooseModelFolder, openModelBundle, packModel } from "../src/core/modelBundle.ts";
import {
  Canvas2DAvatarRenderer,
  type Canvas2DContextLike,
} from "../src/renderer/src/canvas2dStage.ts";
import { LayeredSpriteRigManifestSchema } from "../src/shared/avatar2d.ts";
import {
  analyzeAvatarCompatibility,
  analyzePmxBytes,
  analyzeSprite2DRig,
  type AvatarCompatibilityReport,
} from "../src/shared/avatarDiagnostics.ts";
import type { StudioToolsBridge } from "../src/shared/studioTools.ts";

interface AvatarStudioMod {
  getBundledSample2DRig(): {
    manifest: { name: string };
    svgByRelPath: ReadonlyMap<string, string>;
  };
  createWorkbenchAvatarPanel(
    container: HTMLElement,
    studio: StudioToolsBridge,
    setStatus: (msg: string) => void,
  ): {
    setActive(active: boolean): void;
    inspectReport(report: AvatarCompatibilityReport): void;
  };
  renderAvatarDiagnosticsSummary(
    target: HTMLElement,
    report: AvatarCompatibilityReport,
  ): void;
}

async function loadAvatarStudioMod(): Promise<AvatarStudioMod> {
  const url = pathToFileURL(
    join(import.meta.dirname, "../src/renderer/src/workbench/avatarStudio.ts"),
  ).href;
  return (await import(url)) as AvatarStudioMod;
}

const ROOT = resolve(import.meta.dirname, "..");
const SAMPLE_2D_DIR = join(ROOT, "assets", "models", "sample-2d-rig");
const BUNDLED_PMX_PATH = join(ROOT, "assets", "models", "ai-navigator", "ai-navigator.pmx");

const tempDirs: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function buildGlb(jsonObj: Record<string, unknown>, binData = new Uint8Array(48)): Uint8Array {
  const jsonBytes = Buffer.from(JSON.stringify(jsonObj), "utf8");
  const jsonPad = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = Buffer.alloc(jsonPad, 0x20);
  jsonBytes.copy(jsonChunk);

  const binPad = Math.ceil(binData.byteLength / 4) * 4;
  const binChunk = Buffer.alloc(binPad, 0);
  Buffer.from(binData).copy(binChunk);

  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonChunk.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(out, 20);
  const off = 20 + jsonChunk.length;
  out.writeUInt32LE(binChunk.length, off);
  out.writeUInt32LE(0x004e4942, off + 4);
  binChunk.copy(out, off + 8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

function buildCompleteVrm(): Uint8Array {
  return buildGlb({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: "hips", children: [1] },
      { name: "spine", children: [2, 5, 6] },
      { name: "neck", children: [3] },
      { name: "head", mesh: 0, children: [4, 7, 8] },
      { name: "hairSpring1", children: [10] },
      { name: "leftUpperArm", children: [9] },
      { name: "rightUpperArm" },
      { name: "leftEye" },
      { name: "rightEye" },
      { name: "leftIndexProximal" },
      { name: "hairSpringTip" },
    ],
    materials: [
      {
        name: "BodyMToon",
        extensions: {
          VRMC_materials_mtoon: { specVersion: "1.0", shadingToonyFactor: 0.9 },
        },
      },
    ],
    meshes: [
      {
        name: "HeadMesh",
        extras: { targetNames: ["blush", "halo"] },
        primitives: [{ attributes: { POSITION: 0 } }],
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: { name: "CreatorCompleteVRM", version: "1.0", authors: ["creator"], licenseUrl: "MIT" },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            spine: { node: 1 },
            neck: { node: 2 },
            head: { node: 3 },
            leftUpperArm: { node: 5 },
            rightUpperArm: { node: 6 },
            leftEye: { node: 7 },
            rightEye: { node: 8 },
            leftIndexProximal: { node: 9 },
          },
        },
        expressions: {
          preset: {
            aa: { morphTargetBinds: [] },
            ih: { morphTargetBinds: [] },
            ou: { morphTargetBinds: [] },
            ee: { morphTargetBinds: [] },
            oh: { morphTargetBinds: [] },
            blink: { morphTargetBinds: [] },
            blinkLeft: { morphTargetBinds: [] },
            happy: { morphTargetBinds: [] },
            sad: { morphTargetBinds: [] },
            surprised: { morphTargetBinds: [] },
            angry: { morphTargetBinds: [] },
          },
        },
      },
      VRMC_springBone: {
        specVersion: "1.0",
        springs: [
          {
            name: "FrontHair",
            joints: [
              { node: 4, stiffness: 0.8 },
              { node: 10, stiffness: 0.5 },
            ],
          },
        ],
      },
    },
  });
}

describe("Phase 2 Track 2 (A-8): MIT 2D Sample Rig, Avatar Compatibility Diagnostics & Live Avatar Studio", () => {
  it("ships a valid, 100% original MIT sample-2d-rig compatible with modelBundle.ts and Canvas2DAvatarRenderer", async () => {
    expect(existsSync(join(SAMPLE_2D_DIR, "LICENSE.txt"))).toBe(true);
    const license = await readFile(join(SAMPLE_2D_DIR, "LICENSE.txt"), "utf8");
    expect(license).toContain("MIT License");

    const rigPath = join(SAMPLE_2D_DIR, "rig.json");
    const rawManifest = JSON.parse(await readFile(rigPath, "utf8")) as unknown;
    const manifest = LayeredSpriteRigManifestSchema.parse(rawManifest);

    // Covers all 5 vowels + closed, blink, blush, halo, and all 8 mood overlays.
    expect(manifest.visemeAssets.closed).toBeDefined();
    for (const v of ["A", "I", "U", "E", "O"] as const) {
      expect(manifest.visemeAssets[v], `viseme ${v}`).toBeDefined();
    }
    expect(manifest.blinkEyeAsset).toBeDefined();
    for (const m of [
      "neutral",
      "happy",
      "thinking",
      "worried",
      "excited",
      "smug",
      "surprised",
      "sad",
    ] as const) {
      expect(manifest.moodOverlays[m], `mood ${m}`).toBeDefined();
    }

    // Verify every referenced SVG exists on disk and is free of scripts/event handlers/remote URLs.
    const referenced = new Set<string>(manifest.layers.map((l) => l.asset));
    for (const v of Object.values(manifest.visemeAssets)) if (v) referenced.add(v);
    if (manifest.blinkEyeAsset) referenced.add(manifest.blinkEyeAsset);
    for (const m of Object.values(manifest.moodOverlays)) if (m) referenced.add(m);

    for (const rel of referenced) {
      const full = join(SAMPLE_2D_DIR, rel);
      expect(existsSync(full), `missing ${rel}`).toBe(true);
      const svg = await readFile(full, "utf8");
      const withoutXmlns = svg.replace('xmlns="http://www.w3.org/2000/svg"', "");
      expect(svg).toContain("<svg");
      expect(withoutXmlns).not.toMatch(/<script|javascript:|on[a-z]+\s*=|https?:\/\//i);
    }

    // Round-trip through encrypted packModel() -> openModelBundle() AND openLooseModelFolder()!
    const tmp = await mkdtemp(join(tmpdir(), "astra-sample2d-"));
    tempDirs.push(tmp);
    const bundlePath = join(tmp, "sample2d.aichan");
    const key = Buffer.alloc(48, 0x3a);
    const packed = await packModel(rigPath, bundlePath, key);
    expect(packed.files).toBe(referenced.size + 1);
    const opened = await openModelBundle(bundlePath, key);
    expect(opened?.entry).toBe("rig.json");
    expect(opened?.info?.name).toBe(manifest.name);
    expect(opened?.get("layers/mouth_a.svg")?.toString("utf8")).toContain("<svg");

    const loose = await openLooseModelFolder(rigPath);
    expect(loose?.entry).toBe("rig.json");
    expect(loose?.fileCount).toBe(referenced.size + 1);

    // Render live through Canvas2DAvatarRenderer (verifying blink & vowel swap).
    const drawn: string[] = [];
    const ctx: Canvas2DContextLike = {
      clearRect: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      drawImage: (img) => drawn.push((img as { asset: string }).asset),
      globalAlpha: 1,
    };
    const renderer = new Canvas2DAvatarRenderer({
      ctx,
      loadAsset: async (asset) => ({ asset }),
    });
    await renderer.load(manifest);
    expect(renderer.getLoadedAssetCount()).toBe(referenced.size);

    renderer.renderFrame({
      mood: "excited",
      visemes: { A: 0, I: 0, U: 0, E: 0, O: 0.9 },
      blink: 0.9,
      gazeX: 0.2,
      gazeY: 0.1,
    });
    expect(drawn).toContain(manifest.blinkEyeAsset);
    expect(drawn).toContain(manifest.visemeAssets.O);
    expect(drawn).toContain(manifest.moodOverlays.excited);
  });

  it("analyzes VRM, PMX, GLB, and 2D rigs accurately with actionable creator checklists", async () => {
    // 1. Bundled MIT 2D sample rig -> 100/100 ready
    const manifest = LayeredSpriteRigManifestSchema.parse(
      JSON.parse(await readFile(join(SAMPLE_2D_DIR, "rig.json"), "utf8")) as unknown,
    );
    const layerFiles = (await readdir(join(SAMPLE_2D_DIR, "layers"))).map((f) => `layers/${f}`);
    const sampleReport = analyzeSprite2DRig(manifest, new Set(layerFiles));
    expect(sampleReport.score).toBe(100);
    expect(sampleReport.grade).toBe("ready");
    expect(sampleReport.missingRequired).toEqual([]);
    expect(sampleReport.missingAssetPaths).toEqual([]);

    // Missing asset path detection on 2D rig
    const missingCheck = analyzeSprite2DRig(manifest, new Set(["layers/base.svg"]));
    expect(missingCheck.missingAssetPaths.length).toBeGreaterThan(5);
    expect(missingCheck.grade).not.toBe("ready");

    // 2. Complete VRM 1.0 binary -> ready with MToon & SpringBones
    const vrmReport = analyzeAvatarCompatibility({
      bytes: buildCompleteVrm(),
      filename: "creator-complete.vrm",
    });
    expect(vrmReport.format).toBe("vrm");
    expect(vrmReport.grade).toBe("ready");
    expect(vrmReport.score).toBe(100);
    expect(vrmReport.hasMtoon).toBe(true);
    expect(vrmReport.springBones.detected).toBe(true);
    expect(vrmReport.springBones.source).toBe("vrm-spring-chains");
    expect(vrmReport.missingRequired).toEqual([]);

    // 3. Incomplete GLB -> reports missing vowels, eyes, and spring bones with concrete creator guidance
    const bareGlb = buildGlb({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ name: "MinimalGLB", nodes: [0] }],
      nodes: [{ name: "hips" }, { name: "head" }],
      meshes: [
        {
          name: "Mesh",
          extras: { targetNames: ["aa", "blink"] },
          primitives: [{ attributes: { POSITION: 0 } }],
        },
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
    });
    const glbReport = analyzeAvatarCompatibility({ bytes: bareGlb, filename: "minimal.glb" });
    expect(glbReport.format).toBe("glb");
    expect(glbReport.missingRequired).toContain("Vowel O (Lip-Sync)");
    expect(glbReport.missingRequired).toContain("Eyes (Left / Right)");
    expect(glbReport.springBones.detected).toBe(false);
    expect(glbReport.actionableChecklist.some((s) => /SpringBone|rigidbody/i.test(s))).toBe(true);

    // 4. Real bundled PMX binary (`assets/models/ai-navigator/ai-navigator.pmx`)
    if (existsSync(BUNDLED_PMX_PATH)) {
      const pmxBytes = new Uint8Array(await readFile(BUNDLED_PMX_PATH));
      const pmxReport = analyzePmxBytes(pmxBytes, "ai-navigator.pmx");
      expect(pmxReport.format).toBe("pmx");
      expect(pmxReport.boneCount).toBeGreaterThan(10);
      expect(pmxReport.morphCount).toBeGreaterThan(5);
      expect(pmxReport.morphChecklist.find((m) => m.id === "viseme-A")?.detected).toBe(true);
      expect(pmxReport.morphChecklist.find((m) => m.id === "eye-blink")?.detected).toBe(true);
      expect(pmxReport.boneChecklist.find((b) => b.id === "bone-head")?.detected).toBe(true);
    }
  });

  it("renders upgraded live Avatar Studio panel with diagnostics checklist, MIT 2D rig loader, and VMC/VTS bridge note (textContent-only)", async () => {
    const win = new Window({ url: "http://127.0.0.1/workbench.html" });
    const prevWin = (globalThis as Record<string, unknown>)["window"];
    const prevDoc = (globalThis as Record<string, unknown>)["document"];
    const prevRaf = (globalThis as Record<string, unknown>)["requestAnimationFrame"];
    const prevCancelRaf = (globalThis as Record<string, unknown>)["cancelAnimationFrame"];
    const prevImage = (globalThis as Record<string, unknown>)["Image"];

    (globalThis as Record<string, unknown>)["window"] = win;
    (globalThis as Record<string, unknown>)["document"] = win.document;
    (globalThis as Record<string, unknown>)["requestAnimationFrame"] = () => 1;
    (globalThis as Record<string, unknown>)["cancelAnimationFrame"] = () => undefined;
    (globalThis as Record<string, unknown>)["Image"] = class FakeImage {
      src = "";
      complete = true;
      naturalWidth = 512;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
    };

    cleanups.push(() => {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>)["window"];
      else (globalThis as Record<string, unknown>)["window"] = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
      else (globalThis as Record<string, unknown>)["document"] = prevDoc;
      if (prevRaf === undefined) delete (globalThis as Record<string, unknown>)["requestAnimationFrame"];
      else (globalThis as Record<string, unknown>)["requestAnimationFrame"] = prevRaf;
      if (prevCancelRaf === undefined) delete (globalThis as Record<string, unknown>)["cancelAnimationFrame"];
      else (globalThis as Record<string, unknown>)["cancelAnimationFrame"] = prevCancelRaf;
      if (prevImage === undefined) delete (globalThis as Record<string, unknown>)["Image"];
      else (globalThis as Record<string, unknown>)["Image"] = prevImage;
      void win.happyDOM.close();
    });

    const container = win.document.createElement("div") as unknown as HTMLElement;
    const statuses: string[] = [];
    const studioStub = {
      updateAvatarStudioConfig: async () => ({ ok: true, message: "Saved." }),
    } as unknown as StudioToolsBridge;

    const { createWorkbenchAvatarPanel, getBundledSample2DRig, renderAvatarDiagnosticsSummary } =
      await loadAvatarStudioMod();
    const bundled = getBundledSample2DRig();
    expect(bundled.manifest.name).toContain("MIT Sample 2D Rig");

    const panel = createWorkbenchAvatarPanel(container, studioStub, (m) => statuses.push(m));
    panel.setActive(true);

    // Live interactive controls exist (mood selector, 5 vowel buttons, blink, diagnostics card, VMC/VTS bridge note).
    expect(container.querySelector('[data-testid="studio-preview-canvas"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="studio-mood-select"]')).not.toBeNull();
    expect(container.querySelector('[data-viseme="A"]')).not.toBeNull();
    expect(container.querySelector('[data-viseme="O"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="avatar-diagnostics-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="avatar-diag-score"]')?.textContent).toContain(
      "Score 100/100",
    );
    expect(container.querySelector('[data-testid="vmc-vts-bridge-note"]')?.textContent).toContain(
      "127.0.0.1",
    );

    // Clicking vowel button updates preview status
    (container.querySelector('[data-viseme="O"]') as HTMLElement | null)?.click();
    expect(statuses.at(-1)).toContain('vowel "O"');

    // XSS safety: adversarial model name is rendered purely via textContent (zero <script> elements!)
    const xssBox = win.document.createElement("div") as unknown as HTMLElement;
    renderAvatarDiagnosticsSummary(
      xssBox,
      analyzeAvatarCompatibility({
        format: "vrm",
        name: '<script>alert("xss")</script> EvilAvatar',
        morphNames: ["aa"],
        boneNames: ["head"],
      }),
    );
    expect(xssBox.querySelector("script")).toBeNull();
    expect(xssBox.textContent).toContain("<script>");

    panel.setActive(false);
  });
});
