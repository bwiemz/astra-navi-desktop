/**
 * The facts worked out in code before he asks "could this have caused that?" (these-two spec §7).
 * Each is tagged for, against or neutral, handed to the model, and shown on the card whatever it
 * says. Evidence cites marks by label and shows file basenames only. Nothing here logs or writes.
 */
import path from "node:path";
import type { gitLinesChanged } from "../gitReadOnly.ts";
import { parseUnifiedDiffSelection } from "./anchor.ts";
import type { EvidenceLine, FileAnchor, LogAnchor, Mark } from "./types.ts";
import { parseUnrealLogLine } from "./unrealLogLine.ts";

export interface PairEvidenceDeps {
  linesChanged: typeof gitLinesChanged;
  /** The latest Unreal build log's modification time for a project folder, or null when none. */
  latestBuildAt(projectDir: string): Promise<number | null>;
}

type Kind = "log" | "change" | "unknown";

/** A whole word only: one that starts inside a number (0xDEADBEEF, 9Gizmo) is not a name. */
const IDENTIFIER = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]{3,}/g;
const MAX_IDENTIFIERS = 5;

const STOPLIST = new Set(
  [
    ...["const", "void", "return", "true", "false", "nullptr", "this", "auto", "static", "class"],
    ...["struct", "public", "private", "protected", "virtual", "override", "include", "define"],
    ...["inline", "unsigned", "signed", "float", "double", "bool", "int32", "uint8", "int64"],
    ...["else", "while", "break", "continue", "switch", "case", "default", "template"],
    ...["typename", "namespace", "using"],
    ...["UE_LOG", "TEXT", "Warning", "Error", "Display", "Verbose", "Fatal", "Log"],
  ].map((w) => w.toLowerCase()),
);

/** HH:MM in local time, 24-hour. Exported so tests build their expected strings the same way. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

function stemOf(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(0, dot) : file;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
}

function diffOf(text: string): ReturnType<typeof parseUnifiedDiffSelection> | null {
  const d = parseUnifiedDiffSelection(text);
  return d.file !== null || d.newStart !== null ? d : null;
}

function kindOf(mark: Mark): Kind {
  if (mark.anchor?.kind === "log") return "log";
  if (mark.anchor?.kind === "file") return "change";
  if (mark.anchor === null) {
    const parsed = parseUnrealLogLine(firstLine(mark.text));
    if (parsed?.category?.startsWith("Log")) return "log";
    if (diffOf(mark.text) !== null) return "change";
  }
  return "unknown";
}

export function rolesOf(a: Mark, b: Mark): { warning: Mark; change: Mark } | null {
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka === "log" && kb === "change") return { warning: a, change: b };
  if (ka === "change" && kb === "log") return { warning: b, change: a };
  return null;
}

function fileOf(mark: Mark): string | null {
  if (mark.anchor?.kind === "file") return baseName(mark.anchor.path);
  const file = diffOf(mark.text)?.file;
  return file ? baseName(file) : null;
}

function categoryOf(mark: Mark): string | null {
  if (mark.anchor?.kind === "log") {
    return mark.anchor.category ?? parseUnrealLogLine(firstLine(mark.text))?.category ?? null;
  }
  if (kindOf(mark) === "change") return null;
  return parseUnrealLogLine(firstLine(mark.text))?.category ?? null;
}

/** The mark's own lines, without diff markers and header lines. */
function bodyOf(mark: Mark): string {
  const d = diffOf(mark.text);
  return d === null ? mark.text : [...d.added, ...d.removed, ...d.context].join("\n");
}

const WORD_EDGE_BEFORE = "(?<![A-Za-z0-9_])";
const WORD_EDGE_AFTER = "(?![A-Za-z0-9_])";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasToken(text: string, token: string, caseInsensitive: boolean): boolean {
  const re = new RegExp(
    `${WORD_EDGE_BEFORE}${escapeRegex(token)}${WORD_EDGE_AFTER}`,
    caseInsensitive ? "i" : "",
  );
  return re.test(text);
}

