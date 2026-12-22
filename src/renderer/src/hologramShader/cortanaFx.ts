import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { ShaderMaterial } from "@babylonjs/core/Materials/shaderMaterial";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3 } from "@babylonjs/core/Maths/math.color";
import { CreateDisc } from "@babylonjs/core/Meshes/Builders/discBuilder";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import type { Scene } from "@babylonjs/core/scene";
import {
  CORTANA_MOTE_COUNT,
  finiteOr,
  registerHologramShaders,
  registerHologramWgslShaders,
} from "./configAndShaders.ts";
import type {
  CortanaDataMotesHandle,
  CortanaFootRingHandle,
  ResolvedCortanaHologramOptions,
} from "./types.ts";

/**
 * Builds the dual counter-rotating holographic pedestal rings beneath the avatar (`EM-1B`).
 * Bounded lightweight disc geometry, zero heavy post-processing.
 */
export function createHologramFootRing(
  scene: Scene,
  name: string,
  bounds: { centerX: number; centerY: number; height: number },
  options: ResolvedCortanaHologramOptions,
): CortanaFootRingHandle {
  registerHologramShaders();
  const isWebGpu = scene.getEngine()?.isWebGPU === true;
  if (isWebGpu) {
    registerHologramWgslShaders();
  }
  const radius = Math.max(0.45, Math.min(20, finiteOr(bounds.height, 20) * 0.25));
  const mesh = CreateDisc(name, { radius, tessellation: 48 }, scene);
  mesh.rotation.x = Math.PI / 2;
  mesh.isPickable = false;

  const secondaryMesh = CreateDisc(`${name}:inner`, { radius: radius * 0.72, tessellation: 40 }, scene);
  secondaryMesh.rotation.x = Math.PI / 2;
  secondaryMesh.isPickable = false;

  let mat: ShaderMaterial | StandardMaterial;
  let usesShaderMaterial = false;
  try {
    const shaderMat = new ShaderMaterial(
      `${name}:shader`,
      scene,
      { vertex: "cortanaFootRing", fragment: "cortanaFootRing" },
      {
        attributes: ["position", "uv"],
        uniforms: ["worldViewProjection", "uTime", "uTintColor", "uIntensity"],
        needAlphaBlending: true,
        ...(isWebGpu ? { shaderLanguage: ShaderLanguage.WGSL } : {}),
      },
    );
    shaderMat.backFaceCulling = false;
    shaderMat.setFloat("uTime", 0);
    shaderMat.setColor3("uTintColor", new Color3(...options.tintColor));
    shaderMat.setFloat("uIntensity", options.rimIntensity);
    mat = shaderMat;
    usesShaderMaterial = true;
  } catch {
    const fallback = new StandardMaterial(`${name}:fallback`, scene);
    fallback.emissiveColor = new Color3(...options.tintColor);
    fallback.diffuseColor = new Color3(...options.tintColor);
    fallback.alpha = 0.42;
    fallback.backFaceCulling = false;
    mat = fallback;
    usesShaderMaterial = false;
  }
  mesh.material = mat;
  secondaryMesh.material = mat;

  const update = (
    timeSec: number,
    nextBounds: { centerX: number; centerY: number; height: number },
    nextOpts: ResolvedCortanaHologramOptions,
  ): void => {
    const h = Math.max(1, finiteOr(nextBounds.height, 20));
    const bottom = finiteOr(nextBounds.centerY, h * 0.5) - h * 0.5;
    const floatOffset = Math.sin(timeSec * 2.2) * h * 0.005;
    const cx = finiteOr(nextBounds.centerX, 0);
    mesh.position.x = cx;
    mesh.position.y = bottom + h * 0.014 + floatOffset;
    mesh.position.z = 0;
    mesh.rotation.y = timeSec * 0.45;
    const targetScale = (h * 0.25) / radius;
    mesh.scaling.set(targetScale, targetScale, targetScale);

    // Secondary elevated counter-rotating holographic pedestal ring
    secondaryMesh.position.x = cx;
    secondaryMesh.position.y = bottom + h * 0.036 - floatOffset * 0.7;
    secondaryMesh.position.z = 0;
    secondaryMesh.rotation.y = -timeSec * 0.85;
    secondaryMesh.scaling.set(targetScale, targetScale, targetScale);

    if (usesShaderMaterial) {
      const sm = mat as ShaderMaterial;
      sm.setFloat("uTime", timeSec);
      sm.setColor3("uTintColor", new Color3(...nextOpts.tintColor));
      sm.setFloat("uIntensity", nextOpts.rimIntensity);
    } else {
      const fb = mat as StandardMaterial;
      fb.emissiveColor = new Color3(...nextOpts.tintColor);
    }
  };

  update(0, bounds, options);

  return {
    mesh,
    secondaryMesh,
    material: mat,
    usesShaderMaterial,
    ringCount: 2,
    update,
    setVisible(visible: boolean): void {
      mesh.isVisible = visible;
      mesh.setEnabled(visible);
      secondaryMesh.isVisible = visible;
      secondaryMesh.setEnabled(visible);
    },
    dispose(): void {
      mesh.dispose();
      secondaryMesh.dispose();
      mat.dispose();
    },
  };
}

/**
 * Bounded single-draw-call rising holographic data motes (`EM-1B`: strictly 48 motes,
 * 96 triangles total, pre-allocated `Float32Array` updated in-place with zero per-frame GC).
 */
