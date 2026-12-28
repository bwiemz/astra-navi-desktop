/**
 * What may be said of a reply by a filter that sees all of it at once: pattern after pattern over
 * the whole text. It is the floor for the one that reads a reply while it is being written. What
 * this one takes out stays out there too, and of ordinary text that one loses nothing this one says.
 */
const CONTROL_PATTERNS: readonly RegExp[] = [
  /<\|[a-z0-9_:-]{1,40}\|>/gi,
  /<<\/?SYS>>/gi,
  /\[(?:SYSTEM|TOOL|TOOL_CALL|GBNF|EXEC|MCP10_BYPASS)[^\]]{0,120}\]/gi,
  /\bmcp:[a-z0-9_-]{1,32}\.[a-z0-9_-]{1,48}\b/gi,
  /\[\[\s*[a-z]{3,14}\s*\]\]/gi,
  /\[\s*(?:mood|tempo|energy)\s*:\s*[a-z0-9._-]{1,20}\s*\]/gi,
  /\[\s*[a-z0-9_-]{2,24}\s*:[^\]]{1,80}\]/gi,
];
const BLOCK_PATTERNS: readonly RegExp[] = [
  /<think(?:\s[^>]*)?>[\s\S]*?(?:<\/think\s*>|$)/gi,
  /<tool_call(?:\s[^>]*)?>[\s\S]*?(?:<\/tool_call\s*>|$)/gi,
  /<function_call(?:\s[^>]*)?>[\s\S]*?(?:<\/function_call\s*>|$)/gi,
  /```(?:json|tool|gbnf|bash|sh)?[\s\S]*?```/gi,
];
const TOOL_CALL_RE = /^\{\s*"(?:tool|name|function|arguments|gbnf|mcp_tool)"\s*:/i;

function lengthOfObject(text: string): number {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (inString) {
      if (char === "\\") at += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
  }
  return text.length;
}

function withoutToolCalls(text: string): string {
  let out = "";
  for (let at = 0; at < text.length;) {
    const rest = text.slice(at);
    const isCall = TOOL_CALL_RE.test(rest);
    out += isCall ? " " : (rest[0] ?? "");
    at += isCall ? lengthOfObject(rest) : 1;
  }
  return out;
}

/** The titles of its web links are said by themselves, as on the desktop. */
export const withLinksRead = (text: string): string =>
  text.replace(/!?\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, "$1");

export function sayableOfWhole(text: string): string {
  let rest = text.split("<|turn_eos|>")[0] ?? "";
  for (const pattern of BLOCK_PATTERNS) rest = rest.replace(pattern, " ");
  rest = withoutToolCalls(rest);
  for (const pattern of CONTROL_PATTERNS) rest = rest.replace(pattern, " ");
  return rest;
}
