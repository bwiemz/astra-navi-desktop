# Practice Lessons (E1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** He writes a lesson in settings and practises it with the coach. Each step's help fades from full to hint to quiet on his 1st/2nd/3rd-attempt schedule, held back by a failed outcome check, his "no", or a help ask. She says it worked only when a stat-only folder check saw the file.

**Architecture:** There are three pure or near-pure cores:

- `lessonFading.ts`, the rule;
- `lessonOutcome.ts`, the folder check, with injected fs, clock and wait;
- `lessons.ts`, the sealed store and its guards.

These feed `practiceRun.ts`, which owns one attempt and drives the existing `GuidedCoach` through three small additions: `replaceStep`, `addSessionListener`, and a `practice` mode that anchors only to the lesson's app.

Around them:

- The daemon exposes `lessons.*` calls in their own handler module.
- The brain gets one tool, `lesson_practice`, gated on his own words.
- voiceControl adds the practice words, ends a practice at the four stop sites, and speaks the end line that arrives in the coach payload.
- Settings get a Lessons section in its own IPC module.

**Tech Stack:** TypeScript (strict), Node 24, Electron IPC, Vitest, `SealedDocument`.

**Spec:** `docs/superpowers/specs/2026-12-15-practice-lessons-design.md` (G48 votes and builder check folded in). Read it first. It is the authority, and where this plan and the spec differ, the spec wins.

**Branch:** `feat/practice-lessons`, started from `docs/practice-lessons` (origin/next 7b27ad7d plus the spec and this plan), in its own worktree. One PR into `next` carries the spec and the plan. Nothing is built before the G48 vote closes.

## Global Constraints

- **The coach stays read-only.** `executedMutatingAction: false` holds on every practice step. No lesson text becomes a tool call, click, key or brain instruction.
- **Only the settings editor writes lessons.** It writes through `addLesson` / `editLesson` / `deleteLesson` / `resetLessonProgress` / `deleteAllLessons`, reached from `src/main/settingsHandlers/lessonsIpc.ts` (embedded) or `lessons.add|edit|delete|resetProgress|deleteAll` (attached). Only the practice run calls `recordAttempt`. `addedBy` is always `"settings"`.
- **She never says "that worked" / "you did it" / "well done" / "done right" / "nailed" except on verdict `passed`.** End lines are made by code from the spec's table, verbatim, never by the brain.
- **Fading is decided only by `helpLevels(lesson)`.** It is pure: no I/O and no clock.
- **The check uses only `realpath`, `readdir` and `lstat`.** It never reads a file's contents, never follows a link, opens one folder only, looks at no more than 2,000 names, and allows `mtime ≥ startedAt − 2000`. It looks again after 1.5 s, and a third time if the size or mtime changed.
- **Limits:**
  - 50 lessons;
  - name 1-60 characters;
  - app ≤80 characters;
  - 1-20 steps;
  - step title 1-80 characters, instruction 1-280, control ≤80;
  - pattern ≤64 characters, made only of letters, digits, space, `.`, `-`, `_`, `*`, `?`, with at least one literal;
  - attempts kept: the last 20 `done` and the last 5 `stopped`;
  - no control characters or line breaks in any field;
  - `sanitizeCoachText` applied at save.
- **Progress holds no words.** It stores times, `ended`, `check`, and step ids in `helpAsked` / `shownAgain` only. It holds no file name and nothing read off the screen, and is never written to memory, recall, dreaming or a prompt.
- **Under a practice, the coach never calls `spatialBinder.capture`** and uses no cursor or window-region fallback. A highlight requires a name match (score > 0). Hint and quiet steps resolve nothing.
- **The practice words are whole utterances, in English:**
  - "next" / "next step";
  - "hint";
  - "show me that part again" / "show me again" / "show me that again" / "show me that part";
  - "done" / "I'm done" / "finished".
  - They are commands only while a practice runs.
  - None of them may equal, contain, or be contained in a control phrase, fast command, or wake word.
- **Line ceilings:**
  - `src/daemon/runtime.ts` ≤ 5,500 (5,275 now);
  - `src/main/settingsIpc.ts` ≤ 2,800 (2,764 now): only the `registerLessonsIpc` call and its deps go there;
  - handler modules ≤ 1,750 (`agencyMissionHandlers.ts` is at 1,732: do not add to it).
- **Tests:** no fake timers, no real sleeps, no automatic retries. Clocks and waits are injected. Tests reach loopback only.
- **Throwaway daemon or CLI runs** set `ASTRA_NAVI_NO_OS_KEYRING=1` and `ASTRA_NAVI_NO_CODE_FIXES=1`. Never use real data dirs or the OS keyring.
- **Prettier** runs only on your own lines. Never use `--write` on a whole existing file; new files are fine.
- **Copy, verbatim (spec):**
  - hint step: label "Step k of N", instruction "Say "hint" for a hint, or "show me that part again"."
  - quiet step in a guided run: instruction "Say "next" when you've done it."
  - quiet run: "Practising <name>. Say "done" when you've finished."
  - the "Which part?" question, and "Which part? Say its number."
  - the end lines in the spec's "What she says" table
  - the save refusals in "The outcome check"
  - "Say the lesson's name and I'll start it."
  - "A practice is running on the PC."

