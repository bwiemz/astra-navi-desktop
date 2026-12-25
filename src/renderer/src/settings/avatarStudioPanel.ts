import {
  applyAvatarStudioMappingOverrides,
  autoMapAvatarDescriptor,
} from "../../../core/avatarStudioMapper.ts";
import {
  AVATAR_STUDIO_EMOTES,
  AVATAR_STUDIO_EXPRESSIONS,
  AVATAR_STUDIO_VISEMES,
  AVATAR_STUDIO_VRAM_TIERS,
  DEFAULT_AVATAR_STUDIO_CORTANA_PRESET,
  type AvatarStudioAutoMapResult,
  type AvatarStudioCortanaPreset,
  type AvatarStudioEmote,
  type AvatarStudioExportRequest,
  type AvatarStudioExportResultView,
  type AvatarStudioExpression,
  type AvatarStudioMappingOverrides,
  type AvatarStudioMode,
  type AvatarStudioViseme,
} from "../../../shared/avatarStudioIpc.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  AvatarStudioViewport as AvatarStudioViewportInstance,
  AvatarStudioViewportOptions,
  AvatarStudioViewportSnapshot,
  StageContextYieldHook,
} from "../avatarStudio/studioViewport.ts";
import {
  createInlineSvg2DAssetLoader,
  getBundledSample2DRig,
} from "../bundled2dRig.ts";

/**
 * Phase 6 (`EM-9`): Creator-Grade 3D/2D Avatar Studio & 1-Click Data-Only MIT `.anpack`
 * Workbench UI Panel (`#avatar-studio-root` inside `#sec-character` on the Companion tab).
 *
 * Security, VRAM & Open-Core Invariants:
 * - Strictly DOM-safe: `document.createElement` + `textContent` ONLY — ZERO raw HTML sinks.
 * - Free for everyone (MIT): no paywall or edition gate.
 * - Single-Context VRAM Invariant (§3A): Opening Studio acquires `stageContextYield` so the
 *   main Stage yields its 3D WebGL/WebGPU context BEFORE Studio creates its 3D canvas, and
 *   closing/unmounting/errors ALWAYS restore main Stage 3D!
 */

const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface AvatarStudioDraft {
  mode: AvatarStudioMode;
  sourcePath: string;
  outDir: string;
  id: string;
  name: string;
  author: string;
  license: string;
  description: string;
  activeExpression: AvatarStudioExpression;
  activeViseme: AvatarStudioViseme | "closed";
  activeEmote: AvatarStudioEmote | null;
  cortanaHologram: AvatarStudioCortanaPreset;
  outfitToggles: Record<string, boolean>;
  overrides: AvatarStudioMappingOverrides;
  useBundledSample2dRig: boolean;
}

export interface AvatarStudioDraftCheck {
  ok: boolean;
  errors: string[];
  message: string;
}

