import { randomUUID } from "node:crypto";
import { RequestPathDepthError } from "../capabilityGrants.ts";
import { withPathCheckMemo } from "../pathCheckMemo.ts";
import { withoutSecrets } from "../secrets.ts";
import { checkAndConsumeMcpGrant } from "./grantCheck.ts";
import {
  DEFAULT_SEARCH_LIMIT,
  EXPOSED_TOOLS,
  classifyOutboundMcpOperation,
  extractRequestPaths,
  extractRequestTaskId,
  getRpcBlockReason,
  isEpisodeAllowedForRequest,
  isSensitiveFilePattern,
  sanitizeMemoryRecord,
} from "./policyFilters.ts";
import type {
  AuthenticatedMcpIdentity,
  JsonRpcRequest,
  McpRpcHost,
  McpRpcResult,
} from "./types.ts";

export async function handleMcpRpc(
  host: McpRpcHost,
  rpc: JsonRpcRequest,
  sessionId?: string,
  authIdentity?: AuthenticatedMcpIdentity,
): Promise<McpRpcResult> {
    const id = rpc.id;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params =
      typeof rpc.params === "object" && rpc.params !== null && !Array.isArray(rpc.params)
        ? rpc.params
        : {};

    if (id === undefined || method === "notifications/initialized") {
      return { hasResponse: false };
    }

    if (method === "initialize") {
      if (extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in initialize.",
            },
          },
        };
      }
      const sid = randomUUID();
      const identity: AuthenticatedMcpIdentity = authIdentity ?? host.resolveStdioIdentity();
      const boundTaskId =
        identity.taskId ?? host.options.taskId?.trim() ?? host.options.activeGrant?.taskId ?? null;
      if (host.sessionAuth.size >= 4096) {
        const oldest = host.sessionAuth.keys().next().value;
        if (oldest !== undefined) host.sessionAuth.delete(oldest);
      }
      host.sessionAuth.set(sid, {
        tokenId: identity.tokenId,
        principal: identity.principal,
        taskId: boundTaskId,
        strictPrincipal: identity.strictPrincipal,
        scopes: identity.scopes,
        memoryScope: identity.memoryScope,
      });
      return {
        hasResponse: true,
        issuedSessionId: sid,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: host.protocolVersion,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: host.serverInfo,
          },
        },
      };
    }

    if (method === "tools/list") {
      if (extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in tools/list.",
            },
          },
        };
      }
      if (sessionId !== undefined) {
        const session = host.sessionAuth.get(sessionId);
        if (!session) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Unknown or expired MCP session." },
            },
          };
        }
        if (
          authIdentity &&
          (session.principal !== authIdentity.principal || session.tokenId !== authIdentity.tokenId)
        ) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "MCP session principal mismatch." },
            },
          };
        }
      }
      const identity = authIdentity ?? host.resolveStdioIdentity();
      const visibleTools = EXPOSED_TOOLS.filter((tool) => {
        if (tool.name === "memory_search" || tool.name === "memory_get") {
          return host.hasScope(identity, "read:memory");
        }
        if (tool.name === "episodic_search") {
          return (
            identity.memoryScope.allowEpisodes &&
            (host.hasScope(identity, "read:episodes") || host.hasScope(identity, "read:memory"))
          );
        }
        return false;
      });
      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: visibleTools,
          },
        },
      };
    }

    if (method === "resources/list") {
      if (extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in resources/list.",
            },
          },
        };
      }
      const ctx = host.resolvePolicyContext();
      const blockReason = getRpcBlockReason(ctx, Boolean(host.options.grants || host.options.activeGrant));
      if (blockReason) {
        host.recordAudit("mcp_server:resources/list", blockReason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? host.resolveStdioIdentity();
      const canReadMemory = host.hasScope(identity, "read:memory");
      const canReadCoach = host.hasScope(identity, "read:coach");
      if (!canReadMemory && !canReadCoach) {
        host.recordAudit("mcp_server:resources/list", "Insufficient token scope", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Insufficient token scope for MCP resources/list." },
          },
        };
      }

      const reqTaskId = extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = extractRequestPaths(params);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          host.recordAudit("mcp_server:resources/list", err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const grantCheck = checkAndConsumeMcpGrant(host, 
        "memory_read",
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        false,
        authIdentity,
      );
      if (!grantCheck.ok) {
        host.recordAudit("mcp_server:resources/list", grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      const resources = canReadMemory
        ? host.listFilteredMemories(ctx, grantCheck.pathGlobs, identity).map((m) => ({
            uri: `astra://memory/${m.id}`,
            name: `memory:${m.id}`,
            description: withoutSecrets(m.text).slice(0, 140),
            mimeType: "application/json",
          }))
        : [];

      const coachSession = canReadCoach ? host.options.coach?.getSession() : undefined;
      if (coachSession) {
        resources.push({
          uri: "astra://coach/current",
          name: "coach:current",
          description: withoutSecrets(`GuidedCoach: ${coachSession.task}`).slice(0, 140),
          mimeType: "text/plain",
        });
      }

      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          result: { resources },
        },
      };
    }

    if (method === "resources/read") {
      if (extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in resources/read.",
            },
          },
        };
      }
      const uri = typeof params["uri"] === "string" ? params["uri"].trim() : "";
      const ctx = host.resolvePolicyContext();
      const blockReason = getRpcBlockReason(ctx, Boolean(host.options.grants || host.options.activeGrant));
      if (blockReason) {
        host.recordAudit("mcp_server:resources/read", `${blockReason}: ${uri}`, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? host.resolveStdioIdentity();
      if (uri.startsWith("astra://coach/")) {
        if (!host.hasScope(identity, "read:coach")) {
          host.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Insufficient token scope for coach resource." },
            },
          };
        }
      } else if (uri.startsWith("astra://memory/")) {
        if (!host.hasScope(identity, "read:memory")) {
          host.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: "Insufficient token scope for memory resource." },
            },
          };
        }
      } else if (!host.hasScope(identity, "read:memory") && !host.hasScope(identity, "read:coach")) {
        host.recordAudit("mcp_server:resources/read", `Insufficient scope for ${uri}`, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: "Insufficient token scope for MCP resources/read." },
          },
        };
      }

      const reqTaskId = extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = extractRequestPaths(params);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          host.recordAudit("mcp_server:resources/read", err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const seqGuard = host.getSequenceGuard(ctx);
      const readClassified = classifyOutboundMcpOperation("resources/read", { uri }, ctx);
      const readSeqEval = seqGuard.evaluate("mcp_server:resources/read", { uri }, {
        context: ctx,
        classified: readClassified,
      });
      if (readSeqEval.blocked) {
        host.recordAudit(
          "mcp_server:resources/read",
          readSeqEval.reason ?? "Blocked by ToolSequenceGuard",
          "refused",
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: readSeqEval.reason ?? "Blocked by ToolSequenceGuard.",
            },
          },
        };
      }

      const grantCheck = checkAndConsumeMcpGrant(host, 
        "memory_read",
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        true,
        authIdentity,
      );
      if (!grantCheck.ok) {
        host.recordAudit("mcp_server:resources/read", grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      if (uri.startsWith("astra://coach/")) {
        const session = host.options.coach?.getSession();
        if (!session) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "No active GuidedCoach session." },
            },
          };
        }
        const written = seqGuard.record("mcp_server:resources/read", { uri }, {
          context: ctx,
          classified: readClassified,
        });
        const text = withoutSecrets(
          [
            `Task: ${session.task}`,
            ...session.steps.map(
              (s) => `Step ${s.stepIndex + 1}: ${s.title} — ${s.instruction} (${s.ariaAnnouncement})`,
            ),
          ].join("\n"),
        );
        seqGuard.refresh(written);
        host.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "text/plain", text }],
            },
          },
        };
      }

      if (uri.startsWith("astra://memory/")) {
        const memId = uri.slice("astra://memory/".length);
        const found = host.memory?.get(memId);
        if (!found || !host.isMemoryAllowed(found, ctx, grantCheck.pathGlobs, identity)) {
          host.recordAudit(
            "mcp_server:resources/read",
            `Denied or missing resource ${uri}`,
            "refused",
            grantCheck.grantId,
            grantCheck.taskId,
          );
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "Memory resource not found or excluded." },
            },
          };
        }
        const written = seqGuard.record("mcp_server:resources/read", { uri }, {
          context: ctx,
          classified: readClassified,
        });
        const payload = JSON.stringify(sanitizeMemoryRecord(found));
        seqGuard.refresh(written);
        host.recordAudit("mcp_server:resources/read", `Read ${uri}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "application/json", text: payload }],
            },
          },
        };
      }

      return {
        hasResponse: true,
        response: {
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Unknown MCP resource URI "${uri}".` },
        },
      };
    }

    if (method === "tools/call") {
      if (extractRequestTaskId(params) !== undefined) {
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: client-supplied taskId is not permitted in tools/call.",
            },
          },
        };
      }
      const toolName = typeof params["name"] === "string" ? params["name"].trim() : "";
      const args =
        typeof params["arguments"] === "object" &&
        params["arguments"] !== null &&
        !Array.isArray(params["arguments"])
          ? (params["arguments"] as Record<string, unknown>)
          : {};

      const exposed = EXPOSED_TOOLS.find((t) => t.name === toolName);
      if (!exposed) {
        host.recordAudit(`mcp_server:${toolName || "unknown"}`, "Blocked unexposed tool", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: `Tool "${toolName}" is not exposed by Astra McpServer.`,
            },
          },
        };
      }
      const exposedProps =
        typeof exposed.inputSchema["properties"] === "object" &&
        exposed.inputSchema["properties"] !== null &&
        !Array.isArray(exposed.inputSchema["properties"])
          ? (exposed.inputSchema["properties"] as Record<string, unknown>)
          : {};
      if (
        !Object.prototype.hasOwnProperty.call(exposedProps, "taskId") &&
        Object.prototype.hasOwnProperty.call(args, "taskId") &&
        args["taskId"] !== undefined
      ) {
        host.recordAudit(`mcp_server:${toolName}`, "Client-supplied arguments.taskId rejected", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Invalid params: client-supplied arguments.taskId is not permitted for "${toolName}".`,
            },
          },
        };
      }

      const ctx = host.resolvePolicyContext();
      const blockReason = getRpcBlockReason(ctx, Boolean(host.options.grants || host.options.activeGrant));
      if (blockReason) {
        host.recordAudit(`mcp_server:${toolName}`, blockReason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: blockReason },
          },
        };
      }

      const identity = authIdentity ?? host.resolveStdioIdentity();
      if (toolName === "memory_search" || toolName === "memory_get") {
        if (!host.hasScope(identity, "read:memory")) {
          host.recordAudit(`mcp_server:${toolName}`, "Insufficient token scope", "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: `Insufficient token scope for "${toolName}".` },
            },
          };
        }
      } else if (toolName === "episodic_search") {
        if (
          !identity.memoryScope.allowEpisodes ||
          (!host.hasScope(identity, "read:episodes") && !host.hasScope(identity, "read:memory"))
        ) {
          host.recordAudit(`mcp_server:${toolName}`, "Insufficient token scope or episodes disabled", "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32003,
                message: "Insufficient token scope or episode access disabled for token.",
              },
            },
          };
        }
      }

      const seqGuard = host.getSequenceGuard(ctx);
      const toolClassified = classifyOutboundMcpOperation(toolName, args, ctx);
      const seqEval = seqGuard.evaluate(`mcp_server:${toolName}`, args, {
        context: ctx,
        classified: toolClassified,
      });
      if (seqEval.blocked) {
        host.recordAudit(`mcp_server:${toolName}`, seqEval.reason ?? "Blocked by sequenceGuard", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: seqEval.reason ?? "Blocked by ToolSequenceGuard.",
            },
          },
        };
      }

      if (
        isSensitiveFilePattern(args["filePattern"], ctx) ||
        isSensitiveFilePattern(params["filePattern"], ctx)
      ) {
        host.recordAudit(`mcp_server:${toolName}`, "Blocked sensitive filePattern", "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32003,
              message: `Refused sensitive filePattern for "${toolName}".`,
            },
          },
        };
      }

      const reqTaskId = extractRequestTaskId(params);
      let reqPaths: string[];
      try {
        reqPaths = extractRequestPaths(params, args);
      } catch (err) {
        if (err instanceof RequestPathDepthError) {
          host.recordAudit(`mcp_server:${toolName}`, err.message, "refused");
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32003, message: err.message },
            },
          };
        }
        throw err;
      }
      const grantCheck = checkAndConsumeMcpGrant(host, 
        toolName,
        ctx,
        reqTaskId,
        reqPaths,
        sessionId,
        true,
        authIdentity,
      );
      if (!grantCheck.ok) {
        host.recordAudit(`mcp_server:${toolName}`, grantCheck.reason, "refused");
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: grantCheck.reason },
          },
        };
      }

      const recordedSeq = seqGuard.record(`mcp_server:${toolName}`, args, {
        context: ctx,
        classified: toolClassified,
      });

      if (toolName === "memory_search") {
        const query = typeof args["query"] === "string" ? args["query"].trim() : "";
        const limit =
          typeof args["limit"] === "number" && Number.isFinite(args["limit"])
            ? Math.max(1, Math.min(25, Math.trunc(args["limit"])))
            : DEFAULT_SEARCH_LIMIT;

        // One batch of checks: a path shared by many hits is resolved once (pathCheckMemo).
        const { matches, episodeMatches } = withPathCheckMemo(() => {
          const seenIds = new Set<string>();
          const rejectedIds = new Set<string>();
          const matches: Record<string, unknown>[] = [];
          if (host.memory && query) {
            for (const hit of host.memory.search(query, limit * 2)) {
              if (seenIds.has(hit.id) || rejectedIds.has(hit.id)) continue;
              if (!host.isMemoryAllowed(hit, ctx, grantCheck.pathGlobs, identity)) {
                rejectedIds.add(hit.id);
                continue;
              }
              seenIds.add(hit.id);
              matches.push(sanitizeMemoryRecord(hit));
            }
            const lowerQ = query.toLowerCase();
            for (const candidate of host.memory.all()) {
              if (matches.length >= limit) break;
              if (seenIds.has(candidate.id) || rejectedIds.has(candidate.id)) continue;
              if (
                !candidate.text.toLowerCase().includes(lowerQ) &&
                !candidate.tags.some((t) => t.toLowerCase().includes(lowerQ))
              ) {
                continue;
              }
              if (!host.isMemoryAllowed(candidate, ctx, grantCheck.pathGlobs, identity)) {
                rejectedIds.add(candidate.id);
                continue;
              }
              seenIds.add(candidate.id);
              matches.push(sanitizeMemoryRecord(candidate));
            }
          }

          const episodeMatches =
            host.episodicGraph && query && identity.memoryScope.allowEpisodes
              ? host.episodicGraph
                  .queryEpisodes({
                    query,
                    limit: Math.min(200, limit * 5),
                    includeInvalidated: false,
                    includeOutsideTainted: false,
                    exclusionPolicy: host.getExclusionPolicy(),
                  })
                  .filter((ep) => isEpisodeAllowedForRequest(ep, ctx, host.getExclusionPolicy(), grantCheck.pathGlobs))
                  .slice(0, limit)
                  .map((ep) => ({
                    id: ep.id,
                    kind: ep.kind,
                    summary: withoutSecrets(ep.summary),
                    at: ep.at,
                    activeApp: ep.activeApp,
                  }))
              : [];
          return { matches, episodeMatches };
        });

        const payload = {
          memories: matches.slice(0, limit),
          episodes: episodeMatches,
        };
        seqGuard.refresh(recordedSeq);
        host.recordAudit(
          `mcp_server:${toolName}`,
          `query=${query.slice(0, 80)}`,
          "done",
          grantCheck.grantId,
          grantCheck.taskId,
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          },
        };
      }

      if (toolName === "memory_get") {
        const memId = typeof args["id"] === "string" ? args["id"].trim() : "";
        const found = memId ? host.memory?.get(memId) : undefined;
        if (!found || !host.isMemoryAllowed(found, ctx, grantCheck.pathGlobs, identity)) {
          host.recordAudit(
            `mcp_server:${toolName}`,
            `Denied or missing id=${memId}`,
            "refused",
            grantCheck.grantId,
            grantCheck.taskId,
          );
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32002, message: "Memory record not found or excluded." },
            },
          };
        }
        const clean = sanitizeMemoryRecord(found);
        seqGuard.refresh(recordedSeq);
        host.recordAudit(`mcp_server:${toolName}`, `id=${memId}`, "done", grantCheck.grantId, grantCheck.taskId);
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(clean) }],
              structuredContent: clean,
            },
          },
        };
      }

      if (toolName === "episodic_search") {
        if (!host.episodicGraph) {
          return {
            hasResponse: true,
            response: {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ episodes: [] }) }],
                structuredContent: { episodes: [] },
              },
            },
          };
        }
        const limit =
          typeof args["limit"] === "number" && Number.isFinite(args["limit"])
            ? Math.max(1, Math.min(25, Math.trunc(args["limit"])))
            : DEFAULT_SEARCH_LIMIT;
        const episodes = host.episodicGraph
          .queryEpisodes({
            ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
            ...(typeof args["participant"] === "string" ? { participant: args["participant"] } : {}),
            ...(typeof args["filePattern"] === "string" ? { filePattern: args["filePattern"] } : {}),
            ...(typeof args["app"] === "string" ? { app: args["app"] } : {}),
            limit: Math.min(200, limit * 5),
            includeInvalidated: false,
            includeOutsideTainted: false,
            exclusionPolicy: host.getExclusionPolicy(),
          })
          .filter((ep) => isEpisodeAllowedForRequest(ep, ctx, host.getExclusionPolicy(), grantCheck.pathGlobs))
          .slice(0, limit)
          .map((ep) => ({
            id: ep.id,
            at: ep.at,
            kind: ep.kind,
            activeApp: ep.activeApp,
            mode: ep.mode,
            summary: withoutSecrets(ep.summary),
          }));
        seqGuard.refresh(recordedSeq);
        host.recordAudit(
          `mcp_server:${toolName}`,
          `episodes=${episodes.length}`,
          "done",
          grantCheck.grantId,
          grantCheck.taskId,
        );
        return {
          hasResponse: true,
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ episodes }) }],
              structuredContent: { episodes },
            },
          },
        };
      }
    }

    return {
      hasResponse: true,
      response: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method "${method}" not found.` },
      },
    };
}
