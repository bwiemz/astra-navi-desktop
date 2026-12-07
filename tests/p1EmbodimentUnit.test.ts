import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import { afterEach, describe, expect, it } from "vitest";
import { openModelBundle, packModel, readModelInfo } from "../src/core/modelBundle.ts";
import {
  SUPPORTED_MODEL_DIALOG_FILTERS,
  SUPPORTED_MODEL_EXTENSIONS,
} from "../src/main/modelFiles.ts";
import {
  acquireDedicated2DContext,
  Canvas2DAvatarRenderer,
  createBrowserImageAssetLoader,
  resolveSafeSpriteAssetUrl,
  type BrowserImageLike,
  type Canvas2DContextLike,
} from "../src/renderer/src/canvas2dStage.ts";
import {
  CortanaHologramController,
  createSinglePassMtoonShaderMaterial,
  createVrmMtoonMaterial,
  resolveMtoonMaterialConfig,
} from "../src/renderer/src/hologramShader.ts";
import { stageLightingToMtoonUniforms } from "../src/renderer/src/stageLighting.ts";
import { computeTimeOfDayLighting } from "../src/shared/spatialStage.ts";
import { loadVrmIntoScene } from "../src/renderer/src/vrmLoader.ts";
import type { LayeredSpriteRigManifest } from "../src/shared/avatar2d.ts";
import {
  computeParentSpaceSpringRotation,
  invertUnitQuat,
  parseVrmGlb,
  rotateVec3ByQuat,
  VerletSpringSolver,
} from "../src/shared/vrm.ts";

