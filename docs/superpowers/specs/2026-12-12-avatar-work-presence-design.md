# Avatar work presence: she goes where she works

Date: 2026-12-12. Branch `feat/avatar-presence` (from `next`). Part 1 of 3 of Brandon's
"live presence" request; parts 2 (gestures and body language) and 3 (personality that learns
his preferences) get their own designs later.

## Intent

Brandon wants Astra Navi to feel present on his screen like a real companion and assistant,
not a figure parked in a corner. In his words: when she works in an IDE, her 3D avatar moves
to the IDE; when she opens or selects a folder, her hands hover over the folder "as if
actually opening it itself"; she looks toward him when he talks to her; she is fully 3D and
responsive.

Success: he watches her do a task and can follow it by watching *her*: she flies to the
window, her hand goes to the thing she is about to press, she presses it, she comes back,
and when he speaks she turns and looks at him. It must never get in his way or break her work.

## What exists today (on `next` at 61e575a6)

- **Renderer** (`src/renderer/src/stage.ts`, Babylon.js + babylon-mmd; VRM via
  `vrmLoader.ts`; GLB fallback; 2D sprite rig). The stage is a small transparent always-on-top
  BrowserWindow: the 3D canvas is 280x430 pinned bottom-right; the window grows to 440x820
  (balloon) or 760x820 (log) up and to the left (`src/shared/ipc.ts` `WINDOW_*`). Clicks pass
  through everywhere except her silhouette (`hitTestSilhouette`, `setIgnoreMouseEvents`).
- **Built-in model** `assets/models/ai-navigator/ai-navigator.pmx`: original chibi, 95 bones,
  standard MMD names: shoulders, arms, arm twist, elbows, wrist twist, wrists, five fingers per
  hand, both eyes, leg IK. No arm IK; 25 face morphs.
- **Gestures** (`src/shared/gestures.ts`): nod, shake, perk, wave, think, point, shrug, salute,
  cheer, bow, as scalar channels driving hardcoded arm Euler angles (`stage.ts` ~5448-5499).
  `point` has no target. No arm IK anywhere. No locomotion in the scene.
- **Gaze** (`stage.ts` ~5116-5148, springs in `avatarAnimator.ts`): priority hologram/webcam
  gaze → desktop cursor direction (12 Hz) → `gazeTarget`. When he talks, `setListening(true)`
  only raises "attention" (a lean-in); she does not look at him.
- **Window perching** (`src/main/windowPerching.ts`, pure engine `src/shared/windowPerching.ts`),
  opt-in, default off: glides her window onto the active window's title bar with critically
  damped springs, ~30 Hz (`ANIMATION_INTERVAL_MS = 33`). Backends: KWin script on KDE Wayland
  (`sendMove`), `setBounds` on X11 / Windows / macOS, compositor bridges for Hyprland / Sway /
  GNOME extension; `portal-only` (GNOME Wayland without the extension) cannot move her. Pause
  rules (`resolvePerchPauseReason`): hands-off, screen locked, game, hidden, solid-docked,
  fullscreen target, private target, user dragging. Telemetry to the renderer is geometry-only
  (`PerchTelemetry`). There is no way to send her to a chosen rect: she follows the focused window.
- **Datapad prop** exists (`ensureTransientProps`, translucent box, shown during missions).
- **Tool activity** reaches the renderer only as `BrainEvent {type:"activity", label}` (free text,
  regex-classified by `resolveToolActivityChoreography`). `characterState.ts` defines
  `tool_started` / `voice_listening` events that nothing dispatches in production.
- **Where her actions land on screen** is known inside the tools, not the loop:
  `src/core/handsTools.ts` (`operate`) matches a control with a screen `rect` from AT-SPI /
  UIA (`hands/hands.py` asks `get_extents(SCREEN)`); `desktopTools.ts` (`windows`, `open_app`)
  has the window layout (`WindowDetail` x/y/width/height).
- **BrainEvents reach the window by two paths**: in-process daemon (`uiBridge.onBrainEvent`,
  `src/main/index.ts` ~2802) and attached daemon (`attachedClient.onEvent`, ~3050). Both forward
  every `BrainEvent` to the renderer and to `voice`.

## Goals (part 1)

1. **Travel.** When her work touches a window, she flies there: take-off, a flight pose that
   leans into the motion and turns toward where she is going (hair and skirt physics react),
   landing beside the spot. Her window glides; the flight is played inside it.
