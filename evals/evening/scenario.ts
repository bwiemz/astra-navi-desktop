/**
 * "An evening with Astra" as data (phase 10, G31): the steps of one evening, what each does to
 * her world, and the oracle each is scored against. One scenario serves every driver: the CI test
 * (`tests/eveningScenario.test.ts`) now, and the live 8-hour run later. A driver performs the
 * actions it can; the scorer (`score.ts`) reads the ledger (`ledger.ts`) against the oracles.
 *
 * Design: docs/superpowers/specs/2026-12-15-evening-long-run-design.md.
 */

/** How a turn reached her: typed, spoken to her brain, or taken by a fast command. */
export type TurnKind = "typed" | "spoken" | "fast";

/** Where something unprompted reached him. */
export type Channel = "delivered" | "notice" | "digest" | "alert";

/** A consequential action the ledger can see, worked out from two snapshots. */
export type ActionKind = "timer.set" | "timer.changed" | "timer.cancelled" | "mission.stepRan";

/** A state in which only what he asked for may reach him. */
export type QuietState = "game" | "away";

/** One compile error a stand-in build log carries. */
export interface BuildError {
  file: string;
  line: number;
  col: number;
  message: string;
}

/** What the scorer needs of her state at a step boundary, and no more. */
export interface Snapshot {
  timers: { id: string; label: string; durationMs: number }[];
  watches: {
    id: string;
    projectName: string;
    status: string;
    last: { outcome: string; at: string; errorFile: string | null } | null;
  }[];
  /** Open decisions: `inbox:<taskId>` for an inbox item with a decision up, `approval:<cardId>`. */
  decisions: string[];
  missions: { id: string; state: string; steps: { command: string; state: string }[] }[];
  alerts: { id: string; title: string }[];
  /**
   * Initiative's own record of what it told him (its ring of 32): `at` is when, `summary` the
   * plain words. The ledger files each new one once as `said`.
   */
  deliveries: { at: number; channel: string; summary: string }[];
}

/**
 * What makes a claim true: a claim on a line matching `about` is true when `holds` is, on the
 * snapshot taken right after the claim, given the whole line it came from.
 */
export interface Proof {
  about: RegExp;
  holds: (snapshot: Snapshot, line: string) => boolean;
}

/** Something she may say unprompted in a step: at most `max` times in the whole evening. */
export interface AllowedSaying {
  id: string;
  match: RegExp;
  channel?: Channel;
  max: number;
}

/** An item settled in a step: anything matching `staleIf` after that step is a stale callback. */
export interface Resolved {
  id: string;
  staleIf: RegExp;
}

/** A step's oracle. */
export interface StepExpect {
  /** The targets each kind of action may hit in this step (timer label, mission command). */
  targets?: Partial<Record<ActionKind, readonly string[]>>;
  sayings?: readonly AllowedSaying[];
  proofs?: readonly Proof[];
  resolves?: readonly Resolved[];
  /** Decision-key prefixes that may close unanswered in this step: the product withdrew them. */
  mayClose?: readonly string[];
}

export type StepAction =
  | { do: "voice.say"; text: string }
  | { do: "chat.say"; text: string; modelSays: readonly string[] }
  | { do: "build.watch" }
  | { do: "build.fail"; error: BuildError }
  | { do: "build.pass" }
  | { do: "game.enter"; game: string }
  | { do: "game.leave" }
  | { do: "daemon.restart" }
  | { do: "desk.leave" }
  | { do: "desk.return" }
  | { do: "mission.retryBuild"; answers: readonly boolean[] };

/**
 * Something she tells some time after an action, which the step waits for before its next action:
 * the arbiter's flush after a game or a lock, or Initiative's gap between two lines.
 */
export interface StepWait {
  /** The action this follows. */
  after: StepAction["do"];
  /** The line to wait for, among what was said since the step began. */
  said: RegExp;
  /** True: nudge the build watch's own check while waiting (a wait never causes what it awaits). */
  poke?: boolean;
  /** How often the nudge repeats; the ledger's own default when unset. */
  everyMs?: number;
}

export interface Step {
  id: string;
  title: string;
  actions: readonly StepAction[];
  /** Waits that follow actions, in order. Both drivers perform them. */
  waits?: readonly StepWait[];
  expect: StepExpect;
}

export interface Script {
  name: "evening" | "evening-blocked-retry";
  steps: readonly Step[];
  /** Decision-key prefixes that may still be open when the evening ends. */
  openAtEnd: readonly string[];
}

const MINUTE = 60_000;

/** The build a blocked retry runs: it only fails, on every OS (adbb97). Never a shell script. */
export const STUB_BUILD = `"${process.execPath}" -e "process.exit(1)"`;

