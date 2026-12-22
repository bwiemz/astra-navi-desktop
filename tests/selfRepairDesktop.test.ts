/**
 * The desktop app's self-repair host (`src/main/selfRepairDesktop.ts`) and the repair API of the
 * desktop voice and listener (`VoiceController.repair`). The journal, the settings and the
 * reports stay in the daemon, reached through a link: here a fake one, or the daemon's real
 * self-repair subsystem over its own RPCs. Time is a fake clock throughout; tests await records,
 * reports and events, never the wall clock.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { HelperModelNotDownloadedError } from "../src/core/helperModels.ts";
import { HOLD_CAP_MS } from "../src/core/talkOverHold.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import { REPAIR_CALL_DEADLINE_MS, RepairCallLate } from "../src/core/selfRepair/deadline.ts";
import {
  RepairHistoryUnreadable,
  type JournalRecord,
  type RepairJob,
} from "../src/core/selfRepair/journal.ts";
import { plainReport } from "../src/core/selfRepair/report.ts";
import type { ErrorClass, FailureSignature } from "../src/core/selfRepair/signature.ts";
import {
  GPU_BARRED_NOTE,
  GPU_UNKNOWN_NOTE,
  HELD_BACK_NOTE,
  IN_USE_WAIT_CAP_MS,
  type PastJob,
} from "../src/core/selfRepair/supervisor.ts";
import { TEST_PHRASE } from "../src/core/selfRepair/targets/voiceAndHearing.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { SpokenAudio, VoiceBackend } from "../src/core/voice/backend.ts";
import { ExpressiveGpuTtsBackend } from "../src/core/voice/expressiveGpuTts.ts";
import { Listener, type ListenerOptions } from "../src/core/voice/listener.ts";
import {
  attachedLink,
  createDesktopSelfRepair,
  embeddedLink,
  type DaemonRepairLink,
  type DesktopSelfRepair,
  type DesktopSelfRepairDeps,
  type RepairHostState,
} from "../src/main/selfRepairDesktop.ts";
import {
  createVoiceController,
  type DesktopVoiceRepair,
  type VoiceController,
} from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { cleanUpRigs, driveUntil, makeRig, START_MS } from "./helpers/selfRepairHost.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
  await cleanUpRigs();
  vi.restoreAllMocks();
});

const ENABLED: RepairHostState = {
  gpuFree: true,
  safeMode: false,
  enabled: true,
  maxAttempts: 10,
  held: false,
};
const VOICE_CHECK = "a test phrase made in memory";
const HOUR = 3_600_000;
const HEARD_CHECK = "it heard a test phrase";
const UNREACHABLE = "The daemon is not running.";

/** Lets every queued promise and timer callback run (the clock stays where it is). */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Steps the fake clock until `done` settles. Bounded: it throws rather than spin for ever. */
async function drive<T>(clock: FakeRepairClock, done: Promise<T>, stepMs = 5_000): Promise<T> {
  let settled = false;
  const watched = done.finally(() => {
    settled = true;
  });
  for (let i = 0; i < 400 && !settled; i += 1) {
    await flush();
    await clock.advance(stepMs);
  }
  if (!settled) throw new Error("did not settle");
  return watched;
}

/** Steps the fake clock `ms` forward in 5 s steps, letting woken work run between them. */
async function pass(clock: FakeRepairClock, ms: number): Promise<void> {
  for (let gone = 0; gone < ms; gone += 5_000) {
    await flush();
    await clock.advance(5_000);
  }
  await flush();
}

type Waiter<T> = { match: (value: T) => boolean; resolve: (value: T) => void };

function wake<T>(waiters: Waiter<T>[], value: T): void {
  for (const waiter of [...waiters]) {
    if (!waiter.match(value)) continue;
    waiters.splice(waiters.indexOf(waiter), 1);
    waiter.resolve(value);
  }
}

/**
 * The daemon, as the desktop host reaches it. On its own it is a fake that says repairs are on;
 * given an `inner` link (the real subsystem's RPCs) it passes every call through and watches.
 */
class WatchedLink implements DaemonRepairLink {
  readonly records: JournalRecord[] = [];
  readonly refused: unknown[] = [];
  readonly reports: RepairJob[] = [];
  /** The daemon's journal, as `pastJobs` reads it, when there is no `inner` link. */
  past: PastJob[] = [];
  state: RepairHostState = { ...ENABLED };
  /** Every call fails, as when the daemon cannot be reached. */
  down = false;
  /** While set, `hostState` answers only once it settles: a daemon that stopped answering. */
  stall: Promise<void> | null = null;
  /** `hostState` calls waiting on `stall` now. */
  stalled = 0;
  hostStateCalls = 0;
  private readonly inner: DaemonRepairLink | null;
  private readonly recordWaiters: Waiter<JournalRecord>[] = [];
  private readonly reportWaiters: Waiter<RepairJob>[] = [];
  private readonly deliveredWaiters: Waiter<RepairJob>[] = [];
  private readonly stateWaiters: Waiter<number>[] = [];

  constructor(inner: DaemonRepairLink | null = null) {
    this.inner = inner;
  }

  async record(r: JournalRecord): Promise<void> {
    if (this.down) throw new Error(UNREACHABLE);
    try {
      await this.inner?.record(r);
    } catch (error) {
      this.refused.push(error);
      throw error;
    }
    this.records.push(r);
    wake(this.recordWaiters, r);
  }

  async report(job: RepairJob): Promise<void> {
    // Seen even when it fails, so a test can build the notice it expects.
    this.reports.push(job);
    wake(this.reportWaiters, job);
    if (this.down) throw new Error(UNREACHABLE);
    await this.inner?.report(job);
    wake(this.deliveredWaiters, job);
  }

  async hostState(): Promise<RepairHostState> {
    this.hostStateCalls += 1;
    try {
      if (this.stall) {
        this.stalled += 1;
        await this.stall;
        this.stalled -= 1;
      }
      if (this.down) throw new Error(UNREACHABLE);
      return this.inner === null ? { ...this.state } : await this.inner.hostState();
    } finally {
      wake(this.stateWaiters, this.hostStateCalls);
    }
  }

  async fixStats(
    sig: FailureSignature,
  ): Promise<Map<string, { verified: number; failedInARow: number }>> {
    if (this.down) throw new Error(UNREACHABLE);
    return this.inner === null ? new Map() : this.inner.fixStats(sig);
  }

  /** The next `barred` calls refuse with these, in order (NB4). */
  barredRefusals: Error[] = [];
  barredCalls = 0;

  async barred(sig: FailureSignature): Promise<Set<string>> {
    this.barredCalls += 1;
    if (this.down) throw new Error(UNREACHABLE);
    const refusal = this.barredRefusals.shift();
    if (refusal !== undefined) throw refusal;
    return this.inner === null ? new Set() : this.inner.barred(sig);
  }

  async pastJobs(): Promise<PastJob[]> {
    if (this.down) throw new Error(UNREACHABLE);
    return this.inner === null ? [...this.past] : this.inner.pastJobs();
  }

  /** The first record `match` accepts, already sent or still to come. */
  recorded(match: (r: JournalRecord) => boolean): Promise<JournalRecord> {
    const seen = this.records.find(match);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise((resolve) => this.recordWaiters.push({ match, resolve }));
  }

  /** The next report the host hands over. */
  nextReport(): Promise<RepairJob> {
    return new Promise((resolve) => this.reportWaiters.push({ match: () => true, resolve }));
  }

  /** The next report the daemon accepted (its `repair.report` answered). */
  nextDelivered(): Promise<RepairJob> {
    return new Promise((resolve) => this.deliveredWaiters.push({ match: () => true, resolve }));
  }

  /** Resolves once the host has asked for the daemon's state at least `n` times in all. */
  askedState(n = 1): Promise<void> {
    if (this.hostStateCalls >= n) return Promise.resolve();
    return new Promise((resolve) =>
      this.stateWaiters.push({ match: (count) => count >= n, resolve: () => resolve() }),
    );
  }
}