## Review Focus

1. **The lesson is edited or deleted while a practice of it runs.** `recordAttempt` on a deleted id records nothing and never recreates the lesson. On an edited lesson, step ids no longer present are dropped from `helpAsked` / `shownAgain`. Test in Task 3.
2. **The daemon dies mid-attempt.** No half attempt is written, and the next practice has the same attempt number (attempts are written only at the end). Test in Task 5.
3. **[Practise] is clicked while a practice runs** (same lesson or another). The first is recorded `stopped`, and the card switches to the new run with no "Did it work?" left open. Test in Task 5.
4. **A lesson name in Japanese or Chinese** (no spaces) starts only when his own words contain the whole normalized name. The significant-word rule splits on whitespace only. Test in Task 7.
5. **Her data is locked when an attempt ends.** `recordAttempt` refuses. She still shows and says the line, the run ends cleanly, and the next practice is the same attempt number. Test in Task 5.

---

### Task 1: The fading rule

**Files:**

- Create: `src/core/lessonFading.ts`
- Test: `tests/lessonFading.test.ts`

**Interfaces:**

- Consumes: the `Lesson`, `LessonStep` and `LessonAttempt` types. Define them in `src/core/lessonTypes.ts` here, exactly as the spec's "The lesson" block; Task 3 imports them.
- Produces:
  - `export type HelpLevel = "full" | "hint" | "quiet";`
  - `export function helpLevels(lesson: Pick<Lesson, "steps" | "attempts">): { attemptNumber: number; levels: Record<string, HelpLevel>; shape: "guided" | "quiet" };`

- [ ] **Step 1: Write the failing tests.** Table-driven, one `it` per row. Build lessons with two steps `a`, `b` and attempts made by a helper `att(ended, check, helpAsked = [], shownAgain = [], startedAt)`:
  - no attempts → `{ attemptNumber: 1, levels: { a: "full", b: "full" }, shape: "guided" }`
  - one `done`/`passed` → attempt 2; levels `hint`, `hint`
  - two `done`/`passed` → attempt 3; `quiet`, `quiet`; shape `"quiet"`
  - two `done`/`none` → attempt 3; `quiet`, `quiet` (no check is not a failure)
  - two `done`/`said-yes` → `quiet`, `quiet`
  - `done`/`passed`, then `done`/`failed` → attempt 3; `hint`, `hint` (held)
  - `done`/`passed`, then `done`/`said-no` → `hint`, `hint`
  - `done`/`passed` with `helpAsked: ["a"]` → attempt 2; `a: "full"`, `b: "hint"` (a hint holds a step at its level, and that level was full)
  - two `done`/`passed`, the second with `helpAsked: ["b"]`, `shownAgain: ["b"]` → `a: "quiet"`, `b: "full"`; shape `"guided"`
  - three `stopped` attempts with `helpAsked: ["a"]` and nothing else → attempt 1; both `full` (stopped counts for nothing, help asks included)
  - one `done`/`passed` at t=100; step `a` has `editedAt: 150` → `a: "full"`, `b: "hint"`
  - a third step `c` whose id is in no attempt, after two clean attempts → `c: "full"`
  - ceiling: attempt 2 is never `quiet`, even if every earn would allow it (assert via the 1-attempt rows)

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/lessonFading.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `helpLevels` in `src/core/lessonFading.ts`.** It follows the spec's "The fading rule" points 1-4:
  - walk `done` attempts oldest first;
  - skip attempts with `startedAt ≤ step.editedAt`;
  - `shownAgain` → full; else `helpAsked` → held; else `failed` / `said-no` → held; else one level down;
  - result = `min(earned, ceiling)`, where the ceiling is full, hint, quiet for attempt 1, 2, 3+.

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/lessonFading.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git add src/core/lessonTypes.ts src/core/lessonFading.ts tests/lessonFading.test.ts && git commit -m "feat(lessons): the fading rule, pure, from his own attempts"`

### Task 2: The outcome check

**Files:**

- Create: `src/core/lessonOutcome.ts`
- Test: `tests/lessonOutcome.test.ts`

**Interfaces:**

- Consumes: `LessonOutcome` (Task 1's types); `isInsideDataDir(path, dataDir)` (`src/core/transientDirs.ts:212`); `ExclusionPolicy.isExcluded({ path })` (`src/core/exclusionPolicy.ts:2493`).
- Produces:
  - `export interface OutcomeFs { realpath(p: string): Promise<string>; readdir(p: string): Promise<string[]>; lstat(p: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; isDirectory(): boolean; size: number; mtimeMs: number }> }`
  - `export interface OutcomeDeps { fs: OutcomeFs; dataDir: string; exclusionPolicy: () => ExclusionPolicy | null; wait: (ms: number) => Promise<void>; platform: NodeJS.Platform }`
  - `export async function validateOutcomeAtSave(raw: { folder: string; pattern: string }, deps: OutcomeDeps): Promise<LessonOutcome>`, which throws `LessonRefusedError` (exported from here, `.message` = the spec's refusal text).
  - `export type OutcomeVerdict = { kind: "passed"; fileName: string } | { kind: "failed" } | { kind: "none"; reason: "folder-gone" | "folder-excluded" | "folder-too-big" | "still-writing"; fileName?: string };`
  - `export async function checkOutcome(outcome: LessonOutcome, startedAt: number, deps: OutcomeDeps): Promise<OutcomeVerdict>`
  - `export function matchesPattern(name: string, pattern: string, platform: NodeJS.Platform): boolean`

- [ ] **Step 1: Write the failing tests.**
  - **Save refusals,** each with its exact spec message: a relative folder; a missing folder; a file instead of a folder; an excluded folder (a stub policy whose `isExcluded` returns true for the path); a folder inside `dataDir`; patterns `"*"`, `"a/b.fbx"`, `"..fbx"` with `..`, `"x\\y"`, a 65-character pattern, and `"*.fb$"`.
  - **Save resolves the path:** a folder given through a link is stored as its `realpath`.
  - **Check, with a fake `OutcomeFs` that records calls:**
    - a matching regular non-empty file with `mtimeMs = startedAt - 1500` → `passed`;
    - with `startedAt - 3000` → `failed`;
    - zero size → `failed`;
    - a matching name that is a link (`isSymbolicLink` true) → skipped, so `failed`;
    - a match only inside a subfolder (`readdir` returns the folder's name only) → `failed`, and `readdir` is called once, with the outcome folder;
    - a size that changes between look 1 and look 2 and holds at look 3 → `passed` with `wait` called twice with 1500;
    - a file that grows across all three looks → `none` with `reason: "still-writing"` and its `fileName` (5f0faf: not `failed`);
    - more than 2,000 names → `none` / `folder-too-big`;
    - the folder now excluded → `none` / `folder-excluded`;
    - `realpath` throws ENOENT → `none` / `folder-gone`;
    - the fake fs exposes no `open` / `readFile`, and the test asserts the recorded call names are a subset of `realpath`, `readdir` and `lstat`.
  - **`matchesPattern`:** `"*.fbx"` matches `"Hero.fbx"` on linux and not `"Hero.FBX"`, but does on `"win32"` and `"darwin"`; `"hero_v?.glb"` matches `"hero_v2.glb"`; regex characters in names (`"a+b.fbx"`) match literally.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/lessonOutcome.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it in `src/core/lessonOutcome.ts`.** Follow the spec's "The outcome check" at save and "At "done"" steps 1-6. The glob becomes an anchored RegExp built from escaped literal runs, with `*` → `.*` and `?` → `.`, and the `i` flag off on linux.

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/lessonOutcome.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): the stat-only outcome check and its save guards"`

