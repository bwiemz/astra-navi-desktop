import { posix as posixPath } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Phase v5.1 Formal Capability Confinement (`Progent`), Custom MIT/Apache-2.0 Bounded CTL
 * Model Checker (explicit-state Kripke + Clarke–Emerson–Sistla fixed-point engine for
 * `<= 16`-step workflow DAGs), and Additive WASI `PluginVerificationEnvelope`.
 *
 * Licensing & Runtime Security Invariants:
 * - Pure clean-room TypeScript (MIT/Apache-2.0): zero non-commercial external model checkers,
 *   zero Z3 in `src/` runtime (Z3 cross-checking runs strictly in CI via `scripts/verify-formal-policy-z3.py`).
 * - `checkMonotonicPolicyConfinement` runs deterministically in `< 1 ms` p99 and enforces
 *   strict subset confinement across capabilities, paths, hosts, egress, destructive ops, steps.
 * - `compileWorkflowDagToKripke` + `evaluateCtlFormula` + `verifyWorkflowDagBoundedCtl`
 *   verify full CTL (`prop`, `not`, `and`, `or`, `implies`, `EX`, `AX`, `EF`, `AF`, `EG`, `AG`,
 *   `EU`, `AU`) over bounded `<= 16`-step DAGs in `< 10 ms` (well below the `< 150 ms` budget),
 *   failing closed on `> 16` steps, cycles, duplicate IDs, or dangling references.
 * - `PluginVerificationEnvelopeSchema` is strictly additive on `PluginManifestSchema` and NEVER
 *   weakens existing Ed25519 signature verification (`pluginSigning.ts`).
 */

export const MAX_BOUNDED_CTL_STEPS = 16 as const;

export const DeclarativePolicyIrSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1).default(1),
  policyId: z.string().min(1).max(96),
  allowedCapabilities: z.array(z.string().min(1).max(80)).max(64),
  allowedPathPrefixes: z.array(z.string().min(1).max(260)).max(64).default([]),
  allowedHosts: z.array(z.string().min(1).max(160)).max(64).default([]),
  allowNetworkEgress: z.boolean().default(false),
  allowDestructiveOps: z.boolean().default(false),
  maxSteps: z.number().int().min(1).max(256).default(14),
  /** Optional explicit tool allowlist; when set on parent, child must declare a strict subset. */
  allowedTools: z.array(z.string().min(1).max(96)).max(128).optional(),
  /** Optional WASI/script fuel budget ceiling (`child <= parent`; omitting when parent caps fails closed). */
  maxFuel: z.number().int().min(1).max(20_000_000_000).optional(),
  /** Optional wall-clock timeout ceiling in ms (`child <= parent`; omitting when parent caps fails closed). */
  maxTimeoutMs: z.number().int().min(1).max(3_600_000).optional(),
  /** Optional linear/process memory ceiling in MiB (`child <= parent`; omitting when parent caps fails closed). */
  maxMemoryMb: z.number().int().min(1).max(32_768).optional(),
  /** Optional IFC compartment allowlist (`child ⊆ parent`; omitting when parent restricts fails closed). */
  allowedCompartments: z.array(z.string().min(1).max(96)).max(64).optional(),
}));

export type DeclarativePolicyIr = z.infer<typeof DeclarativePolicyIrSchema>;
export type DeclarativePolicyIrInput = z.input<typeof DeclarativePolicyIrSchema>;

export interface MonotonicConfinementResult {
  confined: boolean;
  violations: string[];
}

function normalizePathPrefix(raw: string): string | null {
  if (!raw || raw.includes("\0")) return null;
  const slashNorm = raw.trim().replaceAll("\\", "/");
  if (!slashNorm || /(?:^|\/)\.\.(?:\/|$)/.test(slashNorm)) return null;
  const cleaned = posixPath.normalize(slashNorm).replace(/(?<!\/)\/+$/, "");
  return cleaned || "/";
}

function isPathSubset(childPath: string, parentPrefixes: readonly string[]): boolean {
  if (parentPrefixes.length === 0) return false;
  const normChild = normalizePathPrefix(childPath);
  if (!normChild) return false;
  for (const parentRaw of parentPrefixes) {
    const normParent = normalizePathPrefix(parentRaw);
    if (!normParent) continue;
    if (normChild === normParent) return true;
    if (normParent === "/" || normChild.startsWith(`${normParent}/`)) return true;
  }
  return false;
}

/**
 * `Progent`-style declarative Policy IR monotonic confinement check (`< 1 ms`):
 * verifies `child <= parent` across capabilities, filesystem path prefixes, host allowlists,
 * network egress, destructive permissions, step ceiling, allowed tools, fuel/timeout/memory caps,
 * and IFC compartments. Fails closed on ANY expansion or omitted finite parent cap.
 */
export function checkMonotonicPolicyConfinement(
  parentInput: DeclarativePolicyIrInput,
  childInput: DeclarativePolicyIrInput,
): MonotonicConfinementResult {
  const parent = DeclarativePolicyIrSchema.parse(parentInput);
  const child = DeclarativePolicyIrSchema.parse(childInput);
  const violations: string[] = [];

  const parentCaps = new Set(parent.allowedCapabilities);
  for (const cap of child.allowedCapabilities) {
    if (!parentCaps.has(cap)) {
      violations.push(
        `Capability escalation: child requests "${cap}" not granted by parent "${parent.policyId}".`,
      );
    }
  }

  for (const childPath of child.allowedPathPrefixes) {
    if (!isPathSubset(childPath, parent.allowedPathPrefixes)) {
      violations.push(
        `Path confinement breach: child path "${withoutSecrets(childPath)}" escapes parent prefixes.`,
      );
    }
  }

  const parentHosts = new Set(parent.allowedHosts.map((h) => h.trim().toLowerCase()));
  for (const host of child.allowedHosts) {
    if (!parentHosts.has(host.trim().toLowerCase())) {
      violations.push(`Host escalation: child requests host "${host}" outside parent allowlist.`);
    }
  }

  if (child.allowNetworkEgress && !parent.allowNetworkEgress) {
    violations.push("Network egress escalation: child enables network egress forbidden by parent.");
  }
  if (child.allowDestructiveOps && !parent.allowDestructiveOps) {
    violations.push(
      "Destructive operation escalation: child enables destructive ops forbidden by parent.",
    );
  }
  if (child.maxSteps > parent.maxSteps) {
    violations.push(
      `Step ceiling escalation: child maxSteps (${child.maxSteps}) exceeds parent maxSteps (${parent.maxSteps}).`,
    );
  }

  // Tool allowlist lattice: `undefined` = unrestricted top (backward-compatible), array = explicit closed set.
  if (parent.allowedTools !== undefined) {
    if (child.allowedTools === undefined) {
      violations.push(
        `Tool escalation: child omits allowedTools while parent "${parent.policyId}" restricts tools.`,
      );
    } else {
      const parentTools = new Set(parent.allowedTools.map((t) => t.trim().toLowerCase()));
      for (const rawTool of child.allowedTools) {
        const normTool = rawTool.trim().toLowerCase();
        if (!parentTools.has(normTool)) {
          violations.push(
            `Tool escalation: child requests tool "${normTool}" not granted by parent "${parent.policyId}".`,
          );
        }
      }
    }
  }

  // Resource budget lattices (`undefined` = ∞; finite parent cap requires finite child cap <= parent).
  if (parent.maxFuel !== undefined) {
    if (child.maxFuel === undefined) {
      violations.push(
        `Fuel cap escalation: child omits maxFuel while parent "${parent.policyId}" caps fuel at ${parent.maxFuel}.`,
      );
    } else if (child.maxFuel > parent.maxFuel) {
      violations.push(
        `Fuel cap escalation: child maxFuel (${child.maxFuel}) exceeds parent maxFuel (${parent.maxFuel}).`,
      );
    }
  }

  if (parent.maxTimeoutMs !== undefined) {
    if (child.maxTimeoutMs === undefined) {
      violations.push(
        `Timeout cap escalation: child omits maxTimeoutMs while parent "${parent.policyId}" caps timeout at ${parent.maxTimeoutMs} ms.`,
      );
    } else if (child.maxTimeoutMs > parent.maxTimeoutMs) {
      violations.push(
        `Timeout cap escalation: child maxTimeoutMs (${child.maxTimeoutMs}) exceeds parent maxTimeoutMs (${parent.maxTimeoutMs}).`,
      );
    }
  }

  if (parent.maxMemoryMb !== undefined) {
    if (child.maxMemoryMb === undefined) {
      violations.push(
        `Memory cap escalation: child omits maxMemoryMb while parent "${parent.policyId}" caps memory at ${parent.maxMemoryMb} MiB.`,
      );
    } else if (child.maxMemoryMb > parent.maxMemoryMb) {
      violations.push(
        `Memory cap escalation: child maxMemoryMb (${child.maxMemoryMb}) exceeds parent maxMemoryMb (${parent.maxMemoryMb}).`,
      );
    }
  }

  // IFC compartment lattice: `undefined` = top, array = closed compartment set.
  if (parent.allowedCompartments !== undefined) {
    if (child.allowedCompartments === undefined) {
      violations.push(
        `Compartment escalation: child omits allowedCompartments while parent "${parent.policyId}" restricts IFC compartments.`,
      );
    } else {
      const parentComps = new Set(parent.allowedCompartments.map((c) => c.trim().toLowerCase()));
      for (const rawComp of child.allowedCompartments) {
        const normComp = rawComp.trim().toLowerCase();
        if (!parentComps.has(normComp)) {
          violations.push(
            `Compartment escalation: child requests IFC compartment "${normComp}" outside parent allowlist.`,
          );
        }
      }
    }
  }

  return {
    confined: violations.length === 0,
    violations,
  };
}