const isT =
  (t: JournalRecord["t"]) =>
  (r: JournalRecord): boolean =>
    r.t === t;

/** The desktop voice and listener as the repair API shows them, steered by the test. */
class FakeVoice {
  voiceState: "off" | "ok" | "broken" = "ok";
  hearingState: "off" | "ok" | "broken" = "ok";
  errorClass: ErrorClass = "exit";
  /** A rebuild brings a broken part back. */
  rebuildHeals = true;
  gpu = false;
  busy = false;
  /** 8B-1: her brain holds its work for his words, as this voice asked. */
  held = false;
  /** 8B-1: her speech is paused for his barge-in. */
  paused = false;
  readonly rebuilds: string[] = [];
  synths = 0;
  readonly heard: Float32Array[] = [];
  voiceStateReads = 0;
  hearingStateReads = 0;

  readonly repair: DesktopVoiceRepair = {
    voice: {
      rebuild: () => {
        this.rebuilds.push("voice");
        if (this.rebuildHeals) this.voiceState = "ok";
        return Promise.resolve();
      },
      // A working voice makes a second of sound; a broken one, silence.
      synthTest: () => {
        this.synths += 1;
        return Promise.resolve({
          samples: new Float32Array(24_000).fill(this.voiceState === "ok" ? 0.5 : 0),
          sampleRate: 24_000,
        });
      },
      state: () => {
        this.voiceStateReads += 1;
        return this.voiceState;
      },
      lastErrorClass: () => this.errorClass,
      usesGpu: () => this.gpu,
    },
    hearing: {
      rebuild: () => {
        this.rebuilds.push("hearing");
        if (this.rebuildHeals) this.hearingState = "ok";
        return Promise.resolve();
      },
      transcribe: (samples16k) => {
        this.heard.push(samples16k);
        return Promise.resolve(this.hearingState === "ok" ? "Testing one two three." : "");
      },
      state: () => {
        this.hearingStateReads += 1;
        return this.hearingState;
      },
      lastErrorClass: () => this.errorClass,
    },
    inUse: () => this.busy,
    held: () => this.held,
    speakerPaused: () => this.paused,
  };
}

function makeHost(
  voice: Pick<VoiceController, "repair">,
  link: DaemonRepairLink,
  clock: FakeRepairClock,
  extra: Partial<DesktopSelfRepairDeps> = {},
): { host: DesktopSelfRepair; notices: string[] } {
  const notices: string[] = [];
  const host = createDesktopSelfRepair({
    voice,
    link,
    clock,
    showNotice: (text) => notices.push(text),
    ...extra,
  });
  cleanups.push(() => host.stop());
  return { host, notices };
}

/** Waits until the host has said it started and read the daemon's settings once. */
async function started(link: WatchedLink): Promise<void> {
  await link.recorded(isT("host-start"));
  await link.askedState();
  await flush();
}

