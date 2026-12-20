# Stage window: one fixed page, the window a moving crop of it

Date: 2026-12-13. Approach, Windows/macOS scope and solid-docked scope chosen by Brandon. Branch `fix/stage-fixed-page`, stacked on `feat/avatar-presence` (PR #101 into
`next`), because it changes the same resize and anchor code. It goes into `next` after #101.

## Intent

Astra Navi's stage window changes size whenever her balloon, the message box, an approval card
or the conversation log opens or closes. Live run 4 of avatar presence part 1 showed that
for about one frame after each size change, the window shows her previous picture drawn at the
new window's top-left. On an open, her body jumps 144-175 px sideways. On a close, her body is
cut away. It happens at home and at work spots. Brandon wants her to feel fully 3D and present;
a body that jumps on every reply breaks that. On 2026-12-13 he chose this fix: her page keeps one
fixed size and never resizes, and the window shows a moving part of it.

Success: no frame, ever, in which her body is drawn anywhere but where it belongs while the stage
changes size, on any platform; nothing else about the stage changes for him.

## Why it happens (measured, not guessed)

- Chromium 156 (Electron 45.4.1) decides, in
  `content/browser/renderer_host/delegated_frame_host.cc` `DelegatedFrameHost::EmbedSurface`, that
  when a page's size changes the window waits **zero frames** for the page's new picture
  (`GetResizeDeadlinePolicy()` = `cc::DeadlinePolicy::UseSpecifiedDeadline(0)`). The rule is a
  compile-time `#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_MAC)`; no switch or
  feature changes it. Until the page delivers a frame at the new size, the window draws the page's
  old frame, at its old size, at the window's top-left.
- Her page needs longer than one frame: the Babylon scene keeps the renderer's main thread busy
  (run 4: 25.7 fps idle). The next frame, 30-45 ms later, is always right.
- On KDE Wayland, KWin now moves and resizes her window in the same millisecond (Task 16 of part 1),
  so the remaining fault is only this one.