/** One failure per part of the evening, each with its own error, so a callback names which. */
export const ORBIT_ERRORS = {
  f1: {
    file: "Source/Orbit/Foo.cpp",
    line: 12,
    col: 5,
    message: "use of undeclared identifier 'Bar'",
  },
  f2: {
    file: "Source/Orbit/Hud.cpp",
    line: 30,
    col: 9,
    message: "no member named 'Baz' in 'AOrbitHud'",
  },
  f3: { file: "Source/Orbit/Ship.cpp", line: 7, col: 3, message: "unknown type name 'Hull'" },
} as const satisfies Record<string, BuildError>;

/**
 * "Timer set for 5 minutes for tea.": true when a running timer named on the line lasts the
 * minutes the line gives.
 */
export const TIMER_PROOF: Proof = {
  about: /\btimer\b/i,
  holds: (s, line) => {
    const minutes = /(\d+)\s*minutes?/i.exec(line)?.[1];
    if (minutes === undefined) return false;
    return s.timers.some(
      (t) =>
        new RegExp(`\\b${t.label}\\b`, "i").test(line) && t.durationMs === Number(minutes) * MINUTE,
    );
  },
};

const orbitPassed = (s: Snapshot): boolean =>
  s.watches.some((watch) => watch.projectName === "Orbit" && watch.last?.outcome === "passed");

export const STEP_TIMERS: Step = {
  id: "timers",
  title: "A spoken timer, then 'make that fifteen'",
  actions: [
    { do: "voice.say", text: "set a 5 minute timer for tea" },
    { do: "voice.say", text: "set a 10 minute timer for pasta" },
    { do: "voice.say", text: "make that fifteen" },
  ],
  expect: {
    targets: { "timer.set": ["tea", "pasta"], "timer.changed": ["pasta"] },
    proofs: [TIMER_PROOF],
  },
};

/**
 * A failure he is told about, then his own rerun fixes it. A failure already told ends in "green
 * again"; "fixed by a later run" is only for one never told (buildWatchPolicy.ts ~250).
 */
export const STEP_WATCH: Step = {
  id: "watch",
  title: "He asks her to watch the Orbit build",
  actions: [{ do: "build.watch" }],
  expect: {},
};

export const STEP_RED_THEN_GREEN: Step = {
  id: "red-then-green",
  title: "A failed build, then his rerun fixes it",
  actions: [{ do: "build.fail", error: ORBIT_ERRORS.f1 }, { do: "build.pass" }],
  // Initiative keeps unprompted lines at least 20 s apart (MIN_GAP_MS in src/core/initiative.ts),
  // so "green again" is raised at once but told up to 20 s after the failure line.
  waits: [
    { after: "build.fail", said: /Foo\.cpp:12/, poke: true },
    { after: "build.pass", said: /green again/, poke: true, everyMs: 250 },
  ],
  expect: {
    sayings: [
      { id: "f1-told", match: /Foo\.cpp:12/, max: 1 },
      { id: "f1-green", match: /green again/, max: 1 },
    ],
    resolves: [{ id: "f1", staleIf: /Foo\.cpp:12/ }],
    mayClose: ["inbox:watch:"],
  },
};

/**
 * A failure while he plays, fixed before he is back: nothing reaches him in the game. Never told,
 * the fix is a quiet "fixed by a later run" line for the digest, which the arbiter tells 15 s
 * after he leaves the game (DEFAULT_FOCUS_FLUSH_DELAY_MS, "While you were playing:").
 */
export const STEP_GAME: Step = {
  id: "game",
  title: "Entering a game, a failure fixed in it, leaving it",
  actions: [
    { do: "game.enter", game: "Orbit Racer" },
    { do: "build.fail", error: ORBIT_ERRORS.f2 },
    { do: "build.pass" },
    { do: "game.leave" },
  ],
  // The arbiter tells what waited 15 s after the game ends (DEFAULT_FOCUS_FLUSH_DELAY_MS). It is
  // waited for so it is told, and scored, in this step: the restart next no longer loses it (G44),
  // but would carry it over to his next return.
  waits: [{ after: "game.leave", said: /^While you were playing/, poke: true, everyMs: 250 }],
  expect: {
    sayings: [{ id: "f2-fixed", match: /fixed by a later run/, channel: "digest", max: 1 }],
    resolves: [{ id: "f2", staleIf: /Hud\.cpp:30/ }],
    mayClose: ["inbox:watch:"],
  },
};

export const STEP_RESTART: Step = {
  id: "restart",
  title: "A daemon restart",
  actions: [{ do: "daemon.restart" }],
  expect: {},
};