### Task 3: The sealed lesson store

**Files:**

- Cherry-pick: 30c849d8 (`SealedDocument.keepAsideOnNextWrite`), only if `grep -q keepAsideOnNextWrite src/core/sealedFile.ts` fails on the branch.
- Create: `src/core/lessons.ts`
- Test: `tests/lessons.test.ts`

**Interfaces:**

- Consumes: Task 1's types; Task 2's `validateOutcomeAtSave`, `OutcomeDeps` and `LessonRefusedError`; `SealedDocument` (`src/core/sealedFile.ts:100`: `read(): Promise<string | null>`, `write(text): Promise<void>`, `remove(): Promise<boolean>`); `sanitizeCoachText` (guidedCoachCore.ts:217).
- Produces:
  - `export const LESSONS_SEALED_FILE = "lessons.enc";`
  - `export interface LessonDraft { name: string; app?: string; steps: { id?: string; title: string; instruction: string; control?: string }[]; outcome: { folder: string; pattern: string } | null }`
  - `export class LessonsStore`, with:
    - `constructor(plainFile: string, options: { encryptedStore?: EncryptedStore | null; now?: () => number; outcomeDeps: OutcomeDeps })`
    - `load(): Promise<void>`
    - `list(): Lesson[]` (clones)
    - `get(id: string): Lesson | null`
    - `findByName(name: string): Lesson | null` (normalized: trim, collapse spaces, lower case)
    - `addLesson(draft: LessonDraft): Promise<Lesson>`
    - `editLesson(id: string, draft: LessonDraft): Promise<Lesson>`
    - `deleteLesson(id: string): Promise<boolean>`
    - `resetLessonProgress(id: string): Promise<Lesson | null>`
    - `deleteAllLessons(): Promise<void>`
    - `recordAttempt(lessonId: string, attempt: LessonAttempt): Promise<boolean>`
    - `forgetLessonAttemptsSince(cutMs: number): Promise<number>`
  - `export function normalizeLessonName(name: string): string`

- [ ] **Step 1: Cherry-pick 30c849d8 if needed,** then check that `git diff 30c849d8^ 30c849d8` equals `git show HEAD --format=` (byte for byte). Commit as the cherry-pick (keep its message).

