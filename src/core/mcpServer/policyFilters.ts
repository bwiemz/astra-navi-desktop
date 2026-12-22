import { homedir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeGrantPathSync,
  extractPolicyRequestPaths,
  matchNormalizedGlob,
} from "../capabilityGrants.ts";
import type { EpisodeRecord } from "../episodic.ts";
import {
  extractMemoryPathRefs,
  extractUrlCandidateFromRef,
  getCrossSlashAtPlusVariants,
  type ExclusionPolicy,
} from "../exclusionPolicy.ts";
import { isMemoryInAccessScope } from "../listenerSecurity.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isUntrustedOrLocalOnlyMemory,
  type Memory,
} from "../memory.ts";
import { isPrivatePath, isSensitivePath, type PolicyContext } from "../permissions.ts";
import {
  classifyToolSequenceRole,
  decodeFileUriInput,
  safePercentDecode,
  type ToolSequenceClassification,
} from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import type { AuthenticatedMcpIdentity, McpToolDef } from "./types.ts";

export const MAX_HTTP_BODY_BYTES = 256 * 1024;
export const DEFAULT_SEARCH_LIMIT = 8;
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;

export const EXPOSED_TOOLS: readonly McpToolDef[] = [
  {
    name: "memory_search",
    description: "Search active, non-excluded user memories and episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: { type: "number", description: "Maximum results to return (1-25)." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "memory_get",
    description: "Read a single active, non-excluded memory record by ID (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory record identifier." },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "episodic_search",
    description: "Query active, non-excluded contextual episodes (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        participant: { type: "string" },
        filePattern: { type: "string" },
        app: { type: "string" },
        limit: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

export function decodeFileUriPath(raw: string): string {
  return decodeFileUriInput(raw);
}

export function getExternalReadBlockReason(ctx: PolicyContext): string | null {
    if (ctx.handsOff === true) {
      return "Hands-off mode blocks MCP external access.";
    }
    if (
      ctx.visualTaint === true ||
      ctx.sight?.isVisuallyTainted() === true ||
      ctx.readOutsideText === true
    ) {
      return "Active taint latch blocks MCP external reads.";
    }
    return null;
}

export function getRpcBlockReason(ctx: PolicyContext, hasGrantConfig: boolean): string | null {
    if (ctx.handsOff === true) {
      return "Hands-off mode blocks MCP external access.";
    }
    if (ctx.visualTaint === true || ctx.sight?.isVisuallyTainted() === true) {
      return "Active visual taint latch blocks MCP external reads.";
    }
    if (ctx.readOutsideText === true && !hasGrantConfig) {
      return "Active taint latch blocks MCP external reads.";
    }
    return null;
}

export function sanitizeMemoryRecord(m: Memory): Record<string, unknown> {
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

export function extractRequestTaskId(params: Record<string, unknown>): string | undefined {
    if (typeof params["taskId"] === "string" && params["taskId"].trim()) {
      return params["taskId"].trim();
    }
    const meta = params["_meta"];
    if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
      const metaTaskId = (meta as Record<string, unknown>)["taskId"];
      if (typeof metaTaskId === "string" && metaTaskId.trim()) {
        return metaTaskId.trim();
      }
    }
    return undefined;
}

export function extractRequestPaths(
  params: Record<string, unknown>,
  args?: Record<string, unknown>,
): string[] {
    return extractPolicyRequestPaths([params, args]);
}

export function classifyOutboundMcpOperation(
  opName: string,
  args: Record<string, unknown>,
  ctx: PolicyContext,
): ToolSequenceClassification {
    if (opName === "resources/read") {
      const uri = typeof args["uri"] === "string" ? args["uri"].trim() : "";
      return {
        role: "private_read",
        sensitive: true,
        ...(uri ? { target: uri } : {}),
        what: uri.startsWith("astra://memory/")
          ? "a saved memory via outbound MCP"
          : "a GuidedCoach resource via outbound MCP",
      };
    }
    if (opName === "memory_search" || opName === "memory_get" || opName === "episodic_search") {
      const target =
        typeof args["id"] === "string"
          ? args["id"].trim()
          : typeof args["query"] === "string"
            ? args["query"].trim().slice(0, 80)
            : opName;
      return {
        role: "private_read",
        sensitive: true,
        target,
        what:
          opName === "episodic_search"
            ? "episodic history via outbound MCP"
            : "saved memories via outbound MCP",
      };
    }
    return classifyToolSequenceRole(`mcp:${opName}`, args, { context: ctx });
}

export function isSensitiveFilePattern(rawPattern: unknown, ctx: PolicyContext): boolean {
    if (typeof rawPattern !== "string") return false;
    const trimmed = rawPattern.trim();
    if (!trimmed) return false;
    const home = ctx.home ?? homedir();
    const expandTilde = (p: string): string =>
      p === "~"
        ? home
        : p.startsWith("~/") || p.startsWith("~\\")
          ? join(home, p.slice(2).replace(/\\/g, "/"))
          : p;
    const decodedUri = decodeFileUriPath(trimmed);
    const decodedPct = safePercentDecode(decodedUri);
    const baseCandidates = new Set<string>([
      trimmed,
      trimmed.replace(/\\/g, "/"),
      decodedUri,
      decodedUri.replace(/\\/g, "/"),
      decodedPct,
      decodedPct.replace(/\\/g, "/"),
    ]);
    for (const base of [...baseCandidates]) {
      const stripped = base.replace(/[*?[\]{}]+/g, "");
      for (const item of [base, stripped, stripped.replace(/^\/+/, "")]) {
        if (!item) continue;
        let tildeNorm = item.replace(/\\/g, "/").replace(/^\/+(?=~(?:\/|$))/, "");
        if (process.platform !== "win32") {
          tildeNorm = tildeNorm.replace(/^[A-Za-z]:(?=~(?:\/|$))/, "");
        }
        const expanded = expandTilde(tildeNorm).replace(/\\/g, "/");
        const winNorm = expanded.replace(/^\/([a-zA-Z]:\/)/, "$1");
        const canon = canonicalizeGrantPathSync(winNorm, { home, workspace: ctx.workspace });
        const checkVariants = [item, tildeNorm, expanded, winNorm, canon];
        if (process.platform !== "win32" && /^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/.test(winNorm)) {
          const driveStripped = winNorm.replace(/^[A-Za-z]:(?=[\\/]|~(?:[\\/]|$))/, "");
          checkVariants.push(
            driveStripped,
            canonicalizeGrantPathSync(driveStripped, { home, workspace: ctx.workspace }),
          );
        }
        for (const variant of checkVariants) {
          if (variant && (isSensitivePath(variant) || isPrivatePath(variant, ctx))) {
            return true;
          }
        }
      }
    }
    return false;
}

export function evaluateEpisodeRefForRequest(
  rawRef: string,
  isUrlField: boolean,
  ctx: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): { allowed: boolean; isPathLike: boolean; canon: string } {
    const decodedUri = decodeFileUriPath(rawRef);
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
    const isPathLike =
      !isUrlField ||
      /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(
        rawRef,
      ) ||
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawRef);
    const variants = new Set<string>([rawRef, decodedUri, decodedPct, slashNorm, winNorm, canon]);
    for (const atPlusVar of getCrossSlashAtPlusVariants(rawRef)) {
      const apUri = decodeFileUriPath(atPlusVar);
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
        return { allowed: false, isPathLike, canon };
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
        return { allowed: false, isPathLike, canon };
      }
      if (exclusionPolicy.isExcluded({ path: rawRef })) {
        return { allowed: false, isPathLike, canon };
      }
      if (decodedPct !== rawRef && exclusionPolicy.isExcluded({ path: decodedPct })) {
        return { allowed: false, isPathLike, canon };
      }
    }
    return { allowed: true, isPathLike, canon };
}

