# Avatar work presence, step 1 (chat turns) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a chat turn's work touches a window, Astra flies there, her hand hovers over the real control before it is pressed, she uses a datapad for behind-the-scenes work, comes home when done, and turns to look at the user while he speaks to her.

**Architecture:** Tools in the daemon describe where on screen they are about to act (geometry only) through one optional `ToolHost.presence` member. The daemon asks the desktop app (in-process `DaemonUiBridge.onWorkTarget`, attached reverse RPC `ui.workTarget`) and waits a bounded time for "ready". A main-process `WorkPresenceController` places her window with pure geometry and moves it through a new on-demand "visit" in the window-perch controller. The renderer plays the flight, solves a two-bone arm IK to the target, holds the balloon while she is away, and adds a "look at him" gaze tier.

**Tech Stack:** TypeScript, Electron (main / preload / renderer), Babylon.js + babylon-mmd, Zod config, vitest (headless `NullEngine` stage tests), KWin scripting.

**Spec:** `docs/superpowers/specs/2026-12-12-avatar-work-presence-design.md` (read it; this plan argues from it).

**Prerequisite:** the fix in `docs/superpowers/plans/2026-12-12-wayland-a11y-screen-rects.md` merged into `main` and `main` merged into `next`, then `next` merged into this branch, so control rects are screen-space on Wayland. Tasks 1-3 and 6-12 do not depend on it; Task 4's `press` hover on KDE Wayland does, and its real check (Task 13) must wait for it.

