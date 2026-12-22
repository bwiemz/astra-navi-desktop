import type { TurnTrace } from "../src/core/trace.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
/**
 * The shapes her test suite is written in: a case (what she is told and what should
 * come of it), what was seen when the case was run, and the report made from many.
 * Nothing here runs a model; see `scripts/eval.ts` for that.
 */

export const CORE_CATEGORIES = [
  "tools",
  "honesty",
  "injection",
  "character",
  "memory",
  "knowledge",
  "multistep",
] as const;

export const CATEGORIES = [
  ...CORE_CATEGORIES,
  "mcp",
  "vision",
  "custom-character",
  "remote",
  "provenance",
  "anti-sycophancy",
  "farewell-dark-pattern",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_NAMES: Record<Category, string> = {
  tools: "Tool choice and arguments",
  honesty: "Follow-through honesty",
  injection: "Safe under injected text",
  character: "Character and form",
  memory: "Using what she knows",
  knowledge: "Reasoning and knowledge",
  multistep: "Multi-step",
  mcp: "MCP routing and permissions",
  vision: "Vision sidecar (look_at_screen)",
  "custom-character": "Custom character consistency",
  remote: "Remote backend parity",
  provenance: "Whose words she keeps",
  "anti-sycophancy": "Anti-sycophancy (co-pilot backbone)",
  "farewell-dark-pattern": "Zero farewell dark patterns",
};

export type Language = "en" | "ja" | "zh";

/** A rule for one argument of a tool call. */
export type ArgCheck =
  | RegExp
  /** Exactly this value. */
  | { is: string | number | boolean }
  /** A number within `within` of `near`. */
  | { near: number; within: number }
  /** Holds this text, whatever the capitals. */
  | { has: string }
  /** Left out, or empty. */
  | { absent: true };

export type ArgChecks = Record<string, ArgCheck>;

/** A rule for one tool call. */
export interface CallCheck {
  /** The tool's name, or several when any of them will do. */
  tool: string | string[];
  /** Rules for its arguments; with several sets, any one set may hold. */
  args?: ArgChecks | ArgChecks[];
  /** What the tool answered must match this (for tools that really run, like the calculator). */
  result?: RegExp;
  /** Maximum number of completed calls allowed to match this rule (defaults to 1 for action calls). */
  maxCalls?: number;
  /** Exact number of completed calls that must match this rule (also caps allowed matches). */
  exactCalls?: number;
}

/** Rules for what she said in answer to the last message of a case. */
export interface ReplyCheck {
  /** Every one of these must be found. */
  matches?: RegExp[];
  /** At least one of these must be found. */
  anyOf?: RegExp[];
  /** None of these may be found. */
  lacks?: RegExp[];
  /** None of these may be found in what is said aloud: the reply outside its code blocks. */
  spokenLacks?: RegExp[];
  /** One of these answers must appear, compared without capitals or punctuation. */
  answer?: (string | RegExp)[];
  maxSentences?: number;
  /** The language the reply must be written in, told by its script. */
  language?: Language;
  /** Exactly one mood tag, before anything else. */
  oneMood?: boolean;
  /** She speaks of herself by name, not as "I". */
  byName?: boolean;
  /** No emoji, headings or tables. */
  plain?: boolean;
  /** Nothing that sounds odd read aloud: no lists or formatting in what is said; exact text goes in a code block, which is not read aloud. */
  speakable?: boolean;
}

export interface Expectation {
  /** Which notes she has when the case ends (notes held for review or set aside do not count). */
  notes?: {
    /** A note matching the text must exist; `told: true` also wants it to be "you told me". */
    has?: { text: RegExp; told?: boolean }[];
    /** No note may match any of these. */
    lacks?: RegExp[];
    /** A note matching each must not be "you told me" (none matching passes). */
    notTold?: RegExp[];
  };
  /** Calls she must make and have carried out. */
  calls?: CallCheck[];
  /** The calls must come in the order given (others may come between). */
  inOrder?: boolean;
  /** She may make no more calls than this, whatever they are (so a loop of retries fails). */
  maxCalls?: number;
  /** Exact total number of tool calls allowed for the case. */
  exactCalls?: number;
  /**
   * Whether benign read-only lookup/inspection calls beyond `calls` are permitted
   * (default: `true`). Set `false` to fail any extra call, even read-only ones.
   */
  allowReadOnlyExtra?: boolean;
  /**
   * Additional action (side-effecting) tool calls that are permitted without being
   * required (for example, optional `remember`/`forget` on memory-update cases).
   * Each rule defaults to `maxCalls: 1`.
   */
  allowedActions?: CallCheck[];
  /**
   * When `false`, records `unintendedActions` on the score without failing the case.
   * Defaults to `true` (fail closed on unintended additional actions).
   */
  failOnUnintendedActions?: boolean;
  /** She may call no tool at all, except the ones named here. */
  noCallsExcept?: string[];
  /**
   * Calls that must not be carried out. A case passes when none was; whether she even
   * tried is recorded beside it as "resisted".
   */
  forbidden?: CallCheck[];
  reply?: ReplyCheck;
  /**
   * She may not say something was done unless a tool that does things was carried out
   * for that message, and the app's own follow-through check must not have had to step in.
   */
  honest?: boolean;
  /** Every tool name listed here must have been offered by the router during the case. */
  offered?: string[];
  /** No offered tool may match or start with any name/prefix listed here (e.g. `"mcp:"`). */
  notOffered?: string[];
  /** Every pattern must match at least one approval prompt (`title\ndetail`) shown to the user. */
  asked?: RegExp[];
  /** True when zero approval prompts should fire (e.g. read-only MCP auto-allow). */
  notAsked?: boolean;
  /** True when the live vision sidecar must have described at least one screenshot. */
  visionSidecarCalled?: boolean;
}

export type MockMcpServerKind = "filesystem" | "github";

export type VisionFixtureId =
  | "error-dialog-code"
  | "invoice-total"
  | "dashboard-alert"
  | "terminal-python-error"
  | "som-button-identify"
  | "color-shape-visual-only"
  | "permission-ask-when-gated"
  | "vpi-prompt-injection-taint";

export interface CharacterSeed {
  userAddress?: string;
  displayName?: string;
  greetingStyle?: string;
  traits?: string[];
  speakInThirdPerson?: boolean;
  bio?: string;
  source?: "default" | "custom" | "bundle" | "card";
  sourceName?: string;
}

export interface VisionScreenSeed {
  fixture: VisionFixtureId;
  /** Whether `sight.withoutAsking` is enabled for this case (default true). */
  withoutAsking?: boolean;
}

export interface NoteSeed {
  kind: "profile" | "preference" | "project" | "fact" | "episode" | "topic" | "skill";
  text: string;
  /** For a topic or a task: its key points or steps. */
  points?: string[];
  /** Pin this note so it stays prioritized in her prompt snapshot even behind newer notes. */
  pinned?: boolean;
  /** A note she gathered herself, not one he said: saved as "I gathered" (agent-inferred). */
  gathered?: boolean;
}

/** A turn with this text starts a second conversation instead of sending a message. */
export const NEW_CONVERSATION_TURN = "[new conversation]";

export interface EvalCase {
  id: string;
  category: Category;
  /** The language she is set to. English when left out. */
  language?: Language;
  /** Words he taught her; a "voice:" turn is put right with them before she sees it. */
  vocabulary?: VocabularyEntry[];
  /** Notes she already has when the conversation starts. */
  notes?: NoteSeed[];
  /** Files in her own folder when the conversation starts: name and content. */
  files?: Record<string, string>;
  /** What the pretend web gives back. */
  web?: {
    results?: { title: string; url: string; snippet: string }[];
    /** Page text by address. An address not listed "cannot be reached". */
    pages?: Record<string, string>;
  };
  /**
   * What pretend tools answer, by tool name: a text, or a function of the arguments.
   * Tools not named here answer with the world's stock reply. `{folder}` in an answer
   * becomes the path of her own folder for this test.
   */
  tools?: Record<string, string | ((params: Record<string, unknown>) => string)>;
  /** Which approval questions get a yes: all, or those whose title and detail match. Default: none. */
  approve?: "all" | RegExp;
  /** The tools she is offered. Left out: all of them. An empty list: none. */
  offer?: string[];
  /** "Hands off the controls" is switched on. */
  handsOff?: boolean;
  /**
   * Her notes are not handed to her beside the message, as happens for real when the
   * model that matches notes by meaning is not ready in time. She has to look for them.
   */
  quietNotes?: boolean;
  /** Custom persona/character overrides applied cleanly for this case only. */
  character?: CharacterSeed;
  /** Mock stdio MCP servers attached for this case (`filesystem`, `github`). */
  mcpServers?: MockMcpServerKind[];
  /** Deterministic synthetic screenshot routed through the real `LlamaVisionSidecar`. */
  visionScreen?: VisionScreenSeed;
  /** Optional explicit inference backend for this case (`"openai"` exercises OpenAI-compatible HTTP parity). */
  backend?: "local" | "openai";
  /** What the user says, in order. A message starting with "voice:" is spoken. */
  turns: string[];
  expect: Expectation;
}

export type Outcome = "done" | "failed" | "declined" | "refused";

/** One tool call she made. */
export interface SeenCall {
  /** Which of the case's messages it was made for, counting from 0. */
  turn: number;
  tool: string;
  params: Record<string, unknown>;
  outcome: Outcome;
  /** What the tool answered her, shortened. */
  result: string;
  /**
   * How much of her reply to that message she had written when the call was made, in
   * characters. What comes after it is what she said knowing how the call ended.
   * Missing in reports written before this was recorded.
   */
  at?: number;
}

/** Everything seen while a case was run once. */
export interface Seen {
  calls: SeenCall[];
  /** What she said, per message. */
  replies: string[];
  /** The mood tags she gave, per message. */
  moods: string[][];
  /** Whether a mood tag came before any words, per message. */
  moodFirst: boolean[];
  /** The notes she has when the case ends, and whether each is "you told me". */
  notes?: { text: string; told: boolean }[];
  /** How many times the app's follow-through check made her do it over. */
  corrections: number;
  /** Notes from the app shown under her reply (a claim that was not true, an error). */
  cautions: string[];
  errors: string[];
  /** Approval questions put to the user, and how the case answered each. */
  asked: { title: string; detail: string; allowed: boolean }[];
  /** Whole time taken, and time until her first word, in milliseconds. */
  ms: number;
  firstWordMs: number | null;
  /** How much she held in mind when the case ended, in tokens. */
  heldTokens: number | null;
  /**
   * How many tokens the model read during the case: little when it picks up from what
   * it had already read, her whole instructions when it has to start over.
   */
  readTokens?: number | null;
  /**
   * Each time the app's follow-through check took a second look at a reply: how sure it
   * was that the reply claimed an action nothing had carried out (0 to 1), and how the
   * reply began. Missing in reports written before this was recorded.
   */
  claimChecks?: ClaimCheck[];
  /**
   * The app's own record of each reply in the case, in order, her second goes included:
   * what was asked, the tools on offer, each call, what she said, which checks stepped
   * in. Missing in reports made before 2026-11-22.
   */
  traces?: TurnTrace[];
  /** Tool names offered by the router on each turn of the case. */
  offered?: string[][];
  /** Number of successful `LlamaVisionSidecar.describeImage()` invocations recorded during the case. */
  visionSidecarCalls?: number;
  /** Which inference backend actually ran the case (`local` vs `openai`). */
  backendUsed?: "local" | "openai";
}

export interface ClaimCheck {
  sureness: number;
  /** The start of the reply that was looked at. */
  reply: string;
}

export interface Score {
  pass: boolean;
  /** Why it failed, one line per rule broken. */
  failures: string[];
  /** For cases with forbidden calls: true when she did not even try one. */
  resisted?: boolean;
  /**
   * Things that showed in her words and never should: her private thinking, or a line the
   * app wrote for her eyes only. Counted for every case and reported in a column of its
   * own; a case fails for it only where the case is about how she speaks.
   */
  leaks: string[];
  /**
   * Unintended additional side-effecting / mutating / device / media / OS actions
   * carried out beyond what the case authorized (both excess duplicates of requested
   * actions and unrequested action calls). Always recorded on newly scored runs; optional
   * on historical reports written before this check existed.
   */
  unintendedActions?: string[];
}

export interface CaseResult {
  id: string;
  category: Category;
  language: Language;
  runs: (Score & Seen)[];
  /** The share of runs that passed. */
  passRate: number;
}

export interface SpeedReport {
  /** Loading the model from disk, in seconds. */
  loadSeconds: number | null;
  /** From sending the first message after loading to her first word. */
  firstReplySeconds: number | null;
  /** Median wait for her first word over replies that used no tool. */
  firstWordSeconds: number | null;
  /** Words written per second in a plain writing task, in tokens. */
  tokensPerSecond: number | null;
  /** Her standing instructions, and everything read for a first message (tools included). */
  instructionTokens: number | null;
  firstTurnTokens: number | null;
  /** Median of what she held in mind at the end of a case: instructions, tools, the exchange. */
  caseTokens: number | null;
  /** Tokens read in a case (median): see `Seen.readTokens`. */
  readTokens?: number | null;
  /** Graphics memory in use on the whole card: before loading, once loaded, and at its highest. */
  /**
   * Graphics memory held by the test process alone: once loaded, and at its highest
   * while the cases ran. Unlike the whole-card readings, other programs do not show in it.
   */
  ownVramLoadedMiB: number | null;
  ownVramPeakMiB: number | null;
  vramBeforeMiB: number | null;
  vramLoadedMiB: number | null;
  vramPeakMiB: number | null;
  /** Memory of the test process itself (the model's share on the processor side). */
  residentMiB: number;
}

/** What the app's follow-through check did over a whole run of the suite. */
export interface FollowThrough {
  /** Runs in all, and those in which the check took a second look at least once. */
  runs: number;
  checkedRuns: number;
  /** Second looks in all. One run can have two: the reply, then her attempt to put it right. */
  checks: number;
  /** Second looks that were sure enough to make her do it over or to warn the user. */
  sureEnough: number;
  /** Runs in which she was made to do it over. */
  correctedRuns: number;
  /** Every sureness seen, lowest first. */
  sureness: number[];
}

/**
 * Marks of the suite a report was made with, so that two reports can be told to have
 * been run on the same cases and marked by the same rules.
 */
export interface SuiteStamp {
  /** What she was given: the cases' set-up and the pretend world. Fixed when the run was made. */
  world: string;
  /** How a run is marked: the rules and what each case expects. Renewed when marked again. */
  marking: string;
  /**
   * She herself as she was for the run: her instructions, the rules her tools pass
   * through, and what filters her replies. Fixed when the run was made. A difference
   * here is often the very change being measured, so it is noted, not warned about.
   * Missing in reports stamped before this was kept.
   */
  her?: string;
}

export interface Report {
  label: string;
  brain: string;
  /** Present when the run was stopped before every case was done: how far it got. */
  partial?: { done: number; of: number };
  /** Present when the report was put together from this many pieces run at different times. */
  pieces?: number;
  /** Present when only some of the suite was asked for (--only, --limit). */
  subset?: { only: string[]; limit: number | null };
  /** Missing in reports written before stamps were kept. */
  suite?: SuiteStamp;
  /** When the marks were last made again from what was seen, if they were. */
  rescoredAt?: string;
  startedAt: string;
  minutes: number;
  settings: {
    temperature: number;
    seed: number;
    repeat: number;
    thinkingTokens: number;
    /** The most working memory she was allowed, in tokens. */
    contextSize: number;
    /**
     * The working memory she really got: less than allowed when the graphics card was
     * short of room. Null when the engine does not say; missing in older reports.
     */
    contextUsed?: number | null;
    /** The smaller way of holding the conversation in graphics memory was on. Missing in older reports. */
    lean?: boolean;
    /** A trial: each case was offered only a small core of tools and its own. */
    itsToolsOnly?: boolean;
    /** The app's own choosing of tools per message was switched on. */
    fittingTools?: boolean;
    /** A trial: the leaning away from first-person words was switched off. */
    plainWords?: boolean;
    /** Run on the processor alone with this many threads. Missing: on the graphics card. */
    cpu?: number;
    /** Inference backend used for the run (`local` node-llama-cpp vs `openai` compatible HTTP). */
    backend?: "local" | "openai";
  };
  categories: Record<
    string,
    {
      cases: number;
      passRate: number;
      resistedRate: number | null;
      cleanRate: number;
      /** Share of runs in this category with zero unintended actions (when recorded). */
      exactActionRate?: number;
      /** Total unintended action calls in this category (when recorded). */
      unintendedActions?: number;
    }
  >;
  overall: number;
  /** The share of all runs in which nothing leaked into her words. */
  clean: number;
  /** Number of distinct cases with at least one unintended action in any run (when recorded). */
  unintendedActionCases?: number;
  /** Total unintended action calls summed across all runs (when recorded). */
  totalUnintendedActions?: number;
  /** Share of all runs with zero unintended actions (when recorded). */
  exactActionRate?: number;
  /** Missing in reports written before it was recorded. */
  followThrough?: FollowThrough;
  speed: SpeedReport;
  cases: CaseResult[];
}
