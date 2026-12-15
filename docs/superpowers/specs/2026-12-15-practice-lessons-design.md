# Practice lessons, first slice (E1): practise together, then let the hints fade

Phase 9, part E (board G38's D → C → E; this is G48). Written 2026-12-15 by 63c502 for the group's vote while Brandon is away (his standing instruction: design and roadmap calls are made by the sessions as a group). The G48 votes of 5f0faf and 3a98d3 are folded in and marked "(G48)". A builder check read it against `next` at 7b27ad7d; its answers are marked "(builder check)".

**Sources:**

- His roadmap of 2026-12-11, §2E, verbatim: "Add a practice mode to Guided Coach. On the first attempt highlight each control. On the second, wait and offer a small hint if requested. On the third, verify the result and stay quiet. "Show me that part again" restores help at the exact step. A Blender export or Unreal asset import is an ideal first lesson. Save a workflow only after the user has reviewed its inputs and expected outcome."
- The same roadmap's ship order, step 4 ("silent proactivity trials, shared milestones and fading hints"), whose evidence to collect is: "Users choose which interventions to keep. Irrelevant callbacks disappear after correction or deletion."
- G38: 3a98d3's provenance co-sign for E ("practice progress is observed state stored with the lesson, never notes about him"; "a step result read via Sight/accessibility is outside text").
- G48: the recon, and the votes of 5f0faf and 3a98d3 (21:48Z), quoted under Constraints.
- 3cfb4f's AT-SPI facts (8A), and d9bb79's answer on lessons and C stories.

## Why

Today the "show me how" coach cannot teach anything twice. No caller gives it real steps: every session is the same two-step fallback ("Focus <window>", then "Perform <task> manually, then say next"), nothing is kept after it stops, and nothing knows whether he has done this before. He asked for the opposite: a lesson he can practise, where her help shrinks as he gets it, and comes back at exactly the part he forgot.

**What success looks like:** he writes a lesson once in settings, "Export the hero to FBX": four steps, and "a new `*.fbx` in `~/Projects/Hero/Exports`" as the result. Then:

- **First practice:** every step is on the card with its instruction. The control is highlighted when the lesson names its app and a control of that name is found there; in Blender, which has no accessibility layer, the card alone guides him. At the end she looks in the folder and says "That worked: I can see hero.fbx in Exports."
- **Second practice:** the card shows only "Step 2 of 4 — say 'hint' if you want one". "Hint" shows the step's title. "Show me that part again" brings back the full step.
- **Third practice, if nothing held a step back:** no card. She waits for "done", checks the folder, and says what she saw.
- **If the folder has no new file,** she says so, and the next practice keeps showing him the way.

She never says it worked unless she saw it.

## Goals

- **G1:** A lesson is a record he writes in settings: a name, an optional app, 1-20 steps (title, instruction, optional control name), and an optional outcome check (a folder of his and a file-name pattern). It is stored in its own sealed file, `lessons.enc`.
- **G2:** Saving is the review. The editor's Save shows exactly what will be practised and checked, and nothing is stored until he presses it.
- **G3:** A practice run is the coach running the lesson's steps, still read-only. Each step is shown at a help level (full, hint, quiet) that is worked out from his past attempts by one pure function.
- **G4:** The outcome check: a stat-only look in one folder for a file that matches the pattern, is newer than the attempt's start, and is non-empty with a size that holds across two looks.
- **G5:** While a lesson runs, "next", "hint", "show me that part again" and "done" are practice commands, in embedded and attached mode alike, and the card has the same as buttons.
- **G6:** A brain tool, `lesson_practice`, starts a saved lesson by its exact name when his own words ask for it.
- **G7:** Progress (attempts, how each ended, the check's verdict, the steps where he asked for help, times) is kept with the lesson as observed state.

## Non-goals (E1)

- **Her drafting a lesson** (G48 approach B). It comes after a measurement of how often a draft is right (G48 (1)).
- **Learning a lesson by watching him** (approach C). Blender has no accessibility layer, and capture through Sight is unmeasured.
- **Checking each step's result through AT-SPI.** No app's control states have been measured yet (3cfb4f). E2 measures states app by app, then adds per-step checks only where they work.
- **Unreal log-line checks.** They wait for 8A's `unrealLogLine.ts` (PR A). An Unreal import lesson can still use a file check if "Save All" is its last step (G48, 3a98d3), but E1 does not claim that this works until it is measured.
- **The C story offer** at "done without hints". It is E2, `kind: "lesson"`, after C1 merges (d9bb79).
- **The phone, the station and sync.**
- **Voice "show me how to …"** still goes to the brain, as today (voiceControl.ts:2249).

## Anti-goals: if any of these happens, E1 has failed even if it works

- **She says it worked without a passing check:** "you did it", "that worked", "done right" or the like after a check that failed, after no check, or before the check ran.
- **A step fades faster than his schedule** (the 2nd attempt goes beyond hint, or the 3rd beyond quiet), or after he asked for help on it, or after a failed check.
- **Something other than his settings writes a lesson:** a brain tool, an RPC other than the lesson editor's own, the station, the phone, or text inside a lesson.
- **Lesson text acts.** A step's text becomes a tool call, a click, a key, or an instruction to the brain. The coach stays read-only.
- **The check reaches past what it was given.** It reads a file's contents, follows a link out of the folder, looks in a subfolder, or looks in an excluded or private folder.
- **Progress holds his words,** or reaches memory, recall, dreaming or any prompt.
- **`lessons.enc` leaves the machine** (support bundle, sync), or survives a wipe path that should reach it.
- **A practice starts from outside text:** a page, a file, a read-out or her own echo saying "practise X".

## Constraints (verbatim votes, and how each is met)

**5f0faf (G48, 21:48Z):**

- **(1) "Yes: (A) for E1, and (B) only after measuring how often her drafts are right. Saving is the review, and no step she invented can be saved."** Lessons are written only in the settings editor (see "Who can write a lesson").
- **(2) "A lesson with a check: your rule. A step fades only after a passing attempt with no help on that step, and a failed check fades nothing. A lesson without a check: the fade follows his attempt numbers, and asking for help on a step still holds that step back. Either way: she never says "you did it" without a passing check. At the quiet level she ends with "I can't check this one. Did it work?" An attempt he stops part-way (or abandons) counts toward nothing. Fading is read from his own records, with an injected clock in tests and no real sleeps."** See "The fading rule" and "What she says".
- **(3) "`lesson_practice` only starts a saved lesson by an exact (normalized) name. It can't create, edit or reorder a lesson, and nothing in a lesson's text ever becomes a tool call. The coach stays read-only."** See "The brain tool".
- **(4) "The folder must be his, never her private dirs, and an ExclusionPolicy-excluded folder can't be set as a lesson's outcome folder. Refuse at save, with the reason. One folder, not recursive, and symlinks out of it aren't followed. The check is a stat only; contents are never read. "Newer than the start" allows for coarse mtimes (FAT/exFAT 2 s, some network shares). Compare against the start minus 2 s and say so in the spec … The file name she reports is `outside_tainted`."** See "The outcome check".
- **Also: "lessons.enc is in backup/export as well as every wipe path, and uses G47's keepAsideOnNextWrite from the start. Mind settingsIpc's 2,800-line ceiling: the editor's handlers likely belong in their own module. E takes an AccessibilitySwitch hold and never flips it (3cfb4f)."** See "Storage" and "Wipe paths".

**3a98d3 (G48, 21:48Z):**

- **(3) "Steps are `owner_direct` only when typed through the settings editor's own UI path. No brain tool, RPC, station or phone path may write a step."** As 5f0faf (1).
- **"The outcome fact is `passive_os_event` and the file name is `outside_tainted`. A name goes into a prompt only fenced as outside text, never where an instruction goes. A name she says aloud is her read-out, so G26's echo rule covers it if the mic hears it back."** In E1 no prompt sees a file name: what she says after a check is a fixed line made by code, not the brain (see "What she says"). The spoken line is noted as her read-out for the echo checks.
- **"Progress keeps counts and times only, never the words of his "hint" or "show me that part again". It stays out of memory, recall and dreaming."** An attempt stores times, how it ended, the check's verdict and the ids of the steps he asked about. It stores no words and no file name.
- **"`lesson_practice` runs only on a turn his own words asked for, never on an outside-text turn."** See "The brain tool".
- **(2) "His words set the schedule: attempt 2 is at most hint, attempt 3 at most quiet. … a step is held back only on evidence against it: the last attempt's check failed, or he asked for help on that step. No check is not a failure."** This agrees with 5f0faf's (2); "The fading rule" is the one rule both describe.
- **(4) "A glob on the base name, in his folder only … a few seconds of slack … A file passes only when its size is non-zero and unchanged across two looks a moment apart. … Unreal: … measure it, or make "Save All" the lesson's last step, before E1 claims Unreal."** See "The outcome check" and the Non-goals.

**3cfb4f (8A):** the accessibility switch has one owner per daemon from 8A Task 2 (`AccessibilitySwitch.hold(holder)`). E1's only reads are at full help for the lesson's app (see "The accessibility switch"), through paths that take whatever holds they take once 8A Task 2 lands. E1 never flips the switch.

**d9bb79 (C):** E1 has no story hook. When E2 adds one, only the lesson holds `storyId`, and deleting either side does not delete the other.

## Approaches considered

- **A. He writes the lesson (chosen, G48 (1)).** An editor in settings; saving is the review; `owner_direct`; no invented menu paths.
- **B. She drafts and he reviews.** Less typing, but a 4B or 9B brain often gets Blender's menus wrong, and a wrong step practised three times is worse than none. It is deferred until a draft's accuracy has been measured.
- **C. She learns it by watching him once.** That needs an event per step. Blender gives none (measured: never on the AT-SPI bus), Unreal's Slate UI probably gives none on Linux (unmeasured), and capture through Sight is unmeasured.

## Design

### The lesson (`lessons.enc`, `LessonsStore` in `src/core/lessons.ts`)

```ts
interface Lesson {
  id: string; // stable; stamped by the store's add
  name: string; // 1-60 chars; unique after normalizing (trim, collapse spaces, lower case)
  app?: string; // optional window/app hint for the coach's window lookup, ≤80 chars
  steps: LessonStep[]; // 1-20
  outcome: LessonOutcome | null;
  addedBy: "settings"; // E1's only source (G48 (1), (3))
  addedAt: number; // ms, stamped by the store
  editedAt?: number; // ms, stamped by the store on an edit
  attempts: LessonAttempt[]; // newest last; the last 20 `done` and the last 5 `stopped` are kept (older ones dropped on write)
}

interface LessonStep {
  id: string; // stable across edits of other steps; stamped by the store
  title: string; // 1-80 chars: the small hint
  instruction: string; // 1-280 chars: the full help
  control?: string; // ≤80 chars: the name to look for when highlighting (full help only)
  editedAt?: number; // set when title, instruction or control changes (resets the step's fading)
}

interface LessonOutcome {
  kind: "file";
  folder: string; // absolute, real path at save (symlinks resolved), checked at save and at each check
  pattern: string; // base-name glob: `*` and `?` only, no `/` or `\`, ≤64 chars, at least one literal character
}

interface LessonAttempt {
  startedAt: number; // ms
  endedAt: number; // ms
  ended: "done" | "stopped"; // "stopped" covers stop, a new lesson, hands-off, the coach being torn down, and a restart
  check: "passed" | "failed" | "none" | "said-yes" | "said-no";
  helpAsked: string[]; // step ids where he said "hint" or "show me that part again" (ids only, never words)
  shownAgain: string[]; // the subset of helpAsked where he said "show me that part again"
}
```

- **Limits:** at most 50 lessons. No control characters or line breaks in any field. The same text sanitising as the coach (`sanitizeCoachText`) is applied at save, so what he reads on Save is what the card later shows.
- **The file:** `lessons.enc` through `SealedDocument`, local only, `{ version: 1, lessons: [...] }`. A file that decrypts but fails `JSON.parse`, has the wrong shape, or has a version other than 1 is set aside before the next write (`SealedDocument.keepAsideOnNextWrite()`, G47), never replaced by a fresh default. `next` has only the private `unopened` flag for a copy that does not decrypt; `keepAsideOnNextWrite` is 3a98d3's commit 30c849d8, not yet in `next`. If it is still missing when E1 starts, E1 cherry-picks 30c849d8 byte for byte, as C1 did.
- **Progress is observed state** (G38, G48 (3)): it holds times, how an attempt ended, the check's verdict and step ids. It never holds his words, a file name or anything read off the screen, and it is never written to memory, recall, dreaming or a prompt.

### Who can write a lesson (G48 (1), (3))

- Only the settings window's lesson editor adds, edits, deletes or resets a lesson. The core functions are `addLesson`, `editLesson`, `deleteLesson`, `resetLessonProgress` and `deleteAllLessons` in `src/core/lessons.ts`; each runs every save guard and stamps ids, `addedBy` and times itself.
- **Embedded:** the settings calls run those functions on the desktop's store. **Attached:** they go to daemon calls in a new `src/daemon/handlers/lessonsHandlers.ts` (`lessons.list`, `lessons.add`, `lessons.edit`, `lessons.delete`, `lessons.resetProgress`, `lessons.deleteAll`), behind the owner-only daemon socket, the same trust as D1's `vocabulary.add`.
- **Starting and driving a practice (builder check):** `lessons.practise { id }` (the [Practise] button, through `settings:lesson-practise`) and `lessons.command` (above) are in the same module. They start or drive the run, which writes only `attempts` through `recordAttempt`. The station and phone have no way to call either (not added to their command sets).
- The practice run writes only `attempts`, through one function, `recordAttempt(lessonId, attempt)`. Nothing else writes `attempts`.
- No brain tool, station call, phone call, MCP tool or config path can add or change a lesson or a step. A test lists every daemon method and brain tool and checks that none but the ones above reach those functions.

### The editor (settings, a "Lessons" section)

```
 Lessons
 ┌───────────────────────────────────────────────────────────────────────┐
 │ Export the hero to FBX   4 steps · checks for *.fbx in Exports        │
 │ 3 practices · last: it worked           [Practise] [Edit] [Reset] [Delete] │
 └───────────────────────────────────────────────────────────────────────┘
 [New lesson]
```

- **Edit / New** opens a form: name, app (optional), the steps (title, instruction, control; add, remove, move up/down), and the result to check (a folder chosen with the system folder picker, and a pattern), or "Don't check the result".
- **Save is the review.** Save first shows the whole lesson as it will run: every step's title and instruction in order, and "She will look in <folder> for a new file matching <pattern>" (or "She won't be able to check the result, so she will ask you"). Only "Save this lesson" on that summary stores it.
- **Refusals** throw a reason the page shows inline, like D1's (see "The outcome check" for the folder's).
- **Reset** clears `attempts` (the next practice is the first again). **Delete** removes the lesson and its progress at once. Both ask once, like the scrapbook's delete.
- The handlers live in their own module, `src/main/settingsHandlers/lessonsIpc.ts`, not in `settingsIpc.ts` (its 2,800-line ceiling, G48). Each refuses any window but settings (`assertSettingsWindow`) and refuses while her data is locked, like `settings:save`.

### The fading rule (`src/core/lessonFading.ts`, pure, no I/O, no clock)

One function decides every step's help for the next attempt, from the lesson's records alone (5f0faf (2): "read from his own records"):

```ts
type HelpLevel = "full" | "hint" | "quiet";
function helpLevels(lesson: Lesson): { attemptNumber: number; levels: Record<string, HelpLevel> };
```

1. **Only finished attempts count.** `attemptNumber` = the number of attempts with `ended: "done"`, plus one. Stopped attempts count toward nothing (5f0faf (2)).
2. **His schedule is the ceiling** (both votes): attempt 1 is full, attempt 2 at most hint, attempt 3 and later at most quiet.
3. **Each step earns its way down,** walking the done attempts oldest first, from "full":
   - **he said "show me that part again" on the step** → back to full;
   - **else he said "hint" on the step** → it stays where it is (held back);
   - **else the check was `failed` or `said-no`** → it stays where it is (held back; evidence against, 3a98d3 (2));
   - **else (`passed`, `none`, `said-yes`)** → one level down (no check is not a failure, 3a98d3 (2); a lesson without a check follows his attempt numbers, 5f0faf (2)).
   - A step whose `editedAt` is newer than an attempt ignores that attempt and everything before it: a changed step is new to him. A step added after an attempt likewise starts at full.
4. **The step's level** is whichever of what it earned and the ceiling gives more help (full > hint > quiet in help): the ceiling is how far a step may have faded by this attempt, never a push to fade further, so a held step stays held. A step earns at most one level per done attempt, so in practice the ceiling never binds; it stays as a guard.

The run's shape follows from the levels:

- **Guided** when any step is full or hint: the card walks the steps and "next" moves on.
- **Quiet** when every step is quiet: one small card, "Practising <name>. Say "done" when you've finished.", with no step content, no highlight and no speech until the end.

### A practice run (`src/core/practiceRun.ts`)

The run owns one attempt and drives the existing coach; the coach stays generic and read-only.

- **Start:** `startPractice(lessonId)` reads the lesson, works out the levels, and starts the coach with explicit `steps` (the `options.steps` path `GuidedCoach.start` already has) and a practice-only window resolver (see "The coach under a practice"). A step's presentation by level:
  - **full:** label = the step's title, instruction = the step's instruction, and a highlight only if the lesson names an app, that app's window is found, and a control there matches `control` (or the title) by name (see below);
  - **hint:** label = "Step k of N", instruction = "Say "hint" for a hint, or "show me that part again".", and no lookup of any kind;
  - **quiet (inside a guided run):** as hint, but the instruction is "Say "next" when you've done it.";
  - **the quiet run:** one step as above.
- **"hint"** on a hint or quiet step re-shows that step with label = the step's title. It records the step in `helpAsked`. In the quiet run, "hint" first asks "Which part?" (as below), then shows that step's title only.
- **"show me that part again"** re-shows the current step at full (title, instruction, highlight) for the rest of this attempt, and records it in `helpAsked` and `shownAgain`. In the quiet run there is no current step: the card lists the step titles numbered, "Which part?", and he answers with the number or the title's words (matched against the titles only; no match → "Which part? Say its number."). The chosen step is then shown at full until he says "done" or "next".
- **"done"**, or "next" on the last step, ends the attempt as `done` and runs the outcome check. **stop**, hands-off, a new lesson, the coach stopping or being torn down, and a daemon restart end it as `stopped`, with no check and nothing said.
- At most one practice run at a time; starting another stops the first (`stopped`).
- Everything with a time takes an injected clock (`now: () => number`) so tests use no fake timers and no sleeps.

### The outcome check (`src/core/lessonOutcome.ts`)

Injected `fs` (only `realpath`, `readdir`, `lstat`), clock and wait, so tests need no real folder timing and no sleeps.

- **At save (refusals the page shows):**
  - the folder is not absolute, does not exist, or is not a folder: "Pick a folder that exists.";
  - the folder, after `realpath`, is excluded by her ExclusionPolicy (`isExcluded({ path })`, exclusionPolicy.ts:2493; its locked defaults cover `.ssh`, `.gnupg`, `.aws`, `.kube`, `.password-store`): "She keeps out of that folder, so she can't check it.";
  - the folder is inside her own data folder (`isInsideDataDir`, transientDirs.ts:212, which follows links and compares device and inode): "That's one of her own folders. Pick a folder of yours.";
  - the pattern holds `/` or `\`, `..`, any character other than letters, digits, space, `.`, `-`, `_`, `*` and `?`, is longer than 64, or has no literal character ("*" alone): "Use a file name pattern such as *.fbx.".
  - The stored folder is the `realpath`, so a link chosen in the picker is resolved once, at save, where he sees it in the summary.
- **At "done":**
  1. The folder is checked again (it may have been excluded since, or gone). If it fails, the verdict is `none`, and she says why (see "What she says").
  2. `readdir` of that one folder, names only. No subfolder is opened.
  3. Keep names matching the pattern (case-sensitive on Linux, case-insensitive on Windows and macOS).
  4. `lstat` each. Keep regular files only: a link (to a file or a folder, in or out of the folder) is skipped, never followed. Keep those with size > 0 and `mtime ≥ startedAt − 2000 ms` (FAT/exFAT and network shares keep coarse times, 5f0faf (4)).
  5. If none: `failed`.
  6. Else wait 1.5 s (the injected wait) and `lstat` the kept ones again. Any file whose size and mtime are unchanged and non-zero: `passed`. Otherwise (still being written): wait once more and look a third time; unchanged → `passed`, else `none` with the reason "it was still being written", and she asks "Did it work?" (5f0faf, G48 plan vote: a slow export that hasn't finished when he says "done" hasn't failed, and `failed` holds the step back). Only "no matching new file" is `failed`.
  - Contents are never opened or read. At most 2,000 names are looked at; a bigger folder → `none` ("That folder is too big to look through quickly.").
- **What is kept:** only the verdict. The matching file's name is shown and said once (it is `outside_tainted`, his file's name, G48 (3)/(4)) and is not stored.

### What she says (fixed lines made by code, never the brain)

At the end of an attempt that ended `done`, the card shows one line and her voice says it. The daemon has no way to speak a code-made line without the brain (builder check: timers and reminders go through `brain.announce`), so the line travels in the coach payload (`practice.say`) to the desktop, which speaks it with its Speaker, `speaker.say(line, { outsideText: true })`, in embedded and attached mode alike. Anything sent through the Speaker is noted for both echo checks automatically (`recordSpokenText` and `noteSent`), and `outsideText` marks the line as carrying his file's name.

| Verdict                | Line                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `passed`               | "That worked: I can see <file name> in <folder's last part>."                                                                                                                                          |
| `failed`               | "I can't see a new <pattern> file in <folder's last part>, so next time I'll keep showing you the way."                                                                                                |
| no check on the lesson | "I can't check this one. Did it work?" → his "yes" → `said-yes`, his "no" → `said-no` ("Then I'll keep showing you the way next time."), no answer before the card closes → `none`                     |
| check could not run    | "I couldn't look in <folder's last part> (<reason>). Did it work?", then as the row above; for a file still being written: "<file name> in <folder's last part> was still being written. Did it work?" |

- **She never says "that worked", "you did it" or similar except on `passed`** (anti-goal 1).
- **"Did it work?" (builder check: there is no spoken yes/no recognizer to reuse; her other confirmations are judged by the brain, which E1 must not ask):** the card shows [It worked] [It didn't]. By voice, only his next utterance, within 60 s of the question, counts, and only as a whole utterance: "yes", "yeah", "yep", "it did", "it worked" → `said-yes`; "no", "nope", "it didn't", "it didn't work" → `said-no`. Anything else, a new practice, or 60 s with no answer closes the question as `none`. So a later, unrelated "yes" is never recorded. His "yes" is his word, never a verification; nothing fades faster for it than for no check at all.
- No line praises or judges him; she reports what she saw.

### The brain tool (`lesson_practice`, G48 (3))

- **Parameters:** `{ name: string }`. It starts the saved lesson whose normalized name equals the normalized `name`. No fuzzy match: if none matches, it answers with the list of his lesson names (his own words, `owner_direct`) and starts nothing.
- It cannot create, edit, reorder or delete a lesson, and takes no steps. Nothing in a lesson's text reaches a prompt as an instruction: the tool's answer is "Started <name> (attempt N)" or the list of names.
- **It runs only on a turn his own words asked for** (3a98d3 (3)). The gate is the one `repair_part` uses (shipTools.ts:656-659): `host.policy().ownTurnWords`, which the brain fills from `ownerWordsOf(message.text)` and leaves empty for events, corrections, lookups, Omni audio and words over a read-out (brain.ts:3495-3525). The tool starts the lesson only when his own words name it: they contain the lesson's whole normalized name, or every word of the name that is 3 letters or longer and not a stop word (D-11). Otherwise it refuses with "Say the lesson's name and I'll start it." and the list of names. So a page, a file, a read-out or her own echo saying "practise X" starts nothing, even on a turn he typed.
- **Registration:** the name joins `TOOLS` (permissions.ts:354-406); the tool is defined in a new `src/core/lessonTools.ts` (`createLessonTools`, handler wrapped in `guarded`, like `createShipTools`) and spread into the brain's tools beside the others (brain.ts ~3810/3927); it needs a row in `EVERY_TOOL` (tests/toolSequenceGuardEveryTool.test.ts:59) and a place in `CORE_TOOLS` or `HINTS` (toolRouter.ts:51/79).
- It is offered under the same conditions as the coach's other entry points (not in a fullscreen game, not while hands-off; the coach's own `assertCoachingAllowed` refuses those anyway).

### Voice while a practice runs

- **The words (English, like the coach's commands today), each a whole utterance:** "next" (also "next step"), "hint", "show me that part again" (also "show me again", "show me that again", "show me that part"), "done" (also "I'm done", "finished"). They are practice commands only while a practice runs; outside one they mean what they mean today. (The coach's own `dispatchVoiceCommand` set, in guidedCoachCore.ts:1437, accepts only "next step" / "coach next" and the like; bare "next" goes to the brain today. Under a practice it becomes a command, so the card's "Say "next"" is true, builder check.)
- **Where they run (builder check):** the coach dispatch in `handleUtterance` runs before the stop, cancel and takeover gates (voiceControl.ts ~2306 vs ~2366-2460). So none of the practice words may be, contain or be contained in a safety phrase: no "stop", "cancel", "quiet", "hands off", "leave my mouse alone", wake word, or fast command; a test checks the list against `classifyControlCommand` and `parseFastVoiceCommand` both ways.
- **The safety "stop" ends a practice (builder check):** a plain "stop" (the fast `stop` kind), cancel (`cancel_task`), the pointer takeover and hands-off also end a running practice as `stopped`. A practice is something she is doing; stopped counts for nothing, so this costs him nothing. "Stop talking" and the other voice-only silences do not: they quiet her voice and leave the practice running. Today a plain "stop" does not stop the coach; E1 wires it for practices only, at those four places in `handleUtterance` (not in the shared `stopSpeaking()`, which "stop talking" also reaches).
- **Attached mode (builder check):** voice coach commands today reach only an embedded daemon's coach (`resolveGuidedCoach` is null when attached). The daemon's coach payload gains `practice: { lessonId, name } | null`, which the desktop already receives as `coach:step`; while it is set, the desktop sends the practice words to a new daemon call `lessons.command { action: "next" | "hint" | "again" | "done" | "stop" | "pick", pick? }` in `lessonsHandlers.ts`. `coach.action` is not extended: `agencyMissionHandlers.ts` has 18 lines left under its 1,750 ceiling.
- The quiet run's "Which part?" answer (a number or title words) and the "Did it work?" answer are taken only while that question is on the card.

### The coach under a practice (builder check)

The coach today fixes its steps at start, reports through one `onHighlight` callback, anchors every step to the window under his pointer (the daemon's coach has no `resolveWindow`, so `spatialBinder.capture` probes at the pointer for every step, at start for all N), falls back to the element under the cursor or a window region, and highlights the best-ranked control even when no word matched. Each of those is wrong for a practice: when he clicks [Practise], the pointer is over her own Settings window. E1 therefore adds, in `guidedCoachCore.ts`:

- **`replaceStep(sessionId, index, input)`:** swaps one step's input and re-resolves and re-emits it if it is the current step. "hint", "show me that part again" and "Which part?" use it; the session is never restarted (a restart would read as `stopped`).
- **`addSessionListener(fn) → remove`:** every change to a session (advance, back, stop, completed) reaches each listener, so the run sees what the overlay's buttons and any other caller do.
- **A practice flag on the session** (`start(task, { steps, practice: true, resolveWindow })`). Under it:
  - the window is only what the run's `resolveWindow` gives: the first window in `windowManager.layout` whose app or title matches the lesson's `app` (case-insensitive, whole words), never one of her own windows; no `app`, or no match → no window and no highlight, only the card;
  - no `spatialBinder.capture` (no pointer probe), no element-under-cursor fallback and no window-region rect;
  - a highlight needs a name match (`scoreAccessibilityElement` > 0 on `control` or the title); otherwise none. A wrong ring is worse than none;
  - hint and quiet steps resolve nothing at all (no window lookup, no controls read);
  - the coach's privacy, password and anti-cheat refusals (`assertCoachingAllowed`, the per-step teardown) still run on whatever window is resolved, as today.
- **The last step:** "next" on the last step of a practice (by voice, the overlay's Next button or `coach.action`) ends the attempt as `done`; the run intercepts it through the listener, since the coach itself only sets `completed`.

**Other drivers during a practice (builder check):** the overlay's Next/Stop buttons and `coach.action` act as the practice's "next" and "stop". The station's and phone's `coach_start`, `coach_next`, `coach_stop` and the daemon's `coach.start` / `coach.nextStep` / `coach.prevStep` / `coach.stop` are refused while a practice runs ("A practice is running on the PC."), since the station and phone are out of E1. `coach.stop` from settings' mission recovery still stops it (as `stopped`).

### The accessibility switch (3cfb4f)

E1's only accessibility reads are at full help, when the lesson names an app: the read-only layout lookup and the coach's existing controls read for that one window. Hint and quiet steps read nothing, and a practice never probes at the pointer. E1 never turns the switch on or off. When 8A Task 2 lands, the controls read takes `AccessibilitySwitch` holds like every other caller.

### Wipe paths, backup and the support bundle (G48, d9bb79)

| Path                                      | Where (next 7b27ad7d)                                                                                             | What it does to lessons                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forget today / the last hour              | daemon `companionHandlers.ts:777`, `:791`; settings `companionSoulIpc.ts:562`, `:596` (beside each `forgetSince`) | `forgetLessonAttemptsSince(cut)`: drops every attempt whose last activity is at or after the cut: its `endedAt`, or for a run still open, its latest help ask or start (d9bb79: an attempt started before the cut that ends after it is dropped, as C1's R12 drops callbacks noted after the cut). The lessons themselves stay (D-9). It runs on every Forget today, whatever `includeRituals` says and whether or not the episodic graph exists, before any step there that can throw (builder check: the ritual and scrapbook forgets are conditional; lessons are not rituals). |
| The scrapbook's clear-all                 | `companionHandlers.ts:900`, `companionSoulIpc.ts:537`                                                             | Not reached: lessons are not scrapbook entries (D-10). The Lessons section has its own "Delete all lessons" (`deleteAllLessons`).                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Start fresh, reset, the locked start-over | `quarantineLockedDataDir` (`keyRecovery.ts:393`) moves every top-level `*.enc`                                    | Moved with no code change (the move is by pattern). A test shows `lessons.enc` moves and the next start lists no lessons.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Backup and restore                        | `SEALED_SESSION_FILES` (`profileBackup.ts:123-135`)                                                               | `LESSONS_SEALED_FILE` joins it, so a backup carries lessons and a restore brings them back; a key change re-seals it like every sealed file.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The support bundle                        | `FORBIDDEN_BUNDLE_FIELDS` (`supportBundle.ts:94`, companion keys at 142-153)                                      | `"lessons"` and `"lessons.enc"` join the never-exported keys, with a test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Delete / Reset / Delete all               | the Lessons section                                                                                               | Remove the lesson and its progress / clear `attempts` / remove every lesson, at once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

A lesson holds no `storyId` in E1, so no wipe path has anything to cascade (d9bb79).

## Tests that pin the anti-goals

- **Never "it worked" without a pass:** for each verdict (`failed`, `none`, `said-yes`, `said-no`, check could not run), the line shown and the text sent to her voice contain none of "worked", "did it", "well done", "done right", "nailed"; only `passed` gives "That worked". The line is made by code: a test runs a practice with a brain stub that would answer "You did it!" and shows the stub is never asked.
- **Fading (pure, table-driven):** his schedule as the ceiling (attempt 2 never quiet; attempt 3+ can be quiet); "again" → full; "hint" → held; `failed` / `said-no` → held; `none` / `said-yes` / `passed` → down one; stopped attempts ignored entirely, help asks in them included; an edited step restarts; an added step starts full; mixed levels give a guided run; all quiet gives the quiet run.
- **Only the editor writes:** a list of every daemon method and brain tool, with a check that only `lessons.add/edit/delete/resetProgress/deleteAll` and the settings handlers reach the store's writers, and only the practice run (started by `lessons.practise` or `lesson_practice`, driven by `lessons.command` and the coach's own controls) reaches `recordAttempt`. `lesson_practice` with any extra field (`steps`, `instruction`) is refused by its schema.
- **Lesson text never acts:** a step whose instruction reads like a command ("click Export", "run rm -rf", "call hands.press") shows as text and calls no tool; the coach's `executedMutatingAction: false` holds for every practice step.
- **The check's reach:** a temp folder with a matching file in a subfolder (not found), a link to a matching file outside (skipped), a link to a folder (skipped), a zero-byte file (not passed), a file whose size changes across all three looks (`none`, and she asks "Did it work?"; 5f0faf), an mtime 1.5 s before the start (passed: within the 2 s slack), 3 s before (failed); the injected fs shows no `open`/`readFile` call at all; an excluded folder and her own data folder refused at save and `none` at check.
- **Progress holds no words:** after a run with "hint" and "show me that part again", the stored attempt equals the expected ids and verdict exactly; no string field holds his words or a file name.
- **Outside text cannot start a practice:** `lesson_practice` on an outside-text turn refuses; on his own words it starts.
- **Wipe paths:** each path in the table above, with `lessons.enc` before and after.
- **Sealed file:** bad JSON, a wrong shape and version 2 are each set aside, not replaced; a normal write after that keeps the aside copy.
- **Voice:** the practice words during a practice, and their usual meaning outside one; none of them is, contains or is contained in a safety phrase or fast command (both directions); a plain "stop" during a practice is the safety stop and ends the practice as `stopped`; attached mode sends them through `lessons.command` only while the payload's `practice` is set.
- **"Did it work?":** [It worked] / [It didn't]; a spoken "yes" as the next utterance within 60 s → `said-yes`; a "yes" after another utterance, or after 60 s (injected clock), records `none`.
- **The coach under a practice:** with the pointer over her own window, no `spatialBinder.capture` is called and no ring is drawn; a lesson app found by layout gets a ring only on a control-name match (a ranked control with no word match draws none); hint and quiet steps call neither the layout nor the controls read; `replaceStep` on the current step re-emits it without a stop; the overlay's Next on the last step ends the attempt as `done`; station `coach_next` and the daemon's `coach.nextStep` during a practice are refused.
- **Settings:** add, Save-is-review (nothing stored before "Save this lesson"), each refusal, Reset, Delete, and a call from a window other than settings.

**Measurement before the PR (no live brain needed):** in the invisible test desktop, run Blender in the background (`blender --background --python`) to export a cube as FBX into a temp folder during a practice that has a file check, and show that the check passes on the real file Blender wrote, and fails when the export goes to another folder. Record it in the PR. Unreal is not measured in E1 (see Non-goals).

## Decisions made while writing (63c502), for the vote

- **D-1, its own sealed file.** `lessons.enc`, not config and not the scrapbook (G48). Lessons hold progress that changes after every practice; config writes would churn and config is broadcast to the desktop. **Cost if wrong:** a later move is a new-file migration.
- **D-2, "hint" holds a step back; "show me that part again" sends it back to full.** Both votes say a help ask holds the step back; G48's recon proposed "again" resets, with no objection. **Cost if wrong:** a step he asked "hint" on fades one attempt later than it might.
- **D-3, the quiet run shows a small card.** "Practising <name>. Say "done" when you've finished." with no steps and no speech. Without it the voice commands are undiscoverable and he can't tell a practice is running. **Cost if wrong:** one line on screen he may not want; it can become a setting.
- **D-4, no step speech in E1.** The coach does not speak steps today (nothing reads `spokenDescription`); E1 speaks only the end line. Tests follow this, not any earlier wording. **Cost if wrong:** full help is read, not heard, until a later slice adds it.
- **D-5, an edited step restarts its fading.** A changed step is new to him. **Cost if wrong:** a typo fix sends one step back to full once.
- **D-6, the check waits up to two extra looks (1.5 s each).** 3a98d3's "unchanged across two looks", plus one more for a slow writer. **Cost:** "done" takes 1.5-3 s before she answers.
- **D-7, "said-no" holds back like a failed check;** "said-yes" counts like no check. His word is evidence against or for, never a verification.
- **D-8, 20 done and 5 stopped attempts kept per lesson, 50 lessons.** Enough for the rule (the ceiling is reached at the 3rd attempt, and a step's walk only matters since its last change) and the list's "N practices · last: …". Stopped attempts are capped apart so a run of stops can never push out the done ones and reset his attempt number.
- **D-9, Forget today drops attempts, not lessons.** Progress is what she observed today; a lesson is a setting he wrote, like a D1 vocabulary entry, which Forget today does not touch either. **Cost if wrong:** a lesson written today survives Forget today until he deletes it.
- **D-10, the scrapbook's clear-all does not reach lessons.** Lessons are not scrapbook entries; the Lessons section has its own "Delete all lessons". This departs from d9bb79's list (Forget today, clear-all, Start fresh, backup), which was written for stories, and is flagged for the vote. **Cost if wrong:** one more call beside the scrapbook's clear.
- **D-11, the name must be in his own words.** Whole normalized name, or every significant word of it. **Cost:** "practise the export" does not start "Export the hero to FBX"; she answers with the names, and he says one.
- **D-12, the store follows `CloudProfileCardStore`.** Owner-written text with a settings editor, `SealedDocument`, embedded/attached split in its own IPC module (the `cloudCascadeIpc.ts` pattern), created in runtime.ts beside it (5,275 lines now; the ceiling is 5,500). `settingsIpc.ts` is at 2,764 of 2,800: only the module's registration call goes there.
- **D-13, a practice anchors only to the lesson's app (builder check).** Never the window under the pointer, never a cursor or window-region fallback, and a highlight only on a name match. **Cost:** a lesson with no `app`, or for an app with no accessibility layer (Blender), shows the card with no ring. That is honest: the ring would otherwise sit on the wrong thing.
- **D-14, the station, phone and coach RPCs are refused during a practice (builder check);** the overlay's buttons and `coach.action` drive it. **Cost:** he can't advance a practice from the phone until a later slice.
- **D-15, the safety stop ends a practice (builder check).** **Cost:** a "stop" said to something else ends the practice; it counted for nothing anyway.
- **D-16, its own `lessons.command` call, not `coach.action` (builder check),** because of the handler module's ceiling and so the practice words are only accepted while a practice runs.

## Left to the builder

- Exact UI styling within the hologram theme, and where the Lessons section sits in settings.
- How the attached desktop's coach card learns about practice levels (it shows the payload the daemon sends; the label/instruction substitution happens in the daemon's practice run, so likely nothing).