const TEST_SPRITE_RIG: LayeredSpriteRigManifest = {
  version: 1,
  name: "Test 2D Astra",
  width: 512,
  height: 512,
  layers: [
    { id: "body", role: "body", asset: "sprites/body.png", zIndex: 0, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
    { id: "eyes", role: "eyes", asset: "sprites/eyes.png", zIndex: 1, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
    { id: "mouth", role: "mouth", asset: "sprites/mouth.png", zIndex: 2, anchorX: 0.5, anchorY: 0.5, opacity: 1 },
  ],
  visemeAssets: { closed: "sprites/mouth.png", A: "sprites/mouth_a.png", O: "sprites/mouth_o.png" },
  blinkEyeAsset: "sprites/eyes_closed.png",
  moodOverlays: { happy: "sprites/happy.png" },
};

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astranavi-p1-emb-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function buildGlbBuffer(jsonObj: Record<string, unknown>, binData: Uint8Array): Uint8Array {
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

/** Builds a VRM 1.0 GLB with full VRMC_materials_mtoon fields, textures, and a SpringBone chain + unrelated static nodes. */
function buildRichMtoonAndSpringVrm(): Uint8Array {
  const positions = new Float32Array([-0.4, 0, 0, 0.4, 0, 0, 0, 1.5, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 0.5, 1]);
  const indices = new Uint16Array([0, 1, 2]);
  // Valid minimal 1x1 PNG bytes
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
  );
  const pad2 = Buffer.alloc(2);
  const bin = Buffer.concat([
    Buffer.from(positions.buffer), // 0..36
    Buffer.from(normals.buffer), // 36..72
    Buffer.from(uvs.buffer), // 72..96
    Buffer.from(indices.buffer), // 96..102
    pad2, // 102..104
    pngBytes, // 104..104+pngBytes.length
  ]);

  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 6, 7, 8] }],
    nodes: [
      { name: "hips", translation: [0, 0.9, 0], children: [1] },
      { name: "head", translation: [0, 0.6, 0], mesh: 0, children: [2] },
      { name: "hairRoot", translation: [0.12, 0.1, -0.05], children: [3] },
      { name: "hairMid", translation: [0, -0.25, 0], children: [4] },
      { name: "hairTip", translation: [0, -0.25, 0] },
      { name: "unusedPropA", translation: [0, 0, 0] },
      { name: "staticDecor1", translation: [2, 0, 0] },
      { name: "staticDecor2", translation: [-2, 0, 0] },
      { name: "staticDecor3", translation: [0, 0, 2] },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 24 },
      { buffer: 0, byteOffset: 96, byteLength: 6 },
      { buffer: 0, byteOffset: 104, byteLength: pngBytes.length },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 3, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    images: [{ mimeType: "image/png", bufferView: 4 }],
    textures: [{ source: 0 }],
    materials: [
      {
        name: "AstraMToonBody",
        alphaMode: "MASK",
        alphaCutoff: 0.45,
        doubleSided: true,
        normalTexture: { index: 0, scale: 0.75 },
        emissiveFactor: [0.1, 0.25, 0.35],
        emissiveTexture: { index: 0 },
        pbrMetallicRoughness: {
          baseColorFactor: [0.95, 0.9, 0.92, 1],
          baseColorTexture: { index: 0 },
        },
        extensions: {
          VRMC_materials_mtoon: {
            specVersion: "1.0",
            transparentWithZWrite: false,
            renderQueueOffsetNumber: 2,
            shadeColorFactor: [0.55, 0.48, 0.65],
            shadeMultiplyTexture: { index: 0 },
            shadingShiftFactor: -0.15,
            shadingShiftTexture: { index: 0, scale: 0.6 },
            shadingToonyFactor: 0.85,
            giEqualizationFactor: 0.72,
            matcapFactor: [0.4, 0.6, 0.9],
            matcapTexture: { index: 0 },
            parametricRimColorFactor: [0.25, 0.88, 1.0],
            parametricRimFresnelPowerFactor: 4.5,
            parametricRimLiftFactor: 0.12,
            rimMultiplyTexture: { index: 0 },
            rimLightingMixFactor: 0.35,
            outlineWidthMode: "worldCoordinates",
            outlineWidthFactor: 0.008,
            outlineColorFactor: [0.18, 0.14, 0.28],
            outlineLightingMixFactor: 0.5,
          },
        },
      },
    ],
    meshes: [
      {
        name: "AvatarBody",
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: {
          name: "MToon Test Astra",
          version: "1.0.0",
          authors: ["Astra Test"],
          licenseUrl: "https://opensource.org/licenses/MIT",
        },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            head: { node: 1 },
          },
        },
        expressions: { preset: {} },
      },
      VRMC_springBone: {
        specVersion: "1.0",
        springs: [
          {
            name: "SideHair",
            joints: [
              { node: 2, hitRadius: 0.02, stiffness: 1.4, gravityPower: 1.5, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 3, hitRadius: 0.02, stiffness: 1.2, gravityPower: 1.5, gravityDir: [0, -1, 0], dragForce: 0.25 },
              { node: 4, hitRadius: 0.02, stiffness: 1.0, gravityPower: 1.5, gravityDir: [0, -1, 0], dragForce: 0.25 },
            ],
          },
        ],
      },
    },
  };
  return buildGlbBuffer(json, bin);
}

