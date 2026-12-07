import sampleRigJson from "../../../../assets/models/sample-2d-rig/rig.json";
import type { Config } from "../../../core/config.ts";
import {
  LayeredSpriteRigManifestSchema,
  type Avatar2DDriveState,
  type LayeredSpriteRigManifest,
} from "../../../shared/avatar2d.ts";
import {
  analyzeAvatarCompatibility,
  analyzeSprite2DRig,
  type AvatarCompatibilityReport,
  type DiagnosticCheckItem,
} from "../../../shared/avatarDiagnostics.ts";
import type { Mood } from "../../../shared/ipc.ts";
import {
  computeAudioVisualizerProp,
  computeThermalCrystalProp,
  computeTimerRingProp,
  computeWebcamParallaxOffset,
} from "../../../shared/spatialStage.ts";
import type {
  AvatarFramingEntryView,
  AvatarStudioSnapshot,
  StudioToolsBridge,
} from "../../../shared/studioTools.ts";
import type { VisemeKey, VisemeWeights } from "../../../shared/visemes.ts";
import {
  Canvas2DAvatarRenderer,
  drawProcedural2DCompanion,
  type Canvas2DContextLike,
} from "../canvas2dStage.ts";
import { StageLightingController } from "../stageLighting.ts";
import { VrmaStageBridge } from "../vrmaStageBridge.ts";
import { el } from "./dom.ts";

