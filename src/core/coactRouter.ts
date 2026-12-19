import { connect, isIP } from "node:net";
import {
  assessWaylandControlListRects,
  type WaylandA11yRectAssessment,
} from "./a11yScreenRects.ts";
import type { WindowDetail } from "./desktop.ts";
import type { ControlList } from "./hands.ts";
import { withoutSecrets } from "./learner.ts";
import { detectSensitiveModalWindow, isBankingWindowTitle, isPrivateWindowTitle } from "./privacyDefaults.ts";
import {
  buildAccessibilityTreeContext,
  type HybridVisualGrounder,
  type VisualGroundingResult,
} from "./visualGrounder.ts";

/**
 * CoAct-1 Hybrid Code-First GUI/OS Action Router, Behavior Best-of-N (`bBoN`) Candidate Gate,
 * and Post-Action A11y + Local Service-Health Verifier (Roadmap H1.3b).
 *
 * Execution priority ladder (strictly code-first):
 *   Tier 0 `code_cli`         — Bash / Python / Git / package / config / API / SQLite / file ops
 *   Tier 1 `semantic_api`     — OS APIs (D-Bus/KWin/PipeWire), MCP, Editor LSP, Browser DOM
 *   Tier 2 `a11y_tree`        — AT-SPI2 / UIA / AXUIElement gated by Wayland GTK4/Electron resilience
 *   Tier 3 `visual_grounding` — Last-resort pixel grounder (Qwen3.5/Qwen3-VL 2-pass / GTA1-7B / UI-TARS-1.5-7B / OpenCUA-7B / MIT OmniParser icon_detect_v3)
 *
 * Security & Reliability invariants:
 * - Refuses execution fail-closed when `handsOff`, `locked`, `antiCheatLocked`, or target window
 *   is private/banking.
 * - Optional `bBoN` candidate consensus gate (`2..5` candidates) requires agreement before
 *   ambiguous/irreversible GUI actions proceed, flagging manual confirmation on disagreement.
 * - Post-action health verifier probes ONLY loopback HTTP/TCP targets (`127.0.0.1`, `::1`, `localhost`)
 *   to prevent SSRF while immediately catching broken local services after cache/package/file cleanup
 *   (directly closing the Run 4 `~/.pub-cache` -> `dart run server.dart` regression gap).
 */

export type CoActExecutionTier =
  | "code_cli"
  | "semantic_api"
  | "a11y_tree"
  | "visual_grounding";

export const COACT_EXECUTION_TIERS: readonly CoActExecutionTier[] = [
  "code_cli",
  "semantic_api",
  "a11y_tree",
  "visual_grounding",
];

const CODE_FIRST_INTENT_RE =
  /\b(?:git|npm|pnpm|yarn|pip|uv|cargo|dart|flutter|docker|systemctl|chmod|chown|mkdir|rm|cp|mv|grep|sed|awk|curl|python|node|sqlite|json|yaml|toml|env|config|package|build|test|lint|compile|log|file|folder|directory|process|service|port|cache|cleanup|install|uninstall|upgrade|migrate)\b/i;

const PURE_GUI_CANVAS_RE =
  /\b(?:canvas|viewport|webgl|brush|slider|color\s*picker|drag\s+and\s+drop|draw|paint|timeline\s+scrubber)\b/i;

export interface CodeFirstIntentAssessment {
  readonly preferCodeCli: boolean;
  readonly reason: string;
}

/**
 * Classifies whether an action intent is better solved programmatically via Tier-0 `code_cli`
 * (CoAct-1 code-first preference) rather than fragile GUI clicking.
 */
export function classifyCodeFirstIntent(
  intent: string,
  options: {
    codeActionAvailable?: boolean;
    requiresVisualCanvas?: boolean;
  } = {},
): CodeFirstIntentAssessment {
  if (options.requiresVisualCanvas || PURE_GUI_CANVAS_RE.test(intent)) {
    return {
      preferCodeCli: false,
      reason: "Intent explicitly targets an interactive visual canvas/widget.",
    };
  }
  if (options.codeActionAvailable) {
    return {
      preferCodeCli: true,
      reason: "A deterministic programmatic code/CLI handler is available (CoAct-1 Tier-0 preference).",
    };
  }
  if (CODE_FIRST_INTENT_RE.test(intent)) {
    return {
      preferCodeCli: true,
      reason: "Intent matches programmatic OS/dev/file/service operations; prefer Tier-0 code/CLI over GUI clicks.",
    };
  }
  return {
    preferCodeCli: false,
    reason: "Intent targets a GUI control without a direct code/CLI equivalent.",
  };
}

export interface CoActSafetyContext {
  handsOff?: boolean;
  locked?: boolean;
  antiCheatLocked?: boolean;
  windowId?: string;
  windowPid?: number;
  windowTitle?: string;
  windowApp?: string;
}

export interface CoActRoutingRequest {
  intent: string;
  targetDescription?: string;
  action?: "inspect" | "press" | "click" | "fill" | "type" | "key" | "scroll" | "code";
  safety?: CoActSafetyContext;
  /** Tier 0: programmatic code/CLI/script handler available. */
  codeActionAvailable?: boolean;
  /** Tier 1: structured semantic bridge (MCP / LSP / OS API / Browser DOM) available. */
  semanticApiAvailable?: boolean;
  /** Tier 2: OS accessibility snapshot + Wayland context. */
  a11yList?: ControlList | null;
  wayland?: boolean;
  window?: (Pick<WindowDetail, "x" | "y" | "width" | "height" | "clientX" | "clientY"> & {
    id?: string;
    pid?: number;
    app?: string;
    title?: string;
  }) | null;
  scaleFactor?: number;
  /** True when the OS accessibility backend can invoke a semantic press by control ID without pixel coordinates. */
  supportsSemanticPress?: boolean;
  /** Tier 3: visual grounding available (Qwen3.5/Qwen3-VL 2-pass / GTA1-7B / UI-TARS-1.5-7B / OpenCUA-7B). */
  visualGroundingAvailable?: boolean;
  requiresVisualCanvas?: boolean;
}

export interface CoActTierSelection {
  readonly allowed: boolean;
  readonly selectedTier: CoActExecutionTier | null;
  readonly fallbackChain: readonly CoActExecutionTier[];
  readonly a11yAssessment?: WaylandA11yRectAssessment;
  readonly outsideTextTainted: boolean;
  readonly blockedReason?: string;
  readonly reason: string;
}

