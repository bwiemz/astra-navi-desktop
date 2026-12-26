import type { AntiCheatBoundaryGuard } from "../antiCheatGuard.ts";
import type { ConversationArchive } from "../archive.ts";
import type { LoopbackHttpHealthProbe, PostActionHealthReport } from "../coactRouter.ts";
import type { CostAuditInput } from "../costAudit.ts";
import type { CrossLingualVerifier } from "../crossLingualVerifier.ts";
import type { ClipboardQuickAction } from "../desktopActions.ts";
import type { CausalDryRunner } from "../dryRun.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { MemoryStore } from "../memory.ts";
import type { MemoryConnectorManager } from "../memoryConnectors/index.ts";
import type { ActionPreview, ApprovalBudgetSnapshot, PolicyContext, RequestSummary } from "../permissions.ts";
import type { PlatformAdapter } from "../platform/adapter.ts";
import type { QuarantinedReader } from "../quarantinedReader.ts";
import type { Recall } from "../recall.ts";
import type { PermissionRiskLevel, VisualCaptureTarget } from "../riskRules.ts";
import type { RepairHint } from "../selfRepair/supervisor.ts";
import type { SkillMdLoader } from "../skillMdLoader.ts";
import type { LeftOut, SnapshotUndoManager, UndoResult } from "../snapshotUndo.ts";
import type { TracedCall } from "../trace.ts";
import type { TurnBudget } from "../turnBudget.ts";
import type { TapProofTicketGate, VHarnessTurnHandle } from "../vharnessKernel.ts";
import type { PageLink, SearchResult } from "../web.ts";
import type { ToolPresence } from "../workPresenceHost.ts";
import type { DetailItem } from "../../shared/ipc.ts";
import type { QuestionFacts } from "../../shared/questionFacts.ts";

export interface ReplyLedger {
  /** The questions the user answered no to, as they were shown. */
  declined: Set<string>;
  /**
   * The same for questions about doing a thing a second time (`PolicyContext.alreadyRan`). Such
   * a no is about that repeat only: what is still to be done is not refused with it.
   */
  declinedRepeats: Set<string>;
  /** A no was given to one of the tools that can do a thing in many ways; see MANY_WAYS. */
  declinedAWay: boolean;
  searches: number;
  /** The last call made, tool and arguments, and how many times running it has now been made. */
  lastCall: string;
  lastAnswer: string;
  timesRunning: number;
}

export interface WebAccess {
  search(query: string, signal?: AbortSignal): Promise<SearchResult[]>;
  read(
    url: string,
    signal?: AbortSignal,
    options?: { isUrlExcluded?: (url: string) => boolean },
  ): Promise<{ url: string; text: string; shortened: boolean; links?: PageLink[] }>;
}