**Branch:** `feat/avatar-presence` (worktree `.claude/worktrees/avatar-presence`, from `origin/next` 61e575a6; `node_modules` is a symlink to the primary checkout's). Never push or open a PR without Brandon's OK.

## Global Constraints

- Waits: desktop app answers by **1,200 ms** (flight to a new window) / **400 ms** (reach in the window she is at); daemon safety cap **1,500 ms**; linger **2,500 ms**; late-window watch **4,000 ms** polling every **400 ms**; pointer clearance **8 px**; look-at-him ends **1,500 ms** after he stops; visit animation interval **16 ms** (rest interval unchanged at 33 ms).
- No wait when: setting off, presence paused (hands-off, screen locked, game, hidden, solid-docked, fullscreen/private target, user dragging), no desktop app attached, `turnAway`, backend cannot move (`portal-only` / unsupported).
- Geometry only across processes: no window titles, app names, pids, window ids, paths or text in any work-presence payload, log line, telemetry or debug info. Titles may be used inside the daemon to match IDE windows and never leave it.
- Her window is compact (280x430) during `travel` / `arrive` / `reach` / `work` / `look`; the balloon is held and opens at `done`.
- A pointer click point is never inside her window rect (margin 8 px). The click-safety check (`assertSafeDesktopDispatch`, `windowAt`) is not weakened.
- No new timers or polling at rest. Travel-only mode (perching off) starts the KWin bridge / timers for a visit and stops them after she is home.
- `src/daemon/runtime.ts`: exactly 3 added lines (import, `DaemonUiBridge.onWorkTarget?`, one `presence:` brain dep); the cap is 5,500 and 6 of the 9 free lines belong to the self-repair session. `src/main/settingsIpc.ts` cap 2,800. New `src` modules must be imported from an entrypoint; zero value-import cycles; `src/shared` stays pure.
- New renderer→main IPC handlers live in `src/main/desktopIpc.ts` and check `fromMainWindow(event)` (`tests/window.test.ts`). Preload imports only types from shared; channel names are inline literals.
- New `Stage` methods called from `src/renderer/src/main.ts` are called with `?.` and added to `tests/helpers/stageStandIn.ts`.
- Setting `goWhereSheWorks`, default `true` (flat key beside `windowPerching`).
- Features stay on `next`. Coordinate shared files through `.claude/coordination/BOARD.md` (self-repair owns `sharedToolLoop.ts`; its `brain.ts` spots are listed there).

## Review Focus

- A pause (game starts, screen locks, hands-off) while she is mid-flight or at a work window: she returns home at once and pending daemon waits resolve `gated`. Test in Task 8.
- A second target arriving while the first is still pending (ten presses in a second): the first wait resolves `ready` (superseded) immediately, she re-targets without going home in between. Test in Task 8.
- No turn-end ever arrives (daemon restarted, attached app reconnected mid-trip): she still goes home 20 s after the last target. Test in Task 8.
- Windows mixed-DPI: physical target rects converted to DIP with the same function the perch controller uses before placement. Test in Task 8.
- The model swapped or reframed while a reach is active (user picks another avatar): reach geometry is re-reported and an active reach ends cleanly without NaN poses. Test in Task 10.

---

### Task 1: Shared types, constants and the setting

**Files:**
- Create: `src/shared/workPresence.ts`
- Modify: `src/core/config.ts` (~L476), `src/main/settingsSchema.ts` (~L122), `src/shared/settings.ts` (`SettingsView` ~296, `SettingsPatch` ~749), `src/main/settingsIpc.ts` (view ~829, patch ~1432)
- Test: `tests/workPresenceShared.test.ts`; fixture `tests/p3ControlCenterUi.test.ts` (~L136) if `SettingsView` gains a required field

**Interfaces:**
- Produces (all exported from `src/shared/workPresence.ts`):
  - `type WorkTargetKind = "press" | "pointer" | "type" | "window" | "look" | "datapad"`
  - `interface PresenceRect { x: number; y: number; width: number; height: number }`
  - `interface WorkTarget { targetId: string; kind: WorkTargetKind; windowRect: PresenceRect; elementRect?: PresenceRect; clickPoint?: { x: number; y: number } }` and `type WorkTargetRequest = Omit<WorkTarget, "targetId">`
  - `type WorkTargetReplyOutcome = "ready" | "cannot-move" | "gated"`; `interface WorkTargetReply { outcome: WorkTargetReplyOutcome }`; `type WorkTargetOutcome = WorkTargetReplyOutcome | "timeout" | "no-app"`
  - `type WorkPresencePhase = "home" | "travel" | "arrive" | "reach" | "work" | "look" | "done" | "return"`
  - `interface StageWorkPresence { phase: WorkPresencePhase; targetId: string | null; kind: WorkTargetKind | null; side: "left" | "right"; handTarget: { x: number; y: number } | null; modelShiftPx: number; lookDir: { dx: number; dy: number } | null }` (`handTarget` in canvas px; `side` = screen side of the canvas the target is on)
  - `interface StageReachGeometry { canvas: { width: number; height: number }; leftShoulder: { x: number; y: number }; rightShoulder: { x: number; y: number }; radiusPx: number; shiftMaxPx: number }` (canvas px; "left" = screen left)
  - `interface StageUiOpenState { askOpen: boolean; logOpen: boolean; balloonOpen: boolean }`
  - constants `WORK_PRESENCE_TRIP_CAP_MS = 1200`, `WORK_PRESENCE_REACH_CAP_MS = 400`, `WORK_PRESENCE_DAEMON_CAP_MS = 1500`, `WORK_PRESENCE_LINGER_MS = 2500`, `WORK_PRESENCE_STALE_HOME_MS = 20000`, `LATE_WINDOW_WATCH_MS = 4000`, `LATE_WINDOW_POLL_MS = 400`, `POINTER_CLEARANCE_PX = 8`, `LOOK_AT_USER_TAIL_MS = 1500`, `WORK_PRESENCE_CAPABILITY = "ui-work-presence"`
  - `function parseWorkTarget(raw: unknown): WorkTarget | null` — strict: finite numbers, positive sizes, known kind, string id ≤ 64 chars; drops any other key.
  - `function parseStageReachGeometry(raw: unknown): StageReachGeometry | null`, `function parseStageUiOpenState(raw: unknown): StageUiOpenState | null` (same strictness; used by `desktopIpc.ts`).
- Config: `goWhereSheWorks: z.boolean().default(true)`; `SettingsView.goWhereSheWorks: boolean`; `SettingsPatch.goWhereSheWorks?: boolean`.

- [ ] **Step 1: Write failing tests** — `parseWorkTarget` accepts a full target and returns exactly the known keys (`expect(Object.keys(parsed!)).toEqual([...])` with an extra `title: "x"` input key dropped); rejects NaN, negative width, unknown kind, 65-char id; `parseStageReachGeometry` rejects non-finite; config parse of `{}` gives `goWhereSheWorks === true`; settings patch `{ goWhereSheWorks: false }` is accepted by `SettingsPatchSchema`.
- [ ] **Step 2: Run** `npx vitest run tests/workPresenceShared.test.ts` — FAIL.
- [ ] **Step 3: Implement** the module and the setting plumbing (view and patch only; the UI toggle is Task 12).
- [ ] **Step 4: Run** the test, then `npm run typecheck && npx vitest run tests/settingsPageControls.test.ts tests/p3ControlCenterUi.test.ts tests/noUnreferencedModules.test.ts` — PASS (the new module is referenced once Task 2 imports it; if `noUnreferencedModules` fails here, import the type from `src/main/settingsIpc.ts` or fold Step 5 into Task 2's commit).
- [ ] **Step 5: Commit** `feat(presence): shared work-target types and the "go where she works" setting`.

### Task 2: Daemon port, ToolHost member, brain wiring, runtime lines

**Files:**
- Create: `src/daemon/workPresence.ts`, `src/core/workPresenceHost.ts`
- Modify: `src/core/agentTools.ts` (`ToolHost` ~L252-377: one member), `src/core/brain.ts` (`BrainDeps` ~L184-303: one field; `toolHost()` ~L4498-4767: one spread), `src/daemon/runtime.ts` (3 lines: import ~L253-299; `DaemonUiBridge` ~L338-379; brain deps beside `emit:` ~L3946)
- Test: `tests/workPresenceDaemon.test.ts`, `tests/workPresenceHost.test.ts`

**Interfaces:**
- Consumes: Task 1 types and constants.
- Produces:
  - `src/daemon/workPresence.ts`: `interface WorkPresencePort { show(req: WorkTargetRequest, opts: { away: boolean; signal?: AbortSignal }): Promise<WorkTargetOutcome> }` and `function createDaemonWorkPresence(deps: { uiBridge(): { onWorkTarget?: (t: WorkTarget) => Promise<WorkTargetReply> }; ipc(): { hasReverseRpcClient(capability?: string): boolean; callClient<T>(method: string, params: Record<string, unknown>, opts: { timeoutMs?: number; signal?: AbortSignal; requiredCapability?: string }): Promise<T> } | null; enabled(): boolean; newId?: () => string }): WorkPresencePort`
    - order: `!enabled() || away` → `"gated"` without asking; `uiBridge().onWorkTarget` → race against `WORK_PRESENCE_DAEMON_CAP_MS` (`"timeout"`); else `ipc()?.hasReverseRpcClient(WORK_PRESENCE_CAPABILITY)` → `callClient("ui.workTarget", target, { timeoutMs: WORK_PRESENCE_DAEMON_CAP_MS, requiredCapability: WORK_PRESENCE_CAPABILITY, signal })`, reply re-validated (`outcome` must be one of the three; else `"timeout"`), rejection → `"timeout"`; else `"no-app"`. Never throws.
  - `src/core/workPresenceHost.ts`: `interface ToolPresence { target(req: WorkTargetRequest): Promise<void>; subject(s: WorkSubject): Promise<void>; launch<T>(hint: { appId?: string }, run: () => Promise<T>): Promise<T> }`, `type WorkSubject = { kind: "path"; path: string } | { kind: "ide" } | { kind: "browser" }`, and `function createToolPresence(deps: ToolPresenceDeps): ToolPresence`. In this task only `target` is real (`port.show(req, { away: deps.away() })`, result ignored, errors swallowed); `subject` and `launch` are filled in by Task 4 (stub: `subject` resolves, `launch` returns `run()`).
  - `ToolHost.presence?: ToolPresence` (agentTools.ts).
  - `BrainDeps.presence?: WorkPresencePort`; `toolHost()` adds `...(deps.presence ? { presence: this.toolPresence() } : {})` where a private lazily created `ToolPresence` reads `this.turnAway` live (not copied at build time).
  - runtime.ts: `onWorkTarget?: (target: WorkTarget) => Promise<WorkTargetReply>;` in `DaemonUiBridge`; brain deps `presence: createDaemonWorkPresence({ uiBridge: () => this.uiBridge, ipc: () => this.ipcServer ?? null, enabled: () => <config>.goWhereSheWorks }),` on one line.

- [ ] **Step 1: Write failing tests** — port: disabled → `"gated"` and neither bridge nor ipc called; `away` → `"gated"`; in-process bridge answering `ready` → `"ready"`; bridge never answering → `"timeout"` after 1,500 ms (fake timers); attached client present → `callClient` called with `"ui.workTarget"`, the target, `requiredCapability: "ui-work-presence"`; reply `{ outcome: "weird" }` → `"timeout"`; `hasReverseRpcClient` false and no bridge → `"no-app"`; the target passed has a fresh `targetId` and no extra keys. Host: `target()` passes `away` read at call time (flip `turnAway` between two calls), swallows a rejecting port.
- [ ] **Step 2: Run** `npx vitest run tests/workPresenceDaemon.test.ts tests/workPresenceHost.test.ts` — FAIL.
- [ ] **Step 3: Implement**; add the 3 runtime lines; confirm `wc -l src/daemon/runtime.ts` ≤ 5,494.
- [ ] **Step 4: Run** the tests, `npm run typecheck`, `npx vitest run tests/noUnreferencedModules.test.ts tests/p3ArchitectureBoundaries.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(presence): tools can ask the desktop app to show where they work, with a bounded wait`.

### Task 3: Hands and desktop tools describe their targets

**Files:**
- Modify: `src/core/handsTools.ts` (`operate` steps ~L392-720; `clickOnWords` ~L177-330), `src/core/desktopTools.ts` (`windows` act ~L612-670; `look_at_screen` ~L269-403)
- Test: `tests/handsTools.test.ts`, `tests/desktopTools*.test.ts` (whichever covers `windows` / `look_at_screen`)

**Interfaces:**
- Consumes: `host.presence?.target(req)` (Task 2); after the prerequisite fix, screen-space `Control.rect`.
- Produces: calls, each awaited immediately before the real action and only after that step's own refusal checks have passed (hands-off, anti-cheat, private/forbidden window, foreground re-check):
  - accessibility press / fill of a matched control → `{ kind: "press", windowRect, elementRect }` (`elementRect` only when the control has a rect)
  - double/right click, set-of-marks click, OCR words click, grounder click → `{ kind: "pointer", windowRect, clickPoint, elementRect? }` with `clickPoint` the exact screen point passed to `injector.pointer` (before normalising by layout size)
  - type / key / scroll → `{ kind: "type", windowRect }`
  - any capture of a window (`look_at_screen` on a named window, `clickOnWords`'s capture, set-of-marks capture) → `{ kind: "look", windowRect }` before the capture
  - `windows` focus / minimize / maximize / close → `{ kind: "window", windowRect }`
  - `windowRect` = the target `WindowDetail`'s `{x, y, width, height}`.

- [ ] **Step 1: Write failing tests** (rehearsal on, `AI_CHAN_REHEARSE_DESKTOP=1`, a fake `host.presence` recording calls and an `order` array shared with the fake injector / a11y press):
  - pressing "Save" records `{kind:"press", windowRect:{…}, elementRect:{…}}` **before** the press entry in `order`;
  - a double click records `pointer` with `clickPoint` equal to the rect centre, before the pointer call;
  - typing records `type`; `look_at_screen` on a named window records `look` before the capture;
  - hands-off on → no presence call; anti-cheat locked → no presence call; a private window → no presence call;
  - `host.presence` absent → behaviour and results identical to today (existing tests unchanged).
- [ ] **Step 2: Run** `npx vitest run tests/handsTools.test.ts` (+ the desktop tools test file) — FAIL.
- [ ] **Step 3: Implement** with one small local helper in each file, e.g. `showAt(kind, target, extra?)`, so each call site is one line.
- [ ] **Step 4: Run** the tests and `npx vitest run tests/hands.test.ts tests/som.test.ts tests/p5DirectHandsMissions.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(presence): her hands and window tools say where they are about to act`.

### Task 4: Behind-the-scenes work: IDE windows, browser, late windows

**Files:**
- Create: `src/core/ideWindowMatch.ts`, `src/core/workPresenceWatch.ts`
- Modify: `src/core/workPresenceHost.ts` (fill `subject` and `launch`), `src/core/brain.ts` (the deps passed to `createToolPresence`: layout, IDE clients, own apps, exclusion), `src/core/agentTools.ts` (`run_command` ~L938, `read_file` ~L1083, `write_file` ~L1187, `open_app` ~L1692, `open` ~L1703), `src/core/knowledgeTools.ts` (`find_files` ~L50), the `ide_context` and `browser_tab` tool handlers
- Test: `tests/ideWindowMatch.test.ts`, `tests/workPresenceWatch.test.ts`, `tests/workPresenceHost.test.ts`

**Interfaces:**
- Consumes: `IdeConnectedClientView` (`src/core/ideBridge.ts` ~L155; from the brain via `deps.directHands?.ide?.ideBridge?.listClients()`); `DesktopLayout` / `WindowDetail` (`src/core/desktop.ts`).
- Produces:
  - `function ideFamilyMatches(ide: string, appClass: string): boolean` — `vscode` ↔ `code`, `code-oss`, `codium`, `vscodium`, `cursor`, `code-insiders` (case-insensitive, also the reverse-DNS forms ending in those); `jetbrains-*` / `android-studio` ↔ class starting `jetbrains-` or equal `android-studio`; `neovim` / `unknown` ↔ never.
  - `function findIdeWindow(layout: DesktopLayout, clients: readonly Pick<IdeConnectedClientView, "ide" | "workspaces" | "lastSeenAt">[], path: string | null, isExcluded: (w: WindowDetail) => boolean): WindowDetail | null` — client: the one whose workspace is the longest prefix of `path` (path-segment aware; `path === null` → most recent `lastSeenAt`); windows: non-minimized, not excluded, family match; prefer a title containing the workspace folder's base name, then `active`, then highest `order`.
  - `function watchForNewWindow(opts: { getLayout: () => Promise<DesktopLayout>; before: ReadonlySet<string>; appId?: string; isExcluded: (w: WindowDetail) => boolean; onWindow: (w: WindowDetail) => void; signal: AbortSignal; pollMs?: number; watchMs?: number }): Promise<void>` — first new window id not in `before` (matching `appId` with `.desktop` stripped against `app` case-insensitively, or its last dot-segment, when given), preferring an `active` one; stops on match, timeout or abort.
  - `ToolPresence.subject({kind:"path"|"ide"|"browser"})` → finds the window (layout cached ≤ 2 s) and calls `target({ kind: "datapad", windowRect })`, else nothing. Browser: exactly one non-excluded window whose class is one of `firefox`, `chromium`, `google-chrome`, `brave-browser`, `microsoft-edge`, `vivaldi`, `opera` (any case, any reverse-DNS prefix).
  - `ToolPresence.launch(hint, run)` → snapshot window ids, `await run()`, then start `watchForNewWindow` in the background (aborted at turn end via a signal the brain resets per turn) whose `onWindow` sends `{ kind: "window" }` **without awaiting** the reply; returns `run()`'s result.
  - Call sites: `read_file` / `write_file` (`{kind:"path", path}` of the resolved file), `find_files` (searched folder), `run_command` (its working folder), `ide_context` (`{kind:"ide"}`), `browser_tab` (`{kind:"browser"}`), `open` / `open_app` (`launch`). Each is one line and awaited before the work (except `launch`).

- [ ] **Step 1: Write failing tests** — `findIdeWindow`: two VS Code windows, title of one contains "AI Chan" and path `/p/AI Chan/src/x.ts` with workspace `/p/AI Chan` → that one; path outside all workspaces → null; `/p/AI Chan2/x` does not match workspace `/p/AI Chan`; `jetbrains-rider` client ↔ `jetbrains-rider` window; excluded window skipped; `neovim` → null. `watchForNewWindow` (fake timers): window appears at 800 ms → `onWindow` once; never appears → resolves at 4,000 ms with no call; abort stops polling; `appId: "org.kde.dolphin.desktop"` matches class `org.kde.dolphin` and `dolphin`. Host: `subject({kind:"path"})` emits one `datapad` with the IDE window rect; second call within 2 s reuses the cached layout (layout fn called once); `launch` returns `run()`'s value even when the watcher finds nothing.
- [ ] **Step 2: Run** the three test files — FAIL.
- [ ] **Step 3: Implement**; titles are used only inside `findIdeWindow` and never passed on.
- [ ] **Step 4: Run** the tests and `npx vitest run tests/agentTools*.test.ts tests/knowledgeTools*.test.ts tests/ideBridge*.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(presence): IDE, browser and newly opened windows count as where she works`.

### Task 5: She does not see herself in her screenshots

**Files:**
- Modify: `src/core/handsTools.ts` (`clickOnWords`: OCR filter ~L267, set-of-marks ~L207, grounder ~L297), `src/core/som.ts` (`buildSomMarks` ~L121), `src/core/desktopTools.ts` (`look_at_screen` set-of-marks path ~L340-395)
- Test: `tests/som.test.ts`, `tests/handsTools.test.ts`

**Interfaces:**
- Produces: `buildSomMarks(…, excludeRects?: readonly PresenceRect[])` drops marks whose centre (screen px) lies inside any exclude rect; OCR spots and grounder hits whose screen point lies inside her own window rect are treated as not found. Own window rects = layout windows that `isOwn` (existing own-app / own-pid test) matches.

- [ ] **Step 1: Write failing tests** — a mark centred inside an own-window rect is dropped and numbering stays contiguous; an OCR spot inside her window is not clicked (the click falls to the next spot, or "not found"); a grounder hit inside her window → not clicked.
- [ ] **Step 2: Run** `npx vitest run tests/som.test.ts tests/handsTools.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `fix(sight): her own window is masked out of what she finds on screen`.

### Task 6: Placement geometry

**Files:**
- Create: `src/shared/workPresenceGeometry.ts`
- Test: `tests/workPresenceGeometry.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `PerchDisplay`, `PerchRect` from `src/shared/windowPerching.ts`.
- Produces: `function placeForTarget(input: { target: WorkTarget; stageSize: { width: number; height: number }; reach: StageReachGeometry; displays: readonly PerchDisplay[] }): { stageRect: PerchRect; side: "left" | "right"; handTarget: { x: number; y: number } | null; modelShiftPx: number; lookDir: { dx: number; dy: number } } | null`
  - display: the one whose work area contains the target point (element centre, click point, else window centre); everything clamped inside that work area.
  - `press`: hand target = element centre raised by `min(6, elementRect.height / 4)` px; window placed so the hand target sits at the reaching shoulder + `(±0.75 × radiusPx, −0.1 × radiusPx)` (outward = toward the side the target is on); prefer the side whose stage rect does not cover the target window's interior, else the side with more room; after clamping, reject a side if the hand target is farther than `radiusPx` from its shoulder; both rejected → `null`.
  - `pointer`: stage rect adjacent to `clickPoint` so `clickPoint` is outside the rect by ≥ `POINTER_CLEARANCE_PX` on the reaching side, vertically centred on the reaching shoulder; `modelShiftPx = ±shiftMaxPx` toward that edge; hand target = the canvas edge point (inset 4 px) at shoulder height. If clamping would put `clickPoint` inside the rect, try the other side; else `null`.
  - `press` without `elementRect` (a program that reports no positions): placed and played like `type`.
  - `type`, `window`, `datapad`: stand beside the window (outside it when the display has room, else overlapping its nearer edge by ≤ 40% of stage width), vertically at the window's upper third; `handTarget` null (renderer plays typing / datapad).
  - `look`: like `window` but the stage rect must not intersect `windowRect` at all; if impossible → `null` (caller keeps her where she is, mask applies).
  - `lookDir`: unit-ish direction from the canvas centre to the target point, each component clamped to −1..1.

- [ ] **Step 1: Write failing tests** — fixed cases: KCalc "Six" button `{x:696,y:498,w:99,h:55}` on 1600x900 → stage rect inside the work area, hand target within `radiusPx` of the chosen shoulder; target near the right screen edge → side `right` reaching left (stage to the left); `pointer` fuzz: 2,000 seeded random click points, window rects and two displays (one at negative x) → every non-null placement has `clickPoint` outside `stageRect` by ≥ 8 px and `stageRect` inside one work area; `look` never intersects `windowRect`; `type` on a maximized window overlaps its edge by ≤ 40%; a target on a display too small for the stage → `null`.
- [ ] **Step 2: Run** `npx vitest run tests/workPresenceGeometry.test.ts` — FAIL.
- [ ] **Step 3: Implement** (seeded PRNG in the test, e.g. mulberry32, so failures reproduce).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(presence): where her window goes for each kind of work`.

### Task 7: Perch controller: on-demand visits and travel-only mode

**Files:**
- Modify: `src/shared/windowPerching.ts` (`PerchAnchor` ~L50, `PerchTelemetry` ~L87, status text ~L178, `PerchStepInput` ~L374, `computeTarget` ~L504, `step` ~L766), `src/main/windowPerching.ts` (`WindowPerchController`: `syncGate` ~L517, `stepNow` ~L666, `applyStageRect` ~L1022, `handleGlobalPause` ~L1062, timers ~L1250-1323, `emitState` ~L1329)
- Test: `tests/windowPerching.test.ts`, `tests/p5WaylandCompositorPerch.test.ts`

**Interfaces:**
- Produces:
  - `PerchAnchor` gains `"work-visit"`; `PerchStepInput.visit?: { stageRect: PerchRect } | null`; `computeTarget` returns the clamped visit rect with anchor `"work-visit"`, no cursor dodge, `facingYawDeg` toward the travel direction.
  - `PerchTelemetry.velocity: { x: number; y: number }` (px/s, from the spring state; zero when settled).
  - `PerchGateState.travel: boolean` (the `goWhereSheWorks` setting) — enables visits even when `enabled` (perching) is false.
  - `WindowPerchController.visit(stageRect: PerchRect): boolean` (false when paused, travel off, or backend cannot move), `endVisit(): void`, `isVisiting(): boolean`, `canTravel(): boolean`, and `onVisitSettled(listener: (stageRect: PerchRect) => void): () => void` (fires once each time a visit target is reached within 1.5 px).
  - Travel-only mode: when `enabled` is false and a visit starts, start the KWin bridge (Wayland) or use `setStageBounds` (others) with no layout or cursor polling; after `endVisit()` and arrival home (saved rect), stop the animation timer and, on KWin, restore and stop the bridge. While visiting, the animation interval is 16 ms.
  - Pauses: `handleGlobalPause` also ends an active visit (returns home exactly as today).

- [ ] **Step 1: Write failing tests** (fake timers, fake bridge, `now` injected):
  - perching off, travel on: `visit(r)` returns true, frames move toward `r` at a 16 ms cadence, `onVisitSettled` fires once with `r`; `endVisit()` returns to the saved rect and then no timer is pending (`vi.getTimerCount() === 0`);
  - perching off, travel off: `visit` returns false and starts nothing;
  - KWin backend with perching off: `visit` starts the bridge (`sendMove` called); after return home the bridge is stopped;
  - game starts mid-visit → state `paused`, rect restored home, `isVisiting()` false;
  - perching on: after `endVisit()` she goes back to the active window's title bar;
  - telemetry carries `anchor: "work-visit"` and a non-zero `velocity` mid-flight, zero when settled; no string fields beyond enums.
- [ ] **Step 2: Run** `npx vitest run tests/windowPerching.test.ts tests/p5WaylandCompositorPerch.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS (existing perch tests unchanged).
- [ ] **Step 5: Commit** `feat(perch): she can be sent to a spot on demand, even with perching off`.

### Task 8: Main-process presence controller and wiring

**Files:**
- Create: `src/main/workPresence.ts`
- Modify: `src/main/index.ts` (embedded `uiBridge` ~L2756-2850: `onWorkTarget`; `attachOrStartDaemon` reverse handlers ~L2970-2996: `"ui.workTarget"` and the capability `ui-work-presence` passed via the attach options, not the shared default capability list; brain-event paths ~L2802 / ~L3050: turn-end notifications; `syncWindowPerching` ~L694-771: pass `travel`, construct the controller when travel is on even if perching is off), `src/main/desktopIpc.ts` (handlers `stage:work-presence-ready`, `stage:reach-geometry`, `stage:ui-open-state`), `src/preload/index.ts` and `src/shared/ipc.ts` `AichanBridge` (`onWorkPresence`, `reportWorkPresenceReady`, `reportReachGeometry`, `reportUiOpenState`), `src/daemon/attachedClient.ts` only if the attach options need a hook for extra capabilities
- Test: `tests/workPresenceController.test.ts`, `tests/window.test.ts` (channel handler check passes)

**Interfaces:**
- Consumes: Tasks 1, 6, 7.
- Produces: `class WorkPresenceController` with
  - `constructor(deps: { enabled(): boolean; perch: Pick<WindowPerchController, "visit" | "endVisit" | "isVisiting" | "canTravel" | "onVisitSettled">; pauseReason(): PerchPauseReason; displays(): PerchDisplay[]; toLogical(r: PresenceRect): PresenceRect; stageSize(): { width: number; height: number }; currentStageRect(): PresenceRect | null; reach(): StageReachGeometry | null; uiOpen(): StageUiOpenState; sendToStage(msg: StageWorkPresence): void; now(): number; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout })`
  - `handle(target: WorkTarget): Promise<WorkTargetReply>` — `gated` at once when disabled / paused / `uiOpen().askOpen || logOpen` (and sends `{phase:"work", kind:"datapad"}` so she shows the datapad in place); `cannot-move` when `!perch.canTravel()` or `placeForTarget` returns `null` (sends `{phase:"look", lookDir}` so she looks/points from where she is); otherwise visits, sends `travel` → (`onVisitSettled`) `arrive` → `reach` (with `handTarget` recomputed from the settled stage rect) / `work` / `look`, and answers `ready` when the stage reports ready or at the cap (1,200 ms if the visit had to move ≥ 40 px, else 400 ms). A new `handle()` supersedes a pending one (`ready` at once).
  - `onStageReady(targetId: string): void`, `onTurnEnded(hasReplyText: boolean): void` (→ `done`; return after balloon closed + linger, or linger when no text), `onUiOpenState(s: StageUiOpenState): void` (balloon closing starts the linger), `onPause(): void` (ends visit, resolves pending as `gated`, phase `home`), `dispose(): void`. A 20 s stale-home timer returns her home when no turn-end arrives.
  - In-process: `uiBridge.onWorkTarget = (t) => controller.handle(parseWorkTarget(t)!)` (unparseable → `{outcome:"gated"}`); attached: reverse handler `"ui.workTarget"` the same.

- [ ] **Step 1: Write failing tests** with fakes for perch, timers and stage:
  - happy path press: phases `travel`, `arrive`, `reach` in order; reply `ready` after `onStageReady`; reply never later than 1,200 ms when the stage never reports;
  - in-window reach (stage already there): reply by 400 ms;
  - disabled / paused / ask open → `gated` with zero perch calls; portal-only (`canTravel` false) → `cannot-move` and a `look` message with a `lookDir`;
  - two targets 50 ms apart → first reply `ready` immediately when the second arrives, one continuous visit (no `return` between);
  - pause mid-flight → pending resolves `gated`, `endVisit` called, phase `home`;
  - turn ended with reply text → `done`, no `return` until `onUiOpenState({balloonOpen:false})` + 2,500 ms; without text → `return` 2,500 ms after turn end; a target during the linger cancels the return;
  - no turn-end at all → `return` 20 s after the last target;
  - Windows mixed-DPI: `toLogical` is applied to `windowRect`, `elementRect` and `clickPoint` before placement (spy);
  - every `sendToStage` payload has only the `StageWorkPresence` keys and no strings except enums / `targetId`.
- [ ] **Step 2: Run** `npx vitest run tests/workPresenceController.test.ts` — FAIL.
- [ ] **Step 3: Implement** the controller, then the wiring in `index.ts`, `desktopIpc.ts` (each handler parses with Task 1's `parse*` and checks `fromMainWindow(event)`), preload and `AichanBridge`.
- [ ] **Step 4: Run** the test, `npx vitest run tests/window.test.ts tests/p3IntegrationWiring.test.ts tests/p4IntegrationWiring.test.ts`, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(presence): the desktop app sends her to her work and tells the daemon when she is there`.

### Task 9: Two-bone arm IK (pure)

**Files:**
- Create: `src/shared/armReachIk.ts`
- Test: `tests/armReachIk.test.ts`

**Interfaces:**
- Produces: `type Vec3 = readonly [number, number, number]`, `type Quat = readonly [number, number, number, number]` (x, y, z, w); helpers `quatFromTo(a: Vec3, b: Vec3): Quat`, `quatMul(a: Quat, b: Quat): Quat`, `quatInvert(q: Quat): Quat`, `quatSlerp(a: Quat, b: Quat, t: number): Quat`, `rotateVec(q: Quat, v: Vec3): Vec3`; and `function solveTwoBoneArm(input: { shoulder: Vec3; target: Vec3; upperLen: number; lowerLen: number; pole: Vec3; parentWorldRot: Quat; upperRestDir: Vec3; lowerRestDir: Vec3; minElbowDeg?: number }): { upperLocal: Quat; lowerLocal: Quat; elbow: Vec3; wrist: Vec3; reached: boolean }`
  - `upperRestDir` is the shoulder→elbow rest direction in the parent's space; `lowerRestDir` the elbow→wrist rest direction in the upper arm's space (rest rotations are identity for MMD and normalized VRM, so local rotation = from-to of rest direction to desired direction, expressed in the parent's current frame).
  - Out of reach → arm straight toward the target at `upperLen + lowerLen − ε`, `reached: false`. Elbow bend never below `minElbowDeg` (default 4°) so the pole decides the bend plane.

- [ ] **Step 1: Write failing tests** — reachable targets (seeded random, 500 cases, identity and random `parentWorldRot`): forward kinematics from `upperLocal`/`lowerLocal` puts the wrist within 1e-4 × arm length of the target; elbow lies on the pole side of the shoulder→target line; unreachable → `reached === false` and wrist direction equals target direction (cosine > 0.9999); target at the shoulder and pole parallel to the reach → finite numbers (no NaN); `quatFromTo` of opposite vectors returns a valid unit rotation.
- [ ] **Step 2: Run** `npx vitest run tests/armReachIk.test.ts` — FAIL.
- [ ] **Step 3: Implement** (law of cosines for the elbow angle; the bend plane from the pole projected off the reach axis).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(avatar): two-bone arm reach solver`.

### Task 10: Renderer: hand reach on the model

**Files:**
- Create: `src/renderer/src/avatarReach.ts`
- Modify: `src/renderer/src/stage.ts` (`Rig` ~L724: two optional members; MMD rig ~L4217-4290 and VRM rig ~L3800-3830: implement them; arm block ~L5448-5499: blend; gaze block ~L5116-5148: eyes on the hand while reaching; new public `setWorkPresence`, `getReachGeometry`, `onReachReady`), `src/renderer/src/main.ts` (wire `bridge.onWorkPresence?.(…)`, report reach geometry after model load / framing change and ready), `tests/helpers/stageStandIn.ts`
- Test: `tests/avatarReach.test.ts` (pure parts), `tests/avatarReachStage.test.ts` (headless `NullEngine`, built-in `ai-navigator.pmx` like `p1EmbodimentStageReal`)

**Interfaces:**
- Consumes: Task 9; `StageWorkPresence`, `StageReachGeometry` (Task 1).
- Produces:
  - `Rig.getBoneWorld?(bone: RigBoneKey): { position: Vector3; rotation: Quaternion } | null` and `Rig.getBoneRestDir?(bone: RigBoneKey): Vector3 | null` (rest direction from this bone to its child arm bone, in this bone's parent space; for `leftArm`/`rightArm` → elbow, `leftElbow`/`rightElbow` → wrist). MMD via `runtimeBones[i].getWorldMatrixToRef` / rest matrices; VRM via `humanNodes` world matrices and rest local positions; GLB and sprite2d leave them undefined.
  - `Rig.setFingerPose?(side: "left" | "right", pose: { index: number; others: number; thumb: number })` (curl 0..1; MMD `左人指１-３` etc., VRM `leftIndexProximal` etc.).
  - `class AvatarReach { setTarget(t: { canvas: { x: number; y: number }; side: "left" | "right" } | null): void; update(dt: number, ctx: { rig: Rig; camera: Camera; canvasSize: { width: number; height: number }; reducedMotion: boolean }): { arm: "left" | "right" | null; upper: Quaternion | null; lower: Quaternion | null; weight: number; gaze: { x: number; y: number } | null } ; readyFraction(): number }` — canvas → world at the current wrist depth (`Vector3.Unproject`), blend in over 0.35 s (ease-out; no overshoot under reduced motion), hold, blend out over 0.3 s when the target is cleared.
  - `Stage.setWorkPresence(msg: StageWorkPresence): void`, `Stage.getReachGeometry(): StageReachGeometry | null` (shoulders projected to canvas px, `radiusPx` = projected upper+lower length, `shiftMaxPx` = 90), `Stage.onReachReady(listener: (targetId: string) => void): () => void` (fires when `readyFraction ≥ 0.9`, or at once when the rig has no `getBoneWorld`).
  - Screen side → arm: target on the canvas's left (screen) is reached with her **right** arm (she faces the viewer); `modelShiftPx` translates the model root sideways while reaching.
  - sprite2d / GLB without bone access: `play("point")` toward the side, ready at once.

- [ ] **Step 1: Write failing tests** — pure: side → arm mapping; blend weight 0 → 1 over 0.35 s and back; reduced motion never exceeds 1. Headless stage: after `setWorkPresence({phase:"reach", handTarget, side:"left", …})` and 0.5 s of frames, the projected right wrist is within 12 px of `handTarget` for a reachable target; `getReachGeometry()` returns finite shoulders inside the canvas and `radiusPx > 10`; `onReachReady` fires with the `targetId`; swapping the model during a reach ends it and the next frame's arm rotations are finite (Review Focus); clearing the target returns the arm to the gesture pose within 0.4 s.
- [ ] **Step 2: Run** `npx vitest run tests/avatarReach.test.ts tests/avatarReachStage.test.ts` — FAIL.
- [ ] **Step 3: Implement**; update the stand-in with the three new methods.
- [ ] **Step 4: Run** the tests and `npx vitest run tests/p1EmbodimentStageReal.test.ts tests/characterState.test.ts tests/p0VoiceStageUx.test.ts tests/p3ControlsIslandPolish.test.ts tests/uiDomSafety.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(avatar): her hand reaches the real spot she is about to press`.

### Task 11: Renderer: flight, datapad, typing, "done", and the held balloon

**Files:**
- Create: `src/renderer/src/avatarTravel.ts`
- Modify: `src/renderer/src/stage.ts` (add travel terms to the hips / upper / leg / arm sums the way `seatedPeek` terms are added; datapad prop held at chest height while `work` + `datapad`; typing motion for `work` + `type`; "done" = nod + perk; fade under reduced motion; keep `stir()` / lively pacing during trips), `src/renderer/src/main.ts` (`updateLayout` ~L389: an `away` flag beside `avatarOnly` → compact while phase ∈ travel/arrive/reach/work/look; `showBalloon` ~L518 defers while away and shows held text at `done`; report `StageUiOpenState` on every ask/log/balloon open/close)
- Test: `tests/avatarTravel.test.ts`, `tests/workPresenceRendererLayout.test.ts` (renderer harness or a focused unit around the layout decision)

**Interfaces:**
- Produces: `function computeTravelPose(input: { phase: WorkPresencePhase; velocity: { x: number; y: number }; secondsInPhase: number; reducedMotion: boolean }): { hipsPitchDeg: number; hipsRollDeg: number; upperPitchDeg: number; bodyYawDeg: number; legTrailDeg: number; armsBackDeg: number; liftPx: number; opacity: number }` — take-off crouch-and-lift over 0.25 s at `travel` start; lean ∝ speed (pitch up to 18°, roll up to 12° toward the horizontal velocity, saturating at 1,200 px/s); landing settle 0.3 s at `arrive`; all zero at `home`; reduced motion: all angles zero, `opacity` 1 → 0 over 0.15 s at `travel`, 0 → 1 over 0.15 s at `arrive`.
- Renderer layout rule: `wanted = avatarOnly || away ? "compact" : …` (existing branches unchanged).

- [ ] **Step 1: Write failing tests** — `computeTravelPose`: zero at home; lean sign follows velocity sign; saturation at 1,200 px/s; reduced motion → zero angles and the opacity ramp; landing settles to zero by 0.3 s. Layout: away + balloon text arriving → layout stays `compact` and the text is shown at `done`; ask open → a `StageUiOpenState` report with `askOpen: true`.
- [ ] **Step 2: Run** `npx vitest run tests/avatarTravel.test.ts tests/workPresenceRendererLayout.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests and the Task 10 stage tests — PASS.
- [ ] **Step 5: Commit** `feat(avatar): she flies to her work, works on a datapad, and speaks up when done`.

### Task 12: Look at him while he speaks to her; the settings toggle

**Files:**
- Modify: `src/main/voiceControl.ts` (`sendVoice` ~L778; `handleUtterance` accepted-by-name ~L1114-1117), `src/shared/ipc.ts` (`VoiceEvent` ~L273: `state` gets `forHer?: boolean`; new `{ type: "addressed" }`), `src/renderer/src/main.ts` (`setVoiceState` ~L1980, `onVoiceEvent` ~L2019, chat input typing), `src/renderer/src/stage.ts` (gaze tier "user": above the cursor tier, below an active reach; webcam / hologram face when active), `tests/helpers/stageStandIn.ts`; settings UI: `src/renderer/settings.html` (beside `#windowPerching` ~L771), `src/renderer/src/settings.ts` (~L338-343, `toggles` ~L483), `tests/settingsPageControls.test.ts` (~L228 map)
- Test: `tests/voiceControl*.test.ts` (whichever covers `handleUtterance`), `tests/lookAtUserStage.test.ts` (headless stage), `tests/settingsPageControls.test.ts`

**Interfaces:**
- Produces: `forHer = !nameRequired() || conversationOpen()` on every `state` event; `{type:"addressed"}` when an utterance is accepted by name; `Stage.setUserAttention(source: "voice" | "typing", active: boolean): void` — active while voice `hearing`/`transcribing` with `forHer`, for 2.5 s after `addressed`, or while the chat input has focus and its text changed in the last 1 s; ends `LOOK_AT_USER_TAIL_MS` after the last activity. Settings: a "Go where she works" checkbox bound to `goWhereSheWorks`.

- [ ] **Step 1: Write failing tests** — voice: with `needsName` on and no name, `state: hearing` carries `forHer: false` and no `addressed` follows a TV transcript; a transcript starting with her name emits `addressed`; with always-listening and no name rule, `forHer: true`. Stage: user attention on → head/eye target is straight ahead (|x| < 0.05) even with a fresh desktop cursor at the edge; an active reach keeps the eyes on the hand; attention off → returns to the cursor after 1.5 s. Settings: the checkbox exists, reads `goWhereSheWorks`, and a change sends `{ goWhereSheWorks: false }`.
- [ ] **Step 2: Run** the three test files — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(avatar): she looks at him when he speaks to her; setting to keep her home`.

### Task 13: Real check, performance, docs, full suite, review

**Files:**
- Modify: `CHANGELOG.md` (`[Unreleased]` › Added), `README.md` (generated counts, if the README generator changes them), `docs/EXPERIMENTAL.md` only if it lists stage layers / embodiment features

- [ ] **Step 1: Build** `env -u ELECTRON_RUN_AS_NODE npx electron-vite build`.
- [ ] **Step 2: Real check on the invisible desktop** (requires the prerequisite fix merged in): `scripts/test-desktop.sh` with `NEST_W=1600 NEST_H=900`, `ASTRA_NAVI_NO_OS_KEYRING=1`, a scratch `ASTRA_NAVI_PASSPHRASE`, throwaway `AI_CHAN_DATA_DIR` / `AI_CHAN_WORKSPACE`, `AI_CHAN_MODELS_DIR=~/.local/share/ai-chan/models`, `AI_CHAN_REHEARSE_DESKTOP=1`, a config with `hands.inPrograms: true`; start `kcalc` and the app (`npx electron . --ozone-platform=wayland`), drive one turn ("press 7 in the calculator") through the window (`AI_CHAN_DEBUG_SAY`) or `npm run chat` attached to the app's daemon, and capture `spectacle -b -n -f` frames at ~0.2 s (take-off), ~0.6 s (mid-flight), arrival, and hover. Pass: her window ends beside KCalc, the hand is over the "7" button in the hover frame, she returns to her corner after the linger. Repeat with a double-click case and check the hand stops beside the click point and the click is not refused. Keep the frames in the session scratchpad (not the repo).
- [ ] **Step 3: Performance:** `[stage] N frames a second` lines (`AI_CHAN_DEBUG=1`) and `ps -o %cpu` of the app at rest before and after the feature (same build with the setting off vs on): rest numbers within noise; during a trip the stage runs lively and the perch timer at 16 ms only for the trip.
- [ ] **Step 4: CHANGELOG** entry under Added: "She goes where she works: when a task touches a window she flies there, her hand hovers over the button she is about to press, behind-the-scenes work shows on a datapad, and she looks at you when you speak to her. Settings → Go where she works (on by default)."
- [ ] **Step 5: Full suite:** `npm run typecheck && npm run lint && npm test && npm run test:e2e` — all green except known flakes named in project memory; `wc -l src/daemon/runtime.ts` ≤ 5,494.
- [ ] **Step 6: Whole-branch review** (`feature-dev:code-reviewer`, most capable model) with the spec and this plan; fix high-priority findings; re-run Step 5.
- [ ] **Step 7:** Update the board, then ask Brandon before pushing `feat/avatar-presence` and opening a PR into `next` (body: limits — chat turns only, missions/workflows next; GNOME without extension cannot travel; programs without accessibility get no precise hover).
