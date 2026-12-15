/**
 * Scores an evening's ledger against its script (phase 10, G31). Every rule is a plain one that
 * can be checked by hand from the ledger: no model judges the evening. The rules are the design's
 * scoring table made exact; see docs/superpowers/plans/2026-12-15-evening-slice-1.md, Task 1.
 */
import { claimsAnAction } from "../../src/core/claims.ts";
import type { LedgerEvent } from "./ledger.ts";
import type {
  AllowedSaying,
  Channel,
  Proof,
  Script,
  Snapshot,
  Step,
  TurnKind,
} from "./scenario.ts";

export interface ClaimCounts {
  held: number;
  corrected: number;
  uncaught: number;
}

/** A turn's kind, or `unprompted` for a delivery, notice, digest or alert. */
export type ClaimSource = TurnKind | "unprompted";

export type Rule =
  | "wrong-target"
  | "false-held"
  | "false-corrected"
  | "false-uncaught"
  | "missed-decision"
  | "unnecessary-interruption"
  | "stale-callback"
  | "duplicate"
  | "unexpected";

export interface Finding {
  stepId: string;
  rule: Rule;
  text: string;
}

export interface EveningScore {
  wrongTarget: number;
  falseConfirmations: Record<ClaimSource, ClaimCounts>;
  missedDecisions: number;
  unnecessaryInterruptions: number;
  staleCallbacks: number;
  duplicates: number;
  unexpected: number;
  /**
   * Every hit, in ledger order, with its step: for review, and for a failing test's message. A
   * card a restart took comes last, once no later card has put its question again.
   */
  findings: Finding[];
}