function checkCoActSafety(safety?: CoActSafetyContext): string | null {
  if (!safety) return null;
  if (safety.handsOff) {
    return 'Refused GUI/OS action: "Hands off the controls" is enabled.';
  }
  if (safety.locked) {
    return "Refused GUI/OS action: vault is locked.";
  }
  if (safety.antiCheatLocked) {
    return "Refused GUI/OS action: protected anti-cheat game boundary is active.";
  }
  const title = safety.windowTitle?.trim() ?? "";
  const app = safety.windowApp?.trim() ?? "";
  if (title && isPrivateWindowTitle(title)) {
    return `Refused GUI/OS action on private window "${title.slice(0, 80)}".`;
  }
  if (title && isBankingWindowTitle(title)) {
    return `Refused GUI/OS action on banking/financial window "${title.slice(0, 80)}".`;
  }
  if (title || app) {
    const modal = detectSensitiveModalWindow({ app, title });
    if (modal.detected) {
      return `Refused GUI/OS action: ${modal.reason}`;
    }
  }
  return null;
}

/**
 * Selects the highest-reliability CoAct-1 execution tier (`code_cli` > `semantic_api` >
 * `a11y_tree` > `visual_grounding`) with Wayland GTK4/Electron A11y rect resilience.
 */
export function selectCoActExecutionTier(request: CoActRoutingRequest): CoActTierSelection {
  const blocked = checkCoActSafety(request.safety);
  if (blocked) {
    return {
      allowed: false,
      selectedTier: null,
      fallbackChain: [],
      outsideTextTainted: false,
      blockedReason: blocked,
      reason: blocked,
    };
  }

  const intentEval = classifyCodeFirstIntent(request.intent, {
    codeActionAvailable: request.codeActionAvailable,
    requiresVisualCanvas: request.requiresVisualCanvas,
  });

  // Tier 0: CoAct-1 code-first preference.
  if (request.codeActionAvailable && (intentEval.preferCodeCli || request.action === "code")) {
    const chain: CoActExecutionTier[] = ["code_cli"];
    if (request.semanticApiAvailable) chain.push("semantic_api");
    if (request.a11yList) chain.push("a11y_tree");
    if (request.visualGroundingAvailable) chain.push("visual_grounding");
    return {
      allowed: true,
      selectedTier: "code_cli",
      fallbackChain: chain,
      outsideTextTainted: false,
      reason: intentEval.reason,
    };
  }

  // Tier 1: Structured semantic API (MCP / LSP / OS D-Bus / Browser DOM).
  if (request.semanticApiAvailable) {
    const chain: CoActExecutionTier[] = ["semantic_api"];
    if (request.a11yList) chain.push("a11y_tree");
    if (request.visualGroundingAvailable) chain.push("visual_grounding");
    return {
      allowed: true,
      selectedTier: "semantic_api",
      fallbackChain: chain,
      outsideTextTainted: false,
      reason: "Using Tier-1 structured semantic API (MCP/LSP/OS API/DOM) ahead of GUI targeting.",
    };
  }

  // Tier 2: Accessibility Tree gated by Wayland GTK4/Electron resilience.
  let a11yAssessment: WaylandA11yRectAssessment | undefined;
  if (request.a11yList) {
    a11yAssessment = assessWaylandControlListRects(request.a11yList, {
      wayland: request.wayland === true,
      window: request.window,
      scaleFactor: request.scaleFactor,
    });
    const targetDesc = (request.targetDescription ?? request.intent).trim();
    const a11yCtx = buildAccessibilityTreeContext(a11yAssessment.controls.controls, targetDesc);
    const needsCoordinates = request.action === "click" || request.action === "scroll";
    const canActSemantically =
      a11yCtx.hasMatchingLabeledElement &&
      (!needsCoordinates || request.supportsSemanticPress === true);
    const hasTrustedRects =
      a11yAssessment.fallbackAction === "use_rects" && a11yAssessment.usableRectCount > 0;

    if (
      !request.requiresVisualCanvas &&
      (canActSemantically || (a11yCtx.hasMatchingLabeledElement && hasTrustedRects))
    ) {
      const chain: CoActExecutionTier[] = ["a11y_tree"];
      if (request.visualGroundingAvailable) chain.push("visual_grounding");
      return {
        allowed: true,
        selectedTier: "a11y_tree",
        fallbackChain: chain,
        a11yAssessment,
        outsideTextTainted: false,
        reason: hasTrustedRects
          ? `Matched labeled A11y control with verified rects (${a11yAssessment.trust}).`
          : `Matched labeled A11y control using coordinate-free semantic press (${a11yAssessment.trust}; bogus Wayland rects stripped).`,
      };
    }
  }

  // Tier 3: Last-resort visual grounding (always latches outsideTextTainted = true).
  if (request.visualGroundingAvailable) {
    return {
      allowed: true,
      selectedTier: "visual_grounding",
      fallbackChain: ["visual_grounding"],
      ...(a11yAssessment ? { a11yAssessment } : {}),
      outsideTextTainted: true,
      reason: a11yAssessment
        ? `Escalated to Tier-3 visual grounding because A11y could not safely resolve coordinates (${a11yAssessment.trust}: ${a11yAssessment.reason}).`
        : "Escalated to Tier-3 visual grounding (no code/CLI, semantic API, or matching A11y target).",
    };
  }

  return {
    allowed: false,
    selectedTier: null,
    fallbackChain: [],
    ...(a11yAssessment ? { a11yAssessment } : {}),
    outsideTextTainted: false,
    blockedReason: "No eligible CoAct-1 execution tier available for this action.",
    reason: a11yAssessment
      ? `A11y rects untrustworthy (${a11yAssessment.trust}) and no visual grounder or code fallback is enabled.`
      : "No code/CLI, semantic API, usable A11y tree, or visual grounder available.",
  };
}

// ============================================================================
// Optional bBoN (Behavior Best-of-N) Action Candidate Gate
// ============================================================================

export interface CoActActionCandidate {
  readonly id?: string;
  readonly tier: CoActExecutionTier;
  readonly action: string;
  readonly target: string;
  readonly coordinate?: { readonly x: number; readonly y: number };
  readonly confidence?: number;
  readonly rationale?: string;
}

export interface BbonEvaluationOptions {
  /** Minimum consensus fraction in `[0.5, 1.0]` required to auto-select (default `0.66`). */
  minConsensusRatio?: number;
  /** Maximum pixel distance for two coordinate candidates to be considered agreeing (default `24`). */
  coordinateTolerancePx?: number;
  /** Optional window bounds; candidates whose coordinates lie outside are rejected. */
  windowBounds?: Pick<WindowDetail, "x" | "y" | "width" | "height"> | null;
  /** Optional safety context checked before scoring. */
  safety?: CoActSafetyContext;
}

