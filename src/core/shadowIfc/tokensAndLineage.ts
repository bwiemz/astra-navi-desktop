import { withoutSecrets } from "../secrets.ts";
import { extractArgStrings, getArgString, normalizeSlash } from "./latticeAndLabels.ts";
import type { IfcValueLabel, TaintLineageEntry, TaintLineageKind } from "./types.ts";

export function classifyLineageKind(toolName: string): TaintLineageKind {
  if (toolName.startsWith("webmcp:")) return "webmcp";
  if (toolName.startsWith("mcp:")) return "mcp";
  if (toolName.startsWith("plugin:")) return "plugin";
  if (
    toolName === "read_web_page" ||
    toolName === "web_search" ||
    toolName === "fetch_url" ||
    toolName === "research"
  ) {
    return "web";
  }
  if (toolName === "browser_tab" || toolName === "signal:browser_dom") return "browser";
  if (toolName === "look_at_screen" || toolName.startsWith("signal:visual:")) return "visual";
  if (
    toolName === "listen_to_pc" ||
    toolName === "summarize_lecture" ||
    toolName === "signal:audio_transcript"
  ) {
    return "audio";
  }
  if (toolName === "clipboard" || toolName === "signal:clipboard") return "clipboard";
  if (toolName === "read_file" || toolName === "signal:outside_file") return "file";
  return "other";
}

export function extractSafeSourceLabel(
  toolName: string,
  args: unknown,
  label: IfcValueLabel,
  kind: TaintLineageKind,
): string {
  const urlArg =
    getArgString(args, "url") || getArgString(args, "target") || getArgString(args, "origin");
  if (urlArg && /^https?:\/\//i.test(urlArg)) {
    try {
      const parsed = new URL(urlArg);
      return parsed.hostname.toLowerCase();
    } catch {
      // fall through
    }
  }
  if (toolName.startsWith("webmcp:")) {
    const firstSource = label.taintSources[0] ?? toolName;
    const stripped = firstSource.replace(/^webmcp:/i, "");
    if (/^https?:\/\//i.test(stripped)) {
      try {
        return new URL(stripped).hostname.toLowerCase();
      } catch {
        return withoutSecrets(stripped).slice(0, 80);
      }
    }
    return withoutSecrets(stripped).slice(0, 80);
  }
  if (toolName.startsWith("mcp:")) {
    return withoutSecrets(toolName.slice(4)).slice(0, 80);
  }
  if (toolName === "read_file") {
    const p = getArgString(args, "path");
    const base = extractBasenameLower(p);
    if (base) return withoutSecrets(base).slice(0, 80);
    return "external file";
  }
  if (toolName.startsWith("signal:visual:")) {
    const app = withoutSecrets(toolName.slice("signal:visual:".length)).trim();
    return app ? `screen (${app.slice(0, 48)})` : "screen capture";
  }
  if (toolName === "look_at_screen") return "screen capture";
  if (kind === "browser") return "active browser tab";
  if (kind === "audio") return "PC audio transcript";
  if (kind === "clipboard") return "clipboard";
  const argStrings = extractArgStrings(args);
  for (const s of argStrings) {
    for (const h of extractHostsFromText(s)) {
      return h;
    }
  }
  const fallback = label.taintSources[0] ?? toolName.replace(/^signal:/, "");
  return withoutSecrets(fallback).slice(0, 80) || "external source";
}

function formatTurnsAgoPhrase(turnsAgo: number): string {
  if (turnsAgo <= 0) return "in this turn";
  if (turnsAgo === 1) return "1 turn ago";
  return `${turnsAgo} turns ago`;
}

function describeLineageActionPhrase(entry: TaintLineageEntry): string {
  switch (entry.kind) {
    case "visual":
      return `saw untrusted screen content from ${entry.sourceLabel}`;
    case "webmcp":
      return `used untrusted WebMCP browser tool output from ${entry.sourceLabel}`;
    case "browser":
      return `read untrusted browser tab content from ${entry.sourceLabel}`;
    case "audio":
      return `heard untrusted audio from ${entry.sourceLabel}`;
    case "clipboard":
      return "read untrusted clipboard text";
    case "mcp":
      return `read untrusted MCP tool output from ${entry.sourceLabel}`;
    case "file":
      return `read untrusted text from ${entry.sourceLabel}`;
    case "web":
    default:
      return `read untrusted text from ${entry.sourceLabel}`;
  }
}

/**
 * Formats live `ShadowIfcTracker` taint lineage entries into a calm, plain-English explanation
 * (e.g. "Extra confirmation active because this chat read untrusted text from github.com 2 turns ago").
 */
export function formatPlainEnglishTaintLineageImpl(
  entries: readonly TaintLineageEntry[],
): { readonly summary: string; readonly chipLabel: string } {
  const untrusted = entries.filter((e) => e.integrity === "untrusted_external");
  if (untrusted.length === 0) {
    return {
      summary: "No untrusted external content is active in this chat.",
      chipLabel: "Clean context",
    };
  }
  // Prefer the most informative recent untrusted entry (non-generic outside_text when available).
  const preferred =
    [...untrusted].reverse().find((e) => e.sourceLabel !== "outside_text") ??
    untrusted[untrusted.length - 1];
  if (!preferred) {
    return {
      summary: "No untrusted external content is active in this chat.",
      chipLabel: "Clean context",
    };
  }
  const when = formatTurnsAgoPhrase(preferred.turnsAgo);
  const base = `Extra confirmation active because this chat ${describeLineageActionPhrase(preferred)} ${when}`;
  const distinctSources = new Set(untrusted.map((e) => e.sourceLabel));
  const extraCount = Math.max(0, distinctSources.size - 1);
  const summary =
    extraCount > 0
      ? `${base} (+${extraCount} other untrusted ${extraCount === 1 ? "source" : "sources"}).`
      : `${base}.`;
  const chipLabel =
    preferred.sourceLabel === "outside_text"
      ? "Using external info"
      : `Protected · ${preferred.sourceLabel}`;
  return { summary, chipLabel };
}