2. **Reach.** When she works a program's controls (`operate`), her hand reaches out and hovers
   over the exact control just before it is pressed, her eyes on her hand. Typing gets a typing
   pose at the window; window actions (focus, maximise…) get a gesture at the window.
3. **Behind-the-scenes work (his choice "A").** For work with no on-screen spot (reading files,
   commands, web search), she does not pretend to touch anything: she goes to the window the work
   belongs to when there is one (IDE for `ide_context`, browser for `browser_tab`), otherwise
   stays where she is, and works on a floating datapad.
4. **Return.** After the turn's last action she lingers a beat (small "done" gesture), then flies
   home: her saved corner, or her perch if perching is on.
5. **Look at him.** While he is speaking to her (voice state `hearing` / `transcribing`) or
   typing in her chat box, she turns to face him and looks out of the screen at him; with the
   webcam option on (hologram / webcam presence), at his actual face. This outranks the cursor gaze.
6. **Setting.** A new switch "Go where she works", separate from perching, **on by default**.

## Non-goals (part 1)

- A full-screen overlay window or a window that stretches over the flight path (approaches 2
  and 3 below). Walking along the taskbar / desktop floor.
- Doing hidden work through the real GUI so the hands have something to touch (his choice: no).
- The gesture overhaul and personality learning (parts 2 and 3).
- Phone, watch, and Live2D. The 2D sprite rig gets only the fallbacks listed below.

## Anti-goals (a failure even if it "works")

- Taking keyboard focus, or ever activating her own window while moving.
- Catching his clicks outside her silhouette, or covering what he is working on for longer
  than the task needs.
- **Making one of her own clicks fail.** On KDE, `windowAt` (`src/core/desktop.ts:1305`) is a
  geometry hit test that counts her own window, and `assertSafeDesktopDispatch` refuses a
  pointer click when the window at the point is not the target. Her window must therefore
  never contain a point the virtual pointer is about to click (see Placement). The safety
  check is not to be weakened to make this easier.
- Slowing her work noticeably: waits for the avatar are bounded and skipped when nobody can see her.
- Visiting private or excluded windows, or sending window titles, app names, process ids or
  window ids to the renderer, the action log, the journal, or the phone.
- Spending GPU or timers while idle: nothing new runs between trips.
- Pretending: no reach toward a spot that is not the real target.

## Constraints

- Features go to `next` (main is in the 1.0.0-beta.1 freeze). Never push or merge without
  Brandon's OK.
- `src/daemon/runtime.ts` is capped at 5,500 lines (~9 lines free; tests
  `noUnreferencedModules.test.ts`, `p3ArchitectureBoundaries.test.ts`); `src/main/settingsIpc.ts`
  capped at 2,800. Every new `src` module must be imported from an entrypoint; zero value-import
  cycles. `src/shared` stays pure (no Node, no DOM).
- Tests that pin the stage: headless `Stage` with `NullEngine` (e.g. `characterState.test.ts`,
  `p1EmbodimentStageReal`), `tests/helpers/stageStandIn.ts` (every new `Stage` method `main.ts`
  calls must exist there or be called with `?.`), `p0VoiceStageUx` (no synchronous `readPixels`),
  `p3ControlsIslandPolish` / `uiDomSafety` (no unsafe HTML sinks), `p1EmbodimentUnit` (pins
  `resolveToolActivityChoreography`).
- Shared files with other sessions (see `.claude/coordination/BOARD.md`): the self-repair session
  owns the tool-loop lifecycle event in `sharedToolLoop.ts` (agreed shape
  `onToolLifecycle?(e)` with `{callId, tool, phase, status?}` and `currentToolCallId()` via
  AsyncLocalStorage). This design does **not** depend on it; it may use it later.
- Platforms: everything must degrade safely where her window cannot move (`portal-only`),
  where accessibility gives no rects, and on the 2D sprite rig.

## Approaches considered

1. **Move her small window (chosen).** Extend perching with an on-demand "visit" target; the
   window glides, and the flight, landing and arm reach are animated inside her 280x430 canvas.
   Builds on the tested perch backends and pause rules; cheap on the GPU he shares with Unreal.
   Cost: her window moves rigidly (no swooping in depth); her reach is limited to her window,
   so the window is parked where her hand lands on the target.