export interface BbonEvaluationResult {
  readonly agreed: boolean;
  readonly selectedCandidate: CoActActionCandidate | null;
  readonly agreementRatio: number;
  readonly clusterSize: number;
  readonly totalCandidates: number;
  readonly requireManualConfirmation: boolean;
  readonly rejectedCandidates: readonly { candidateIndex: number; reason: string }[];
  readonly reason: string;
}

const UNSAFE_CANDIDATE_TARGET_RE =
  /\b(?:delete\s+account|wire\s+transfer|confirm\s+payment|submit\s+password|authorize\s+oauth|format\s+disk|rm\s+-rf\s+\/)\b/i;

function normalizeActionToken(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function candidatesAgree(
  a: CoActActionCandidate,
  b: CoActActionCandidate,
  coordTolerancePx: number,
): boolean {
  if (a.tier !== b.tier) return false;
  if (normalizeActionToken(a.action) !== normalizeActionToken(b.action)) return false;
  if (a.coordinate && b.coordinate) {
    const dist = Math.hypot(a.coordinate.x - b.coordinate.x, a.coordinate.y - b.coordinate.y);
    return dist <= coordTolerancePx;
  }
  return normalizeActionToken(a.target) === normalizeActionToken(b.target);
}

/**
 * Evaluates `N` (`2..5`) candidate GUI/OS actions using Behavior Best-of-N (`bBoN`) consensus.
 * Rejects unsafe or out-of-bounds candidates and flags `requireManualConfirmation: true`
 * whenever candidates fail to reach consensus.
 */
export function evaluateBbonActionCandidates(
  candidates: readonly CoActActionCandidate[],
  options: BbonEvaluationOptions = {},
): BbonEvaluationResult {
  const blocked = checkCoActSafety(options.safety);
  if (blocked) {
    return {
      agreed: false,
      selectedCandidate: null,
      agreementRatio: 0,
      clusterSize: 0,
      totalCandidates: candidates.length,
      requireManualConfirmation: true,
      rejectedCandidates: [],
      reason: blocked,
    };
  }

  const bounded = candidates.slice(0, 5);
  if (bounded.length < 2) {
    return {
      agreed: false,
      selectedCandidate: null,
      agreementRatio: 0,
      clusterSize: bounded.length,
      totalCandidates: bounded.length,
      requireManualConfirmation: true,
      rejectedCandidates: [],
      reason: "bBoN candidate evaluation requires at least 2 candidates.",
    };
  }

  const minConsensusRatio = Math.max(
    0.5,
    Math.min(1, Number.isFinite(options.minConsensusRatio) ? (options.minConsensusRatio as number) : 0.66),
  );
  const coordTolerancePx = Math.max(
    1,
    Number.isFinite(options.coordinateTolerancePx) ? (options.coordinateTolerancePx as number) : 24,
  );

  const rejectedCandidates: { candidateIndex: number; reason: string }[] = [];
  const valid: Array<{ idx: number; c: CoActActionCandidate }> = [];

  for (let i = 0; i < bounded.length; i += 1) {
    const c = bounded[i];
    if (!c || typeof c.action !== "string" || typeof c.target !== "string" || !c.action.trim()) {
      rejectedCandidates.push({ candidateIndex: i, reason: "Malformed candidate action/target." });
      continue;
    }
    if (!COACT_EXECUTION_TIERS.includes(c.tier)) {
      rejectedCandidates.push({ candidateIndex: i, reason: `Unknown tier "${String(c.tier)}".` });
      continue;
    }
    if (UNSAFE_CANDIDATE_TARGET_RE.test(`${c.action} ${c.target}`)) {
      rejectedCandidates.push({
        candidateIndex: i,
        reason: "Candidate matches high-risk/irreversible financial or destructive pattern.",
      });
      continue;
    }
    if (c.coordinate) {
      if (!Number.isFinite(c.coordinate.x) || !Number.isFinite(c.coordinate.y)) {
        rejectedCandidates.push({ candidateIndex: i, reason: "Non-finite candidate coordinate." });
        continue;
      }
      const win = options.windowBounds;
      if (win && win.width > 0 && win.height > 0) {
        const margin = 16;
        if (
          c.coordinate.x < win.x - margin ||
          c.coordinate.x > win.x + win.width + margin ||
          c.coordinate.y < win.y - margin ||
          c.coordinate.y > win.y + win.height + margin
        ) {
          rejectedCandidates.push({
            candidateIndex: i,
            reason: "Candidate coordinate falls outside target window bounds.",
          });
          continue;
        }
      }
    }
    valid.push({ idx: i, c });
  }

  if (valid.length === 0) {
    return {
      agreed: false,
      selectedCandidate: null,
      agreementRatio: 0,
      clusterSize: 0,
      totalCandidates: bounded.length,
      requireManualConfirmation: true,
      rejectedCandidates,
      reason: "All bBoN candidates were rejected by safety or bounds checks.",
    };
  }

  // Group agreeing candidates into consensus clusters and pick the highest-support cluster.
  const clusters: Array<Array<CoActActionCandidate>> = [];
  for (const { c } of valid) {
    const existing = clusters.find((cluster) => {
      const rep = cluster[0];
      return rep ? candidatesAgree(rep, c, coordTolerancePx) : false;
    });
    if (existing) {
      existing.push(c);
    } else {
      clusters.push([c]);
    }
  }

  clusters.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    const avgA = a.reduce((s, x) => s + (x.confidence ?? 0.5), 0) / a.length;
    const avgB = b.reduce((s, x) => s + (x.confidence ?? 0.5), 0) / b.length;
    return avgB - avgA;
  });

  const bestCluster = clusters[0] ?? [];
  const agreementRatio = Number((bestCluster.length / bounded.length).toFixed(4));
  const agreed = bestCluster.length >= 2 && agreementRatio >= minConsensusRatio;

  // Prefer the highest-confidence member of the winning cluster (or averaged coordinate if pixel-grounded).
  let selected: CoActActionCandidate | null = null;
  if (agreed && bestCluster.length > 0) {
    const top = [...bestCluster].sort((a, b) => (b.confidence ?? 0.5) - (a.confidence ?? 0.5))[0];
    if (top) {
      const coords = bestCluster
        .map((m) => m.coordinate)
        .filter((xy): xy is { readonly x: number; readonly y: number } => Boolean(xy));
      selected =
        coords.length > 0
          ? {
              ...top,
              coordinate: {
                x: Math.round(coords.reduce((s, p) => s + p.x, 0) / coords.length),
                y: Math.round(coords.reduce((s, p) => s + p.y, 0) / coords.length),
              },
            }
          : top;
    }
  }

  return {
    agreed,
    selectedCandidate: selected,
    agreementRatio,
    clusterSize: bestCluster.length,
    totalCandidates: bounded.length,
    requireManualConfirmation: !agreed,
    rejectedCandidates,
    reason: agreed
      ? `bBoN consensus reached (${bestCluster.length}/${bounded.length} = ${(agreementRatio * 100).toFixed(0)}%, tier=${selected?.tier}).`
      : `bBoN candidates disagreed (${bestCluster.length}/${bounded.length} < ${(minConsensusRatio * 100).toFixed(0)}%); manual confirmation required.`,
  };
}