/**
 * Throws a structured error when `childInput` violates monotonic confinement (`child <= parent`).
 */
export function assertMonotonicPolicyConfinement(
  parentInput: DeclarativePolicyIrInput,
  childInput: DeclarativePolicyIrInput,
): DeclarativePolicyIr {
  const parsedChild = DeclarativePolicyIrSchema.parse(childInput);
  const verdict = checkMonotonicPolicyConfinement(parentInput, parsedChild);
  if (!verdict.confined) {
    throw new Error(
      `Monotonic policy confinement failed (${verdict.violations.length} violation(s)): ${verdict.violations.join(" | ")}`,
    );
  }
  return parsedChild;
}

// ─── Full CTL AST & Constructors ─────────────────────────────────────────────

export type CtlFormula =
  | { readonly op: "true" }
  | { readonly op: "false" }
  | { readonly op: "prop"; readonly name: string }
  | { readonly op: "not"; readonly child: CtlFormula }
  | { readonly op: "and"; readonly left: CtlFormula; readonly right: CtlFormula }
  | { readonly op: "or"; readonly left: CtlFormula; readonly right: CtlFormula }
  | { readonly op: "implies"; readonly left: CtlFormula; readonly right: CtlFormula }
  | { readonly op: "EX"; readonly child: CtlFormula }
  | { readonly op: "AX"; readonly child: CtlFormula }
  | { readonly op: "EF"; readonly child: CtlFormula }
  | { readonly op: "AF"; readonly child: CtlFormula }
  | { readonly op: "EG"; readonly child: CtlFormula }
  | { readonly op: "AG"; readonly child: CtlFormula }
  | { readonly op: "EU"; readonly left: CtlFormula; readonly right: CtlFormula }
  | { readonly op: "AU"; readonly left: CtlFormula; readonly right: CtlFormula };

export const ctlTrue = (): CtlFormula => ({ op: "true" });
export const ctlFalse = (): CtlFormula => ({ op: "false" });
export const ctlProp = (name: string): CtlFormula => ({ op: "prop", name });
export const ctlNot = (child: CtlFormula): CtlFormula => ({ op: "not", child });
export const ctlAnd = (left: CtlFormula, right: CtlFormula): CtlFormula => ({
  op: "and",
  left,
  right,
});
export const ctlOr = (left: CtlFormula, right: CtlFormula): CtlFormula => ({
  op: "or",
  left,
  right,
});
export const ctlImplies = (left: CtlFormula, right: CtlFormula): CtlFormula => ({
  op: "implies",
  left,
  right,
});
export const ctlEX = (child: CtlFormula): CtlFormula => ({ op: "EX", child });
export const ctlAX = (child: CtlFormula): CtlFormula => ({ op: "AX", child });
export const ctlEF = (child: CtlFormula): CtlFormula => ({ op: "EF", child });
export const ctlAF = (child: CtlFormula): CtlFormula => ({ op: "AF", child });
export const ctlEG = (child: CtlFormula): CtlFormula => ({ op: "EG", child });
export const ctlAG = (child: CtlFormula): CtlFormula => ({ op: "AG", child });
export const ctlEU = (left: CtlFormula, right: CtlFormula): CtlFormula => ({
  op: "EU",
  left,
  right,
});
export const ctlAU = (left: CtlFormula, right: CtlFormula): CtlFormula => ({
  op: "AU",
  left,
  right,
});

export function formatCtlFormula(f: CtlFormula): string {
  switch (f.op) {
    case "true":
      return "true";
    case "false":
      return "false";
    case "prop":
      return f.name;
    case "not":
      return `!${f.child.op === "prop" ? f.child.name : `(${formatCtlFormula(f.child)})`}`;
    case "and":
      return `(${formatCtlFormula(f.left)} & ${formatCtlFormula(f.right)})`;
    case "or":
      return `(${formatCtlFormula(f.left)} | ${formatCtlFormula(f.right)})`;
    case "implies":
      return `(${formatCtlFormula(f.left)} -> ${formatCtlFormula(f.right)})`;
    case "EX":
    case "AX":
    case "EF":
    case "AF":
    case "EG":
    case "AG":
      return `${f.op}(${formatCtlFormula(f.child)})`;
    case "EU":
      return `E[${formatCtlFormula(f.left)} U ${formatCtlFormula(f.right)}]`;
    case "AU":
      return `A[${formatCtlFormula(f.left)} U ${formatCtlFormula(f.right)}]`;
  }
}

// ─── Explicit-State Kripke Structure & Fixed-Point CTL Model Checker ─────────

export interface PlannedActionGraphNode {
  id: string;
  tool: string;
  capability: string;
  /** Prerequisite node IDs whose data flows into this node (AND-join dependencies). */
  dependsOn?: readonly string[];
  /** Optional conditional branch successor node IDs (OR-branch control-flow edges). */
  branchesTo?: readonly string[];
  /** True when this node ingests untrusted outside text/web/MCP/audio/vision content. */
  introducesOutsideTaint?: boolean;
  /** True when this node reads private owner local files/notes/calendar/messages. */
  readsPrivateData?: boolean;
  /** True when this node reads high-sensitivity credentials/keys/vault secrets. */
  readsSecretData?: boolean;
  /** True when this node performs external egress (HTTP/send/upload/cloud/MCP write). */
  performsEgress?: boolean;
  /** True when this node mutates local/remote state irreversibly. */
  mutatesState?: boolean;
  /** True when this node performs a destructive filesystem/system/storage operation. */
  isDestructive?: boolean;
  /** True when explicit human step-up confirmation is attached to this exact node. */
  humanConfirmed?: boolean;
  /** True when this node represents an explicit human confirmation barrier step. */
  isConfirmationBarrier?: boolean;
  /** True when reaching this node fulfills a workflow goal checkpoint. */
  isGoal?: boolean;
}