2. **One transparent window over the whole screen.** Smoothest, true perspective, reach
   anywhere. Rejected: a full-screen WebGL layer every frame on a shared GPU; a click-through
   shape that must follow her each frame (fragile on Wayland); rebuilding most of the 5.7k-line
   stage, the balloon and the controls; a full-screen always-on-top window interferes with games
   and screen sharing; and the `windowAt` rule above would refuse every pointer click on screen.
3. **Hybrid stretch window** (small at rest, stretched over the path during a trip). Smooth
   flight, cheap at rest; rejected for now as the most complex and the easiest to get subtly
   wrong (invisible resize per desktop). Can be layered on top of 1 later if 1 feels stiff.

Brandon handed the "how" to me; the pick of 1 is my call, stated to him with the others.

## Design

### Data: the work target (shared, pure)

New `src/shared/workPresence.ts` (no Node/DOM imports):

```ts
type WorkTargetKind =
  | "press"         // accessibility press/fill of a known control: hand may hover over it
  | "pointer"       // virtual-pointer click (double/right, set-of-marks, words on screen)
  | "type"          // keys/typing into the window
  | "window"        // window action (focus, maximise; open / open_app's new window)
  | "look"          // about to capture this window: stand clear of it, eyes on it
  | "datapad";      // behind-the-scenes work tied to a window (IDE project work, browser_tab)

interface WorkTarget {
  targetId: string;            // fresh random id per emit
  kind: WorkTargetKind;
  windowRect: Rect;            // desktop layout units, same space as the perch layout
  elementRect?: Rect;          // the control's rect, when known
  clickPoint?: { x: number; y: number }; // for "pointer": the exact spot that will be clicked
}
```

**How it reaches the desktop app (revised while planning, 2026-12-12):** not as a broadcast
`BrainEvent`, but as a question the daemon asks the desktop app and waits on, the way it already
asks for permission and browser searches (`DaemonUiBridge` callbacks in-process, reverse RPC
`ipcServer.callClient` for an attached app). In-process: `DaemonUiBridge.onWorkTarget?(t):
Promise<WorkTargetReply>`; attached: reverse call `ui.workTarget` to the client that announced the
`ui-work-presence` capability. The reply is `{ outcome: "ready" | "cannot-move" | "gated" }`. So the
target never goes to the phone/station, the CLI, the action log or the journal; with no desktop app
attached nothing is asked and nothing waits. Geometry only: no names, titles, ids or text.

### Emitting targets (daemon / core)

- `ToolHost` (`src/core/agentTools.ts`) gets one optional method
  `showWorkTarget?(t: Omit<WorkTarget, "targetId">): Promise<void>`. The brain implements it:
  emit the `BrainEvent`, then wait for the avatar to be ready (below), bounded.
