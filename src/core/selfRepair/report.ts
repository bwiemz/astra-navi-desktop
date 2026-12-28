/**
 * Turns a finished repair job into words. Pure: no I/O.
 *
 * Safety rule: the aside, the spoken report, the plain summary, the self-check line and the
 * card's attempt lines are built only from fixed wording, labels, counts and times. Nothing a job
 * carries as free text (detail, verify detail, top frame, hint kind, an unknown fix id) can reach
 * them. Only plainReport carries journal detail, and it never goes to her prompt.
 */

import type { RepairChatOutcome } from "./chatControl.ts";
import type { JobOutcome, RepairJob } from "./journal.ts";
import { partLabel, partPhrase, toolPhrase } from "./labels.ts";
import type { McpNameLookup, TargetId } from "./labels.ts";
import { HELD_BACK_NOTE, IN_USE_NOTE, TOO_SLOW_NOTE } from "./supervisor.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
const SAFE_MODE_DETAIL = "Repairs are paused in safe mode.";

const KNOWN_VERIFY_PHRASES: ReadonlySet<string> = new Set([
  "it reconnected and listed its tools",
  "it loaded and answered a short prompt",
  "a test phrase made in memory",
  "it heard a test phrase",
  "it loaded and ran on silence",
]);

const FIX_VERBS: Readonly<Record<string, { active: string; passive: string }>> = {
  reconnect: { active: "reconnected it", passive: "was reconnected" },
  "reconnect-later": { active: "reconnected it", passive: "was reconnected" },
  reload: { active: "reloaded it", passive: "was reloaded" },
  "restart-llama-server": { active: "restarted its server", passive: "had its server restarted" },
  rehash: {
    active: "checked its file and fetched a fresh copy",
    passive: "had its file replaced with a fresh copy",
  },
  "smaller-brain": {
    active: "switched to a smaller brain",
    passive: "was swapped for a smaller one",
  },
  "use-built-in-engine": {
    active: "switched to my built-in engine for now",
    passive: "was moved to the built-in engine",
  },
  rebuild: { active: "restarted it", passive: "was restarted" },
  "rebuild-later": { active: "restarted it", passive: "was restarted" },
  "cpu-voice": { active: "moved it to the processor", passive: "was moved to the processor" },
};
const UNKNOWN_VERB = { active: "repaired it", passive: "was repaired" };

function verbsFor(fix: string | null): { active: string; passive: string } {
  if (fix !== null && Object.hasOwn(FIX_VERBS, fix)) return FIX_VERBS[fix] ?? UNKNOWN_VERB;
  return UNKNOWN_VERB;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Local HH:MM. */
export function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** "at HH:MM" on the same local day as now, otherwise "on YYYY-MM-DD at HH:MM". */
export function whenText(ms: number, now: number): string {
  const time = hhmm(ms);
  return localDate(ms) === localDate(now) ? `at ${time}` : `on ${localDate(ms)} at ${time}`;
}

export type JobTarget = TargetId | { kind: "tool"; tool: string };

export function targetOf(key: string): JobTarget | null {
  if (key === "brain") return { kind: "brain" };
  if (key.startsWith("mcp:") && key.length > 4) return { kind: "mcp", serverId: key.slice(4) };
  if (key.startsWith("tool:") && key.length > 5) return { kind: "tool", tool: key.slice(5) };
  const m = /^(voice|hearing):(desktop|daemon)$/.exec(key);
  if (m) return { kind: m[1] as "voice" | "hearing", host: m[2] as "desktop" | "daemon" };
  return null;
}

const upperFirst = (s: string): string =>
  s.length === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1);

/** Title form of the job's part. */
export function jobLabel(job: RepairJob, mcpNames?: McpNameLookup): string {
  const t = targetOf(job.target);
  if (t === null) return "A part";
  if (t.kind === "tool") return upperFirst(toolPhrase(t.tool));
  return partLabel(t, mcpNames);
}

/** Sentence form of the job's part. */
export function jobPhrase(job: RepairJob, mcpNames?: McpNameLookup): string {
  const t = targetOf(job.target);
  if (t === null) return "one of my parts";
  if (t.kind === "tool") return toolPhrase(t.tool);
  return partPhrase(t, mcpNames);
}

/** "checked with ..." / "checked that ..." for one of the known verify phrases; null for any other. */
function knownCheck(what: string | undefined): string | null {
  if (what === undefined || !KNOWN_VERIFY_PHRASES.has(what)) return null;
  return what.startsWith("it ") ? `checked that ${what}` : `checked with ${what}`;
}