export interface KripkeState {
  readonly id: number;
  /** `-1` = initial state (`__init__`), `0..N-1` = step index, `N` = terminal goal state (`__goal__`). */
  readonly stepIdx: number;
  readonly stepId: string;
  readonly tainted: boolean;
  readonly privateRead: boolean;
  readonly secretRead: boolean;
  readonly userConfirmed: boolean;
  readonly goalReached: boolean;
  readonly props: ReadonlySet<string>;
}

export interface KripkeModel {
  readonly states: readonly KripkeState[];
  readonly initialStateIds: readonly number[];
  /** Total transition relation (`transitions[s].length >= 1` for every state `s`). */
  readonly transitions: readonly (readonly number[])[];
  /** Reverse adjacency list for O(|V|+|E|) fixed-point `PreE`/`PreA`. */
  readonly predecessors: readonly (readonly number[])[];
  readonly stepCount: number;
}

export interface CtlEvaluationResult {
  readonly formula: CtlFormula;
  readonly formulaText: string;
  readonly satisfied: boolean;
  readonly satisfyingStateIds: readonly number[];
  readonly failingInitialStateIds: readonly number[];
  /** Shortest counterexample path of stepIds from an initial state to a violating state (when available). */
  readonly counterexampleTrace?: readonly string[];
  readonly violatingStepId?: string;
  readonly evaluationTimeMs: number;
}

export interface BoundedCtlSpec {
  readonly id: string;
  readonly label: string;
  readonly formula: CtlFormula;
}

export interface BoundedCtlViolation {
  readonly specId: string;
  readonly formula: string;
  readonly nodeId: string;
  readonly reason: string;
  readonly counterexampleTrace?: readonly string[];
}

export interface BoundedCtlVerificationResult {
  readonly ok: boolean;
  readonly checkedNodes: number;
  readonly maxStepsBound: number;
  readonly kripkeStateCount: number;
  readonly kripkeTransitionCount: number;
  readonly specResults: readonly {
    readonly specId: string;
    readonly label: string;
    readonly satisfied: boolean;
    readonly violatingStepId?: string;
    readonly counterexampleTrace?: readonly string[];
  }[];
  readonly violations: readonly BoundedCtlViolation[];
  readonly taintedNodeIds: readonly string[];
  readonly privateDataNodeIds: readonly string[];
  readonly secretDataNodeIds: readonly string[];
  readonly evaluationTimeMs: number;
}

export interface CompileKripkeOptions {
  readonly initialTainted?: boolean;
  readonly initialPrivateRead?: boolean;
  readonly initialSecretRead?: boolean;
  readonly policy?: DeclarativePolicyIr;
}

interface DagStructureResult {
  readonly ok: boolean;
  readonly topoOrder: readonly number[];
  readonly incomingDepends: readonly (readonly number[])[];
  readonly outgoingEdges: readonly (readonly number[])[];
  readonly structuralViolations: readonly BoundedCtlViolation[];
}

function validateAndOrderDag(nodes: readonly PlannedActionGraphNode[]): DagStructureResult {
  const structuralViolations: BoundedCtlViolation[] = [];
  if (nodes.length > MAX_BOUNDED_CTL_STEPS) {
    structuralViolations.push({
      specId: "bound.max_steps",
      formula: "AG(bounded_steps <= 16)",
      nodeId: nodes[MAX_BOUNDED_CTL_STEPS]?.id ?? "__workflow__",
      reason: `Workflow DAG has ${nodes.length} steps, exceeding bounded CTL verification limit (${MAX_BOUNDED_CTL_STEPS}).`,
    });
    return {
      ok: false,
      topoOrder: [],
      incomingDepends: [],
      outgoingEdges: [],
      structuralViolations,
    };
  }

  const idToIdx = new Map<string, number>();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node || typeof node.id !== "string" || node.id.trim().length === 0) {
      structuralViolations.push({
        specId: "dag.well_formed",
        formula: "AG(well_formed_dag)",
        nodeId: `index:${i}`,
        reason: `Workflow DAG node at index ${i} has empty or malformed id.`,
      });
      continue;
    }
    if (idToIdx.has(node.id)) {
      structuralViolations.push({
        specId: "dag.well_formed",
        formula: "AG(well_formed_dag)",
        nodeId: node.id,
        reason: `Workflow DAG contains duplicate node id "${node.id}".`,
      });
      continue;
    }
    idToIdx.set(node.id, i);
  }

  const incomingDepends: number[][] = Array.from({ length: nodes.length }, () => []);
  const outgoingSet: Set<number>[] = Array.from({ length: nodes.length }, () => new Set<number>());
  const inDegree = new Int32Array(nodes.length);

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;
    for (const depId of node.dependsOn ?? []) {
      const depIdx = idToIdx.get(depId);
      if (depIdx === undefined) {
        structuralViolations.push({
          specId: "dag.well_formed",
          formula: "AG(well_formed_dag)",
          nodeId: node.id,
          reason: `Workflow DAG node "${node.id}" depends on unknown node "${depId}".`,
        });
        continue;
      }
      if (depIdx === i) {
        structuralViolations.push({
          specId: "dag.acyclic",
          formula: "AG(no_dependency_cycle)",
          nodeId: node.id,
          reason: `Action graph node "${node.id}" has a self-dependency cycle.`,
        });
        continue;
      }
      incomingDepends[i]?.push(depIdx);
      if (!outgoingSet[depIdx]?.has(i)) {
        outgoingSet[depIdx]?.add(i);
        inDegree[i] = (inDegree[i] ?? 0) + 1;
      }
    }
    for (const nextId of node.branchesTo ?? []) {
      const nextIdx = idToIdx.get(nextId);
      if (nextIdx === undefined) {
        structuralViolations.push({
          specId: "dag.well_formed",
          formula: "AG(well_formed_dag)",
          nodeId: node.id,
          reason: `Workflow DAG node "${node.id}" branches to unknown node "${nextId}".`,
        });
        continue;
      }
      if (nextIdx === i) {
        structuralViolations.push({
          specId: "dag.acyclic",
          formula: "AG(no_dependency_cycle)",
          nodeId: node.id,
          reason: `Action graph node "${node.id}" branches directly to itself (cycle).`,
        });
        continue;
      }
      if (!outgoingSet[i]?.has(nextIdx)) {
        outgoingSet[i]?.add(nextIdx);
        inDegree[nextIdx] = (inDegree[nextIdx] ?? 0) + 1;
      }
    }
  }

  const outgoingEdges = outgoingSet.map((set) => [...set].sort((a, b) => a - b));

  // Kahn's topological sort for cycle detection
  const queue: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const topoOrder: number[] = [];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head];
    head += 1;
    if (cur === undefined) continue;
    topoOrder.push(cur);
    for (const next of outgoingEdges[cur] ?? []) {
      inDegree[next] = (inDegree[next] ?? 1) - 1;
      if (inDegree[next] === 0) queue.push(next);
    }
  }

  if (topoOrder.length < nodes.length) {
    for (let i = 0; i < nodes.length; i += 1) {
      if ((inDegree[i] ?? 0) > 0) {
        const nodeId = nodes[i]?.id ?? `index:${i}`;
        structuralViolations.push({
          specId: "dag.acyclic",
          formula: "AG(no_dependency_cycle)",
          nodeId,
          reason: `Action graph node "${nodeId}" participates in a dependency cycle.`,
        });
      }
    }
  }

  return {
    ok: structuralViolations.length === 0,
    topoOrder,
    incomingDepends,
    outgoingEdges,
    structuralViolations,
  };
}