export function createCortanaDataMotes(
  scene: Scene,
  name: string,
  bounds: { centerX: number; centerY: number; height: number },
  options: ResolvedCortanaHologramOptions,
): CortanaDataMotesHandle {
  const count = CORTANA_MOTE_COUNT;
  const positions = new Float32Array(count * 4 * 3);
  const normals = new Float32Array(count * 4 * 3);
  const uvs = new Float32Array(count * 4 * 2);
  const indices = new Uint16Array(count * 6);

  // Deterministic per-mote orbital/rise parameters (zero Math.random nondeterminism).
  const phaseAngle = new Float32Array(count);
  const radiusFrac = new Float32Array(count);
  const risePhase = new Float32Array(count);
  const riseSpeed = new Float32Array(count);
  const swirlSpeed = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    phaseAngle[i] = (i * 2.3999632297) % (Math.PI * 2); // golden angle spiral
    radiusFrac[i] = 0.55 + ((i * 37) % 45) / 100;
    risePhase[i] = (i / count) % 1;
    riseSpeed[i] = 0.14 + ((i * 19) % 17) * 0.008;
    swirlSpeed[i] = (i % 2 === 0 ? 1 : -1) * (0.35 + ((i * 11) % 13) * 0.03);

    const vBase = i * 4;
    for (let v = 0; v < 4; v += 1) {
      const nIdx = (vBase + v) * 3;
      normals[nIdx] = 0;
      normals[nIdx + 1] = 0;
      normals[nIdx + 2] = -1;
    }
    const uvBase = i * 8;
    uvs[uvBase] = 0;
    uvs[uvBase + 1] = 0;
    uvs[uvBase + 2] = 1;
    uvs[uvBase + 3] = 0;
    uvs[uvBase + 4] = 1;
    uvs[uvBase + 5] = 1;
    uvs[uvBase + 6] = 0;
    uvs[uvBase + 7] = 1;

    const iBase = i * 6;
    indices[iBase] = vBase;
    indices[iBase + 1] = vBase + 1;
    indices[iBase + 2] = vBase + 2;
    indices[iBase + 3] = vBase;
    indices[iBase + 4] = vBase + 2;
    indices[iBase + 5] = vBase + 3;
  }

  const mesh = new Mesh(name, scene);
  const data = new VertexData();
  data.positions = positions;
  data.normals = normals;
  data.uvs = uvs;
  data.indices = indices;
  data.applyToMesh(mesh, true);
  mesh.isPickable = false;

  const mat = new StandardMaterial(`${name}:mat`, scene);
  mat.emissiveColor = new Color3(...options.tintColor);
  mat.diffuseColor = Color3.Black();
  mat.specularColor = Color3.Black();
  mat.disableLighting = true;
  mat.backFaceCulling = false;
  mat.alpha = 0.72;
  mesh.material = mat;

  const update = (
    timeSec: number,
    nextBounds: { centerX: number; centerY: number; height: number },
    nextOpts: ResolvedCortanaHologramOptions,
    reducedMotion = false,
  ): void => {
    const h = Math.max(1, finiteOr(nextBounds.height, 20));
    const bottom = finiteOr(nextBounds.centerY, h * 0.5) - h * 0.5;
    const cx = finiteOr(nextBounds.centerX, 0);
    const maxRadius = h * 0.27;
    const halfW = Math.max(0.015, h * 0.0045);
    const halfH = Math.max(0.03, h * 0.011);
    const effTime = reducedMotion ? 0 : finiteOr(timeSec, 0);

    for (let i = 0; i < count; i += 1) {
      const yFrac = ((risePhase[i] ?? 0) + effTime * (riseSpeed[i] ?? 0.14)) % 1;
      const angle = (phaseAngle[i] ?? 0) + effTime * (swirlSpeed[i] ?? 0.35);
      const r = maxRadius * (radiusFrac[i] ?? 0.7) * (0.9 + 0.1 * Math.sin(yFrac * Math.PI));
      const mx = cx + Math.cos(angle) * r;
      const my = bottom + h * 0.04 + yFrac * h * 0.92;
      const mz = Math.sin(angle) * r;
      // Smooth fade scale at bottom spawn and top dissolve
      const edgeFade = Math.sin(yFrac * Math.PI);
      const qw = halfW * (0.45 + 0.55 * edgeFade);
      const qh = halfH * (0.45 + 0.55 * edgeFade);

      const pBase = i * 12;
      positions[pBase] = mx - qw;
      positions[pBase + 1] = my - qh;
      positions[pBase + 2] = mz;

      positions[pBase + 3] = mx + qw;
      positions[pBase + 4] = my - qh;
      positions[pBase + 5] = mz;

      positions[pBase + 6] = mx + qw;
      positions[pBase + 7] = my + qh;
      positions[pBase + 8] = mz;

      positions[pBase + 9] = mx - qw;
      positions[pBase + 10] = my + qh;
      positions[pBase + 11] = mz;
    }

    mesh.updateVerticesData(VertexBuffer.PositionKind, positions, false, false);
    mat.emissiveColor.set(nextOpts.tintColor[0], nextOpts.tintColor[1], nextOpts.tintColor[2]);
  };

  update(0, bounds, options, false);

  return {
    mesh,
    material: mat,
    moteCount: CORTANA_MOTE_COUNT,
    drawCalls: 1,
    triangles: count * 2,
    positionsBuffer: positions,
    update,
    setVisible(visible: boolean): void {
      mesh.isVisible = visible;
      mesh.setEnabled(visible);
    },
    dispose(): void {
      mesh.dispose();
      mat.dispose();
    },
  };
}