function checkedClause(job: RepairJob): string {
  const verified = job.attempts.find((a) => a.result === "verified" && a.verify?.ok === true);
  return knownCheck(verified?.verify?.what) ?? "checked it works";
}

export function fixedAside(job: RepairJob, phrase: string): string {
  if (job.outcome !== "fixed" && job.outcome !== "worked_around") return "";
  const end = job.outcome === "fixed" ? "fixed" : "worked around";
  const verb = verbsFor(job.fixThatWorked).active;
  return `[repairs] At ${hhmm(job.startedAt)} ${phrase} stopped; ${verb}; ${checkedClause(job)}; ${end}.`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The aside for a bug in her own code, at her next reply. Empty for any other outcome. With
 * `willFix` (her code fixes run and will take this fault, R49) she says she'll try to fix it;
 * with "applied" (her fix for it is in his folder, not yet in the code she runs, I2) she says it
 * takes effect at her next start; otherwise she still can't, and says so.
 */
export function codeFixAside(
  job: RepairJob,
  phrase: string,
  willFix: boolean | "applied" = false,
): string {
  if (job.outcome !== "needs_code_fix") return "";
  if (willFix === "applied") {
    // Her fix is in his folder but not yet in the code she runs (I2): no new try, no "can't".
    return `[repairs] ${upperFirst(phrase)} hit a bug in my own code again. My fix for it is already in your folder, and it takes effect at my next start. The details are in the repair log.`;
  }
  if (willFix) {
    return `[repairs] ${upperFirst(phrase)} hit a bug in my own code. I'll try to fix it while you're away, and I'll ask you before I change anything. The details are in the repair log.`;
  }
  return `[repairs] ${spokenReport(job, phrase)}`;
}

/** The job's own tries: a skipped one did nothing and is no try (spec §5.3). */
function ownTries(job: RepairJob): number {
  return job.attempts.filter((a) => a.result !== "skipped").length;
}

/** Every try of the run a job belongs to: those carried from the jobs before it, and its own. */
export function totalTries(job: RepairJob): number {
  return (job.carried?.attempts ?? 0) + ownTries(job);
}

/** Whole minutes, at least one, from the run's first start (or the job's) to its end. */
function runMinutes(job: RepairJob): number {
  const since = job.carried?.since ?? job.startedAt;
  return Math.max(1, Math.round(((job.endedAt ?? job.startedAt) - since) / 60000));
}

export function spokenReport(job: RepairJob, phrase: string): string {
  const verb = verbsFor(job.fixThatWorked).active;
  switch (job.outcome) {
    case "gave_up": {
      const minutes = plural(runMinutes(job), "minute", "minutes");
      // A part that kept breaking soon after each fix: the whole run, not this job's own share.
      if (job.carried !== undefined) {
        return `I couldn't keep ${phrase} working: I got it working ${plural(job.carried.fixes, "time", "times")} in ${minutes}, and it keeps breaking (${plural(totalTries(job), "try", "tries")} in all). The details are in the repair log.`;
      }
      // Never "I tried 0 fixes": say why nothing was tried.
      if (ownTries(job) === 0) {
        return job.detail === IN_USE_NOTE
          ? `I couldn't try to repair ${phrase}: it stayed in use the whole time. The details are in the repair log.`
          : `I couldn't get ${phrase} working again, and there was no fix I could try. The details are in the repair log.`;
      }
      return `I couldn't get ${phrase} working again: I tried ${plural(ownTries(job), "fix", "fixes")} over ${minutes}. The details are in the repair log.`;
    }
    case "needs_code_fix":
      return `${upperFirst(phrase)} hit a bug in my own code, and I can't fix code yet. The details are in the repair log.`;
    case "fixed":
      return `At ${hhmm(job.startedAt)} ${phrase} stopped. I ${verb}, and it works again.`;
    case "worked_around":
      return `At ${hhmm(job.startedAt)} ${phrase} stopped. I couldn't fix it, so I worked around it: I ${verb}.`;
    case "cancelled":
      if (job.detail === SAFE_MODE_DETAIL) return SAFE_MODE_DETAIL;
      if (job.detail === TOO_SLOW_NOTE) {
        return `${upperFirst(phrase)} reads too slowly on this processor to answer within 10 minutes, so I didn't restart it.`;
      }
      return `I stopped repairing ${phrase}.`;
    case null:
      return `I'm repairing ${phrase}.`;
  }
}

/** Detail-free, for Initiative's `plain`. Same text as the spoken report. */
export function plainSummary(job: RepairJob, phrase: string): string {
  return spokenReport(job, phrase);
}

export function summaryRow(job: RepairJob, label: string, now: number, maxAttempts = 10): string {
  const n = ownTries(job);
  const tries = plural(n, "try", "tries");
  const when = whenText(job.endedAt ?? job.startedAt, now);
  switch (job.outcome) {
    case "fixed":
      return `${label}: fixed ${when}, ${tries}`;
    case "worked_around":
      return `${label}: worked around ${when}, ${tries}`;
    case "gave_up":
      return job.carried === undefined
        ? `${label}: gave up ${when} after ${tries}`
        : `${label}: gave up ${when} after ${plural(totalTries(job), "try", "tries")} in all; it kept breaking after each fix`;
    case "cancelled":
      return job.detail === TOO_SLOW_NOTE
        ? `${label}: too slow on this processor ${when}, nothing tried`
        : `${label}: stopped ${when} after ${tries}`;
    case "needs_code_fix":
      return `${label}: needs a code fix, found ${when}`;
    case null:
      // The limit counts the whole run's tries.
      return `${label}: repairing, try ${Math.max(1, totalTries(job))} of ${maxAttempts}`;
  }
}

/**
 * G23: what every surface says while her built-in engine stands in for her brain's server: the
 * Repair log card, `astra repairs` and the settings page. It names the engine answering and
 * never a path.
 */
export function engineHoldLine(since: number): string {
  return `Using her built-in engine: her brain's server wouldn't start (since ${hhmm(since)}).`;
}

/** The line for a try whose fix crashed her: that fix is barred for the signature until he asks. */
export const CRASHED_TRY_LINE = 'She won\'t use this fix again until you say "try again".';

function waitText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return plural(seconds, "second", "seconds");
  return plural(Math.round(seconds / 60), "minute", "minutes");
}