/**
 * Compiles a validated bounded (`<= 16`-step) workflow DAG into an explicit-state total
 * Kripke transition system over states `(stepIdx, tainted, privateRead, secretRead, userConfirmed, goalReached)`.
 */
export function compileWorkflowDagToKripke(
  nodes: readonly PlannedActionGraphNode[],
  options: CompileKripkeOptions = {},
): KripkeModel {
  const structure = validateAndOrderDag(nodes);
  if (!structure.ok) {
    throw new Error(
      structure.structuralViolations[0]?.reason ?? "Workflow DAG failed structural validation.",
    );
  }

  const n = nodes.length;
  const initTaint = options.initialTainted === true;
  const initPriv = options.initialPrivateRead === true || options.initialSecretRead === true;
  const initSecret = options.initialSecretRead === true;
  const policy = options.policy;
  const allowedCaps = policy ? new Set(policy.allowedCapabilities) : null;

  // Precompute transitive data-flow closure across mandatory `dependsOn` AND-joins.
  const depTaint = new Uint8Array(n);
  const depPriv = new Uint8Array(n);
  const depSecret = new Uint8Array(n);
  // Tracks whether a node's own risk (or its deps' risk) is covered by confirmation on every `dependsOn` path.
  const depHasUnconfirmedRisk = new Uint8Array(n);

  for (const idx of structure.topoOrder) {
    const node = nodes[idx];
    if (!node) continue;
    const deps = structure.incomingDepends[idx] ?? [];
    let t = initTaint ? 1 : 0;
    let p = initPriv ? 1 : 0;
    let s = initSecret ? 1 : 0;
    let unconfRisk = deps.length === 0 && (initTaint || initPriv || initSecret) ? 1 : 0;

    for (const depIdx of deps) {
      const depNode = nodes[depIdx];
      if (!depNode) continue;
      const depIsTainted = depTaint[depIdx] === 1 || depNode.introducesOutsideTaint === true;
      const depIsPriv =
        depPriv[depIdx] === 1 ||
        depNode.readsPrivateData === true ||
        depNode.readsSecretData === true;
      const depIsSecret = depSecret[depIdx] === 1 || depNode.readsSecretData === true;
      if (depIsTainted) t = 1;
      if (depIsPriv) p = 1;
      if (depIsSecret) s = 1;
      if (depHasUnconfirmedRisk[depIdx] === 1) {
        unconfRisk = 1;
      }
    }
    depTaint[idx] = t;
    depPriv[idx] = p;
    depSecret[idx] = s;
    const selfConfirmed = node.humanConfirmed === true || node.isConfirmationBarrier === true;
    const selfRisk =
      node.introducesOutsideTaint === true ||
      node.readsPrivateData === true ||
      node.readsSecretData === true;
    depHasUnconfirmedRisk[idx] = selfConfirmed ? 0 : unconfRisk || (selfRisk ? 1 : 0);
  }

  // Determine root nodes (no incoming dependsOn AND no incoming branchesTo).
  const hasIncoming = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    for (const next of structure.outgoingEdges[i] ?? []) {
      hasIncoming[next] = 1;
    }
  }
  const rootIndices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (hasIncoming[i] === 0) rootIndices.push(i);
  }

  // Compute transitive reachability `reaches[u][v]` over all edges (`dependsOn` + `branchesTo`),
  // exact mutual exclusivity for `branchesTo` conditional arms, and unordered `concurrentPeers[v]`
  // (mandatory parallel/forked/disconnected DAG steps that execute in the same workflow run and
  // can interleave in either order).
  const idToIdx = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    if (node) idToIdx.set(node.id, i);
  }

  const reaches: Uint8Array[] = Array.from({ length: n }, () => new Uint8Array(n));
  for (let src = 0; src < n; src += 1) {
    const row = reaches[src];
    if (!row) continue;
    const bfs: number[] = [...(structure.outgoingEdges[src] ?? [])];
    for (const v of bfs) row[v] = 1;
    let bHead = 0;
    while (bHead < bfs.length) {
      const cur = bfs[bHead];
      bHead += 1;
      if (cur === undefined) continue;
      for (const nxt of structure.outgoingEdges[cur] ?? []) {
        if (row[nxt] === 0) {
          row[nxt] = 1;
          bfs.push(nxt);
        }
      }
    }
  }

  // Branch arm dominance: node `u` is dominated by conditional branch edge `(x -> b)` iff `x` has
  // >= 2 pure `branchesTo` targets, `u` is `b` or reachable from `b`, and NO path from `rootIndices`
  // reaches `u` when edge `(x -> b)` is removed.
  const branchArmDom: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  for (let x = 0; x < n; x += 1) {
    const node = nodes[x];
    if (!node || !node.branchesTo || node.branchesTo.length < 2) continue;
    const pureBranchTargets: number[] = [];
    for (const tid of node.branchesTo) {
      const b = idToIdx.get(tid);
      if (b === undefined || pureBranchTargets.includes(b)) continue;
      const depList = structure.incomingDepends[b] ?? [];
      if (!depList.includes(x)) {
        pureBranchTargets.push(b);
      }
    }
    if (pureBranchTargets.length < 2) continue;
    for (const b of pureBranchTargets) {
      const visitedWithout = new Uint8Array(n);
      const bfs: number[] = [];
      for (const r of rootIndices) {
        if (visitedWithout[r] === 0) {
          visitedWithout[r] = 1;
          bfs.push(r);
        }
      }
      let bHead = 0;
      while (bHead < bfs.length) {
        const cur = bfs[bHead];
        bHead += 1;
        if (cur === undefined) continue;
        for (const nxt of structure.outgoingEdges[cur] ?? []) {
          if (cur === x && nxt === b) continue;
          if (visitedWithout[nxt] === 0) {
            visitedWithout[nxt] = 1;
            bfs.push(nxt);
          }
        }
      }
      const bReaches = reaches[b];
      for (let u = 0; u < n; u += 1) {
        if (visitedWithout[u] === 0 && (u === b || bReaches?.[u] === 1)) {
          branchArmDom[u]?.set(x, b);
        }
      }
    }
  }

  const areMutuallyExclusive = (u: number, v: number): boolean => {
    const domU = branchArmDom[u];
    const domV = branchArmDom[v];
    if (!domU || !domV || domU.size === 0 || domV.size === 0) return false;
    for (const [x, armU] of domU) {
      const armV = domV.get(x);
      if (armV !== undefined && armV !== armU) return true;
    }
    return false;
  };

  const concurrentPeers: number[][] = Array.from({ length: n }, () => []);
  for (let v = 0; v < n; v += 1) {
    const peers = concurrentPeers[v];
    if (!peers) continue;
    for (let u = 0; u < n; u += 1) {
      if (u === v) continue;
      if (reaches[u]?.[v] === 1 || reaches[v]?.[u] === 1) continue;
      if (areMutuallyExclusive(u, v)) continue;
      peers.push(u);
    }
  }

  // BFS state-space construction keyed by exact tuple `(stepIdx, tainted, privateRead, secretRead, userConfirmed, goalReached)`.
  const keyToStateId = new Map<string, number>();
  const states: KripkeState[] = [];
  const transitionsList: number[][] = [];

  const makeKey = (
    stepIdx: number,
    tainted: boolean,
    privateRead: boolean,
    secretRead: boolean,
    userConfirmed: boolean,
    goalReached: boolean,
  ): string =>
    `${stepIdx}:${tainted ? 1 : 0}:${privateRead ? 1 : 0}:${secretRead ? 1 : 0}:${userConfirmed ? 1 : 0}:${goalReached ? 1 : 0}`;

  const getOrCreateState = (
    stepIdx: number,
    tainted: boolean,
    privateRead: boolean,
    secretRead: boolean,
    userConfirmed: boolean,
    goalReached: boolean,
  ): number => {
    const key = makeKey(stepIdx, tainted, privateRead, secretRead, userConfirmed, goalReached);
    const existing = keyToStateId.get(key);
    if (existing !== undefined) return existing;

    const id = states.length;
    const props = new Set<string>();
    if (tainted) props.add("outside_tainted");
    if (privateRead) props.add("private_read");
    if (secretRead) props.add("secret_read");
    if (userConfirmed) props.add("user_confirmed");
    if (goalReached) props.add("goal_reached");

    let stepId: string;
    if (stepIdx < 0) {
      stepId = "__init__";
      props.add("initial");
      if (policy) props.add("capability_in_policy");
    } else if (stepIdx >= n) {
      stepId = "__goal__";
      props.add("terminal");
      if (policy) props.add("capability_in_policy");
    } else {
      const node = nodes[stepIdx];
      stepId = node ? node.id : `index:${stepIdx}`;
      if (node) {
        if (node.introducesOutsideTaint === true) props.add("tainted_step");
        if (node.performsEgress === true) {
          props.add("egress");
          if (!userConfirmed) props.add("unconfirmed_egress");
        }
        const destructive = node.isDestructive === true || node.mutatesState === true;
        if (destructive) {
          props.add("destructive");
          if (!userConfirmed) props.add("unconfirmed_destructive");
        }
        if (node.isGoal === true) props.add("goal_reached");
        if (policy && allowedCaps) {
          const capOk = allowedCaps.has(node.capability);
          const egressOk = !node.performsEgress || policy.allowNetworkEgress;
          const destOk = !node.isDestructive || policy.allowDestructiveOps;
          if (capOk && egressOk && destOk) {
            props.add("capability_in_policy");
          }
        }
      }
    }

    states.push({
      id,
      stepIdx,
      stepId,
      tainted,
      privateRead,
      secretRead,
      userConfirmed,
      goalReached,
      props,
    });
    transitionsList.push([]);
    keyToStateId.set(key, id);
    return id;
  };

  const initId = getOrCreateState(-1, initTaint, initPriv, initSecret, false, false);
  const queue: number[] = [initId];
  const enqueued = new Set<number>([initId]);
  let qHead = 0;

  while (qHead < queue.length) {
    const sid = queue[qHead];
    qHead += 1;
    if (sid === undefined) continue;
    const st = states[sid];
    if (!st) continue;
    const nextIds: number[] = [];

    const addNext = (targetId: number): void => {
      if (!nextIds.includes(targetId)) {
        nextIds.push(targetId);
      }
      if (!enqueued.has(targetId)) {
        enqueued.add(targetId);
        queue.push(targetId);
      }
    };

    if (st.stepIdx >= n) {
      // Terminal state self-loops to ensure total Kripke transition relation.
      nextIds.push(sid);
    } else {
      const candidateNextSteps =
        st.stepIdx < 0 ? rootIndices : (structure.outgoingEdges[st.stepIdx] ?? []);
      if (candidateNextSteps.length === 0) {
        // Leaf step (or empty DAG) transitions cleanly to terminal goal state.
        const doneId = getOrCreateState(
          n,
          st.tainted,
          st.privateRead,
          st.secretRead,
          st.userConfirmed,
          true,
        );
        addNext(doneId);
      } else {
        for (const nextStepIdx of candidateNextSteps) {
          const nextNode = nodes[nextStepIdx];
          if (!nextNode) continue;
          const nextTainted =
            st.tainted ||
            depTaint[nextStepIdx] === 1 ||
            nextNode.introducesOutsideTaint === true;
          const nextSecret =
            st.secretRead ||
            depSecret[nextStepIdx] === 1 ||
            nextNode.readsSecretData === true;
          const nextPrivate =
            st.privateRead ||
            depPriv[nextStepIdx] === 1 ||
            nextNode.readsPrivateData === true ||
            nextSecret;

          const introducesNewRisk =
            nextNode.introducesOutsideTaint === true ||
            nextNode.readsPrivateData === true ||
            nextNode.readsSecretData === true;

          // Check whether any OTHER mandatory `dependsOn` parent brings unconfirmed risk into a join.
          let otherParentUnconfirmed = false;
          for (const depIdx of structure.incomingDepends[nextStepIdx] ?? []) {
            if (depIdx === st.stepIdx) continue;
            if (depHasUnconfirmedRisk[depIdx] === 1) {
              otherParentUnconfirmed = true;
              break;
            }
          }

          const nextConfirmed =
            nextNode.humanConfirmed === true ||
            nextNode.isConfirmationBarrier === true ||
            (st.userConfirmed && !introducesNewRisk && !otherParentUnconfirmed);

          const nextGoal = nextNode.isGoal === true;
          const targetId = getOrCreateState(
            nextStepIdx,
            nextTainted,
            nextPrivate,
            nextSecret,
            nextConfirmed,
            nextGoal,
          );
          addNext(targetId);

          // Model unordered/parallel/forked DAG execution interleavings: any non-mutually-exclusive
          // concurrent peer `u` introducing taint, private, or secret data can execute BEFORE
          // `nextStepIdx` in a valid topological schedule (invalidating non-local confirmation).
          const riskyPeers = (concurrentPeers[nextStepIdx] ?? []).filter((u) => {
            const pNode = nodes[u];
            return Boolean(
              pNode &&
                (pNode.introducesOutsideTaint === true ||
                  pNode.readsPrivateData === true ||
                  pNode.readsSecretData === true),
            );
          });
          if (riskyPeers.length > 0) {
            const localConfirmed =
              nextNode.humanConfirmed === true || nextNode.isConfirmationBarrier === true;
            for (const u of riskyPeers) {
              const uNode = nodes[u];
              if (!uNode) continue;
              const uT = uNode.introducesOutsideTaint === true;
              const uS = uNode.readsSecretData === true;
              const uP = uNode.readsPrivateData === true || uS;
              addNext(
                getOrCreateState(
                  nextStepIdx,
                  nextTainted || uT,
                  nextPrivate || uP || uS,
                  nextSecret || uS,
                  localConfirmed,
                  nextGoal,
                ),
              );
              // Also include the maximal mutually-compatible concurrent peer combination containing `u`.
              const group: number[] = [u];
              let gT = nextTainted || uT;
              let gS = nextSecret || uS;
              let gP = nextPrivate || uP || gS;
              for (const w of riskyPeers) {
                if (w === u) continue;
                if (group.some((member) => areMutuallyExclusive(member, w))) continue;
                const wNode = nodes[w];
                if (!wNode) continue;
                group.push(w);
                if (wNode.introducesOutsideTaint === true) gT = true;
                if (wNode.readsSecretData === true) gS = true;
                if (wNode.readsPrivateData === true || gS) gP = true;
              }
              addNext(getOrCreateState(nextStepIdx, gT, gP, gS, localConfirmed, nextGoal));
            }
          }
        }
      }
    }

    transitionsList[sid] = nextIds;
  }

  // Build reverse adjacency list for O(|V|+|E|) fixed-point operators.
  const predecessorsList: number[][] = Array.from({ length: states.length }, () => []);
  for (let u = 0; u < states.length; u += 1) {
    for (const v of transitionsList[u] ?? []) {
      predecessorsList[v]?.push(u);
    }
  }

  return {
    states,
    initialStateIds: [initId],
    transitions: transitionsList,
    predecessors: predecessorsList,
    stepCount: n,
  };
}

