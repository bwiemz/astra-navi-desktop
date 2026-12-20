# Stage Fixed Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Linux, her stage page keeps one fixed size and the stage window shows a moving crop of it,
so no frame ever shows her body shifted or cut off when the window changes size.

**Architecture:** A pure `src/shared/stageCrop.ts` says which part of a 760x1210 page a window of a given
size shows, with her body always at the window's bottom-right (or top-right). `src/main/stageWindow.ts`
builds the stage either as a `BaseWindow` + fixed-size `WebContentsView` (crop, Linux) or as today's
`BrowserWindow` (fill: Windows, macOS, solid-docked), behind one `StageWindow` shape; `index.ts` sets the
window size and the view offset in the same task and tells the page. The renderer lays everything out
inside a `.window-box` that matches the crop.

**Tech Stack:** Electron 45.4.1 (Chromium 156), strict TypeScript, Vitest, happy-dom renderer harness.

**Spec:** `docs/superpowers/specs/2026-12-13-stage-fixed-page-design.md` (read it first; it carries the
measured cause, the decisions and the reasons).

## Global Constraints

- Page `STAGE_PAGE = { width: 760, height: 1210 }`; body `STAGE_BODY = { x: 480, y: 390, width: 280, height: 430 }`.
- `cropFor(size, drawn)`: `x = 760 - size.width`; `y = drawn === "top" ? 390 : 820 - size.height`; size clamped to 280..760 × 430..820 (non-finite → 280x430).
- Crop mode only when `process.platform === "linux"` and the stage is not solid-docked (Brandon). Windows, macOS and solid-docked keep today's `BrowserWindow` unchanged (Brandon).
- The crop follows the side her body is **drawn** on (`data-balloon-below`), never the corner the window keeps (`anchor`).
- Window size and view bounds are set in the same synchronous task; never across an `await` or a timer.
- Strict TypeScript, no `any`. ESLint must pass. Prettier: format only your own lines (`npx prettier --check <file>`); never run `prettier --write` on a whole file (many files are unformatted on purpose).
- No per-test time limit under 60 s except through `testLimit(...)` from `tests/helpers/testLimit.ts`. Use injected clocks and timers, never real sleeps, in new tests.
- Every new `src/` module must be reached by a **value** import from production in the same task (`tests/noUnreferencedModules.test.ts`).
- After adding or removing a test file: `node scripts/check-doc-counts.mjs --write` and commit `README.md` (else `tests/p3ReleaseReadiness.test.ts` fails).
- Only geometry crosses processes: no window titles, app names, pids or paths in payloads or logs.
- No new dependencies. `src/daemon/runtime.ts` is not touched.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Full checks before a task is done: `npm run typecheck`, `npm run lint`, the task's tests, and `npx vitest run tests/window.test.ts tests/workPresenceRendererLayout.test.ts tests/electronSecurityBaseline.test.ts tests/noUnreferencedModules.test.ts`.

## Review Focus