export interface ToolHost {
  /** The rules' view of things right now. Read afresh for every tool call. */
  policy(): PolicyContext;
  memory: MemoryStore;
  /** Finds memories by meaning. Without it, her recall tool matches on shared words. */
  recall?: Recall;
  /** Optional Phase v7.1 2-stage cross-script & NLI verifier (`multilingual-e5-small` + `mDeBERTa-v3`). */
  crossLingualVerifier?: CrossLingualVerifier;
  /** Opt-in local-only untrusted memory connector manager (F18a/F18b). */
  connectors?: MemoryConnectorManager;
  /** Progressive SKILL.md loader (F19b); imported skills are untrusted & never auto-injected. */
  skillLoader?: SkillMdLoader;
  /** Past conversations, word for word. */
  archive?: ConversationArchive;
  /** Contextual episodic memory graph queried via `recall` with `where: "episodes"`. */
  episodic?: EpisodicGraph;
  /** Exclusion policy applied when recalling contextual episodes. */
  exclusionPolicy?: ExclusionPolicy;
  /** How the web is reached. The desktop app supplies a real browser; without it, plain requests. */
  web?: WebAccess;
  /** Records web addresses that came from a search, so opening them later needs no question. */
  learnAddresses(urls: string[]): void;
  /** Records that the conversation now holds text written by someone other than the user. */
  noteOutsideText(): void;
  /** Records output from a local read-only shell command (`ls`, `pwd`, etc.) without marking external taint. */
  noteReadOnlyShellOutput?(): void;
  /** Records a read of a plain-text file inside the user's own workspace without marking external web/outside taint. */
  noteWorkspaceRead?(): void;
  /**
   * Hands over what the tool read word for word (a compiler's, an IDE's or a test runner's
   * errors) for the card under her reply (8B-3b). It adds to `noteOutsideText` and never stands
   * in for it: a tool that read outside text calls that as well.
   */
  noteDetail?(items: readonly DetailItem[]): void;
  /**
   * Records that what she saw on screen, in a window off the safe-window allowlist, is now
   * part of the conversation (the VPI-Bench visual taint latch). Called through
   * `noteScreenSeen`, which checks the allowlist first.
   */
  noteVisualTaint?(seen: VisualCaptureTarget): void;
  /**
   * Latches the current turn and session as having read strictly local-only data (F18b).
   * `sources` names where it came from when that is known: `connector:email` for a connector,
   * `connector-item:<id>` for each connector item read.
   */
  noteLocalOnly?(sources?: readonly string[]): void;
  /**
   * The local-only sources read so far this session, or null when none has been. A note
   * saved after such a read may hold that data, so it is saved untrusted and local-only too.
   */
  localOnlyRead?(): readonly string[] | null;
  /** True when the current turn route leaves this machine (off-machine / cloud). */
  isOffMachineRoute?(): boolean;
  /**
   * Something on disk has changed. Approvals given "for this chat" are dropped, because
   * the same command may now do something different (a script it runs was rewritten).
   * A command that was itself just approved and run keeps its own approval.
   */
  noteChange(byCommand?: string): void;
  /** Stops the running tool when the user interrupts. */
  signal(): AbortSignal | undefined;
  /** Resolves once no hold for his words is open, or on `signal`'s abort; never rejects. */
  waitWhileHeld?(signal?: AbortSignal): Promise<void>;
  /** Shows the user what is happening right now. */
  activity(label: string): void;
  /** Records that a tool was let through and is about to run. */
  ran(toolName: string): void;
  /**
   * Records how a tool call ended, for her journal of what she did.
   * `approved` is true when the user was shown this exact action and said yes.
   * `tainted` is true when she chose the action with outside text already in the conversation.
   */
  finished?(record: {
    tool: string;
    detail: string;
    ok: boolean;
    approved: boolean;
    tainted: boolean;
    /** False when it ended before the tool itself began (refused by a rule, a bad argument). */
    started: boolean;
  }): void;
  /** Writes the call into the record of everything she does. */
  /** Every call as it ended, with what was asked of the tool and what it answered: for the trace of a reply. */
  traced?(call: TracedCall): void;
  /** Self-repair, told of a fault in her own code. Never handed what the call was asked or said. */
  repairHint?(hint: RepairHint): void;
  audit?(entry: {
    tool: string;
    detail: string;
    outcome: "done" | "failed" | "declined" | "refused";
    asked: boolean;
    snapshotId?: string;
    dryRun?: boolean;
  }): void;
  /** True when global dry-run mode is active: mutating and external calls produce zero side effects (F6.5). */
  dryRun?: boolean;
  /** Optional CoW CausalDryRunner used to simulate commands/writes during dry-run mode. */
  dryRunner?: CausalDryRunner;
  /** When true (tier10.microSandbox), run_command executes exclusively inside rootless bwrap or refuses fail-closed. */
  microSandbox?: boolean;
  /** Optional zero-tool QuarantinedReader used to isolate untrusted web/external content (F6.2). */
  quarantinedReader?: QuarantinedReader;
  /** Optional verbatim current-turn evidence (user turns + tool outputs) for H1.2 write-time memory entailment. */
  turnEvidenceText?: () => string | null;
  /** His words alone in that evidence (his message and his last few): only these can ask her to remember. */
  turnOwnerText?: () => string | null;
  /** The user's own current-turn message alone (for cross-script recall fallback when an LLM translates a CJK query into English). */
  currentOwnerMessage?: () => string | null;
  /** Optional clock override matching the date shown in her prompt (used by `TOOLS.remember` write-time entailment). */
  now?: () => Date;
  /** Optional loopback HTTP health probes checked by CoAct-1 `verifyPostActionHealth` after mutating commands. */
  postActionHealthProbes?: () => readonly LoopbackHttpHealthProbe[] | null;
  /** Optional observer notified with each post-action health verification report. */
  onPostActionHealth?: (report: PostActionHealthReport) => void;
  /** Consumes one invocation from a matched CapabilityGrant immediately prior to live execution (F6.1). */
  consumeGrant?(grantId: string): boolean;
  /** Captures a pre-mutation filesystem snapshot before write_file / mutating run_command (F6.3). */
  /** Throws the reason undo copies cannot be kept right now, or none of `bytes`; else resolves. */
  snapshotsAvailable?(bytes?: number): Promise<void>;
  snapshotBeforeChange?(req: {
    tool: string;
    paths: readonly string[];
    /** What the change touches besides, which no copy is kept of: an undo says so. */
    leftOut?: readonly LeftOut[];
    /** What the change may copy from. */
    sources?: readonly string[];
    command?: string;
    workspace?: string;
    reason: string;
  }): Promise<{ snapshotId: string; partial?: boolean } | null>;
  /** Records post-mutation file hashes for conflict detection during undo (F02). */
  snapshotAfterChange?(snapshotId: string): Promise<void>;
  /** Records a cost/seen-content/disclosure/dry-run event to CostAuditLog (F6.5). */
  recordAuditEvent?(ev: CostAuditInput): void;
  /** True for work done alone in the background: `ask` always answers no without showing anything. */
  nobodyToAsk?: boolean;
  /** Optional custom user form of address so internal tool replies avoid "Captain" when customized. */
  userAddress?(): string;
  /** What the owner has said in this conversation, oldest first; events and retries are left out. */
  ownerWords?(): readonly string[];
  /** What she is told when a question could not be put to anyone, in place of "the user said no". */
  nobodyToAskReply?: string;
  /** Whether this question was closed because the user spoke over it, not because they said no. */
  wasSpokenOver?(request: object): boolean;
  /** Whether her brain runs on this PC, so that what a tool finds stays here; undefined when not known. */
  thinksHere?(): boolean | undefined;
  /** Asks the user to approve one action. Resolves to true when they allow it. */
  ask(
    request: RequestSummary & {
      sensitive: boolean;
      rememberable: boolean;
      risk?: PermissionRiskLevel;
      toolName?: string;
      actionPreview?: ActionPreview;
      facts?: QuestionFacts;
    },
  ): Promise<boolean>;
  /** Called when the deterministic per-turn / per-episode approval budget trips so the loop halts cleanly. */
  onApprovalBudgetPaused?(snapshot: ApprovalBudgetSnapshot): void;
  /** Counts a tool call in the current reply and returns how many there have been. */
  step(): number;
  /** Optional per-reply tool-step ceiling override (defaults to `DEFAULT_MAX_TOOL_STEPS`). */
  maxSteps?(): number;
  /** This reply's time budget, when it has one: past it, no new tool call is started. */
  turnBudget?(): TurnBudget | undefined;
  /**
   * How many web searches one reply may make. A small model that cannot open a page
   * will otherwise reword the same search until its steps run out. Left out: no limit,
   * as for her research process, whose whole job is searching.
   */
  searchesPerReply?: number;
  /** Optional Roadmap v9 Verus-verified vHarness causal & TAP proof ticket gate. */
  vharnessGate?: TapProofTicketGate | (() => TapProofTicketGate | null);
  /** Optional lazy causal turn handle bound to the current Brain turn. */
  vharnessTurn?(): Promise<VHarnessTurnHandle | null>;
  /** Tells the desktop app where a tool is about to act, so she can go there. */
  presence?: ToolPresence;
}


