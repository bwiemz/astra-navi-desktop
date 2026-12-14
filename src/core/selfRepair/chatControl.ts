/**
 * G24: what she may do about her repairs from chat or by voice (`repair_part`), and the rule that
 * only his own words start or stop one. Pure: the daemon's self-repair host does the work
 * (`selfRepairSubsystem.ts`), and what she is told back is in `report.ts`.
 *
 * Nothing new can be repaired from chat. A retry is the CLI's `astra repair retry` pressed for
 * him: the same fixed ladder, gates, journal and report. A stop ends one running job.
 */
import { partLabel, targetKey, type McpNameLookup, type TargetId } from "./labels.ts";

/** One part she may name in `repair_part`. */
export interface RepairChatPart {
  /** The target key, as `astra repair` takes it: `mcp:<id>`, `brain`, `voice:daemon`, ... */
  key: string;
  /** Title form, from his live config: what the tool's `part` takes. */
  label: string;
  /** Words that name it when he speaks; one must be in his own words for the call to go ahead. */
  names: readonly string[];
}

/** What came of a call, as the host reports it. `report.ts` turns it into her fixed words. */
export type RepairChatOutcome =
  /** A retry: the part is checked again at once, and repaired if it is still broken. */
  | { kind: "retrying" }
  /** A retry of a part whose job is already running: nothing new is started. */
  | { kind: "already"; attempt: number; maxAttempts: number }
  /** A stop: the running job was ended. */
  | { kind: "stopped" }
  /** A stop with no job running for the part. */
  | { kind: "not-running" }
  | { kind: "off" }
  | { kind: "safe-mode" }
  /** Her voice or hearing in the desktop app: only the desktop app repairs those. */
  | { kind: "desktop" }
  /** Self-repair is not running in her daemon (not started yet, or stopped). */
  | { kind: "host-down" }
  /** Not one of her parts. */
  | { kind: "unknown" }
  /** The retry did not go through (her brain's stand-in did not let go). */
  | { kind: "failed" };

/** What her self-repair host offers her chat, while it runs. */
export interface RepairChatControl {
  /** Her parts now, in his config's words. Empty: `repair_part` is not offered. */
  parts(): readonly RepairChatPart[];
  retry(key: string): Promise<RepairChatOutcome>;
  stop(key: string): RepairChatOutcome;
}

/**
 * The question her brain's retry puts first (G24 Q1): it ends the smaller brain or built-in engine
 * standing in, so her replies go back to the server that was failing. Here, not in `report.ts`, so
 * the permission rules that put it import nothing of the repair log.
 */
export const BRAIN_RETRY_ASK =
  "This tries her brain's server again: her replies move back to it from her built-in engine or a smaller brain, if one is standing in. If it still won't start, her repairs move them off it again.";

const BRAIN_NAMES: readonly string[] = ["brain", "model", "llama"];
const VOICE_NAMES: readonly string[] = ["voice", "speech", "speaking", "talking", "tts"];
const HEARING_NAMES: readonly string[] = [
  "hearing",
  "ears",
  "listening",
  "microphone",
  "mic",
  "transcription",
  "whisper",
];
/** Words in a server's name that name nothing in particular. */
const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  "the",
  "mcp",
  "server",
  "servers",
  "connection",
  "tool",
  "tools",
  "app",
  "and",
  "for",
]);

/** Lower case, with every run of anything but letters and digits made one space. */
function plain(text: string): string {
  return ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/** The words that name a part when he speaks of it. */
export function chatPartNames(t: TargetId, mcpNames?: McpNameLookup): string[] {
  if (t.kind === "brain") return [...BRAIN_NAMES];
  if (t.kind !== "mcp") return t.kind === "voice" ? [...VOICE_NAMES] : [...HEARING_NAMES];
  const name = mcpNames?.(t.serverId) ?? t.serverId;
  const words = plain(name)
    .trim()
    .split(" ")
    .filter((word) => word.length >= 3 && !GENERIC_NAME_WORDS.has(word));
  return [...new Set([name, t.serverId, ...words].map((n) => plain(n).trim()))].filter(
    (n) => n.length > 0,
  );
}

/** One part for `repair_part`, named from his live config. */
export function chatPart(t: TargetId, mcpNames?: McpNameLookup): RepairChatPart {
  return { key: targetKey(t), label: partLabel(t, mcpNames), names: chatPartNames(t, mcpNames) };
}

/**
 * True when his own words name the part: one of its names, as whole words, anywhere in them.
 * `words` must be his alone (`ownerWordsOf`): an event, a job's carry-on text, a web page, an MCP
 * result or her own words read back never are.
 */
export function namedIn(words: string, names: readonly string[]): boolean {
  const said = plain(words);
  return names.some((name) => {
    const wanted = plain(name);
    return wanted.trim().length > 0 && said.includes(wanted);
  });
}

/** True when his own words name her brain (for the question her brain's retry asks first). */
export function namesBrain(words: string): boolean {
  return namedIn(words, BRAIN_NAMES);
}

/** True when `part`, as the model gave it, is her brain: its title form or its key. */
export function isBrainPart(part: string | null): boolean {
  const given = (part ?? "").trim().toLowerCase();
  return given === "brain";
}