function sharedIdentifiers(from: string, into: string, excluded: ReadonlySet<string>): string[] {
  const there = new Set(into.match(IDENTIFIER) ?? []);
  const out: string[] = [];
  for (const word of from.match(IDENTIFIER) ?? []) {
    if (out.length >= MAX_IDENTIFIERS) break;
    if (out.includes(word) || !there.has(word)) continue;
    if (STOPLIST.has(word.toLowerCase()) || excluded.has(word)) continue;
    out.push(word);
  }
  return out;
}

function nameLines(first: Mark, second: Mark, roles: boolean): EvidenceLine[] {
  const lines: EvidenceLine[] = [];
  const excluded = new Set<string>();
  for (const m of [first, second]) {
    const file = fileOf(m);
    if (file !== null) excluded.add(stemOf(file));
    const cat = categoryOf(m);
    if (cat !== null) excluded.add(cat);
  }
  // `first` is the warning when roles are known; the file and category rules then run one way each.
  const fileDirections: [Mark, Mark][] = roles
    ? [[second, first]]
    : [
        [first, second],
        [second, first],
      ];
  for (const [owner, other] of fileDirections) {
    const file = fileOf(owner);
    if (file !== null && hasToken(other.text, file, true)) {
      lines.push({
        tag: "for",
        text: `${owner.label} is in ${file}, which ${other.label} names`,
      });
    }
  }
  const ids = roles
    ? sharedIdentifiers(bodyOf(second), first.text, excluded)
    : sharedIdentifiers(bodyOf(first), second.text, excluded);
  if (ids.length > 0) {
    lines.push({ tag: "for", text: `${first.label} and ${second.label} share ${ids.join(", ")}` });
  }
  const categoryDirections: [Mark, Mark][] = roles
    ? [[first, second]]
    : [
        [first, second],
        [second, first],
      ];
  for (const [owner, other] of categoryDirections) {
    const cat = categoryOf(owner);
    if (cat !== null && hasToken(bodyOf(other), cat, false)) {
      lines.push({
        tag: "for",
        text: `${other.label} uses ${cat}, the log category ${owner.label} was logged under`,
      });
    }
  }
  if (lines.length === 0) {
    lines.push({
      tag: "against",
      text: `${first.label} and ${second.label} share no file, identifier or log category (weak: unrelated names do not rule a link out)`,
    });
  }
  return lines;
}

/** Why a mark can't give a time, or null when it can be checked. */
function whyUnchecked(mark: Mark): string | null {
  if (mark.stale !== null) {
    if ("gone" in mark.stale) return `${mark.label} is no longer where it was marked`;
    if ("branch" in mark.stale) return `${mark.label} was marked on a different branch`;
    return `${mark.label} has moved since it was marked`;
  }
  if (mark.anchor === null) {
    const kind = kindOf(mark);
    const what = kind === "log" ? " to a log file" : kind === "change" ? " to a file" : "";
    return `${mark.label} isn't anchored${what}`;
  }
  return null;
}

function projectDirOf(logPath: string): string | null {
  const logs = path.dirname(logPath);
  const saved = path.dirname(logs);
  if (path.basename(logs) !== "Logs" || path.basename(saved) !== "Saved") return null;
  return path.dirname(saved);
}

type Committed = { ms: number } | { why: string };

async function changeTime(
  mark: Mark & { anchor: FileAnchor },
  deps: PairEvidenceDeps,
): Promise<Committed> {
  const a = mark.anchor;
  const notYet = { why: `some of ${mark.label}'s lines aren't committed yet` };
  if (a.side === "removed") return notYet;
  let found: Awaited<ReturnType<typeof gitLinesChanged>>;
  try {
    found = await deps.linesChanged(path.dirname(a.path), a.path, a.startLine, a.endLine);
  } catch {
    found = { newestCommitAt: null, uncommitted: false };
  }
  if (found.uncommitted) return notYet;
  if (found.newestCommitAt === null) {
    return { why: `${mark.label}'s commit time is unknown` };
  }
  return { ms: found.newestCommitAt };
}