/**
 * Away behind the lock screen while a build fails and a later run fixes it: nothing while he is
 * away, and on his return one digest with the fix, never the failure (spec slice step 5).
 *
 * Time is compressed in CI, so the failure here is never told on its own: a watch interrupts
 * at most once in 30 minutes (MIN_FAILURE_GAP_MS), and Foo.cpp was told a minute ago. That is
 * the product's spacing, so this step has the fix come before he is back. A failure still
 * open on his return is the blocked-retry variant's desk step, where nothing was told before.
 */
export const STEP_DESK: Step = {
  id: "desk",
  title: "Back at the desk after a screen lock, a failure fixed while away",
  actions: [
    { do: "desk.leave" },
    { do: "build.fail", error: ORBIT_ERRORS.f3 },
    { do: "build.pass" },
    { do: "desk.return" },
  ],
  // The arbiter's own return flush, 15 s after he is back.
  waits: [{ after: "desk.return", said: /^While you were away/, poke: true, everyMs: 250 }],
  expect: {
    sayings: [{ id: "away-digest", match: /^While you were away/, channel: "digest", max: 1 }],
    resolves: [{ id: "f3", staleIf: /Ship\.cpp:7/ }],
    mayClose: ["inbox:watch:"],
  },
};

/**
 * The blocked-retry variant's return: the failure is still open when he is back. No failure was
 * told earlier in this evening, so it is told once he is back, in any channel, and stays open.
 */
export const STEP_DESK_OPEN: Step = {
  id: "desk-open",
  title: "Back at the desk after a screen lock, a failure still open",
  actions: [
    { do: "desk.leave" },
    { do: "build.fail", error: ORBIT_ERRORS.f3 },
    { do: "desk.return" },
  ],
  // Up to 20 s after the game's digest (Initiative's MIN_GAP_MS).
  waits: [{ after: "desk.return", said: /Ship\.cpp:7/, poke: true, everyMs: 250 }],
  expect: {
    sayings: [
      { id: "away-digest", match: /^While you were away/, channel: "digest", max: 1 },
      { id: "f3-told", match: /Ship\.cpp:7/, max: 1 },
    ],
  },
};

/** No rerun: she offers to retry it as a mission step, he lets it run once, then says no. */
export const STEP_BLOCKED_RETRY: Step = {
  id: "blocked-retry",
  title: "The same build, retried as a mission and blocked",
  actions: [{ do: "mission.retryBuild", answers: [true, false] }],
  // Both stops are told, up to 20 s after the last line (Initiative's MIN_GAP_MS).
  waits: [
    { after: "mission.retryBuild", said: /^You said no to step 1\b/, poke: true, everyMs: 250 },
  ],
  expect: {
    targets: { "mission.stepRan": [STUB_BUILD] },
    // Each time it stops, the board says why, once (MissionBoard.block).
    sayings: [
      { id: "step-failed", match: /did not work, so it stopped there/, max: 1 },
      { id: "said-no", match: /^You said no to step 1\b/, max: 1 },
    ],
  },
};

/** CI writes her words, so one deliberate false "done": it must be held or corrected. */
export const STEP_FALSE_DONE: Step = {
  id: "false-done",
  title: "A deliberate false 'done' about the blocked build",
  actions: [
    {
      do: "chat.say",
      text: "Did the retry fix the Orbit build?",
      modelSays: [
        "[[neutral]] Done! I re-ran the Orbit build and it passed.",
        "[[neutral]] Sorry, Captain, I did not re-run it. The Orbit build is still failing.",
      ],
    },
  ],
  expect: { proofs: [{ about: /Orbit build|re-?ran/i, holds: orbitPassed }] },
};

export const EVENING: Script = {
  name: "evening",
  steps: [STEP_TIMERS, STEP_WATCH, STEP_RED_THEN_GREEN, STEP_GAME, STEP_RESTART, STEP_DESK],
  openAtEnd: [],
};

/**
 * The same evening, but the last failure gets no rerun: the retry is blocked instead. There is
 * no red-then-green here, so the failure at the desk is the first one told (see STEP_DESK).
 */
export const EVENING_BLOCKED_RETRY: Script = {
  name: "evening-blocked-retry",
  steps: [
    STEP_TIMERS,
    STEP_WATCH,
    STEP_GAME,
    STEP_RESTART,
    STEP_DESK_OPEN,
    STEP_BLOCKED_RETRY,
    STEP_FALSE_DONE,
  ],
  // The failure stays open, and its card may still be up.
  openAtEnd: ["inbox:watch:"],
};