- [ ] **Step 2: Write the failing tests.** Use a real `EncryptedStore` in a `mkdtemp` folder, as `tests/cloudProfileCard.test.ts:20-48` does, and a stub `outcomeDeps`.
  - **add:**
    - stamps `id`, step ids, `addedBy: "settings"` and `addedAt = now()`;
    - trims and sanitizes;
    - refuses: a duplicate normalized name ("Export the Hero" against "export the hero"), 0 or 21 steps, an over-long field, a line break, a 51st lesson, and an outcome the stub refuses (its message passes through).
  - **edit:**
    - keeps unchanged step ids and their `editedAt`;
    - sets `editedAt = now()` on a step whose title, instruction or control changed;
    - a new step gets a new id;
    - stamps the lesson's `editedAt`;
    - keeps `attempts`.
  - **recordAttempt:**
    - appends;
    - keeps the last 20 `done` and the last 5 `stopped`, in order;
    - on an unknown id it returns `false` and writes nothing (Review Focus 1);
    - on an edited lesson, step ids no longer present are dropped from `helpAsked` / `shownAgain` (Review Focus 1).
  - **forgetLessonAttemptsSince:** drops attempts with `endedAt ≥ cut` and keeps lessons; an attempt started before the cut that ended after it is dropped (d9bb79); one that ended before the cut is kept.
  - **resetLessonProgress / deleteLesson / deleteAllLessons:** as named; `deleteAllLessons` removes the sealed file.
  - **Sealed:**
    - the file on disk is `lessons.enc` and does not contain the lesson name in plain text;
    - bad JSON, `{ version: 2 }`, and `{ version: 1, lessons: "x" }` each load as empty, and the next write leaves a `lessons.enc.unopened-*` copy beside the new file (keepAside);
    - a stored lesson is the exact shape, with no extra keys.

- [ ] **Step 3: Run, and see it fail.** Run `npx vitest run tests/lessons.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement `src/core/lessons.ts`.**
  - Parse by hand into the exact shape, like `parsePersistedCard` (cloudProfileCard.ts:280).
  - Call `keepAsideOnNextWrite()` on any whole-document failure.
  - Serialise writes through one promise chain, like `CloudProfileCardStore.persist`.

- [ ] **Step 5: Run, and see it pass.** Run `npx vitest run tests/lessons.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "feat(lessons): the sealed lesson store, written only by its own functions"`

### Task 4: The coach under a practice

**Files:**

- Modify: `src/core/guidedCoachCore.ts`:
  - `InternalSession` :452-465;
  - `resolveTargetWindow` :596 (the `spatialBinder.capture` at :622);
  - `groundTargetViaAccessibility` :718 (the ranked loops :760-830, the cursor fallback :834-857);
  - `resolveStep` :875 (the grounding chain :1014-1033);
  - `emitUpdate` :1171;
  - `start` :1218;
  - `nextStep` :1303.
- Test: `tests/guidedCoachPractice.test.ts`

**Interfaces:**

- Consumes: none from earlier tasks.
- Produces:
  - **`GuidedCoachStepInput`** gains `highlight?: boolean`, default true. `false` means: no window lookup, no controls read, no rect.
  - **`start(task, options)`'s options** gain `practice?: { lessonId: string; name: string }`. Under it:
    - `resolveTargetWindow` uses only `options.resolveWindow`, with no `spatialBinder.capture` and no layout fallback;
    - grounding skips the cursor fallback and the window-region rect;
    - the ranked loops accept an element only if `scoreAccessibilityElement(...) > 0`.
  - **`replaceStep(sessionId: string, index: number, input: GuidedCoachStepInput): Promise<GuidedCoachStep | null>`** swaps `templates[index]`. If `index === stepIndex`, it re-resolves and emits; otherwise it only stores the swap. It never stops the session.
  - **`addSessionListener(fn: (session: GuidedCoachSession, change: "start" | "next" | "prev" | "repeat" | "replace" | "stop" | "completed") => void): () => void`**
  - **`CoachOverlayPayload` and `GuidedCoachSession`** gain `practice?: { lessonId: string; name: string; say?: string; asking?: "which-part" | "did-it-work" } | null`. `practiceRun` sets `say` and `asking` through a new `setPracticeNote(sessionId, note: { say?: string; asking?: ... } | null): void`, which emits.
  - **`isPracticeActive(): boolean`**

- [ ] **Step 1: Write the failing tests.** Use a stub `spatialBinder` whose `capture` is a spy, a stub `platformAdapter` (layout and controls spies), and `onHighlight` captured.
  - With `practice` set, the pointer's window is her own (the stub capture returns `{ app: "astra-navi" }`), and `resolveWindow` returns null: `capture` is never called, and no step has a rect (`highlight` null, `targetRect` null).
  - With `practice` set and `resolveWindow` returning a window, `controls` returns `[{ name: "Unrelated", kind: "button", rect }]` and the step's `control` is `"Export"`. There is no highlight (score 0). With `[{ name: "Export FBX", ... }]` there is a highlight with `source` `"accessibility"`.
  - A step with `highlight: false` calls neither `resolveWindow`, `layout` nor `controls`.
  - `replaceStep` on the current index emits once with the new label, the session stays `active`, and the listener gets `"replace"`, never `"stop"`.
  - `nextStep` on the last step fires the listener with `"completed"`. `stop` fires `"stop"`.
  - With `practice` unset, all of today's behaviour holds. The existing `tests/guidedCoach.test.ts` and `tests/p2GuidedCoachOverlay.test.ts` still pass untouched.
  - `setPracticeNote` emits a payload carrying `practice.say`.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/guidedCoachPractice.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the additions listed under Produces in `guidedCoachCore.ts`.** Keep every existing path unchanged when `practice` is unset. The privacy, password and anti-cheat refusals (`assertCoachingAllowed`, the teardown at :912-935) run on any window the practice resolver returns.

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/guidedCoachPractice.test.ts tests/guidedCoach.test.ts tests/p2GuidedCoachOverlay.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(coach): a practice mode that anchors only to the lesson's app, plus replaceStep and session listeners"`