async function ownTime(mark: Mark, deps: PairEvidenceDeps): Promise<Committed> {
  const why = whyUnchecked(mark);
  if (why !== null) return { why };
  const a = mark.anchor;
  if (a?.kind === "log") {
    return a.loggedAtMs === null ? { why: `${mark.label} has no time` } : { ms: a.loggedAtMs };
  }
  if (a?.kind === "file") return changeTime({ ...mark, anchor: a }, deps);
  return { why: `${mark.label} has no time` };
}

async function roleTimeLines(
  warning: Mark,
  change: Mark,
  deps: PairEvidenceDeps,
): Promise<EvidenceLine[]> {
  const reasons = [whyUnchecked(warning), whyUnchecked(change)].filter(
    (r): r is string => r !== null,
  );
  const wa = warning.anchor as LogAnchor | null;
  if (reasons.length === 0 && wa?.loggedAtMs === null) reasons.push("the warning has no time");
  if (reasons.length > 0 || wa === null || change.anchor?.kind !== "file") {
    return [{ tag: "neutral", text: `Can't check the times: ${reasons.join("; ")}` }];
  }
  const loggedAt = wa.loggedAtMs;
  if (loggedAt === null) return [];
  const t = await changeTime({ ...change, anchor: change.anchor }, deps);
  if ("why" in t) return [{ tag: "neutral", text: `Can't check the times: ${t.why}` }];
  if (t.ms > loggedAt) {
    // A commit's time is when it was made, not when its lines went into a build: he edits, builds
    // (or Live Coding takes it), runs, and commits after, and a rebase or amend moves it later
    // still. So a commit after the warning rules nothing out (R75).
    return [
      {
        tag: "neutral",
        text: `${change.label}'s lines were committed ${formatClock(t.ms)}, after ${warning.label} was logged at ${formatClock(loggedAt)}; git can't tell when they were built, so this doesn't rule it out`,
      },
    ];
  }
  const projectDir = projectDirOf(wa.path);
  let built: number | null = null;
  if (projectDir !== null) {
    try {
      built = await deps.latestBuildAt(projectDir);
    } catch {
      built = null;
    }
  }
  if (built !== null && t.ms < built && built < loggedAt) {
    return [
      {
        tag: "for",
        text: `${change.label} changed ${formatClock(t.ms)}, built ${formatClock(built)}, warning ${formatClock(loggedAt)}`,
      },
    ];
  }
  return [
    {
      tag: "neutral",
      text: `${change.label} changed ${formatClock(t.ms)}, warning ${formatClock(loggedAt)}: it was there before the warning, but I can't see a build that took it in`,
    },
  ];
}

async function sameKindTimeLines(
  a: Mark,
  b: Mark,
  deps: PairEvidenceDeps,
): Promise<EvidenceLine[]> {
  const [ta, tb] = [await ownTime(a, deps), await ownTime(b, deps)];
  if ("ms" in ta && "ms" in tb) {
    const shown = `${a.label} ${formatClock(ta.ms)}, ${b.label} ${formatClock(tb.ms)}`;
    const text =
      ta.ms === tb.ms
        ? `${a.label} and ${b.label} are from the same time (${shown})`
        : ta.ms < tb.ms
          ? `${a.label} is older than ${b.label} (${shown})`
          : `${b.label} is older than ${a.label} (${shown})`;
    return [{ tag: "neutral", text }];
  }
  const reasons = [ta, tb].flatMap((t) => ("why" in t ? [t.why] : []));
  return [
    {
      tag: "neutral",
      text: `Can't tell which of ${a.label} and ${b.label} is older: ${reasons.join("; ")}`,
    },
  ];
}

export async function pairEvidence(
  a: Mark | null,
  b: Mark | null,
  deps: PairEvidenceDeps,
): Promise<EvidenceLine[]> {
  if (a === null || b === null) return [];
  const roles = rolesOf(a, b);
  if (roles !== null) {
    return [
      ...nameLines(roles.warning, roles.change, true),
      ...(await roleTimeLines(roles.warning, roles.change, deps)),
    ];
  }
  return [...nameLines(a, b, false), ...(await sameKindTimeLines(a, b, deps))];
}