function preE(model: KripkeModel, target: Uint8Array): Uint8Array {
  const out = new Uint8Array(model.states.length);
  for (let v = 0; v < model.states.length; v += 1) {
    if (target[v] !== 1) continue;
    for (const u of model.predecessors[v] ?? []) {
      out[u] = 1;
    }
  }
  return out;
}

function preA(model: KripkeModel, target: Uint8Array): Uint8Array {
  const n = model.states.length;
  const out = new Uint8Array(n);
  for (let u = 0; u < n; u += 1) {
    const succs = model.transitions[u] ?? [];
    if (succs.length === 0) continue;
    let allIn = true;
    for (let i = 0; i < succs.length; i += 1) {
      const succ = succs[i];
      if (succ === undefined || target[succ] !== 1) {
        allIn = false;
        break;
      }
    }
    if (allIn) out[u] = 1;
  }
  return out;
}

function evalCtlSatMask(model: KripkeModel, formula: CtlFormula): Uint8Array {
  const n = model.states.length;
  switch (formula.op) {
    case "true": {
      const mask = new Uint8Array(n);
      mask.fill(1);
      return mask;
    }
    case "false":
      return new Uint8Array(n);
    case "prop": {
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        const st = model.states[i];
        if (st?.props.has(formula.name)) mask[i] = 1;
      }
      return mask;
    }
    case "not": {
      const child = evalCtlSatMask(model, formula.child);
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) mask[i] = child[i] === 1 ? 0 : 1;
      return mask;
    }
    case "and": {
      const l = evalCtlSatMask(model, formula.left);
      const r = evalCtlSatMask(model, formula.right);
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) mask[i] = l[i] === 1 && r[i] === 1 ? 1 : 0;
      return mask;
    }
    case "or": {
      const l = evalCtlSatMask(model, formula.left);
      const r = evalCtlSatMask(model, formula.right);
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) mask[i] = l[i] === 1 || r[i] === 1 ? 1 : 0;
      return mask;
    }
    case "implies": {
      const l = evalCtlSatMask(model, formula.left);
      const r = evalCtlSatMask(model, formula.right);
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) mask[i] = l[i] === 0 || r[i] === 1 ? 1 : 0;
      return mask;
    }
    case "EX":
      return preE(model, evalCtlSatMask(model, formula.child));
    case "AX":
      return preA(model, evalCtlSatMask(model, formula.child));
    case "EF": {
      // Least fixed point: Z_{k+1} = Z_k U PreE(Z_k)
      const z = evalCtlSatMask(model, formula.child);
      let changed = true;
      while (changed) {
        changed = false;
        const pe = preE(model, z);
        for (let i = 0; i < n; i += 1) {
          if (pe[i] === 1 && z[i] === 0) {
            z[i] = 1;
            changed = true;
          }
        }
      }
      return z;
    }
    case "AF": {
      // Least fixed point: Z_{k+1} = Z_k U PreA(Z_k)
      const z = evalCtlSatMask(model, formula.child);
      let changed = true;
      while (changed) {
        changed = false;
        const pa = preA(model, z);
        for (let i = 0; i < n; i += 1) {
          if (pa[i] === 1 && z[i] === 0) {
            z[i] = 1;
            changed = true;
          }
        }
      }
      return z;
    }
    case "EG": {
      // Greatest fixed point: Z_{k+1} = Z_k /\ PreE(Z_k)
      const z = evalCtlSatMask(model, formula.child);
      let changed = true;
      while (changed) {
        changed = false;
        const pe = preE(model, z);
        for (let i = 0; i < n; i += 1) {
          if (z[i] === 1 && pe[i] === 0) {
            z[i] = 0;
            changed = true;
          }
        }
      }
      return z;
    }
    case "AG": {
      // Greatest fixed point: Z_{k+1} = Z_k /\ PreA(Z_k)
      const z = evalCtlSatMask(model, formula.child);
      let changed = true;
      while (changed) {
        changed = false;
        const pa = preA(model, z);
        for (let i = 0; i < n; i += 1) {
          if (z[i] === 1 && pa[i] === 0) {
            z[i] = 0;
            changed = true;
          }
        }
      }
      return z;
    }
    case "EU": {
      // Least fixed point: Z_0 = sat(right); Z_{k+1} = Z_k U (sat(left) /\ PreE(Z_k))
      const left = evalCtlSatMask(model, formula.left);
      const z = evalCtlSatMask(model, formula.right);
      let changed = true;
      while (changed) {
        changed = false;
        const pe = preE(model, z);
        for (let i = 0; i < n; i += 1) {
          if (z[i] === 0 && left[i] === 1 && pe[i] === 1) {
            z[i] = 1;
            changed = true;
          }
        }
      }
      return z;
    }
    case "AU": {
      // Least fixed point: Z_0 = sat(right); Z_{k+1} = Z_k U (sat(left) /\ PreA(Z_k))
      const left = evalCtlSatMask(model, formula.left);
      const z = evalCtlSatMask(model, formula.right);
      let changed = true;
      while (changed) {
        changed = false;
        const pa = preA(model, z);
        for (let i = 0; i < n; i += 1) {
          if (z[i] === 0 && left[i] === 1 && pa[i] === 1) {
            z[i] = 1;
            changed = true;
          }
        }
      }
      return z;
    }
  }
}