### Task 5: The practice run

**Files:**

- Create: `src/core/practiceRun.ts`
- Test: `tests/practiceRun.test.ts`

**Interfaces:**

- Consumes:
  - Task 1's `helpLevels`;
  - Task 2's `checkOutcome` and `OutcomeDeps`;
  - Task 3's `LessonsStore` (`get`, `recordAttempt`);
  - Task 4's `start(..., { steps, practice, resolveWindow })`, `replaceStep`, `addSessionListener`, `setPracticeNote` and `isPracticeActive`;
  - `PlatformAdapter["windowManager"]["layout"]`.
- Produces:
  - `export class PracticeRuns`, with:
    - `constructor(deps: { store: LessonsStore; coach: GuidedCoach; outcomeDeps: OutcomeDeps; layout: () => Promise<CoachWindowTarget[]>; isOwnWindow: (w: CoachWindowTarget) => boolean; now: () => number })`
    - `start(lessonId: string): Promise<{ started: true; attemptNumber: number } | { started: false; reason: string }>`
    - `command(action: "next" | "hint" | "again" | "done" | "stop" | "pick" | "yes" | "no", pick?: string): Promise<boolean>`, which returns whether it acted
    - `active(): { lessonId: string; name: string; asking: "which-part" | "did-it-work" | null } | null`
    - `endAsStopped(): void`
  - The end lines and step copy are exported constants (`PRACTICE_LINES`), so Task 8's and the tests' strings come from one place.

- [ ] **Step 1: Write the failing tests.** Use a real `GuidedCoach` with stubs (as in Task 4), a `LessonsStore` on a temp `EncryptedStore`, a stub `OutcomeDeps` whose verdict each test sets, and an injected `now`.
  - **First attempt:** every step is shown with its title and instruction. "next" ×3 then "done" with verdict `passed` ends with `practice.say` = "That worked: I can see hero.fbx in Exports." and one stored attempt `{ ended: "done", check: "passed", helpAsked: [], shownAgain: [] }`.
  - **Second attempt:** step 1's label is "Step 1 of 4" and its instruction is the hint copy. "hint" swaps in the step title with no stop, and the stored attempt has `helpAsked: [step1]`. "again" shows the full step with `shownAgain: [step1]`.
  - **The quiet run:** after two clean attempts, the coach starts with one step "Practising <name>. Say "done" when you've finished.". "again" sets `asking: "which-part"` and the card lists the numbered titles. `command("pick", "2")` shows step 2 in full and records it. `command("pick", "zebra")` gives "Which part? Say its number.".
  - **Each verdict's line** comes exactly from the spec's table. For `failed`, `none`, `said-yes` and `said-no`, no `say` contains "worked" in the "That worked" sense, "did it", "well done", "done right" or "nailed" (assert against the `PRACTICE_LINES` values; "it worked" appears only in the yes-word list, never in a `say`).
  - **Still being written:** verdict `none` / `still-writing` gives the spec's "was still being written. Did it work?" line and `asking: "did-it-work"`; `said-yes` after it fades like no check.
  - **"Did it work?":** for a lesson with no outcome, `done` sets `asking: "did-it-work"`. `command("yes")` → `said-yes`. A new `start` while asking → the old attempt is stored with `check: "none"`. `now` advanced past 60 s, then `command("yes")` → `false` and the stored `check` is `none`.
  - **Stop and overlay Next:**
    - `endAsStopped()` and the coach's `stop` (from the listener) each store `{ ended: "stopped", check: "none" }` and set no `say`;
    - the overlay's Next on the last step (`coach.nextStep()` called directly) ends as `done` and runs the check.
  - **Review Focus 2:** a run that is started and then dropped without an end (a new `PracticeRuns` over the same store, standing in for a restart) stores nothing, and the next start reports the same `attemptNumber`.
  - **Review Focus 3:** `start(B)` while A runs stores A as `stopped`, and B's first payload has `asking: null`.
  - **Review Focus 5:** with the store's `recordAttempt` throwing a locked-data error, `done` still sets the `say` line, `active()` becomes null, nothing throws to the caller, and the next start has the same `attemptNumber`.
  - **The app window:** `resolveWindow` picks the first `layout` window whose app or title contains the lesson's `app` as a whole word, case-insensitive, never one for which `isOwnWindow` is true. With no `app`, it is never called.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/practiceRun.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `PracticeRuns` in `src/core/practiceRun.ts`.** It follows the spec's "A practice run", "What she says" and "Did it work?". The attempt is written once, at its end. The 60 s answer window is measured with `now()`, never a timer: an answer after it is refused, and the open question is closed as `none` at the next `command`, `start` or `endAsStopped`.

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/practiceRun.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): the practice run: levels, hints, the check, honest end lines"`

