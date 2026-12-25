import type { CommandKind } from "./commandKinds.ts";
import { isCodeRunTestsToolName } from "./ideBridge/testPreview.ts";
import { isCalmKey } from "./operateRules.ts";
import { onlyReads } from "./permissions/requestsAndState.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";

/** Runs another tool under the name it is given (`deferredToolCatalog.ts`). */
const INVOKE_TOOL = "invoke_tool";
/** Looks up tools for it. */
const TOOL_SEARCH = "tool_search";

export interface Call {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export function argumentsOf(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

/** The tool a call really runs, and what it is given. */
export function realCall(toolName: string, args: Record<string, unknown>): Call {
  const inner = args["name"];
  return toolName === INVOKE_TOOL && typeof inner === "string"
    ? { toolName: inner.trim(), args: argumentsOf(args["arguments"]) }
    : { toolName, args };
}

/** True when a call only looks, so making it again after a hand-over is always safe. */
export function isReadOnlyClusterToolCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return toolName === TOOL_SEARCH || onlyReads(toolName, args);
}

/** What making a call to anything but the shell a second time would do (see `CommandKind`). */
export function toolCallKind({ toolName, args }: Call): CommandKind {
  if (isCodeRunTestsToolName(toolName)) return "again";
  const action = args["action"];
  switch (toolName) {
    case TOOLS_DEF.operate:
      // A text is known by what it says. What a key or a button does depends on where things
      // stand by then: the next "tab" is another field, the next "enter" another message.
      if (action === "type" || action === "fill") return "change";
      return action === "scroll" || (action === "key" && isCalmKey(String(args["keys"] ?? "")))
        ? "again"
        : "unsure";
    case TOOLS_DEF.sound:
      return action === "next" || action === "previous" || action === "play_pause"
        ? "unsure"
        : "again";
    case TOOLS_DEF.windows:
      return action === "close" ? "change" : "again";
    case TOOLS_DEF.activateSkill:
      // It reads text from outside, which the tool itself has to mark as that each time.
      return "look";
    default:
      return "change";
  }
}