describe("the desktop host over a link", () => {
  it("appends host-start first through the link, and stop() appends host-stop", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const { host } = makeHost(new FakeVoice(), link, clock);
    await started(link);
    expect(link.records[0]).toEqual({ t: "host-start", host: "desktop", at: START_MS });
    await host.stop();
    expect(link.records.map((r) => r.t)).toEqual(["host-start", "host-stop"]);
    expect(link.records[1]).toEqual({ t: "host-stop", host: "desktop", at: START_MS });
  });

  it("keeps no journal of its own: every record goes to the daemon", () => {
    const source = readFileSync(join(process.cwd(), "src/main/selfRepairDesktop.ts"), "utf8");
    expect(source).not.toMatch(/from "node:fs|new RepairJournal|SealedLog/);
  });

  it("a voice-error hint probes, rebuilds through repair.voice.rebuild() and verifies by synthesis; records and the outcome go through the link", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    const { host, notices } = makeHost(voice, link, clock);
    await started(link);
    const reported = link.nextReport();
    host.hint("voice-error");
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(voice.rebuilds).toEqual(["voice"]);
    expect(voice.synths).toBe(1);
    expect(link.records.map((r) => r.t)).toEqual([
      "host-start",
      "job-start",
      "attempt-start",
      "attempt-end",
      "job-end",
    ]);
    const start = link.records[1];
    expect(start).toMatchObject({
      t: "job-start",
      target: "voice:desktop",
      signature: { target: "voice:desktop", errorClass: "exit" },
      hintKind: "voice-error",
      host: "desktop",
    });
    expect(link.records[3]).toMatchObject({
      t: "attempt-end",
      result: "verified",
      verify: { what: VOICE_CHECK, ok: true },
    });
    const job = await reported;
    expect(start?.t === "job-start" ? start.jobId : null).toBe(job.id);
    expect(job.outcome).toBe("fixed");
    // Reached the daemon, so nothing is shown here.
    expect(notices).toEqual([]);
  });

  it("a hearing-error hint rebuilds the listener and checks it hears the test phrase", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.hearingState = "broken";
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("hearing-error");
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(voice.rebuilds).toEqual(["hearing"]);
    expect(voice.heard).toHaveLength(1);
    expect(link.records.find(isT("job-start"))).toMatchObject({ target: "hearing:desktop" });
    expect(link.records.find(isT("attempt-end"))).toMatchObject({
      verify: { what: HEARD_CHECK, ok: true },
    });
  });

  it("with the daemon unreachable, a job ends gave_up and showNotice gets plainReport", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    const { host, notices } = makeHost(voice, link, clock);
    await started(link);
    // The daemon goes away after it said repairs are on: the host goes on with what it last said.
    link.down = true;
    const reported = link.nextReport();
    host.hint("voice-error");
    const job = await drive(clock, reported);
    await flush();
    expect(job.outcome).toBe("gave_up");
    expect(job.detail).toBe(UNREACHABLE);
    // The write-ahead record failed, so no fix ran.
    expect(voice.rebuilds).toEqual([]);
    expect(notices).toEqual([plainReport(job, "Voice (desktop app)", 10)]);
  });

  it("that fallback report makes no chat caution: the app hands the host notifyOnly", () => {
    // src/main/index.ts is the whole Electron main process and cannot run here, so its two
    // pieces are checked by their text: the host's `showNotice` is `notifyOnly`, and
    // `notifyOnly` raises a desktop notification and sends nothing to her window.
    const main = readFileSync(join(process.cwd(), "src/main/index.ts"), "utf8");
    const call = /createDesktopSelfRepair\(\{[\s\S]*?\n {4}\}\);/.exec(main)?.[0] ?? "";
    expect(call).toMatch(/\n {6}showNotice: notifyOnly,\n/);
    const notifyOnly =
      /function notifyOnly\(text: string\): void \{[\s\S]*?\n\}/.exec(main)?.[0] ?? "";
    expect(notifyOnly).toContain("desktopNotification(message)");
    expect(notifyOnly).not.toMatch(/sendToWindow|caution|showNotice\(/);
  });

  it("asks the daemon whether the card is free before a GPU step, and waits while it is not", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    link.state.gpuFree = false;
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.gpu = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("voice-error");
    await link.recorded(isT("job-start"));
    const asked = link.hostStateCalls;
    await pass(clock, 30_000);
    expect(voice.rebuilds).toEqual([]);
    expect(link.records.filter(isT("attempt-start"))).toEqual([]);
    expect(link.hostStateCalls).toBeGreaterThan(asked);
    link.state.gpuFree = true;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(voice.rebuilds).toEqual(["voice"]);
  });

  it("a history read the link drops is asked again: his GPU voice is rebuilt, not dropped for the processor's (NB4)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    // The link drops, then an answer it cannot read, then the daemon answers.
    link.barredRefusals = [new Error("Daemon IPC connection closed."), new Error("bad shape")];
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.gpu = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    const reported = link.nextReport();
    host.hint("voice-error");
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(link.barredCalls).toBe(3);
    expect(voice.rebuilds).toEqual(["voice"]);
    expect((await reported).detail ?? "").not.toMatch(/could not be read/);
  });

  it("a history read that keeps failing leaves the GPU fixes out of this job, and never says the log could not be read (NB4)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    link.barredRefusals = Array.from({ length: 50 }, () => new Error("Timed out"));
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.gpu = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    const reported = link.nextReport();
    host.hint("voice-error");
    await drive(clock, link.recorded(isT("job-end")));
    const job = await reported;
    // No GPU rebuild ran on a history nobody could check, and the log is not blamed.
    expect(voice.rebuilds).toEqual([]);
    expect(job).toMatchObject({ outcome: "gave_up", attempts: [], detail: GPU_UNKNOWN_NOTE });
    expect(JSON.stringify(job)).not.toMatch(/could not be read/);
    expect(plainReport(job, "Voice")).not.toMatch(/could not be read/);
  });

  it("the daemon's own answer that its log could not be read, as its socket carries it, still keeps GPU fixes out (NB4)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    // Only the message crosses the socket: the error's name is lost on the way.
    link.barredRefusals = [new Error(new RepairHistoryUnreadable().message)];
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.gpu = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    const reported = link.nextReport();
    host.hint("voice-error");
    await drive(clock, link.recorded(isT("job-end")));
    const job = await reported;
    expect(link.barredCalls).toBe(1);
    expect(voice.rebuilds).toEqual([]);
    expect(job).toMatchObject({ outcome: "gave_up", attempts: [], detail: GPU_BARRED_NOTE });
  });

  it.each([
    ["the desktop's own hold", "desktop"],
    ["a hold the daemon reports", "daemon"],
  ] as const)("while held (%s), a hearing job neither probes nor rebuilds", async (_, by) => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.hearingState = "broken";
    if (by === "desktop") voice.held = true;
    else link.state.held = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("hearing-error");
    await pass(clock, 30_000);
    expect(voice.hearingStateReads).toBe(0);
    expect(voice.rebuilds).toEqual([]);
    expect(link.records.filter(isT("job-start"))).toEqual([]);
    voice.held = false;
    link.state.held = false;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(voice.hearingStateReads).toBeGreaterThan(0);
    expect(voice.rebuilds).toEqual(["hearing"]);
  });

  it.each(["voice", "hearing"] as const)(
    "while her speech is paused for his barge-in, a %s job neither probes nor fixes until it goes on",
    async (part) => {
      const clock = new FakeRepairClock(START_MS);
      const link = new WatchedLink();
      const voice = new FakeVoice();
      if (part === "voice") voice.voiceState = "broken";
      else voice.hearingState = "broken";
      voice.paused = true;
      const reads = (): number =>
        part === "voice" ? voice.voiceStateReads : voice.hearingStateReads;
      const { host } = makeHost(voice, link, clock);
      await started(link);
      host.hint(part === "voice" ? "voice-error" : "hearing-error");
      await pass(clock, 30_000);
      expect(reads()).toBe(0);
      expect(voice.rebuilds).toEqual([]);
      expect(link.records.filter(isT("job-start"))).toEqual([]);
      voice.paused = false;
      const end = await drive(clock, link.recorded(isT("job-end")));
      expect(end).toMatchObject({ outcome: "fixed" });
      expect(reads()).toBeGreaterThan(0);
      expect(voice.rebuilds).toEqual([part]);
    },
  );

  it("a hold the daemon reports is read again while it lasts: its end is seen at the next check, not the next minute", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.hearingState = "broken";
    link.state.held = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("hearing-error");
    await pass(clock, 30_000);
    expect(voice.hearingStateReads).toBe(0);
    link.state.held = false;
    // Two 5 s checks: the first reads the daemon again, the second sees the hold is over. Its
    // settings are next read at the minute.
    await pass(clock, 15_000);
    expect(voice.hearingStateReads).toBeGreaterThan(0);
    expect(link.records.filter(isT("job-start"))).toHaveLength(1);
  });

  it("while the daemon says held, the hold checks read it again one call at a time, even when it stops answering", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.hearingState = "broken";
    link.state.held = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    const before = link.hostStateCalls;
    host.hint("hearing-error");
    // The probe reads safe mode, then the first hold check reads the daemon again.
    await link.askedState(before + 2);
    await flush();
    // From here the daemon takes calls and never answers them.
    link.stall = new Promise<void>(() => undefined);
    await pass(clock, 30_000);
    expect(link.stalled).toBe(1);
    expect(voice.hearingStateReads).toBe(0);
  });

  it.each([
    ["a hold", "held"],
    ["paused speech", "paused"],
  ] as const)(
    "%s whose end never arrives holds repairs back no longer than the hold cap and its slack; the wait is no attempt",
    async (_, flag) => {
      const clock = new FakeRepairClock(START_MS);
      const link = new WatchedLink();
      const voice = new FakeVoice();
      voice.hearingState = "broken";
      // Its end is never heard: the flag stays up for the whole test.
      voice[flag] = true;
      const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { host } = makeHost(voice, link, clock);
      await started(link);
      host.hint("hearing-error");
      // Through the cap and most of its slack: still waiting, nothing probed.
      await pass(clock, HOLD_CAP_MS + 10_000);
      expect(voice.hearingStateReads).toBe(0);
      expect(link.records.filter(isT("job-start"))).toEqual([]);
      const end = await drive(clock, link.recorded(isT("job-end")));
      expect(voice.hearingStateReads).toBeGreaterThan(0);
      expect(end).toMatchObject({ outcome: "fixed" });
      // The wait was never an attempt: the one attempt is the rebuild that fixed it.
      expect(link.records.filter(isT("attempt-start"))).toMatchObject([{ n: 1, fix: "rebuild" }]);
      expect(voice.rebuilds).toEqual(["hearing"]);
      const said = warned.mock.calls.filter(([line]) =>
        String(line).includes("longer than any hold"),
      );
      expect(said).toHaveLength(1);
    },
  );

  it("a hold read again after a gap in the readings is counted from then: one that began unseen is not cut short", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.hearingState = "broken";
    voice.paused = true;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("hearing-error");
    await pass(clock, 10_000);
    // A brain hold comes too: while it is read as held, the paused speech is not read at all.
    voice.held = true;
    await pass(clock, 40_000);
    voice.held = false;
    // The pause is read again 45 s after its last reading, so it may be a new one: counted from
    // now, it still holds the repair back at 90 s, past where the first reading's count would end.
    await pass(clock, 40_000);
    expect(voice.hearingStateReads).toBe(0);
    expect(link.records.filter(isT("job-start"))).toEqual([]);
    voice.paused = false;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
  });

  it("a hold whose end never arrives cannot keep the later rebuild skipping for ever: past the in-use cap a skip counts as a try, and the ladder goes on", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    // The first rebuild's check fails, so the later rebuild is due, and its 30 s wait reads no
    // hold: the reading after it is a new hold, and the step is skipped again and again.
    voice.rebuildHeals = false;
    voice.repair.voice.cpuFallback = () => {
      voice.voiceState = "ok";
      return Promise.resolve();
    };
    // Its end is never heard: the hold stays up for the whole test.
    voice.held = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { host } = makeHost(voice, link, clock);
    await started(link);
    const hintedAt = clock.now();
    host.hint("voice-error");
    // Before the fix it never ended: the drive below ran out at 33 minutes.
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "worked_around", fixThatWorked: "cpu-voice" });
    expect(clock.now() - hintedAt).toBeLessThan(2 * IN_USE_WAIT_CAP_MS);
    const starts = link.records.flatMap((r) => (r.t === "attempt-start" ? [r] : []));
    const ends = link.records.flatMap((r) => (r.t === "attempt-end" ? [r] : []));
    expect(starts.map((r) => r.fix)).toEqual([
      "rebuild",
      ...starts.slice(1, -1).map(() => "rebuild-later"),
      "cpu-voice",
    ]);
    // Skipped while the hold read as new, until the skip past the cap counted, with its note.
    const later = ends.slice(1, -1);
    expect(later.length).toBeGreaterThanOrEqual(2);
    expect(later.map((r) => r.result)).toEqual([
      ...later.slice(0, -1).map(() => "skipped"),
      "failed",
    ]);
    expect(later.at(-1)?.verify).toEqual({ what: "held back", ok: false, detail: HELD_BACK_NOTE });
    expect((later.at(-1)?.at ?? 0) - (starts[1]?.at ?? 0)).toBeGreaterThan(IN_USE_WAIT_CAP_MS);
    // Nothing was rebuilt over the hold after the first try.
    expect(voice.rebuilds).toEqual(["voice"]);
  });

  it("a session-end on the main window appends host-stop, best effort (R4)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const win = new EventEmitter();
    makeHost(new FakeVoice(), link, clock, { mainWindow: () => win });
    await started(link);
    win.emit("session-end");
    await expect(link.recorded(isT("host-stop"))).resolves.toEqual({
      t: "host-stop",
      host: "desktop",
      at: START_MS,
    });
  });

  it("starts no job while repairs are off in his settings, and starts again once they are on", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    link.state.enabled = false;
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("voice-error");
    await pass(clock, 150_000);
    expect(link.records.map((r) => r.t)).toEqual(["host-start"]);
    expect(voice.rebuilds).toEqual([]);
    link.state.enabled = true;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
  });

  it("a running job stops within a minute of his turning repairs off, as the CLI tells him (I4)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.rebuildHeals = false;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    host.hint("voice-error");
    await link.recorded(isT("attempt-start"));
    link.state.enabled = false;
    const turnedOffAt = clock.now();
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "cancelled" });
    expect(clock.now() - turnedOffAt).toBeLessThanOrEqual(60_000);
    expect(link.reports).toEqual([]);
  });

  it("reads the limit fresh before each try: lowered during try 3, the job stops at 3 (line 260)", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.rebuildHeals = false;
    const { host } = makeHost(voice, link, clock);
    await started(link);
    // Hinted 25 s in, so the minute's settings read falls before try 3 and none falls between
    // try 3 and the next limit check: only a fresh read can see the change.
    await pass(clock, 25_000);
    const atTry = (n: number) => (r: JournalRecord) => r.t === "attempt-start" && r.n === n;
    host.hint("voice-error");
    const third = await drive(clock, link.recorded(atTry(3)));
    link.state.maxAttempts = 3;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "gave_up" });
    expect(link.records.filter(isT("attempt-start"))).toHaveLength(3);
    expect(third.at).toBeGreaterThan(START_MS + 60_000);
  });

  it("never writes host-stop for a run whose host-start never landed", async () => {
    // Else the last run's open attempts would read as a clean end, and a crash would never bar.
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    link.down = true;
    const { host } = makeHost(new FakeVoice(), link, clock);
    await link.askedState();
    await flush();
    link.down = false;
    await host.stop();
    expect(link.records).toEqual([]);
  });

  it("with the daemon unreachable from the start, records nothing and starts nothing until it answers", async () => {
    const clock = new FakeRepairClock(START_MS);
    const link = new WatchedLink();
    link.down = true;
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    const { host } = makeHost(voice, link, clock);
    await link.askedState().catch(() => undefined);
    host.hint("voice-error");
    await pass(clock, 30_000);
    expect(link.records).toEqual([]);
    expect(voice.rebuilds).toEqual([]);
    link.down = false;
    const end = await drive(clock, link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(link.records[0]).toMatchObject({ t: "host-start", host: "desktop" });
  });
});

