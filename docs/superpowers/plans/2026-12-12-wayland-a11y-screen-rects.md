# Wayland accessibility rects in screen space — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a Wayland session, convert the window-relative control rects that AT-SPI returns into screen coordinates at the source, so every consumer (double/right click, set-of-marks, sight, guided coach, spatial binding, and later the avatar's hand) gets the real on-screen spot.

**Architecture:** Both accessibility helpers (`hands/hands.py`, `hands/linux-hands-native`) also report the top-level window's own `GetExtents(SCREEN)` origin (`frame`). A native Wayland client reports (0, 0) there; an XWayland client reports its real position. The Linux adapter and the no-adapter `Hands` path look the window up in the desktop layout (which now carries KWin's client-area origin) and, when the list is window-relative, offset every rect by the client origin. One pure function decides and converts.

**Tech Stack:** TypeScript (Node 24, vitest), Python 3 + pyatspi (`gi.repository.Atspi`), Rust (`linux-hands`, no external crates), KWin JS scripting.

**Spec:** `docs/superpowers/specs/2026-12-12-avatar-work-presence-design.md` (section "Emitting targets", bullets "AT-SPI rects on KDE Wayland are window-relative" and "Pre-existing bug found by that check"), on branch `feat/avatar-presence`.

**Branch:** `fix/wayland-a11y-screen-rects` from `origin/main` (fixes go to main during the 1.0.0-beta.1 freeze), worktree `.claude/worktrees/wayland-rects` with `node_modules` symlinked to the primary checkout's. Never push or open a PR without Brandon's OK.

## Global Constraints