1. A late OS `resize` event for an older size arriving after a newer crop was shown must not put the older crop back (Task 2 test: "a stale resize does not undo a newer crop").
2. A page that loads or reloads mid-session (window recreated, crash reload) must come up in the current crop, not in fill layout (Task 3 test: `appState` carries `stageCrop`; Task 4 test: the page applies `AppState.stageCrop` at boot).
3. A short screen where `fitWindow` gives 440x800 or 760x700 must still put her body exactly at the window's corner (Task 1 tests on fitted sizes; Task 4 body-position invariant across fitted sizes).
4. After a visit with her balloon below her, at home with the ask box open (RB52 "keep"), opening the log must keep her body where it is: crop from the drawn side "top" while the window keeps its bottom corner (Task 4 scenario test, the builder check's Q1).
5. After the stage window is recreated (solid-docked switch), IPC from the old, destroyed page must be refused by the trust gate (Task 2 test on `fromMainWindow` with the previous contents).

---

### Task 1: Crop geometry and the layout message's drawn side

**Files:**
- Create: `src/shared/stageCrop.ts`
- Modify: `src/shared/ipc.ts` (`AichanBridge.setLayout` ~726, a new `onStageCrop?`, `AppState` ~505)
- Modify: `src/preload/index.ts` (`setLayout` ~45; add `onStageCrop` next to `onDesktopCursorDirection` ~158)
- Modify: `src/main/desktopIpc.ts` (`window:layout` ~227; `DesktopIpcDeps.resizeWindow` ~80)
- Test: `tests/stageCrop.test.ts` (new), `tests/window.test.ts` (the `window:layout` pins ~444-493)

**Interfaces:**
- Produces (in `src/shared/stageCrop.ts`):
  - `export const STAGE_PAGE: { readonly width: 760; readonly height: 1210 }`
  - `export const STAGE_BODY: { readonly x: 480; readonly y: 390; readonly width: 280; readonly height: 430 }`
  - `export type StageDrawnSide = "top" | "bottom"`
  - `export type StageMode = "crop" | "fill"`
  - `export interface StageCropState { mode: StageMode; width: number; height: number; drawn: StageDrawnSide }`
  - `export function cropFor(size: { width: number; height: number }, drawn: StageDrawnSide): Box` (`Box` from `src/shared/ipc.ts`)
  - `export function viewBoundsFor(crop: Box): Box` → `{ x: -crop.x, y: -crop.y, width: 760, height: 1210 }`
  - `export function stageModeFor(platform: string, solidDocked: boolean): StageMode`
  - `export function drawnSideOf(raw: unknown): StageDrawnSide` ("top" only for exactly `"top"`)
- Produces (contract): `AichanBridge.setLayout(layout: WindowLayout, anchor?: StageAnchor, drawn?: StageDrawnSide): void`;
  `AichanBridge.onStageCrop?(listener: (state: StageCropState) => void): void` on channel `"stage:crop"`;
  `AppState.stageCrop?: StageCropState | null`; `DesktopIpcDeps.resizeWindow(layout: WindowLayout, anchor?: StageAnchor, drawn?: StageDrawnSide): void`.

- [ ] **Step 1: Write the failing tests** in `tests/stageCrop.test.ts`:

```ts
it("crops every layout with her body at the drawn corner", () => {
  expect(cropFor({ width: 280, height: 430 }, "bottom")).toEqual({ x: 480, y: 390, width: 280, height: 430 });
  expect(cropFor({ width: 280, height: 430 }, "top")).toEqual({ x: 480, y: 390, width: 280, height: 430 });
  expect(cropFor({ width: 440, height: 820 }, "bottom")).toEqual({ x: 320, y: 0, width: 440, height: 820 });
  expect(cropFor({ width: 440, height: 820 }, "top")).toEqual({ x: 320, y: 390, width: 440, height: 820 });
  expect(cropFor({ width: 760, height: 820 }, "bottom")).toEqual({ x: 0, y: 0, width: 760, height: 820 });
  expect(cropFor({ width: 760, height: 820 }, "top")).toEqual({ x: 0, y: 390, width: 760, height: 820 });
});
it("keeps her body at the corner on a short screen (fitted sizes)", () => {
  expect(cropFor({ width: 440, height: 800 }, "bottom")).toEqual({ x: 320, y: 20, width: 440, height: 800 });
  expect(cropFor({ width: 760, height: 700 }, "top")).toEqual({ x: 0, y: 390, width: 760, height: 700 });
  for (const w of [280, 300, 440, 600, 760]) for (const h of [430, 500, 700, 800, 820]) for (const d of ["top", "bottom"] as const) {
    const c = cropFor({ width: w, height: h }, d);
    expect(c.x + c.width).toBe(STAGE_BODY.x + STAGE_BODY.width);
    expect(d === "top" ? c.y : c.y + c.height).toBe(d === "top" ? STAGE_BODY.y : STAGE_BODY.y + STAGE_BODY.height);
    expect(c.x).toBeGreaterThanOrEqual(0); expect(c.y).toBeGreaterThanOrEqual(0);
    expect(c.x + c.width).toBeLessThanOrEqual(STAGE_PAGE.width); expect(c.y + c.height).toBeLessThanOrEqual(STAGE_PAGE.height);
  }
});
it("clamps sizes into the page", () => {
  expect(cropFor({ width: 100, height: 100 }, "bottom")).toEqual({ x: 480, y: 390, width: 280, height: 430 });
  expect(cropFor({ width: 2000, height: 5000 }, "bottom")).toEqual({ x: 0, y: 0, width: 760, height: 820 });
  expect(cropFor({ width: Number.NaN, height: Number.POSITIVE_INFINITY }, "top")).toEqual({ x: 480, y: 390, width: 280, height: 430 });
});
it("places the page's view at minus the crop", () => {
  expect(viewBoundsFor({ x: 320, y: 0, width: 440, height: 820 })).toEqual({ x: -320, y: 0, width: 760, height: 1210 });
});
it("crops only on Linux and never when solid-docked", () => {
  expect(stageModeFor("linux", false)).toBe("crop");
  expect(stageModeFor("linux", true)).toBe("fill");
  expect(stageModeFor("win32", false)).toBe("fill");
  expect(stageModeFor("darwin", false)).toBe("fill");
});
it("reads the drawn side strictly", () => {
  expect(drawnSideOf("top")).toBe("top");
  for (const raw of ["bottom", "TOP", undefined, null, 1, {}]) expect(drawnSideOf(raw)).toBe("bottom");
});
```

  In `tests/window.test.ts`, next to the existing `window:layout` anchor pin, add: `window:layout` with
  `("balloon", "bottom", "top")` calls `resizeWindow("balloon", "bottom", "top")`; with no third
  argument, or `"sideways"`, it calls `resizeWindow(layout, anchor, "bottom")`. Add the `onStageCrop`
  preload channel to whatever list there pins preload channels to handlers.

- [ ] **Step 2: Run them and see them fail**
  Run: `npx vitest run tests/stageCrop.test.ts tests/window.test.ts` — Expected: FAIL (module missing; `resizeWindow` called with two arguments).

- [ ] **Step 3: Implement** `src/shared/stageCrop.ts` as in Interfaces (clamp each dimension with
  `Number.isFinite`, falling back to the compact size), then the contract: the `ipc.ts` types, the
  preload `setLayout(layout, anchor, drawn)` sending all three, `onStageCrop` subscribing to
  `"stage:crop"`, and the `desktopIpc.ts` handler passing `drawnSideOf(drawn)` as the third argument.
  `index.ts` does not change in this task (its two-parameter `resizeWindow` still satisfies the dep type).

- [ ] **Step 4: Run the tests and the global checks** — Expected: PASS; typecheck and lint 0.

- [ ] **Step 5: Regenerate counts and commit**
```bash
node scripts/check-doc-counts.mjs --write
git add src/shared/stageCrop.ts src/shared/ipc.ts src/preload/index.ts src/main/desktopIpc.ts tests/stageCrop.test.ts tests/window.test.ts README.md
git commit -m "feat(stage): crop geometry for a fixed page, and the drawn side in layout requests"
```

### Task 2: One stage window shape, today's window everywhere

A refactor with no change in behaviour: `index.ts` builds the stage through `createStageWindow` in
**fill** mode on every platform and reaches the page only through `stage.contents`. Crop mode exists in
the module and is tested with fakes, but nothing uses it until Task 3.

**Files:**
- Create: `src/main/stageWindow.ts`
- Modify: `src/main/index.ts` (`mainWindow` ~292; `createWindow` ~1240-1375; `sendToWindow` ~1110; `restrictPermissions` ~1378; `applyStageOptions` ~1498; `fromMainWindow` ~2503; SIGTERM loop ~2822; `registerIdeBridgeIpc` ~3740; the `debugAids` wiring ~3817)
- Modify: `src/main/tray.ts` (~49), `src/main/voiceControl.ts` (~556), `src/main/debugAids.ts` (~16 and its `webContents` uses ~92, 130, 184, 193)
- Modify (tests pinning `index.ts` text): `tests/e2e/opaque/helpers/electronInspect.ts` (~951: it looks for `new BrowserWindow(` to find the stage's `webPreferences`), `tests/electronSecurityBaseline.test.ts`, `tests/p5IntegrationWiring.test.ts`, `tests/win32MpoGuard.test.ts`, and any other test that fails on the moved text
- Test: `tests/stageWindow.test.ts` (new)

**Interfaces:**
- Consumes: Task 1's `StageMode`, `StageDrawnSide`, `StageCropState`, `cropFor`, `viewBoundsFor`.
- Produces (in `src/main/stageWindow.ts`):
```ts
export interface StageWindowClasses {
  BaseWindow: new (options: Electron.BaseWindowConstructorOptions) => Electron.BaseWindow;
  BrowserWindow: new (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow;
  WebContentsView: new (options: Electron.WebContentsViewConstructorOptions) => Electron.WebContentsView;
}
export interface StageWindowOptions {
  mode: StageMode;
  /** Every window option of today's stage except `webPreferences`. */
  window: Electron.BaseWindowConstructorOptions;
  webPreferences: Electron.WebPreferences;
  /** Injected for tests; default `setTimeout` / `clearTimeout`. */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}
export interface StageWindow {
  readonly window: Electron.BaseWindow;   // typed BaseWindow in BOTH modes: no `webContents` on it
  readonly contents: Electron.WebContents;
  readonly mode: StageMode;
  /** Crop: puts the view at viewBoundsFor(cropFor(size, drawn)) now and remembers both. Fill: remembers drawn only. */
  showCrop(size: { width: number; height: number }, drawn: StageDrawnSide): void;
  /** What the page is told: crop → the last shown size and drawn side; fill → the window's current size. */
  cropState(): StageCropState;
  /** Crop: the view's first `did-finish-load`. Fill: the window's `ready-to-show`. Once. */
  onceReadyToShow(listener: () => void): void;
}
export const STAGE_RESIZE_SETTLE_MS = 250;
export function createStageWindow(classes: StageWindowClasses, options: StageWindowOptions): StageWindow;
```
- Produces (`index.ts`): `let mainWindow: BaseWindow | null`, `let stage: StageWindow | null`; `function stageContents(): Electron.WebContents | null` (null when the stage is gone or its contents are destroyed). `DebugDeps` gains `mainContents(): Electron.WebContents | null` and its `mainWindow()` becomes `BaseWindow | null`; `tray.ts` and `voiceControl.ts` deps take `mainWindow(): BaseWindow | null`.

- [ ] **Step 1: Write the failing tests** in `tests/stageWindow.test.ts`, with small fake classes that record calls in one ordered log (no Electron import):
  - **crop builds a window and a page view**: `BaseWindow` gets exactly `options.window` (no `webPreferences` key); one `WebContentsView` gets `{ webPreferences }`; the view's background is `"#00000000"`; it is added to `window.contentView`; its first bounds are `{ x: -480, y: -390, width: 760, height: 1210 }` for a 280x430 window; `stage.contents` is the view's `webContents`; no `BrowserWindow` is built.
  - **showCrop moves the view at once**: `showCrop({ width: 440, height: 820 }, "bottom")` sets `{ x: -320, y: 0, width: 760, height: 1210 }` synchronously; `showCrop({ width: 440, height: 820 }, "top")` sets `{ x: -320, y: -390, ... }`; `cropState()` then equals `{ mode: "crop", width: 440, height: 820, drawn: "top" }`.
  - **the OS changed the size**: fake window bounds become 760x820 and it emits `resize`; nothing happens until the injected timer runs 250 ms; then the view is at `{ x: 0, y: 0 or -390 by the last drawn side, ... }` and `cropState()` reports 760x820.
  - **a stale resize does not undo a newer crop** (Review Focus 1): `showCrop(440x820)`, then the window emits `resize` while still reporting 280x430, then `showCrop(760x820)` before the timer fires; after the timer: the view stays at the 760x820 crop.
  - **closing the window closes the page**: emitting the window's `closed` calls the view `webContents.close()` once; not when it is already destroyed.
  - **onceReadyToShow**: crop → fires on the view contents' first `did-finish-load` only; fill → on the window's `ready-to-show`.
  - **fill is today's window**: one `BrowserWindow` with `{ ...options.window, webPreferences }`; no view; `stage.contents` is its `webContents`; `showCrop` sets no bounds; `cropState()` = `{ mode: "fill", width, height: the window's current size, drawn }`.

- [ ] **Step 2: Run** `npx vitest run tests/stageWindow.test.ts` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement `createStageWindow`** in `src/main/stageWindow.ts`. The first crop is
  `cropFor({ width: options.window.width, height: options.window.height }, "bottom")`. The settle rule: on `resize`,
  if the real size differs from the last shown size, (re)start a `STAGE_RESIZE_SETTLE_MS` timer; any
  `showCrop` cancels it; when it fires and the size still differs, show the crop for the real size and
  the last drawn side.

- [ ] **Step 4: Route `index.ts` through it, fill everywhere.**
  - `createWindow` builds `stage = createStageWindow({ BaseWindow, BrowserWindow, WebContentsView }, { mode: "fill", window: <today's options minus webPreferences>, webPreferences: buildHardenedWebPreferences({...}) })` and keeps `mainWindow = stage.window`. Every option value stays exactly as today.
  - Replace every `mainWindow.webContents` / `window.webContents` / `mainWindow?.webContents` with `stageContents()` / `stage.contents`: `sendToWindow`, `fromMainWindow`, `restrictPermissions`' `isOurWindow`, `registerIdeBridgeIpc`'s `fromTrustedWindow`, the console hook, the smoke hooks, `attachNavigationGuards`, and the load (`stage.contents.loadURL(...)`). `ready-to-show` → `stage.onceReadyToShow(...)`.
  - `applyStageOptions`: after destroying the window, set `stage = null` with `mainWindow = null`.
  - SIGTERM locked-mode loop: `BaseWindow.getAllWindows()`.
  - `tray.ts`, `voiceControl.ts`: `mainWindow(): BaseWindow | null`. `debugAids.ts`: `mainWindow(): BaseWindow | null` plus `mainContents()`, used for its `executeJavaScript` and `capturePage` calls.
  - After this step, `grep -n "webContents" src/main/index.ts` must show no use on `mainWindow`/`window`.

- [ ] **Step 5: Add the trust-gate test** (Review Focus 5) where `fromMainWindow` is already tested, or in a new `it` in `tests/window.test.ts`: a source pin that `fromMainWindow`, `isOurWindow` and `fromTrustedWindow` compare against `stageContents()`, and that `index.ts` contains no `mainWindow.webContents`, `mainWindow?.webContents` or `window.webContents`.

- [ ] **Step 6: Update the text-pinning tests** so each still checks what it checked: `electronInspect.ts` must find the stage's `buildHardenedWebPreferences({...})` options (preload, `isPackaged`, devTools) in the `createStageWindow(` call instead of in `new BrowserWindow(`; then the security baseline, p5 wiring and MPO guard pins.

- [ ] **Step 7: Run everything** — `npx vitest run tests/stageWindow.test.ts`, the global checks, and `npm run test:e2e -- tests/e2e/opaque/m1_electron_baseline.e2e.ts`. Expected: all PASS.

- [ ] **Step 8: Counts and commit**
```bash
node scripts/check-doc-counts.mjs --write
git add src/main/stageWindow.ts src/main/index.ts src/main/tray.ts src/main/voiceControl.ts src/main/debugAids.ts tests/ README.md
git commit -m "refactor(stage): reach the stage page through one StageWindow shape"
```

### Task 3: Crop mode on Linux in the main process

**Files:**
- Modify: `src/main/index.ts` (`createWindow` mode; `resizeWindow` ~1198; `resetWindowToPrimary` ~1440-1460; `appState` ~1067; a `sendStageCrop()` helper; the page-load hook)
- Test: `tests/stageCropMain.test.ts` (new; source-order pins like Task 16's `beforeStageResize` test in part 1)

**Interfaces:**
- Consumes: Task 1 `stageModeFor`, `StageDrawnSide`; Task 2 `StageWindow.showCrop`, `cropState`.
- Produces: `resizeWindow(layout: WindowLayout, anchor: StageAnchor = "bottom", drawn: StageDrawnSide = "bottom"): void`; `"stage:crop"` sent with `stage.cropState()` after every crop change and once on the page's `did-finish-load`; `appState()` includes `stageCrop: stage?.cropState() ?? null`.

- [ ] **Step 1: Write the failing source-order tests** (read `src/main/index.ts` as text, isolate each function's body):
  - `createWindow` passes `mode: stageModeFor(process.platform, solidDocked)`.
  - In `resizeWindow`, each of the three window calls (`setSize(` in the KWin branch, `setBounds(resizeAboutTopRight(` and `setBounds(next.bounds)`) is followed by `stage.showCrop(size, drawn)` (or the helper you name) **before** the `finally` and with no `await` in between; `sendStageCrop()` comes after the `finally`.
  - The early return for an unchanged size is replaced by: unchanged size and different `drawn` → `showCrop` + `sendStageCrop()`, no window call; unchanged size and same `drawn` → return.
  - `resetWindowToPrimary` calls `showCrop` right after its `setBounds`.
  - `appState()` sets `stageCrop`.
  - `desktopIpc`'s call reaches `resizeWindow` with the drawn side (Task 1 already pins the handler; here pin that `index.ts` passes `resizeWindow` itself as the dep).

- [ ] **Step 2: Run** `npx vitest run tests/stageCropMain.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** in `index.ts`: keep a `let stageDrawn: StageDrawnSide = "bottom"`; use the
  **requested fitted `size`** for `showCrop` (on Wayland `getBounds()` lags the request); keep
  `beforeStageResize(anchor)` first in the KWin branch exactly as today; `notifyStageSize(size, anchor)`
  unchanged. `sendStageCrop()` = `sendToWindow("stage:crop", stage.cropState())` when a stage exists.
  `if (!mainWindow || !canResize) return;` stays first: on desktops where the window cannot resize
  (non-KDE Wayland, `fixedSize`) the crop stays the one the window was built with, as the size does today.

- [ ] **Step 4: Run the tests and the global checks** — Expected: PASS.

- [ ] **Step 5: Counts and commit**
```bash
node scripts/check-doc-counts.mjs --write
git add src/main/index.ts tests/stageCropMain.test.ts README.md
git commit -m "feat(stage): Linux stage window shows a crop of a fixed page"
```

### Task 4: The page lays out in a window box

**Files:**
- Create: `src/renderer/src/windowBox.ts`
- Modify: `src/renderer/index.html` (wrap every visible element of `<body>` in `<div class="window-box" id="window-box">`; scripts stay outside)
- Modify: `src/renderer/src/style.css` (`.window-box` rule; the five `100vh` at ~372, ~2427, ~2431, ~2435, ~2439 become `var(--window-height, 100vh)`)
- Modify: `src/renderer/src/main.ts` (`currentStageRect` ~346, `currentWorkAreas` ~361, `syncBalloonSide` ~439, `onWindowResize` listener ~456, `updateLayout`'s `setLayout` ~496, the magnetic chat `resize` listener ~1549, the reach report `resize` listener ~2367, pointer gaze ~2552, `applyState` ~2643, a `bridge.onStageCrop` subscription)
- Modify: `CHANGELOG.md` (one entry under the unreleased section for `next`)
- Test: `tests/stageWindowBox.test.ts` (new, pure tracker), `tests/stageCropPage.test.ts` (new, renderer harness)

**Interfaces:**
- Consumes: Task 1 `cropFor`, `StageCropState`, `StageDrawnSide`; channel `"stage:crop"`; `AppState.stageCrop`.
- Produces (in `src/renderer/src/windowBox.ts`):
```ts
export interface WindowBoxHost {
  innerWidth: number;
  innerHeight: number;
  addEventListener(type: "resize", listener: () => void): void;
}
export class WindowBoxTracker {
  constructor(host: WindowBoxHost);
  /** null or mode "fill" → the box is the viewport (today). */
  applyCrop(state: StageCropState | null): void;
  setDrawn(drawn: StageDrawnSide): void;
  isCrop(): boolean;
  /** Page px: crop → cropFor(acked size, drawn); fill → { x: 0, y: 0, innerWidth, innerHeight }. */
  box(): Box;
  /** The window's size: crop → the acked size; fill → the viewport. */
  size(): { width: number; height: number };
  /** Fires when the window's size changes: fill → the viewport `resize`; crop → a crop with a new size. */
  onSizeChange(listener: () => void): void;
}
```

- [ ] **Step 1: Write the failing pure tests** in `tests/stageWindowBox.test.ts` (a fake host):
  - fill by default: `box()` = `{ 0, 0, innerWidth, innerHeight }`; a host `resize` fires `onSizeChange`.
  - `applyCrop({ mode: "crop", width: 440, height: 820, drawn: "bottom" })` → `box()` = `{ x: 320, y: 0, width: 440, height: 820 }`, `onSizeChange` fired once; the same state again fires nothing; a host `resize` in crop mode fires nothing.
  - `setDrawn("top")` with an acked 440x820 → `box()` = `{ x: 320, y: 390, width: 440, height: 820 }` and fires nothing (only sizes fire).
  - `applyCrop({ mode: "fill", ... })` and `applyCrop(null)` return to fill.

- [ ] **Step 2: Write the failing page tests** in `tests/stageCropPage.test.ts` with `openCompanionPage` (as `tests/workPresenceRendererLayout.test.ts` does; set the harness viewport to 760x1210 for crop scenarios; drive main's acks with `companion.push("stage:crop", state)`). A helper computes her body's page position from the box's inline `left/top/width/height` and `data-balloon-below` (`x = left + width − 280`, `y = drawnTop ? top : top + height − 430`); happy-dom does no layout, so assert from styles, not `getBoundingClientRect`.
  - **body never moves** (the core invariant): through home → balloon grows (`push 440x820 bottom`) → shrink → a visit with `balloonBelow: true` cues → `push 440x820 top` → `home` with the ask box open (RB52 keep) → open the log (`push 760x820 top`, the window keeps `bottom`) → close all (`push 280x430`), the body position is `(480, 390)` after every step. (Review Focus 4.)
  - **layout requests carry the drawn side**: the `window:layout` call that grows with her body drawn at the top has args `[layout, anchor, "top"]`; at home `[..., "bottom"]`.
  - **fitted sizes**: `push 440x800 bottom` → box `{ 320, 20, 440, 800 }`, `--window-height: 800px`, body at `(480, 390)`. (Review Focus 3.)
  - **boot in crop**: a page whose `app:ready` AppState has `stageCrop: { mode: "crop", width: 280, height: 430, drawn: "bottom" }` starts with the box at `(480, 390, 280, 430)` before any push. (Review Focus 2; seed `AppState` the way the harness allows, or push `app:state`.)
  - **RB45 uses the acked size**: in crop mode with the viewport at 760x1210, a `balloonBelow` cue flips `data-balloon-below` only while the last ack is 280x430.
  - **RB52 fold release follows the ack**: the fold kept for the shrink home releases on the compact `stage:crop`, as it does on a viewport resize in fill mode.
  - **pointer gaze uses the box**: a `pointermove` at the box's centre makes the stage stand-in's `lookAt` get `(0, 0)` (within 0.01).
  - **fill mode is unchanged**: with no `stage:crop` and no `stageCrop`, the box has no inline geometry and every existing test in `tests/workPresenceRendererLayout.test.ts` still passes untouched.

- [ ] **Step 3: Run** both new test files — Expected: FAIL.

- [ ] **Step 4: Implement.** `windowBox.ts` as in Interfaces. In `main.ts`: one tracker for the page;
  `applyState` → `tracker.applyCrop(state.stageCrop ?? null)`; `bridge.onStageCrop?.((s) => tracker.applyCrop(s))`;
  a `renderWindowBox()` that writes the box to `#window-box` (crop: `left/top/width/height` px and
  `--window-height`; fill: clears them) and runs on every crop, drawn-side change and size change;
  `syncBalloonSide` uses `tracker.size().height` and calls `tracker.setDrawn(...)` when it flips;
  the three `window.addEventListener("resize", ...)` become `tracker.onSizeChange(...)` (in fill mode
  the tracker forwards the viewport's `resize`, so today's order is kept); `updateLayout` sends
  `bridge.setLayout(wanted, stageAnchorFor(...), balloonBelowApplied() ? "top" : "bottom")` and keeps
  its `if (wanted === layout) return;`; pointer gaze `gx = ((clientX − box.x) / box.width) * 2 − 1`
  (same for y); `currentStageRect` and `currentWorkAreas` return rects relative to the box.
  CSS: `.window-box { position: absolute; inset: 0; }` (crop geometry comes from inline style).

- [ ] **Step 5: Run** the two new files, `tests/workPresenceRendererLayout.test.ts`, every renderer test
  touching the balloon or log (`npx vitest run tests/companionPage*.test.ts tests/interruptionHoldPage.test.ts tests/lookAtUserAttention.test.ts`), and the global checks. Expected: PASS.

- [ ] **Step 6: CHANGELOG, counts, commit**
```bash
node scripts/check-doc-counts.mjs --write
git add src/renderer/ tests/stageWindowBox.test.ts tests/stageCropPage.test.ts CHANGELOG.md README.md
git commit -m "feat(stage): the page lays out in the window's crop, so her body never moves on a resize"
```

### Task 5 (controller): Live check on the nested test desktop, then the PR

Not an implementer task. After the whole-branch review:
- Build and run the app in `scripts/test-desktop.sh` with `AI_CHAN_REHEARSE_DESKTOP=1` and
  `AI_CHAN_NO_VIRTUAL_INPUT=1`, capturing KWin ScreenShot2 frames about every 30 ms around each stage
  size change: balloon and ask box open and close at home; at a work spot near the top with her balloon
  below her; the RB52 home-with-ask-box-then-log sequence.
- Pass: 0 frames with her body shifted, cut off or missing; KWin adopts her (perching works); clicks on
  her and on the balloon land where drawn; dragging her by the grip moves her; idle wakeups, CPU and fps
  within run 4's (119.6/s, 1.0 %, 25.7 fps idle).
- Then push `fix/stage-fixed-page` and open its PR into `next` once #101 has merged (or as a PR into
  `feat/avatar-presence` retargeted after). Merge is Brandon's.
