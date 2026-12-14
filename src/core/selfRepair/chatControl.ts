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
  /**
   * A retry: the part is checked again at once, and repaired if it is still broken. Her brain
   * (`brain`) is checked by her next reply instead: its probe reads how her last turn went.
   */
  | { kind: "retrying"; brain?: boolean }
  /**
   * A retry of a part whose job is already running: nothing new is started, and nothing else is
   * done (a brain job's stand-in keeps standing in, unlike `astra repair retry`, which ends it).
   * `attempt` counts the whole run's tries, as the Repair log does.
   */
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
  /**
   * True when a retry or stop of `key` is refused whatever is running: self-repair off, safe mode,
   * the desktop's parts, not hers, or the host not running. So no question is put for it first.
   */
  refuses(key: string): boolean;
}

/**
 * The question her brain's retry puts first (G24 Q1): it ends the smaller brain or built-in engine
 * standing in, so her replies go back to the server that was failing. Here, not in `report.ts`, so
 * the permission rules that put it import nothing of the repair log.
 */
export const BRAIN_RETRY_ASK =
  "This tries her own brain again: her replies move back to it from her built-in engine or a smaller brain, if one is standing in. If it still fails, her repairs move them off it again.";

/**
 * The question any repair_part call puts once text from outside has been read in this conversation
 * (a page, a file, a tool's answer, what the PC showed or played): that text could have asked for
 * the call, so his yes is the OK. Never remembered.
 */
export const REPAIR_AFTER_OUTSIDE_TEXT_ASK =
  "She has read text from outside in this conversation (a page, a file, a tool's answer, or what the PC showed or played), so she checks with you before she starts or stops a repair.";

/**
 * Words that name her parts, in her three languages. Japanese and Chinese are matched a character at
 * a time (see `plain`), since they are written without spaces, so each name there is a whole word of
 * two or more characters: one character alone sits inside too many others (脑 in 电脑, "computer").
 * "talking" and "speaking" are left out: "stop talking" is about her reply, not her voice's repair.
 */
const BRAIN_NAMES: readonly string[] = [
  "brain",
  "model",
  "llama",
  "頭脳",
  "ブレイン",
  "大脑",
  "脑子",
];
const VOICE_NAMES: readonly string[] = ["voice", "speech", "tts", "音声", "语音"];
const HEARING_NAMES: readonly string[] = [
  "hearing",
  "ears",
  "listening",
  "microphone",
  "mic",
  "transcription",
  "whisper",
  "聴覚",
  "マイク",
  "听力",
  "听觉",
  "麦克风",
];
/**
 * Words that ask for each action. His words must hold one for the action called, so text from
 * elsewhere that names the part cannot turn his "why does Files keep crashing" into a stop. The stop
 * list is narrow on purpose, since a stop is the call injected text would want: no "end" or "quit"
 * ("Notes quit at the end of the day"), and in Japanese and Chinese only with the repair itself
 * ("停止" alone is also "stopped working").
 */
const STOP_WORDS: readonly string[] = [
  "stop",
  "cancel",
  "halt",
  "abort",
  "修理をやめ",
  "修復をやめ",
  "直すのをやめ",
  "修理を止め",
  "修理を中止",
  "停止修复",
  "停止修理",
  "中止修复",
  "别修",
  "别再修",
  "不要修",
  "不要再修",
];
const RETRY_WORDS: readonly string[] = [
  "again",
  "retry",
  "try",
  "fix",
  "fixing",
  "repair",
  "repairing",
  "restart",
  "reconnect",
  "another",
  "もう一度",
  "直して",
  "直す",
  "修理して",
  "修復して",
  "重试",
  "再试",
  "修复",
  "修理",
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

/**
 * Lower case, with every run of anything but letters and digits made one space, and each Japanese
 * or Chinese character made a word of its own: those are written without spaces, so a name of them
 * is found as the same characters in a row, and a name in Latin letters is found beside them.
 */
function plain(text: string): string {
  return ` ${text
    .toLowerCase()
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc])/gu, " $1 ")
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

/**
 * The part `given` names, as the model gave it: its label in any case, or its key. One lookup for
 * the tool and the question it puts first, so the two can never pick different parts.
 */
export function findPart(
  parts: readonly RepairChatPart[],
  given: string | null,
): RepairChatPart | undefined {
  const wanted = (given ?? "").trim().toLowerCase();
  if (wanted.length === 0) return undefined;
  return parts.find((part) => part.label.trim().toLowerCase() === wanted || part.key === wanted);
}

/**
 * True when his own words ask for `action`: a stop word for "stop", a try-again word and no stop
 * word for "retry". Like `namedIn`, `words` must be his alone.
 */
export function asksFor(action: string, words: string): boolean {
  if (action === "stop") return namedIn(words, STOP_WORDS);
  // "Stop repairing X" holds a try-again word too ("repairing"), and a retry would lift his stop's
  // hold: words that ask for a stop ask for no retry.
  if (action === "retry") return namedIn(words, RETRY_WORDS) && !namedIn(words, STOP_WORDS);
  return false;
}

/**
 * Parts whose title forms are the same (an MCP server he named "Brain", or two servers with one
 * name) get the server's id after the name, so each label picks out one part and a server is never
 * taken for her brain. Her own parts keep their names, and "Brain" is never a server's, even while
 * her brain is not one of her parts.
 */
export function distinctLabels(parts: readonly RepairChatPart[]): RepairChatPart[] {
  const own = parts.filter((part) => !part.key.startsWith("mcp:"));
  const taken = new Set(["brain", ...own.map((part) => part.label.trim().toLowerCase())]);
  const servers = parts.filter((part) => part.key.startsWith("mcp:"));
  const counts = new Map<string, number>();
  for (const part of servers) {
    const label = part.label.trim().toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [
    ...own,
    ...servers.map((part) => {
      const label = part.label.trim().toLowerCase();
      if (!taken.has(label) && counts.get(label) === 1) return part;
      return { ...part, label: `${part.label} (${part.key.slice("mcp:".length)})` };
    }),
  ];
}