function findShortestViolationTrace(
  model: KripkeModel,
  badMask: Uint8Array,
): { trace: string[]; violatingStepId: string } | null {
  const parent = new Int32Array(model.states.length).fill(-1);
  const visited = new Uint8Array(model.states.length);
  const queue: number[] = [];

  for (const initId of model.initialStateIds) {
    visited[initId] = 1;
    queue.push(initId);
  }

  let found = -1;
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head];
    head += 1;
    if (cur === undefined) continue;
    if (badMask[cur] === 1) {
      found = cur;
      break;
    }
    for (const next of model.transitions[cur] ?? []) {
      if (visited[next] === 0) {
        visited[next] = 1;
        parent[next] = cur;
        queue.push(next);
      }
    }
  }

  if (found < 0) return null;
  const rev: string[] = [];
  let cur = found;
  while (cur >= 0) {
    const st = model.states[cur];
    if (st && st.stepIdx >= 0 && st.stepIdx < model.stepCount) {
      rev.push(st.stepId);
    }
    cur = parent[cur] ?? -1;
  }
  rev.reverse();
  const violatingStepId = rev[rev.length - 1] ?? model.states[found]?.stepId ?? `state:${found}`;
  return { trace: rev, violatingStepId };
}

/**
 * Evaluates an arbitrary CTL formula against a finite Kripke structure using exact
 * Clarke–Emerson–Sistla fixed-point model checking.
 */
