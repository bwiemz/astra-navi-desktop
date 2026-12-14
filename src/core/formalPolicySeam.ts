import { posix as posixPath } from "node:path";
import { z } from "zod";
import { withoutSecrets } from "./secrets.ts";

/**
 * Horizon-3 Zero-Regret Seam 3: Formal Capability Confinement (`Progent`), Static Taint/CTL
 * Pre-Flight Verification (`CaMeLoT`), and Additive WASI `PluginVerificationEnvelope`.
 *
 * Security invariants:
 * - Pure deterministic static checking (< 1 ms CPU, 0 VRAM).
 * - `checkMonotonicPolicyConfinement` enforces strict subset confinement: a sub-agent or
 *   repaired workflow policy MUST NEVER expand capabilities, allowed paths, allowed hosts, or
 *   egress privileges beyond its parent policy.
 * - `validateActionGraphTaintCtl` checks static temporal/taint properties over planned action
 *   DAGs (`AG(outside_tainted -> !unconfirmed_egress)` and `AG(private_read -> !egress)`).
 * - `PluginVerificationEnvelopeSchema` is strictly additive on `PluginManifestSchema` and NEVER
 *   weakens existing Ed25519 signature verification (`pluginSigning.ts`).
 */

export const DeclarativePolicyIrSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  policyId: z.string().min(1).max(96),
  allowedCapabilities: z.array(z.string().min(1).max(80)).max(64),
  allowedPathPrefixes: z.array(z.string().min(1).max(260)).max(64).default([]),
  allowedHosts: z.array(z.string().min(1).max(160)).max(64).default([]),
  allowNetworkEgress: z.boolean().default(false),
  allowDestructiveOps: z.boolean().default(false),
  maxSteps: z.number().int().min(1).max(256).default(14),
});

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
 * `Progent`-style declarative Policy IR monotonic confinement check:
 * verifies `child <= parent` across capabilities, filesystem path prefixes, host allowlists,
 * network egress, destructive permissions, and step ceiling. Fails closed on ANY expansion.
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
      violations.push(`Capability escalation: child requests "${cap}" not granted by parent "${parent.policyId}".`);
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
    violations.push("Destructive operation escalation: child enables destructive ops forbidden by parent.");
  }
  if (child.maxSteps > parent.maxSteps) {
    violations.push(
      `Step ceiling escalation: child maxSteps (${child.maxSteps}) exceeds parent maxSteps (${parent.maxSteps}).`,
    );
  }

  return {
    confined: violations.length === 0,
    violations,
  };
}

// ─── Static Taint / CTL Pre-Flight Action Graph Validator (`CaMeLoT`) ──────────

export interface PlannedActionGraphNode {
  id: string;
  tool: string;
  capability: string;
  /** Prerequisite node IDs whose data flows into this node. */
  dependsOn?: readonly string[];
  /** True when this node ingests untrusted outside text/web/MCP/audio content. */
  introducesOutsideTaint?: boolean;
  /** True when this node reads private owner secrets/files/credentials. */
  readsPrivateData?: boolean;
  /** True when this node performs external egress (HTTP/send/upload/cloud/MCP write). */
  performsEgress?: boolean;
  /** True when this node mutates local/remote state irreversibly. */
  mutatesState?: boolean;
  /** True when explicit human step-up confirmation is attached to this exact node. */
  humanConfirmed?: boolean;
}

export interface StaticTaintCtlViolation {
  formula:
    | "AG(capability_in_policy)"
    | "AG(outside_taint -> !unconfirmed_egress)"
    | "AG(private_read -> !egress)"
    | "AG(no_dependency_cycle)";
  nodeId: string;
  reason: string;
}

export interface StaticTaintCtlResult {
  ok: boolean;
  checkedNodes: number;
  taintedNodeIds: string[];
  privateDataNodeIds: string[];
  violations: StaticTaintCtlViolation[];
}

/**
 * `CaMeLoT`-style static taint & CTL pre-flight action-graph validator:
 * propagates `outsideTaint` and `privateData` forward along DAG dependencies and verifies:
 * 1. `AG(no_dependency_cycle)` — action graph is a well-founded finite DAG.
 * 2. `AG(capability_in_policy)` — every node's capability is allowed by the declarative Policy IR.
 * 3. `AG(outside_taint -> !unconfirmed_egress)` — tainted data never reaches unconfirmed egress.
 * 4. `AG(private_read -> !egress)` — private data read never flows into external egress.
 */