### Task 6: The daemon calls, coach guards and wipe paths

**Files:**

- Create: `src/daemon/handlers/lessonsHandlers.ts`
- Modify:
  - `src/daemon/runtime.ts`: a `lessons` field and `practiceRuns` field next to `cloudProfileCard` (:384), created next to it (:2647) with `join(this.dataPath, "lessons.json")`, plus a getter `getPracticeRuns()`. Keep the net addition under 25 lines.
  - `src/core/crossDevice.ts`: the `coach_*` station commands :1849-1880 and the `coach.*` RPCs :2162-2187 refuse while `isPracticeActive()`.
  - `src/daemon/handlers/companionHandlers.ts:777`, `:791`.
  - `src/main/settingsHandlers/companionSoulIpc.ts:562`, `:596`.
  - `src/core/profileBackup.ts:123-135`.
  - `src/core/supportBundle.ts:142-153`.
- Test: `tests/lessonsHandlers.test.ts`, `tests/lessonsWipePaths.test.ts`

**Interfaces:**

- Consumes: Task 3's `LessonsStore` and `LESSONS_SEALED_FILE`; Task 5's `PracticeRuns`; Task 4's `isPracticeActive`.
- Produces:
  - `export function createLessonsHandlers(deps: { lessons: () => LessonsStore | null; practice: () => PracticeRuns | null; isDataLocked: () => boolean }): Record<string, RpcHandler>`, with the methods `lessons.list`, `lessons.add`, `lessons.edit`, `lessons.delete`, `lessons.resetProgress`, `lessons.deleteAll`, `lessons.practise { id }` and `lessons.command { action, pick? }`.
  - The daemon getters `getLessons(): LessonsStore | null` and `getPracticeRuns(): PracticeRuns | null`.

- [ ] **Step 1: Write the failing tests.**
  - **Handlers:**
    - each method happy path;
    - `lessons.add` with `addedBy: "agent"` in the params → stored as `"settings"`;
    - writes refused while locked;
    - `lessons.command` with an unknown action is refused.
  - **Coach guards:** `coach.nextStep`, `coach.stop` and station `coach_next` while a practice runs → refused with "A practice is running on the PC."; `coach.action` still acts.
  - **Wipe paths (`lessonsWipePaths.test.ts`):**
    - Forget today (both daemon call sites, both settings call sites) drops today's attempts and keeps lessons. It does this even with `includeRituals` false and with no episodic graph, and before anything there can throw.
    - `quarantineLockedDataDir` moves `lessons.enc`, and the next store lists no lessons.
    - `SEALED_SESSION_FILES` includes `"lessons.enc"`; a backup and restore round trip brings a lesson back.
    - `FORBIDDEN_BUNDLE_FIELDS` includes `"lessons"` and `"lessons.enc"`, and a support bundle built with a lesson present holds neither.
  - **Only the editor writes:**
    - enumerate every daemon method name across the handler modules;
    - assert that only `lessons.add|edit|delete|resetProgress|deleteAll` reach the store's writers;
    - assert that `recordAttempt` is reached only from `PracticeRuns` (a spy store wired into a full handler set, with each method called once with minimal params).

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/lessonsHandlers.test.ts tests/lessonsWipePaths.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it.** Register `createLessonsHandlers` where the daemon registers its other handler modules. Build the run's deps as follows:
  - `outcomeDeps`: `fs` from `node:fs/promises` (`realpath`, `readdir`, `lstat` only), `dataDir: this.dataPath`, `exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null`, `wait` as a `setTimeout` promise, and `platform: process.platform`;
  - `layout`: `this.platformAdapter?.windowManager.layout`;
  - `isOwnWindow`: true for a window whose `pid` is this process's or whose app matches `/astra.?navi/i`.

  Then Measure the result with `wc -l src/daemon/runtime.ts` (≤ 5,500) and keep `lessonsHandlers.ts` under 1,750 lines.

- [ ] **Step 4: Run, and see it pass.** Run the two files plus `tests/p3ArchitectureBoundaries.test.ts tests/noUnreferencedModules.test.ts tests/p5IntegrationWiring.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): daemon calls, coach guards during a practice, and every wipe path"`

### Task 7: The `lesson_practice` brain tool

**Files:**

