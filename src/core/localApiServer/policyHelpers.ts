import type { AgentJob } from "../agentQueue.ts";
import { canonicalizeGrantPathSync } from "../capabilityGrants.ts";
import type { EpisodeRecord } from "../episodic.ts";
import {
  extractUrlCandidateFromRef,
  getCrossSlashAtPlusVariants,
  type ExclusionPolicy,
} from "../exclusionPolicy.ts";
import {
  isMemoryInAccessScope,
  scrubSecretsRecursive,
  type ListenerTokenRegistry,
  type MemoryScopeCandidate,
  type MemorySensitivity,
  type MemoryVisibility,
  type VerifiedListenerToken,
} from "../listenerSecurity.ts";
import { extractMemoryPathRefs } from "../mcpServer.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isUntrustedOrLocalOnlyMemory,
  type Memory,
} from "../memory.ts";
import type { PolicyContext } from "../permissions.ts";
import {
  decodeFileUriInput,
  isPrivatePath,
  isSensitivePath,
  safePercentDecode,
} from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";

export function safeDecodePathParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) {
      return null;
    }
    throw err;
  }
}

export function toMemoryScopeCandidate(data: Record<string, unknown>): MemoryScopeCandidate {
  const namespace = typeof data["namespace"] === "string" ? data["namespace"] : undefined;
  const rawVis =
    typeof data["visibility"] === "string" ? data["visibility"].trim().toLowerCase() : undefined;
  const visibility: MemoryVisibility | undefined =
    rawVis === "public" || rawVis === "shared" || rawVis === "private" ? rawVis : undefined;
  const rawSens =
    typeof data["sensitivity"] === "string" ? data["sensitivity"].trim().toLowerCase() : undefined;
  const sensitivity: MemorySensitivity | undefined =
    rawSens === "normal" || rawSens === "sensitive" ? rawSens : undefined;
  const kind = typeof data["kind"] === "string" ? (data["kind"] as Memory["kind"]) : undefined;
  const tags = Array.isArray(data["tags"])
    ? data["tags"].filter((t): t is string => typeof t === "string")
    : undefined;
  return {
    ...(namespace !== undefined ? { namespace } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(sensitivity !== undefined ? { sensitivity } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

export function scrubUnknown(value: unknown): unknown {
  return scrubSecretsRecursive(value, withoutSecrets);
}

/**
 * A job carries no memory-scope labels, yet its title, task and output can quote anything
 * she has read: private notes, facts from an email connector, a web page. So a token sees
 * that text only when its memory scope already reaches everything (every namespace,
 * private visibility, every kind, episodes); any narrower token sees the job's metadata.
 */
export function mayReadTaskContent(identity: VerifiedListenerToken): boolean {
  const scope = identity.memoryScope;
  return (
    scope.allowAllNamespaces &&
    scope.visibilities.includes("private") &&
    scope.kinds === null &&
    scope.allowEpisodes
  );
}

const TASK_EVENT_SEGMENTS = new Set(["task", "tasks", "job", "jobs", "queue"]);
const TASK_METADATA_KEYS = [
  "id",
  "jobId",
  "taskId",
  "type",
  "state",
  "status",
  "priority",
  "createdAt",
  "startedAt",
  "finishedAt",
  "workspaceId",
  "workflowId",
] as const;

export function isTaskEventName(eventName: string): boolean {
  return eventName
    .toLowerCase()
    .split(/[./:_-]/)
    .some((segment) => TASK_EVENT_SEGMENTS.has(segment.trim()));
}

function pickTaskMetadata(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of TASK_METADATA_KEYS) {
    const v = value[key];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out[key] = v;
    }
  }
  return out;
}

/** The metadata of a task event: ids, states and times, never titles, task text or output. */
export function taskEventMetadata(data: Record<string, unknown>): Record<string, unknown> {
  const job = data["job"];
  return {
    ...pickTaskMetadata(data),
    ...(typeof job === "object" && job !== null && !Array.isArray(job)
      ? {
          job: {
            ...pickTaskMetadata(job as Record<string, unknown>),
            hasOutput: (job as Record<string, unknown>)["output"] !== undefined,
            hasError: Boolean((job as Record<string, unknown>)["error"]),
          },
        }
      : {}),
    contentWithheld: true,
  };
}

export function describeJobForClient(job: AgentJob, withContent: boolean): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    id: job.id,
    status: job.status,
    state: job.state,
    priority: job.priority,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    ...(job.workspaceId !== undefined ? { workspaceId: job.workspaceId } : {}),
    ...(job.workflowId !== undefined ? { workflowId: job.workflowId } : {}),
    hasOutput: job.output !== undefined,
    hasError: Boolean(job.error),
  };
  if (!withContent) {
    return { ...metadata, contentWithheld: true };
  }
  return {
    ...metadata,
    title: job.title,
    task: job.task,
    ...(job.output !== undefined ? { output: job.output } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    contentWithheld: false,
  };
}

export function isEpisodeRefAllowedForPolicy(
  rawRef: string,
  isUrlField: boolean,
  ctx: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
): boolean {
  const decodedUri = decodeFileUriInput(rawRef);
  const decodedPct = safePercentDecode(decodedUri);
  const slashNorm = decodedPct.replace(/\\/g, "/");
  let winNorm = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    winNorm = winNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  const canon = canonicalizeGrantPathSync(winNorm, {
    home: ctx.home,
    workspace: ctx.workspace,
  });
  const variants = new Set<string>([rawRef, decodedUri, decodedPct, slashNorm, winNorm, canon]);
  for (const atPlusVar of getCrossSlashAtPlusVariants(rawRef)) {
    const apUri = decodeFileUriInput(atPlusVar);
    const apPct = safePercentDecode(apUri).replace(/\\/g, "/");
    let apWin = apPct.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
    if (process.platform !== "win32") {
      apWin = apWin.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
    }
    const apCanon = canonicalizeGrantPathSync(apWin, {
      home: ctx.home,
      workspace: ctx.workspace,
    });
    variants.add(atPlusVar);
    variants.add(apUri);
    variants.add(apPct);
    variants.add(apWin);
    variants.add(apCanon);
  }
  if (process.platform !== "win32") {
    for (const v of [...variants]) {
      if (/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(v)) {
        const stripped = v.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, "");
        variants.add(stripped);
        variants.add(
          canonicalizeGrantPathSync(stripped, {
            home: ctx.home,
            workspace: ctx.workspace,
          }),
        );
      }
    }
  }
  for (const candidate of variants) {
    if (isSensitivePath(candidate) || isPrivatePath(candidate, ctx)) {
      return false;
    }
  }
  if (exclusionPolicy) {
    const urlCand = extractUrlCandidateFromRef(rawRef) ?? extractUrlCandidateFromRef(decodedPct);
    if (
      (isUrlField ||
        urlCand !== null ||
        /^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef) ||
        /^file:(?:\/|~|[A-Za-z]:)/i.test(rawRef) ||
        /^file:/i.test(decodedPct)) &&
      (exclusionPolicy.isExcluded({ url: rawRef }) ||
        exclusionPolicy.isExcluded({ url: decodedPct }) ||
        (urlCand !== null && exclusionPolicy.isExcluded({ url: urlCand })))
    ) {
      return false;
    }
    if (exclusionPolicy.isExcluded({ path: rawRef })) {
      return false;
    }
    if (
      decodedPct !== rawRef &&
      exclusionPolicy.isExcluded({ path: decodedPct })
    ) {
      return false;
    }
  }
  return true;
}