// ============================================================================
// Post-Action A11y State Delta & Live Local Service-Health Verification
// ============================================================================

export interface A11yStateDelta {
  readonly stateChanged: boolean;
  readonly addedControls: readonly string[];
  readonly removedControls: readonly string[];
  readonly addedTextLines: readonly string[];
  readonly removedTextLines: readonly string[];
  readonly unexpectedErrorText: readonly string[];
  readonly expectedTextSatisfied: boolean;
}

const UNEXPECTED_A11Y_ERROR_RE =
  /\b(?:fatal|crash(?:ed)?|failed\s+to|cannot\s+start|unable\s+to|exception|permission\s+denied|connection\s+refused|not\s+responding|error:)\b/i;

/** Compares pre- and post-action accessibility snapshots to confirm UI state transition & catch error dialogs. */
export function computeA11yStateDelta(
  before: ControlList,
  after: ControlList,
  options: { expectText?: string } = {},
): A11yStateDelta {
  const safeControls = (list: ControlList): string[] =>
    Array.isArray(list?.controls)
      ? list.controls
          .filter(
            (c): c is ControlList["controls"][number] =>
              Boolean(c && typeof c === "object" && typeof c.name === "string"),
          )
          .map((c) => `${typeof c.kind === "string" ? c.kind : "control"}:${c.name.trim()}`)
      : [];
  const safeText = (list: ControlList): string[] =>
    Array.isArray(list?.text)
      ? list.text
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

  const beforeControls = new Set(safeControls(before));
  const afterControls = new Set(safeControls(after));

  const addedControls = [...afterControls].filter((k) => !beforeControls.has(k));
  const removedControls = [...beforeControls].filter((k) => !afterControls.has(k));

  const beforeText = new Set(safeText(before));
  const afterText = new Set(safeText(after));
  const addedTextLines = [...afterText].filter((t) => !beforeText.has(t));
  const removedTextLines = [...beforeText].filter((t) => !afterText.has(t));

  const unexpectedErrorText = [
    ...addedTextLines.filter((t) => UNEXPECTED_A11Y_ERROR_RE.test(t)),
    ...addedControls.filter((c) => UNEXPECTED_A11Y_ERROR_RE.test(c)),
  ].map((s) => withoutSecrets(s).slice(0, 200));

  const expectNeedle = options.expectText?.trim().toLowerCase() ?? "";
  const afterWindow = typeof after?.window === "string" ? after.window : "";
  const beforeWindow = typeof before?.window === "string" ? before.window : "";
  const afterCorpus = [
    afterWindow,
    ...safeText(after),
    ...safeControls(after),
  ]
    .join("\n")
    .toLowerCase();
  const expectedTextSatisfied = !expectNeedle || afterCorpus.includes(expectNeedle);

  const stateChanged =
    beforeWindow !== afterWindow ||
    addedControls.length > 0 ||
    removedControls.length > 0 ||
    addedTextLines.length > 0 ||
    removedTextLines.length > 0;

  return {
    stateChanged,
    addedControls: addedControls.slice(0, 32),
    removedControls: removedControls.slice(0, 32),
    addedTextLines: addedTextLines.map((l) => withoutSecrets(l)).slice(0, 32),
    removedTextLines: removedTextLines.map((l) => withoutSecrets(l)).slice(0, 32),
    unexpectedErrorText,
    expectedTextSatisfied,
  };
}

export interface LoopbackHttpHealthProbe {
  readonly name: string;
  readonly url: string;
  readonly expectedStatusMin?: number;
  readonly expectedStatusMax?: number;
  readonly expectBodyContains?: string;
  readonly timeoutMs?: number;
}

export interface LoopbackTcpHealthProbe {
  readonly name: string;
  readonly host?: "127.0.0.1" | "::1" | "localhost";
  readonly port: number;
  readonly timeoutMs?: number;
}

export interface LocalProcessHealthProbe {
  readonly name: string;
  readonly pid: number;
}

export type MutatingOperationKind =
  | "cleanup"
  | "cache_purge"
  | "package_remove"
  | "config_edit"
  | "deploy"
  | "file_mutation"
  | "gui_action";