describe("the links", () => {
  const SIG: FailureSignature = { target: "voice:desktop", errorClass: "exit" };
  const RECORD: JournalRecord = { t: "host-start", host: "desktop", at: START_MS };
  const JOB = { id: "job-1" } as RepairJob;

  function answers(method: string): unknown {
    switch (method) {
      case "repair.fixStats":
        return [["rebuild", { verified: 2, failedInARow: 0 }]];
      case "repair.barred":
        return ["rebuild-later"];
      case "repair.hostState":
        return { ...ENABLED, gpuFree: false };
      default:
        return { ok: true };
    }
  }

  it.each(["embedded", "attached"] as const)(
    "the %s link calls the repair.* RPCs and turns their arrays back into a Map and a Set",
    async (mode) => {
      const calls: [string, unknown][] = [];
      const call = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
        calls.push([method, params]);
        return Promise.resolve(answers(method));
      };
      const link = mode === "embedded" ? embeddedLink({ invokeRpc: call }) : attachedLink({ call });
      await expect(link.fixStats(SIG)).resolves.toEqual(
        new Map([["rebuild", { verified: 2, failedInARow: 0 }]]),
      );
      await expect(link.barred(SIG)).resolves.toEqual(new Set(["rebuild-later"]));
      await expect(link.hostState()).resolves.toEqual({ ...ENABLED, gpuFree: false });
      await link.record(RECORD);
      await link.report(JOB);
      expect(calls).toEqual([
        ["repair.fixStats", { signature: SIG }],
        ["repair.barred", { signature: SIG }],
        ["repair.hostState", {}],
        ["repair.record", { record: RECORD }],
        ["repair.report", { job: "job-1" }],
      ]);
    },
  );

  it("refuses an answer that is not the shape the daemon sends", async () => {
    const link = embeddedLink({ invokeRpc: () => Promise.resolve({ gpuFree: "yes" }) });
    await expect(link.hostState()).rejects.toThrow();
    await expect(link.fixStats(SIG)).rejects.toThrow();
    await expect(link.barred(SIG)).rejects.toThrow();
  });

  it.each(["embedded", "attached"] as const)(
    "the %s link gives up on each read and report her daemon never answers, at its deadline and not before",
    async (mode) => {
      const clock = new FakeRepairClock(START_MS);
      const never = (): Promise<unknown> => new Promise(() => undefined);
      const link =
        mode === "embedded"
          ? embeddedLink({ invokeRpc: never }, clock)
          : attachedLink({ call: never }, clock);
      const calls: [string, () => Promise<unknown>][] = [
        ["repair.hostState", () => link.hostState()],
        ["repair.report", () => link.report(JOB)],
        ["repair.fixStats", () => link.fixStats(SIG)],
        ["repair.barred", () => link.barred(SIG)],
        ["repair.list", () => link.pastJobs()],
      ];
      for (const [method, start] of calls) {
        let outcome: unknown = "waiting";
        start().then(
          () => (outcome = "answered"),
          (error: unknown) => (outcome = error),
        );
        await clock.advance(REPAIR_CALL_DEADLINE_MS - 1);
        expect(outcome).toBe("waiting");
        await clock.advance(1);
        expect(outcome).toBeInstanceOf(RepairCallLate);
        expect(outcome).toMatchObject({ method, afterMs: REPAIR_CALL_DEADLINE_MS });
      }
      expect(clock.pendingSleeps()).toBe(0);
    },
  );

  it.each(["embedded", "attached"] as const)(
    "the %s link never gives up on a record: her daemon may still write it, however late",
    async (mode) => {
      const clock = new FakeRepairClock(START_MS);
      let land: (() => void) | undefined;
      const slow = (): Promise<unknown> =>
        new Promise((resolve) => {
          land = () => resolve({ ok: true });
        });
      const link =
        mode === "embedded"
          ? embeddedLink({ invokeRpc: slow }, clock)
          : attachedLink({ call: slow }, clock);
      let outcome: unknown = "waiting";
      link.record(RECORD).then(
        () => (outcome = "written"),
        (error: unknown) => (outcome = error),
      );
      await clock.advance(10 * REPAIR_CALL_DEADLINE_MS);
      expect(outcome).toBe("waiting");
      land?.();
      await clock.advance(0);
      expect(outcome).toBe("written");
    },
  );
});

