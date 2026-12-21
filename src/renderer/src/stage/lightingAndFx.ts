import type { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import type { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { CreateBox } from "@babylonjs/core/Meshes/Builders/boxBuilder";
import { CreateGround } from "@babylonjs/core/Meshes/Builders/groundBuilder";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import type { Scene } from "@babylonjs/core/scene";
import type {
  AmbientRelightingEngine,
  AmbientRelightingFrame,
  AmbientRelightingTelemetry,
} from "../../../core/ambientRelighting.ts";
import {
  ROOM_SCENE_SPECS,
  type ModelFraming,
  type RoomScenePreset,
  type StageLightingState,
} from "../../../shared/spatialStage.ts";
import type { MmdAnimeShaderController } from "../hologramShader.ts";
import type { MusicReactiveFrame } from "../spatialStage.ts";
import { stageLightingToMtoonUniforms } from "../stageLighting.ts";
import type {
  Rig,
  StageBaseLighting,
  StageBounds,
  StageTransientPropMesh,
  StageTransientPropsState,
} from "./types.ts";

/**
 * Builds a single-draw-call flat annular halo ring (`segments * 2` triangles; 24 segments = 48 tris,
 * well below the 150-triangle transient prop budget) using Babylon `VertexData`.
 */
export function createTransientHaloRingMesh(
  name: string,
  scene: Scene,
  innerRadius = 2.4,
  outerRadius = 2.75,
  segments = 24,
): { mesh: Mesh; triangles: number } {
  const segs = Math.max(8, Math.min(36, Math.floor(segments)));
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < segs; i += 1) {
    const theta = (i / segs) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    positions.push(cos * innerRadius, sin * innerRadius, 0);
    normals.push(0, 0, -1);
    uvs.push(i / segs, 0);

    positions.push(cos * outerRadius, sin * outerRadius, 0);
    normals.push(0, 0, -1);
    uvs.push(i / segs, 1);

    const next = (i + 1) % segs;
    const i0 = i * 2;
    const i1 = i * 2 + 1;
    const n0 = next * 2;
    const n1 = next * 2 + 1;
    indices.push(i0, i1, n1, i0, n1, n0);
  }

  const mesh = new Mesh(name, scene);
  const data = new VertexData();
  data.positions = positions;
  data.normals = normals;
  data.uvs = uvs;
  data.indices = indices;
  data.applyToMesh(mesh, false);
  mesh.isPickable = false;
  return { mesh, triangles: segs * 2 };
}

/** Manages the 2 low-poly transient holographic props (mission/held datapad + focus/beat halo). */
export class StageTransientPropsController {
  private readonly scene: Scene;
  datapad: StageTransientPropMesh | null = null;
  halo: StageTransientPropMesh | null = null;
  state: StageTransientPropsState = {
    datapad: { active: false, triangles: 0, drawCalls: 0 },
    halo: { active: false, triangles: 0, drawCalls: 0, mode: "none" },
    reducedMotion: false,
  };

  constructor(scene: Scene) {
    this.scene = scene;
  }

  getState(): StageTransientPropsState {
    return {
      datapad: { ...this.state.datapad },
      halo: { ...this.state.halo },
      reducedMotion: this.state.reducedMotion,
    };
  }

  private ensureTransientProps(disposed: boolean): void {
    if (disposed) return;
    if (!this.datapad) {
      const mat = new StandardMaterial("p4-prop-datapad-mat", this.scene);
      mat.emissiveColor = new Color3(0.28, 0.78, 0.98);
      mat.diffuseColor = new Color3(0.14, 0.48, 0.72);
      mat.specularColor = new Color3(0.2, 0.35, 0.45);
      mat.alpha = 0.56;
      mat.disableLighting = true;
      const mesh = CreateBox(
        "p4-prop-mission-datapad",
        { width: 2.1, height: 1.45, depth: 0.1 },
        this.scene,
      );
      mesh.material = mat;
      mesh.isPickable = false;
      mesh.isVisible = false;
      mesh.setEnabled(false);
      this.datapad = { mesh, material: mat, triangles: 12 };
    }
    if (!this.halo) {
      const mat = new StandardMaterial("p4-prop-halo-mat", this.scene);
      mat.emissiveColor = new Color3(0.42, 0.85, 1.0);
      mat.diffuseColor = new Color3(0.25, 0.62, 0.88);
      mat.specularColor = new Color3(0, 0, 0);
      mat.alpha = 0.4;
      mat.backFaceCulling = false;
      mat.disableLighting = true;
      const { mesh, triangles } = createTransientHaloRingMesh(
        "p4-prop-focus-halo",
        this.scene,
        2.35,
        2.68,
        24,
      );
      mesh.material = mat;
      mesh.isVisible = false;
      mesh.setEnabled(false);
      this.halo = { mesh, material: mat, triangles };
    }
  }

  dispose(reducedMotion: boolean): void {
    if (this.datapad) {
      this.datapad.material.dispose();
      this.datapad.mesh.dispose();
      this.datapad = null;
    }
    if (this.halo) {
      this.halo.material.dispose();
      this.halo.mesh.dispose();
      this.halo = null;
    }
    this.state = {
      datapad: { active: false, triangles: 0, drawCalls: 0 },
      halo: { active: false, triangles: 0, drawCalls: 0, mode: "none" },
      reducedMotion,
    };
  }

  step(params: {
    t: number;
    musicFrame: MusicReactiveFrame | null;
    disposed: boolean;
    asleep: boolean;
    gpuYieldedTo2D: boolean;
    visible: boolean;
    reducedMotion: boolean;
    focusCompanyMode: boolean;
    toolChoreographyActive: boolean;
    missionPropActive: boolean;
    reaching: boolean;
    heldPad: number;
    workShiftWorld: number;
    baseBounds: StageBounds;
    padSpot: { at: Vector3; span: number } | null;
  }): void {
    const canShow = !params.asleep && !params.gpuYieldedTo2D && params.visible;
    const held = params.heldPad;
    // While her hand reaches (and while her body eases back from it) the floating pad would sit
    // over her face; her hand is doing the work then. The held pad is not affected.
    const showDatapad =
      canShow &&
      (held > 0 ||
        (!params.reaching && (params.toolChoreographyActive || params.missionPropActive)));
    const beatDrop =
      !params.reducedMotion &&
      Boolean(
        params.musicFrame?.active &&
          (params.musicFrame.beatPulse >= 0.55 || params.musicFrame.overallEnergy >= 0.65),
      );
    const showHalo = canShow && (params.focusCompanyMode || beatDrop);

    if (showDatapad || showHalo) {
      this.ensureTransientProps(params.disposed);
    }

    const scale = Math.max(0.5, params.baseBounds.height / 20);
    if (this.datapad) {
      const { mesh, material } = this.datapad;
      mesh.setEnabled(showDatapad);
      mesh.isVisible = showDatapad;
      if (showDatapad && held > 0) {
        this.holdDatapad(
          mesh,
          material,
          held,
          scale,
          params.baseBounds,
          params.workShiftWorld,
          params.padSpot,
        );
      } else if (showDatapad) {
        const bob = params.reducedMotion ? 0 : Math.sin(params.t * 2.2) * 0.22 * scale;
        mesh.position = new Vector3(
          params.baseBounds.centerX + params.workShiftWorld + 4.4 * scale,
          params.baseBounds.centerY + 1.1 * scale + bob,
          -2.4 * scale,
        );
        mesh.scaling = new Vector3(scale, scale, scale);
        mesh.rotation = new Vector3(
          0.14,
          -0.42 + (params.reducedMotion ? 0 : Math.sin(params.t * 1.1) * 0.08),
          0.04,
        );
        material.alpha = params.reducedMotion ? 0.54 : 0.52 + Math.sin(params.t * 3.1) * 0.06;
      }
    }

    if (this.halo) {
      const { mesh, material } = this.halo;
      mesh.setEnabled(showHalo);
      mesh.isVisible = showHalo;
      if (showHalo) {
        const pulse =
          !params.reducedMotion && beatDrop && params.musicFrame
            ? 1 + Math.min(0.18, params.musicFrame.beatPulse * 0.16)
            : 1 + (params.reducedMotion ? 0 : Math.sin(params.t * 1.4) * 0.025);
        mesh.position = new Vector3(
          params.baseBounds.centerX,
          params.baseBounds.centerY + params.baseBounds.height * 0.36,
          1.4 * scale,
        );
        mesh.scaling = new Vector3(scale * pulse, scale * pulse, scale);
        mesh.rotation = new Vector3(
          0.2,
          0,
          params.reducedMotion ? 0 : params.t * (beatDrop ? 0.95 : 0.25),
        );
        if (beatDrop) {
          material.emissiveColor = new Color3(0.96, 0.58, 0.92);
          material.alpha = 0.46;
        } else {
          material.emissiveColor = new Color3(0.38, 0.84, 0.98);
          material.alpha = 0.34;
        }
      }
    }

    const datapadTris = showDatapad && this.datapad ? this.datapad.triangles : 0;
    const haloTris = showHalo && this.halo ? this.halo.triangles : 0;
    const haloMode: "none" | "focus" | "beat-drop" = !showHalo
      ? "none"
      : beatDrop
        ? "beat-drop"
        : "focus";
    this.state = {
      datapad: {
        active: showDatapad,
        triangles: datapadTris,
        drawCalls: showDatapad ? 1 : 0,
      },
      halo: {
        active: showHalo,
        triangles: haloTris,
        drawCalls: showHalo ? 1 : 0,
        mode: haloMode,
      },
      reducedMotion: params.reducedMotion,
    };
  }

  /**
   * The datapad held at her chest in both hands, between her wrists and a little toward the
   * viewer, tilted up toward her face; it fades in and out with the hold. Without arm bones it
   * sits where her chest is in her bounds.
   */
  private holdDatapad(
    mesh: Mesh,
    material: StandardMaterial,
    hold: number,
    scale: number,
    b: StageBounds,
    workShiftWorld: number,
    padSpot: { at: Vector3; span: number } | null,
  ): void {
    const spot = padSpot ?? {
      at: new Vector3(b.centerX + workShiftWorld, b.centerY + b.height * 0.16, 0),
      span: b.height * 0.22,
    };
    const size = Math.max(0.2 * scale, (spot.span * 1.15) / 2.1);
    mesh.position = new Vector3(spot.at.x, spot.at.y, spot.at.z - spot.span * 0.2);
    mesh.scaling = new Vector3(size, size, size);
    mesh.rotation = new Vector3(-0.6, 0, 0);
    material.alpha = 0.52 * hold;
  }
}

export function disposeRoomSceneGroup(roomGroup: TransformNode | null): null {
  if (!roomGroup) return null;
  for (const child of roomGroup.getChildren()) {
    const asMesh = child as Mesh;
    asMesh.material?.dispose();
    asMesh.dispose?.();
  }
  roomGroup.dispose();
  return null;
}

/** Builds or removes lightweight procedural 3D desk/room scenery behind the character. */
export function buildRoomSceneGroup(
  scene: Scene,
  preset: RoomScenePreset,
  solidBackdrop: boolean,
): TransformNode | null {
  const spec = ROOM_SCENE_SPECS[preset];
  if (preset === "none") {
    scene.clearColor = solidBackdrop
      ? new Color4(0x14 / 255, 0x18 / 255, 0x24 / 255, 1)
      : new Color4(0, 0, 0, 0);
    return null;
  }

  const [cr, cg, cb, ca] = spec.backdropColor;
  scene.clearColor = new Color4(cr, cg, cb, ca);
  const group = new TransformNode(`room:${preset}`, scene);
  const floorMat = new StandardMaterial(`room-floor-mat:${preset}`, scene);
  floorMat.diffuseColor = new Color3(spec.floorColor[0], spec.floorColor[1], spec.floorColor[2]);
  floorMat.specularColor = new Color3(0.05, 0.05, 0.05);

  const floor = CreateGround(`room-floor:${preset}`, { width: 42, height: 32 }, scene);
  floor.position = new Vector3(0, -0.05, 4);
  floor.material = floorMat;
  floor.parent = group;

  const deskMat = new StandardMaterial(`room-desk-mat:${preset}`, scene);
  deskMat.diffuseColor = new Color3(spec.deskColor[0], spec.deskColor[1], spec.deskColor[2]);
  deskMat.specularColor = new Color3(0.12, 0.12, 0.12);

  const deskTop = CreateBox(`room-desk:${preset}`, { width: 22, height: 0.9, depth: 8 }, scene);
  deskTop.position = new Vector3(0, 6.2, 11);
  deskTop.material = deskMat;
  deskTop.parent = group;

  const accentMat = new StandardMaterial(`room-accent-mat:${preset}`, scene);
  accentMat.emissiveColor = new Color3(
    spec.accentColor[0] * 0.45,
    spec.accentColor[1] * 0.45,
    spec.accentColor[2] * 0.45,
  );
  accentMat.diffuseColor = new Color3(
    spec.accentColor[0],
    spec.accentColor[1],
    spec.accentColor[2],
  );

  const accentStrip = CreateBox(
    `room-accent:${preset}`,
    { width: 16, height: 0.35, depth: 0.4 },
    scene,
  );
  accentStrip.position = new Vector3(0, 7.0, 14.2);
  accentStrip.material = accentMat;
  accentStrip.parent = group;

  return group;
}

export function applyLightingToBabylonScene(params: {
  scene: Scene;
  skyLight: HemisphericLight;
  sunLight: DirectionalLight;
  state: StageLightingState;
  rimLight: number;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
}): StageBaseLighting {
  const { scene, skyLight, sunLight, state, rimLight, rig, mmdAnimeShader } = params;
  const baseLighting: StageBaseLighting = {
    skyIntensity: state.skyIntensity,
    sunIntensity: state.sunIntensity,
  };
  skyLight.diffuse = new Color3(state.skyColor[0], state.skyColor[1], state.skyColor[2]);
  skyLight.groundColor = new Color3(
    state.groundColor[0],
    state.groundColor[1],
    state.groundColor[2],
  );
  skyLight.intensity = state.skyIntensity * rimLight;
  sunLight.diffuse = new Color3(state.sunColor[0], state.sunColor[1], state.sunColor[2]);
  sunLight.direction = new Vector3(
    state.sunDirection[0],
    state.sunDirection[1],
    state.sunDirection[2],
  );
  sunLight.intensity = state.sunIntensity * rimLight;
  scene.ambientColor = new Color3(
    state.ambientColor[0],
    state.ambientColor[1],
    state.ambientColor[2],
  );
  const mtoonLighting = stageLightingToMtoonUniforms(state, rimLight);
  rig?.vrmRig?.updateLighting(mtoonLighting);
  mmdAnimeShader.updateLighting(mtoonLighting);
  return baseLighting;
}

/**
 * Applies a FLAME-free `USC-ICT/ICT-FaceKit` (`MIT`) 9-band L2 Spherical-Harmonic ambient
 * room-probe relighting frame directly into Babylon lights + VRM 1.0 MToon / MMD custom-mod shaders
 * (`< 2 ms` budget at `60 FPS`).
 */
export function applyAmbientRoomProbeToBabylonScene(params: {
  scene: Scene;
  skyLight: HemisphericLight;
  sunLight: DirectionalLight;
  probeFrame: AmbientRelightingFrame;
  rimLight: number;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
}): StageBaseLighting {
  const { scene, skyLight, sunLight, probeFrame, rimLight, rig, mmdAnimeShader } = params;
  const st = probeFrame.stageLightingState;
  const scale = Math.max(0.4, Math.min(1.8, Number.isFinite(rimLight) ? rimLight : 1));
  skyLight.diffuse = new Color3(st.skyColor[0], st.skyColor[1], st.skyColor[2]);
  skyLight.groundColor = new Color3(
    probeFrame.groundBounceColor[0],
    probeFrame.groundBounceColor[1],
    probeFrame.groundBounceColor[2],
  );
  skyLight.intensity = st.skyIntensity * scale;
  sunLight.diffuse = new Color3(
    Math.min(1, probeFrame.dominantLightColor[0]),
    Math.min(1, probeFrame.dominantLightColor[1]),
    Math.min(1, probeFrame.dominantLightColor[2]),
  );
  sunLight.direction = new Vector3(
    probeFrame.dominantLightDir[0],
    probeFrame.dominantLightDir[1],
    probeFrame.dominantLightDir[2],
  );
  sunLight.intensity = st.sunIntensity * scale;
  scene.ambientColor = new Color3(
    Math.min(1, probeFrame.ambientFillColor[0]),
    Math.min(1, probeFrame.ambientFillColor[1]),
    Math.min(1, probeFrame.ambientFillColor[2]),
  );
  const mtoonLighting = {
    lightDir: [
      probeFrame.mtoonUniforms.lightDir[0],
      probeFrame.mtoonUniforms.lightDir[1],
      probeFrame.mtoonUniforms.lightDir[2],
    ] as [number, number, number],
    lightColor: [
      Math.min(1.5, probeFrame.mtoonUniforms.lightColor[0] * scale),
      Math.min(1.5, probeFrame.mtoonUniforms.lightColor[1] * scale),
      Math.min(1.5, probeFrame.mtoonUniforms.lightColor[2] * scale),
    ] as [number, number, number],
    ambientColor: [
      Math.min(1.2, probeFrame.mtoonUniforms.ambientColor[0] * scale),
      Math.min(1.2, probeFrame.mtoonUniforms.ambientColor[1] * scale),
      Math.min(1.2, probeFrame.mtoonUniforms.ambientColor[2] * scale),
    ] as [number, number, number],
  };
  rig?.vrmRig?.updateLighting(mtoonLighting);
  mmdAnimeShader.updateLighting(mtoonLighting);
  return { skyIntensity: st.skyIntensity, sunIntensity: st.sunIntensity };
}

/**
 * Live runtime toggle wiring `config.stage.ambientRelightingEnabled` directly into Babylon lights
 * and VRM 1.0 MToon / MMD custom-mod shaders (shared by `Stage` and Node runtime tests).
 */
export function applyAmbientRelightingToggleToBabylonScene(params: {
  engine: AmbientRelightingEngine;
  enabled: boolean;
  scene: Scene;
  skyLight: HemisphericLight;
  sunLight: DirectionalLight;
  rimLight: number;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
  monitorRgb?: readonly [number, number, number];
}): {
  readonly baseLighting: StageBaseLighting;
  readonly lightingState: StageLightingState | null;
  readonly telemetry: AmbientRelightingTelemetry;
} {
  params.engine.setEnabled(params.enabled);
  if (params.enabled) {
    const probeFrame = params.engine.stepFromRoomEnvironment(
      params.monitorRgb ? { monitorRgb: params.monitorRgb } : {},
    );
    const baseLighting = applyAmbientRoomProbeToBabylonScene({
      scene: params.scene,
      skyLight: params.skyLight,
      sunLight: params.sunLight,
      probeFrame,
      rimLight: params.rimLight,
      rig: params.rig,
      mmdAnimeShader: params.mmdAnimeShader,
    });
    return {
      baseLighting,
      lightingState: probeFrame.stageLightingState,
      telemetry: params.engine.getTelemetry(),
    };
  }
  const baseLighting = applyDefaultLightingToBabylonScene({
    scene: params.scene,
    skyLight: params.skyLight,
    sunLight: params.sunLight,
    rimLight: params.rimLight,
    rig: params.rig,
    mmdAnimeShader: params.mmdAnimeShader,
  });
  return {
    baseLighting,
    lightingState: null,
    telemetry: params.engine.getTelemetry(),
  };
}

export function applyDefaultLightingToBabylonScene(params: {
  scene: Scene;
  skyLight: HemisphericLight;
  sunLight: DirectionalLight;
  rimLight: number;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
}): StageBaseLighting {
  const { scene, skyLight, sunLight, rimLight, rig, mmdAnimeShader } = params;
  skyLight.intensity = 0.35 * rimLight;
  sunLight.intensity = 0.85 * rimLight;
  sunLight.direction = new Vector3(0.4, -1, 1);
  scene.ambientColor = new Color3(0.5, 0.5, 0.5);
  rig?.vrmRig?.updateLighting(null);
  mmdAnimeShader.updateLighting(null);
  return { skyIntensity: 0.35, sunIntensity: 0.85 };
}

export function applyShaderPresetToSceneMaterials(params: {
  scene: Scene;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
  rimLight: number;
  preset: {
    outlineWidth?: number;
    outlineColor?: string;
    specularScale?: number;
  };
}): void {
  const { scene, rig, mmdAnimeShader, rimLight, preset } = params;
  rig?.vrmRig?.applyShaderPreset(preset);
  rig?.glbRig?.applyShaderPreset(preset);
  mmdAnimeShader.setRimLightScale(rimLight);
  for (const mat of scene.materials) {
    const mmdMat = mat as unknown as {
      outlineWidth?: number;
      outlineColor?: Color3;
      specularPower?: number;
    };
    if (typeof preset.outlineWidth === "number" && typeof mmdMat.outlineWidth === "number") {
      mmdMat.outlineWidth = preset.outlineWidth;
    }
    if (preset.outlineColor && mmdMat.outlineColor instanceof Color3) {
      mmdMat.outlineColor = Color3.FromHexString(preset.outlineColor);
    }
    if (typeof preset.specularScale === "number" && typeof mmdMat.specularPower === "number") {
      mmdMat.specularPower = Math.max(1, 32 * preset.specularScale);
    }
  }
}

export function applyFramingToSceneMaterials(params: {
  scene: Scene;
  skyLight: HemisphericLight;
  sunLight: DirectionalLight;
  baseLighting: StageBaseLighting;
  framing: ModelFraming;
  rig: Rig | null;
  mmdAnimeShader: MmdAnimeShaderController;
  baseOutlineWidths: WeakMap<object, number>;
}): void {
  const {
    scene,
    skyLight,
    sunLight,
    baseLighting,
    framing,
    rig,
    mmdAnimeShader,
    baseOutlineWidths,
  } = params;
  skyLight.intensity = baseLighting.skyIntensity * framing.rimLight;
  sunLight.intensity = baseLighting.sunIntensity * framing.rimLight;
  rig?.vrmRig?.applyShaderPreset({
    rimLight: framing.rimLight,
    outlineThickness: framing.outlineThickness,
  });
  rig?.glbRig?.applyShaderPreset({
    rimLight: framing.rimLight,
    outlineThickness: framing.outlineThickness,
  });
  mmdAnimeShader.setRimLightScale(framing.rimLight);
  for (const mat of scene.materials) {
    const mmdMat = mat as unknown as { outlineWidth?: number };
    if (typeof mmdMat.outlineWidth === "number") {
      let baseWidth = baseOutlineWidths.get(mat);
      if (baseWidth === undefined) {
        baseWidth = mmdMat.outlineWidth;
        baseOutlineWidths.set(mat, baseWidth);
      }
      mmdMat.outlineWidth = baseWidth * framing.outlineThickness;
    }
  }
}