const SAMPLE_RIG_SVG_MODULES = import.meta.glob(
  "../../../../assets/models/sample-2d-rig/layers/*.svg",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

const STUDIO_MOODS: readonly Mood[] = [
  "neutral",
  "happy",
  "thinking",
  "worried",
  "excited",
  "smug",
  "surprised",
  "sad",
];

const STUDIO_VISEMES: readonly VisemeKey[] = ["closed", "A", "I", "U", "E", "O"];

/** Returns the validated built-in MIT sample 2D rig manifest and its inline SVG asset map. */
export function getBundledSample2DRig(): {
  manifest: LayeredSpriteRigManifest;
  svgByRelPath: ReadonlyMap<string, string>;
} {
  const manifest = LayeredSpriteRigManifestSchema.parse(sampleRigJson);
  const svgByRelPath = new Map<string, string>();
  for (const [fullPath, svgRaw] of Object.entries(SAMPLE_RIG_SVG_MODULES)) {
    const marker = "/sample-2d-rig/";
    const idx = fullPath.lastIndexOf(marker);
    if (idx !== -1 && typeof svgRaw === "string") {
      svgByRelPath.set(fullPath.slice(idx + marker.length), svgRaw);
    }
  }
  return { manifest, svgByRelPath };
}

function visemeWeightsForKey(key: VisemeKey): VisemeWeights {
  return {
    A: key === "A" ? 0.85 : 0,
    I: key === "I" ? 0.85 : 0,
    U: key === "U" ? 0.85 : 0,
    E: key === "E" ? 0.85 : 0,
    O: key === "O" ? 0.85 : 0,
  };
}

function createChecklistSection(
  heading: string,
  items: readonly DiagnosticCheckItem[],
): HTMLElement {
  const section = el("div", "stack");
  section.append(el("strong", undefined, heading));
  for (const item of items) {
    const row = el("div", "list-row");
    row.dataset["diagCheck"] = item.id;
    row.dataset["detected"] = item.detected ? "true" : "false";
    const top = el("div", "list-row-top");
    top.append(el("span", undefined, item.label));
    const badgeClass = item.detected ? "badge ok" : item.required ? "badge failed" : "badge warn";
    const badgeText = item.detected
      ? `OK${item.matchedName ? ` (${item.matchedName})` : ""}`
      : item.required
        ? "Missing (Required)"
        : "Missing (Optional)";
    top.append(el("span", badgeClass, badgeText));
    row.append(top);
    if (!item.detected) {
      row.append(el("div", "muted", item.suggestion));
    }
    section.append(row);
  }
  return section;
}

/**
 * Renders an `AvatarCompatibilityReport` strictly using `textContent`-only DOM nodes
 * (zero raw HTML parsing sinks).
 */
export function renderAvatarDiagnosticsSummary(
  target: HTMLElement,
  report: AvatarCompatibilityReport,
): void {
  target.replaceChildren();

  const headerRow = el("div", "list-row-top");
  const titleEl = el("strong", undefined, `${report.name} · ${report.format.toUpperCase()}`);
  titleEl.dataset["testid"] = "avatar-diag-title";
  const gradeBadgeClass =
    report.grade === "ready"
      ? "badge ok"
      : report.grade === "partial"
        ? "badge warn"
        : "badge failed";
  const scoreBadge = el(
    "span",
    gradeBadgeClass,
    `Score ${report.score}/100 · ${report.grade.toUpperCase()}`,
  );
  scoreBadge.dataset["testid"] = "avatar-diag-score";
  headerRow.append(titleEl, scoreBadge);

  const metaLine = el(
    "div",
    "muted",
    `${report.specDetail} · Morphs/Slots: ${report.morphCount} · Bones/Layers: ${report.boneCount} · ` +
      `Spring Physics: ${report.springBones.detected ? `${report.springBones.count} (${report.springBones.source})` : "none"}` +
      (report.hasMtoon ? " · MToon 1.0 detected" : ""),
  );
  metaLine.dataset["testid"] = "avatar-diag-meta";

  target.append(headerRow, metaLine);

  if (report.warnings.length > 0) {
    for (const warning of report.warnings) {
      target.append(el("div", "badge warn", warning));
    }
  }

  const checklistGrid = el("div", "grid-2");
  if (report.morphChecklist.length > 0) {
    checklistGrid.append(
      createChecklistSection("Morphs, Lip-Sync (5 Vowels) & Expressions", report.morphChecklist),
    );
  }
  if (report.boneChecklist.length > 0) {
    checklistGrid.append(
      createChecklistSection(
        report.format === "sprite2d" ? "2D Rig Layers & Parallax Planes" : "Humanoid Bones & Rig",
        report.boneChecklist,
      ),
    );
  }
  target.append(checklistGrid);

  const springBox = el("div", "list-row");
  const springTop = el("div", "list-row-top");
  springTop.append(
    el("strong", undefined, "Spring Bones & Secondary Motion"),
    el(
      "span",
      report.springBones.detected ? "badge ok" : "badge warn",
      report.springBones.detected ? `${report.springBones.count} Active` : "Not Detected",
    ),
  );
  springBox.append(springTop, el("div", "muted", report.springBones.detail));
  target.append(springBox);

  const actionBox = el("div", "preview-box");
  actionBox.append(el("strong", undefined, "Actionable Creator Checklist"));
  if (report.actionableChecklist.length === 0) {
    actionBox.append(
      el(
        "div",
        "muted",
        "All required & recommended checks passed — ready for live lip-sync, eye contact, and expressive cues!",
      ),
    );
  } else {
    const list = document.createElement("ul");
    for (const item of report.actionableChecklist) {
      const li = document.createElement("li");
      li.textContent = item;
      list.append(li);
    }
    actionBox.append(list);
  }
  target.append(actionBox);
}

/** Manages the Avatar Studio panel with real interactive 2D rig preview, diagnostics, and pause/resume lifecycle. */
export function createWorkbenchAvatarPanel(
  container: HTMLElement,
  studio: StudioToolsBridge,
  setStatus: (msg: string) => void,
): {
  update(snapshot: AvatarStudioSnapshot): void;
  setActive(active: boolean): void;
  inspectReport(report: AvatarCompatibilityReport): void;
} {
  const lighting = new StageLightingController({ smoothingAlpha: 0.25, screenStrength: 0.45 });
  const stageBridge = new VrmaStageBridge();
  const sampleBundle = getBundledSample2DRig();

  let activeRigManifest: LayeredSpriteRigManifest = sampleBundle.manifest;
  let activeRigSvgMap: ReadonlyMap<string, string> = sampleBundle.svgByRelPath;
  let framing: AvatarFramingEntryView = {
    modelHash: "sample-2d-rig",
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    rimLight: 1,
    outlineThickness: 1,
  };
  let windowMode: Config["windowMode"] = "floating";
  let lowPowerStage = false;
  let simulatedHour = 19;
  let gpuTempC = 64;
  let gazeX = 0;
  let gazeY = 0;
  let selectedMood: Mood = "happy";
  let selectedViseme: VisemeKey = "closed";
  let autoBlinkEnabled = true;
  let forceBlink = false;
  let animSec = 0;
  let lastTick = performance.now();
  let rafId = 0;
  let isActive = false;

  // Offscreen rig buffer so Canvas2DAvatarRenderer draws the real layered 2D rig cleanly
  // before we composite ambient circadian lighting, framing scale/offset, and desk props.
  const rigOffscreen = document.createElement("canvas");
  rigOffscreen.width = 512;
  rigOffscreen.height = 512;
  let previewRigLoaded = false;

  const createInlineSvgImageLoader = (
    svgMap: ReadonlyMap<string, string>,
    baseUrl?: URL,
  ): ((relAsset: string) => Promise<unknown>) => {
    return (relAsset: string) =>
      new Promise((resolveImg, rejectImg) => {
        const inlineSvg = svgMap.get(relAsset);
        const srcUrl = inlineSvg
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(inlineSvg)}`
          : baseUrl
            ? new URL(relAsset, baseUrl).toString()
            : relAsset;
        if (typeof Image === "undefined") {
          resolveImg({ src: srcUrl });
          return;
        }
        const img = new Image();
        let settled = false;
        const finish = (val: unknown): void => {
          if (settled) return;
          settled = true;
          resolveImg(val);
        };
        img.onload = () => finish(img);
        img.onerror = () => rejectImg(new Error(`Failed loading 2D sprite: ${relAsset}`));
        img.src = srcUrl;
        if (img.complete && img.naturalWidth > 0) {
          finish(img);
        }
      });
  };

  let previewRenderer = new Canvas2DAvatarRenderer({
    ctx: rigOffscreen.getContext("2d") as unknown as Canvas2DContextLike | null,
    loadAsset: createInlineSvgImageLoader(activeRigSvgMap),
  });

  const loadPreviewRig = async (
    manifest: LayeredSpriteRigManifest,
    svgMap: ReadonlyMap<string, string>,
    baseUrl?: URL,
  ): Promise<number> => {
    activeRigManifest = manifest;
    activeRigSvgMap = svgMap;
    previewRigLoaded = false;
    await previewRenderer.dispose();
    previewRenderer = new Canvas2DAvatarRenderer({
      ctx: rigOffscreen.getContext("2d") as unknown as Canvas2DContextLike | null,
      loadAsset: createInlineSvgImageLoader(svgMap, baseUrl),
    });
    await previewRenderer.load(manifest);
    previewRigLoaded = previewRenderer.getLoadedAssetCount() > 0;
    return previewRenderer.getLoadedAssetCount();
  };

  void loadPreviewRig(sampleBundle.manifest, sampleBundle.svgByRelPath).catch(() => undefined);

  // --- Layout: Interactive Live Rig Preview (Left) + Framing/Lighting Controls (Right) ---
  const grid = el("div", "studio-grid");
  const leftCard = el("div", "card");
  const head = el("div", "card-header");
  head.append(el("h2", undefined, "Live Interactive Avatar Preview (MIT Sample 2D Rig + Props)"));
  const gestureRow = el("div", "btn-row");
  for (const g of ["wave", "nod", "shrug"] as const) {
    const label = g.charAt(0).toUpperCase() + g.slice(1);
    const b = el("button", undefined, label);
    b.type = "button";
    b.dataset["gesture"] = g;
    b.addEventListener("click", () => {
      stageBridge.triggerGesture(g);
      setStatus(`Triggered ${g} preview cue.`);
    });
    gestureRow.append(b);
  }
  const blinkBtn = el("button", undefined, "Blink");
  blinkBtn.type = "button";
  blinkBtn.dataset["action"] = "preview-blink";
  blinkBtn.addEventListener("click", () => {
    forceBlink = true;
    setTimeout(() => {
      forceBlink = false;
    }, 220);
  });
  gestureRow.append(blinkBtn);
  head.append(gestureRow);

  const canvas = document.createElement("canvas");
  canvas.className = "studio-canvas";
  canvas.dataset["testid"] = "studio-preview-canvas";
  canvas.width = 500;
  canvas.height = 380;

  const liveControlsBar = el("div", "toolbar");
  const moodSelect = document.createElement("select");
  moodSelect.dataset["testid"] = "studio-mood-select";
  moodSelect.setAttribute("aria-label", "Preview Mood");
  for (const m of STUDIO_MOODS) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = `Mood: ${m}`;
    opt.selected = m === selectedMood;
    moodSelect.append(opt);
  }
  moodSelect.addEventListener("change", () => {
    selectedMood = moodSelect.value as Mood;
    setStatus(`Preview mood set to "${selectedMood}".`);
  });

  const visemeRow = el("div", "btn-row");
  for (const v of STUDIO_VISEMES) {
    const btn = el("button", v === selectedViseme ? "btn-primary" : undefined, v === "closed" ? "Rest" : v);
    btn.type = "button";
    btn.dataset["viseme"] = v;
    btn.addEventListener("click", () => {
      selectedViseme = v;
      for (const child of Array.from(visemeRow.querySelectorAll("button"))) {
        child.classList.toggle("btn-primary", child.dataset["viseme"] === v);
      }
      setStatus(`Testing lip-sync vowel "${v}".`);
    });
    visemeRow.append(btn);
  }
  liveControlsBar.append(moodSelect, visemeRow);

  const readout = el("div", "mono-readout", "Ready — MIT Sample 2D Rig active");
  readout.dataset["testid"] = "studio-preview-readout";
  canvas.addEventListener("mousemove", (ev) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    gazeX = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    gazeY = -(((ev.clientY - rect.top) / rect.height) * 2 - 1);
    stageBridge.lookAtNormalized(gazeX, gazeY);
  });
  leftCard.append(head, canvas, liveControlsBar, readout);

  const rightCard = el("div", "card stack");
  rightCard.append(el("h2", undefined, "Stage Lighting, Framing & Performance"));
  const controls = el("div", "stack");
  const saveBtn = el("button", "btn-primary", "Save Stage Settings");
  saveBtn.type = "button";
  saveBtn.addEventListener("click", async () => {
    const res = await studio.updateAvatarStudioConfig({ windowMode, lowPowerStage, framing });
    setStatus(res.message);
  });
  rightCard.append(controls, saveBtn);

  // --- MIT Sample 2D Layered Sprite Rig Loader Card ---
  const spriteCard = el("div", "card stack");
  spriteCard.append(el("h2", undefined, "MIT Sample 2D Layered-Sprite Rig (`sample-2d-rig`)"));
  const spriteControls = el("div", "btn-row");
  const loadSpriteBtn = el("button", "btn-primary", "Load & Render MIT Sample 2D Rig");
  loadSpriteBtn.type = "button";
  loadSpriteBtn.dataset["action"] = "load-avatar2d-rig";
  const spriteStatus = el(
    "span",
    "muted",
    "100% original MIT open-core 2D rig (base, body, eyes/blink, 5 vowels, blush, 8 moods).",
  );
  spriteStatus.dataset["testid"] = "avatar2d-status";
  spriteControls.append(loadSpriteBtn, spriteStatus);

  const spriteCanvas = document.createElement("canvas");
  spriteCanvas.dataset["testid"] = "avatar2d-canvas";
  spriteCanvas.width = 512;
  spriteCanvas.height = 512;
  spriteCanvas.style.width = "256px";
  spriteCanvas.style.height = "256px";
  spriteCanvas.style.borderRadius = "8px";
  spriteCanvas.style.border = "1px solid var(--border)";

  // --- Import-Time Avatar Compatibility Diagnostics Card (`A-8`, §4 MIT Free) ---
  const diagCard = el("div", "card stack");
  diagCard.dataset["testid"] = "avatar-diagnostics-card";
  diagCard.append(el("h2", undefined, "Import-Time Avatar Compatibility Diagnostics (VRM / PMX / GLB / 2D Rig)"));
  const diagToolbar = el("div", "btn-row");
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".vrm,.pmx,.glb,.json";
  fileInput.dataset["testid"] = "avatar-diag-file";
  fileInput.setAttribute("aria-label", "Inspect local VRM, PMX, GLB, or 2D rig.json avatar");
  const inspectSampleBtn = el("button", undefined, "Inspect Bundled MIT 2D Rig");
  inspectSampleBtn.type = "button";
  inspectSampleBtn.dataset["action"] = "inspect-sample-2d-rig";
  diagToolbar.append(fileInput, inspectSampleBtn);

  const diagOutput = el("div", "stack");
  diagOutput.dataset["testid"] = "avatar-diag-output";

  const inspectReport = (report: AvatarCompatibilityReport): void => {
    renderAvatarDiagnosticsSummary(diagOutput, report);
  };

  const inspectBundledSampleRig = (): AvatarCompatibilityReport => {
    const availableAssets = new Set<string>(sampleBundle.svgByRelPath.keys());
    const report = analyzeSprite2DRig(
      sampleBundle.manifest,
      availableAssets.size > 0 ? availableAssets : undefined,
    );
    inspectReport(report);
    return report;
  };

  inspectSampleBtn.addEventListener("click", () => {
    const report = inspectBundledSampleRig();
    setStatus(`Diagnostics for "${report.name}": ${report.score}/100 (${report.grade}).`);
  });

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const report = analyzeAvatarCompatibility({ bytes, filename: file.name });
      inspectReport(report);
      setStatus(
        `Analyzed "${file.name}" (${report.format.toUpperCase()}): ${report.score}/100 (${report.missingRequired.length} required missing).`,
      );
    } catch (error) {
      setStatus(
        `Avatar diagnostics failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  diagCard.append(diagToolbar, diagOutput);

  loadSpriteBtn.addEventListener("click", async () => {
    loadSpriteBtn.disabled = true;
    spriteStatus.textContent = "Loading MIT sample 2D sprite rig…";
    try {
      let manifest = sampleBundle.manifest;
      let svgMap = sampleBundle.svgByRelPath;
      let optionalBaseUrl: URL | undefined;

      // Prefer optional installed rig if reachable; otherwise use the bundled MIT sample 2D rig cleanly.
      try {
        const probeBase = new URL("./avatar2d/astral-midnight/", window.location.href);
        const rigRes = await fetch(new URL("rig.json", probeBase).toString());
        if (rigRes.ok) {
          const parsed = LayeredSpriteRigManifestSchema.safeParse((await rigRes.json()) as unknown);
          if (parsed.success) {
            manifest = parsed.data;
            svgMap = new Map();
            optionalBaseUrl = probeBase;
          }
        }
      } catch {
        // Offline or optional pack absent -> use bundled MIT sample-2d-rig.
      }

      const renderer = new Canvas2DAvatarRenderer({
        ctx: spriteCanvas.getContext("2d") as unknown as Canvas2DContextLike | null,
        loadAsset: createInlineSvgImageLoader(svgMap, optionalBaseUrl),
      });
      await renderer.load(manifest);
      const driveState: Avatar2DDriveState = {
        mood: selectedMood,
        visemes: visemeWeightsForKey(selectedViseme === "closed" ? "A" : selectedViseme),
        blink: 0,
        gazeX: 0.1,
        gazeY: -0.05,
      };
      renderer.renderFrame(driveState);
      await loadPreviewRig(manifest, svgMap, optionalBaseUrl);
      const report = analyzeSprite2DRig(
        manifest,
        svgMap.size > 0 ? new Set(svgMap.keys()) : undefined,
      );
      inspectReport(report);
      const msg = `Rendered 2D rig "${manifest.name}" (${renderer.getLoadedAssetCount()} sprites loaded · score ${report.score}/100)`;
      spriteStatus.textContent = msg;
      setStatus(msg);
    } catch (error) {
      spriteStatus.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      loadSpriteBtn.disabled = false;
    }
  });

  spriteCard.append(spriteControls, spriteCanvas);

  // --- VMC / VTube Studio Loopback WASM Bridge Note (§4 Open-Core Documentation) ---
  const bridgeCard = el("div", "card stack");
  bridgeCard.dataset["testid"] = "vmc-vts-bridge-note";
  bridgeCard.append(
    el("h2", undefined, "External Tracking Bridge (VMC / VTube Studio Loopback WASM Note)"),
  );
  bridgeCard.append(
    el(
      "p",
      "muted",
      "Astra Navi Desktop is 100% MIT open-core and ships zero proprietary Live2D Cubism SDK binaries. " +
        "To drive external 2D/3D avatars or receive live tracking poses from VMC Protocol (OSC over 127.0.0.1:39539) " +
        "or VTube Studio's local plugin API (WebSocket on 127.0.0.1:8001), connect an opt-in sandboxed WASM loopback bridge " +
        'implementing Avatar2DRenderer (kind: "byo-external-bridge").',
    ),
  );
  const bridgeSpecs = el("div", "mono-readout");
  bridgeSpecs.textContent =
    "Allowed hosts: 127.0.0.1 / [::1] only · Zero outbound internet egress · " +
    "Exports: HeadPose (X/Y/Z), 5 vowel visemes (A/I/U/E/O), blink, and mood cues";
  bridgeCard.append(bridgeSpecs);

  grid.append(leftCard, rightCard, spriteCard, diagCard, bridgeCard);
  container.replaceChildren(grid);

  // Run import-time diagnostics immediately on the bundled MIT sample 2D rig.
  inspectBundledSampleRig();

  function addSlider(
    label: string,
    min: number,
    max: number,
    step: number,
    val: number,
    fmt: (n: number) => string,
    onChange: (n: number) => void,
  ): void {
    const wrap = el("div", "field");
    const lab = el("label");
    const valSpan = el("span", undefined, fmt(val));
    lab.append(el("span", undefined, label), valSpan);
    const inp = document.createElement("input");
    inp.type = "range";
    inp.min = String(min);
    inp.max = String(max);
    inp.step = String(step);
    inp.value = String(val);
    inp.addEventListener("input", () => {
      const next = Number(inp.value);
      valSpan.textContent = fmt(next);
      onChange(next);
    });
    wrap.append(lab, inp);
    controls.append(wrap);
  }

  function renderControls(): void {
    controls.replaceChildren();
    const modeField = el("div", "field");
    modeField.append(el("label", undefined, "Window Presentation"));
    const sel = document.createElement("select");
    for (const [v, text] of [
      ["floating", "Floating Transparent Overlay"],
      ["solid-docked", "Solid Docked Window"],
    ] as const) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = text;
      o.selected = windowMode === v;
      sel.append(o);
    }
    sel.addEventListener("change", () => {
      windowMode = sel.value === "solid-docked" ? "solid-docked" : "floating";
    });
    modeField.append(sel);
    controls.append(modeField);

    const lowRow = el("div", "toggle-row");
    lowRow.append(el("span", undefined, "Low-Power Stage Cap"));
    const lowChk = document.createElement("input");
    lowChk.type = "checkbox";
    lowChk.checked = lowPowerStage;
    lowChk.addEventListener("change", () => {
      lowPowerStage = lowChk.checked;
    });
    lowRow.append(lowChk);
    controls.append(lowRow);

    const blinkRow = el("div", "toggle-row");
    blinkRow.append(el("span", undefined, "Auto Blink Preview"));
    const blinkChk = document.createElement("input");
    blinkChk.type = "checkbox";
    blinkChk.checked = autoBlinkEnabled;
    blinkChk.addEventListener("change", () => {
      autoBlinkEnabled = blinkChk.checked;
    });
    blinkRow.append(blinkChk);
    controls.append(blinkRow);

    addSlider("Framing Scale", 0.45, 2.2, 0.02, framing.scale, (v) => `${v.toFixed(2)}x`, (v) => {
      framing.scale = v;
    });
    addSlider("Horizontal Offset", -0.6, 0.6, 0.02, framing.offsetX, (v) => v.toFixed(2), (v) => {
      framing.offsetX = v;
    });
    addSlider("Vertical Offset", -0.6, 0.6, 0.02, framing.offsetY, (v) => v.toFixed(2), (v) => {
      framing.offsetY = v;
    });
    addSlider("Rim Light", 0.4, 1.8, 0.05, framing.rimLight, (v) => v.toFixed(2), (v) => {
      framing.rimLight = v;
    });
    addSlider("Simulated Hour", 0, 23, 1, simulatedHour, (v) => `${Math.round(v)}:00`, (v) => {
      simulatedHour = Math.round(v);
    });
    addSlider("Simulated GPU Temp", 40, 90, 1, gpuTempC, (v) => `${Math.round(v)}°C`, (v) => {
      gpuTempC = Math.round(v);
    });
  }

  function renderPreviewFrame(dtSec: number): void {
    animSec += dtSec;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const light = lighting.step({ now: new Date(2026, 10, 23, simulatedHour, 15, 0) });
    const pose = stageBridge.step(dtSec);
    const parallax = computeWebcamParallaxOffset({ x: gazeX, y: gazeY });

    // Circadian stage backdrop with subtle rim-light gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    const skyR = Math.round(light.skyColor[0] * 38);
    const skyG = Math.round(light.skyColor[1] * 48);
    const skyB = Math.round(light.skyColor[2] * 78);
    bgGrad.addColorStop(0, `rgb(${skyR}, ${skyG}, ${skyB})`);
    bgGrad.addColorStop(1, "#070b14");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const autoBlinkPhase = animSec % 3.8;
    const blink =
      forceBlink || (autoBlinkEnabled && autoBlinkPhase > 3.62 && autoBlinkPhase < 3.78) ? 1 : 0;

    const driveState: Avatar2DDriveState = {
      mood: selectedMood,
      visemes: visemeWeightsForKey(selectedViseme),
      blink,
      gazeX,
      gazeY,
      parallax,
      cue: {
        eyebrowRaise: selectedMood === "surprised" ? 0.8 : selectedMood === "happy" ? 0.25 : 0,
        headTiltDeg: pose.hipsOffset[0] * 18,
        nodDrive: Math.max(0, Math.min(1, Math.abs(pose.hipsOffset[1]) * 4)),
        emphasis: selectedViseme === "closed" ? 0 : 0.45,
        postureEnergy: 1 + Math.sin(animSec * 1.8) * 0.08,
      },
    };

    const drawSize = Math.min(w, h) * 0.88 * framing.scale;
    const cx = w * 0.5 + framing.offsetX * 110 + pose.hipsOffset[0] * 60;
    const cy = h * 0.54 - framing.offsetY * 110 - pose.hipsOffset[1] * 60;

    // Subtle circadian rim aura behind the live rig
    const rimAlpha = Math.min(0.45, 0.16 * framing.rimLight);
    ctx.save();
    ctx.fillStyle = `rgba(${Math.round(light.sunColor[0] * 255)}, ${Math.round(light.sunColor[1] * 255)}, ${Math.round(light.sunColor[2] * 255)}, ${rimAlpha})`;
    ctx.beginPath();
    ctx.arc(cx, cy - drawSize * 0.04, drawSize * 0.36, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (previewRigLoaded) {
      previewRenderer.renderFrame(driveState);
      ctx.drawImage(
        rigOffscreen,
        cx - drawSize * 0.5,
        cy - drawSize * 0.5,
        drawSize,
        drawSize,
      );
    } else {
      // Headless / pre-image-decode fallback using Canvas2D procedural companion (never crude stick boxes).
      ctx.save();
      ctx.translate(cx - drawSize * 0.5, cy - drawSize * 0.5);
      drawProcedural2DCompanion(
        ctx as unknown as Canvas2DContextLike,
        drawSize,
        drawSize,
        driveState,
      );
      ctx.restore();
    }

    const timer = computeTimerRingProp({
      enabled: true,
      totalSec: 45,
      remainingSec: 45 - (animSec % 45),
    });
    const audio = computeAudioVisualizerProp({
      enabled: true,
      samples: Array.from(
        { length: 16 },
        (_, i) => Math.abs(Math.sin(animSec * 4 + i * 0.4)) * (selectedViseme === "closed" ? 0.22 : 0.65),
      ),
      barCount: 6,
    });
    const crystal = computeThermalCrystalProp({
      enabled: true,
      gpu: { tempC: gpuTempC, vramUsedMb: 9000, vramTotalMb: 20480, throttled: gpuTempC >= 82 },
    });
    if (audio.visible) {
      audio.bars.forEach((b, i) => {
        const bh = Math.max(4, b * 48);
        ctx.fillStyle = "#38bdf8";
        ctx.fillRect(w - 92 + i * 12, h - 20 - bh, 8, bh);
      });
    }
    readout.textContent =
      `Rig=${activeRigManifest.name} | Mood=${selectedMood} | Viseme=${selectedViseme} | ` +
      `Lighting=${light.period} | Timer=${timer.remainingSec}s | Crystal=${crystal.status} (${gpuTempC}°C)`;
  }

  function tick(nowMs: number): void {
    if (!isActive) {
      rafId = 0;
      return;
    }
    const dtSec = Math.min(0.1, Math.max(0.004, (nowMs - lastTick) / 1000));
    lastTick = nowMs;
    renderPreviewFrame(dtSec);
    rafId = requestAnimationFrame(tick);
  }

  renderControls();

  return {
    update(snap: AvatarStudioSnapshot): void {
      windowMode = snap.windowMode;
      lowPowerStage = snap.lowPowerStage;
      if (snap.framings[0]) framing = { ...snap.framings[0] };
      renderControls();
    },
    setActive(active: boolean): void {
      isActive = active;
      if (active && rafId === 0) {
        lastTick = performance.now();
        renderPreviewFrame(0.016);
        rafId = requestAnimationFrame(tick);
      } else if (!active && rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    inspectReport,
  };
}
