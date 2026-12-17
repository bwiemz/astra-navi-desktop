/**
 * What the live soak checks before it starts, and how it scores each loop (phase 10 slice 2).
 * Pure: the facts are read elsewhere and passed in.
 */
import { gate, scoreEvening, type EveningScore } from "../score.ts";
import type { LedgerEvent } from "../ledger.ts";
import type { Script } from "../scenario.ts";
import { whyNotNow, type CardState } from "../../guard.ts";

/** Unreal may hold at most this share of the card before the soak pauses or refuses. */
export const UNREAL_VRAM_SHARE = 0.5;
export const UNREAL_HOLDER = /UnrealEditor|ResonantHorizon/i;

/** What `nvidia-smi` says about the card's memory and the programs using it. */
export interface UnrealCardState {
  holders: readonly string[] | null;
  usedMiB: number | null;
  totalMiB: number | null;
  appsMiB: readonly { name: string; usedMiB: number | null }[];
}

export interface GpuState {
  card: CardState;
  unreal: UnrealCardState;
}

/**
 * Why Unreal has too much of the card, in plain words, or null when it has not.
 * Unreal's share is its own compute apps' figures when every one is known. Otherwise (Unreal
 * draws graphics only, or one of its figures is unknown) it is the card's use less every other
 * compute app with a known figure, her own llama-server included (R28), so her brain never
 * counts as Unreal's; an app whose figure is unknown stays on Unreal's side (fails closed).
 */
export function whyNotUnreal(
  state: UnrealCardState,
  share: number = UNREAL_VRAM_SHARE,
): string | null {
  const apps = state.appsMiB.filter((app) => UNREAL_HOLDER.test(app.name));
  const holder = (state.holders ?? []).find((name) => UNREAL_HOLDER.test(name));
  if (apps.length === 0 && holder === undefined) return null;
  const name = apps[0]?.name ?? holder ?? "Unreal";
  const sum = (mibs: readonly (number | null)[]): number =>
    mibs.reduce<number>((total, mib) => total + (mib ?? 0), 0);
  const allKnown = apps.length > 0 && apps.every((app) => app.usedMiB !== null);
  const others = state.appsMiB.filter((app) => !UNREAL_HOLDER.test(app.name));
  const used = allKnown
    ? sum(apps.map((app) => app.usedMiB))
    : state.usedMiB === null
      ? null
      : Math.max(0, state.usedMiB - sum(others.map((app) => app.usedMiB)));
  if (used === null || state.totalMiB === null || state.totalMiB <= 0) {
    return `Unreal (${name}) is using the graphics card, but how much of it could not be read. Not running, so the editor is not starved. Close it or run this again.`;
  }
  if (used > share * state.totalMiB) {
    const gib = (mib: number): string => (mib / 1024).toFixed(1);
    return `Unreal (${name}) holds ${gib(used)} of ${gib(state.totalMiB)} GiB on the graphics card, more than ${Math.round(share * 100)}% of it. Not running, so the editor keeps its memory.`;
  }
  return null;
}

/** Why the soak should pause now: a game on the card, or Unreal over its share. */
export function whyPause(gpu: GpuState): string | null {
  return whyNotNow(gpu.card) ?? whyNotUnreal(gpu.unreal);
}

/** SCHED_IDLE's number in a /proc stat line's policy field. */
const SCHED_IDLE = 5;

/** True when a /proc `stat` line says the idle scheduler; false when it cannot be read. */
export function idleScheduledIn(stat: string): boolean {
  // Field 2 is "(comm)" and may hold spaces or ")": the rest starts after the LAST ")". Field 41,
  // the policy, is then the 39th after it.
  const rest = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/);
  return Number(rest[38]) === SCHED_IDLE;
}

export interface PreflightFacts {
  interfaces: readonly string[];
  priority: number;
  /** The process runs under the idle scheduler (SCHED_IDLE), lower than any nice (M3). */
  idleScheduled: boolean;
  gpu: GpuState;
  env: NodeJS.ProcessEnv;
  go: boolean;
  sandbox: {
    modelsWritable: boolean;
    hiddenVisible: readonly string[];
    /** Folders that must be read-only in the sandbox but took a probe file (R32). */
    outsideWritable: readonly string[];
  };
  recallModelOnDisk: boolean;
}

/** The reasons not to start, as sentences for the terminal. Empty when the soak may run. */
export function preflight(facts: PreflightFacts): string[] {
  const reasons: string[] = [];
  if (!facts.go) {
    reasons.push(
      "This is a dry run: the live soak runs for hours and needs the owner's go-ahead. Add --go once it has been given.",
    );
  }
  const loopback = (name: string): boolean => /^lo\d*$/.test(name);
  const outside = facts.interfaces.filter((name) => !loopback(name));
  if (outside.length > 0) {
    reasons.push(
      `The machine has more than the loopback interface (${outside.join(", ")}). The soak must run with only loopback, so nothing can leave the machine.`,
    );
  } else if (!facts.interfaces.some(loopback)) {
    // An empty list is no proof of a sandbox: the network namespace always has loopback (T2).
    reasons.push(
      "No network interface is listed, not even loopback, so the sandbox's network cannot be checked.",
    );
  }
  // M3: nice 19, or the idle scheduler, which runs only when nothing else wants the CPU. A
  // process tuner (ananicy-cpp's node rule) may move her to nice 16 on the idle scheduler.
  if (facts.priority < 19 && !facts.idleScheduled) {
    reasons.push(
      `The soak is not running at the lowest priority (nice ${facts.priority}, needs 19 or the idle scheduler). Start it with nice -n 19 so the desktop stays responsive.`,
    );
  }
  const card = whyPause(facts.gpu);
  if (card !== null) reasons.push(card);
  if (facts.sandbox.modelsWritable) {
    reasons.push(
      "The models folder is writable from the sandbox. It must be read-only so the soak cannot change a model.",
    );
  }
  if (facts.sandbox.outsideWritable.length > 0) {
    reasons.push(
      `The sandbox lets the run write outside its root and --out: ${facts.sandbox.outsideWritable.join(", ")}. Only those two may be writable.`,
    );
  }
  if (facts.sandbox.hiddenVisible.length > 0) {
    reasons.push(
      `The sandbox can see folders that must stay hidden: ${facts.sandbox.hiddenVisible.join(", ")}.`,
    );
  }
  if (facts.env["ASTRA_NAVI_NO_CODE_FIXES"] !== "1") {
    reasons.push(
      "ASTRA_NAVI_NO_CODE_FIXES is not set to 1, so self-repair could edit code during the soak.",
    );
  }
  if (!facts.recallModelOnDisk) {
    reasons.push("The recall model is not on disk. Stopping now, not after 48 samples of misses.");
  }
  return reasons;
}

/** Each loop scored on its own ledger, so a repeated alert step in two loops is no duplicate. */
export function scoreLoops(
  loops: readonly { index: number; script: Script; events: readonly LedgerEvent[] }[],
): { index: number; name: string; score: EveningScore; gate: ReturnType<typeof gate> }[] {
  return loops.map(({ index, script, events }) => {
    const score = scoreEvening(events, script);
    return { index, name: script.name, score, gate: gate(score) };
  });
}