- Call sites:
  - `handsTools.ts` `operate`: after a control is matched and **before** the press / fill /
    pointer click: `press` with `elementRect` for accessibility presses and fills; `pointer`
    with `clickPoint` (and `elementRect` when known) for the double/right-click, set-of-marks and
    words-on-screen click paths; `type` for type/key/scroll. Uses the target window's rect from
    the layout the tool already fetched.
  - `desktopTools.ts` `windows` (act on a window): `window`.
  - **Windows that appear after a tool returns.** `open` (files, folders, links; fire-and-forget
    `xdg-open`, `src/core/agentTools.ts` ~1703) and `open_app` (fire-and-forget `gtk-launch`,
    `src/core/apps.ts` ~147) do not wait for their window. After either returns, a small
    daemon-side watcher (new, `src/core/workPresenceWatch.ts`) polls the layout every ~400 ms
    for up to 4 s for a new window (not in the layout before the call; for `open_app`, matching
    the launched app's class) and emits `window` for it when it appears. These late targets get
    **no wait** (the tool has already returned). The watcher stops at turn end.
  - **IDE work (his example).** File and command work inside a project an open IDE shows sends her
    to that IDE window, as `datapad`: `read_file`, `write_file`, `find_files` and `run_command`
    when the path (or the command's working folder) is inside a workspace folder of a connected
    IDE client (`IdeConnectedClientView`, `src/core/ideBridge.ts` ~155), and `ide_context`.
    (RB38, his yes on 2026-12-15: the folders come from `listPresenceClients()`, every folder the
    IDE has open, because the allowed-roots list keeps only folders inside her own workspace by
    default. Her presence reads that view to pick the window she goes to, and `openLocation`
    reads it only to choose which session opens a file that an approved build root already
    permits (G30, 8B-3b); that request carries only the file's path, line and column. These
    folders grant nothing by themselves: never use them for a permission, a tool's workspace, a
    context answer or a log line.) The
    client record has no window, so a new matcher (`src/core/ideWindowMatch.ts`) finds it in the
    layout: windows whose app class belongs to that IDE family (VS Code / Code-OSS / Cursor /
    VSCodium classes; `jetbrains-*`), preferring the one whose title contains the workspace
    folder's base name, then the most recently active of them; none found → no emit (datapad in
    place). Titles are used only inside the daemon for this match and never leave it.
  - `browser_tab`: `datapad` with the browser window's rect when the layout has exactly one
    window of the browser the tab bridge reports; otherwise no emit.
- Never emit when the target window is private or excluded (`ExclusionPolicy` /
  `isPrivate`), when hands-off is on, or when the anti-cheat guard is locked (the tool refuses
  anyway). Emits also happen in rehearsal (`AI_CHAN_REHEARSE_DESKTOP=1`), which makes this testable.
- **AT-SPI rects on KDE Wayland are window-relative (verified 2026-12-12).** In
  `scripts/test-desktop.sh`, KWin placed KCalc at (480, 196) 640x508, yet `hands.py`
  `get_extents(SCREEN)` gave its buttons (8, 154), (216, 274)…, and KWrite's "File" menu item
  (0, 0): relative to the window's client area, because a Wayland client does not know its own
  position. So before use, a rect is converted to screen space in one helper: client-area
  origin (KWin `clientGeometry`, which the layout query does not report today; add it, or the
  frame-to-client offset) + the relative rect. Detection: on a Wayland session, treat AT-SPI
  rects as relative; on X11 / Windows UIA / macOS they are already screen-absolute (check each
  once in its test). GTK apps on Wayland are expected to behave the same; check one (e.g.
  gnome-calculator if installed) in the test desktop.
- **Pre-existing bug found by that check (not part of this feature):** the double/right-click
  path in `handsTools.ts` (~L662-701) uses the control's rect as screen coordinates for
  `getWindowAt` and `injector.pointer`. On KDE Wayland that points at the wrong place: the
  click lands elsewhere, or is refused as "covered". It belongs in its own small fix PR to
  `main` (fixes are allowed in the freeze), using the same conversion helper; this feature then
  builds on it.

### The bounded wait ("her hand is there before the press")

So that the hand really hovers before the folder opens, the tool waits briefly for the avatar.
`showWorkTarget` resolves when the desktop app answers, or after a cap. The desktop app answers
`ready` once the hand is in place (or the window has settled for kinds without a reach), and never
later than **1,200 ms** when she has to fly to a new window or **400 ms** for a reach within the
window she is already at (it answers at the cap if she is not there yet). The daemon keeps its own
safety cap of 1,500 ms in case an answer is lost. No wait at all when: the setting is off, presence
is paused (game, fullscreen, hands-off, screen locked, private target; the app answers `gated` at
once), no desktop app is attached (headless daemon, CLI), the turn came from another device
(`turnAway`: nobody is at the PC), or the avatar cannot move (`cannot-move`). Daemon side this is a
small new module (`src/daemon/workPresence.ts`) handed to the brain as a dependency; `runtime.ts`
gets three lines (an import, the `DaemonUiBridge` field, the brain dependency).

(The caps are my call: long enough for a ~1 s flight, short enough that ten presses in one
window add ~4 s at most. They are constants, easy to tune once Brandon has watched it.)

### Her bubble and message box during trips (his choice "A": she flies light)

Her reply balloon, message box and log are part of her window, which grows from compact
(280x430) to balloon (440x820) or log (760x820) up and to the left whenever one is showing
(`src/renderer/src/main.ts` `updateLayout`, ~388). Rules:

- **She does not leave while he is typing or reading:** if the message box (`askForm`) or the log
  is open, no trip starts; targets in that time get the datapad in place and no wait. A trip
  starts with the next target after both have closed.
- **During a trip and while working away from home, her window stays compact.** The renderer
  holds the balloon back while presence is in `travel` / `arrive` / `reach` / `work` /
  `look` phases (a new "away" flag beside `avatarOnly` in `updateLayout`); streamed reply text is
  kept and not lost; her voice carries on as normal. Placement therefore only ever handles the
  compact size.
- **When her work is done** (the `done` phase, after the turn ends), the balloon opens where she
  is, showing the reply. Her window grows up and left as today; the perch engine clamps it on
  screen, and she may shift a little, which is fine because no reach is active then.
- **Going home (RB34):** once the balloon is reported open after `done`, she stays until it
  closes plus the 2.5 s linger, or until a reading cap of 8 s (`WORK_PRESENCE_READ_MS`) from that
  first report, whichever comes first. She then flies home with the balloon still open: it is
  part of her window and rides home with it, and it is never hidden to make her leave. With no
  reply text she goes home 2.5 s after the turn ends as before; if the balloon is never reported
  open, 20 s after the turn ends. A new target while the balloon is open keeps her there: the
  pending return is cancelled, the balloon is held back and the trip begins.

### Her own pixels in her screenshots

`look_at_screen`, clicking by words (OCR), set-of-marks and the visual grounder capture the whole
screen (`src/core/sight.ts` ~600, `captureWholeScreen`); nothing hides her window, and this
design parks her at the window she is working in. Two rules keep her from seeing herself:

1. **Mask:** sight results (OCR words, marks, grounder hits) whose centre lies inside her own
   window's rect are dropped. Her rect comes from the same layout query (her window is the own-app
   window already excluded elsewhere). This also fixes the same problem in her home corner today.