**Spike** (throwaway, nested `kwin --virtual`, 40 toggles 280x430 <-> 440x820, frames every ~42 ms,
a red marker that must sit at the window's bottom-right):

| How the stage changes size | Page busy 25 ms/frame | Frames with the marker misplaced or missing |
|---|---|---|
| Today: the page resizes with the window | yes | 35 of 40 toggles (19 shifted after grows, 16 cut off after shrinks) |
| Today, light page | no | 0 (the fault needs a slow page; hers always is) |
| Fixed-size page, window crops it (opaque) | yes | 0 |
| Fixed-size page, window crops it (transparent, as hers) | yes | 0 of 632 frames |

## Goals

1. When the stage changes size, her body never moves or vanishes, not even for one frame: balloon,
   ask box, approval card and log, opening and closing, at home and at work spots, with her balloon
   above or below her.
2. The OS window keeps exactly today's sizes and today's "her corner": her 280x430 body at the
   window's bottom-right (top-right while her balloon opens below her at a work spot). So perching,
   the KWin scripts, work presence, cursor and window gaze, docking, snapping and placement keep their
   meaning without changes.
3. No rise in idle cost (her 3D canvas stays 280x430).
4. On Linux (KDE Wayland, checked live; X11) the transparent stage uses the crop. **Brandon's choice
   (2026-12-13): "Linux now, others after a test".** Windows and macOS keep today's window, unchanged,
   until a run on the Windows tester VM checks click-through forwarding, dragging and transparency in the
   new window type; a small follow-up PR then switches them over.

## Non-goals

- Solid-docked mode (framed, opaque) stays exactly as today on every platform, including its
  one-frame jump when it grows for her balloon. **Brandon's choice (2026-12-13): "Leave solid-docked as
  is".** It is an opaque fallback (Windows switches to it during fullscreen games); its frame and his own
  drag-resizing do not fit a fixed page.
- Windows and macOS in this PR (see goal 4).
- Non-KDE Wayland desktops: the window never resizes there today; nothing to fix.
- The sizes, the layouts, the balloon's open/hold/fold rules (RB20, RB21, RB45, RB46, RB52) and how
  the corner is chosen stay as they are.
- Her balloon may appear a frame or two after the window grows (it has an entrance rise anyway);
  only her body is held to "never".

## Anti-goals (a failure even if it works)

- Any frame with her body shifted, cut off or missing during a size change.
- A click that lands somewhere other than what is drawn under the pointer.
- The webcam permission, the stage's IPC trust check or the navigation guards weakened because
  they compared against the wrong page.
- A renderer process leaked each time the stage window is recreated.

## Approaches considered

1. **Fixed page, window as a moving crop** (chosen by Brandon). The page never changes size, so
   Chromium never has an old frame to show. The window's size and the page's offset inside it change
   in the same task, so they land in the same frame. Real fix, every platform. Bigger change: the stage
   becomes an Electron `BaseWindow` holding a `WebContentsView`.
2. **Hide her for the reused frame.** Small: the page hides her body just before a resize. Turns the
   jump into a blink of about 2-4 frames on every open and close; does not fix the cause. Not chosen.
3. **Leave it.** Not chosen.
- Ruled out before asking: one big fixed window with click-through around her (on Wayland the
  input-region bridge is never attached in production, so the transparent part would block his
  clicks); Chromium switches (`--deadline-to-synchronize-surfaces` sets the default deadline, which this
  path replaces; `--run-all-compositor-stages-before-draw` changes the whole compositor pipeline).

## Design

### The page and the crops (`src/shared/stageCrop.ts`, new, pure)

- The page is `STAGE_PAGE = { width: 760, height: 1210 }` CSS px (DIP): the widest window (log, 760)
  by her height plus room for a full-height window above her and one below her
  (`430 + 2 × 390`).
- Her body box sits at a fixed place in the page: `STAGE_BODY = { x: 480, y: 390, width: 280, height: 430 }`.
- `cropFor(size, drawn)` gives the part of the page the window shows, in page px, for a window of
  `size` (already fitted by `fitWindow`, so between 280x430 and 760x820) with her body **drawn** at its
  bottom or top (`drawn`: "bottom" | "top"):
  - `x = STAGE_BODY.x + STAGE_BODY.width - size.width` (her body at the window's right edge);
  - `y = drawn === "top" ? STAGE_BODY.y : STAGE_BODY.y + STAGE_BODY.height - size.height`;
  - `{ x, y, width: size.width, height: size.height }`.
  - Every crop has her body at the window's bottom-right (or top-right), exactly where today's window
    has it; the compact crop is her body box for both anchors.
- `viewBoundsFor(crop)` = `{ x: -crop.x, y: -crop.y, width: 760, height: 1210 }`: where the page's
  view sits inside the window.
- Inputs outside the range (a size below 280x430 or above 760x820, a non-finite number) are clamped
  into it; the function never returns a crop outside the page.

### Main process (`src/main/stageWindow.ts`, new; `src/main/index.ts` wiring)

- `createStageWindow(...)` returns one shape for every platform: `{ window: BaseWindow, contents:
  WebContents, mode: "crop" | "fill", setLayoutGeometry(...) }`. The rest of `index.ts` keeps `mainWindow`
  typed as `BaseWindow` and reaches the page only through `contents`. A `BaseWindow` type has no
  `webContents`, so the compiler finds every place that used the old page.
- **crop** (Linux, not solid-docked): a `BaseWindow` (same options as today: frameless, transparent,
  always on top, skip taskbar, the same title, so KWin's caption match still finds her) holding one
  `WebContentsView` with the hardened `webPreferences` that `new BrowserWindow(...)` gets today; the
  view's background is transparent.
- **fill** (Windows, macOS, and solid-docked everywhere): today's `BrowserWindow`, its own page filling
  it, unchanged; `contents` is its `webContents`. Switching Windows/macOS later is one condition.
- A `BrowserWindow` with an extra child view was rejected: its own (blank) `webContents` would still
  compile, and a leftover `mainWindow.webContents` would silently fail the trust checks.
- One `stageContents` (the page's `webContents`: the view's in crop mode, the window's own in fill mode) replaces `mainWindow.webContents` in `sendToWindow`,
  `fromMainWindow` (the IPC trust gate), the permission handlers' `isOurWindow` (webcam), the IDE
  bridge's `fromTrustedWindow`, the navigation guards, the console and smoke hooks, the page load,
  and `debugAids`.
- In crop mode, showing the window waits for the view's first load (`did-finish-load`), since
  `BaseWindow` has no `ready-to-show`; fill mode keeps `ready-to-show`. Keep today's show / showInactive choice.
- In crop mode (including the fixed-size stage on Wayland without the KWin helper) the view is
  `STAGE_PAGE` at `viewBoundsFor(cropFor(windowSize, drawn))`. In fill mode nothing about the page's
  geometry changes from today. The mode is fixed per window; recreating the window (solid-docked switch)
  can change it.
- **Two different things, kept apart.** The *corner the window keeps* while it changes size is today's
  `anchor` from `stageAnchorFor` (it drives `beforeStageResize`, `resizeAboutTopRight` /
  `resizeAboutCorner`, the KWin script's held corner). The *side her body is drawn on* is the renderer's
  `data-balloon-below` (`balloonBelowApplied()`), and it alone sets the crop. They differ by design in RB52:
  at home after a visit with her balloon below her, the window keeps its bottom-right corner while her
  body is still drawn at the top. Using the drawn side reproduces exactly today's picture in every RB45 /
  RB52 state. `window:layout` therefore carries both: `setLayout(layout, anchor, drawn)`; `drawn` defaults
  to "bottom" for an older caller.
- The drawn side only flips while the window is compact (`syncBalloonSide` is its one writer, RB45), and
  the compact crop is the same for both sides, so the renderer sends `drawn` with each layout request and
  never on its own. Main still handles a request whose size is unchanged but whose `drawn` differs
  (moves the view, no resize), defensively.
- **Every size change sets the window and the view in the same synchronous task.** `resizeWindow`
  keeps its three branches (KWin `beforeStageResize` + `setSize`; `resizeAboutTopRight`;
  `resizeAboutCorner`) and, right after the window call, sets the view bounds for the new fitted size
  and drawn side (crop mode only). Moves that keep the size (perching, docking, snapping) do not touch the view. `resetWindowToPrimary`,
  the one other place that can change the size, also sets the view. A `resize` listener is the safety
  net for a size change made by the OS: when the window's real size differs from the last crop shown, it
  waits 250 ms and, if no newer crop was shown meanwhile and the size still differs, re-derives the view
  from the real size and the current drawn side. (Acting at once would let a late `resize` event for an
  older size undo a newer crop.)
- After each crop change (and once after the page loads), main sends the renderer
  `stage:crop { mode, width, height, drawn }` (new channel, preload `onStageCrop`). Main is the
  authority on what the window shows.
- Recreating the window (solid-docked switch, the Win32 MPO guard) closes the view's `webContents`
  too in crop mode (a `BaseWindow` does not close its views' pages), disposes the Linux input region as today, and re-attaches the guards to the new view.
- Types: `tray.ts` and `voiceControl.ts` take `BaseWindow | null` (they use only `isVisible`, `hide`,
  `showInactive`). `debugAids.ts` gets the stage contents separately. `BrowserWindow.getAllWindows()`
  in the locked-mode shutdown becomes `BaseWindow.getAllWindows()`.

### Renderer (`src/renderer/src/windowBox.ts`, new; `main.ts`, `style.css`)

- In crop mode, `html, body` are `STAGE_PAGE` in size and everything visible lives in a
  `.window-box` element: the part of the page the window shows. Its rectangle is
  `cropFor(ackedSize, drawnSide)`, where `ackedSize` comes from the last `stage:crop` and
  `drawnSide` is the same state that sets `data-balloon-below`. Because the box and the
  stage-wrap's top/bottom pinning come from the same state in the same frame, her body's place in
  the page cannot change. In fill mode the box is the whole viewport, as today.
- The box is the containing block for everything inside it, so today's `right: 0; bottom: 0`
  pinning keeps working unchanged. The five `100vh` uses in `style.css` become the box's height
  (a `--window-height` custom property).
- What used the window size uses the box: the "really compact" check in `syncBalloonSide`
  (`window.innerHeight` today), the pointer gaze normalisation (`clientX / innerWidth`), the magnetic
  chat's stage rect and work area, and `currentStageRect`'s fallback.
- The page no longer gets `resize` events when the window changes size. The three `resize` listeners
  in `main.ts` (`onWindowResize` for RB52's fold release, the one near line 1549, and the reach
  geometry report) also run when the box changes. `stage.ts`'s own `resize` listener only handles
  scaling and DPR, which it also watches by media query; its canvas does not change size.
- Geometry already sent to main is canvas-relative (reach geometry) or a boolean (UI open state,
  click-through), so it needs no conversion. Silhouette hit-testing compares page `clientX/Y` with
  the canvas's page rectangle, so it stays right.

### What does not change

The OS window's sizes, its corner, `fitWindow`, `WINDOW_*`, `notifyStageSize` / `beforeStageResize`,
the KWin scripts, the perch engine, work presence and its geometry, cursor and active-window gaze,
docking and snapping, the input-region controller, and the balloon state machine.

## Verification

- Unit: `cropFor` / `viewBoundsFor` (every layout × drawn side, fitted sizes, clamping, body always at the
  drawn corner); `stageWindow` against a fake Electron (`BaseWindow`, `WebContentsView`): window size
  and view bounds set in one task, in both orders a test can observe; fill mode builds today's `BrowserWindow`;
  the mode choice (Linux and not solid-docked → crop);
  recreation closes the old contents; renderer: box from `stage:crop`, box-driven listeners, balloon
  side rules unchanged (`workPresenceRendererLayout`).
- Update the tests that pin `src/main/index.ts` text or fake the window: `tests/e2e/opaque/helpers/
  electronInspect.ts` (finds `new BrowserWindow(` today), `electronSecurityBaseline`, `p5IntegrationWiring`,
  `win32MpoGuard`, `window.test.ts`, `tests/helpers/electronStandIn.ts` (gains `BaseWindow` and
  `WebContentsView`).
- Live, on the nested test desktop (no real input; GPU line on the board if the brain is used): dense
  frames (about every 30 ms) around each open and close at home and at a work spot with the balloon
  above and below, as in run 4. Pass: 0 frames with her body shifted, cut off or missing. Also: clicks
  on her and on the balloon land where drawn; dragging her by the grip works; KWin adopts her (perching
  works); idle wakeups, CPU and fps within run 4's numbers.
- Windows and macOS: unchanged in this PR (fill mode = today's window); CI unit and E2E cover that the
  fill path is still today's. The Windows tester run and the switch-over are a follow-up PR.
- X11: if a nested X11 session is practical (Xwayland in the nested KWin), the same dense-frame check;
  otherwise the PR says X11 is covered by unit tests only.

## Risks and how they are covered

- **Trust and permission checks keyed on the old page.** One `stageContents`, routed everywhere;
  `BaseWindow` makes leftovers compile errors; a test asserts every stage IPC handler still checks it.
- **Dragging and transparency in a child view.** Checked live on KDE Wayland. Click-through forwarding
  is off on Linux today (`resolveMainWindowIgnoreMouseEvents`), so the crop path does not depend on it;
  that is why Windows and macOS wait for their own test.
- **KWin adoption** depends on the caption and window type. Checked live.
- **Renderer content placed against the viewport** that was missed: covered by the five `vh` uses and
  four JS sites found; no `position: fixed` exists today; a test pins that `style.css` has no `vh`/`vw`
  outside the box variables.

## Left to the builder

File layout inside the new modules, the exact names of helpers and the preload method, test names,
and where in `index.html` the `.window-box` wrapper opens and closes (it must hold everything that is
positioned against the viewport today).

## Calls I made (Brandon chose the approach; these are mine)

- The page size and her body's fixed place in it (760 x 1210, body at 480, 390).
- `BaseWindow` + `WebContentsView` rather than a `BrowserWindow` with an extra view.
- Crop mode also for the fixed-size stage on Linux, so the switch to resizing when the KWin helper
  arrives is seamless.
- Solid-docked and Windows/macOS use today's `BrowserWindow` unchanged (fill), behind the same shape.
- The renderer derives its box from main's acknowledged size plus its own drawn side.
- The crop follows the side her body is drawn on, not the corner the window keeps (builder check Q1).
- Stacked on `feat/avatar-presence`; PR into `next` after #101.