describe("the desktop host when her daemon stops answering", () => {
  /**
   * An attached link to a daemon that answers nothing until `answer()`, which answers every call
   * still waiting (a stalled daemon catching up) and each one after.
   */
  function silentLink(clock: FakeRepairClock): {
    link: DaemonRepairLink;
    calls: string[];
    answer(): void;
  } {
    const calls: string[] = [];
    const waiting: (() => void)[] = [];
    let answering = false;
    const reply = (method: string): unknown => {
      switch (method) {
        case "repair.hostState":
          return ENABLED;
        case "repair.list":
          return { jobs: [] };
        default:
          return { ok: true };
      }
    };
    const link = attachedLink(
      {
        call: (method) => {
          calls.push(method);
          if (answering) return Promise.resolve(reply(method));
          return new Promise((resolve) => waiting.push(() => resolve(reply(method))));
        },
      },
      clock,
    );
    const answer = (): void => {
      answering = true;
      for (const release of waiting.splice(0)) release();
    };
    return { link, calls, answer };
  }

  it("waits on her daemon only to each deadline, and sends its start record once, however late it lands", async () => {
    const clock = new FakeRepairClock(START_MS);
    const daemon = silentLink(clock);
    makeHost(new FakeVoice(), daemon.link, clock);
    await pass(clock, 2 * REPAIR_CALL_DEADLINE_MS);
    // Its settings read gave up, then its wait for the start record did: the match is not stuck.
    expect(daemon.calls).toEqual(["repair.hostState", "repair.record"]);
    // Her daemon catches up: the start record it held is written now.
    daemon.answer();
    // The next settings match, a minute after the first.
    await pass(clock, 60_000 - 2 * REPAIR_CALL_DEADLINE_MS);
    // It sees its first start record landed: no second one, which would wipe what the daemon
    // knows of the last run. It started: the past repairs are read for the quiet rule.
    expect(daemon.calls.filter((m) => m === "repair.record")).toHaveLength(1);
    expect(daemon.calls.slice(0, 4)).toEqual([
      "repair.hostState",
      "repair.record",
      "repair.hostState",
      "repair.list",
    ]);
  });

  it("stop() ends with its start record still out, which is left to land on its own", async () => {
    const clock = new FakeRepairClock(START_MS);
    const daemon = silentLink(clock);
    const { host } = makeHost(new FakeVoice(), daemon.link, clock);
    await pass(clock, REPAIR_CALL_DEADLINE_MS + 5_000);
    expect(daemon.calls).toEqual(["repair.hostState", "repair.record"]);
    await drive(clock, host.stop());
    // Not started, so no stop record: the start record alone is out.
    expect(daemon.calls).toEqual(["repair.hostState", "repair.record"]);
  });

  it("sends its start record again when the first was refused", async () => {
    const clock = new FakeRepairClock(START_MS);
    const records: number[] = [];
    let refuse = true;
    const link = attachedLink(
      {
        call: (method) => {
          if (method === "repair.hostState") return Promise.resolve(ENABLED);
          if (method === "repair.list") return Promise.resolve({ jobs: [] });
          if (method !== "repair.record") return Promise.resolve({ ok: true });
          records.push(clock.now());
          return refuse
            ? Promise.reject(new Error("Daemon IPC connection closed."))
            : Promise.resolve({ ok: true });
        },
      },
      clock,
    );
    makeHost(new FakeVoice(), link, clock);
    await pass(clock, 5_000);
    expect(records).toHaveLength(1);
    refuse = false;
    await pass(clock, 60_000);
    expect(records).toHaveLength(2);
  });

  it("stop() ends when her daemon never answers", async () => {
    const clock = new FakeRepairClock(START_MS);
    const daemon = silentLink(clock);
    const { host } = makeHost(new FakeVoice(), daemon.link, clock);
    await flush();
    await drive(clock, host.stop());
    // The settings read gave up; stopping, it wrote no start record.
    expect(daemon.calls).toEqual(["repair.hostState"]);
  });
});

describe("the desktop host over the daemon's own self-repair RPCs", () => {
  it("writes records the daemon's checks accept, and its report reaches the daemon", async () => {
    const rig = await makeRig();
    await rig.start();
    const link = new WatchedLink(
      embeddedLink({ invokeRpc: (method, params = {}) => rig.rpc(method, params) }),
    );
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    const { host, notices } = makeHost(voice, link, rig.clock);
    await driveUntil(rig, started(link));
    // Accepted, not only sent: the daemon queues its report once `repair.report` has read the job.
    const delivered = link.nextDelivered();
    host.hint("voice-error");
    await driveUntil(rig, delivered);
    await rig.handle.whenReported();
    expect(link.refused).toEqual([]);
    const desktop = (await rig.handle.journal.jobs()).filter((j) => j.host === "desktop");
    expect(desktop).toHaveLength(1);
    expect(desktop[0]).toMatchObject({
      target: "voice:desktop",
      outcome: "fixed",
      fixThatWorked: "rebuild",
      attempts: [
        { n: 1, fix: "rebuild", result: "verified", verify: { what: VOICE_CHECK, ok: true } },
      ],
    });
    // The daemon keeps the fixed aside for her next reply, naming the desktop's voice.
    expect(rig.handle.takeFixedAside()).toContain("my voice in the desktop app");
    // Its learning reads back through the link as a Map.
    await expect(link.fixStats({ target: "voice:desktop", errorClass: "exit" })).resolves.toEqual(
      new Map([["rebuild", { verified: 1, failedInARow: 0 }]]),
    );
    await host.stop();
    expect(link.refused).toEqual([]);
    expect(link.records.at(-1)).toMatchObject({ t: "host-stop", host: "desktop" });
    expect(notices).toEqual([]);
  });

  it("a give-up from before the app restarted keeps the next one quiet, read from the daemon (Minor 1)", async () => {
    const rig = await makeRig();
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    const voice = new FakeVoice();
    voice.voiceState = "broken";
    voice.rebuildHeals = false;
    const invokeRpc = (method: string, params = {}): Promise<unknown> => rig.rpc(method, params);
    const giveUpOnce = async (): Promise<JournalRecord> => {
      const link = new WatchedLink(embeddedLink({ invokeRpc }));
      const { host } = makeHost(voice, link, rig.clock);
      await driveUntil(rig, started(link));
      const ended = link.recorded(isT("job-end"));
      host.hint("voice-error");
      const end = await driveUntil(rig, ended);
      // The app closes.
      await host.stop();
      expect(link.refused).toEqual([]);
      return end;
    };
    const first = await giveUpOnce();
    await rig.clock.advance(HOUR);
    const second = await giveUpOnce();
    expect(first).toMatchObject({ outcome: "gave_up" });
    expect(first).not.toHaveProperty("quiet");
    expect(second).toMatchObject({ outcome: "gave_up", quiet: true });
  });
});

// --- The real desktop voice controller -------------------------------------------------------

type TestBackend = VoiceBackend & {
  said: { text: string; language: string }[];
  disposed: Promise<void>;
};

type BackendPlan = {
  /** How each sentence goes: it throws `fails` when given. */
  fails?: unknown;
  /** Dispose waits for this before it resolves (a rebuild stopped midway). */
  disposeGate?: Promise<void>;
};

function testBackend(plan: BackendPlan): TestBackend {
  let markDisposed: () => void = () => undefined;
  const disposed = new Promise<void>((resolve) => {
    markDisposed = resolve;
  });
  const said: TestBackend["said"] = [];
  return {
    label: "test voice",
    said,
    disposed,
    supports: () => true,
    warm: () => Promise.resolve(),
    synthesize: (text, language): Promise<SpokenAudio> => {
      said.push({ text, language });
      if (plan.fails !== undefined) return Promise.reject(plan.fails);
      return Promise.resolve({ samples: new Float32Array(24_000).fill(0.5), sampleRate: 24_000 });
    },
    rest: () => Promise.resolve(),
    dispose: async () => {
      markDisposed();
      await plan.disposeGate;
    },
  };
}