const STOP_TOKENS = new Set([
  "https",
  "http",
  "status",
  "action",
  "result",
  "command",
  "content",
  "message",
  "summary",
  "update",
  "report",
  "output",
  "system",
  "please",
  "thanks",
  "captain",
  "proxmox",
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "your",
  "into",
  "about",
  "also",
  "then",
  "when",
  "just",
  "keep",
  "note",
  "file",
  "folder",
  "text",
  "kind",
  "true",
  "false",
  "write",
  "read",
  "preference",
  "fact",
  "minutes",
]);

/** Fast deterministic 64-bit double-FNV1a fingerprint so in-memory taint sets store ZERO plaintext secrets. */
export function fingerprintToken(rawLower: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < rawLower.length; i += 1) {
    const c = rawLower.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export const MAX_TRACKED_TOKENS = 8_192;
export const MAX_USER_TOKENS = 4_096;
const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

/**
 * Matches `needleLower` inside `haystackLower` ONLY on Unicode word/path boundaries so
 * substrings like `"port"` NEVER match inside `"report"` (or `"sh"` inside `"dashboard"`).
 */
export function containsBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx < 0) return false;
    const before = idx > 0 ? (haystackLower[idx - 1] ?? "") : "";
    const afterIdx = idx + needleLower.length;
    const after = afterIdx < haystackLower.length ? (haystackLower[afterIdx] ?? "") : "";
    const beforeOk = !before || !UNICODE_WORD_CHAR_RE.test(before);
    const afterOk = !after || !UNICODE_WORD_CHAR_RE.test(after);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return false;
}

export function extractMatchTokensBounded(
  text: string,
  minLen = 4,
  maxTokens = MAX_TRACKED_TOKENS,
): { tokens: Set<string>; truncated: boolean } {
  const tokens = new Set<string>();
  let truncated = false;
  const lower = text.toLowerCase();

  const addTok = (tok: string): boolean => {
    if (!tok || STOP_TOKENS.has(tok)) return true;
    if (tokens.has(tok)) return true;
    if (tokens.size >= maxTokens) {
      truncated = true;
      return false;
    }
    tokens.add(tok);
    return true;
  };

  // 1. Unicode letter/number/identifier tokens (covers Latin, Cyrillic, Greek, Arabic, accented, paths, IDs)
  const re = minLen <= 4 ? /[\p{L}\p{N}_./:-]{4,}/gu : /[\p{L}\p{N}_./:-]{6,}/gu;
  for (const m of lower.matchAll(re)) {
    const tok = m[0];
    if (tok && !addTok(tok)) break;
  }

  // 2. Non-space-delimited CJK/Hangul/Kana runs + sliding 3-char trigrams (and 2-char for 2-char runs)
  if (!truncated) {
    for (const m of lower.matchAll(CJK_RUN_RE)) {
      const run = m[0];
      if (!run) continue;
      if (!addTok(run)) break;
      const chars = Array.from(run);
      if (chars.length === 2) {
        if (!addTok(chars.join(""))) break;
      } else if (chars.length >= 3) {
        for (let i = 0; i <= chars.length - 3; i += 1) {
          if (!addTok(chars.slice(i, i + 3).join(""))) break;
        }
        if (truncated) break;
      }
    }
  }

  return { tokens, truncated };
}

export function extractFingerprintedTokensBounded(
  text: string,
  minLen = 4,
  maxTokens = MAX_TRACKED_TOKENS,
): { fps: Set<string>; truncated: boolean } {
  const { tokens, truncated } = extractMatchTokensBounded(text, minLen, maxTokens);
  const fps = new Set<string>();
  for (const tok of tokens) {
    fps.add(fingerprintToken(tok));
  }
  return { fps, truncated };
}

export function extractHostsFromText(text: string): Set<string> {
  const hosts = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/https?:\/\/([a-z0-9._-]+)(?::\d+)?/g)) {
    let h = m[1] ?? "";
    while (h.endsWith(".")) {
      h = h.slice(0, -1);
    }
    if (h) hosts.add(h);
  }
  return hosts;
}

export function extractEmailsFromText(text: string): Set<string> {
  const emails = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/g)) {
    if (m[0]) emails.add(m[0]);
  }
  return emails;
}

export function extractWordTokens(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,}/gu)) {
    const w = m[0];
    if (!w || STOP_TOKENS.has(w)) continue;
    // Skip short 2-char pure ASCII stop-like fragments; keep 3+ ASCII or 2+ non-ASCII words.
    if (w.length < 3 && /^[a-z0-9_.-]+$/.test(w)) continue;
    out.push(w);
    if (out.length >= 256) break;
  }
  return out;
}

export function extractBasenameLower(pathStr: string): string {
  const norm = normalizeSlash(pathStr).toLowerCase();
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}