export interface PostActionHealthRequest {
  readonly operationKind: MutatingOperationKind;
  readonly operationSummary?: string;
  readonly httpProbes?: readonly LoopbackHttpHealthProbe[];
  readonly tcpProbes?: readonly LoopbackTcpHealthProbe[];
  readonly processProbes?: readonly LocalProcessHealthProbe[];
  readonly a11yBefore?: ControlList | null;
  readonly a11yAfter?: ControlList | null;
  readonly expectA11yText?: string;
  readonly fetchImpl?: typeof fetch;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface PostActionHealthCheckResult {
  readonly kind: "http" | "tcp" | "process" | "a11y";
  readonly name: string;
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly latencyMs: number;
  readonly detail: string;
}

export interface PostActionHealthReport {
  readonly healthy: boolean;
  readonly operationKind: MutatingOperationKind;
  readonly checks: readonly PostActionHealthCheckResult[];
  readonly regressedServices: readonly string[];
  readonly a11yDelta?: A11yStateDelta;
  readonly recommendedAction: "ok" | "alert_and_pause" | "rollback_recommended";
  readonly summary: string;
}

const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Validates a URL is strictly loopback HTTP/HTTPS with zero embedded credentials (anti-SSRF). */
export function parseStrictLoopbackHealthUrl(rawUrl: string): {
  ok: true;
  url: URL;
} | {
  ok: false;
  reason: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: `Invalid health probe URL "${rawUrl}".` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported probe scheme "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Health probe URL must not embed credentials." };
  }
  const host = parsed.hostname.toLowerCase();
  if (!STRICT_LOOPBACK_HOSTS.has(host)) {
    return {
      ok: false,
      reason: `SSRF guard refused non-loopback health probe host "${host}".`,
    };
  }
  return { ok: true, url: parsed };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function runTcpLoopbackProbe(
  probe: LoopbackTcpHealthProbe,
): Promise<PostActionHealthCheckResult> {
  const started = Date.now();
  const host = (probe.host ?? "127.0.0.1").trim().toLowerCase();
  const normalizedHost = host === "localhost" ? "127.0.0.1" : host;
  if (
    normalizedHost !== "127.0.0.1" &&
    normalizedHost !== "::1"
  ) {
    return {
      kind: "tcp",
      name: probe.name,
      ok: false,
      latencyMs: 0,
      detail: `SSRF guard refused non-loopback TCP probe host "${host}".`,
    };
  }
  if (!Number.isInteger(probe.port) || probe.port < 1 || probe.port > 65_535) {
    return {
      kind: "tcp",
      name: probe.name,
      ok: false,
      latencyMs: 0,
      detail: `Invalid TCP port ${String(probe.port)}.`,
    };
  }
  const timeoutMs = Math.max(200, Math.min(10_000, Math.trunc(probe.timeoutMs ?? 2_000)));
  const family = isIP(normalizedHost) === 6 ? 6 : 4;

  return new Promise<PostActionHealthCheckResult>((resolveProbe) => {
    let settled = false;
    const sock = connect({ host: normalizedHost, port: probe.port, family });
    const done = (ok: boolean, detail: string): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolveProbe({
        kind: "tcp",
        name: probe.name,
        ok,
        latencyMs: Math.max(0, Date.now() - started),
        detail,
      });
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true, `TCP ${normalizedHost}:${probe.port} listening.`));
    sock.once("timeout", () => done(false, `TCP ${normalizedHost}:${probe.port} timed out after ${timeoutMs}ms.`));
    sock.once("error", (err) =>
      done(false, `TCP ${normalizedHost}:${probe.port} failed: ${err.message}`),
    );
  });
}

export const MAX_HEALTH_PROBE_BODY_BYTES = 65_536;