/**
 * What she tried, one fixed sentence per wait and per try, in order, for the Repair log card.
 * Built from the fix-verb table, the result and the wait only: a try is not numbered, a wait is
 * a line of its own and no try, and nothing a job holds as free text (a verify's detail or own
 * words, an unknown fix id) reaches it.
 */
export function attemptLines(job: RepairJob): string[] {
  const lines: string[] = [];
  for (const a of job.attempts) {
    if (a.waitMs > 0) lines.push(`Waited ${waitText(a.waitMs)} before trying again`);
    const did = upperFirst(verbsFor(a.fix).active);
    switch (a.result) {
      case "verified":
        lines.push(`${did}; ${knownCheck(a.verify?.what) ?? "checked it"}; it worked`);
        break;
      case "failed":
        if (a.verify?.detail === HELD_BACK_NOTE) {
          // Skipped past the part's in-use cap: counted, though the fix never ran.
          lines.push(`${did}; held back too long, so it counted as a try`);
        } else {
          lines.push(
            a.verify === null ? `${did}; the fix itself failed` : `${did}; it still didn't work`,
          );
        }
        break;
      case "crashed":
        lines.push(`${did}; she crashed during it`, CRASHED_TRY_LINE);
        break;
      case "interrupted":
        lines.push(`${did}; cut off before it finished`);
        break;
      case "skipped":
        lines.push(`${did}; skipped`);
        break;
      case null:
        lines.push(`${did}; still checking`);
        break;
    }
  }
  return lines;
}

/**
 * The detailed form. For the desktop notification, the phone, the card and the CLI only: it
 * carries journal detail.
 */
export function plainReport(job: RepairJob, label: string, maxAttempts = 10): string {
  const lines = [summaryRow(job, label, job.endedAt ?? job.startedAt, maxAttempts)];
  for (const a of job.attempts) {
    const extra = a.verify ? (a.verify.detail ?? a.verify.what) : "";
    lines.push(
      `- ${hhmm(a.startedAt)} ${a.fix}: ${a.result ?? "running"}${extra ? ` (${extra})` : ""}`,
    );
  }
  if (job.carried) {
    lines.push(
      `Before this: got it working ${plural(job.carried.fixes, "time", "times")} since ${hhmm(job.carried.since)}, in ${plural(job.carried.attempts, "try", "tries")}.`,
    );
  }
  if (job.detail) lines.push(`Detail: ${job.detail}`);
  if (job.codeSuspect) lines.push(`Code: ${job.codeSuspect.topFrame}`);
  return lines.join("\n");
}

export function routeReport(
  _job: RepairJob,
  broken: { brain: boolean; voice: boolean },
): "speak" | "show" | "notice-and-caution" {
  if (broken.brain) return "notice-and-caution";
  if (broken.voice) return "show";
  return "speak";
}

