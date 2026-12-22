import { createHash } from "node:crypto";
import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import { stripFoldedBranchMarkup } from "../contextFolding.ts";
import type {
  OpenAiToolNameMap,
  OpenAiToolSpec,
  WireMessage,
} from "./types.ts";

const OPENAI_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Deterministically maps arbitrary internal tool names (including `mcp:server.tool`) to OpenAI-valid wire names. */
export function sanitizeOpenAiToolName(realName: string, forceHash = false): string {
  if (!forceHash && OPENAI_TOOL_NAME_RE.test(realName)) {
    return realName;
  }
  const cleaned = realName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "") || "tool";
  const hash = createHash("sha256").update(realName).digest("hex").slice(0, 8);
  if (!forceHash && cleaned.length <= 64 && OPENAI_TOOL_NAME_RE.test(cleaned)) {
    return cleaned;
  }
  const prefix = cleaned.slice(0, 55);
  return `${prefix}_${hash}`;
}

/** Builds a bijective mapping between internal tool names and OpenAI-compliant wire names (`^[a-zA-Z0-9_-]{1,64}$`). */
export function buildOpenAiToolNameMap(toolNames: Iterable<string>): OpenAiToolNameMap {
  const realToWire = new Map<string, string>();
  const wireToReal = new Map<string, string>();
  for (const realName of toolNames) {
    if (realToWire.has(realName)) continue;
    let wire = sanitizeOpenAiToolName(realName, false);
    if (wireToReal.has(wire)) {
      wire = sanitizeOpenAiToolName(realName, true);
    }
    let attempt = 1;
    while (wireToReal.has(wire)) {
      const suffix = `_${attempt}`;
      wire = `${wire.slice(0, 64 - suffix.length)}${suffix}`;
      attempt += 1;
    }
    realToWire.set(realName, wire);
    wireToReal.set(wire, realName);
  }
  return { realToWire, wireToReal };
}

/** Converts `node-llama-cpp` function definitions (including MCP tools) into OpenAI `tools`. */
export function convertFunctionsToOpenAiTools(
  functions: ChatSessionModelFunctions | undefined,
  nameMap?: OpenAiToolNameMap,
): OpenAiToolSpec[] {
  if (!functions) return [];
  const mapping = nameMap ?? buildOpenAiToolNameMap(Object.keys(functions));
  const out: OpenAiToolSpec[] = [];
  for (const [realName, fn] of Object.entries(functions)) {
    const rawParams = fn.params as Record<string, unknown> | undefined;
    const parameters: Record<string, unknown> =
      rawParams && typeof rawParams === "object"
        ? rawParams
        : { type: "object", properties: {} };
    const wireName = mapping.realToWire.get(realName) ?? sanitizeOpenAiToolName(realName);
    out.push({
      type: "function",
      function: {
        name: wireName,
        description: fn.description ?? "",
        parameters,
      },
    });
  }
  return out;
}

export function historyToWireMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
  nameMap?: OpenAiToolNameMap,
): WireMessage[] {
  const wire: WireMessage[] = [];
  if (systemPrompt.trim()) {
    wire.push({ role: "system", content: systemPrompt });
  }
  let callCounter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      const prev = wire.at(-1);
      if (prev && prev.role === "user") {
        prev.content = prev.content ? `${prev.content}\n\n${item.text}` : item.text;
      } else {
        wire.push({ role: "user", content: item.text });
      }
      continue;
    }
    if (item.type === "model") {
      let pendingTextParts: string[] = [];
      let pendingToolCalls: NonNullable<WireMessage["tool_calls"]> = [];
      let pendingToolResults: WireMessage[] = [];
      const flushPendingTools = (): void => {
        if (pendingToolCalls.length === 0) return;
        wire.push({
          role: "assistant",
          content: pendingTextParts.join("") || null,
          tool_calls: pendingToolCalls,
        });
        wire.push(...pendingToolResults);
        pendingTextParts = [];
        pendingToolCalls = [];
        pendingToolResults = [];
      };
      for (const part of item.response) {
        if (typeof part === "string") {
          const cleanPart = stripFoldedBranchMarkup(part);
          if (cleanPart.length === 0) continue;
          if (pendingToolCalls.length > 0) {
            flushPendingTools();
          }
          pendingTextParts.push(cleanPart);
        } else if (part.type === "functionCall") {
          callCounter += 1;
          const callId = `hist_call_${callCounter}`;
          const wireName = nameMap?.realToWire.get(part.name) ?? sanitizeOpenAiToolName(part.name);
          pendingToolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: wireName,
              arguments: JSON.stringify(part.params ?? {}),
            },
          });
          pendingToolResults.push({
            role: "tool",
            tool_call_id: callId,
            content:
              typeof part.result === "string"
                ? part.result
                : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (pendingToolCalls.length > 0) {
        flushPendingTools();
      } else if (pendingTextParts.length > 0) {
        wire.push({ role: "assistant", content: pendingTextParts.join("") });
      }
    }
  }
  return wire;
}

export function scrubJsonValueStrings(
  value: unknown,
  scrub: (text: string) => string,
  depth = 0,
): unknown {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonValueStrings(item, scrub, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubJsonValueStrings(v, scrub, depth + 1);
    }
    return out;
  }
  return value;
}

export function scrubSerializedJsonArguments(
  rawArgs: string,
  scrub: (text: string) => string,
): string {
  if (!rawArgs) return rawArgs;
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    return JSON.stringify(scrubJsonValueStrings(parsed, scrub));
  } catch {
    return scrub(rawArgs);
  }
}