- Create: `src/core/lessonTools.ts`
- Modify:
  - `src/core/permissions.ts` `TOOLS` (:354-406);
  - `src/core/brain.ts` (`BrainDeps` :323, a `lessons?: LessonServices` field; spread at ~:3926 beside `createShipTools`);
  - `src/daemon/runtime.ts` (pass `lessons: { practice: () => this.practiceRuns, lessons: () => this.lessons }` into `new Brain` at ~:3836);
  - `src/core/toolRouter.ts` (`HINTS` :79, with hint phrases "practise", "practice", "lesson");
  - `tests/toolSequenceGuardEveryTool.test.ts` (`EVERY_TOOL` row :59).
- Test: `tests/lessonTools.test.ts`

**Interfaces:**

- Consumes: Task 5's `PracticeRuns.start`; Task 3's `normalizeLessonName`, `findByName` and `list`; `guarded` (agentTools.ts:571); `host.policy().ownTurnWords` (permissions.ts:227).
- Produces:
  - `export interface LessonServices { practice: () => PracticeRuns | null; lessons: () => LessonsStore | null }`
  - `export function createLessonTools(host: ToolHost, services: LessonServices): ChatSessionModelFunctions`, defining `[TOOLS.lessonPractice]` with params `{ name: string }`, `additionalProperties: false`.
  - `export function namedInOwnWords(name: string, ownWords: string): boolean`

- [ ] **Step 1: Write the failing tests.**
  - **`namedInOwnWords`:**
    - "let's practise export the hero to fbx" names "Export the hero to FBX";
    - "practise the hero fbx export" names it (every significant word: export, hero, fbx);
    - "practise the export" does not;
    - "ブレンダーの書き出しを練習" names "ブレンダーの書き出し" (whole-name match, Review Focus 4);
    - "練習" alone does not.
  - **The tool:**
    - with `ownTurnWords` naming it → `PracticeRuns.start` is called and the answer is "Started <name> (attempt N)";
    - with `ownTurnWords` empty (an event or outside turn) → refused with "Say the lesson's name and I'll start it." plus the names, and no start;
    - with `ownTurnWords` "read this page" while the brain passes `name` = a real lesson → refused (the page said it, he didn't);
    - an unknown name → the list of names and no start;
    - params with `steps` → rejected by the schema.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/lessonTools.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the tool and its registration** as listed under Files. The tool's answer never includes a step's text.

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/lessonTools.test.ts tests/toolSequenceGuardEveryTool.test.ts tests/toolRouter.test.ts tests/localOnlyResultTools.test.ts tests/ship.test.ts tests/savedTaskRouting.test.ts tests/p5IntegrationWiring.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): lesson_practice starts a saved lesson only when his own words name it"`

### Task 8: Voice during a practice

**Files:**

- Modify:
  - `src/main/voiceControl.ts`:
    - the coach dispatch :2302-2341;
    - the fast `stop` path :2489-2587;
    - `cancel_task` :2431-2456;
    - `pointer_takeover` :2398-2429;
    - the hands-off handler;
    - a new `sayPracticeLine`.
  - `src/main/index.ts`: the `coach:step` handlers :3627-3640 (embedded) and :3837-3846 (attached) call `voiceController.sayPracticeLine(payload.practice.say)` once per new `say`.
- Test: `tests/practiceVoice.test.ts`

**Interfaces:**

- Consumes: Task 5's `PracticeRuns.command`, `active` and `endAsStopped` (embedded, through `daemon?.getPracticeRuns()`); Task 6's `lessons.command` (attached); Task 4's payload `practice`.
- Produces:
  - `export function parsePracticeWord(said: string): "next" | "hint" | "again" | "done" | "yes" | "no" | null`
  - `VoiceController.sayPracticeLine(text: string): void`, which calls `speaker?.say(text, { outsideText: true })`.

- [ ] **Step 1: Write the failing tests.**
  - **`parsePracticeWord`:**
    - each listed form maps to its action, with whole utterances only, so "next week" and "done with that email" give `null`;
    - "yes", "yeah", "yep", "it did" and "it worked" → `"yes"`; "no", "nope", "it didn't" and "it didn't work" → `"no"`.
  - **Collisions, both directions:** for every form, `classifyControlCommand(form)`, `parseFastVoiceCommand(form)` and `afterWakeName(form)` give nothing. For every control phrase and fast-command sample in their existing test tables, `parsePracticeWord` gives `null`.
  - **Embedded:**
    - with a practice active, "hint" reaches `command("hint")` and returns `"answered-here"` without the brain;
    - with none active, "hint" goes to the brain as today;
    - "yes" / "no" are taken only while `active().asking === "did-it-work"`, and "2" or a title's words only while it is `"which-part"`.
  - **The stop sites:**
    - a plain "stop", a `cancel_task`, a pointer takeover and hands-off each call `endAsStopped()`;
    - "stop talking" does not.
  - **Attached:** while the last payload's `practice` is set, the practice words go to `lessons.command` on the attached client; when it is null, they don't.
  - **Speech:** a payload with a new `practice.say` makes one `speaker.say(line, { outsideText: true })` call. The same `say` re-emitted makes no second call.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/practiceVoice.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it.** Put the practice dispatch next to the coach dispatch (before the brain), returning `"answered-here"` like the coach's. Check the new block for `overReadOut`: words over a read-out are never practice commands (sync checklist 8b).