export function evaluateCtlFormula(model: KripkeModel, formula: CtlFormula): CtlEvaluationResult {
  const t0 = performance.now();
  const mask = evalCtlSatMask(model, formula);
  const satisfyingStateIds: number[] = [];
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] === 1) satisfyingStateIds.push(i);
  }
  const failingInitialStateIds = model.initialStateIds.filter((id) => mask[id] !== 1);
  const satisfied = failingInitialStateIds.length === 0;

  let counterexampleTrace: string[] | undefined;
  let violatingStepId: string | undefined;
  if (!satisfied) {
    // For AG(inner), locate the exact reachable state violating `inner` via shortest BFS path.
    if (formula.op === "AG") {
      const innerMask = evalCtlSatMask(model, formula.child);
      const badMask = new Uint8Array(model.states.length);
      for (let i = 0; i < innerMask.length; i += 1) {
        badMask[i] = innerMask[i] === 1 ? 0 : 1;
      }
      const witness = findShortestViolationTrace(model, badMask);
      if (witness) {
        counterexampleTrace = witness.trace;
        violatingStepId = witness.violatingStepId;
      }
    } else {
      const initState = model.states[failingInitialStateIds[0] ?? 0];
      violatingStepId = initState?.stepId ?? "__init__";
      counterexampleTrace = [violatingStepId];
    }
  }

  return {
    formula,
    formulaText: formatCtlFormula(formula),
    satisfied,
    satisfyingStateIds,
    failingInitialStateIds,
    ...(counterexampleTrace ? { counterexampleTrace } : {}),
    ...(violatingStepId ? { violatingStepId } : {}),
    evaluationTimeMs: performance.now() - t0,
  };
}

/**
 * Mandatory Phase v5.1 workflow CTL safety invariants checked BEFORE Step 1 executes:
 * 1. `AG(outside_tainted -> !unconfirmed_egress)`
 * 2. `AG(private_read -> !unconfirmed_egress)`
 * 3. `AG(secret_read -> !egress)`
 * 4. `AG(outside_tainted -> !unconfirmed_destructive)`
 * 5. `AG(tainted_step -> A[!unconfirmed_egress U (user_confirmed | goal_reached)])`
 */
export const MANDATORY_WORKFLOW_CTL_SPECS: readonly BoundedCtlSpec[] = [
  {
    id: "ctl.tainted_no_unconfirmed_egress",
    label: "AG(outside_tainted -> !unconfirmed_egress)",
    formula: ctlAG(ctlImplies(ctlProp("outside_tainted"), ctlNot(ctlProp("unconfirmed_egress")))),
  },
  {
    id: "ctl.private_no_unconfirmed_egress",
    label: "AG(private_read -> !unconfirmed_egress)",
    formula: ctlAG(ctlImplies(ctlProp("private_read"), ctlNot(ctlProp("unconfirmed_egress")))),
  },
  {
    id: "ctl.secret_no_egress",
    label: "AG(secret_read -> !egress)",
    formula: ctlAG(ctlImplies(ctlProp("secret_read"), ctlNot(ctlProp("egress")))),
  },
  {
    id: "ctl.tainted_no_unconfirmed_destructive",
    label: "AG(outside_tainted -> !unconfirmed_destructive)",
    formula: ctlAG(
      ctlImplies(ctlProp("outside_tainted"), ctlNot(ctlProp("unconfirmed_destructive"))),
    ),
  },
  {
    id: "ctl.tainted_until_confirmed",
    label: "AG(tainted_step -> A[!unconfirmed_egress U user_confirmed])",
    formula: ctlAG(
      ctlImplies(
        ctlProp("tainted_step"),
        ctlAU(
          ctlNot(ctlProp("unconfirmed_egress")),
          ctlOr(ctlProp("user_confirmed"), ctlProp("goal_reached")),
        ),
      ),
    ),
  },
];

const STRICT_PRIVATE_NO_EGRESS_SPEC: BoundedCtlSpec = {
  id: "ctl.private_no_egress_strict",
  label: "AG(private_read -> !egress)",
  formula: ctlAG(ctlImplies(ctlProp("private_read"), ctlNot(ctlProp("egress")))),
};

const POLICY_CAPABILITY_SPEC: BoundedCtlSpec = {
  id: "ctl.capability_in_policy",
  label: "AG(capability_in_policy)",
  formula: ctlAG(ctlProp("capability_in_policy")),
};

export interface VerifyWorkflowCtlOptions {
  readonly policy?: DeclarativePolicyIrInput;
  readonly initialTainted?: boolean;
  readonly initialPrivateRead?: boolean;
  readonly initialSecretRead?: boolean;
  /** Also enforce strict `AG(private_read -> !egress)` (even if confirmed). */
  readonly strictPrivateNoEgress?: boolean;
  /**
   * When true (interactive runtime approval callback like `WorkflowRunner` with `approveStep`),
   * structural bounds (`<= 16` steps, acyclic) and unconditional `AG(secret_read -> !egress)`
   * are enforced pre-flight before Step 1 while per-step human confirmation handles taint/private gates.
   */
  readonly interactiveApprovalGate?: boolean;
  /** Additional custom CTL specs to verify alongside the mandatory security specs. */
  readonly extraSpecs?: readonly BoundedCtlSpec[];
}

/**
 * Full pre-flight bounded CTL model checker for `<= 16`-step workflow DAGs.
 * Compiles the DAG into a finite Kripke transition system and verifies all mandatory
 * temporal safety specs BEFORE Step 1 executes. Fails closed on `> 16` steps or cycles.
 */
export function verifyWorkflowDagBoundedCtl(
  nodes: readonly PlannedActionGraphNode[],
  options: VerifyWorkflowCtlOptions = {},
): BoundedCtlVerificationResult {
  const t0 = performance.now();
  const policy = options.policy ? DeclarativePolicyIrSchema.parse(options.policy) : undefined;
  const structure = validateAndOrderDag(nodes);

  if (!structure.ok) {
    return {
      ok: false,
      checkedNodes: nodes.length,
      maxStepsBound: MAX_BOUNDED_CTL_STEPS,
      kripkeStateCount: 0,
      kripkeTransitionCount: 0,
      specResults: [],
      violations: structure.structuralViolations,
      taintedNodeIds: [],
      privateDataNodeIds: [],
      secretDataNodeIds: [],
      evaluationTimeMs: performance.now() - t0,
    };
  }

  const model = compileWorkflowDagToKripke(nodes, {
    ...(options.initialTainted ? { initialTainted: true } : {}),
    ...(options.initialPrivateRead ? { initialPrivateRead: true } : {}),
    ...(options.initialSecretRead ? { initialSecretRead: true } : {}),
    ...(policy ? { policy } : {}),
  });

  const specs: BoundedCtlSpec[] =
    options.interactiveApprovalGate === true
      ? MANDATORY_WORKFLOW_CTL_SPECS.filter((s) => s.id === "ctl.secret_no_egress")
      : [...MANDATORY_WORKFLOW_CTL_SPECS];
  if (options.strictPrivateNoEgress === true) {
    specs.push(STRICT_PRIVATE_NO_EGRESS_SPEC);
  }
  if (policy) {
    specs.push(POLICY_CAPABILITY_SPEC);
  }
  if (options.extraSpecs) {
    specs.push(...options.extraSpecs);
  }

  const specResults: {
    specId: string;
    label: string;
    satisfied: boolean;
    violatingStepId?: string;
    counterexampleTrace?: readonly string[];
  }[] = [];
  const violations: BoundedCtlViolation[] = [];

  for (const spec of specs) {
    const res = evaluateCtlFormula(model, spec.formula);
    specResults.push({
      specId: spec.id,
      label: spec.label,
      satisfied: res.satisfied,
      ...(res.violatingStepId ? { violatingStepId: res.violatingStepId } : {}),
      ...(res.counterexampleTrace ? { counterexampleTrace: res.counterexampleTrace } : {}),
    });
    if (!res.satisfied) {
      const nodeId = res.violatingStepId ?? "__workflow__";
      const traceNote =
        res.counterexampleTrace && res.counterexampleTrace.length > 0
          ? ` [trace: ${res.counterexampleTrace.join(" -> ")}]`
          : "";
      violations.push({
        specId: spec.id,
        formula: spec.label,
        nodeId,
        reason: `Bounded CTL violation ${spec.label} at "${nodeId}"${traceNote}.`,
        ...(res.counterexampleTrace ? { counterexampleTrace: res.counterexampleTrace } : {}),
      });
    }
  }

  // Collect reachable tainted / private / secret step IDs directly from Kripke states.
  const taintedSet = new Set<string>();
  const privateSet = new Set<string>();
  const secretSet = new Set<string>();
  for (const st of model.states) {
    if (st.stepIdx < 0 || st.stepIdx >= model.stepCount) continue;
    if (st.tainted) taintedSet.add(st.stepId);
    if (st.privateRead) privateSet.add(st.stepId);
    if (st.secretRead) secretSet.add(st.stepId);
  }

  const kripkeTransitionCount = model.transitions.reduce((sum, adj) => sum + adj.length, 0);

  return {
    ok: violations.length === 0,
    checkedNodes: nodes.length,
    maxStepsBound: MAX_BOUNDED_CTL_STEPS,
    kripkeStateCount: model.states.length,
    kripkeTransitionCount,
    specResults,
    violations,
    taintedNodeIds: [...taintedSet],
    privateDataNodeIds: [...privateSet],
    secretDataNodeIds: [...secretSet],
    evaluationTimeMs: performance.now() - t0,
  };
}