2. **Step clear before looking:** before a capture of a window she is visiting, the tool sends a
   `look` target (new kind) for that window; she moves to a placement that does not overlap the
   window's rect (beside it, eyes on it), with the same bounded wait as a trip. If no
   non-overlapping placement fits on that display, the mask alone applies.

No hiding or fading during captures (it would flicker while he watches and needs a round trip
per capture on every platform).

### Missions and workflows

The first build covers chat turns. Missions and workflows that drive the real desktop
(`missionPlan.ts` `operate` / `ide` steps; `workflowRunner.ts` ~4969 builds its own hands tools
and host) follow as a second step with the same pieces: their tool hosts implement
`showWorkTarget`, their targets reach the desktop app through the same `ui.workTarget` question, and
"work is over" is the step finishing plus the linger. When a chat turn and a mission both have
a target, the chat turn wins; the mission's targets are dropped (not queued) while a chat turn
is working.

### Main process: the presence controller

New `src/main/workPresence.ts` (`WorkPresenceController`), fed from both BrainEvent paths in
`src/main/index.ts` (a few lines each). It:

1. Gates: setting on; not paused (reuse `resolvePerchPauseReason` inputs: hands-off, screen
   locked, game, hidden, solid-docked, fullscreen target, user dragging); backend can move the
   window. If gated, it answers `ready` at once with `cannotMove` so the tool does not wait.
2. Converts the target from layout units to her window's coordinate space the same way the
   perch controller does (`convertPhysicalWindowRectToDip` on Windows; logical on KWin).
3. Computes her window placement with pure geometry (`src/shared/workPresenceGeometry.ts`, below).
4. Asks the perch controller to **visit** that rect (new API, below) and watches it settle.
5. Sends the renderer `stage:work-presence` (new channel, preload method, `AichanBridge` type):
   `{ phase: "travel" | "arrive" | "reach" | "work" | "done" | "return", kind, handTarget?: {x, y}
   (in canvas pixels), side: "left" | "right", windowDir?: {dx, dy} }`. Geometry only.
6. When the renderer reports the hand in place (`stage:work-presence-ready {targetId}`; or the
   window settled for `window` / `type` / `look` / `datapad` kinds), answers the daemon's pending
   `ui.workTarget` / `onWorkTarget` call with `ready` (or at the cap).
7. After the turn ends (`status idle`, `reply-end`, or `error`), sends `done` (the renderer plays
   the "done" gesture and opens the held balloon). It ends the visit (`return`) once the balloon has
   closed plus a **2.5 s linger**, or **8 s** after the balloon was first reported open, whichever
   comes first (RB34; the balloon stays open and goes home with her), or 2.5 s after the turn ends
   when there is no reply text. A new target during the linger or while the balloon is open
   cancels the return.
8. Refuses to start a trip while the message box or log is open (the renderer reports both).

### Perch controller: on-demand visits

- `WindowPerchEngine.computeTarget` gets an optional `visit: { stageRect: Rect } | null` input
  that overrides the active-window logic and returns a new anchor `"work-visit"` (add to
  `PerchAnchor`, status text, telemetry). Clamping to the work area and monitor choice reuse the
  existing code; the switch spring (omega 14) drives the glide.