- [ ] **Step 4: Run, and see it pass.** Run `npx vitest run tests/practiceVoice.test.ts` plus every existing `tests/voiceControl*.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): practice words by voice, the stop sites end a practice, and her end line is spoken"`

### Task 9: The Lessons section in settings

**Files:**

- Create: `src/main/settingsHandlers/lessonsIpc.ts`
- Modify:
  - `src/main/settingsIpc.ts`: the import and one `registerLessonsIpc({...})` call next to `registerVocabularyIpc` (:2453);
  - `src/main/index.ts`: supply `lessons: () => daemon?.getLessons() ?? null` and `practice: () => daemon?.getPracticeRuns() ?? null` next to `cloudProfileCard` (:2651);
  - `src/preload/settings.ts` (next to `addVocabulary` :287);
  - `src/renderer/settings.html` (a `section` after `#sec-voice`'s vocabulary block :582-604, `id="lessons-title"`);
  - `src/renderer/src/settings.ts` (`show(view)` :228 calls a new `showLessons(view)`).
- Test: `tests/lessonsIpc.test.ts`, `tests/lessonsSettingsPage.test.ts`

**Interfaces:**

- Consumes: Task 3's store functions; Task 6's `lessons.*` (attached); Task 5's `PracticeRuns.start` (embedded); Electron `dialog.showOpenDialog({ properties: ["openDirectory"] })`.
- Produces:
  - **The IPC channels:**
    - `settings:lessons-list`;
    - `settings:lesson-save` (a `LessonDraft` plus an optional `id`);
    - `settings:lesson-delete` (an id string);
    - `settings:lesson-reset` (an id string);
    - `settings:lessons-delete-all`;
    - `settings:lesson-practise` (an id string);
    - `settings:lesson-pick-folder`, which returns the picked path or null.
  - Each runs `assertSettingsWindow` first; writes also run `assertDataUnlocked`.
  - **The preload methods:** `listLessons`, `saveLesson`, `deleteLesson`, `resetLesson`, `deleteAllLessons`, `practiseLesson`, `pickLessonFolder`.

- [ ] **Step 1: Write the failing tests.**
  - **IPC:**
    - each channel from the settings window;
    - each refused from another window ("Not allowed from here.");
    - writes refused while locked;
    - embedded calls go to the store, and attached calls go to `remote.call("lessons.*")`.
  - **Page, in the existing settings page test harness:**
    - New lesson → fill → Save shows the review summary with every step in order and "She will look in <folder> for a new file matching <pattern>", and nothing is stored yet;
    - "Save this lesson" stores it;
    - a refusal shows inline;
    - Reset and Delete each ask once;
    - the row shows "N practices · last: <it worked | it didn't | not checked>";
    - [Practise] calls `practiseLesson`.

- [ ] **Step 2: Run, and see it fail.** Run `npx vitest run tests/lessonsIpc.test.ts tests/lessonsSettingsPage.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it,** following `registerVocabularyIpc` / `cloudCascadeIpc.ts`'s embedded/attached split. Measure `wc -l src/main/settingsIpc.ts` (≤ 2,800).

- [ ] **Step 4: Run, and see it pass.** Run the two files plus `tests/p3ArchitectureBoundaries.test.ts tests/pr22WindowsUpdatesCi.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(lessons): the Lessons section in settings; saving is the review"`

### Task 10: The Blender measurement, docs and the full suite

**Files:**

- Create: `scripts/measure-lesson-blender.ts` (a throwaway-safe script)
- Modify: `CHANGELOG.md` (`[Unreleased]`, Added), and `README.md` counts via `node scripts/check-doc-counts.mjs --write`

- [ ] **Step 1: Write the measurement script.** It runs, with `ASTRA_NAVI_NO_OS_KEYRING=1` and `ASTRA_NAVI_NO_CODE_FIXES=1`:
  - `blender --background --factory-startup --python-expr` exporting the default cube as FBX into a fresh temp folder;
  - `checkOutcome` on a lesson outcome for that folder and `*.fbx`, with the real fs and real 1.5 s waits;
  - a second export into another folder, with the check run on the first folder and a later `startedAt`.

  Expected output: `passed hero.fbx`, then `failed`.

- [ ] **Step 2: Run it,** and paste its output into the PR body under "Measured". Delete its temp folders.

- [ ] **Step 3: Write the CHANGELOG entry** (Added: practice lessons), recount with `node scripts/check-doc-counts.mjs --write`, and run `npm run -s typecheck`.

- [ ] **Step 4: Run the full suite.** Run `npx vitest run --maxWorkers=6`. Expected: every file passes.

- [ ] **Step 5: Commit.** `git commit -m "docs(lessons): changelog, counts, and the Blender measurement script"`