export function isMemoryAllowedForPolicy(
  m: Memory,
  ctx: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
  identity?: VerifiedListenerToken,
): boolean {
  if (!isActiveMemory(m) || isUntrustedOrLocalOnlyMemory(m)) return false;
  if (identity && !isMemoryInAccessScope(m, identity.memoryScope)) return false;
  if (exclusionPolicy?.isMemoryExcluded(m)) return false;
  for (const { ref, isUrlField } of extractMemoryPathRefs(m)) {
    if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) {
      return false;
    }
  }
  for (const fieldText of [
    m.text,
    ...(m.points ?? []),
    m.reason,
    m.value,
    m.subject,
    m.field,
  ]) {
    const trimmed = fieldText?.trim();
    if (!trimmed) continue;
    for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
      if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) {
        return false;
      }
    }
  }
  return true;
}

export function isEpisodeAllowedForPolicy(
  ep: EpisodeRecord,
  ctx: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
): boolean {
  if (
    ep.provenanceClass === "outside_tainted" ||
    (ep.validUntil !== null && ep.validUntil !== undefined)
  ) {
    return false;
  }
  if (exclusionPolicy?.isEpisodeExcluded(ep)) {
    return false;
  }
  const fileUri = ep.context?.fileUri?.trim();
  if (fileUri) {
    if (!isEpisodeRefAllowedForPolicy(fileUri, false, ctx, exclusionPolicy)) return false;
    for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: fileUri })) {
      if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) return false;
    }
  }
  const url = ep.context?.url?.trim();
  if (url) {
    if (!isEpisodeRefAllowedForPolicy(url, true, ctx, exclusionPolicy)) return false;
    for (const { ref, isUrlField } of extractMemoryPathRefs({ tags: [`url:${url}`] })) {
      if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) return false;
    }
  }
  for (const fieldText of [
    ep.summary,
    ep.context?.windowTitle,
    ep.context?.calendarEvent,
    ep.context?.transcriptExcerpt,
    ...(ep.context?.participants ?? []),
  ]) {
    const trimmed = fieldText?.trim();
    if (!trimmed) continue;
    for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
      if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) return false;
    }
  }
  return true;
}