export function validateAvatarStudioExportDraft(draft: AvatarStudioDraft): AvatarStudioDraftCheck {
  const errors: string[] = [];
  if (!draft.outDir.trim()) {
    errors.push("Enter a local output folder path outside Astra's data folder.");
  }
  if (!SAFE_PACK_ID_RE.test(draft.id.trim())) {
    errors.push("Pack ID must use lowercase letters, digits, hyphens, or underscores (1–64 chars).");
  }
  if (!draft.name.trim() || draft.name.trim().length > 64) {
    errors.push("Pack display name must be 1–64 characters.");
  }
  if (!draft.author.trim() || draft.author.trim().length > 64) {
    errors.push("Author name must be 1–64 characters.");
  }
  if (draft.mode === "3d" && !draft.sourcePath.trim()) {
    errors.push("Select or enter a local .vrm, .pmx, or .glb source model path for 3D export.");
  }
  return {
    ok: errors.length === 0,
    errors,
    message:
      errors.length === 0
        ? `Ready to export MIT data-only ${draft.mode.toUpperCase()} .anpack "${draft.id.trim()}" (zero .svg, zero code).`
        : errors[0] ?? "Avatar Studio export draft is incomplete.",
  };
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export interface AvatarStudioPanelOptions {
  /** Optional custom `StageContextYieldHook` override (defaults to `bridge.avatarStudio.setStageContextYield`). */
  stageContextYield?: StageContextYieldHook;
  /** Optional custom Babylon engine factory passed to `AvatarStudioViewport` (useful in headless tests). */
  createEngine?: AvatarStudioViewportOptions["createEngine"];
  /** Optional custom 2D canvas context for headless unit tests. */
  ctx2d?: AvatarStudioViewportOptions["ctx2d"];
}

export interface AvatarStudioPanelHandle {
  openStudio(mode?: AvatarStudioMode): Promise<AvatarStudioViewportSnapshot>;
  closeStudio(reason?: string): Promise<AvatarStudioViewportSnapshot>;
  setMode(mode: AvatarStudioMode): Promise<AvatarStudioViewportSnapshot>;
  getDraft(): AvatarStudioDraft;
  getMapping(): AvatarStudioAutoMapResult;
  getViewportSnapshot(): AvatarStudioViewportSnapshot;
  getStatusText(): string;
  unmount(): Promise<void>;
}

function defaultInitialMapping(): AvatarStudioAutoMapResult {
  return autoMapAvatarDescriptor({
    format: "vrm",
    name: "Astra Preview Mannequin",
    boneNames: [
      "hips",
      "spine",
      "chest",
      "neck",
      "head",
      "leftEye",
      "rightEye",
      "leftUpperArm",
      "leftLowerArm",
      "rightUpperArm",
      "rightLowerArm",
    ],
    morphNames: [
      "aa",
      "ih",
      "ou",
      "ee",
      "oh",
      "eyeBlinkLeft",
      "eyeBlinkRight",
      "happy",
      "surprised",
      "sad",
      "angry",
      "neutral",
    ],
    meshNames: ["Body_Mesh", "Jacket_Mesh", "Head_Mesh", "Halo_Mesh"],
    materialNames: ["Outfit_Body", "Outfit_Jacket", "Accessory_Halo"],
    triangleCount: 18_400,
    textureMemoryMb: 32,
    springChainCount: 4,
  });
}

/**
 * Mounts the live interactive 3D/2D Avatar Studio & 1-Click Data-Only `.anpack` Workbench
 * inside `container` (typically `#avatar-studio-root` in `#sec-character`).
 */
export function mountAvatarStudioPanel(
  container: HTMLElement,
  bridge: Pick<SettingsBridge, "avatarStudio">,
  options: AvatarStudioPanelOptions = {},
): AvatarStudioPanelHandle {
  for (const existing of [...container.querySelectorAll("[data-p6-avatar-studio-panel]")]) {
    existing.remove();
  }

  let currentMode: AvatarStudioMode = "3d";
  let currentMapping: AvatarStudioAutoMapResult = defaultInitialMapping();
  let overrides: AvatarStudioMappingOverrides = {
    bones: {},
    arkit52: {},
    visemes: {},
    expressions: {},
  };
  let useBundledSample2dRig = true;

  const root = makeEl("div", "cc-phase1-card avatar-studio-card");
  root.setAttribute("data-p6-avatar-studio-panel", "true");
  root.id = "avatar-studio-workbench";

  const header = makeEl("div", "avatar-studio-header");
  const title = makeEl("h3", "cc-phase1-title", "Avatar Studio & 1-Click .anpack Workbench (MIT Free)");
  const yieldBadge = makeEl(
    "span",
    "mcp-badge mcp-badge-off",
    "Studio Standby · Main Stage 3D Active",
  );
  yieldBadge.id = "avatar-studio-yield-badge";
  header.append(title, yieldBadge);

  const note = makeEl(
    "p",
    "cc-phase1-note",
    "Inspect .vrm / .pmx / .glb / 2D rig.json, customize expressions, outfits, Cortana hologram presets, emotes & ARKit-52 mappings, and export 100% MIT data-only .anpack bundles (raster .png/.webp only, zero .svg, zero code). Opening 3D Studio automatically yields the main Stage 3D context.",
  );

  // --- Studio Lifecycle & Mode Controls ---
  const toolbar = makeEl("div", "cc-phase1-actions avatar-studio-toolbar");
  const openBtn = makeEl("button", undefined, "Open Live Studio Preview");
  openBtn.type = "button";
  openBtn.id = "avatar-studio-open-btn";
  const closeBtn = makeEl("button", "quiet", "Close Studio & Restore Stage 3D");
  closeBtn.type = "button";
  closeBtn.id = "avatar-studio-close-btn";
  closeBtn.disabled = true;

  const modeSelect = makeEl("select");
  modeSelect.id = "avatar-studio-mode-select";
  modeSelect.setAttribute("aria-label", "Avatar Studio preview mode");
  const opt3d = makeEl("option", undefined, "3D Avatar (.vrm / .pmx / .glb)");
  opt3d.value = "3d";
  const opt2d = makeEl("option", undefined, "2D Layered Rig (rig.json -> .png)");
  opt2d.value = "2d";
  modeSelect.append(opt3d, opt2d);

  const loadSample2dBtn = makeEl("button", "quiet", "Load Bundled MIT 2D Rig");
  loadSample2dBtn.type = "button";
  loadSample2dBtn.id = "avatar-studio-load-sample-2d";

  toolbar.append(openBtn, closeBtn, modeSelect, loadSample2dBtn);

  // --- Dual 3D/2D Viewport Canvases ---
  const viewportWrap = makeEl("div", "avatar-studio-viewport-wrap");
  viewportWrap.id = "avatar-studio-viewport-wrap";
  const canvas3d = makeEl("canvas", "avatar-studio-canvas");
  canvas3d.id = "avatar-studio-canvas-3d";
  canvas3d.width = 360;
  canvas3d.height = 360;
  canvas3d.hidden = true;
  const canvas2d = makeEl("canvas", "avatar-studio-canvas");
  canvas2d.id = "avatar-studio-canvas-2d";
  canvas2d.width = 360;
  canvas2d.height = 360;
  canvas2d.hidden = true;
  viewportWrap.append(canvas3d, canvas2d);

  const stageYieldHook: StageContextYieldHook = options.stageContextYield ?? {
    acquire: async (sessionId, reason) => {
      if (bridge.avatarStudio?.setStageContextYield) {
        await bridge.avatarStudio.setStageContextYield({ active: true, sessionId, reason });
      }
    },
    release: async (sessionId, reason) => {
      if (bridge.avatarStudio?.setStageContextYield) {
        await bridge.avatarStudio.setStageContextYield({ active: false, sessionId, reason });
      }
    },
  };

  const statusLine = makeEl(
    "p",
    "cc-phase1-status",
    "Avatar Studio ready (MIT Community Free). Open preview or inspect a local avatar.",
  );
  statusLine.id = "avatar-studio-status";
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  let viewport: AvatarStudioViewportInstance | null = null;
  let viewportPromise: Promise<AvatarStudioViewportInstance> | null = null;
  const idleViewportSnapshot = (): AvatarStudioViewportSnapshot => ({
    open: false,
    mode: currentMode,
    webglActive: false,
    stageYieldHeld: false,
    sessionId: "avatar-studio-idle",
    loadedAssetName: "",
    activeExpression: "neutral",
    activeViseme: "closed",
    activeEmote: null,
    cortanaHologram: { ...DEFAULT_AVATAR_STUDIO_CORTANA_PRESET },
    outfitToggles: {},
    disposed: false,
  });
  const getViewportSnapshotNow = (): AvatarStudioViewportSnapshot =>
    viewport ? viewport.getSnapshot() : idleViewportSnapshot();
  const ensureViewport = async (): Promise<AvatarStudioViewportInstance> => {
    if (viewport) return viewport;
    if (!viewportPromise) {
      viewportPromise = import("../avatarStudio/studioViewport.ts").then(({ AvatarStudioViewport }) => {
        const instance = new AvatarStudioViewport({
          canvas3d,
          canvas2d,
          stageContextYield: stageYieldHook,
          createEngine: options.createEngine,
          ctx2d: options.ctx2d,
          onError: (err) => {
            statusLine.textContent = `Studio viewport error (Main Stage 3D restored): ${err.message}`;
            syncYieldBadge();
          },
        });
        viewport = instance;
        return instance;
      });
    }
    return viewportPromise;
  };

  const syncYieldBadge = (): void => {
    const snap = getViewportSnapshotNow();
    openBtn.disabled = snap.open;
    closeBtn.disabled = !snap.open;
    if (snap.stageYieldHeld) {
      yieldBadge.textContent = "Main Stage 3D Yielded · Single-Context VRAM Safe";
      yieldBadge.className = "mcp-badge mcp-badge-ok";
    } else if (snap.open && snap.mode === "2d") {
      yieldBadge.textContent = "2D Studio Active · Zero Extra 3D Contexts";
      yieldBadge.className = "mcp-badge mcp-badge-ok";
    } else {
      yieldBadge.textContent = "Studio Standby · Main Stage 3D Active";
      yieldBadge.className = "mcp-badge mcp-badge-off";
    }
  };

  // --- Source Path Inspector Row ---
  const inspectRow = makeEl("div", "cc-phase1-actions avatar-studio-inspect-row");
  const sourceInput = makeEl("input");
  sourceInput.type = "text";
  sourceInput.id = "avatar-studio-source-path";
  sourceInput.setAttribute("aria-label", "Avatar file to look at");
  sourceInput.placeholder = "/path/to/avatar.vrm | .pmx | .glb | rig.json";
  sourceInput.autocomplete = "off";
  const inspectBtn = makeEl("button", "quiet", "Inspect & Auto-Map");
  inspectBtn.type = "button";
  inspectBtn.id = "avatar-studio-inspect-btn";
  sourceInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      inspectBtn.click();
    }
  });
  inspectRow.append(sourceInput, inspectBtn);

  // --- VRAM & Triangle Tier Diagnostics ---
  const diagnosticsBox = makeEl("div", "avatar-studio-diagnostics");
  diagnosticsBox.id = "avatar-studio-diagnostics";
  const diagnosticsSummary = makeEl("p", "cc-phase1-status");
  diagnosticsSummary.id = "avatar-studio-vram-summary";
  const tierBadgesRow = makeEl("div", "cc-phase1-actions avatar-studio-tier-badges");
  tierBadgesRow.id = "avatar-studio-tier-badges";
  diagnosticsBox.append(diagnosticsSummary, tierBadgesRow);

  // --- Expressions & Visemes Editor ---
  const exprSection = makeEl("div", "avatar-studio-section");
  const exprHeading = makeEl("h4", "avatar-studio-subheading", "Expressions & Visemes");
  const exprRow = makeEl("div", "cc-phase1-actions");
  exprRow.id = "avatar-studio-expression-buttons";
  for (const expr of AVATAR_STUDIO_EXPRESSIONS) {
    const btn = makeEl("button", "quiet", expr);
    btn.type = "button";
    btn.id = `avatar-studio-expr-${expr}`;
    btn.dataset["expression"] = expr;
    btn.addEventListener("click", () => {
      viewport?.setExpression(expr, 1);
      statusLine.textContent = `Previewing expression "${expr}".`;
    });
    exprRow.append(btn);
  }
  const visemeRow = makeEl("div", "cc-phase1-actions");
  visemeRow.id = "avatar-studio-viseme-buttons";
  for (const vis of ["closed", ...AVATAR_STUDIO_VISEMES] as const) {
    const btn = makeEl("button", "quiet", vis === "closed" ? "mouth:closed" : `viseme:${vis}`);
    btn.type = "button";
    btn.id = `avatar-studio-viseme-${vis}`;
    btn.addEventListener("click", () => {
      viewport?.setViseme(vis, 1);
      statusLine.textContent = `Previewing mouth viseme "${vis}".`;
    });
    visemeRow.append(btn);
  }
  exprSection.append(exprHeading, exprRow, visemeRow);

  // --- Emote Trigger Preview ---
  const emoteSection = makeEl("div", "avatar-studio-section");
  const emoteHeading = makeEl("h4", "avatar-studio-subheading", "Emote Preview Triggers");
  const emoteRow = makeEl("div", "cc-phase1-actions");
  emoteRow.id = "avatar-studio-emote-buttons";
  for (const emote of AVATAR_STUDIO_EMOTES) {
    const btn = makeEl("button", "quiet", emote);
    btn.type = "button";
    btn.id = `avatar-studio-emote-${emote}`;
    btn.addEventListener("click", () => {
      viewport?.triggerEmote(emote);
      statusLine.textContent = `Triggered emote preview "${emote}".`;
    });
    emoteRow.append(btn);
  }
  emoteSection.append(emoteHeading, emoteRow);

  // --- Outfit Mesh / Material / Layer Toggles ---
  const outfitSection = makeEl("div", "avatar-studio-section");
  const outfitHeading = makeEl("h4", "avatar-studio-subheading", "Outfit Meshes / Materials / Layers");
  const outfitList = makeEl("div", "cc-phase1-toggles");
  outfitList.id = "avatar-studio-outfit-list";
  outfitSection.append(outfitHeading, outfitList);

  // --- Cortana Hologram Preset Editor ---
  const holoSection = makeEl("div", "avatar-studio-section");
  const holoHeading = makeEl("h4", "avatar-studio-subheading", "Cortana Hologram Preset");
  const holoControls = makeEl("div", "cc-phase1-toggles");

  const makeCheck = (id: string, labelText: string, checked: boolean): HTMLInputElement => {
    const label = makeEl("label", "cc-phase1-toggle");
    const box = makeEl("input");
    box.type = "checkbox";
    box.id = id;
    box.checked = checked;
    label.append(box, makeEl("span", undefined, labelText));
    holoControls.append(label);
    return box;
  };

  const holoEnabledBox = makeCheck(
    "avatar-studio-holo-enabled",
    "Enable Cortana Hologram Shader",
    DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.enabled,
  );
  const holoPedestalBox = makeCheck(
    "avatar-studio-holo-pedestal",
    "Project Holographic Foot-Ring Pedestal",
    DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.showFootRing,
  );
  const holoMotesBox = makeCheck(
    "avatar-studio-holo-motes",
    "Show Rising Holographic Data-Motes (48)",
    DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.showDataMotes,
  );

  const tintLabel = makeEl("label", "cc-phase1-toggle");
  tintLabel.append(makeEl("span", undefined, "Hologram Tint Hex: "));
  const tintInput = makeEl("input");
  tintInput.type = "text";
  tintInput.id = "avatar-studio-holo-tint";
  tintInput.value = DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.tintHex;
  tintInput.autocomplete = "off";
  tintLabel.append(tintInput);

  const glowLabel = makeEl("label", "cc-phase1-toggle");
  glowLabel.append(makeEl("span", undefined, "Rim Glow Intensity: "));
  const glowInput = makeEl("input");
  glowInput.type = "range";
  glowInput.id = "avatar-studio-holo-glow";
  glowInput.min = "0.2";
  glowInput.max = "3.0";
  glowInput.step = "0.05";
  glowInput.value = String(DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.rimIntensity);
  glowLabel.append(glowInput);

  const scanlineLabel = makeEl("label", "cc-phase1-toggle");
  scanlineLabel.append(makeEl("span", undefined, "Scanline Density: "));
  const scanlineInput = makeEl("input");
  scanlineInput.type = "range";
  scanlineInput.id = "avatar-studio-holo-scanlines";
  scanlineInput.min = "8";
  scanlineInput.max = "180";
  scanlineInput.step = "2";
  scanlineInput.value = String(DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.scanlineDensity);
  scanlineLabel.append(scanlineInput);

  holoControls.append(tintLabel, glowLabel, scanlineLabel);
  holoSection.append(holoHeading, holoControls);

  const syncCortanaFromControls = (): void => {
    const tintCandidate = /^#[0-9a-fA-F]{6}$/.test(tintInput.value.trim())
      ? tintInput.value.trim().toLowerCase()
      : DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.tintHex;
    viewport?.setCortanaHologram({
      enabled: holoEnabledBox.checked,
      tintHex: tintCandidate,
      rimIntensity: Number(glowInput.value) || DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.rimIntensity,
      scanlineDensity:
        Number(scanlineInput.value) || DEFAULT_AVATAR_STUDIO_CORTANA_PRESET.scanlineDensity,
      showFootRing: holoPedestalBox.checked,
      showDataMotes: holoMotesBox.checked,
    });
  };
  for (const ctrl of [holoEnabledBox, holoPedestalBox, holoMotesBox, tintInput, glowInput, scanlineInput]) {
    ctrl.addEventListener("change", syncCortanaFromControls);
    ctrl.addEventListener("input", syncCortanaFromControls);
  }

  // --- Bone / Morph / ARKit-52 Auto-Mapping Overrides ---
  const mappingSection = makeEl("div", "avatar-studio-section");
  const mappingHeading = makeEl("h4", "avatar-studio-subheading", "Bone / Morph / ARKit-52 Auto-Mapping");
  const mappingSummary = makeEl("p", "cc-phase1-status");
  mappingSummary.id = "avatar-studio-mapping-summary";
  const mappingList = makeEl("div", "avatar-studio-mapping-list");
  mappingList.id = "avatar-studio-mapping-list";
  mappingSection.append(mappingHeading, mappingSummary, mappingList);

  // --- 1-Click Data-Only MIT .anpack Exporter ---
  const exportSection = makeEl("div", "avatar-studio-section");
  const exportHeading = makeEl("h4", "avatar-studio-subheading", "1-Click Data-Only MIT .anpack Export");
  const exportFields = makeEl("div", "cc-phase1-toggles");

  const makeExportField = (
    id: string,
    labelText: string,
    placeholder: string,
    initialValue = "",
  ): HTMLInputElement => {
    const label = makeEl("label", "cc-phase1-toggle");
    label.append(makeEl("span", undefined, labelText));
    const input = makeEl("input");
    input.type = "text";
    input.id = id;
    input.placeholder = placeholder;
    input.value = initialValue;
    input.autocomplete = "off";
    label.append(input);
    exportFields.append(label);
    return input;
  };

  const outDirInput = makeExportField(
    "avatar-studio-export-dir",
    "Output folder (outside dataDir): ",
    "/path/to/my-avatar.anpack",
  );
  const packIdInput = makeExportField(
    "avatar-studio-pack-id",
    "Pack ID: ",
    "astra-custom-avatar",
    "astra-custom-avatar",
  );
  const packNameInput = makeExportField(
    "avatar-studio-pack-name",
    "Display name: ",
    "Astra Custom Avatar",
    "Astra Custom Avatar",
  );
  const packAuthorInput = makeExportField(
    "avatar-studio-pack-author",
    "Author: ",
    "Community Creator",
    "Community Creator",
  );
  const packLicenseInput = makeExportField(
    "avatar-studio-pack-license",
    "License: ",
    "MIT",
    "MIT",
  );

  const exportActions = makeEl("div", "cc-phase1-actions");
  const exportBtn = makeEl("button", undefined, "Export Data-Only .anpack");
  exportBtn.type = "button";
  exportBtn.id = "avatar-studio-export-btn";
  for (const field of [outDirInput, packIdInput, packNameInput, packAuthorInput, packLicenseInput]) {
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        exportBtn.click();
      }
    });
  }
  const validateBtn = makeEl("button", "quiet", "Audit Exported .anpack");
  validateBtn.type = "button";
  validateBtn.id = "avatar-studio-validate-btn";
  exportActions.append(exportBtn, validateBtn);
  exportSection.append(exportHeading, exportFields, exportActions);

  // --- Dynamic DOM Renderers (Strictly textContent + createElement) ---
  const renderDiagnosticsAndMappings = (): void => {
    const b = currentMapping.budget;
    diagnosticsSummary.textContent =
      `${currentMapping.name} (${currentMapping.format.toUpperCase()}) · ${b.triangles.toLocaleString()} tris · ${b.bones} bones · ${b.textureMemoryMb.toFixed(1)} MB textures · ${b.springChains} spring chains · est. ${b.estimatedVramMb} MB VRAM (min tier: ${b.recommendedMinTier.toUpperCase()})`;

    tierBadgesRow.replaceChildren();
    for (const tier of AVATAR_STUDIO_VRAM_TIERS) {
      const t = b.tiers[tier];
      const badge = makeEl(
        "span",
        `mcp-badge ${t.status === "pass" ? "mcp-badge-ok" : "mcp-badge-off"}`,
        `${tier.toUpperCase()}: ${t.status}`,
      );
      badge.dataset["vramTier"] = tier;
      badge.dataset["budgetStatus"] = t.status;
      tierBadgesRow.append(badge);
    }

    mappingSummary.textContent =
      `Bones: ${Object.keys(currentMapping.bones).length} · ARKit-52: ${currentMapping.arkitCoverageCount}/52 (${currentMapping.arkitCoveragePct}%) · Visemes: ${currentMapping.visemeCoverageCount}/5 · Expressions: ${currentMapping.expressionCoverageCount}/8`;

    // Render key editable bone / ARKit-52 / viseme override rows
    mappingList.replaceChildren();
    const keySlots: Array<{
      category: "bones" | "arkit52" | "visemes";
      key: string;
      current: string;
    }> = [
      { category: "bones", key: "hips", current: currentMapping.bones["hips"]?.sourceName ?? "" },
      { category: "bones", key: "head", current: currentMapping.bones["head"]?.sourceName ?? "" },
      { category: "arkit52", key: "eyeBlinkLeft", current: currentMapping.arkit52["eyeBlinkLeft"]?.sourceName ?? "" },
      { category: "arkit52", key: "eyeBlinkRight", current: currentMapping.arkit52["eyeBlinkRight"]?.sourceName ?? "" },
      { category: "arkit52", key: "jawOpen", current: currentMapping.arkit52["jawOpen"]?.sourceName ?? "" },
      { category: "visemes", key: "aa", current: currentMapping.visemes.aa?.sourceName ?? "" },
      { category: "visemes", key: "oh", current: currentMapping.visemes.oh?.sourceName ?? "" },
    ];
    for (const slot of keySlots) {
      const row = makeEl("label", "cc-phase1-toggle avatar-studio-map-row");
      row.append(makeEl("span", undefined, `${slot.category}.${slot.key}: `));
      const inp = makeEl("input");
      inp.type = "text";
      inp.id = `avatar-studio-map-${slot.category}-${slot.key}`;
      inp.value = slot.current;
      inp.placeholder = "unmapped";
      inp.autocomplete = "off";
      inp.addEventListener("change", () => {
        const val = inp.value.trim();
        if (slot.category === "bones") {
          overrides = {
            ...overrides,
            bones: { ...(overrides.bones ?? {}), [slot.key]: val || null },
          };
        } else if (slot.category === "arkit52") {
          overrides = {
            ...overrides,
            arkit52: { ...(overrides.arkit52 ?? {}), [slot.key]: val || null },
          };
        } else {
          overrides = {
            ...overrides,
            visemes: { ...(overrides.visemes ?? {}), [slot.key]: val || null },
          };
        }
        currentMapping = applyAvatarStudioMappingOverrides(currentMapping, overrides);
        renderDiagnosticsAndMappings();
      });
      row.append(inp);
      mappingList.append(row);
    }

    // Render outfit / layer toggles
    outfitList.replaceChildren();
    const targets =
      currentMapping.outfitTargets.length > 0
        ? currentMapping.outfitTargets
        : Object.keys(getViewportSnapshotNow().outfitToggles);
    if (targets.length === 0) {
      outfitList.append(makeEl("span", "cc-phase1-note", "No toggleable outfit meshes/layers detected."));
    } else {
      const currentToggles = getViewportSnapshotNow().outfitToggles;
      for (const target of targets.slice(0, 24)) {
        const label = makeEl("label", "cc-phase1-toggle");
        const box = makeEl("input");
        box.type = "checkbox";
        box.checked = currentToggles[target] ?? true;
        box.dataset["outfitTarget"] = target;
        box.addEventListener("change", () => {
          viewport?.setOutfitToggle(target, box.checked);
          statusLine.textContent = `Outfit "${target}" ${box.checked ? "shown" : "hidden"}.`;
        });
        label.append(box, makeEl("span", undefined, target));
        outfitList.append(label);
      }
    }
  };

  // --- Event Handlers ---
  const openStudio = async (mode: AvatarStudioMode = currentMode): Promise<AvatarStudioViewportSnapshot> => {
    currentMode = mode;
    modeSelect.value = mode;
    const vp = await ensureViewport();
    const snap = await vp.open(mode);
    syncYieldBadge();
    renderDiagnosticsAndMappings();
    statusLine.textContent =
      mode === "3d"
        ? "Avatar Studio 3D live preview active (Main Stage 3D context yielded)."
        : "Avatar Studio 2D layered preview active.";
    return snap;
  };

  const closeStudio = async (reason = "avatar-studio-user-close"): Promise<AvatarStudioViewportSnapshot> => {
    const snap = viewport ? await viewport.close(reason) : idleViewportSnapshot();
    syncYieldBadge();
    statusLine.textContent = "Avatar Studio closed — Main Stage 3D context restored.";
    return snap;
  };

  const setMode = async (mode: AvatarStudioMode): Promise<AvatarStudioViewportSnapshot> => {
    currentMode = mode;
    modeSelect.value = mode;
    const vp = await ensureViewport();
    const snap = await vp.setMode(mode);
    syncYieldBadge();
    renderDiagnosticsAndMappings();
    return snap;
  };

  openBtn.addEventListener("click", () => {
    openBtn.disabled = true;
    void openStudio(currentMode)
      .catch((err: unknown) => {
        statusLine.textContent = `Could not open Avatar Studio: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        openBtn.disabled = false;
      });
  });

  closeBtn.addEventListener("click", () => {
    closeBtn.disabled = true;
    void closeStudio("avatar-studio-close-btn")
      .catch((err: unknown) => {
        statusLine.textContent = `Could not close Avatar Studio: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        closeBtn.disabled = false;
      });
  });

  modeSelect.addEventListener("change", () => {
    const prevMode = currentMode;
    const nextMode: AvatarStudioMode = modeSelect.value === "2d" ? "2d" : "3d";
    modeSelect.disabled = true;
    void setMode(nextMode)
      .catch((err: unknown) => {
        currentMode = prevMode;
        modeSelect.value = prevMode;
        statusLine.textContent = `Could not switch mode: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        modeSelect.disabled = false;
      });
  });

  loadSample2dBtn.addEventListener("click", () => {
    const bundledSample = getBundledSample2DRig();
    const bundledRig = bundledSample.canonicalManifest;
    useBundledSample2dRig = true;
    currentMode = "2d";
    modeSelect.value = "2d";
    currentMapping = autoMapAvatarDescriptor({
      format: "rig2d",
      rig2dManifest: bundledRig,
      rig2dSource: "bundled-internal",
      overrides,
    });
    renderDiagnosticsAndMappings();
    loadSample2dBtn.disabled = true;
    void ensureViewport()
      .then((vp) => vp.load2dRig(bundledRig, createInlineSvg2DAssetLoader(bundledSample.svgByRelPath)))
      .then(() => {
        syncYieldBadge();
        statusLine.textContent =
          "Loaded bundled MIT 2D sample rig. Exporting will rasterize every layer to .png (zero .svg).";
      })
      .catch((err: unknown) => {
        statusLine.textContent = `Could not load bundled 2D rig: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        loadSample2dBtn.disabled = false;
      });
  });

  inspectBtn.addEventListener("click", () => {
    const filePath = sourceInput.value.trim();
    if (!filePath) {
      statusLine.textContent = "Enter a local .vrm, .pmx, .glb, or rig.json path to inspect.";
      return;
    }
    if (!bridge.avatarStudio?.inspectSource) {
      statusLine.textContent = "Avatar Studio inspect IPC is unavailable in this session.";
      return;
    }
    inspectBtn.disabled = true;
    statusLine.textContent = "Inspecting avatar bones, ARKit-52 morphs & VRAM budget…";
    void bridge.avatarStudio
      .inspectSource({ filePath, overrides })
      .then((res) => {
        currentMapping = res;
        currentMode = res.mode;
        modeSelect.value = res.mode;
        if (res.mode === "2d") useBundledSample2dRig = false;
        renderDiagnosticsAndMappings();
        statusLine.textContent = res.ok
          ? `Mapped "${res.name}" (${res.format.toUpperCase()}): ARKit-52 ${res.arkitCoverageCount}/52, visemes ${res.visemeCoverageCount}/5.`
          : `Inspection failed: ${res.errors[0] ?? "invalid avatar source"}`;
      })
      .catch((err: unknown) => {
        statusLine.textContent = `Inspection error: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        inspectBtn.disabled = false;
      });
  });

  const getDraft = (): AvatarStudioDraft => {
    const snap = getViewportSnapshotNow();
    return {
      mode: currentMode,
      sourcePath: sourceInput.value,
      outDir: outDirInput.value,
      id: packIdInput.value,
      name: packNameInput.value,
      author: packAuthorInput.value,
      license: packLicenseInput.value.trim() || "MIT",
      description: "",
      activeExpression: snap.activeExpression,
      activeViseme: snap.activeViseme,
      activeEmote: snap.activeEmote,
      cortanaHologram: snap.cortanaHologram,
      outfitToggles: snap.outfitToggles,
      overrides,
      useBundledSample2dRig,
    };
  };

  const renderExportResult = (res: AvatarStudioExportResultView): void => {
    if (res.ok) {
      statusLine.textContent = res.message;
      return;
    }
    const detail = res.violations.length > 0 ? ` — ${res.violations[0]}` : "";
    statusLine.textContent = `Blocked: ${res.message}${detail}`;
  };

  exportBtn.addEventListener("click", () => {
    const draft = getDraft();
    const check = validateAvatarStudioExportDraft(draft);
    if (!check.ok) {
      statusLine.textContent = `Export blocked: ${check.message}`;
      return;
    }
    if (!bridge.avatarStudio?.exportAnpack) {
      statusLine.textContent = "Avatar Studio export IPC is unavailable in this session.";
      return;
    }
    exportBtn.disabled = true;
    statusLine.textContent = "Exporting data-only MIT .anpack…";
    const req: AvatarStudioExportRequest = {
      outDir: draft.outDir.trim(),
      mode: draft.mode,
      id: draft.id.trim(),
      name: draft.name.trim(),
      author: draft.author.trim(),
      license: draft.license,
      ...(draft.mode === "3d" ? { sourceModelPath: draft.sourcePath.trim() } : {}),
      ...(draft.mode === "2d" && draft.useBundledSample2dRig ? { useBundledSample2dRig: true } : {}),
      ...(draft.mode === "2d" && !draft.useBundledSample2dRig && currentMapping.rig2dManifest
        ? { rig2dManifest: currentMapping.rig2dManifest }
        : {}),
      mapping: {
        bones: Object.fromEntries(
          Object.entries(currentMapping.bones).map(([k, v]) => [k, v.sourceName]),
        ),
        arkit52: Object.fromEntries(
          Object.entries(currentMapping.arkit52).map(([k, v]) => [k, v.sourceName]),
        ),
        visemes: Object.fromEntries(
          Object.entries(currentMapping.visemes).flatMap(([k, v]) =>
            v ? [[k, v.sourceName]] : [],
          ),
        ),
        expressions: Object.fromEntries(
          Object.entries(currentMapping.expressions).flatMap(([k, v]) =>
            v ? [[k, v.sourceName]] : [],
          ),
        ),
      },
      outfitToggles: draft.outfitToggles,
      cortanaHologram: draft.cortanaHologram,
      defaultExpression: draft.activeExpression,
      emotePresets: [...AVATAR_STUDIO_EMOTES],
    };
    void bridge.avatarStudio
      .exportAnpack(req)
      .then(renderExportResult)
      .catch((err: unknown) => {
        statusLine.textContent = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        exportBtn.disabled = false;
      });
  });

  validateBtn.addEventListener("click", () => {
    const outDir = outDirInput.value.trim();
    if (!outDir) {
      statusLine.textContent = "Enter an .anpack folder path before auditing.";
      return;
    }
    if (!bridge.avatarStudio?.validateAnpack) {
      statusLine.textContent = "Avatar Studio validator IPC is unavailable in this session.";
      return;
    }
    validateBtn.disabled = true;
    statusLine.textContent = "Auditing Avatar Studio .anpack folder…";
    void bridge.avatarStudio
      .validateAnpack(outDir)
      .then(renderExportResult)
      .catch((err: unknown) => {
        statusLine.textContent = `Audit failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        validateBtn.disabled = false;
      });
  });

  root.append(
    header,
    note,
    toolbar,
    viewportWrap,
    inspectRow,
    diagnosticsBox,
    exprSection,
    emoteSection,
    outfitSection,
    holoSection,
    mappingSection,
    exportSection,
    statusLine,
  );
  container.append(root);
  renderDiagnosticsAndMappings();
  syncYieldBadge();

  return {
    openStudio,
    closeStudio,
    setMode,
    getDraft,
    getMapping: () => currentMapping,
    getViewportSnapshot: getViewportSnapshotNow,
    getStatusText: () => statusLine.textContent ?? "",
    unmount: async () => {
      await viewport?.dispose();
      root.remove();
    },
  };
}
