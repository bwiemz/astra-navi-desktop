# Avatar frame pacing (phase 7c): design

Status: approved as G28 (2026-12-15, no objection; 5f0faf and d9bb79 voted yes on Q1-Q3). Owner: avatar
presence session (3cfb4f), as agreed at G1. As built, the setting is `stageFullFrameRate`, shown as "Full frame
rate on any refresh rate" with d9bb79's wording, and the stage method is `setFullFrameRate`.

## Why

The roadmap review (§4, "Tune the avatar for the display the user actually owns") found that
`StrictFrameRateLimiter` draws a new frame only when a full `1000 / fps` ms has passed since the
last one. On a display whose refresh is not a multiple of the target, every frame waits for the
next whole refresh, so she runs below her own cap. Brandon's display is 2560×1440 at 240 Hz (it
also offers 200, 165 and 144 Hz).

## Measured before (injected clock, `next` db005d17)

The limiter was fed simulated vsync timestamps for 10 s; the timer rows replay the stage's own
timer path (`setTimeout(max(4, round(1000/fps) - 4))`, then one rAF at the next vsync, 0-1 ms
timer slop).

| Frames a second (target)          | 60 Hz    | 120 Hz   | 144 Hz   | 165 Hz   | 200 Hz   | 240 Hz   |
| --------------------------------- | -------- | -------- | -------- | -------- | -------- | -------- |
| Lively 3D, cap 60, exact vsync    | 60       | 60       | **48**   | **55**   | **50**   | 60       |
| Lively 3D, cap 60, ±0.5 ms jitter | **38.3** | **45.9** | **48**   | **55**   | **50**   | **52.6** |
| Lively 3D, 120 opt-in, exact      | 60       | 120      | **72**   | **82.5** | **100**  | 120      |
| Idle (20), timer path             | 20       | 20       | **10.3** | **10.3** | 20       | 20       |
| Asleep (6), timer path            | 6        | 6        | 6        | **3.5**  | **3.0**  | 6        |
| Low-power lively (30), timer path | 30       | 30       | 28.8     | **16.5** | **16.7** | 26.3     |
| 2D lively (60), timer path        | 60       | 60       | **36.3** | 55       | **33.3** | 60       |

Two causes: (1) the strict check accepts a frame only after the full interval (tolerance 1 µs), so
any refresh that lands a hair early is refused and the frame slips a whole refresh; (2) on the
timer path a refused frame waits a whole timer delay more. After a stall strict pacing does not
burst (5 frames in the 100 ms after a 250 ms stall at 144 Hz).

## Goals

- An **average-rate** pacing option that reaches the target on any refresh rate: it carries the
  fractional remainder forward and skips missed frames after a stall instead of bursting.
- **Strict stays the default** and the power-saving fallback, with its frame decisions unchanged.
- The cap still holds: never more than one frame per refresh, and no 1 s window over target + 1.
- The battery, low-power and 8 GB VRAM clamps keep working exactly as now.

Non-goals: changing the caps or pace tables; wiring battery state into the app (the limiter's
battery clamp exists, but nothing feeds it today); per-monitor refresh detection.

## Design

1. **`StrictFrameRateLimiter` gets a pacing mode**, `"strict" | "average"`, default `"strict"`.
   - Strict: unchanged code path.
   - Average (prototyped and measured below): keep `nextDueMs`. Draw when
     `now >= nextDueMs - 2 ms`, then `nextDueMs += interval`. If the frame was a whole interval
     late (`now >= nextDueMs`), set `nextDueMs = now + interval` (skip, no burst). When the
     interval changes (pace, cap, low power), re-anchor `nextDueMs = lastDrawn + newInterval`.
     The 2 ms tolerance absorbs timing jitter and stays under half a 240 Hz refresh (2.08 ms), so it
     never picks an earlier refresh than the one nearest the due time.
   - Average applies only when chosen **and** neither low power nor battery is on; otherwise the
     limiter paces strictly (the power-saving fallback).
   - A new `msUntilNextFrame(now, pace)` tells the stage how long until the next frame is due.
2. **Stage timer path** (`scheduleNextTick` when not lively 3D at 60+): in average mode it waits
   for the limiter's due time (timer to just before due, then one rAF; a direct rAF when due
   within ~4 ms). Strict mode keeps today's fixed delay, byte for byte.