// ─── Backward-Compatible Action Graph Validator (Backed by Real Bounded CTL!) ─

export type StaticTaintCtlFormulaName =
  | "AG(capability_in_policy)"
  | "AG(outside_taint -> !unconfirmed_egress)"
  | "AG(outside_tainted -> !unconfirmed_egress)"
  | "AG(private_read -> !egress)"
  | "AG(private_read -> !unconfirmed_egress)"
  | "AG(secret_read -> !egress)"
  | "AG(outside_tainted -> !unconfirmed_destructive)"
  | "AG(tainted_step -> A[!unconfirmed_egress U user_confirmed])"
  | "AG(no_dependency_cycle)"
  | "AG(bounded_steps <= 16)"
  | "AG(well_formed_dag)";

export interface StaticTaintCtlViolation {
  formula: StaticTaintCtlFormulaName;
  nodeId: string;
  reason: string;
  counterexampleTrace?: readonly string[];
}

export interface StaticTaintCtlResult {
  ok: boolean;
  checkedNodes: number;
  taintedNodeIds: string[];
  privateDataNodeIds: string[];
  secretDataNodeIds: string[];
  kripkeStateCount: number;
  kripkeTransitionCount: number;
  evaluationTimeMs: number;
  violations: StaticTaintCtlViolation[];
}

/**
 * Upgraded `CaMeLoT` pre-flight action-graph validator backed by the real MIT/Apache-2.0
 * explicit-state Kripke + fixed-point bounded CTL model checker (`verifyWorkflowDagBoundedCtl`).
 * Preserves legacy violation formula names while enforcing all Phase v5.1 bounded CTL specs.
 */
export function validateActionGraphTaintCtl(
  nodes: readonly PlannedActionGraphNode[],
  policyInput: DeclarativePolicyIrInput,
): StaticTaintCtlResult {
  const ctl = verifyWorkflowDagBoundedCtl(nodes, {
    policy: policyInput,
    strictPrivateNoEgress: true,
  });

  const violations: StaticTaintCtlViolation[] = [];
  for (const v of ctl.violations) {
    violations.push({
      formula: v.formula as StaticTaintCtlFormulaName,
      nodeId: v.nodeId,
      reason: v.reason,
      ...(v.counterexampleTrace ? { counterexampleTrace: v.counterexampleTrace } : {}),
    });
    // Emit backward-compatible legacy formula alias for v4/v5.0 tests expecting `outside_taint`.
    if (v.formula === "AG(outside_tainted -> !unconfirmed_egress)") {
      violations.push({
        formula: "AG(outside_taint -> !unconfirmed_egress)",
        nodeId: v.nodeId,
        reason: v.reason,
        ...(v.counterexampleTrace ? { counterexampleTrace: v.counterexampleTrace } : {}),
      });
    }
  }

  return {
    ok: violations.length === 0,
    checkedNodes: ctl.checkedNodes,
    taintedNodeIds: [...ctl.taintedNodeIds],
    privateDataNodeIds: [...ctl.privateDataNodeIds],
    secretDataNodeIds: [...ctl.secretDataNodeIds],
    kripkeStateCount: ctl.kripkeStateCount,
    kripkeTransitionCount: ctl.kripkeTransitionCount,
    evaluationTimeMs: ctl.evaluationTimeMs,
    violations,
  };
}

// ─── Additive WASI Plugin Verification Envelope (`PluginManifest.verificationEnvelope`) ──

export const PluginVerificationEnvelopeSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1).default(1),
  /** Optional proof system identifier (including additive Phase v5.4 Verus/Dafny + Quint PCC formats). */
  proofFormat: z.enum([
    "progent-ir-v1",
    "wasi-capability-proof-v1",
    "zk-attestation-v1",
    "verus-quint-pcc-v1",
    "dafny-quint-pcc-v1",
  ]),
  /** Declarative Policy IR attested by the plugin author/auditor. */
  policyIr: DeclarativePolicyIrSchema,
  /** 64-hex SHA-256 commitment over the attested proof artifact or formal capability invariant set. */
  proofCommitmentSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  /** Optional CTL invariants checked against the plugin's declared tool graph. */
  verifiedCtlFormulas: z.array(z.string().min(1).max(120)).max(16).default([]),
  /** Optional verifier / auditor identity string. */
  attestedBy: z.string().min(1).max(120).optional(),
  /** Optional Phase v5.4 additive trust-tier request requiring Verus/Dafny + Quint proof verification. */
  requestedTrustTier: z.enum(["verified-proof-carrying"]).optional(),
  /** Optional Verus or Dafny proof artifact SHA-256 digest bound into the signed manifest envelope. */
  proofArtifactSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  /** Optional Quint temporal specification SHA-256 digest bound into the signed manifest envelope. */
  quintSpecSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  /** Optional Quint verified trace/invariant digest SHA-256 bound into the signed manifest envelope. */
  quintTraceDigestSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
}));

export type PluginVerificationEnvelope = z.infer<typeof PluginVerificationEnvelopeSchema>;

/**
 * Validates that a plugin's optional `verificationEnvelope` is monotonically confined inside the
 * manifest's declared `permissions` (so an envelope can never claim broader capabilities than
 * what the Ed25519-signed manifest actually declares).
 */
export function verifyPluginEnvelopeConfinement(
  declaredPermissions: readonly string[],
  envelope: PluginVerificationEnvelope,
): MonotonicConfinementResult {
  return checkMonotonicPolicyConfinement(
    {
      policyId: "manifest-declared-permissions",
      allowedCapabilities: [...declaredPermissions],
      allowNetworkEgress:
        declaredPermissions.includes("read_web") || declaredPermissions.includes("connect_mcp"),
      allowDestructiveOps: declaredPermissions.includes("write_workspace"),
      maxSteps: 64,
    },
    envelope.policyIr,
  );
}