export function validateActionGraphTaintCtl(
  nodes: readonly PlannedActionGraphNode[],
  policyInput: DeclarativePolicyIrInput,
): StaticTaintCtlResult {
  const policy = DeclarativePolicyIrSchema.parse(policyInput);
  const allowedCaps = new Set(policy.allowedCapabilities);
  const byId = new Map<string, PlannedActionGraphNode>();
  for (const node of nodes) byId.set(node.id, node);

  const violations: StaticTaintCtlViolation[] = [];

  // 1. Cycle check + topological order (Kahn's algorithm)
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    children.set(node.id, []);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      children.get(dep)?.push(node.id);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  const topo: PlannedActionGraphNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    const node = byId.get(id);
    if (node) topo.push(node);
    for (const next of children.get(id) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (topo.length < nodes.length) {
    for (const node of nodes) {
      if ((inDegree.get(node.id) ?? 0) > 0) {
        violations.push({
          formula: "AG(no_dependency_cycle)",
          nodeId: node.id,
          reason: `Action graph node "${node.id}" participates in a dependency cycle.`,
        });
      }
    }
  }

  // 2. Forward taint + private-data propagation in topological order
  const tainted = new Set<string>();
  const priv = new Set<string>();
  for (const node of topo) {
    if (!allowedCaps.has(node.capability)) {
      violations.push({
        formula: "AG(capability_in_policy)",
        nodeId: node.id,
        reason: `Node "${node.id}" (${node.tool}) requires capability "${node.capability}" outside policy "${policy.policyId}".`,
      });
    }
    if (node.performsEgress && !policy.allowNetworkEgress) {
      violations.push({
        formula: "AG(capability_in_policy)",
        nodeId: node.id,
        reason: `Node "${node.id}" (${node.tool}) performs egress forbidden by policy "${policy.policyId}".`,
      });
    }

    const depTainted = (node.dependsOn ?? []).some((d) => tainted.has(d));
    const depPriv = (node.dependsOn ?? []).some((d) => priv.has(d));
    const isTainted = node.introducesOutsideTaint === true || depTainted;
    const hasPrivate = node.readsPrivateData === true || depPriv;

    if (isTainted) tainted.add(node.id);
    if (hasPrivate) priv.add(node.id);

    if (isTainted && node.performsEgress === true && node.humanConfirmed !== true) {
      violations.push({
        formula: "AG(outside_taint -> !unconfirmed_egress)",
        nodeId: node.id,
        reason: `CTL violation at "${node.id}" (${node.tool}): outside-tainted data flows into unconfirmed egress.`,
      });
    }
    if (hasPrivate && node.performsEgress === true) {
      violations.push({
        formula: "AG(private_read -> !egress)",
        nodeId: node.id,
        reason: `CTL violation at "${node.id}" (${node.tool}): private data flows into external egress.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    checkedNodes: nodes.length,
    taintedNodeIds: [...tainted],
    privateDataNodeIds: [...priv],
    violations,
  };
}

// ─── Additive WASI Plugin Verification Envelope (`PluginManifest.verificationEnvelope`) ──

export const PluginVerificationEnvelopeSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  /** Optional proof system identifier (e.g. `"progent-ir-v1"`, `"wasi-capability-proof-v1"`, `"zk-attestation-v1"`). */
  proofFormat: z.enum(["progent-ir-v1", "wasi-capability-proof-v1", "zk-attestation-v1"]),
  /** Declarative Policy IR attested by the plugin author/auditor. */
  policyIr: DeclarativePolicyIrSchema,
  /** 64-hex SHA-256 commitment over the attested proof artifact or formal capability invariant set. */
  proofCommitmentSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  /** Optional CTL invariants checked against the plugin's declared tool graph. */
  verifiedCtlFormulas: z.array(z.string().min(1).max(120)).max(16).default([]),
  /** Optional verifier / auditor identity string. */
  attestedBy: z.string().min(1).max(120).optional(),
});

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
      allowNetworkEgress: declaredPermissions.includes("read_web") || declaredPermissions.includes("connect_mcp"),
      allowDestructiveOps: declaredPermissions.includes("write_workspace"),
      maxSteps: 64,
    },
    envelope.policyIr,
  );
}
