import {
  STAGE_LIGHTING_MOOD_LABELS,
  STAGE_LIGHTING_MOODS,
  type StageLightingMood,
} from "./stageLighting.ts";

/**
 * Hover-revealed Controls Island quick-toggle pills (`#controls-island`):
 * - Cortana Hologram Shader (`A-5`) toggle pill
 * - Stage Lighting Mood cycle pill (`Studio` / `Warm` / `Hologram` / `Focus`)
 * - Live Subtitles (`V-6b`) toggle pill
 *
 * Security, rendering & UX invariants:
 * - Strictly `document.createElement` + `textContent` (zero raw HTML string sinks).
 * - Click-Through Lock (`clickThrough === true`): pills are non-interactive and refuse clicks so
 *   hover controls never hijack pointer events during click-through pass-through mode.
 * - Anti-Cheat (`antiCheatActive === true`) & Hands-Off (`handsOff === true`): refuses enabling
 *   Live Subtitles while protected games or Hands-Off kill-switch are active (turning off stays allowed).
 * - 0-FPS Yield (`yieldedTo2D === true` or `suspended === true`): preserves suspended / 2D-yielded
 *   GPU state without ever waking WebGL; updates desired visual preference cleanly for resume.
 */

export { STAGE_LIGHTING_MOOD_LABELS, STAGE_LIGHTING_MOODS, type StageLightingMood };

export const CONTROLS_ISLAND_PILLS_ID = "controls-island-quick-pills";
export const CI_PILL_HOLOGRAM_ID = "ci-pill-hologram";
export const CI_PILL_LIGHTING_ID = "ci-pill-lighting";
export const CI_PILL_SUBTITLES_ID = "ci-pill-subtitles";

export interface ControlsIslandState {
  hologramShader: boolean;
  lightingMood: StageLightingMood;
  liveSubtitles: boolean;
  clickThrough: boolean;
  antiCheatActive: boolean;
  yieldedTo2D: boolean;
  suspended: boolean;
  handsOff: boolean;
}

export interface ControlsIslandOptions {
  initialState?: Partial<ControlsIslandState>;
  onToggleHologramShader?: (enabled: boolean, state: ControlsIslandState) => void;
  onChangeLightingMood?: (mood: StageLightingMood, state: ControlsIslandState) => void;
  onToggleLiveSubtitles?: (enabled: boolean, state: ControlsIslandState) => void;
}

export interface ControlsIslandController {
  getState(): ControlsIslandState;
  syncState(patch: Partial<ControlsIslandState>): ControlsIslandState;
  toggleHologramShader(): boolean;
  cycleLightingMood(step?: 1 | -1): StageLightingMood;
  setLightingMood(mood: StageLightingMood): StageLightingMood;
  toggleLiveSubtitles(): boolean;
  unmount(): void;
}

export function nextStageLightingMood(
  current: StageLightingMood,
  step: 1 | -1 = 1,
): StageLightingMood {
  const idx = STAGE_LIGHTING_MOODS.indexOf(current);
  const safeIdx = idx === -1 ? 0 : idx;
  const nextIdx = (safeIdx + step + STAGE_LIGHTING_MOODS.length) % STAGE_LIGHTING_MOODS.length;
  return STAGE_LIGHTING_MOODS[nextIdx] ?? "studio";
}

function makeButton(id: string, action: string, label: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = id;
  btn.className = "ci-pill";
  btn.dataset["ciAction"] = action;
  btn.textContent = label;
  return btn;
}