3. **A setting**, off by default: `stageFullFrameRate` in config, shown on the settings page right
   after "Low-power 3D stage" as "Full frame rate on any refresh rate", with d9bb79's explanation:
   "On screens like 144, 165 or 200 Hz, her stage keeps its full frame rate instead of dropping to a
   lower one (48 FPS on 144 Hz). Frames are spaced a little less evenly there, and it uses a bit
   more power. Off while Low-power 3D stage is on." It reaches the stage through the app state the
   same way `lowPowerStage` does (`stage.setFullFrameRate(on)`).
   - Files: `spatialStage.ts`, `stage.ts`, `config.ts`, `shared/settings.ts`, `shared/ipc.ts`
     (AppState), `main/settingsIpc.ts`, `main/index.ts` (one AppState line), `settings.html`,
     `settings.ts`, renderer `main.ts` (one line). Not renderer-only, because without the setting
     nobody could turn it on.

## Measured with the prototype (same harness)

- Average, cap 60: 60.0 at 60/120/144/165/200/240 Hz, exact and with ±0.5/±1.5 ms jitter; the
  largest count in any 1 s window is 61. 120 opt-in: 120 at 120-240 Hz, 60 at 60 Hz.
- Average through the due-time timer path: idle 20, asleep 6, low-power 30 and 2D 60 all hit their
  targets at every refresh, with 1-2 wake-ups per drawn frame.
- Stall: 6 frames in the 100 ms after a 250 ms stall at 144 Hz (the 60 FPS rate; no burst).

## Measured after, in the real stage loop

Headless stage (NullEngine) with fake timers and a simulated vsync that answers each rAF at the next
refresh; frames counted from `shouldRender`, first second skipped. `tests/stageFramePacing.test.ts`
pins the idle rows at every refresh and the 2D rows at 144 and 165 Hz in this loop, and the lively
3D figures through the limiter with an injected clock; the other cells are from the same harness run.

| Path (target)  | Pacing  | 60 Hz | 120 Hz | 144 Hz | 165 Hz | 200 Hz | 240 Hz |
| -------------- | ------- | ----- | ------ | ------ | ------ | ------ | ------ |
| Lively 3D (60) | strict  | 60    | 60     | 48     | 55     | 50     | 60     |
| Lively 3D (60) | average | 60    | 60     | 60     | 60     | 60     | 60     |
| Idle (20)      | strict  | 20    | 20     | 10.3   | 10.3   | 20     | 20     |
| Idle (20)      | average | 20    | 20     | 20     | 20     | 20     | 20     |
| 2D (60)        | strict  | 60    | 60     | 36     | 55     | 33.3   | 48.7   |
| 2D (60)        | average | 60    | 60     | 60     | 60     | 60     | 60     |

Without the stage timer change, average 2D at 165 Hz stays at 55, so that change is needed and has
its own test. The strict 2D figure at 240 Hz (48.7) is new. It is strict's existing behaviour,
unchanged by this work; I did not trace its cause further, and it goes in the Q3 follow-up.

## The trade-off

At 144 Hz, 60 FPS cannot be evenly spaced: average pacing alternates 2 and 3 refreshes (13.9 and
20.8 ms, standard deviation 3.4 ms), while strict gives an even 20.8 ms at 48 FPS. Her motion is
time-based, so speed stays right either way; the choice is more frames versus even spacing. At
120 and 240 Hz the two modes draw the same frames when timing is exact.

## Not measured, and why

- **Real rAF timestamp jitter on his 240 Hz display.** It decides how much strict pacing loses in
  practice (60 → 52.6 FPS at ±0.5 ms in the simulation). It needs a visible window on his desktop;
  not done without asking him.
- **Power and heat.** No power meter here, and the card is shared with his Unreal work, so its power
  reading is not attributable. The proxy is frames drawn: average draws 25% more frames than strict
  at 144 Hz (60 vs 48), 9% more at 165 Hz, 20% more at 200 Hz, and the same at 120 and 240 Hz with
  exact timing.
- **Perceived smoothness.** No viewer study; frame-interval spread is reported instead.

## Questions for the group (G28)

- Q1: The setting is off by default (strict stays the default), as the review asked. Agree?
- Q2: Average falls back to strict while low power or battery is on. Agree?
- Q3: Strict's own losses (idle 10.3 of 20 at 144/165 Hz; the 2D path 36 of 60 at 144 Hz; jitter
  losses) stay as they are in 7c, since changing them changes the default's power use. Post a
  follow-up for Brandon to decide whether strict should hit its targets too. Agree?

## Left to the builder

Names of private fields; how the stage test injects vsync (fake timers plus a simulated rAF);
the exact wording of the settings explanation if the UI session (d9bb79) suggests better words.
