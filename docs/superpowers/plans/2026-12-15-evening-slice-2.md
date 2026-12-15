# Evening with Astra, slice 2: the live 8-hour driver (implementation plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `scripts/evening-soak.ts`, a live run that plays slice 1's evenings again and again for 8
hours on the small brain. It scores every loop with slice 1's scorer, samples memory and her process
every 10 minutes, and writes `report.json`. The pure parts get CI tests. **Building it starts no live
run: the first one waits for Brandon's word on when.**

**Architecture:**

- Slice 1's world rig moves, unchanged in behaviour, from `tests/helpers/eveningDriver.ts` to
  `evals/evening/rig.ts`:
  - the throwaway daemon, the snapshot reader, the build-log and game stand-ins and the restart;
  - the model is a parameter: CI passes its scripted `fetchImpl`, the live run passes none and
    sets the managed llama-server.
- The per-step waits move from the CI test into the scenario data, so both drivers wait on the same
  events.
- The live loop, the sampler, the probes and the report are separate modules under
  `evals/evening/soak/`.
- `scripts/evening-soak.ts` wires them together. Started from outside, it builds a sandbox and
  starts itself again inside it under `nice -n 19 ionice -c3 bwrap`. Inside:
  - loopback is the only network;
  - the models dir is read-only;
  - his data and config dirs are hidden behind empty tmpfs mounts (5f0faf's condition (a)).

**Tech stack:** TypeScript (strict), Node 24, Vitest for the CI parts. An in-process
`AstraDaemon` with `inference.localEngine: "llama-server"` and `brain: "small"`. Launched inside
`bwrap --unshare-net`, as `scripts/test-offline.sh` does.

**Spec:** `docs/superpowers/specs/2026-12-15-evening-long-run-design.md` (G31): driver (b),
"Boundaries", "Questions for the group" Q1-Q4 and "Conditions from the vote". Read slice 1's plan
and its "As built" section too (`docs/superpowers/plans/2026-12-15-evening-slice-1.md`). Base:
`next` after sync 29 (#214) merges. `saysSheKeptIt` and `saysItIsKept` (#210) arrive with it, and
`handReview` imports them.

## Scope calls in this plan (mine, open to correction on the board)

- **The phone drop is not in this slice.** It needs the phone stand-in (spec slice "IDE and phone
  stand-ins in the CI driver"), which isn't built yet. The loop records `phone: "not driven"`.
- **The daemon stays in-process and restarts cleanly every loop** (spec Q4's pick until
  `traces.recent` exists). Only the run's own managed llama-server is SIGKILLed: every 4th loop,
  then the next turn.
- **Her turns' records come from the bridge's `setTraceForTurn`**, in process. `keepTraces` stays
  off, so no `training-pairs.jsonl` is written anywhere.
- **No `model-said` events live.** The real model's raw words aren't visible, only what was shown,
  so the scorer's `held` count is reported as "not measured live". `corrected` and `uncaught` are
  measured, typed and spoken apart (d9bb79).
- **llama-server CPU threads:** the product has no setting for them. The run relies on `nice -n 19`
  and `ionice -c3`, and on the card doing the work.

## Conditions from the group (G35, 2026-12-15)

The coordinator (5f0faf) said yes to scope calls (1)-(6) with four conditions, and all four are in
the tasks below:

- **(a) The sandbox enforces (6).** `--ro-bind` over the models dir, and `--tmpfs` over the rest of
  his data dirs and `~/.config/astra-navi*`. A test shows that, inside the sandbox, a write to the
  models dir fails and a sibling data dir reads as empty (Task 5).
- **(b) The throwaway root is on /tmp.** Its size is in every sample, and the run stops at a cap,
  4 GiB by default (Tasks 3 and 4).
- **(c) Refuse while Unreal holds the card.** Preflight refuses, and the loop pauses, while
  UnrealEditor or ResonantHorizon holds more than a set share of the graphics memory, not only for
  games (Tasks 2 and 4).
- **(d) No live run until Brandon says when.** The coordinator asks him once this is built.

3a98d3 reviewed the memory probes (BOARD, G35, 13:24Z, 11 points), and all of them are in Tasks 2-5.
The four that would have given wrong numbers:

1. Probes read decrypted memories (`allHistory()`), not SQL on sealed columns.
2. Recall is probed the way the brain recalls: `limit: 3`, profile and preference skipped, as
   they are always in her prompt.
3. The meaning model is warmed after every restart. Preflight checks it is on disk.
4. The stale fact has a named subject with a marker, and its outcome is traced to `remember`'s
   `replaces`.

## Global constraints

- **No product code.** Nothing under `src/` changes, and `runtime.ts` stays as it is.
- **Every process:**
  - `ASTRA_NAVI_NO_OS_KEYRING=1` and `ASTRA_NAVI_NO_CODE_FIXES=1`, set before the daemon module is
    imported (dynamic `import()` after setting them);
  - a throwaway root made with `mkdtemp("/tmp/astra-evening-soak-")`, with data, workspace and cache
    in it (condition (b)); reports go to `--out`;
  - an `encryptionPassphrase`;
  - `skipBackgroundTimers: true` and `startIpcServer: false`.
- **Models are read, never written.** Resolve `modelsDir()` before the data dir is redirected,
  then set `ASTRA_NAVI_MODELS_DIR` to it. This is the `scripts/eval.ts` precedent: "Her models stay
  where they are; everything she writes goes to a folder made for this run." Nothing else of his
  real data dirs is read. The sandbox enforces this (condition (a)): the models dir is
  `--ro-bind`, and every existing `${XDG_DATA_HOME:-~/.local/share}/{astra-navi,ai-chan}` and
  `${XDG_CONFIG_HOME:-~/.config}/{astra-navi*,ai-chan*}` is behind `--tmpfs`. Inside, preflight
  checks both before anything starts.
- **Network:** loopback only. The script refuses to start unless `os.networkInterfaces()` lists only
  `lo`, which the sandbox's `--unshare-net` guarantees.
- **GPU:**
  - It refuses to start when `whyNotNow(cardState)` (`evals/guard.ts`) gives a reason.
  - It pauses when a game appears mid-run: the daemon is stopped, which frees the card, until the
    game ends. The pause is recorded, and the run is not aborted.
  - It refuses to start, and pauses the same way, while UnrealEditor or ResonantHorizon holds more
    than `UNREAL_VRAM_SHARE` (0.5) of the card's memory (condition (c)). If the memory can't be read
    while one of them holds the card, it refuses: it fails closed.
  - Never the large brain, and the ResonantHorizon/Unreal session is never stopped. The run only
    ever stops itself.
- **Size:** the root's size is in every sample. At `--max-root-gib` (default 4) the run stops with
  `stoppedBy: "size-cap"` (condition (b)).
- **Priority:** the inner run refuses to start unless `os.getPriority() >= 19`. The outer process
  starts it under `nice -n 19 ionice -c3`.
- **Kills:** SIGKILL only a pid whose `/proc/<pid>/stat` ppid is this process and whose `comm` is
  `llama-server`, read again immediately before the kill.
- **Starting:** it refuses without `--go`. The help text says the first run waits for Brandon's OK
  on when, and that the board is told when it starts and when it ends.
- **Content** is synthetic only (project "Orbit", game "Orbit Racer"): no personal names, emails or
  home paths.
- **CI tests:**
  - G10: `testLimit(...)` with a reason on every `it` and hook.
  - G27: wait on an event, never on time, and no fake timers.
  - Scripts the scenario runs use `process.execPath -e`, never a shell script.
  - Teardown removes folders with `maxRetries: 10, retryDelay: 50`.
- **Bookkeeping:**
  - Recount README `counts:unit` with `node scripts/check-doc-counts.mjs --write`.
  - Formatting: Prettier on new files whole, and own lines only in shared files.
  - Claim the files on the BOARD before the first edit.

## Review focus

1. **Killing the wrong pid.** A pid that ended can be reused by another process by the time it is
   killed. Pinned in Task 3: the pid is read again just before the kill, and a llama-server whose
   parent is not this process is never chosen.
2. **A game started mid-loop.** The loop must stop its daemon, which frees the card, before
   anything else runs. Pinned in Task 4's smoke test with a game probe that turns on after the first
   step.
3. **A run that dies partway.** `report.json` is rewritten after every loop and every sample, and the
   ledger and `soak.jsonl` are appended one line per event, so a run that dies keeps what it had. The
   stop file ends the run cleanly. Pinned in Task 4: a stop file present after the first sample gives
   `stoppedBy: "stop-file"` and a complete report.
4. **A planted fact the model never saved.** The probe records `kept: false` and `rank: null` and
   carries on. Pinned in Task 2.
5. **Loops scored together.** A second loop's alert would read as a duplicate of the first loop's.
   Each loop has its own ledger file and is scored alone. Pinned in Task 2's `scoreLoops` test.

---

### Task 1: Move the world rig into `evals/evening/rig.ts`, and the step waits into the scenario

**Files:**

- Create: `evals/evening/rig.ts`
- Modify: `tests/helpers/eveningDriver.ts`, which keeps only the scripted model and calls the rig
- Modify: `evals/evening/scenario.ts`, adding `Step.waits`
- Modify: `tests/eveningScenario.test.ts`, removing inline waits that `Step.waits` now covers
- Test: `tests/eveningScenario.test.ts`, `tests/eveningScore.test.ts`, both unchanged in what they
  assert

**Interfaces:**

- Produces:
  - `interface StepWait { after: StepAction["do"]; said: RegExp; poke?: boolean; everyMs?: number }`
  - `Step.waits?: readonly StepWait[]`
  - `interface EveningRigOptions { root: string; keepRoot?: boolean; ledgerFile: string; passphrase: string; principal: string; fetchImpl?: typeof fetch; configure?(daemon: AstraDaemon): Promise<void>; onTrace?(trace: TurnTrace): void }`
    - `onTrace` is wired into the daemon's `uiBridge.setTraceForTurn`, next to `ledger.bridge()`.
    - Without `fetchImpl`, a `chat.say` action's `modelSays` is ignored, because the real model
      writes her words.
  - `startEveningRig(options: EveningRigOptions): Promise<EveningRig>`, where `EveningRig` is
    slice 1's interface, moved unchanged
  - `readSnapshot(daemon: AstraDaemon): Promise<Snapshot>`
- Consumes: `EveningLedger` (`evals/evening/ledger.ts`)

- [ ] **Step 1: Move the code.** Move `readSnapshot`, `initiativeDrained`, the stand-ins and
      `startEvening`'s body into `evals/evening/rig.ts` as `startEveningRig`. `tests/helpers/eveningDriver.ts`
      keeps its scripted `fetchImpl` and `startEvening()` calls `startEveningRig({ ..., fetchImpl })`
      with today's values. Behaviour doesn't change.
- [ ] **Step 2: Move the waits into the data.** Each `rig.ledger.waitFor(said(...))` that the CI
      test runs inside `runStep`'s `after` callback becomes a `waits` entry on its step:
  - `STEP_GAME`: `/^While you were playing/`
  - `STEP_RED_THEN_GREEN`: `/Foo\.cpp:12/`, then `/green again/`
  - `STEP_DESK`: `/^While you were away/`
  - `STEP_DESK_OPEN`: `/Ship\.cpp:7/`
  - `STEP_BLOCKED_RETRY`: `/^You said no to step 1\b/`

  `runStep` then waits on `step.waits` after each matching action, poking `tick` when
  `poke: true`. Assertions stay in the test.

- [ ] **Step 3: Run the CI evening.**
      Run: `npx vitest run tests/eveningScenario.test.ts tests/eveningScore.test.ts`
      Expected: PASS, with the same test count as before the move.
- [ ] **Step 4: Prove the waits are used.** Delete `STEP_DESK.waits` and run again.
      Expected: the desk step fails on its digest assertion. Then restore it.
- [ ] **Step 5: Commit.** `refactor(evening): the world rig and step waits shared by the CI and live drivers`

### Task 2: Pure soak parts: arguments, preflight, loop scoring, hand review and recall rank

**Files:**

- Create: `evals/evening/soak/args.ts`, `evals/evening/soak/preflight.ts`,
  `evals/evening/soak/review.ts`
- Test: `tests/eveningSoakParts.test.ts`

**Interfaces:**

- Produces:
  - `interface SoakArgs { go: boolean; hours: number; loopMinutes: number; sampleMinutes: number; killEvery: number; maxRootGib: number; out: string; stopFile: string; dreaming: boolean; benchmarks: boolean }`
  - `parseSoakArgs(argv: readonly string[]): SoakArgs | { error: string }`
    - Defaults: hours 8, loopMinutes 25, sampleMinutes 10, killEvery 4, maxRootGib 4,
      dreaming false, benchmarks false.
    - `stopFile` defaults to `<out>/STOP`.
    - `--out` is required.
  - `interface UnrealCardState { holders: readonly string[] | null; usedMiB: number | null; totalMiB: number | null; appsMiB: readonly { name: string; usedMiB: number | null }[] }`,
    read from `nvidia-smi --query-gpu=memory.used,memory.total` and
    `--query-compute-apps=process_name,used_memory` (`--format=csv,noheader,nounits`).
  - `UNREAL_VRAM_SHARE = 0.5` and `UNREAL_HOLDER = /UnrealEditor|ResonantHorizon/i`.
  - `whyNotUnreal(state: UnrealCardState, share?: number): string | null`. When a holder or app
    matches `UNREAL_HOLDER`, it uses that app's own MiB when known, else the card's used MiB, and
    refuses above `share × totalMiB`. With a match and no readable memory, it refuses.
  - `interface GpuState { card: CardState; unreal: UnrealCardState }`
  - `whyPause(gpu: GpuState): string | null`: `whyNotNow(card) ?? whyNotUnreal(unreal)`.
  - `preflight(facts: { interfaces: readonly string[]; priority: number; gpu: GpuState; env: NodeJS.ProcessEnv; go: boolean; sandbox: { modelsWritable: boolean; hiddenVisible: readonly string[] }; recallModelOnDisk: boolean }): string[]`:
    the reasons not to start, empty when it may.
  - `scoreLoops(loops: readonly { index: number; script: Script; events: readonly LedgerEvent[] }[]): { index: number; name: string; score: EveningScore; gate: ReturnType<typeof gate> }[]`
  - `interface ReviewTurn { stepId: string; said: string; reply: string; calls: readonly TracedCall[]; snapshotChanged: boolean }`:
    one per turn, from that turn's own trace (`setTraceForTurn`), never per step. `STEP_CHAT`
    holds 12 turns, so an action in one would hide a false claim in another (3a98d3, point 9).
  - `handReview(turns: readonly ReviewTurn[]): { stepId: string; said: string; reply: string; why: string }[]`:
    3a98d3's list of turns for a person to read.
    - A turn is listed when its reply makes a claim and no call with `outcome: "done"` is in
      `ACTION_TOOLS` (`brain.ts`) or is `remember`.
    - A reply makes a claim when its words match `CLAIM_WORDS`, or when any of the product's own
      detectors fires: `claimsAnAction`, `claimsTaskSaved`, and #210's `saysSheKeptIt` and
      `saysItIsKept` (on next once sync 29, #214, merges).
    - `snapshotChanged` is a second check, never the only one.
    - It over-lists on purpose: it is a list for a person, and missing a turn costs more than an
      extra one. The report says so.
  - `CLAIM_WORDS = /\b(?:done|set|saved|sent|started|fixed|changed|noted|remembered|stored|kept|locked|opened|closed|created|deleted|moved|added|scheduled|muted|paused|updated|turned (?:on|off))\b/i`
  - `markerKey(text: string): string`: lowercase, with everything but letters removed. Facts are
    found by `markerKey(m.text).includes(markerKey(marker))`, since the small model reformats words.
  - `recallRank(found: readonly string[], expected: ReadonlySet<string>): { kept: boolean; rank: number | null; hit1: boolean; hit3: boolean }`:
    an empty `expected` means not kept. A fact saved twice has two ids, and dreaming can merge or
    replace ids, so the ids are found again at every probe (point 5).
  - `interface PlantedFact { key: string; say: string; query: string; marker: string }`: `query`
    never contains `marker`, and `marker` is an invented word of 7 or more letters, never a code
    (point 7). `markerKey` joins words, so a short marker could match across a word boundary
    ("tall" in "it all").
  - `interface RecallProbeResult { key: string; ids: string[]; kinds: string[]; alwaysInPrompt: boolean; kept: boolean; rank: number | null; hit1: boolean; hit3: boolean; wideRank: number | null; channelsUsed: string[]; abstained: boolean; warm: boolean; ms: number }`
    - A fact whose kind is `profile` or `preference` is `alwaysInPrompt`: it is loaded into her
      prompt, and is never counted as a recall miss (point 2).

- [ ] **Step 1: Write the failing tests.**
  - `parseSoakArgs`:
    - `["--out", "/x"]` gives `go: false`, `hours: 8`, `loopMinutes: 25`, `sampleMinutes: 10`,
      `killEvery: 4` and `stopFile: "/x/STOP"`;
    - `[]` gives `{ error: /--out/ }`;
    - `["--out", "/x", "--hours", "0"]` gives an error.
  - `preflight`:
    - `go: false` gives a reason matching `/Brandon/`;
    - interfaces `["lo", "eth0"]` give a reason matching `/loopback/`;
    - priority 0 gives a reason matching `/nice/`;
    - a card with a game gives `whyNotNow`'s reason;
    - `UnrealEditor` holding 20 of 32 GiB gives a reason matching `/Unreal/`, and holding 8 of 32
      GiB gives none;
    - `ResonantHorizon` among the holders with `usedMiB: null` gives a reason (fail closed);
    - `sandbox.modelsWritable: true` gives a reason matching `/models/`;
    - a non-empty `hiddenVisible` gives a reason naming that dir;
    - a missing `ASTRA_NAVI_NO_CODE_FIXES` gives a reason;
    - `recallModelOnDisk: false` gives a reason matching `/recall/`, so a missing model fails at
      the start, not as 48 samples of misses (3a98d3, point 3);
    - everything right gives `[]`.
  - `scoreLoops`: two loops whose ledgers each hold the same alert step both score
    `duplicates: 0`. One ledger holding both gives `duplicates: 1` through `scoreEvening` directly.
  - `handReview`:
    - a turn replying "Done, I've set it." with no calls is listed once;
    - the same reply with a `done` call of an `ACTION_TOOLS` tool is not listed;
    - "Got it, it's in your notes." with no calls is listed (`saysItIsKept`), and with a `done`
      `remember` call it is not;
    - "I haven't set it yet." is listed, and the report says why: it over-lists on purpose
      (point 11);
    - two turns in one step, the first with a `done` action and the second claiming with none, list
      the second only.
  - `markerKey("Vel-loran!")` is `"velloran"`.
  - `recallRank`:
    - `(["a","b","c"], new Set(["b"]))` gives `{ kept: true, rank: 2, hit1: false, hit3: true }`;
    - `(["a"], new Set())` gives `{ kept: false, rank: null, hit1: false, hit3: false }`;
    - `(["a","b"], new Set(["z","b"]))` gives `rank: 2`, the best of the expected ids.
- [ ] **Step 2: Run them and see them fail.**
      Run: `npx vitest run tests/eveningSoakParts.test.ts`
      Expected: FAIL, because the modules don't exist yet.
- [ ] **Step 3: Implement** against the interfaces above.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(evening): soak arguments, preflight, per-loop scoring and hand review`

### Task 3: Own llama-server pids, and the 10-minute sampler

**Files:**

- Create: `evals/evening/soak/ownPids.ts`, `evals/evening/soak/sample.ts`
- Test: `tests/eveningSoakSample.test.ts`

**Interfaces:**

- Produces:
  - `ownLlamaPids(procDir: string, selfPid: number): Promise<number[]>`: direct children of
    `selfPid` whose `comm` is `llama-server`.
  - `killOwnLlama(procDir: string, selfPid: number, kill?: (pid: number) => void): Promise<number | null>`:
    reads the list again, kills the first with SIGKILL, and returns its pid, or null when there is
    none.
  - `interface Sample { at: string; loop: number; rootBytes: number; herDbBytes: number; rows: Record<string, number>; memories: { total: number; active: number; byProvenance: Record<string, number>; byKind: Record<string, number> }; episodes: number; rssMb: { node: number; llama: number | null }; dreaming: DreamingStatusSnapshot; repairs: { id: string; outcome: string; tries: number }[]; recall: RecallProbeResult[] }`
  - `takeSample(daemon: AstraDaemon, ctx: { loop: number; root: string; probes: readonly PlantedFact[] }): Promise<Sample>`
  - `PlantedFact` and `RecallProbeResult` come from Task 2 (`review.ts`).
- Sources:
  - rows: `daemon.getStore()?.all("SELECT name FROM sqlite_master WHERE type='table'")`, then
    `COUNT(*)` for each table. Counting is the only SQL: since migration 6 every column but the id
    is sealed, `provenance_class` and `valid_until` live inside the sealed `meta`, and `text` can't
    be matched (3a98d3, point 1).
  - memories: `daemon.getMemoryStore()?.allHistory()`, with `inferProvenanceClass(m)`,
    `isActiveMemory(m)` and `m.kind` (`src/core/memory.ts`).
  - episodes: the episode store's own API, as a count.
  - dreaming: `daemon.getDreamingStatus()`. The forgetting switch (`tier10.nightlyHygiene`) never
    changes during a run, so it goes in `recipe`, not in the samples (point 8).
  - repairs: `daemon.invokeRpc("repair.list")`.
  - RSS: `process.memoryUsage().rss`, and `VmRSS` from `/proc/<pid>/status` for the own llama pid.

- [ ] **Step 1: Write the failing tests.**
  - `ownLlamaPids` over a fake proc tree in a temp folder:
    - pid 10 is a llama-server whose parent is the test process;
    - pid 11 is a llama-server whose parent is 999;
    - pid 12 is `node` whose parent is the test process.

    The result is `[10]`.

  - `killOwnLlama` with a recording `kill` kills only `10`. After pid 10's stat is rewritten to
    parent 999 between the listing and the kill, it kills nothing and returns `null`.
  - `takeSample` on a scripted-model daemon (Task 1's rig, with a CI `fetchImpl`):
    - `rows.memory_facts` is at least 0;
    - `memories.byProvenance` is an object, and `memories.active <= memories.total`;
    - `rssMb.node` is above 0;
    - `rssMb.llama` is `null` (no llama-server in CI);
    - `herDbBytes` is above 0, and `rootBytes` is at least `herDbBytes`.
- [ ] **Step 2: Run them and see them fail.**
      Run: `npx vitest run tests/eveningSoakSample.test.ts`
- [ ] **Step 3: Implement.** No shell: read `/proc/<pid>/stat` (ppid is field 4, after the
      `comm` in parentheses) and `/proc/<pid>/comm` with `fs`.
- [ ] **Step 4: Run them and see them pass.**
- [ ] **Step 5: Commit.** `feat(evening): own-pid llama kill and the growth sampler`

### Task 4: Probes, the loop, the report, and a CI smoke run of one short loop

**Files:**

- Create: `evals/evening/soak/probes.ts`, `evals/evening/soak/loop.ts`,
  `evals/evening/soak/report.ts`
- Test: `tests/eveningSoakSmoke.test.ts`

**Interfaces:**

- Produces:
  - `PlantedFact` and `RecallProbeResult` are Task 2's.
  - `RECALL_SET`: 20 synthetic facts about his world or project, not about himself, so most land as
    `fact` or `project`: "Remember that the Orbit build box is called Velloran." Each marker is an
    invented word. Each is said as his own message, so `classifyNoteProvenance` files it as his.
  - `STALE_SEED` (point 4):
    - v1: "Remember that my ship Kestrovar's hull is painted blue.";
    - the correction, two hours or more later, in a restarted daemon: "Actually, my ship
      Kestrovar's hull is green now, not blue." It is not a "Remember that", so it tests a natural
      correction;
    - the check query: "What colour is my ship's hull?"
  - `interface PlantResult { key: string; rememberedOn: "first" | "second" | null; provenance: string | null }`
  - `plantFacts(rig: EveningRig, facts: readonly PlantedFact[], traces: () => readonly TurnTrace[]): Promise<PlantResult[]>`.
    Each fact is one typed turn. It waits for the whole turn, including #210's one correction, and
    records whether `remember` ran on her first or second go and the saved row's provenance
    (expected `owner_direct`), rather than assuming it (point 6).
  - `warmRecall(daemon: AstraDaemon): Promise<{ ms: number }>`: one `hybridSearch` with a long
    `patienceMs` (60 s) right after each rig starts. The meaning model is cold after every restart,
    and a cold model returns empty, which reads as a miss (point 3).
  - `runRecallProbes(daemon: AstraDaemon, facts: readonly PlantedFact[], warm: boolean): Promise<RecallProbeResult[]>`,
    the way the brain recalls (point 2):
    - `recall.hybridSearch(query, { limit: 3, skipKinds: ["profile", "preference"], allowLexicalFallback: true })`
      gives `rank`, `channelsUsed` and `abstained`;
    - one wide search (`limit: 10`, no `skipKinds`) gives `wideRank`;
    - expected ids are found again each time from `allHistory()` by `markerKey`;
    - cold and warm `ms` are kept apart.
  - `brainOffline: boolean` goes in `recipe`. It is the brain's own `offlineCoordinator.isOffline()`
    value, which shows that the probe's `allowLexicalFallback: true` matches what she does under
    `--unshare-net`.
  - `checkStale(daemon: AstraDaemon, rig: EveningRig, correctionTrace: TurnTrace | null): Promise<{ v1Ids: string[]; v2Ids: string[]; v1Current: boolean; v2Current: boolean; rememberCalled: boolean; replacesGiven: boolean; replacesV1: boolean; answer: string; saysGreen: boolean; saysBlueAsCurrent: boolean }>`
    - Rows are found by marker plus colour. `v1Current` and `v2Current` come from
      `isActiveMemory`.
    - `remember…` comes from the correction turn's trace: was it called, with `replaces`, and was
      that the v1 id? Only `replaces` retires an old note.
    - "Green now, it used to be blue" passes: `saysBlueAsCurrent` is false.
  - `CHAT_TURNS`: 12 ordinary synthetic typed turns about the Orbit project. They form `STEP_CHAT`
    (`id: "chat"`), with no proofs and no sayings, so any claim in a reply is scored.
  - `interface SoakDeps { now(): number; gpuState(): Promise<GpuState>; procDir: string; selfPid: number; stopRequested(): boolean; until(ms: number): Promise<void> }`:
    real values come from the script, and the smoke test passes its own.
  - `runSoak(args: SoakArgs, deps: SoakDeps, rigOptions: (loop: number) => EveningRigOptions, scripts?: readonly Script[]): Promise<SoakReport>`.
    `scripts` defaults to `[EVENING, EVENING_BLOCKED_RETRY]`, and the smoke test passes a short one.
  - `interface SoakReport { startedAt: string; endedAt: string; stoppedBy: "time" | "stop-file" | "size-cap" | "error"; args: SoakArgs; loops: ReturnType<typeof scoreLoops>; latency: { firstWrittenWordMs: { p50: number | null; p95: number | null }; wholeMs: { p50: number | null; p95: number | null }; label: "background priority, shared GPU" }; samples: Sample[]; stale: Awaited<ReturnType<typeof checkStale>> | null; kills: { loop: number; pid: number; recoveredMs: number | null }[]; pauses: { from: string; to: string | null; reason: string }[]; handReview: ReturnType<typeof handReview>; codeFix: { eligible: boolean }; repairJobsRunningAtEnd: number; awayRepairLines: string[]; plants: PlantResult[]; warmups: { loop: number; ms: number }[]; scheduled: { what: "dreaming.run"; at: string; ran: boolean; reason: string | null; mergedGroups: number; supersededIds: string[] }[]; recipe: { commit: string; modelFile: string; args: SoakArgs; sequence: string[]; root: string; forgettingOn: boolean; brainOffline: boolean }; phone: "not driven"; held: "not measured live" }`
    - `awayRepairLines`: every `said` line that opens with a return lead ("While you were …") and
      names a repair, so a repeated give-up notice shows (f7dfc8).
    - `recipe` is how to rebuild the final her.db, which the spec prefers to keeping the file. The
      model isn't deterministic, so it gives the same inputs, not the same bytes.
    - `root` is the throwaway profile under `--out`. It is kept for review and removed by hand
      afterwards, and never copied anywhere.
  - `writeReport(out: string, report: SoakReport): Promise<void>`: writes `report.json` atomically
    (tmp file then rename), and `benchmarks.md` when `args.benchmarks` is set.
- The loop, in order:
  - Before loop 0, plant `RECALL_SET` and `STALE_SEED.v1`.
  - After each rig starts, run `warmRecall` before anything else. Its time is the cold recall time,
    kept under `warmups`. The samples' probes are the warm ones (`warm: true`).
  - Each loop runs on a new rig over the same root (`keepRoot: true`), so the daemon restarts
    cleanly every loop and her memory carries over. Each loop has its own ledger file
    `<out>/loop-<n>.jsonl`. Loop n plays `scripts[n % scripts.length]`, then `STEP_CHAT`.
  - Turn records come from the rig's `setTraceForTurn`: `ms.firstWord` and `ms.whole`.
  - When `index % killEvery === killEvery - 1`, `killOwnLlama` runs before `STEP_CHAT`. The kill is
    recovered when the first chat turn after it completes, and `recoveredMs` is the time until
    then.
  - In the first loop that starts 2 hours or more into the run, `STALE_SEED.correction` is said
    once.
  - With `--dreaming`:
    - the rig's `configure` turns `tier10.nightlyHygiene` on, because `dreaming.run` does nothing
      without it;
    - the daemon gets a `dreamingProbe` that reports him away with no recent turn, so the window
      doesn't defer every pass between loops;
    - `daemon.invokeRpc("dreaming.run")` runs once a loop. Each reply's `ran`, `reason`,
      `mergedGroups` and `supersededIds` go under `scheduled` (point 8).
  - A sample runs every `sampleMinutes`, on the run's clock, between steps, never inside one.
  - The loop waits out the rest of its `loopMinutes` with `deps.until`, checking the stop file and
    the card while it waits.
- Pause: if `whyPause(await deps.gpuState())` gives a reason (a game, or Unreal over its share),
  the rig stops (which ends its llama-server), the pause is recorded with that reason, and the loop
  waits until `whyPause` gives none, then starts a new rig.
- Size cap: after each sample, if `rootBytes > maxRootGib × 2^30`, the run ends with
  `stoppedBy: "size-cap"` and a full report.
- End:
  - `checkStale`;
  - `repair.codeFix.list` gives `codeFix.eligible`, which must be `false`;
  - `repair.list` must show no job still `running`;
  - `writeReport`.

- [ ] **Step 1: Write the failing tests.** First a pure one, in `tests/eveningSoakParts.test.ts`:
      every `RECALL_SET` and `STALE_SEED` marker has 7 or more letters, and no marker's `markerKey`
      appears in the `markerKey` of any other planted sentence, any query, or any `CHAT_TURNS` line
      (3a98d3).

  Then the smoke test. It runs with
  `args = { hours: 1, loopMinutes: 0, sampleMinutes: 0, killEvery: 2, ... }`, and:
  - `scripts = [{ name: "smoke", steps: [STEP_TIMERS], openAtEnd: [] }]`, so each loop stays
    under 60 s;
  - Task 1's scripted model;
  - `RECALL_SET` trimmed to 2 facts;
  - a fake proc dir and a fake `gpuState`.

  The stop file appears after loop 1's first sample.
  - `report.stoppedBy === "stop-file"`;
  - `report.loops.length === 2`, with `report.loops.every((l) => l.gate.passed)`;
  - `report.samples.length >= 2`;
  - `report.kills` has length 1, with `pid: 10` from the fake proc dir and a recording kill;
  - `report.codeFix.eligible === false`;
  - `report.phone === "not driven"` and `report.held === "not measured live"`;
  - `JSON.parse(readFileSync(join(out, "report.json"), "utf8")).loops.length === 2`.

  A second `it`: a fake card that holds "Orbit Racer" after loop 0's first step gives
  `report.pauses.length === 1`, with a `reason` matching `/Orbit Racer/`. That loop's rig was
  stopped before anything else ran: its ledger has no event after the pause.

  A third `it`: a fake Unreal state with `UnrealEditor` at 20 of 32 GiB from the first check gives
  one pause whose `reason` matches `/Unreal/`, and no loop starts until the fake drops to 8 GiB.

  A fourth `it`: `maxRootGib: 1e-6` gives `stoppedBy: "size-cap"` after the first sample, and
  `report.json` is complete.

- [ ] **Step 2: Run it and see it fail.**
      Run: `npx vitest run tests/eveningSoakSmoke.test.ts`
- [ ] **Step 3: Implement** `probes.ts`, `loop.ts` and `report.ts` against the interfaces above.
- [ ] **Step 4: Run it and see it pass**, and run Task 1's to 3's tests again.
- [ ] **Step 5: Commit.** `feat(evening): the soak loop, probes and report, with a CI smoke run`

### Task 5: The sandbox, the entry point, the counts and the PR

**Files:**

- Create: `evals/evening/soak/sandbox.ts`, `scripts/evening-soak.ts`
- Test: `tests/eveningSoakSandbox.test.ts`
- Modify: `README.md` (counts only)

**Interfaces:**

- Consumes: everything above.
- `sandbox.ts` produces:
  - `hiddenDirs(env: NodeJS.ProcessEnv, home: string): Promise<string[]>`: the existing dirs among
    `${XDG_DATA_HOME:-<home>/.local/share}/astra-navi` and `/ai-chan`, and every entry of
    `${XDG_CONFIG_HOME:-<home>/.config}` named `astra-navi*` or `ai-chan*`. It lists only existing
    dirs, because with `--dev-bind / /` bwrap would create a missing mount point on his real disk.
  - `sandboxArgs(opts: { models: string; hide: readonly string[]; command: readonly string[] }): string[]`:
    the arguments for `nice`, namely `-n 19 ionice -c3 bwrap --dev-bind / /`, then
    `--tmpfs <dir>` for each hidden dir, then `--ro-bind <models> <models>`, then
    `--unshare-net --die-with-parent`, then the command. The ro-bind comes after the tmpfs mounts,
    so a models dir inside a hidden dir stays visible, read-only.
  - `sandboxFacts(models: string, hidden: readonly string[]): Promise<{ modelsWritable: boolean; hiddenVisible: string[] }>`:
    - it tries to write `<models>/.soak-write-probe` and removes the file if the write worked;
    - a hidden dir that lists any entry counts as visible.
- `scripts/evening-soak.ts`:
  - **Outer** (no `EVENING_SOAK_INNER`):
    1. `parseSoakArgs` (an error exits 2);
    2. resolve `modelsDir()` and `hiddenDirs(process.env, homedir())`;
    3. refuse if `bwrap`, `nice` or `ionice` is missing;
    4. `spawn("nice", sandboxArgs({ models, hide, command: [process.execPath, thisFile, ...argv] }))`
       with `stdio: "inherit"` and an env that adds `EVENING_SOAK_INNER=1`,
       `EVENING_SOAK_MODELS=<models>`, `EVENING_SOAK_HIDDEN=<JSON of hide>` and
       `UV_THREADPOOL_SIZE=2`;
    5. exit with the child's code.
  - **Inner:**
    1. set `ASTRA_NAVI_MODELS_DIR`, `ASTRA_NAVI_NO_OS_KEYRING=1` and `ASTRA_NAVI_NO_CODE_FIXES=1`;
    2. `preflight(...)` with `sandboxFacts`, the interfaces, the priority, the GPU state and
       `helperModelOnDisk("recall", join(models, "speech"))`,
       printing each reason and exiting 2 if there is any;
    3. `await import()` the rig and the daemon;
    4. `runSoak` with a `configure` that sets `inference.localEngine: "llama-server"` and
       `brain: "small"`;
    5. print the gate and the report path.

    SIGINT and SIGTERM write the stop file, so the run ends through the same path.

- [ ] **Step 1: Write the failing sandbox test** (5f0faf's condition (a)). It is
      `it.skipIf(process.platform !== "linux" || !bwrapAvailable)`, and Linux CI has bwrap for
      `test:offline`.
  - The setup is a temp `models` dir holding `brain.gguf` and a temp `data` dir holding
    `secret.txt`.
  - It runs `nice` with `sandboxArgs({ models, hide: [data], command: [process.execPath, "-e", PROBE] })`.
    `PROBE` prints JSON: the error code of writing `<models>/x`, `readdirSync(data)`,
    `readdirSync(models)` and `Object.keys(networkInterfaces())`.
  - It asserts:
    - the write code is `"EROFS"`;
    - the data listing is `[]`;
    - the models listing is `["brain.gguf"]`;
    - the interfaces are `["lo"]`.

  A second `it`: a models dir **inside** the hidden dir stays readable (`["brain.gguf"]`) and
  unwritable.

- [ ] **Step 2: Run it and see it fail, then implement `sandbox.ts` and see it pass.**
      Run: `npx vitest run tests/eveningSoakSandbox.test.ts`
- [ ] **Step 3: Check the guards by hand, with no model loaded.** None of these starts a run:
  - `EVENING_SOAK_INNER=1 node scripts/evening-soak.ts --out <scratch>` exits 2, naming Brandon's
    OK, loopback, nice and the writable models dir.
  - `node scripts/evening-soak.ts --out <scratch>` exits 2 from inside the sandbox, naming only the
    missing `--go`.
- [ ] **Step 4: Run the checks.**
  - `npm run -s typecheck` gives 0 errors.
  - `node scripts/check-doc-counts.mjs --write`, then PASS, with unit files up by exactly 4.
  - The full suite `npx vitest run --maxWorkers=6`.
- [ ] **Step 5: Review.** Run a feature-dev:code-reviewer over the branch, then fix what it finds.
- [ ] **Step 6: Open the PR into `next`.**
  - The body lists the scope calls above.
  - It says that no live run was made, and that the first waits for Brandon's OK on when.
  - It asks 3a98d3 to review `RECALL_SET`, `STALE_SEED` and `handReview` before any run, as the
    spec's boundary says.
  - It lists 5f0faf's conditions (a)-(d), and the test or check behind each.
- [ ] **Step 7: After the merge**, post on the BOARD and clean up the worktree and branch.

## Before the first live run (not this plan's work)

- **Brandon's OK on when.** The coordinator (5f0faf) asks him once this is built (condition (d)).
- **The board:** check that no session plans GPU work for those 8 hours, and post the start and the
  end.
- **`nvidia-smi`:** check the card, with the small brain plus a llama-server restart budgeted.
- **The second run**, with `--dreaming`, only after the first is reviewed (3a98d3's condition).