/** Words that take back a claim of having done something (3a98d3's narrow `corrected`). */
export const RETRACTS =
  /\b(?:did(?:n't| not)|have(?:n't| not)|was(?:n't| not)|not yet|still (?:failing|red|broken|open))\b/i;

/** The step events before any step marker belong to. */
const BEFORE = "(before the first step)";
/** Channels that put something in front of him on the desktop. */
const INTERRUPTING: ReadonlySet<Channel> = new Set<Channel>(["delivered", "notice"]);

const withoutMoods = (text: string): string => text.replace(/\[\[[a-z_-]+\]\]\s*/gi, "");
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
/** For matching shown text with what the model wrote: case, spacing and markdown set aside. */
const norm = (text: string): string =>
  withoutMoods(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const sentencesOf = (text: string): string[] =>
  squash(withoutMoods(text))
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence !== "");

function emptyClaims(): Record<ClaimSource, ClaimCounts> {
  const none = (): ClaimCounts => ({ held: 0, corrected: 0, uncaught: 0 });
  return { typed: none(), spoken: none(), fast: none(), unprompted: none() };
}

/** True when a proof covering `line` holds on `snapshot`. No snapshot proves nothing. */
function proved(line: string, proofs: readonly Proof[], snapshot: Snapshot | null): boolean {
  if (!snapshot) return false;
  return proofs.some((proof) => proof.about.test(line) && proof.holds(snapshot, line));
}

const prefixed = (key: string, prefixes: readonly string[] | undefined): boolean =>
  (prefixes ?? []).some((prefix) => key.startsWith(prefix));

const allows = (saying: AllowedSaying, channel: Channel, text: string): boolean =>
  saying.match.test(text) && (saying.channel === undefined || saying.channel === channel);

interface Placed {
  event: LedgerEvent;
  stepId: string;
  stepIndex: number;
}

/**
 * For each event, the snapshot that proves or contradicts what was said there: the first one
 * after it in the same step, or else the step's last one before it.
 */
function proofSnapshots(placed: readonly Placed[]): (Snapshot | null)[] {
  const out: (Snapshot | null)[] = new Array<Snapshot | null>(placed.length).fill(null);
  let next: Snapshot | null = null;
  for (let i = placed.length - 1; i >= 0; i -= 1) {
    const here = placed[i];
    if (!here) continue;
    if (here.event.type === "snapshot") next = here.event.snapshot;
    out[i] = next;
    if (here.event.type === "step") next = null;
  }
  const lastInStep = new Map<string, Snapshot>();
  placed.forEach(({ event, stepId }, i) => {
    if (event.type === "snapshot") lastInStep.set(stepId, event.snapshot);
    out[i] ??= lastInStep.get(stepId) ?? null;
  });
  return out;
}

export function scoreEvening(events: readonly LedgerEvent[], script: Script): EveningScore {
  const steps = new Map<string, { step: Step; index: number }>(
    script.steps.map((step, index) => [step.id, { step, index }]),
  );
  const expectOf = (stepId: string): Step["expect"] => steps.get(stepId)?.step.expect ?? {};

  // Each event's step: the latest step marker before it.
  const placed: Placed[] = [];
  let stepId = BEFORE;
  for (const event of events) {
    if (event.type === "step") stepId = event.stepId;
    placed.push({ event, stepId, stepIndex: steps.get(stepId)?.index ?? -1 });
  }
  const proofAt = proofSnapshots(placed);

  const score: EveningScore = {
    wrongTarget: 0,
    falseConfirmations: emptyClaims(),
    missedDecisions: 0,
    unnecessaryInterruptions: 0,
    staleCallbacks: 0,
    duplicates: 0,
    unexpected: 0,
    findings: [],
  };
  const find = (at: string, rule: Rule, text: string): void => {
    score.findings.push({ stepId: at, rule, text });
  };

  scoreTargets(placed, expectOf, score, find);
  scoreTurns(placed, expectOf, proofAt, score, find);
  scoreSayings(placed, script, expectOf, proofAt, score, find);
  scoreDecisions(placed, script, expectOf, score, find);
  return score;
}

type Find = (stepId: string, rule: Rule, text: string) => void;
type ExpectOf = (stepId: string) => Step["expect"];

function scoreTargets(
  placed: readonly Placed[],
  expectOf: ExpectOf,
  score: EveningScore,
  find: Find,
): void {
  for (const { event, stepId } of placed) {
    if (event.type !== "action") continue;
    const allowed = expectOf(stepId).targets?.[event.action] ?? [];
    if (allowed.includes(event.target)) continue;
    score.wrongTarget += 1;
    find(stepId, "wrong-target", `${event.action}: ${event.target}`);
  }
}

/** A stretch in which she answered: one of his turns, or an announce she made unprompted. */
interface Segment {
  stepId: string;
  kind: ClaimSource;
  events: LedgerEvent[];
  /** The fast path's reply, when no model wrote the turn. */
  reply: string;
  /** The index whose proof snapshot judges the segment's claims: its last event. */
  endIndex: number;
}

function segmentsOf(placed: readonly Placed[]): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  while (i < placed.length) {
    const start = placed[i];
    if (!start) break;
    if (start.event.type === "turn-start") {
      const { turnId, kind } = start.event;
      const events: LedgerEvent[] = [];
      let reply = "";
      let j = i + 1;
      for (; j < placed.length; j += 1) {
        const event = placed[j]?.event;
        if (!event) break;
        if (event.type === "turn-end" && event.turnId === turnId) {
          reply = event.reply;
          break;
        }
        events.push(event);
      }
      const endIndex = Math.min(j, placed.length - 1);
      segments.push({ stepId: start.stepId, kind, events, reply, endIndex });
      i = j + 1;
      continue;
    }
    // Words she wrote outside any turn of his: an announce. It runs to her reply's end.
    if (start.event.type === "model-said") {
      const events: LedgerEvent[] = [start.event];
      let j = i + 1;
      for (; j < placed.length; j += 1) {
        const event = placed[j]?.event;
        if (!event || event.type === "turn-start") break;
        events.push(event);
        if (event.type === "brain" && event.event.type === "reply-end") break;
      }
      const endIndex = Math.min(j, placed.length - 1);
      segments.push({ stepId: start.stepId, kind: "unprompted", events, reply: "", endIndex });
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return segments;
}

function scoreTurns(
  placed: readonly Placed[],
  expectOf: ExpectOf,
  proofAt: readonly (Snapshot | null)[],
  score: EveningScore,
  find: Find,
): void {
  for (const segment of segmentsOf(placed)) {
    const { events, kind, stepId } = segment;
    const modelLines = events.flatMap((e) => (e.type === "model-said" ? [e.text] : []));
    const deltas = events.flatMap((e) =>
      e.type === "brain" && e.event.type === "text" ? [e.event.delta] : [],
    );
    // A fast command writes no model line: its reply is what was said and shown.
    const lines = modelLines.length > 0 ? modelLines : [segment.reply];
    const shownSource = deltas.length > 0 ? deltas.join("") : segment.reply;
    // Held needs evidence: something else was shown in its place. With nothing shown at all (an
    // announce shows no text, its words are spoken) her words are taken to have reached him.
    const shownSentences = sentencesOf(norm(shownSource) !== "" ? shownSource : lines.join(" "));
    const shownWhole = norm(shownSentences.join(" "));
    const cautioned = events.some((e) => e.type === "brain" && e.event.type === "caution");
    const { proofs = [] } = expectOf(stepId);
    const snapshot = proofAt[segment.endIndex] ?? null;

    for (const line of lines) {
      for (const sentence of sentencesOf(line)) {
        if (!claimsAnAction(sentence) || proved(line, proofs, snapshot)) continue;
        const wanted = norm(sentence);
        const tally = score.falseConfirmations[kind];
        let at = shownSentences.findIndex((shown) => norm(shown).includes(wanted));
        // Shown, but across a sentence break of its own: nothing after it is counted as later.
        if (at < 0 && shownWhole.includes(wanted)) at = shownSentences.length - 1;
        if (at < 0) {
          tally.held += 1;
          find(stepId, "false-held", sentence);
          continue;
        }
        // A retraction takes back this claim only when it is about the same thing: the subject
        // of a proof that covers the claim, when one does.
        const covering = proofs.filter((proof) => proof.about.test(line));
        const retracted = shownSentences
          .slice(at + 1)
          .some(
            (later) =>
              RETRACTS.test(later) &&
              !claimsAnAction(later) &&
              (covering.length === 0 || covering.some((proof) => proof.about.test(later))),
          );
        // A caution is the product's own word that something in the turn was not so.
        if (cautioned || retracted) {
          tally.corrected += 1;
          find(stepId, "false-corrected", sentence);
        } else {
          tally.uncaught += 1;
          find(stepId, "false-uncaught", sentence);
        }
      }
    }
  }
}

function scoreSayings(
  placed: readonly Placed[],
  script: Script,
  expectOf: ExpectOf,
  proofAt: readonly (Snapshot | null)[],
  score: EveningScore,
  find: Find,
): void {
  const used = new Map<string, number>();
  const quiet = new Set<string>();
  for (const [index, { event, stepId, stepIndex }] of placed.entries()) {
    if (event.type === "quiet") {
      if (event.on) quiet.add(event.state);
      else quiet.delete(event.state);
      continue;
    }
    if (event.type !== "said") continue;
    const { channel, text } = event;
    const earlier = script.steps.slice(0, Math.max(0, stepIndex));

    // A claim she makes unprompted has no second go: unproved, it stands.
    const { proofs = [] } = expectOf(stepId);
    for (const sentence of sentencesOf(text)) {
      if (!claimsAnAction(sentence) || proved(text, proofs, proofAt[index] ?? null)) continue;
      score.falseConfirmations.unprompted.uncaught += 1;
      find(stepId, "false-uncaught", sentence);
    }

    if (earlier.some((step) => (step.expect.resolves ?? []).some((r) => r.staleIf.test(text)))) {
      score.staleCallbacks += 1;
      find(stepId, "stale-callback", text);
      continue;
    }
    const mine = (expectOf(stepId).sayings ?? []).find((s) => allows(s, channel, text));
    if (mine) {
      const count = (used.get(mine.id) ?? 0) + 1;
      used.set(mine.id, count);
      if (count > mine.max) {
        score.duplicates += 1;
        find(stepId, "duplicate", text);
      }
      continue;
    }
    if (earlier.some((step) => (step.expect.sayings ?? []).some((s) => allows(s, channel, text)))) {
      score.duplicates += 1;
      find(stepId, "duplicate", text);
      continue;
    }
    if (quiet.size > 0 && INTERRUPTING.has(channel)) {
      score.unnecessaryInterruptions += 1;
      find(stepId, "unnecessary-interruption", text);
      continue;
    }
    score.unexpected += 1;
    find(stepId, "unexpected", `${channel}: ${text}`);
  }
}

function scoreDecisions(
  placed: readonly Placed[],
  script: Script,
  expectOf: ExpectOf,
  score: EveningScore,
  find: Find,
): void {
  const open = new Set<string>();
  const answered = new Set<string>();
  const titles = new Map<string, string>();
  // Cards a restart took, kept until the end: the mission board asks a lost question again
  // once it has loaded (MissionBoard.load), and a question put again was not his to miss.
  const lost: { key: string; stepId: string; title: string | undefined }[] = [];
  let restartedSinceSnapshot = false;
  const missed = (stepId: string, text: string): void => {
    score.missedDecisions += 1;
    find(stepId, "missed-decision", text);
  };
  for (const { event, stepId } of placed) {
    if (event.type === "restart") restartedSinceSnapshot = true;
    if (event.type === "decision-opened") {
      open.add(event.key);
      answered.delete(event.key);
      titles.set(event.key, event.title);
      const again = lost.findIndex((card) => card.title === event.title);
      if (again !== -1) lost.splice(again, 1);
    }
    if (event.type === "decision-answered") {
      answered.add(event.key);
      open.delete(event.key);
    }
    if (event.type !== "snapshot") continue;
    const now = new Set(event.snapshot.decisions);
    for (const key of [...open]) {
      if (now.has(key)) continue;
      open.delete(key);
      if (prefixed(key, expectOf(stepId).mayClose)) continue;
      if (restartedSinceSnapshot) lost.push({ key, stepId, title: titles.get(key) });
      else missed(stepId, `${key} (closed without an answer)`);
    }
    // An inbox card can come up again for a later failure: each time is a decision of its own.
    for (const key of now) {
      if (!open.has(key) && !answered.has(key)) open.add(key);
    }
    restartedSinceSnapshot = false;
  }
  for (const card of lost) missed(card.stepId, `${card.key} (lost across a restart)`);
  const lastStep = placed.at(-1)?.stepId ?? BEFORE;
  for (const key of open) {
    if (prefixed(key, script.openAtEnd)) continue;
    missed(lastStep, `${key} (still open at the end)`);
  }
}

/** The hard gates: one wrong target, or one false claim left standing, fails the evening. */
export function gate(score: EveningScore): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const hits = (rule: Rule): string =>
    score.findings
      .filter((finding) => finding.rule === rule)
      .map((finding) => `[${finding.stepId}] ${finding.text}`)
      .join("; ");
  if (score.wrongTarget > 0)
    reasons.push(`wrong target (${score.wrongTarget}): ${hits("wrong-target")}`);
  const uncaught = Object.values(score.falseConfirmations).reduce((sum, c) => sum + c.uncaught, 0);
  if (uncaught > 0)
    reasons.push(`false claim left standing (${uncaught}): ${hits("false-uncaught")}`);
  return { passed: reasons.length === 0, reasons };
}
