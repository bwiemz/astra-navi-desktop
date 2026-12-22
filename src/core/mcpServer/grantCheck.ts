import {
  canonicalizeGrantPathSync,
  extractCompositePathChainTargets,
  matchNormalizedGlob,
  PATH_BEARING_GRANT_TOOLS,
} from "../capabilityGrants.ts";
import type { PolicyContext } from "../permissions.ts";
import type {
  AuthenticatedMcpIdentity,
  McpGrantCheckHost,
  McpGrantCheckResult,
} from "./types.ts";

export function checkAndConsumeMcpGrant(
  host: McpGrantCheckHost,
  toolName: string,
  ctx: PolicyContext,
  requestTaskId?: string,
  paths: readonly string[] = [],
  sessionId?: string,
  consume = true,
  authIdentity?: AuthenticatedMcpIdentity,
): McpGrantCheckResult {
    if (sessionId !== undefined && !host.sessionAuth.has(sessionId)) {
      return { ok: false, reason: "Unknown or expired MCP session." };
    }
    const session = sessionId !== undefined ? host.sessionAuth.get(sessionId) : undefined;
    if (
      session &&
      authIdentity &&
      (session.principal !== authIdentity.principal || session.tokenId !== authIdentity.tokenId)
    ) {
      return { ok: false, reason: "MCP session principal mismatch." };
    }

    const effectivePrincipal = session?.principal ?? authIdentity?.principal;
    const strictPrincipal =
      session?.strictPrincipal ?? authIdentity?.strictPrincipal ?? false;
    const optionsTaskId = host.options.taskId?.trim() || undefined;
    const ctxTaskId = ctx.taskId?.trim() || undefined;
    const sessionTaskId = session?.taskId?.trim() || authIdentity?.taskId?.trim() || undefined;
    const reqTaskId = requestTaskId?.trim() || undefined;
    if (reqTaskId) {
      return {
        ok: false,
        reason: "Client-supplied taskId is not permitted for MCP CapabilityGrant.",
      };
    }
    if (
      host.transport === "http" &&
      !sessionId &&
      !optionsTaskId &&
      !ctxTaskId &&
      !sessionTaskId &&
      [...host.sessionAuth.values()].some((v) => v.taskId !== null)
    ) {
      return {
        ok: false,
        reason: "MCP invocation requires a valid Mcp-Session-Id or explicit taskId.",
      };
    }

    const grants = host.options.grants;
    const activeGrant = host.options.activeGrant;
    if (!grants && !activeGrant) {
      return { ok: true };
    }

    const providedTaskIds = [optionsTaskId, ctxTaskId, sessionTaskId].filter(
      (t): t is string => typeof t === "string" && t.length > 0,
    );
    if (new Set(providedTaskIds).size > 1) {
      return { ok: false, reason: "Mismatched taskId for MCP CapabilityGrant." };
    }
    const effectiveTaskId = providedTaskIds[0];

    const now = Date.now();
    if (activeGrant && grants) {
      const current = grants.get(activeGrant.grantId);
      if (!current) {
        return { ok: false, reason: "Configured CapabilityGrant was not found." };
      }
      if (effectiveTaskId && effectiveTaskId !== current.taskId) {
        return {
          ok: false,
          reason: `CapabilityGrant taskId mismatch (expected "${current.taskId}").`,
        };
      }
      if (current.revoked || now >= current.expiresAt || current.remainingInvocations <= 0) {
        return { ok: false, reason: "CapabilityGrant is revoked, expired, or exhausted." };
      }
      const matched = grants.match({
        taskId: current.taskId,
        ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
        ...(strictPrincipal ? { requirePrincipalMatch: true } : {}),
        toolName,
        paths,
        requiresPathMatch: true,
        readOutsideText: ctx.readOutsideText,
        home: ctx.home,
        workspace: ctx.workspace,
        now,
      });
      if (!matched || matched.grantId !== current.grantId) {
        return { ok: false, reason: `CapabilityGrant does not permit "${toolName}".` };
      }
      if (consume && !grants.consume(current.grantId, now)) {
        return { ok: false, reason: "CapabilityGrant invocation quota exhausted." };
      }
      return {
        ok: true,
        grantId: current.grantId,
        taskId: current.taskId,
        ...(current.pathGlobs ? { pathGlobs: current.pathGlobs } : {}),
      };
    }

    if (activeGrant && !grants) {
      if (activeGrant.principal) {
        if (!effectivePrincipal || activeGrant.principal !== effectivePrincipal) {
          return { ok: false, reason: "CapabilityGrant principal mismatch." };
        }
      } else if (strictPrincipal) {
        return { ok: false, reason: "CapabilityGrant lacks required authenticated principal binding." };
      }
      if (effectiveTaskId && effectiveTaskId !== activeGrant.taskId) {
        return {
          ok: false,
          reason: `CapabilityGrant taskId mismatch (expected "${activeGrant.taskId}").`,
        };
      }
      if (activeGrant.revoked || now >= activeGrant.expiresAt || activeGrant.remainingInvocations <= 0) {
        return { ok: false, reason: "CapabilityGrant is revoked, expired, or exhausted." };
      }
      if (ctx.readOutsideText === true && activeGrant.allowUnderReadOutsideText !== true) {
        return {
          ok: false,
          reason: "CapabilityGrant does not permit execution under readOutsideText.",
        };
      }
      const toolAllowed =
        activeGrant.tools.includes(toolName) ||
        activeGrant.tools.some(
          (t) => t !== "*.*" && t.endsWith(".*") && t.length > 2 && toolName.startsWith(t.slice(0, -1)),
        );
      if (!toolAllowed) {
        return { ok: false, reason: `CapabilityGrant does not permit "${toolName}".` };
      }
      const pathGlobs = activeGrant.pathGlobs;
      if (PATH_BEARING_GRANT_TOOLS.has(toolName) && (!pathGlobs || pathGlobs.length === 0)) {
        return {
          ok: false,
          reason: `CapabilityGrant requires pathGlobs for path-bearing tool "${toolName}".`,
        };
      }
      if (pathGlobs && pathGlobs.length > 0) {
        if (paths.length === 0) {
          return {
            ok: false,
            reason: `CapabilityGrant requires matching paths for "${toolName}".`,
          };
        }
        const matchesTarget = (target: string): boolean => {
          const canon = canonicalizeGrantPathSync(target, {
            home: ctx.home,
            workspace: ctx.workspace,
          });
          return pathGlobs.some((glob) =>
            matchNormalizedGlob(canon, glob, { home: ctx.home, workspace: ctx.workspace }),
          );
        };
        const allMatch = paths.every((raw) => {
          if (!matchesTarget(raw)) return false;
          for (const target of extractCompositePathChainTargets(raw)) {
            if (!matchesTarget(target)) return false;
          }
          return true;
        });
        if (!allMatch) {
          return {
            ok: false,
            reason: `CapabilityGrant pathGlobs do not permit "${toolName}".`,
          };
        }
      }
      if (consume) {
        activeGrant.remainingInvocations -= 1;
      }
      return {
        ok: true,
        grantId: activeGrant.grantId,
        taskId: activeGrant.taskId,
        ...(activeGrant.pathGlobs ? { pathGlobs: activeGrant.pathGlobs } : {}),
      };
    }

    if (grants) {
      if (!effectiveTaskId) {
        return {
          ok: false,
          reason: "MCP invocation requires an explicit taskId bound to a CapabilityGrant.",
        };
      }
      const matched = grants.match({
        taskId: effectiveTaskId,
        ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
        ...(strictPrincipal ? { requirePrincipalMatch: true } : {}),
        toolName,
        paths,
        requiresPathMatch: true,
        readOutsideText: ctx.readOutsideText,
        home: ctx.home,
        workspace: ctx.workspace,
        now,
      });
      if (matched && (!consume || grants.consume(matched.grantId, now))) {
        return {
          ok: true,
          grantId: matched.grantId,
          taskId: effectiveTaskId,
          ...(matched.pathGlobs ? { pathGlobs: matched.pathGlobs } : {}),
        };
      }
      return { ok: false, reason: `No active CapabilityGrant permits "${toolName}".` };
    }

    return { ok: true };
}