- Verified fact (2026-12-12, `scripts/test-desktop.sh`): KCalc framed at (480, 196) 640x508 reported buttons at (8, 154), (216, 274); its top-level frame accessible reported SCREEN (0, 0, 640, 480); KWrite's "File" menu item reported (0, 0). Title bar = 508 − 480 = 28 px.
- Only Linux Wayland sessions change (`WAYLAND_DISPLAY` set or `XDG_SESSION_TYPE=wayland` in the adapter's env). X11 sessions, Windows UIA and macOS AX are untouched.
- A list is converted only when `frame` is within 1 px of (0, 0) **and** the window's client origin is more than 1 px away from (0, 0). Otherwise rects pass through unchanged (XWayland clients, windows at the origin, unknown windows).
- Client origin: KWin `clientGeometry.x/.y` when the layout has it; else the frame origin (`x`, `y`), which is exact for compositors without server-side decorations (Hyprland, Sway).
- No window titles, names or text are logged by this change. `shownTitle` rules in the KWin scripts stay as they are.
- `src/daemon/runtime.ts` is not touched. Every new `src` module must be imported from an entrypoint (`tests/noUnreferencedModules.test.ts`).
- CHANGELOG: one line under `[Unreleased]` › Fixed.

## Review Focus

- A window found twice in the layout (same pid, two windows, e.g. KWrite with two documents): pick the one whose title equals the target title; with no exact title match and more than one window for that pid, do not convert (a wrong offset is worse than none). Test in Task 3.
- A list with some controls lacking `rect`: only rects present are offset; nothing is added. Test in Task 1.
- The layout query failing or timing out during `controls()`: return the list unconverted, never throw from the conversion. Test in Task 3.
- A maximized window at (0, 0) whose client origin is (0, 28): frame (0, 0) and client (0, 28) → convert by (0, 28). Test in Task 1.
- Negative coordinates (a monitor left of or above the primary): client origin (−1920, 0) converts correctly. Test in Task 1.

---

### Task 1: Pure conversion helper and the two new optional fields

**Files:**
- Create: `src/core/a11yScreenRects.ts`
- Modify: `src/core/hands.ts` (the `ControlList` interface, ~L139), `src/core/desktop.ts` (`WindowDetail`, ~L1208)
- Test: `tests/a11yScreenRects.test.ts`

**Interfaces:**
- Produces:
  - `ControlList.frame?: { x: number; y: number }` — the window accessible's own SCREEN origin as the helper reported it.
  - `WindowDetail.clientX?: number; WindowDetail.clientY?: number` — the client area's origin in the same units as `x`/`y`.
  - `export function isWaylandSession(env: NodeJS.ProcessEnv): boolean` — true when `WAYLAND_DISPLAY` is non-empty or `XDG_SESSION_TYPE === "wayland"`.
  - `export function clientOriginOf(w: WindowDetail): { x: number; y: number }` — `clientX/clientY` when both finite, else `x/y`.
  - `export function findLayoutWindow(layout: DesktopLayout, target: { pid: number; title: string }): WindowDetail | null` — same pid and exact title; else the single window with that pid; else null.
  - `export function controlsToScreen(list: ControlList, clientOrigin: { x: number; y: number } | null, wayland: boolean): ControlList` — returns a new list (never mutates); offsets each present `rect` when the Global Constraints rule holds.

- [ ] **Step 1: Write the failing tests** in `tests/a11yScreenRects.test.ts`:

```ts
const rel = { window: "KCalc", more: 0, text: [], frame: { x: 0, y: 0 },
  controls: [
    { n: 1, kind: "button", name: "Six", rect: { x: 216, y: 274, width: 99, height: 55 } },
    { n: 2, kind: "button", name: "NoRect" },
  ] };
it("offsets window-relative rects by the client origin on Wayland", () => {
  const out = controlsToScreen(rel, { x: 480, y: 224 }, true);
  expect(out.controls[0].rect).toEqual({ x: 696, y: 498, width: 99, height: 55 });
  expect(out.controls[1].rect).toBeUndefined();
  expect(rel.controls[0].rect).toEqual({ x: 216, y: 274, width: 99, height: 55 }); // not mutated
});
it("leaves XWayland lists (frame at the real position) alone", () => {
  const x = { ...rel, frame: { x: 480, y: 224 } };
  expect(controlsToScreen(x, { x: 480, y: 224 }, true).controls[0].rect?.x).toBe(216);
});
it("leaves lists alone off Wayland, without a frame, or without a client origin", () => {
  expect(controlsToScreen(rel, { x: 480, y: 224 }, false).controls[0].rect?.x).toBe(216);
  expect(controlsToScreen({ ...rel, frame: undefined }, { x: 480, y: 224 }, true).controls[0].rect?.x).toBe(216);
  expect(controlsToScreen(rel, null, true).controls[0].rect?.x).toBe(216);
});
it("converts a maximized window whose client starts below the top", () => {
  expect(controlsToScreen(rel, { x: 0, y: 28 }, true).controls[0].rect).toEqual({ x: 216, y: 302, width: 99, height: 55 });
});
it("does nothing when the client origin is the screen origin", () => {
  expect(controlsToScreen(rel, { x: 0.5, y: 0 }, true).controls[0].rect?.x).toBe(216);
});
it("handles monitors at negative coordinates", () => {
  expect(controlsToScreen(rel, { x: -1920, y: 0 }, true).controls[0].rect?.x).toBe(-1704);
});
it("finds the layout window by pid and exact title, refusing ambiguity", () => {
  // two windows, pid 7: exact title wins; no exact title → null; one window for the pid → that one
});
it("detects a Wayland session from the environment", () => {
  expect(isWaylandSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
  expect(isWaylandSession({ XDG_SESSION_TYPE: "wayland" })).toBe(true);
  expect(isWaylandSession({ DISPLAY: ":0" })).toBe(false);
});
```
(Fill the `findLayoutWindow` test with three concrete `WindowDetail` objects; `clientOriginOf` falls back to `x/y` when `clientX` is missing.)

- [ ] **Step 2: Run** `npx vitest run tests/a11yScreenRects.test.ts` — expected FAIL (module not found).
- [ ] **Step 3: Implement** the module and the two type fields. Rounding: offset with `Math.round` on the sum so rects stay integers.
- [ ] **Step 4: Run** the same command — expected PASS. Then `npm run typecheck`.
- [ ] **Step 5: Commit** `fix(hands): helper to put Wayland accessibility rects in screen space`.

### Task 2: Both helpers report the window's own origin (`frame`)

**Files:**
- Modify: `hands/hands.py` (`list()`, return dict ~L603), `hands/linux-hands-native/src/atspi.rs` (`ControlsListResult` ~L1170, `to_json_fields`, the builder ~L1877), `src/core/hands.ts` (controls answer parsing ~L552), `src/core/platform/linux.ts` (native `controls` result ~L524)
- Test: `tests/hands.test.ts` ("reads a list of controls, dropping anything malformed"), `tests/p5NativeA11yBridges.test.ts` (native routing test), Rust `#[test]` in `atspi.rs`

**Interfaces:**
- Consumes: `ControlList.frame` (Task 1).
- Produces: helper JSON field `"frame": {"x": int, "y": int}`, present only when the window accessible has a component interface and its SCREEN extents have width and height > 0.

- [ ] **Step 1: Write the failing tests.**
  - `tests/hands.test.ts`: the fake helper answers controls with `"frame": {"x": 0, "y": 0}`; assert `list.frame` equals `{ x: 0, y: 0 }`; a malformed frame (`{"x": "a"}`) yields `list.frame === undefined`.
  - `tests/p5NativeA11yBridges.test.ts`: the mock supervisor's controls result includes `frame: { x: 0, y: 0 }`; assert `list.frame` toEqual `{ x: 0, y: 0 }` (env without `WAYLAND_DISPLAY`, so no conversion yet).
  - Rust: `ControlsListResult { frame: Some((0, 0)), .. }.to_json_fields()` contains `"frame":{"x":0,"y":0}`; with `frame: None` it contains no `"frame"`.
- [ ] **Step 2: Run** `npx vitest run tests/hands.test.ts tests/p5NativeA11yBridges.test.ts` and `cargo test --manifest-path hands/linux-hands-native/Cargo.toml` — expected FAIL.
- [ ] **Step 3: Implement.**
  - `hands.py` `list()`: `Atspi.Component.get_extents(window, Atspi.CoordType.SCREEN)` inside `contextlib.suppress(GLib.Error)` when `window.get_component_iface()` is not None; add `"frame": {"x": int(ext.x), "y": int(ext.y)}` when width and height > 0.
  - `atspi.rs`: `pub frame: Option<(i32, i32)>` on `ControlsListResult`; fill it with `atspi_get_extents(conn, &bus, &root_path)` for the window root the builder already walks; serialize after `"text"`.
  - TS parsers: read `frame` with a strict reader (both coordinates finite numbers), else omit.
- [ ] **Step 4: Run** the three commands — expected PASS. `ruff check hands/hands.py && ruff format --check hands/hands.py`.
- [ ] **Step 5: Commit** `fix(hands): helpers report the window's own accessibility origin`.

### Task 3: Client origin in the KWin layout, and the conversion applied at the source

**Files:**
- Modify: `src/core/desktop.ts` (`LIST_DETAIL` ~L1232, `isDetail` ~L1257), `src/core/platform/linux.ts` (`accessibilityTree.controls` ~L506), `src/core/hands.ts` (`Hands.controls`, no-adapter path ~L533)
- Test: `tests/p5NativeA11yBridges.test.ts` (new `it`), `tests/a11yScreenRects.test.ts` (adapter-level cases), existing desktop layout tests if they pin `LIST_DETAIL` fields

**Interfaces:**
- Consumes: `controlsToScreen`, `findLayoutWindow`, `clientOriginOf`, `isWaylandSession` (Task 1); `ControlList.frame` (Task 2).
- Produces: `accessibilityTree.controls()` on Linux returns screen-space rects on Wayland. New private method `LinuxPlatformAdapter.toScreenSpace(list: ControlList, target: { pid: number; title: string }): Promise<ControlList>`.

- [ ] **Step 1: Write the failing tests** (adapter built with `env: { WAYLAND_DISPLAY: "wayland-0" }` and `getDesktopLayout` returning a KCalc window `{ pid: 4242, title: "Editor", x: 480, y: 196, width: 640, height: 508, clientX: 480, clientY: 224, ... }`):
  - native controls with `frame {0,0}` and `Save` at (10, 20) → `list.controls[0].rect` equals `{ x: 490, y: 244, width: 80, height: 30 }`;
  - the same through the Python fallback path → same result;
  - `frame {480, 224}` (XWayland) → unchanged (10, 20);
  - env without Wayland → unchanged and `getDesktopLayout` never called;
  - `getDesktopLayout` rejects → unchanged, no throw;
  - two layout windows with pid 4242 and neither titled "Editor" → unchanged;
  - a list whose controls carry no rects → `getDesktopLayout` never called.
- [ ] **Step 2: Run** `npx vitest run tests/p5NativeA11yBridges.test.ts tests/a11yScreenRects.test.ts` — expected FAIL.
- [ ] **Step 3: Implement.**
  - `LIST_DETAIL`: add `var c = w.clientGeometry;` and `clientX: c ? c.x : g.x, clientY: c ? c.y : g.y`. `isDetail` accepts the optional numeric fields.
  - `toScreenSpace`: return `list` at once unless `isWaylandSession(this.env)`, `list.frame` is set, and some control has a rect; otherwise get the layout (catch → return `list`), `findLayoutWindow`, then `controlsToScreen(list, w ? clientOriginOf(w) : null, true)`.
  - Call it on both return paths of `accessibilityTree.controls`. In `Hands.controls`, apply the same in the branch that talks to the Python helper directly (no adapter), using `desktopLayout(this.scriptDir, { env })` as the layout source; the adapter branch is already converted.
- [ ] **Step 4: Run** the tests — expected PASS; then `npm run typecheck && npm run lint && npx vitest run tests/hands.test.ts tests/handsTools.test.ts tests/som.test.ts`.
- [ ] **Step 5: Commit** `fix(hands): on Wayland, control rects are put in screen space before use`.

### Task 4: Real check on the invisible desktop, CHANGELOG, full suite

**Files:**
- Modify: `CHANGELOG.md` (`[Unreleased]` › Fixed)

- [ ] **Step 1: Real check.** In `scripts/test-desktop.sh` (`NEST_W=1600 NEST_H=900`): start `kcalc`, wait 4 s, then from a small throwaway script (in the session scratchpad, not the repo) build a `LinuxPlatformAdapter` with `scriptDir` = a scratch dir and `env: process.env`, call `accessibilityTree.controls({ pid, title: "" }, "")`, and print the "Six" button rect and the layout's KCalc window. Pass: the rect lies inside the window's client area (x within `clientX..clientX+width`, y within `clientY..clientY+height-28`), and `windowAt(centre)` returns the KCalc window. Repeat with `kwrite` ("File" menu item). Record the numbers in the commit message of Step 3.
- [ ] **Step 2: CHANGELOG** line: "Her hands find controls in the right place on KDE Wayland: accessibility positions there are relative to the window, so double/right clicks and numbered marks aimed at the wrong spot."
- [ ] **Step 3: Full run:** `npm run typecheck && npm run lint && npm test` (unit) and `npm run test:e2e` — expected all green except known flakes listed in project memory (E2E `r1-runtime.e2e.ts` test 2). Commit `docs(changelog): Wayland control positions fix` with the real-check numbers.
- [ ] **Step 4:** Independent review (`feature-dev:code-reviewer`) of the branch diff; fix high-priority findings; then ask Brandon before pushing and opening a PR into `main`.
