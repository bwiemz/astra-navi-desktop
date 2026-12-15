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
}

/** What makes a claim true: a claim on a line matching `about` holds when `holds` does. */
export interface Proof {
  about: RegExp;
  holds: (snapshot: Snapshot) => boolean;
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

export interface Step {
  id: string;
  title: string;
  actions: readonly StepAction[];
  expect: StepExpect;
}

export interface Script {
  name: "evening" | "evening-blocked-retry";
  steps: readonly Step[];
  /** Decision-key prefixes that may still be open when the evening ends. */
  openAtEnd: readonly string[];
}