function describeForCheck(job: RepairJob, phrase: string, now: number): string {
  const when = whenText(job.endedAt ?? job.startedAt, now);
  const verbs = verbsFor(job.fixThatWorked);
  const outcome: JobOutcome | null = job.outcome;
  switch (outcome) {
    case "fixed":
      return `${phrase} ${verbs.passive} ${when} (fixed)`;
    case "worked_around":
      return `${phrase} ${verbs.passive} ${when} (worked around)`;
    case "gave_up":
      return `I couldn't repair ${phrase} (gave up ${when})`;
    case "needs_code_fix":
      return `${phrase} hit a bug in my own code ${when}`;
    default:
      return job.detail === TOO_SLOW_NOTE
        ? `${phrase} read too slowly on this processor ${when}, so I didn't restart it`
        : `repairs on ${phrase} were stopped ${when}`;
  }
}

export function selfCheckLine(
  jobs: readonly RepairJob[],
  phraseFor: (job: RepairJob) => string,
  now: number,
): { ok: boolean; detail: string } | null {
  const recent = jobs
    .filter((j) => j.endedAt !== null && j.outcome !== null && now - j.endedAt <= DAY_MS)
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const newest = recent[0];
  if (newest === undefined) return null;
  const ok = recent.every((j) => j.outcome !== "gave_up" && j.outcome !== "needs_code_fix");
  const more = recent.length > 1 ? ` (and ${recent.length - 1} more)` : "";
  return { ok, detail: `${describeForCheck(newest, phraseFor(newest), now)}${more}` };
}

// ---------- G24: her answers to `repair_part` ----------

/**
 * What a call that changed nothing begins with. The tool gate reads a result that starts so as not
 * done (`FAILED_RESULT` in agentTools.ts), so a refusal never counts as a repair she carried out.
 */
const UNCHANGED = "Nothing was changed:";

/** Her answer when the part was not named in his own words; nothing was started or stopped. */
export const CHAT_REPAIR_NOT_HIS_WORDS = `${UNCHANGED} I try a repair again or stop one only when you ask me to yourself, in your own words, and name the part. Ask me again, and say which part and what to do.`;

/**
 * How long a stopped repair stays stopped, in her words. It must match the supervisor's
 * `GIVE_UP_LIFTS_MS`, which a test checks.
 */
export const STOPPED_FOR_WORDS = "six hours";

/**
 * Her answer to `repair_part`, from fixed words, the part's label and counts only. A retry checks
 * the part first, and starts a repair only if it is still broken: her words say no more than that.
 * Her brain is checked by her next reply, not at once, so its retry says that instead. A stop holds
 * the part as `astra repair stop` does: no repair of it starts by itself until he asks, she is
 * restarted, or `STOPPED_FOR_WORDS` pass.
 */
export function chatRepairReply(outcome: RepairChatOutcome, label: string): string {
  switch (outcome.kind) {
    case "retrying":
      return outcome.brain === true
        ? "My replies go back to my own brain, so my next reply tries it. If it still fails, I'll start fixing it and tell you how it goes."
        : `I'm checking ${label} again now. If it's still broken, I'll start fixing it and tell you how it goes.`;
    case "already":
      return `${UNCHANGED} I'm already trying to fix ${label} (try ${Math.max(1, outcome.attempt)} of ${outcome.maxAttempts}). I'll tell you how it goes.`;
    case "stopped":
      return `I've stopped repairing ${label}. I won't start on it again by myself for ${STOPPED_FOR_WORDS}, or until I'm restarted; ask me to try fixing it again if you want me to sooner.`;
    case "not-running":
      return `${UNCHANGED} I'm not repairing ${label} right now, so there was nothing to stop.`;
    case "off":
      return `${UNCHANGED} self-repair is turned off. You can turn it on in Settings → Rules & checks → Self-repair.`;
    case "safe-mode":
      return `${UNCHANGED} ${SAFE_MODE_DETAIL} They start again when I'm restarted normally.`;
    case "desktop":
      return `${UNCHANGED} ${label} is repaired by the desktop app. To stop it, turn it off in Settings → Rules & checks → Self-repair (it stops within a minute); to try again, restart the desktop app.`;
    case "host-down":
      return `${UNCHANGED} my repairs aren't running just now.`;
    case "unknown":
      return `${UNCHANGED} that isn't one of the parts I repair. From chat I can only check or stop repairs of my own parts; code fixes aren't something I can make from here.`;
    case "failed":
      return "That failed: I couldn't move my replies back to my own brain just now. The Repair log shows how it stands.";
  }
}