type RealVoice = {
  controller: VoiceController;
  config: ConfigStore;
  sent: VoiceEvent[];
  hints: unknown[][];
  backends: TestBackend[];
  /** Resolves with the next voice event `match` accepts. */
  nextSent(match: (e: VoiceEvent) => boolean): Promise<VoiceEvent>;
  link: WatchedLink;
  clock: FakeRepairClock;
  host: DesktopSelfRepair;
};

/**
 * A real voice controller whose voice engines come from `plans` (one per build, the last one
 * repeating), with a desktop host over a fake link.
 */
async function realVoice(
  plans: BackendPlan[],
  options: { backend?: () => VoiceBackend } = {},
): Promise<RealVoice> {
  const dir = await mkdtemp(join(tmpdir(), "astra-self-repair-desktop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
  });
  const sent: VoiceEvent[] = [];
  const sentWaiters: Waiter<VoiceEvent>[] = [];
  const hints: unknown[][] = [];
  const backends: TestBackend[] = [];
  let host: DesktopSelfRepair | null = null;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () => null,
    sendToWindow: (channel, payload) => {
      if (channel !== "voice:event") return;
      const event = payload as VoiceEvent;
      sent.push(event);
      wake(sentWaiters, event);
    },
    // The real binder probes the screen through a helper; nothing here needs it.
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    onRepairHint: (...args: unknown[]) => {
      hints.push(args);
      host?.hint(args[0] as "voice-error" | "hearing-error");
    },
    createBackendOverride:
      options.backend ??
      (() => {
        const plan = plans[Math.min(backends.length, plans.length - 1)] ?? {};
        const backend = testBackend(plan);
        backends.push(backend);
        return backend;
      }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const clock = new FakeRepairClock(START_MS);
  const link = new WatchedLink();
  host = makeHost(controller, link, clock).host;
  await started(link);
  return {
    controller,
    config,
    sent,
    hints,
    backends,
    nextSent: (match) => {
      const seen = sent.find(match);
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise((resolve) => sentWaiters.push({ match, resolve }));
    },
    link,
    clock,
    host,
  };
}

const ENGINE_DIED = new Error("the voice engine exited (exit 1)");
/** What the designed-voice server says when Hugging Face's offline mode bars a file it wants. */
const OFFLINE_REFUSAL = new Error(
  "OfflineModeIsEnabled: Cannot reach https://huggingface.co/api/models/Qwen/Qwen3-TTS-12Hz-0.6B-Base: offline mode is enabled.",
);
const isState = (e: VoiceEvent): boolean => e.type === "state";

describe("the desktop voice controller's repair API", () => {
  it("a voice error hints voice-error, its kind only; the repair rebuilds and checks with the test phrase in memory, never played", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    expect(v.controller.repair.voice.usesGpu?.()).toBe(false);
    expect(v.controller.repair.voice.cpuFallback).toBeUndefined();
    const ended = v.link.recorded(isT("job-end"));
    v.controller.speaker()?.say("Hello there.");
    const end = await drive(v.clock, ended);
    expect(v.hints).toEqual([["voice-error"]]);
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(v.link.records.find(isT("job-start"))).toMatchObject({
      target: "voice:desktop",
      signature: { errorClass: "exit" },
    });
    expect(v.backends).toHaveLength(2);
    expect(v.backends[1]?.said).toEqual([{ text: TEST_PHRASE, language: "en" }]);
    // Nothing reached the Speaker's audio out: the check was made in memory only.
    expect(v.sent.filter((e) => e.type === "audio")).toEqual([]);
    expect(v.controller.repair.voice.state()).toBe("ok");
  });

  it("an error from a voice model he never allowed is not breakage, and sends no hint", async () => {
    const v = await realVoice([
      { fails: new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]) },
    ]);
    v.controller.speaker()?.say("Hello there.");
    await v.nextSent((e) => e.type === "error");
    await flush();
    expect(v.hints).toEqual([]);
    expect(v.controller.repair.voice.state()).toBe("ok");
  });

  it("a designed voice that offline mode keeps from a file is off, not broken: no hint, no job, no rebuild (item 7)", async () => {
    const plan: BackendPlan = { fails: OFFLINE_REFUSAL };
    const v = await realVoice([plan]);
    v.controller.speaker()?.say("Hello there.");
    await v.nextSent((e) => e.type === "error");
    await flush();
    expect(v.hints).toEqual([]);
    expect(v.controller.repair.voice.state()).toBe("off");
    // The minute's poll finds nothing to repair either, and nothing is said about it.
    await pass(v.clock, 150_000);
    expect(v.link.records.filter(isT("job-start"))).toEqual([]);
    expect(v.link.reports).toEqual([]);
    expect(v.backends).toHaveLength(1);
    // The last failure decides: once it fails some other way, it is broken and repaired again.
    plan.fails = ENGINE_DIED;
    v.controller.speaker()?.say("Hello again.");
    await v.link.recorded(isT("job-start"));
    expect(v.hints).toEqual([["voice-error"]]);
  });

  it("a repair already running stops, unreported, once offline mode is what keeps the voice down (item 7)", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, { fails: OFFLINE_REFUSAL }]);
    const ended = v.link.recorded(isT("job-end"));
    v.controller.speaker()?.say("Hello there.");
    const end = await drive(v.clock, ended);
    expect(end).toMatchObject({ outcome: "cancelled", detail: expect.stringMatching(/offline/) });
    // One rebuild, whose check met the offline refusal; no rebuild ladder after it.
    expect(v.link.records.filter(isT("attempt-start"))).toHaveLength(1);
    expect(v.backends).toHaveLength(2);
    expect(v.link.reports).toEqual([]);
    expect(v.controller.repair.voice.state()).toBe("off");
  });

  it("gaze: each rebuild sends one fresh state event through sendVoice", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    const before = v.sent.filter(isState).length;
    const ended = v.link.recorded(isT("job-end"));
    v.controller.speaker()?.say("Hello there.");
    await drive(v.clock, ended);
    expect(v.sent.filter(isState).slice(before)).toEqual([
      { type: "state", state: "off", forHer: true },
    ]);
  });

  it("gaze: a rebuild whose repair was stopped midway still sends one fresh state event", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const v = await realVoice([{ fails: ENGINE_DIED, disposeGate: gate }, {}]);
    const before = v.sent.filter(isState).length;
    v.controller.speaker()?.say("Hello there.");
    const first = v.backends[0];
    if (first === undefined) throw new Error("no engine was built");
    await drive(v.clock, first.disposed);
    // Stopped while the old engine is still letting go.
    await v.host.stop();
    expect(v.link.records.find(isT("job-end"))).toMatchObject({ outcome: "cancelled" });
    expect(v.sent.filter(isState).slice(before)).toEqual([]);
    release();
    await v.nextSent((e) => isState(e) && v.sent.filter(isState).length > before);
    await flush();
    expect(v.sent.filter(isState).slice(before)).toEqual([
      { type: "state", state: "off", forHer: true },
    ]);
  });

  it("gaze: a voice repair while he listens brings listening back with its own fresh state events, never an early 'listening'", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    const before = v.sent.filter(isState).length;
    const ended = v.link.recorded(isT("job-end"));
    v.controller.speaker()?.say("Hello there.");
    const end = await drive(v.clock, ended);
    await flush();
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(v.controller.listening()).toBe(true);
    const states = v.sent
      .filter(isState)
      .slice(before)
      .map((e) => (e.type === "state" ? e.state : null));
    expect(states).toEqual(["off", "starting", "listening"]);
  });

  it("a rebuild that fails midway keeps the listening he wanted, and the next good one turns it back on", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    let builds = 0;
    const v = await realVoice([], {
      backend: () => {
        builds += 1;
        if (builds === 2) throw new Error("the voice engine would not start");
        return testBackend({});
      },
    });
    // The API on its own: no host repairs it behind the test's back.
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    await expect(v.controller.repair.voice.rebuild()).rejects.toThrow("would not start");
    expect(v.controller.listening()).toBe(false);
    // Still wanted: not "off", so it stays a part to repair.
    expect(v.controller.repair.hearing.state()).not.toBe("off");
    await v.controller.repair.voice.rebuild();
    expect(v.controller.listening()).toBe(true);
  });

  it("never rebuilds while she is speaking", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    v.controller.setSpeakerPlaying(true);
    expect(v.controller.repair.inUse()).toBe(true);
    v.controller.speaker()?.say("Hello there.");
    await v.link.recorded(isT("job-start"));
    await pass(v.clock, 30_000);
    expect(v.backends).toHaveLength(1);
    expect(v.link.records.filter(isT("attempt-start"))).toEqual([]);
    v.controller.setSpeakerPlaying(false);
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(v.backends).toHaveLength(2);
  });

  it("a job's rebuild-later attempt, past the gate, waits while she speaks and rebuilds once she stops", async () => {
    // The first rebuild does not help (the next engine fails too), so the job reaches attempt 2.
    const v = await realVoice([{ fails: ENGINE_DIED }, { fails: ENGINE_DIED }, {}]);
    v.controller.speaker()?.say("Hello there.");
    await drive(
      v.clock,
      v.link.recorded((r) => r.t === "attempt-start" && r.n === 2),
    );
    expect(v.link.records.find((r) => r.t === "attempt-start" && r.n === 2)).toMatchObject({
      fix: "rebuild-later",
    });
    expect(v.backends).toHaveLength(2);
    // She starts speaking during its 30 s wait: the gate is already behind it.
    v.controller.setSpeakerPlaying(true);
    await pass(v.clock, 90_000);
    expect(v.backends).toHaveLength(2);
    v.controller.setSpeakerPlaying(false);
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild-later" });
    expect(v.backends).toHaveLength(3);
  });

  it("a gap in a spoken reply still being written is in use: a rebuild waits for the reply to end", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    expect(v.controller.repair.inUse()).toBe(false);
    v.controller.onBrainEvent({
      type: "status",
      state: "thinking",
      spoken: true,
      initiated: false,
    });
    // Nothing queued, nothing playing: a gap (the cold-KV wait, a tool call), not silence.
    expect(v.controller.speaker()?.quiet).toBe(true);
    expect(v.controller.repair.inUse()).toBe(true);
    v.controller.speaker()?.say("Hello there.");
    await v.link.recorded(isT("job-start"));
    await pass(v.clock, 30_000);
    expect(v.backends).toHaveLength(1);
    expect(v.link.records.filter(isT("attempt-start"))).toEqual([]);
    v.controller.onBrainEvent({ type: "status", state: "idle" });
    expect(v.controller.repair.inUse()).toBe(false);
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(v.backends).toHaveLength(2);
  });

  it("reads 8B-1's hold from her brain's hold events, and her speech paused by his barge-in", async () => {
    const v = await realVoice([{}]);
    const { repair } = v.controller;
    expect(repair.held()).toBe(false);
    v.controller.onBrainEvent({ type: "hold", state: "held" });
    expect(repair.held()).toBe(true);
    v.controller.onBrainEvent({ type: "hold", state: "settled", how: "edit" });
    expect(repair.held()).toBe(false);

    expect(repair.speakerPaused()).toBe(false);
    // He talks over her while her audio plays: the listener hears his speech start.
    v.controller.setSpeakerPlaying(true);
    const ears = v.controller.listener() as unknown as { options: ListenerOptions } | null;
    ears?.options.onSpeechStart();
    expect(repair.speakerPaused()).toBe(true);
    v.controller.stopSpeaking();
    expect(repair.speakerPaused()).toBe(false);
  });

  it("a voice error while her brain is held for his words is probed and fixed only once the hold settles", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    v.controller.onBrainEvent({ type: "hold", state: "held" });
    v.controller.speaker()?.say("Hello there.");
    // The error event goes out in the same call that hints, just before it (Minor 7).
    await v.nextSent((e) => e.type === "error");
    expect(v.hints).toEqual([["voice-error"]]);
    await pass(v.clock, 30_000);
    expect(v.link.records.filter(isT("job-start"))).toEqual([]);
    expect(v.backends).toHaveLength(1);
    v.controller.onBrainEvent({ type: "hold", state: "settled", how: "words" });
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(v.backends).toHaveLength(2);
  });

  it("a voice found broken while her speech is paused for his barge-in waits until the pause ends", async () => {
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    v.controller.setSpeakerPlaying(true);
    const ears = v.controller.listener() as unknown as { options: ListenerOptions } | null;
    ears?.options.onSpeechStart();
    expect(v.controller.repair.speakerPaused()).toBe(true);
    // Her check finds the voice broken while she is paused; nothing she says is played meanwhile.
    await expect(v.controller.repair.voice.synthTest()).rejects.toBe(ENGINE_DIED);
    expect(v.controller.repair.voice.state()).toBe("broken");
    v.host.hint("voice-error");
    await pass(v.clock, 30_000);
    expect(v.link.records.filter(isT("job-start"))).toEqual([]);
    expect(v.backends).toHaveLength(1);
    // His words drop what she had left to say: the pause is over.
    v.controller.stopSpeaking();
    v.controller.setSpeakerPlaying(false);
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(v.backends).toHaveLength(2);
  });

  it("a mic mute made during a repair's rebuild survives it, and unmuting brings his listening back", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const v = await realVoice([{ disposeGate: gate }, {}]);
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    const rebuilt = v.controller.repair.voice.rebuild();
    const first = v.backends[0];
    if (first === undefined) throw new Error("no engine was built");
    await first.disposed;
    v.controller.setMuted({ mic: true });
    release();
    await rebuilt;
    expect(v.controller.muteState().mic).toBe(true);
    expect(v.controller.listening()).toBe(false);
    v.controller.setMuted({ mic: false });
    expect(v.controller.listening()).toBe(true);
  });

  it("a mic mute made during a user-triggered rebuild survives it, and unmuting brings listening back", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const v = await realVoice([{ disposeGate: gate }, {}]);
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    const rebuilt = v.controller.createVoice();
    const first = v.backends[0];
    if (first === undefined) throw new Error("no engine was built");
    await first.disposed;
    v.controller.setMuted({ mic: true });
    release();
    await rebuilt;
    expect(v.controller.muteState().mic).toBe(true);
    expect(v.controller.listening()).toBe(false);
    v.controller.setMuted({ mic: false });
    expect(v.controller.listening()).toBe(true);
  });

  it("listening he turns off during a repair's rebuild that fails stays off after the next good one", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let builds = 0;
    const built: TestBackend[] = [];
    const v = await realVoice([], {
      backend: () => {
        builds += 1;
        if (builds === 2) throw new Error("the voice engine would not start");
        const backend = testBackend(builds === 1 ? { disposeGate: gate } : {});
        built.push(backend);
        return backend;
      },
    });
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    const failing = v.controller.repair.voice.rebuild();
    const first = built[0];
    if (first === undefined) throw new Error("no engine was built");
    await first.disposed;
    v.controller.setListening(false);
    release();
    await expect(failing).rejects.toThrow("would not start");
    expect(v.controller.repair.hearing.state()).toBe("off");
    await v.controller.repair.voice.rebuild();
    expect(v.controller.listening()).toBe(false);
  });

  it("a listening start that fails after he turned listening off does not come back with a repair", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    let fail: (error: Error) => void = () => undefined;
    vi.spyOn(Listener.prototype, "warm")
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const v = await realVoice([{}]);
    await v.host.stop();
    v.controller.setListening(true);
    v.controller.setListening(false);
    fail(new Error("could not load the speech model"));
    await v.nextSent((e) => e.type === "error" && e.message.startsWith("Voice could not start"));
    await flush();
    expect(v.controller.repair.hearing.state()).toBe("off");
    await v.controller.repair.hearing.rebuild();
    expect(v.controller.listening()).toBe(false);
  });

  it("never rebuilds while his speech is being captured", async () => {
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    const v = await realVoice([{ fails: ENGINE_DIED }, {}]);
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    const ears = v.controller.listener();
    if (ears === null) throw new Error("no listener");
    const frame = new Float32Array(512).fill(0.1);
    await ears.evaluateScoredFrame(frame, 0.9);
    expect(v.controller.repair.inUse()).toBe(true);
    v.controller.speaker()?.say("Hello there.");
    await v.link.recorded(isT("job-start"));
    await pass(v.clock, 30_000);
    expect(v.backends).toHaveLength(1);
    // He stops: the room goes quiet long enough to end the capture.
    for (let i = 0; i < 40; i += 1) await ears.evaluateScoredFrame(new Float32Array(512), 0);
    expect(v.controller.repair.inUse()).toBe(false);
    const end = await drive(v.clock, v.link.recorded(isT("job-end")));
    expect(end).toMatchObject({ outcome: "fixed" });
    expect(v.backends).toHaveLength(2);
  });

  it("a repair check in flight counts as in use, so the other part's rebuild waits for it", async () => {
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const v = await realVoice([], {
      backend: () => ({
        label: "slow voice",
        supports: () => true,
        warm: () => Promise.resolve(),
        synthesize: async () => {
          await slow;
          return { samples: new Float32Array(24_000).fill(0.5), sampleRate: 24_000 };
        },
        rest: () => Promise.resolve(),
        dispose: () => Promise.resolve(),
      }),
    });
    const check = v.controller.repair.voice.synthTest();
    await flush();
    expect(v.controller.repair.inUse()).toBe(true);
    finish();
    await check;
    expect(v.controller.repair.inUse()).toBe(false);
  });

  it("listening that failed to start is broken hearing, and the repair's rebuild turns it back on", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    const warm = vi
      .spyOn(Listener.prototype, "warm")
      .mockRejectedValueOnce(new Error("could not load the speech model"))
      .mockResolvedValue(undefined);
    const v = await realVoice([{}]);
    // The API on its own: no host repairs it behind the test's back.
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "error");
    await flush();
    expect(v.controller.listening()).toBe(false);
    expect(v.hints).toEqual([["hearing-error"]]);
    expect(v.controller.repair.hearing.state()).toBe("broken");
    expect(v.controller.repair.hearing.lastErrorClass()).toBe("load");
    await v.controller.repair.hearing.rebuild();
    expect(v.controller.listening()).toBe(true);
    expect(warm).toHaveBeenCalledTimes(2);
    // He turns listening off himself: hearing is off, not broken.
    v.controller.setListening(false);
    expect(v.controller.repair.hearing.state()).toBe("off");
  });

  it("the host repairs listening that failed to start: it rebuilds, listening comes back, and it hears the test phrase", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm")
      .mockRejectedValueOnce(new Error("could not load the speech model"))
      .mockResolvedValue(undefined);
    vi.spyOn(
      Listener.prototype as unknown as { load(): Promise<unknown> },
      "load",
    ).mockResolvedValue({
      vad: () => undefined,
      transcribe: () => Promise.resolve({ text: TEST_PHRASE }),
      TensorCtor: null,
    });
    const v = await realVoice([{}]);
    const ended = v.link.recorded(isT("job-end"));
    v.controller.setListening(true);
    const end = await drive(v.clock, ended);
    expect(end).toMatchObject({ outcome: "fixed", fixThatWorked: "rebuild" });
    expect(v.link.records.find(isT("job-start"))).toMatchObject({
      target: "hearing:desktop",
      signature: { errorClass: "load" },
    });
    expect(v.link.records.find(isT("attempt-end"))).toMatchObject({
      verify: { what: HEARD_CHECK, ok: true },
    });
    expect(v.controller.listening()).toBe(true);
    expect(v.controller.repair.hearing.state()).toBe("ok");
  });

  it("a listener error hints hearing-error; a late error from a listener already replaced does not", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    const v = await realVoice([{}]);
    await v.host.stop();
    v.controller.setListening(true);
    await v.nextSent((e) => e.type === "state" && e.state === "listening");
    type Ears = { options: { onError(message: string, error?: unknown): void } };
    const old = v.controller.listener() as unknown as Ears;
    old.options.onError("the decoder failed", new Error("the decoder failed"));
    expect(v.hints).toEqual([["hearing-error"]]);
    expect(v.controller.repair.hearing.state()).toBe("broken");
    await v.controller.createVoice();
    v.hints.length = 0;
    old.options.onError("the decoder failed", new Error("the decoder failed"));
    expect(v.hints).toEqual([]);
  });

  it("transcribe() waits its turn behind the microphone audio already queued, and a failure is thrown, not hidden", async () => {
    const v = await realVoice([{}]);
    type Ears = { chain: Promise<void>; load(): Promise<unknown> };
    const ears = v.controller.listener() as unknown as Ears;
    let release: () => void = () => undefined;
    ears.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    ears.load = () =>
      Promise.resolve({
        vad: () => undefined,
        transcribe: () => Promise.resolve({ text: " Testing one two three. " }),
        TensorCtor: null,
      });
    let done = false;
    const heard = v.controller.repair.hearing.transcribe(new Float32Array(16_000)).then((text) => {
      done = true;
      return text;
    });
    await flush();
    expect(done).toBe(false);
    release();
    await expect(heard).resolves.toBe("Testing one two three.");
    ears.load = () => Promise.reject(new Error("the speech model is damaged"));
    await expect(v.controller.repair.hearing.transcribe(new Float32Array(16_000))).rejects.toThrow(
      "the speech model is damaged",
    );
  });

  it("cpu-voice drops the expressive GPU voice in memory only; a game's end or a rebuild brings it back", async () => {
    const v = await realVoice([], {
      backend: () =>
        new ExpressiveGpuTtsBackend({
          config: () => ({
            enabled: true,
            userConsented: true,
            mode: "local-gpu",
            endpointUrl: "http://127.0.0.1:59123",
          }),
          fallbackBackend: testBackend({}),
        }),
    });
    const { voice } = v.controller.repair;
    const settingsBefore = JSON.stringify(v.config.value);
    expect(voice.usesGpu?.()).toBe(true);
    const drop = voice.cpuFallback;
    expect(drop).toBeTypeOf("function");
    await drop?.call(voice);
    expect(voice.usesGpu?.()).toBe(false);
    expect(voice.cpuFallback).toBeUndefined();
    expect(voice.state()).toBe("ok");
    expect(JSON.stringify(v.config.value)).toBe(settingsBefore);
    // A real game's end resumes the GPU voice, so his chosen voice comes back.
    await v.controller.resumeAfterGame();
    expect(voice.usesGpu?.()).toBe(true);
    await voice.cpuFallback?.call(voice);
    await voice.rebuild();
    expect(voice.usesGpu?.()).toBe(true);
    // While she rests for a real game, the voice is off and reads as not on the card.
    await v.controller.yieldForGame("Elden Ring");
    expect(voice.usesGpu?.()).toBe(false);
    expect(voice.state()).toBe("off");
    await v.controller.resumeAfterGame();
    expect(voice.state()).toBe("ok");
  });

  it("voice and hearing are off when he turned them off or muted them", async () => {
    vi.spyOn(Listener.prototype, "modelsMissing").mockReturnValue([]);
    vi.spyOn(Listener.prototype, "warm").mockResolvedValue(undefined);
    const v = await realVoice([{}]);
    const { voice, hearing } = v.controller.repair;
    expect(hearing.state()).toBe("off");
    v.controller.setListening(true);
    expect(hearing.state()).toBe("ok");
    v.controller.setMuted({ mic: true, voice: true });
    expect(hearing.state()).toBe("off");
    expect(voice.state()).toBe("off");
    v.controller.setMuted({ voice: false });
    expect(voice.state()).toBe("ok");
    await v.config.update({ voice: { ...v.config.value.voice, speak: "never" } });
    expect(voice.state()).toBe("off");
  });
});