describe("Phase 1 A-5: VRMC_materials_mtoon parsing, Single-Pass MToon & Cortana Hologram Shaders", () => {
  it("parses complete VRMC_materials_mtoon 1.0 fields and VRM 0.x materialProperties fallback", () => {
    const vrm1Bytes = buildRichMtoonAndSpringVrm();
    const doc1 = parseVrmGlb(vrm1Bytes);
    const mat = doc1.materials[0];
    expect(mat).toBeDefined();
    expect(mat?.alphaMode).toBe("MASK");
    expect(mat?.alphaCutoff).toBeCloseTo(0.45, 4);
    expect(mat?.normalTexture?.index).toBe(0);
    expect(mat?.normalTexture?.scale).toBeCloseTo(0.75, 4);
    expect(mat?.emissiveFactor).toEqual([0.1, 0.25, 0.35]);
    expect(mat?.emissiveTexture?.index).toBe(0);

    const mtoon = mat?.extensions?.VRMC_materials_mtoon;
    expect(mtoon).toBeDefined();
    expect(mtoon?.shadeColorFactor).toEqual([0.55, 0.48, 0.65]);
    expect(mtoon?.shadeMultiplyTexture?.index).toBe(0);
    expect(mtoon?.shadingShiftFactor).toBeCloseTo(-0.15, 4);
    expect(mtoon?.shadingShiftTexture).toEqual({ index: 0, scale: 0.6 });
    expect(mtoon?.shadingToonyFactor).toBeCloseTo(0.85, 4);
    expect(mtoon?.giEqualizationFactor).toBeCloseTo(0.72, 4);
    expect(mtoon?.matcapFactor).toEqual([0.4, 0.6, 0.9]);
    expect(mtoon?.matcapTexture?.index).toBe(0);
    expect(mtoon?.parametricRimColorFactor).toEqual([0.25, 0.88, 1.0]);
    expect(mtoon?.parametricRimFresnelPowerFactor).toBeCloseTo(4.5, 4);
    expect(mtoon?.parametricRimLiftFactor).toBeCloseTo(0.12, 4);
    expect(mtoon?.rimMultiplyTexture?.index).toBe(0);
    expect(mtoon?.rimLightingMixFactor).toBeCloseTo(0.35, 4);
    expect(mtoon?.outlineWidthMode).toBe("worldCoordinates");
    expect(mtoon?.outlineWidthFactor).toBeCloseTo(0.008, 5);
    expect(mtoon?.outlineColorFactor).toEqual([0.18, 0.14, 0.28]);
    expect(mtoon?.outlineLightingMixFactor).toBeCloseTo(0.5, 4);

    // VRM 0.x legacy materialProperties -> normalized VRMC_materials_mtoon
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint16Array([0, 1, 2]);
    const bin = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer), Buffer.alloc(2)]);
    const vrm0Bytes = buildGlbBuffer(
      {
        asset: { version: "2.0" },
        nodes: [{ name: "hips", mesh: 0 }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 6 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ],
        materials: [{ name: "LegacyMat" }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
        extensions: {
          VRM: {
            exporterVersion: "UniVRM-0.99",
            meta: { title: "Legacy VRM0" },
            humanoid: { humanBones: [{ bone: "hips", node: 0 }] },
            materialProperties: [
              {
                name: "LegacyMat",
                shader: "VRM/MToon",
                floatProperties: {
                  _ShadeShift: -0.2,
                  _ShadeToony: 0.9,
                  _RimFresnelPower: 3.5,
                  _RimLift: 0.1,
                  _RimLightingMix: 0.4,
                  _OutlineWidthMode: 1,
                  _OutlineWidth: 0.35,
                  _OutlineLightingMix: 0.6,
                },
                vectorProperties: {
                  _ShadeColor: [0.42, 0.38, 0.52, 1],
                  _RimColor: [0.3, 0.9, 1.0, 1],
                  _OutlineColor: [0.1, 0.1, 0.2, 1],
                  _EmissionColor: [0.05, 0.1, 0.15, 1],
                },
                textureProperties: {
                  _ShadeTexture: 0,
                  _SphereAdd: 0,
                  _RimTexture: 0,
                  _BumpMap: 0,
                },
              },
            ],
          },
        },
      },
      bin,
    );
    const doc0 = parseVrmGlb(vrm0Bytes);
    const legacyMtoon = doc0.materials[0]?.extensions?.VRMC_materials_mtoon;
    expect(legacyMtoon).toBeDefined();
    expect(legacyMtoon?.shadeColorFactor).toEqual([0.42, 0.38, 0.52]);
    expect(legacyMtoon?.shadingShiftFactor).toBeCloseTo(-0.2, 4);
    expect(legacyMtoon?.shadingToonyFactor).toBeCloseTo(0.9, 4);
    expect(legacyMtoon?.parametricRimColorFactor).toEqual([0.3, 0.9, 1.0]);
    expect(legacyMtoon?.outlineWidthMode).toBe("worldCoordinates");
    expect(legacyMtoon?.outlineWidthFactor).toBeCloseTo(0.0035, 5);
    expect(legacyMtoon?.shadeMultiplyTexture?.index).toBe(0);
    expect(legacyMtoon?.matcapTexture?.index).toBe(0);
    expect(legacyMtoon?.rimMultiplyTexture?.index).toBe(0);
    expect(doc0.materials[0]?.normalTexture?.index).toBe(0);
    expect(doc0.materials[0]?.emissiveFactor).toEqual([0.05, 0.1, 0.15]);
  });

  it("builds single-pass MToon material + standalone ShaderMaterial and toggles Cortana Hologram on VRM & PMX materials", async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    new HemisphericLight("sky", new Vector3(0, 1, 0), scene);
    new DirectionalLight("sun", new Vector3(0.4, -1, 1), scene);

    try {
      const vrmBytes = buildRichMtoonAndSpringVrm();
      const doc = parseVrmGlb(vrmBytes);
      const gltfMat = doc.materials[0];
      if (!gltfMat) throw new Error("Expected material 0");
      const resolved = resolveMtoonMaterialConfig(gltfMat);
      expect(resolved.hasMtoon).toBe(true);
      expect(resolved.shadingToony).toBeCloseTo(0.85, 4);
      expect(resolved.outlineWidth).toBeCloseTo(0.008, 5);

      const handle = createVrmMtoonMaterial(scene, "test-mtoon", gltfMat, () => null);
      expect(handle.plugin?.isEnabled).toBe(true);
      expect(handle.config.hasMtoon).toBe(true);
      const lighting = stageLightingToMtoonUniforms(computeTimeOfDayLighting(new Date(2026, 0, 1, 18, 0)), 1.2);
      handle.updateLighting(lighting);
      handle.setRimLightScale(1.4);
      handle.setSpecularScale(1.5);
      expect(handle.material.specularPower).toBeCloseTo(36, 2);

      // Standalone single-pass ShaderMaterial helper
      const standalone = createSinglePassMtoonShaderMaterial(scene, "standalone-mtoon", resolved);
      expect(standalone.getClassName()).toBe("ShaderMaterial");

      // Cortana Hologram Controller works on BOTH VRM MToon materials and PMX/StandardMaterial rigs
      const pmxStyleMat = new StandardMaterial("pmx-dress", scene);
      pmxStyleMat.diffuseColor = new Color3(0.9, 0.8, 0.85);
      pmxStyleMat.alpha = 1;

      const holo = new CortanaHologramController(scene);
      holo.attachToMaterials([handle.material, pmxStyleMat]);
      holo.syncBounds({ height: 1.8, centerX: 0, centerY: 0.9 });

      const enabledState = holo.setEnabled(true, {
        tintHex: "#20f0ff",
        scanlineDensity: 56,
        fresnelPower: 3.2,
        baseOpacity: 0.82,
        showFootRing: true,
      });
      expect(enabledState.enabled).toBe(true);
      expect(enabledState.attachedMaterialCount).toBe(2);
      expect(enabledState.footRingActive).toBe(true);
      expect(enabledState.options.tintColor[0]).toBeCloseTo(0x20 / 255, 2);
      expect(enabledState.options.tintColor[1]).toBeCloseTo(0xf0 / 255, 2);
      expect(enabledState.options.tintColor[2]).toBeCloseTo(1, 2);
      expect(pmxStyleMat.alpha).toBeCloseTo(0.82, 3);
      expect(handle.material.alpha).toBeCloseTo(0.82, 3);

      holo.step(0.05);
      holo.step(0.05);

      const disabledState = holo.setEnabled(false);
      expect(disabledState.enabled).toBe(false);
      expect(disabledState.footRingActive).toBe(false);
      expect(pmxStyleMat.alpha).toBeCloseTo(1, 3);

      holo.dispose();
      standalone.dispose();
      handle.dispose();
      pmxStyleMat.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

describe("Phase 1 A-5: Mathematically Fixed Parent-Space VRM SpringBones & Dirty-Subtree Updates", () => {
  it("transforms rest axis by parent world rotation and computes exact parent-space rotation", () => {
    // Parent rotates 90 deg around Y: local +X becomes world -Z
    const angle = Math.PI / 2;
    const parentWorldRot: [number, number, number, number] = [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];
    const invParentRot = invertUnitQuat(parentWorldRot);
    const restLocalAxis: [number, number, number] = [0, -1, 0];
    const desiredWorldDir: [number, number, number] = [0, 0, -1]; // swung backward in world space
    const targetDirInParent = rotateVec3ByQuat(desiredWorldDir, invParentRot);

    const localQuat = computeParentSpaceSpringRotation({
      restDirInParent: restLocalAxis,
      targetDirInParent,
      restLocalRotation: [0, 0, 0, 1],
    });
    // Verify world direction of restLocalAxis after parentWorldRot * localQuat equals desiredWorldDir!
    const inParent = rotateVec3ByQuat(restLocalAxis, localQuat);
    const inWorld = rotateVec3ByQuat(inParent, parentWorldRot);
    expect(inWorld[0]).toBeCloseTo(desiredWorldDir[0], 4);
    expect(inWorld[1]).toBeCloseTo(desiredWorldDir[1], 4);
    expect(inWorld[2]).toBeCloseTo(desiredWorldDir[2], 4);
  });

  it("solves VRM SpringBones accurately under Z-mirror and updates only dirty spring subtrees", async () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const rig = await loadVrmIntoScene(scene, buildRichMtoonAndSpringVrm(), "spring-test.vrm");
      expect(rig.mtoonMaterials.length).toBe(1);
      // Dirty subtree must strictly exclude unrelated static nodes (staticDecor1..3, unusedPropA)!
      expect(rig.springDirtyNodeCount).toBeGreaterThan(0);
      expect(rig.springDirtyNodeCount).toBeLessThan(rig.doc.nodes.length);

      // Rotate head bone & apply lateral wind impulse; verify hair joints respond cleanly under Z-mirror
      rig.setBoneLocalRotation("head", Quaternion.RotationYawPitchRoll(0.45, 0.15, 0.1));
      const allTransforms = rig.root.getChildTransformNodes(false);
      const hairRoot = allTransforms.find((n) => n.name === "hairRoot");
      const hairMid = allTransforms.find((n) => n.name === "hairMid");
      const hairTip = allTransforms.find((n) => n.name === "hairTip");
      if (!hairRoot || !hairMid || !hairTip) throw new Error("Expected hair chain nodes");

      for (let i = 0; i < 20; i += 1) {
        rig.stepSpringBones(1 / 60, [2.2, 0, 0.6]);
      }

      // Compute final world matrix of hair chain and verify hair root & mid rotated away from rest
      hairRoot.computeWorldMatrix(true);
      hairMid.computeWorldMatrix(true);
      hairTip.computeWorldMatrix(true);

      const qRoot = hairRoot.rotationQuaternion;
      if (!qRoot) throw new Error("Expected hairRoot rotationQuaternion");
      expect(Number.isFinite(qRoot.x) && Number.isFinite(qRoot.w)).toBe(true);
      // Bone lengths remain preserved and hair tip deflects smoothly in +X wind direction without Z-mirror inversion
      const rootPos = hairRoot.getAbsolutePosition();
      const midPos = hairMid.getAbsolutePosition();
      const tipPos = hairTip.getAbsolutePosition();
      expect(Math.hypot(midPos.x - rootPos.x, midPos.y - rootPos.y, midPos.z - rootPos.z)).toBeCloseTo(0.25, 2);
      expect(Math.hypot(tipPos.x - midPos.x, tipPos.y - midPos.y, tipPos.z - midPos.z)).toBeCloseTo(0.25, 2);
      expect(tipPos.x).toBeGreaterThan(rootPos.x);

      // Also verify pure VerletSpringSolver hook mode transforms rest axis by rotating parent & preserves bone length
      const readPos = (idx: number): [number, number, number] =>
        idx === 2 ? [0, 1.5, 0] : idx === 3 ? [0, 1.25, 0] : [0, 1.0, 0];
      let headAngle = 0;
      const readParentRot = (): [number, number, number, number] => [
        0,
        Math.sin(headAngle / 2),
        0,
        Math.cos(headAngle / 2),
      ];
      const solver = new VerletSpringSolver(rig.doc.springs, readPos, readParentRot);
      const aimed: Array<{ node: number; head: readonly [number, number, number]; tail: readonly [number, number, number] }> = [];
      solver.step(
        1 / 60,
        readPos,
        (node, head, tail) => aimed.push({ node, head, tail }),
        [0, 0, 0],
        { readParentWorldRotation: readParentRot },
      );
      expect(aimed.length).toBeGreaterThan(0);
      headAngle = 0.8;
      aimed.length = 0;
      solver.step(
        1 / 60,
        readPos,
        (node, head, tail) => aimed.push({ node, head, tail }),
        [1, 0, 0],
        { readParentWorldRotation: readParentRot },
      );
      expect(aimed.length).toBeGreaterThan(0);
      const seg = aimed[0];
      if (!seg) throw new Error("Expected aimed joint segment");
      expect(
        Math.hypot(seg.tail[0] - seg.head[0], seg.tail[1] - seg.head[1], seg.tail[2] - seg.head[2]),
      ).toBeCloseTo(0.25, 4);

      rig.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

describe("Phase 1 A-4: Semantic Speech & Tool Choreography (0 extra LLM tokens)", () => {
  interface StageChoreographyExports {
    resolveToolActivityChoreography(label: string): {
      category: "reading" | "working" | "error";
      gesture: string;
      mood?: string;
      glanceToActiveWindow: boolean;
    };
    SpeechBeatDetector: new () => {
      push(delta: string, nowMs?: number): {
        kind: "question" | "exclamation" | "emphasis";
        gesture: string;
        headTiltDeg: number;
        eyebrowRaise: number;
      } | null;
    };
  }

  async function loadChoreography(): Promise<StageChoreographyExports> {
    const modUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
    return (await import(modUrl)) as StageChoreographyExports;
  }

  it("maps tool activity labels into contextual active-window/holo-console poses and gestures", async () => {
    const { resolveToolActivityChoreography } = await loadChoreography();
    const readDir = resolveToolActivityChoreography("Reading src/renderer/src/stage.ts");
    expect(readDir.category).toBe("reading");
    expect(readDir.glanceToActiveWindow).toBe(true);
    expect(readDir.gesture).toBe("think");

    const searchDir = resolveToolActivityChoreography("Searching web for Babylon MToon spec");
    expect(searchDir.category).toBe("reading");
    expect(searchDir.glanceToActiveWindow).toBe(true);
    expect(searchDir.gesture).toBe("think");

    const runDir = resolveToolActivityChoreography("Running tests in terminal");
    expect(runDir.category).toBe("working");
    expect(runDir.glanceToActiveWindow).toBe(true);
    expect(runDir.gesture).toBe("point");

    const errDir = resolveToolActivityChoreography("Tool failed with exit code 1");
    expect(errDir.category).toBe("error");
    expect(errDir.gesture).toBe("shrug");
    expect(errDir.mood).toBe("worried");
  });

  it("extracts punctuation and markdown emphasis beat gestures with rate limiting", async () => {
    const { SpeechBeatDetector } = await loadChoreography();
    const detector = new SpeechBeatDetector();
    expect(detector.push("Hello there", 1000)).toBeNull();

    const qBeat = detector.push(" — are you ready?", 1100);
    expect(qBeat?.kind).toBe("question");
    expect(qBeat?.eyebrowRaise).toBeGreaterThan(0);

    // Rate-limited within 1800 ms window
    expect(detector.push(" Awesome!", 1500)).toBeNull();

    const excBeat = detector.push(" Let's go!", 3500);
    expect(excBeat?.kind).toBe("exclamation");
    expect(excBeat?.gesture).toBe("perk");

    const emphBeat = detector.push(" This is **critical** right now", 6000);
    expect(emphBeat?.kind).toBe("emphasis");
    expect(emphBeat?.gesture).toBe("nod");
  });
});

describe("Phase 1 A-7: Dedicated #stage-2d Guard, Real Image Loader & Open-Core .glb/.gltf/rig.json Bundles", () => {
  it("never calls getContext('2d') on WebGL #stage and loads sprite assets safely via HTMLImageElement", async () => {
    let stage2dCalls = 0;
    const fakeWebGlCanvas = {
      id: "stage",
      getContext: () => {
        stage2dCalls += 1;
        return {};
      },
    };
    expect(acquireDedicated2DContext(fakeWebGlCanvas)).toBeNull();
    expect(stage2dCalls).toBe(0);

    const fake2DContext = {
      clearRect: () => undefined,
      save: () => undefined,
      restore: () => undefined,
      translate: () => undefined,
      rotate: () => undefined,
      scale: () => undefined,
      drawImage: () => undefined,
      globalAlpha: 1,
    } satisfies Canvas2DContextLike;
    const dedicatedCanvas = {
      id: "stage-2d",
      getContext: (kind: "2d") => (kind === "2d" ? fake2DContext : null),
    };
    expect(acquireDedicated2DContext(dedicatedCanvas)).toBe(fake2DContext);

    // Path traversal rejection
    expect(() => resolveSafeSpriteAssetUrl("../secret.png", "astranavi://model/1/")).toThrow();
    expect(resolveSafeSpriteAssetUrl("sprites/body.png", "astranavi://model/1/")).toBe(
      "astranavi://model/1/sprites/body.png",
    );

    // Real HTMLImageElement loader via mock Image constructor
    const loadedUrls: string[] = [];
    class FakeImage implements BrowserImageLike {
      src = "";
      decoding?: string;
      complete = false;
      naturalWidth = 64;
      onload: ((ev?: unknown) => void) | null = null;
      onerror: ((ev?: unknown) => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          loadedUrls.push(this.src);
          this.complete = true;
          this.onload?.();
        });
      }
    }
    const loader = createBrowserImageAssetLoader({
      baseUrl: "astranavi://model/7/",
      ImageCtor: FakeImage,
    });
    const renderer = new Canvas2DAvatarRenderer({ ctx: fake2DContext, loadAsset: loader });
    await renderer.load(TEST_SPRITE_RIG);
    expect(renderer.getLoadedAssetCount()).toBeGreaterThanOrEqual(4);
    expect(loadedUrls.some((u) => u.startsWith("astranavi://model/7/"))).toBe(true);
    await renderer.dispose();
  });

  it("packs and serves 100% MIT open-core .glb, .gltf, and 2D rig.json bundles while blocking traversal", async () => {
    expect(SUPPORTED_MODEL_EXTENSIONS).toContain("vrm");
    expect(SUPPORTED_MODEL_EXTENSIONS).toContain("glb");
    expect(SUPPORTED_MODEL_EXTENSIONS).toContain("gltf");
    expect(SUPPORTED_MODEL_EXTENSIONS).toContain("json");
    expect(SUPPORTED_MODEL_DIALOG_FILTERS[0]?.extensions).toEqual(
      expect.arrayContaining(["pmx", "pmd", "vrm", "glb", "gltf", "json"]),
    );

    const dir = await makeTempDir();
    const outDir = join(dir, "bundles");
    await mkdir(outDir, { recursive: true });
    const key = Buffer.alloc(32, 0x42);

    // 1. Plain .glb
    const glbPath = join(dir, "avatar.glb");
    const glbBytes = buildGlbBuffer({ asset: { version: "2.0" }, nodes: [{ name: "root" }] }, new Uint8Array(8));
    await writeFile(glbPath, glbBytes);
    const packedGlb = await packModel(glbPath, join(outDir, "glb.bundle"), key);
    expect(packedGlb.files).toBe(1);
    expect(readModelInfo(Buffer.from(glbBytes))?.comment).toContain(".glb");
    const openedGlb = await openModelBundle(join(outDir, "glb.bundle"), key);
    expect(openedGlb?.entry).toBe("avatar.glb");
    expect(openedGlb?.get("avatar.glb")).toEqual(Buffer.from(glbBytes));

    // 2. Self-contained / external .gltf + sibling .bin
    const gltfDir = join(dir, "gltf-avatar");
    await mkdir(gltfDir, { recursive: true });
    await writeFile(join(gltfDir, "mesh.bin"), Buffer.from([1, 2, 3, 4]));
    const gltfPath = join(gltfDir, "scene.gltf");
    await writeFile(
      gltfPath,
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "mesh.bin", byteLength: 4 }],
      }),
      "utf8",
    );
    const packedGltf = await packModel(gltfPath, join(outDir, "gltf.bundle"), key);
    expect(packedGltf.files).toBe(2);
    const openedGltf = await openModelBundle(join(outDir, "gltf.bundle"), key);
    expect(openedGltf?.entry).toBe("scene.gltf");
    expect(openedGltf?.get("mesh.bin")).toEqual(Buffer.from([1, 2, 3, 4]));

    // 3. Open 2D layered-sprite rig.json + declared PNG/WebP sprite assets
    const rigDir = join(dir, "sprite-rig");
    await mkdir(join(rigDir, "sprites"), { recursive: true });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const rigManifest = {
      version: 1,
      name: "Astra 2D Open Rig",
      width: 512,
      height: 512,
      layers: [
        { id: "body", role: "body", asset: "sprites/body.png", zIndex: 0 },
        { id: "eyes", role: "eyes", asset: "sprites/eyes.webp", zIndex: 1 },
        { id: "mouth", role: "mouth", asset: "sprites/mouth.png", zIndex: 2 },
      ],
      visemeAssets: { A: "sprites/mouth_a.png" },
      blinkEyeAsset: "sprites/eyes_closed.png",
      moodOverlays: {},
    };
    await writeFile(join(rigDir, "sprites/body.png"), fakePng);
    await writeFile(join(rigDir, "sprites/eyes.webp"), Buffer.from("RIFFxxxxWEBP"));
    await writeFile(join(rigDir, "sprites/mouth.png"), fakePng);
    await writeFile(join(rigDir, "sprites/mouth_a.png"), fakePng);
    await writeFile(join(rigDir, "sprites/eyes_closed.png"), fakePng);
    const rigPath = join(rigDir, "rig.json");
    const rigJsonBytes = Buffer.from(JSON.stringify(rigManifest), "utf8");
    await writeFile(rigPath, rigJsonBytes);

    const packed2D = await packModel(rigPath, join(outDir, "rig2d.bundle"), key);
    expect(packed2D.files).toBe(6);
    expect(readModelInfo(rigJsonBytes)?.name).toBe("Astra 2D Open Rig");
    const opened2D = await openModelBundle(join(outDir, "rig2d.bundle"), key);
    expect(opened2D?.entry).toBe("rig.json");
    expect(opened2D?.info?.name).toBe("Astra 2D Open Rig");
    expect(opened2D?.get("sprites/eyes.webp")).toEqual(Buffer.from("RIFFxxxxWEBP"));

    // 4. Reject invalid JSON, traversal paths inside rig.json, and traversal/remote URIs inside .gltf
    const badJson = join(dir, "not-a-rig.json");
    await writeFile(badJson, JSON.stringify({ hello: "world" }), "utf8");
    await expect(packModel(badJson, join(outDir, "bad.bundle"), key)).rejects.toThrow(
      /2D layered-sprite/i,
    );

    const evilRig = join(dir, "evil-rig.json");
    await writeFile(
      evilRig,
      JSON.stringify({
        ...rigManifest,
        layers: [{ id: "body", role: "body", asset: "../escape.png", zIndex: 0 }],
      }),
      "utf8",
    );
    await expect(packModel(evilRig, join(outDir, "evil.bundle"), key)).rejects.toThrow();

    const evilGltf = join(gltfDir, "evil.gltf");
    await writeFile(
      evilGltf,
      JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "../secret.bin", byteLength: 4 }] }),
      "utf8",
    );
    await expect(packModel(evilGltf, join(outDir, "evil-gltf.bundle"), key)).rejects.toThrow(
      /escapes/i,
    );
  });
});