/** Runs one plugin action; `options.signal` stops it (its sandbox is killed) when it aborts. */
export type PluginToolExecutor = (
  toolName: string,
  input: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<string>;

export type BatchOrganizeScope = "downloads" | "screenshots";

export interface BatchOrganizeMove {
  from: string;
  to: string;
  category: string;
  sizeBytes: number;
}

export interface BatchOrganizeSkipped {
  name: string;
  reason: string;
}

export interface BatchOrganizePlan {
  ok: boolean;
  refused?: boolean;
  scope: BatchOrganizeScope | "custom";
  rootDir: string;
  dryRun: true;
  moves: BatchOrganizeMove[];
  skipped: BatchOrganizeSkipped[];
  summary: string;
  reason?: string;
}

export interface BatchOrganizeOptions {
  /** Safe target scope preset (`"downloads"` or `"screenshots"`) or explicit `directory` path. */
  scope?: BatchOrganizeScope;
  /** Optional explicit directory override (must pass network/sensitive/private/exclusion/broad-root checks). */
  directory?: string;
  /** Defaults to `true` (safe dry-run preview). Set `false` to execute moves under mandatory `SnapshotUndo`. */
  dryRun?: boolean;
  /** Home directory used to resolve `"downloads"` / `"screenshots"` presets. */
  home?: string;
  /** Permission context for sensitive/private path validation. */
  policyContext?: PolicyContext;
  /** Unified exclusion policy filtering excluded files/folders. */
  exclusionPolicy?: ExclusionPolicy;
  /** Mandatory `SnapshotUndoManager` for `dryRun: false` (fails closed if unavailable!). */
  snapshotUndo?: Pick<SnapshotUndoManager, "capturePreChange" | "recordPostChange" | "undo">;
  /** Maximum files organized in a single batch (default 200). */
  maxFiles?: number;
}

export interface BatchOrganizeResult {
  ok: boolean;
  refused?: boolean;
  dryRun: boolean;
  scope: BatchOrganizeScope | "custom";
  rootDir: string;
  snapshotId?: string;
  moves: BatchOrganizeMove[];
  skipped: BatchOrganizeSkipped[];
  movedCount: number;
  failed: { from: string; to: string; reason: string }[];
  summary: string;
  reason?: string;
  rollback?: () => Promise<UndoResult>;
}

export interface BridgeOfficerToolDeps {
  adapter?: PlatformAdapter;
  scriptDir?: string;
  ownApps?: readonly string[];
  antiCheatGuard?: AntiCheatBoundaryGuard;
  exclusionPolicy?: ExclusionPolicy;
  snapshotUndo?: Pick<SnapshotUndoManager, "capturePreChange" | "recordPostChange" | "undo">;
  applyWindowGeometry?: (
    windowId: string,
    rect: { x: number; y: number; width: number; height: number },
  ) => Promise<boolean>;
  dispatchClipboardAction?: (payload: {
    action: ClipboardQuickAction;
    prompt: string;
    nonce: string;
    sanitizedText: string;
    targetLanguage?: string;
  }) => Promise<string>;
}