export function isMemoryAllowedForRequest(
  m: Memory,
  ctx: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
  pathGlobs?: readonly string[],
  authIdentity?: AuthenticatedMcpIdentity,
): boolean {
    if (!isActiveMemory(m) || isUntrustedOrLocalOnlyMemory(m)) return false;
    if (authIdentity && !isMemoryInAccessScope(m, authIdentity.memoryScope)) return false;
    if (exclusionPolicy?.isMemoryExcluded(m)) return false;
    const refs = extractMemoryPathRefs(m);
    const pathTargets: string[] = [];
    for (const { ref, isUrlField, skipPathGlobs } of refs) {
      const check = evaluateEpisodeRefForRequest(ref, isUrlField, ctx, exclusionPolicy);
      if (!check.allowed) return false;
      if (check.isPathLike && !skipPathGlobs) {
        pathTargets.push(check.canon);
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
        const check = evaluateEpisodeRefForRequest(ref, isUrlField, ctx, exclusionPolicy);
        if (!check.allowed) return false;
      }
    }
    if (pathGlobs && pathGlobs.length > 0 && pathTargets.length > 0) {
      return pathTargets.every((canon) =>
        pathGlobs.some((glob) =>
          matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
        ),
      );
    }
    return true;
}

export function isEpisodeAllowedForRequest(
  ep: EpisodeRecord,
  ctx: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
  pathGlobs?: readonly string[],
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
    const url = ep.context?.url?.trim();
    const pathTargets: string[] = [];

    if (fileUri) {
      const check = evaluateEpisodeRefForRequest(fileUri, false, ctx, exclusionPolicy);
      if (!check.allowed) return false;
      const refs = extractMemoryPathRefs({ sourceExcerpt: fileUri });
      const nonSkippedRefs = refs.filter((r) => !r.isUrlField && !r.skipPathGlobs);
      if (nonSkippedRefs.length > 0) {
        for (const { ref, isUrlField, skipPathGlobs } of refs) {
          const refCheck = evaluateEpisodeRefForRequest(ref, isUrlField, ctx, exclusionPolicy);
          if (!refCheck.allowed) return false;
          if (refCheck.isPathLike && !skipPathGlobs) {
            pathTargets.push(refCheck.canon);
          }
        }
      } else {
        pathTargets.push(check.canon);
      }
    }
    if (url) {
      const check = evaluateEpisodeRefForRequest(url, true, ctx, exclusionPolicy);
      if (!check.allowed) return false;
      if (check.isPathLike) {
        pathTargets.push(check.canon);
      }
      for (const { ref, isUrlField, skipPathGlobs } of extractMemoryPathRefs({
        tags: [`url:${url}`],
      })) {
        const refCheck = evaluateEpisodeRefForRequest(ref, isUrlField, ctx, exclusionPolicy);
        if (!refCheck.allowed) return false;
        if (refCheck.isPathLike && !skipPathGlobs) {
          pathTargets.push(refCheck.canon);
        }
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
        const check = evaluateEpisodeRefForRequest(ref, isUrlField, ctx, exclusionPolicy);
        if (!check.allowed) return false;
      }
    }

    if (pathGlobs && pathGlobs.length > 0) {
      if (pathTargets.length === 0) return false;
      return pathTargets.every((canon) =>
        pathGlobs.some((glob) =>
          matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
        ),
      );
    }
    return true;
}