export function mountControlsIslandQuickPills(
  container: HTMLElement,
  options: ControlsIslandOptions = {},
): ControlsIslandController {
  let state: ControlsIslandState = {
    hologramShader: options.initialState?.hologramShader === true,
    lightingMood: options.initialState?.lightingMood ?? "studio",
    liveSubtitles: options.initialState?.liveSubtitles === true,
    clickThrough: options.initialState?.clickThrough === true,
    antiCheatActive: options.initialState?.antiCheatActive === true,
    yieldedTo2D: options.initialState?.yieldedTo2D === true,
    suspended: options.initialState?.suspended === true,
    handsOff: options.initialState?.handsOff === true,
  };

  // Replace any previously mounted quick-pills row on the same container cleanly.
  const existing = container.querySelector<HTMLElement>(`[data-controls-island-pills="1"]`);
  existing?.remove();

  const row = document.createElement("div");
  row.id = CONTROLS_ISLAND_PILLS_ID;
  row.className = "controls-island-pills";
  row.dataset["controlsIslandPills"] = "1";
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Stage visual and caption quick toggles");

  const hologramBtn = makeButton(CI_PILL_HOLOGRAM_ID, "hologram-shader", "Hologram");
  const lightingBtn = makeButton(CI_PILL_LIGHTING_ID, "lighting-mood", "Light: Studio");
  const subtitlesBtn = makeButton(CI_PILL_SUBTITLES_ID, "live-subtitles", "Subtitles");

  row.append(hologramBtn, lightingBtn, subtitlesBtn);
  container.append(row);

  const isGpuPaused = (): boolean => state.yieldedTo2D || state.suspended;

  const render = (): void => {
    const gpuPaused = isGpuPaused();
    row.dataset["clickThrough"] = String(state.clickThrough);
    row.dataset["antiCheat"] = String(state.antiCheatActive);
    row.dataset["yielded"] = String(gpuPaused);
    row.dataset["handsOff"] = String(state.handsOff);

    // 1. Cortana Hologram Shader (A-5)
    hologramBtn.setAttribute("aria-pressed", String(state.hologramShader));
    hologramBtn.dataset["active"] = String(state.hologramShader);
    hologramBtn.disabled = state.clickThrough;
    hologramBtn.textContent = state.hologramShader ? "Hologram: On" : "Hologram";
    hologramBtn.title = state.clickThrough
      ? "Click-Through Lock active"
      : gpuPaused
        ? `Cortana Hologram Shader (${state.hologramShader ? "queued On" : "Off"} — 0-FPS / 2D yield preserved)`
        : `Toggle Cortana Hologram Shader (${state.hologramShader ? "On" : "Off"})`;
    hologramBtn.setAttribute("aria-label", hologramBtn.title);

    // 2. Stage Lighting Mood (Studio / Warm / Hologram / Focus)
    const moodLabel = STAGE_LIGHTING_MOOD_LABELS[state.lightingMood];
    lightingBtn.dataset["lightingMood"] = state.lightingMood;
    lightingBtn.disabled = state.clickThrough;
    lightingBtn.textContent = `Light: ${moodLabel}`;
    lightingBtn.title = state.clickThrough
      ? "Click-Through Lock active"
      : gpuPaused
        ? `Stage Lighting Mood: ${moodLabel} (0-FPS / 2D yield preserved; click to cycle)`
        : `Stage Lighting Mood: ${moodLabel} (click or Arrow keys to cycle Studio / Warm / Hologram / Focus)`;
    lightingBtn.setAttribute("aria-label", lightingBtn.title);

    // 3. Live Subtitles (V-6b)
    const subtitlesBlockedOn =
      !state.liveSubtitles && (state.antiCheatActive || state.handsOff);
    subtitlesBtn.setAttribute("aria-pressed", String(state.liveSubtitles));
    subtitlesBtn.dataset["active"] = String(state.liveSubtitles);
    subtitlesBtn.dataset["blocked"] = String(subtitlesBlockedOn);
    subtitlesBtn.disabled = state.clickThrough;
    subtitlesBtn.textContent = state.liveSubtitles ? "Subtitles: On" : "Subtitles";
    if (state.clickThrough) {
      subtitlesBtn.title = "Click-Through Lock active";
    } else if (state.antiCheatActive && !state.liveSubtitles) {
      subtitlesBtn.title = "Live Subtitles paused during Anti-Cheat protected game";
    } else if (state.handsOff && !state.liveSubtitles) {
      subtitlesBtn.title = "Live Subtitles blocked while Hands-Off kill switch is active";
    } else {
      subtitlesBtn.title = `Toggle RAM-only Live Subtitles (${state.liveSubtitles ? "On" : "Off"})`;
    }
    subtitlesBtn.setAttribute("aria-label", subtitlesBtn.title);
  };

  const toggleHologramShader = (): boolean => {
    if (state.clickThrough) return state.hologramShader;
    state = { ...state, hologramShader: !state.hologramShader };
    render();
    options.onToggleHologramShader?.(state.hologramShader, { ...state });
    return state.hologramShader;
  };

  const setLightingMood = (mood: StageLightingMood): StageLightingMood => {
    if (state.clickThrough) return state.lightingMood;
    state = { ...state, lightingMood: mood };
    render();
    options.onChangeLightingMood?.(state.lightingMood, { ...state });
    return state.lightingMood;
  };

  const cycleLightingMood = (step: 1 | -1 = 1): StageLightingMood => {
    if (state.clickThrough) return state.lightingMood;
    return setLightingMood(nextStageLightingMood(state.lightingMood, step));
  };

  const toggleLiveSubtitles = (): boolean => {
    if (state.clickThrough) return state.liveSubtitles;
    const next = !state.liveSubtitles;
    // Fail closed: never activate overlay/audio capture while Anti-Cheat or Hands-Off is active.
    if (next && (state.antiCheatActive || state.handsOff)) {
      render();
      return state.liveSubtitles;
    }
    state = { ...state, liveSubtitles: next };
    render();
    options.onToggleLiveSubtitles?.(state.liveSubtitles, { ...state });
    return state.liveSubtitles;
  };

  hologramBtn.addEventListener("click", () => {
    toggleHologramShader();
  });

  lightingBtn.addEventListener("click", () => {
    cycleLightingMood(1);
  });

  lightingBtn.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      cycleLightingMood(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      cycleLightingMood(-1);
    }
  });

  subtitlesBtn.addEventListener("click", () => {
    toggleLiveSubtitles();
  });

  render();

  return {
    getState: () => ({ ...state }),
    syncState: (patch: Partial<ControlsIslandState>) => {
      state = { ...state, ...patch };
      render();
      return { ...state };
    },
    toggleHologramShader,
    cycleLightingMood,
    setLightingMood,
    toggleLiveSubtitles,
    unmount: () => {
      row.remove();
    },
  };
}