export function getExternalReadBlockReasonForContext(ctx: PolicyContext): string | null {
  if (ctx.handsOff === true) {
    return "Hands-off mode blocks external API reads.";
  }
  if (
    ctx.visualTaint === true ||
    ctx.sight?.isVisuallyTainted() === true ||
    ctx.readOutsideText === true
  ) {
    return "Active taint latch blocks external API reads.";
  }
  return null;
}

export function isRecordPayloadAllowedForPolicy(
  value: unknown,
  ctx: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
  depth = 0,
): boolean {
  if (depth > 8 || value === null || value === undefined) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return true;
    for (const { ref, isUrlField } of extractMemoryPathRefs({ sourceExcerpt: trimmed })) {
      if (!isEpisodeRefAllowedForPolicy(ref, isUrlField, ctx, exclusionPolicy)) return false;
    }
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) =>
      isRecordPayloadAllowedForPolicy(item, ctx, exclusionPolicy, depth + 1),
    );
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // `readOutsideText` marks a queued job whose run read outside text (AgentJob).
    if (
      obj["tainted"] === true ||
      obj["provenanceClass"] === "outside_tainted" ||
      obj["readOutsideText"] === true
    ) {
      return false;
    }
    for (const v of Object.values(obj)) {
      if (!isRecordPayloadAllowedForPolicy(v, ctx, exclusionPolicy, depth + 1)) return false;
    }
  }
  return true;
}

export function isEventVisibleToListener(
  eventName: string,
  data: Record<string, unknown>,
  identity: VerifiedListenerToken,
  tokenRegistry: ListenerTokenRegistry,
): boolean {
  if (!tokenRegistry.hasScope(identity, "read:events")) {
    return false;
  }
  const segments = eventName
    .trim()
    .toLowerCase()
    .split(/[./:_-]/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.includes("memory") || segments.includes("memories")) {
    if (!tokenRegistry.hasScope(identity, "read:memory")) return false;
    if (!isMemoryInAccessScope(toMemoryScopeCandidate(data), identity.memoryScope)) {
      return false;
    }
    const nested = data["memory"];
    if (
      typeof nested === "object" &&
      nested !== null &&
      !Array.isArray(nested) &&
      !isMemoryInAccessScope(
        toMemoryScopeCandidate(nested as Record<string, unknown>),
        identity.memoryScope,
      )
    ) {
      return false;
    }
    const batch = data["memories"];
    if (Array.isArray(batch)) {
      for (const item of batch) {
        if (
          typeof item === "object" &&
          item !== null &&
          !Array.isArray(item) &&
          !isMemoryInAccessScope(
            toMemoryScopeCandidate(item as Record<string, unknown>),
            identity.memoryScope,
          )
        ) {
          return false;
        }
      }
    }
  }
  if (segments.includes("task") || segments.includes("tasks")) {
    if (!tokenRegistry.hasScope(identity, "read:tasks")) return false;
  }
  if (segments.includes("workflow") || segments.includes("workflows")) {
    if (!tokenRegistry.hasScope(identity, "read:workflows")) return false;
  }
  if (segments.includes("mcp")) {
    if (!tokenRegistry.hasScope(identity, "read:mcp")) return false;
  }
  if (segments.includes("a2a")) {
    if (!tokenRegistry.hasScope(identity, "read:a2a")) return false;
  }
  if (segments.includes("health")) {
    if (!tokenRegistry.hasScope(identity, "read:health")) return false;
  }
  return true;
}

export function sanitizeMemoryForApi(m: Memory): Record<string, unknown> {
  return {
    id: m.id,
    kind: m.kind,
    text: withoutSecrets(m.text),
    provenanceClass: inferProvenanceClass(m),
    tags: m.tags.map((t) => withoutSecrets(t)),
    ...(m.namespace ? { namespace: m.namespace } : {}),
    ...(m.visibility ? { visibility: m.visibility } : {}),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}
