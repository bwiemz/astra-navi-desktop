/** Fixed names for the parts that can be repaired, in title and sentence form. */

export type TargetId =
  | { kind: "mcp"; serverId: string }
  | { kind: "brain" }
  | { kind: "voice" | "hearing"; host: "desktop" | "daemon" };

export type McpNameLookup = (id: string) => string | undefined;

export function targetKey(t: TargetId): string {
  if (t.kind === "mcp") return `mcp:${t.serverId}`;
  if (t.kind === "brain") return "brain";
  return `${t.kind}:${t.host}`;
}

function hostTitle(host: "desktop" | "daemon"): string {
  return host === "desktop" ? "desktop app" : "background service";
}

function mcpName(serverId: string, mcpNames?: McpNameLookup): string {
  return mcpNames?.(serverId) ?? serverId;
}

/** Title form, e.g. "Voice (desktop app)". */
export function partLabel(t: TargetId, mcpNames?: McpNameLookup): string {
  if (t.kind === "mcp") return mcpName(t.serverId, mcpNames);
  if (t.kind === "brain") return "Brain";
  const word = t.kind === "voice" ? "Voice" : "Hearing";
  return `${word} (${hostTitle(t.host)})`;
}

/** Sentence form, e.g. "my voice in the desktop app". */
export function partPhrase(t: TargetId, mcpNames?: McpNameLookup): string {
  if (t.kind === "mcp") return `the ${mcpName(t.serverId, mcpNames)} connection`;
  if (t.kind === "brain") return "my brain";
  return `my ${t.kind} in the ${hostTitle(t.host)}`;
}

const TOOL_PHRASES: Readonly<Record<string, string>> = {
  web_search: "web search",
  read_web_page: "reading a page",
  find_files: "finding files",
  read_file: "reading a file",
  run_command: "running a command",
  look_at_screen: "looking at the screen",
  listen_to_pc: "listening to the PC",
};

export function toolPhrase(tool: string): string {
  return (Object.hasOwn(TOOL_PHRASES, tool) ? TOOL_PHRASES[tool] : undefined) ?? "one of my tools";
}