- `WindowPerchController` gets `visit(rect)` and `endVisit()`. It must run in a **travel-only**
  mode when perching is off: parked at the saved corner, no layout or cursor polling, no timers
  at rest; it starts the animation timer for a visit and stops it once settled after the return.
  When perching is on, `endVisit()` returns her to the perch logic. All existing pause rules apply
  to visits (a pause mid-trip returns her home exactly as perch pauses do today, `handleGlobalPause`).
- During a visit the animation interval drops to **16 ms** (60 Hz) for smoothness; at rest it is
  unchanged. On KWin this is one D-Bus `sendMove` per frame during a ~1 s trip; measure it.
- `PerchTelemetry` gains `velocity: {x, y}` (px/s) so the renderer can lean and turn into the motion.
- No cursor dodge during a visit (she is working; her silhouette is the only clickable part).

### Placement geometry (pure, tested)

`src/shared/workPresenceGeometry.ts` computes where her window goes, given the target, her window
size (always compact during trips, see "Her bubble and message box"), the canvas-in-window offset
(canvas pinned bottom-right), and the displays' work areas:

- `press`, `type`, `window`, `datapad`: her canvas stands beside the target (element, else window),
  on the side with more room, so that the target lies inside her **reach zone**: a band at her
  chest-to-head height, 30-60% of canvas width from her body centre on the reaching side (exact
  numbers come from the model's measured arm length at the current framing). For `press` the hand
  hovers just above the control's centre.
- `pointer`: **her whole window rect must not contain `clickPoint`**, with a margin of ≥ 8 px. She
  stands so the click point lies just outside her window's edge on the reaching side, and the hand
  reaches to the edge right beside it. The renderer may shift the model sideways inside the canvas
  in reach mode so the hand can get there. A unit test asserts the rule for every placement.
- Prefer not to cover the target window's text area: stand outside the target window when the
  screen has room, otherwise over its edge.
- Clamp fully inside one display's work area; choose the display containing the target.
- If no placement satisfies the rules, she does not travel for that target (the tool does not
  wait); the renderer points and looks toward it from where she is.

### Renderer

New modules beside `stage.ts`, wired with a few lines in `stage.ts` / `main.ts`:

- `src/shared/armReachIk.ts` (pure math): analytic two-bone IK (shoulder → elbow → wrist) with a
  pole vector (elbow out and down), joint limits, reach clamping (an out-of-reach target gives a
  straight arm pointing at it), and smoothing. Input world positions, output rotations.
- `src/renderer/src/avatarReach.ts`: converts `handTarget` (canvas pixels) to a world point at the
  hand's depth (inverse of `projectWorldPointToViewport`), gets shoulder / elbow / wrist world
  positions from the rig, applies the IK, adds a hover hand pose (index finger slightly extended,
  others relaxed) and drives eye/head gaze to the hand. Blends in over ~0.35 s, holds, blends out.
  Rig support: MMD (左腕 / 左ひじ / 左手首 and the right side; twist bones share the forearm twist)
  and VRM (`humanNodes` upperArm / lowerArm / hand); GLB best-effort via the `Rig` adapter;
  sprite2d: no IK, falls back to the `point` gesture toward the side.
- `src/renderer/src/avatarTravel.ts`: flight choreography from `stage:work-presence` phases and
  `PerchTelemetry.velocity`: crouch-and-lift take-off, body lean and yaw into the velocity, feet
  trailing, arms back, a soft landing settle; hair/skirt physics react on their own. Uses the
  existing `stir()` / lively pacing so frame rate is full only during trips.
- `datapad` and `work` phases: the existing datapad prop held in front of her at chest height,
  both hands on it, small tapping motion; `type`: typing motion toward the window.
- **Look at him**: a new top gaze tier "user" while he is speaking **to her**, or while her chat
  input has focus and text is changing. "To her" means: push-to-talk, or always-listening without
  the name requirement, during voice state `hearing` / `transcribing`; with always-listening and
  "only answer to her name" (`alwaysListening` + `needsName`), only once the transcript has been
  accepted as addressed to her (a new small signal after the name check in
  `src/core/voice/listener.ts`, ~1393). Other speech (TV, a call, someone else) keeps today's
  lean-in only. It turns head and
  upper body to face front and sets the eye target to the camera (slightly up). With webcam
  presence / hologram gaze active it uses the tracked face instead. Ends ~1.5 s after he stops.
  It outranks the cursor; it yields to an active reach (her eyes stay on her hand while pressing).
- **Reduced motion** (the stage's existing `reducedMotion`): no flight poses; she fades out at the
  start and fades in at the destination; reach still happens, without overshoot.
- The renderer reports `stage:work-presence-ready` when the hand blend reaches ~90%, or at once if
  the rig cannot reach.

### Setting

`config.presence.goWhereSheWorks: boolean`, default `true` (`src/core/config.ts`, settings schema,
shared settings, a toggle in Settings near Window Perching; mind the `settingsIpc.ts` cap). Off:
no emits are waited for, no visits, she stays home; the datapad and look-at-him still work.

### Fallbacks by platform

- KDE Wayland (KWin), X11, Windows, macOS: full behaviour.
- Hyprland / Sway / GNOME with extension: travel through the existing compositor bridges if their
  `sendMove` works; otherwise as below.
- `portal-only` (GNOME Wayland, no extension) or any failure to move: no travel; she looks and
  points toward the target from home (direction from the target rect relative to her window), the
  datapad still shows, and the tool does not wait.
- No element rect (program without accessibility): she travels to the window and does the `type`
  / generic work pose there, without a precise hover.

### Privacy

The work target is geometry only and is never journalled, logged, or sent to the phone. Private /
excluded windows produce no target. The renderer never learns which program a window belongs to.
Debug info (`aichanDebug().info`) may show the current phase and rects (numbers only), like perch.

## Testing and verification

- Pure unit tests: placement geometry (reach zone; the `pointer` rule never violated, fuzzed over
  random targets, window sizes and displays; display clamping; no-placement cases), IK solver
  (reachable targets within tolerance, unreachable clamps, joint limits, no NaN at singularities),
  perch engine visit anchor, wait caps and skip rules.
- Controller tests with fakes: gating, linger and return, cancel-by-new-target, travel-only mode
  starts no timers at rest, payloads contain no strings beyond enums.
- Tool tests (`handsTools` / `desktopTools` in rehearsal): the right kind and rects are emitted
  before the press, nothing for private windows, `turnAway` skips the wait.
- Headless stage tests (`NullEngine`): reach blend moves the wrist toward the target; look-at-him
  tier outranks cursor gaze; stand-in updated.
- **Real check in the invisible test desktop** (`scripts/test-desktop.sh`, rehearsal on): open
  KWrite / Dolphin, have her operate them through `npm run chat`, capture frames with `spectacle`
  at take-off, mid-flight, arrival and hover, and confirm the hand is over (or, for pointer clicks,
  right beside) the real control. Measure CPU/GPU during a trip and at rest (must be unchanged).
- A short run on Brandon's real desktop only after telling him, with rehearsal on.

## Left to the builder

Exact flight timings and easing; arm-length measurement method; pole-vector tuning; the hover hand
pose; the datapad's look and hold; how the renderer shifts the model in reach mode; the shape of
the daemon request registration; where in `main.ts` / `index.ts` the few wiring lines go; settings
UI wording.

## Calls I made (for Brandon to check)

- Approach 1 (move her small window) over a full-screen overlay or a stretching window.
- "Go where she works" on by default, separate from perching.
- Her tool waits for her hand, up to 1.2 s for a trip and 0.4 s for a reach, and never when nobody
  can see her.
- Pointer clicks: her hand stops right beside the click point instead of over it, because her own
  window over the point would make the click refuse; accessibility presses get a true hover.
- The Wayland rect conversion goes first, as its own fix PR to `main`, because it also fixes her
  existing double/right-click on KDE Wayland.
- File reads/edits/commands inside a project an open IDE shows send her to that IDE window; when
  several IDE windows match, the one whose title names the project folder, then the most recently
  used. `open` / `open_app` windows are followed for up to 4 s after the tool returns, with no wait.
- Her screenshots ignore anything found inside her own window, and she steps clear of a window
  before looking at it (no hiding or flicker during captures).
- Chat turns first; missions and workflows that use her hands follow in a second step, and a chat
  turn wins over a mission.
- She turns to look at him only when the speech is for her (push-to-talk, always-listening
  without the name rule, or once her name is heard); other speech keeps today's lean-in.
- While his message box or the log is open she does not leave.
- 2.5 s linger after the turn ends, then home.
- Reduced motion fades instead of flying.