async function readBoundedProbeBody(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    const raw = await resp.text();
    return raw.slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        totalBytes += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function runHttpLoopbackProbe(
  probe: LoopbackHttpHealthProbe,
  fetchImpl: typeof fetch,
): Promise<PostActionHealthCheckResult> {
  const started = Date.now();
  const check = parseStrictLoopbackHealthUrl(probe.url);
  if (!check.ok) {
    return {
      kind: "http",
      name: probe.name,
      ok: false,
      latencyMs: 0,
      detail: check.reason,
    };
  }

  const timeoutMs = Math.max(200, Math.min(10_000, Math.trunc(probe.timeoutMs ?? 2_500)));
  const minStatus = probe.expectedStatusMin ?? 200;
  const maxStatus = probe.expectedStatusMax ?? 299;

  try {
    const resp = await fetchImpl(check.url.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentLengthHeader = resp.headers?.get?.("content-length");
    const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
    let bodyText = "";
    if (probe.expectBodyContains) {
      if (Number.isFinite(declaredLength) && declaredLength > MAX_HEALTH_PROBE_BODY_BYTES) {
        await resp.body?.cancel().catch(() => undefined);
        return {
          kind: "http",
          name: probe.name,
          ok: false,
          statusCode: resp.status,
          latencyMs: Math.max(0, Date.now() - started),
          detail: `HTTP ${resp.status} Content-Length (${declaredLength}) exceeds ${MAX_HEALTH_PROBE_BODY_BYTES}-byte health probe cap.`,
        };
      }
      bodyText = await readBoundedProbeBody(resp, MAX_HEALTH_PROBE_BODY_BYTES);
    } else {
      await resp.body?.cancel().catch(() => undefined);
    }
    const statusOk = resp.status >= minStatus && resp.status <= maxStatus;
    const bodyOk = !probe.expectBodyContains || bodyText.includes(probe.expectBodyContains);
    const ok = statusOk && bodyOk;
    return {
      kind: "http",
      name: probe.name,
      ok,
      statusCode: resp.status,
      latencyMs: Math.max(0, Date.now() - started),
      detail: ok
        ? `HTTP ${resp.status} OK (${check.url.host}${check.url.pathname}).`
        : !statusOk
          ? `HTTP ${resp.status} outside expected ${minStatus}..${maxStatus}.`
          : `HTTP ${resp.status} response body missing expected "${probe.expectBodyContains}".`,
    };
  } catch (err) {
    return {
      kind: "http",
      name: probe.name,
      ok: false,
      latencyMs: Math.max(0, Date.now() - started),
      detail: `HTTP probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const ROLLBACK_SENSITIVE_OPS = new Set<MutatingOperationKind>([
  "cleanup",
  "cache_purge",
  "package_remove",
  "config_edit",
  "deploy",
]);

/**
 * Verifies local service health (loopback HTTP/TCP/process) and optional A11y state transition
 * immediately after a mutating operation so regressions (such as a cache cleanup breaking a
 * running local dev server) are surfaced immediately before claiming success.
 */
export async function verifyPostActionHealth(
  request: PostActionHealthRequest,
): Promise<PostActionHealthReport> {
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const isPidAlive = request.isPidAlive ?? defaultIsPidAlive;
  const checks: PostActionHealthCheckResult[] = [];
  const regressedServices: string[] = [];

  for (const probe of request.httpProbes ?? []) {
    const res = await runHttpLoopbackProbe(probe, fetchImpl);
    checks.push(res);
    if (!res.ok) regressedServices.push(probe.name);
  }

  for (const probe of request.tcpProbes ?? []) {
    const res = await runTcpLoopbackProbe(probe);
    checks.push(res);
    if (!res.ok) regressedServices.push(probe.name);
  }

  for (const probe of request.processProbes ?? []) {
    const started = Date.now();
    const alive = isPidAlive(probe.pid);
    const res: PostActionHealthCheckResult = {
      kind: "process",
      name: probe.name,
      ok: alive,
      latencyMs: Math.max(0, Date.now() - started),
      detail: alive
        ? `Process ${probe.name} (pid=${probe.pid}) is running.`
        : `Process ${probe.name} (pid=${probe.pid}) is no longer running.`,
    };
    checks.push(res);
    if (!alive) regressedServices.push(probe.name);
  }

  let a11yDelta: A11yStateDelta | undefined;
  if (request.a11yBefore && request.a11yAfter) {
    a11yDelta = computeA11yStateDelta(request.a11yBefore, request.a11yAfter, {
      ...(request.expectA11yText ? { expectText: request.expectA11yText } : {}),
    });
    const a11yOk =
      a11yDelta.unexpectedErrorText.length === 0 && a11yDelta.expectedTextSatisfied;
    checks.push({
      kind: "a11y",
      name: "a11y-state-delta",
      ok: a11yOk,
      latencyMs: 0,
      detail: a11yOk
        ? `A11y delta verified (changed=${a11yDelta.stateChanged}, addedControls=${a11yDelta.addedControls.length}).`
        : a11yDelta.unexpectedErrorText.length > 0
          ? `Unexpected A11y error text appeared: ${a11yDelta.unexpectedErrorText[0]}`
          : `Expected A11y text "${request.expectA11yText ?? ""}" did not appear after action.`,
    });
    if (!a11yOk) regressedServices.push("a11y-state-delta");
  }

  const healthy = regressedServices.length === 0;
  const recommendedAction: PostActionHealthReport["recommendedAction"] = healthy
    ? "ok"
    : ROLLBACK_SENSITIVE_OPS.has(request.operationKind)
      ? "rollback_recommended"
      : "alert_and_pause";

  const summary = withoutSecrets(
    healthy
      ? `Post-action health check passed (${checks.length} check(s) green after ${request.operationKind}).`
      : `Post-action health regression detected after ${request.operationKind}: ${regressedServices.join(", ")} (${recommendedAction}).`,
  );

  return {
    healthy,
    operationKind: request.operationKind,
    checks,
    regressedServices,
    ...(a11yDelta ? { a11yDelta } : {}),
    recommendedAction,
    summary,
  };
}

// ============================================================================
// High-Level CoAct-1 Hybrid Router Orchestrator
// ============================================================================

export interface CoActHybridRouterOptions {
  visualGrounder?: HybridVisualGrounder;
}

export interface CoActLiveWindowBounds {
  readonly id?: string;
  readonly pid?: number;
  readonly app?: string;
  readonly title?: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CoActRouteAndExecuteRequest extends CoActRoutingRequest {
  /** Optional Tier-0 programmatic executor. */
  executeCodeCli?: () => Promise<unknown>;
  /** Optional Tier-1 semantic API executor. */
  executeSemanticApi?: () => Promise<unknown>;
  /** Optional Tier-2 A11y executor receiving the Wayland-assessed control list. */
  executeA11y?: (assessment: WaylandA11yRectAssessment) => Promise<unknown>;
  /** Optional Tier-3 screenshot payload for `HybridVisualGrounder`. */
  visualFallback?: {
    imagePng: Buffer;
    imageSize: { width: number; height: number };
    targetDescription: string;
    windowTitle?: string;
    signal?: AbortSignal;
  };
  /** Optional `bBoN` candidate consensus check before executing mutating GUI/OS ops. */
  bbon?: {
    candidates: readonly CoActActionCandidate[];
    minConsensusRatio?: number;
    coordinateTolerancePx?: number;
  };
  /** Optional live window bounds probe run right before GUI execution to prevent stale-coordinate clicks. */
  getLiveWindow?: () => Promise<CoActLiveWindowBounds | null> | CoActLiveWindowBounds | null;
  /** Maximum allowed window drift in px before blocking stale coordinates (default `4`). */
  boundsTolerancePx?: number;
  /** Optional post-action foreground window probe to record accurate focus-transition receipts. */
  getLivePostActionWindow?: () =>
    | Promise<CoActLiveWindowBounds | null>
    | CoActLiveWindowBounds
    | null;
  /** Optional post-action service-health & A11y verification. */
  postActionHealth?: PostActionHealthRequest;
}

export interface CoActRouteAndExecuteResult {
  readonly ok: boolean;
  readonly selection: CoActTierSelection;
  readonly bbon?: BbonEvaluationResult;
  readonly executedTier: CoActExecutionTier | null;
  /** True iff an executor callback actually ran (false when blocked pre-act by safety, bBoN, or stale geometry). */
  readonly actionExecuted: boolean;
  /** True when blocked pre-act because live window bounds moved/resized beyond tolerance. */
  readonly staleGeometryBlocked?: boolean;
  /** Observed window geometry delta in px when `getLiveWindow` was probed. */
  readonly boundsDeltaPx?: number;
  /** True when focus transitioned to a different window after execution. */
  readonly focusChangedAfterAction?: boolean;
  readonly postActionFocusWindow?: CoActLiveWindowBounds | null;
  readonly result?: unknown;
  readonly groundingResult?: VisualGroundingResult;
  readonly postActionHealth?: PostActionHealthReport;
  readonly outsideTextTainted: boolean;
  readonly error?: string;
}

/**
 * Coordinates CoAct-1 code-first routing, Wayland A11y rect resilience, optional `bBoN`
 * candidate gating, last-resort `HybridVisualGrounder` fallback, and post-action health checks.
 */
export class CoActHybridRouter {
  private readonly visualGrounder?: HybridVisualGrounder;

  constructor(options: CoActHybridRouterOptions = {}) {
    this.visualGrounder = options.visualGrounder;
  }

  async routeAndExecute(
    request: CoActRouteAndExecuteRequest,
  ): Promise<CoActRouteAndExecuteResult> {
    const selection = selectCoActExecutionTier({
      ...request,
      codeActionAvailable: request.codeActionAvailable ?? Boolean(request.executeCodeCli),
      semanticApiAvailable: request.semanticApiAvailable ?? Boolean(request.executeSemanticApi),
      visualGroundingAvailable:
        request.visualGroundingAvailable ??
        Boolean(this.visualGrounder && request.visualFallback),
    });

    if (!selection.allowed || !selection.selectedTier) {
      return {
        ok: false,
        selection,
        executedTier: null,
        actionExecuted: false,
        outsideTextTainted: selection.outsideTextTainted,
        error: selection.blockedReason ?? selection.reason,
      };
    }

    let bbon: BbonEvaluationResult | undefined;
    if (request.bbon) {
      bbon = evaluateBbonActionCandidates(request.bbon.candidates, {
        minConsensusRatio: request.bbon.minConsensusRatio,
        coordinateTolerancePx: request.bbon.coordinateTolerancePx,
        windowBounds: request.window,
        safety: request.safety,
      });
      if (!bbon.agreed) {
        return {
          ok: false,
          selection,
          bbon,
          executedTier: null,
          actionExecuted: false,
          outsideTextTainted: selection.outsideTextTainted,
          error: bbon.reason,
        };
      }
    }

    // Fresh live geometry pre-act check for GUI tiers whenever `getLiveWindow` is supplied.
    let preLiveWindow: CoActLiveWindowBounds | null | undefined;
    let boundsDeltaPx: number | undefined;
    const isGuiTier =
      selection.selectedTier === "a11y_tree" || selection.selectedTier === "visual_grounding";
    if (isGuiTier && request.getLiveWindow) {
      preLiveWindow = await request.getLiveWindow();
      if (!preLiveWindow) {
        return {
          ok: false,
          selection,
          ...(bbon ? { bbon } : {}),
          executedTier: null,
          actionExecuted: false,
          staleGeometryBlocked: true,
          outsideTextTainted: selection.outsideTextTainted,
          error: "Blocked GUI action pre-act: live target window is no longer available.",
        };
      }
      const liveSafety = checkCoActSafety({
        ...request.safety,
        windowTitle: preLiveWindow.title ?? request.safety?.windowTitle,
        windowApp: preLiveWindow.app ?? request.safety?.windowApp,
      });
      if (liveSafety) {
        return {
          ok: false,
          selection,
          ...(bbon ? { bbon } : {}),
          executedTier: null,
          actionExecuted: false,
          outsideTextTainted: true,
          error: liveSafety,
        };
      }
      // Verify live window identity (app / id / pid) so same-size or maximized focus steals
      // (and calls where `request.window` is omitted) can never slip past bounds checks.
      const expectedId = request.safety?.windowId ?? request.window?.id;
      const expectedPid = request.safety?.windowPid ?? request.window?.pid;
      const expectedApp = (request.safety?.windowApp ?? request.window?.app ?? "").trim();
      const expectedTitle = (request.safety?.windowTitle ?? request.window?.title ?? "").trim();
      const liveApp = (preLiveWindow.app ?? "").trim();
      const liveTitle = (preLiveWindow.title ?? "").trim();
      const idMismatch = Boolean(expectedId && (!preLiveWindow.id || preLiveWindow.id !== expectedId));
      const pidMismatch =
        typeof expectedPid === "number" &&
        expectedPid > 0 &&
        (typeof preLiveWindow.pid !== "number" ||
          preLiveWindow.pid <= 0 ||
          preLiveWindow.pid !== expectedPid);
      const appMismatch =
        expectedApp.length > 0 &&
        (liveApp.length === 0 || liveApp.toLowerCase() !== expectedApp.toLowerCase());
      const titleMismatch =
        expectedApp.length === 0 &&
        expectedId === undefined &&
        expectedPid === undefined &&
        expectedTitle.length > 0 &&
        (liveTitle.length === 0 || liveTitle !== expectedTitle);
      if (idMismatch || pidMismatch || appMismatch || titleMismatch) {
        return {
          ok: false,
          selection,
          ...(bbon ? { bbon } : {}),
          executedTier: null,
          actionExecuted: false,
          staleGeometryBlocked: true,
          outsideTextTainted: selection.outsideTextTainted,
          error: `Blocked GUI action pre-act: TOCTOU focus steal detected (expected "${expectedApp || expectedId || expectedTitle}", live window is "${liveApp || "unknown"}"${liveTitle ? ` "${liveTitle.slice(0, 80)}"` : ""}).`,
        };
      }
      if (request.window) {
        const tol = Math.max(0, request.boundsTolerancePx ?? 4);
        const finite =
          Number.isFinite(preLiveWindow.x) &&
          Number.isFinite(preLiveWindow.y) &&
          Number.isFinite(preLiveWindow.width) &&
          Number.isFinite(preLiveWindow.height) &&
          preLiveWindow.width > 0 &&
          preLiveWindow.height > 0;
        boundsDeltaPx = finite
          ? Math.max(
              Math.abs(request.window.x - preLiveWindow.x),
              Math.abs(request.window.y - preLiveWindow.y),
              Math.abs(request.window.width - preLiveWindow.width),
              Math.abs(request.window.height - preLiveWindow.height),
            )
          : Number.MAX_SAFE_INTEGER;
        if (boundsDeltaPx > tol) {
          return {
            ok: false,
            selection,
            ...(bbon ? { bbon } : {}),
            executedTier: null,
            actionExecuted: false,
            staleGeometryBlocked: true,
            boundsDeltaPx,
            outsideTextTainted: selection.outsideTextTainted,
            error: `Blocked GUI action pre-act: target window geometry changed by ${boundsDeltaPx}px (> ${tol}px tolerance); re-ground against fresh bounds.`,
          };
        }
      }
    }

    let executedTier: CoActExecutionTier | null = selection.selectedTier;
    let actionExecuted = false;
    let result: unknown;
    let groundingResult: VisualGroundingResult | undefined;
    let outsideTextTainted = selection.outsideTextTainted;

    try {
      if (selection.selectedTier === "code_cli" && request.executeCodeCli) {
        result = await request.executeCodeCli();
        actionExecuted = true;
      } else if (selection.selectedTier === "semantic_api" && request.executeSemanticApi) {
        result = await request.executeSemanticApi();
        actionExecuted = true;
      } else if (
        selection.selectedTier === "a11y_tree" &&
        request.executeA11y &&
        selection.a11yAssessment
      ) {
        result = await request.executeA11y(selection.a11yAssessment);
        actionExecuted = true;
      } else if (
        selection.selectedTier === "visual_grounding" &&
        this.visualGrounder &&
        request.visualFallback
      ) {
        const a11yCtx = selection.a11yAssessment
          ? {
              hasMatchingLabeledElement: false,
              labeledInteractiveCount: selection.a11yAssessment.usableRectCount,
              opaqueCanvasDetected: selection.a11yAssessment.usableRectCount === 0,
            }
          : {
              hasMatchingLabeledElement: false,
              labeledInteractiveCount: 0,
              opaqueCanvasDetected: true,
            };
        const grounded = await this.visualGrounder.groundElement({
          imagePng: request.visualFallback.imagePng,
          imageSize: request.visualFallback.imageSize,
          targetDescription: request.visualFallback.targetDescription,
          accessibility: a11yCtx,
          ...(request.visualFallback.windowTitle
            ? { windowTitle: request.visualFallback.windowTitle }
            : {}),
          ...(request.visualFallback.signal ? { signal: request.visualFallback.signal } : {}),
        });
        groundingResult = grounded;
        outsideTextTainted = true;
        result = grounded;
        if (!grounded.grounded) {
          return {
            ok: false,
            selection,
            ...(bbon ? { bbon } : {}),
            executedTier,
            actionExecuted: false,
            ...(boundsDeltaPx !== undefined ? { boundsDeltaPx } : {}),
            groundingResult: grounded,
            outsideTextTainted: true,
            error: grounded.reason,
          };
        }
        actionExecuted = true;
      } else {
        // Planning-only dry route (no executor callbacks attached).
        executedTier = selection.selectedTier;
      }
    } catch (err) {
      return {
        ok: false,
        selection,
        ...(bbon ? { bbon } : {}),
        executedTier,
        actionExecuted,
        ...(boundsDeltaPx !== undefined ? { boundsDeltaPx } : {}),
        outsideTextTainted,
        error: withoutSecrets(err instanceof Error ? err.message : String(err)),
      };
    }

    let postActionFocusWindow: CoActLiveWindowBounds | null | undefined;
    let focusChangedAfterAction: boolean | undefined;
    if (actionExecuted && request.getLivePostActionWindow) {
      postActionFocusWindow = await request.getLivePostActionWindow();
      const refId = preLiveWindow?.id;
      const refPid = preLiveWindow?.pid;
      const refApp = (preLiveWindow?.app ?? request.safety?.windowApp ?? "").trim().toLowerCase();
      focusChangedAfterAction =
        !postActionFocusWindow ||
        Boolean(refId && postActionFocusWindow.id && postActionFocusWindow.id !== refId) ||
        Boolean(
          typeof refPid === "number" &&
            refPid > 0 &&
            typeof postActionFocusWindow.pid === "number" &&
            postActionFocusWindow.pid > 0 &&
            postActionFocusWindow.pid !== refPid,
        ) ||
        Boolean(
          refApp &&
            postActionFocusWindow.app &&
            postActionFocusWindow.app.trim().toLowerCase() !== refApp,
        );
      if (postActionFocusWindow) {
        const postSafety = checkCoActSafety({
          windowTitle: postActionFocusWindow.title,
          windowApp: postActionFocusWindow.app,
        });
        if (postSafety) {
          return {
            ok: false,
            selection,
            ...(bbon ? { bbon } : {}),
            executedTier,
            actionExecuted: true,
            ...(boundsDeltaPx !== undefined ? { boundsDeltaPx } : {}),
            focusChangedAfterAction: true,
            postActionFocusWindow,
            ...(result !== undefined ? { result } : {}),
            ...(groundingResult ? { groundingResult } : {}),
            outsideTextTainted: true,
            error: `Action already executed, then paused fail-closed: ${postSafety}`,
          };
        }
      }
    }

    let postActionHealth: PostActionHealthReport | undefined;
    if (request.postActionHealth) {
      postActionHealth = await verifyPostActionHealth(request.postActionHealth);
    }

    const ok = postActionHealth ? postActionHealth.healthy : true;
    return {
      ok,
      selection,
      ...(bbon ? { bbon } : {}),
      executedTier,
      actionExecuted,
      ...(boundsDeltaPx !== undefined ? { boundsDeltaPx } : {}),
      ...(focusChangedAfterAction !== undefined ? { focusChangedAfterAction } : {}),
      ...(postActionFocusWindow !== undefined ? { postActionFocusWindow } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(groundingResult ? { groundingResult } : {}),
      ...(postActionHealth ? { postActionHealth } : {}),
      outsideTextTainted,
      ...(!ok && postActionHealth ? { error: postActionHealth.summary } : {}),
    };
  }
}

// ============================================================================
// Phase v7.2 Track 1: CoAct-1 Hybrid vs. Visual-Only Click-Reduction Telemetry
// ============================================================================

export interface CoActWorkflowStepSpec {
  readonly id: string;
  readonly request: CoActRoutingRequest;
  /** Number of GUI pointer/keyboard clicks required if solved in visual-only mode (default `2`). */
  readonly visualOnlyClicks: number;
  /** GUI clicks consumed when solved via Tier 2 `a11y_tree` (0 for semantic press, 1 for rect click). */
  readonly a11yGuiClicks?: number;
}

export interface CoActClickEfficiencyReport {
  readonly totalSteps: number;
  readonly visualOnlyTotalClicks: number;
  readonly coactHybridTotalClicks: number;
  readonly clickReductionRatio: number;
  readonly meetsThreeXReductionGate: boolean;
  readonly tierBreakdown: Readonly<Record<CoActExecutionTier, number>>;
  readonly perStep: readonly {
    readonly id: string;
    readonly selectedTier: CoActExecutionTier | null;
    readonly visualOnlyClicks: number;
    readonly coactGuiClicks: number;
  }[];
}

/**
 * Evaluates a multi-step desktop workflow through `selectCoActExecutionTier()` and compares
 * actual GUI clicks required under CoAct-1 hybrid routing (`code_cli -> semantic_api -> a11y_tree -> visual_grounding`)
 * against a visual-only baseline (`>= 3x` fewer GUI clicks).
 */
export function evaluateCoActClickReduction(
  steps: readonly CoActWorkflowStepSpec[],
): CoActClickEfficiencyReport {
  const tierBreakdown: Record<CoActExecutionTier, number> = {
    code_cli: 0,
    semantic_api: 0,
    a11y_tree: 0,
    visual_grounding: 0,
  };
  let visualOnlyTotalClicks = 0;
  let coactHybridTotalClicks = 0;
  const perStep: {
    id: string;
    selectedTier: CoActExecutionTier | null;
    visualOnlyClicks: number;
    coactGuiClicks: number;
  }[] = [];

  for (const step of steps) {
    const sel = selectCoActExecutionTier(step.request);
    const visClicks = Math.max(1, Math.round(step.visualOnlyClicks));
    visualOnlyTotalClicks += visClicks;

    let hybridClicks = 0;
    if (sel.allowed && sel.selectedTier) {
      tierBreakdown[sel.selectedTier] += 1;
      if (sel.selectedTier === "code_cli" || sel.selectedTier === "semantic_api") {
        hybridClicks = 0;
      } else if (sel.selectedTier === "a11y_tree") {
        hybridClicks = step.a11yGuiClicks ?? (step.request.supportsSemanticPress ? 0 : 1);
      } else {
        hybridClicks = 1;
      }
    }
    coactHybridTotalClicks += hybridClicks;
    perStep.push({
      id: step.id,
      selectedTier: sel.selectedTier,
      visualOnlyClicks: visClicks,
      coactGuiClicks: hybridClicks,
    });
  }

  const clickReductionRatio =
    coactHybridTotalClicks === 0
      ? visualOnlyTotalClicks > 0
        ? visualOnlyTotalClicks
        : 1
      : Number((visualOnlyTotalClicks / coactHybridTotalClicks).toFixed(2));

  return {
    totalSteps: steps.length,
    visualOnlyTotalClicks,
    coactHybridTotalClicks,
    clickReductionRatio,
    meetsThreeXReductionGate: clickReductionRatio >= 3,
    tierBreakdown,
    perStep,
  };
}
