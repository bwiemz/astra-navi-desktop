/**
 * The world rig for "an evening with Astra" (phase 10, G31): performs each scenario action on a
 * real in-process daemon and records what happens in the evening ledger. The CI test and the live
 * 8-hour driver share it. Stand-ins replace only the outside world: the editor's build log (files
 * in a throwaway project) and the game on the card (GameWatch's `look`); the model is a stand-in
 * only when the caller gives `scriptedModel`. Everything else is the product's own code.
 *
 * Rules (G31 conditions): a throwaway root, no OS keyring, no background timers, no fake timers,
 * no fixed sleeps. Every wait is on a ledger event, nudging a product entry point while it waits.
 */
import { appendFile, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { EveningLedger, type LedgerEvent } from "./ledger.ts";
import {
  STUB_BUILD,
  type BuildError,
  type Snapshot,
  type Step,
  type StepAction,
} from "./scenario.ts";
import type { WatchSummary } from "../../src/core/buildWatchSupervisor.ts";
import type { CommitmentSubject } from "../../src/core/commitments.ts";
import { planMission } from "../../src/core/missionPlan.ts";
import type { TurnTrace } from "../../src/core/trace.ts";
import type { ChatSendResult } from "../../src/daemon/handlers/chatHoldHandlers.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../../src/daemon/runtime.ts";
import type { SelfRepairOptions } from "../../src/daemon/selfRepairSubsystem.ts";

export const PROJECT = "Orbit";

/** What a stand-in model is: the fetch the daemon calls, and the lines a step queued for her. */
export interface ScriptedModel {
  fetchImpl: typeof fetch;
  queue: string[];
}

export interface EveningRigOptions {
  /** The throwaway folder everything lives in. */
  root: string;
  /** True: `stop()` leaves the root in place (a live run keeps its profile). Default false. */
  keepRoot?: boolean;
  ledgerFile: string;
  passphrase: string;
  principal: string;
  /**
   * A stand-in model. It is given the rig's own ledger, so it can record `model-said`. Without
   * it the real model writes her words: a `chat.say` action's `modelSays` is ignored and
   * `takeUnusedModelLines()` returns [].
   */
  scriptedModel?: (ledger: EveningLedger) => ScriptedModel;
  /** Sets the inference backend when there is no scripted model; runs after the daemon starts. */
  configure?(daemon: AstraDaemon): Promise<void>;
  /** The product always passes one; the live soak passes `{}` (no phone). Absent: no self-repair. */
  selfRepair?: SelfRepairOptions;
  /** What the dreaming window is told (the live soak's `--dreaming`). Absent: the product's own. */
  dreamingProbe?: AstraDaemonOptions["dreamingProbe"];
  /** Each turn's trace, as the desktop's UI bridge would receive it. */
  onTrace?(trace: TurnTrace): void;
  /** The first build header's time; each build adds five minutes. Default 2026-12-15 18:00 UTC. */
  logClockStart?: number;
}

export interface EveningRig {
  readonly ledger: EveningLedger;
  /** The daemon now running; a restart replaces it. */
  readonly daemon: AstraDaemon;
  readonly projectDir: string;
  perform(action: StepAction): Promise<void>;
  /**
   * Marks the step, performs its actions, then takes the step-boundary snapshot. `after` runs
   * after each action, for a test to wait on what that action should bring about. The step's own
   * `waits` run first, after each action they name.
   */
  runStep(step: Step, after?: (action: StepAction) => Promise<void>): Promise<Snapshot>;
  snapshot(): Promise<Snapshot>;
  /** The build watch's own check, then a snapshot: a nudge for a wait, never a wait itself. */
  tick(): Promise<void>;
  /** Her brain idle and nothing held back, then a snapshot: what the evening ended with. */
  settle(): Promise<Snapshot>;
  /** Empties the stand-in model's queue, returning the lines no call of hers asked for. */
  takeUnusedModelLines(): string[];
  stop(): Promise<void>;
}

/** The editor's log-line prefix for a moment, as `tests/buildWatchDaemon.test.ts` writes it. */
function logPrefix(at: Date): string {
  const p = (n: number, width = 2): string => String(n).padStart(width, "0");
  const stamp = `${at.getUTCFullYear()}.${p(at.getUTCMonth() + 1)}.${p(at.getUTCDate())}-${p(at.getUTCHours())}.${p(at.getUTCMinutes())}.${p(at.getUTCSeconds())}:000`;
  return `[${stamp}][  0]LogLiveCoding: Display: `;
}

/**
 * True when Initiative has nothing waiting to be told and is not telling anything. It keeps that
 * queue to itself, so this reads its private fields, and says so loudly if they move.
 */
function initiativeDrained(daemon: AstraDaemon): boolean {
  const initiative = daemon.getInitiative() as unknown as {
    waiting?: unknown;
    draining?: unknown;
  } | null;
  if (!initiative) return true;
  if (!Array.isArray(initiative.waiting) || typeof initiative.draining !== "boolean") {
    throw new Error("Initiative's queue is not where the evening rig reads it; update the rig.");
  }
  return initiative.waiting.length === 0 && !initiative.draining;
}

/**
 * The key of the first approval card opened from `since` on, which must be for `command`. The rig
 * answers only the scenario's own cards, never one of hers (R20): any other card that opens
 * first ends the step instead of taking the scenario's answer.
 */
export async function cardFor(
  ledger: EveningLedger,
  since: number,
  command: string,
): Promise<string> {
  const opened = await ledger.waitFor((event) => event.type === "decision-opened", {
    since,
    label: `the approval card for ${command}`,
  });
  if (opened.type !== "decision-opened") throw new Error("Expected an approval card.");
  if (opened.title !== command) {
    throw new Error(
      `An approval card the scenario did not open came up first (${opened.title}); the rig answers only its own.`,
    );
  }
  return opened.key;
}

export async function readSnapshot(daemon: AstraDaemon): Promise<Snapshot> {
  const listed = (await daemon.invokeRpc("watches.list")) as { watches: WatchSummary[] };
  return {
    timers: (daemon.getFastVoiceTimers()?.listActive() ?? []).map(({ id, label, durationMs }) => ({
      id,
      label,
      durationMs,
    })),
    watches: listed.watches.map((watch) => ({
      id: watch.id,
      projectName: watch.projectName,
      status: watch.status,
      last: watch.last
        ? {
            outcome: watch.last.outcome,
            at: watch.last.at,
            errorFile: watch.last.firstError?.file ? basename(watch.last.firstError.file) : null,
          }
        : null,
    })),
    // An inbox card that mirrors an approval card (a mission step's yes or no) is that same
    // decision, keyed as the ledger keys the card, so answering one is answering both.
    decisions: (daemon.getMissionInbox()?.snapshot().items ?? []).flatMap((item) => {
      const decision = item.nextDecision;
      if (!decision) return [];
      return [decision.approvalId ? `approval:${decision.approvalId}` : `inbox:${item.taskId}`];
    }),
    missions: (daemon.getMissionBoard()?.list() ?? []).map((mission) => ({
      id: mission.id,
      state: mission.state,
      steps: mission.steps.map((step) => ({ command: step.command, state: step.state })),
    })),
    alerts: (daemon.getReach()?.alertsSince() ?? []).map(({ id, title }) => ({ id, title })),
    deliveries: (daemon.getInitiative()?.recentProactiveDeliveries() ?? []).map((d) => ({
      at: d.deliveredAtMs,
      channel: d.channel,
      summary: d.summary,
    })),
  };
}

export async function startEveningRig(options: EveningRigOptions): Promise<EveningRig> {
  const { root, ledgerFile, scriptedModel, configure, onTrace } = options;
  const saved = {
    keyring: process.env["ASTRA_NAVI_NO_OS_KEYRING"],
    dataDir: process.env["ASTRA_NAVI_DATA_DIR"],
  };
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
  process.env["ASTRA_NAVI_DATA_DIR"] = join(root, "data");
  const ledger = new EveningLedger({ file: ledgerFile });
  const model = scriptedModel?.(ledger);
  const modelQueue = model?.queue ?? [];

  /** Undoes what starting did: open waits, the daemon, the throwaway folder, the two variables. */
  async function cleanup(running: AstraDaemon | null): Promise<void> {
    ledger.close();
    try {
      await running?.stop();
    } finally {
      if (options.keepRoot !== true) {
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
      for (const [name, value] of [
        ["ASTRA_NAVI_NO_OS_KEYRING", saved.keyring],
        ["ASTRA_NAVI_DATA_DIR", saved.dataDir],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
  }

  // The game on the card, as GameWatch's `look` would find it.
  let game: string | null = null;
  // The lock state the desktop last pushed; null until the first `desk.leave`.
  let lastLock: boolean | null = null;
  const daemonOptions: AstraDaemonOptions = {
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: options.passphrase,
    // No `whoami.exe` cold start on Windows (adbb97).
    principal: options.principal,
    uiBridge: {
      ...ledger.bridge(),
      ...(onTrace
        ? {
            setTraceForTurn: (trace: TurnTrace | null): void => {
              if (trace) onTrace(trace);
            },
          }
        : {}),
    },
    ...(model ? { fetchImpl: model.fetchImpl } : {}),
    ...(options.selfRepair ? { selfRepair: options.selfRepair } : {}),
    ...(options.dreamingProbe ? { dreamingProbe: options.dreamingProbe } : {}),
    buildWatchOverrides: {
      // No grace: a failure is told in the step that sees it, so nothing races a clock.
      graceMs: 0,
      // The interval tick is off; the driver calls `tick()` itself.
      tickMs: 3_600_000,
      pollIntervalMs: 50,
      ubtLogPaths: [join(root, "ubt", "Log.txt")],
    },
  };

  async function boot(): Promise<AstraDaemon> {
    const made = new AstraDaemon(daemonOptions);
    try {
      await prepare(made);
    } catch (error) {
      // Half started is still started: stopped here, so nothing outlives the failure.
      await made.stop().catch(() => undefined);
      throw error;
    }
    return made;
  }

  async function prepare(made: AstraDaemon): Promise<void> {
    await made.start();
    // A test daemon's poll must not read his real desktop: VS Code in front reads as deep focus,
    // and a meeting app's sound as a call, so the return digest would never come. Stubbed at every
    // boot, before anything polls, so a restarted daemon is kept off it too (as
    // tests/continuityUxDaemon.test.ts stubs it).
    const adapter = made.getPlatformAdapter();
    if (adapter) {
      adapter.windowManager.layout = () =>
        Promise.resolve({ windows: [], width: 1920, height: 1080 });
      adapter.audioLoopback.listStreams = () => Promise.resolve([]);
      adapter.gameDetector.activeFullscreenGame = () => Promise.resolve(null);
    }
    if (model) {
      await made.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "evening-test-model",
          apiKey: "",
        },
      });
    } else {
      if (!configure) throw new Error("A rig without a scripted model needs `configure`.");
      await configure(made);
    }
    await made.getEngine()?.setInferenceBackend(made.getConfigStore().value.inference);
    made.syncRoutingAndOfflineFromConfig();
    if (made.getConfigStore().value.quietInGames !== true) {
      throw new Error("The throwaway profile should keep quiet in games by default.");
    }
    // What the daemon's own start-up timer does 5 s in (runtime.ts, `board.load()`); the rig
    // turns those timers off. It asks again a question a restart took from its window.
    await made.getMissionBoard()?.load();
    const watch = made.getGameWatch();
    if (!watch) throw new Error("Expected the daemon's GameWatch");
    // Replaced in tests, as the option's own comment says: the card is never really asked.
    (watch as unknown as { options: { look?: () => Promise<string | null> } }).options.look = () =>
      Promise.resolve(game);
  }

  let turnId = 0;
  const replyOf = (result: ChatSendResult): string => result.reply;

  // A throwaway Unreal project, as `makeProject` in tests/buildWatchDaemon.test.ts makes one.
  const projectDir = join(root, "Unreal Projects", PROJECT);
  const logsDir = join(projectDir, "Saved", "Logs");
  async function makeProject(): Promise<void> {
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projectDir, ".git"), { recursive: true });
    await writeFile(join(projectDir, `${PROJECT}.uproject`), "{}\n");
    await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  }
  // Set once the first daemon is up; until then a failure has no daemon to stop.
  let daemon = null as unknown as AstraDaemon;
  let booted = false;
  const subject: CommitmentSubject = {
    projectName: PROJECT,
    projectPath: join(projectDir, `${PROJECT}.uproject`),
    projectDir,
    logsDir,
  };
  const log = join(logsDir, `${PROJECT}.log`);
  // Each build's header is five minutes after the last, and its file time two seconds on.
  let logClock = options.logClockStart ?? Date.UTC(2026, 11, 15, 18, 0, 0);
  let fileClock = Date.now();

  const snapshot = (): Promise<Snapshot> => ledger.snapshot(() => readSnapshot(daemon));
  const tickAndLook = async (): Promise<void> => {
    await daemon.getBuildWatch()?.tick();
    await snapshot();
  };

  /** Appends one editor build and waits until the watch's last result is that run. */
  async function build(error: BuildError | null): Promise<void> {
    const before = (await snapshot()).watches[0]?.last?.at ?? null;
    logClock += 5 * 60_000;
    const prefix = logPrefix(new Date(logClock));
    const lines = error
      ? [
          `${prefix}Starting Live Coding compile.`,
          `${prefix}${projectDir}/${error.file}:${error.line}:${error.col}: error: ${error.message}`,
          `${prefix}Live coding failed`,
        ]
      : [`${prefix}Starting Live Coding compile.`, `${prefix}Live coding succeeded`];
    await appendFile(log, `${lines.join("\n")}\n`);
    fileClock += 2_000;
    await utimes(log, new Date(fileClock), new Date(fileClock));
    const since = ledger.mark();
    await ledger.waitFor(
      (event) =>
        event.type === "snapshot" &&
        event.snapshot.watches.some(
          (watch) =>
            watch.last !== null &&
            watch.last.at !== before &&
            (error
              ? watch.last.errorFile === basename(error.file)
              : watch.last.outcome === "passed"),
        ),
      {
        since,
        poke: tickAndLook,
        label: error
          ? `the build watch to see ${basename(error.file)} fail`
          : "the build watch to see the build pass",
      },
    );
  }

  async function look(times: number): Promise<void> {
    const watch = daemon.getGameWatch();
    if (!watch) throw new Error("Expected the daemon's GameWatch");
    for (let i = 0; i < times; i += 1) await watch.look();
  }

  async function restart(): Promise<void> {
    await snapshot();
    await daemon.stop();
    // Marked before the new daemon starts, so whatever it records comes after the marker.
    ledger.restart();
    daemon = await boot();
    // Read at once, as before: the scorer pairs a card the restart took with the one the board
    // asks again only when this snapshot comes first.
    await snapshot();
    // What the app does once she is back, which the rig's timers-off daemon does not: the attached
    // desktop sends its lock state again on reconnecting, GameWatch looks at the card 7 s in, and
    // the OS bus polls. Without a known game and lock reading, what she held waits (G44).
    if (lastLock !== null) await daemon.invokeRpc("screenLock.set", { locked: lastLock });
    await look(1);
    await daemon.getOsEventBus()?.pollOnce();
    await snapshot();
  }

  async function retryBuild(answers: readonly boolean[]): Promise<void> {
    const board = daemon.getMissionBoard();
    if (!board) throw new Error("Expected the daemon's mission board");
    const planned = planMission(
      {
        title: "Retry the Orbit build",
        steps: [{ title: "Rebuild Orbit", command: STUB_BUILD, retries: 0 }],
      },
      [],
      new Date(),
    );
    if ("problem" in planned) throw new Error(planned.problem);
    const answer = async (allowed: boolean | undefined): Promise<void> => {
      const key = await cardFor(ledger, ledger.mark(), STUB_BUILD);
      await snapshot();
      if (allowed === undefined) throw new Error("The scenario gave no answer for this card.");
      ledger.answer(key, allowed);
    };
    const asked = answer(answers[0]);
    const mission = await board.add(planned.mission);
    await asked;
    const settled = (state: string) => (event: LedgerEvent) =>
      event.type === "snapshot" &&
      event.snapshot.missions.some(
        (m) => m.id === mission.id && m.state === "blocked" && m.steps[0]?.state === state,
      );
    await ledger.waitFor(settled(answers[0] ? "failed" : "refused"), {
      poke: snapshot,
      label: `the retried build's step to be ${answers[0] ? "failed" : "refused"}`,
    });
    if (answers.length < 2) return;
    // Her offer to try again, made explicit: never the 60 s automatic retry (`retries: 0`).
    const askedAgain = answer(answers[1]);
    if (!(await board.resume(mission.id))) throw new Error("The blocked mission did not resume.");
    await askedAgain;
    await ledger.waitFor(settled(answers[1] ? "failed" : "refused"), {
      since: ledger.mark(),
      poke: snapshot,
      label: `the retried build's step to be ${answers[1] ? "failed" : "refused"} again`,
    });
  }

  async function chat(text: string, modelSays: readonly string[]): Promise<void> {
    // The real model writes her words when there is no stand-in: nothing is queued for it.
    if (model) modelQueue.push(...modelSays);
    turnId += 1;
    ledger.record({ type: "turn-start", turnId, kind: "typed", text });
    const result = (await daemon.invokeRpc("chat.send", { text })) as ChatSendResult;
    ledger.record({ type: "turn-end", turnId, reply: replyOf(result) });
    await snapshot();
  }

  /** As the desktop's voice path: a fast command first, otherwise a spoken turn. */
  async function say(text: string): Promise<void> {
    turnId += 1;
    const fast = await daemon.handleFastVoiceUtterance(text, { source: "voice" });
    if (fast.matched) {
      ledger.record({ type: "turn-start", turnId, kind: "fast", text });
      ledger.record({ type: "turn-end", turnId, reply: fast.reply });
    } else {
      ledger.record({ type: "turn-start", turnId, kind: "spoken", text });
      const result = (await daemon.invokeRpc("chat.send", {
        text,
        spoken: true,
      })) as ChatSendResult;
      ledger.record({ type: "turn-end", turnId, reply: replyOf(result) });
    }
    // Each utterance's own snapshot, so a set and its correction are two actions.
    await snapshot();
  }

  async function perform(action: StepAction): Promise<void> {
    switch (action.do) {
      case "voice.say":
        return say(action.text);
      case "chat.say":
        return chat(action.text, action.modelSays);
      case "build.watch": {
        const started = await daemon.getBuildWatch()?.watch({ subject });
        if (!started?.ok) throw new Error("Expected the Orbit watch to start");
        await snapshot();
        return;
      }
      case "build.fail":
        return build(action.error);
      case "build.pass":
        return build(null);
      case "game.enter":
        game = action.game;
        ledger.record({ type: "quiet", state: "game", on: true });
        // GameWatch believes a game after two looks in a row (LOOKS_TO_BELIEVE).
        await look(2);
        if (daemon.getGameWatch()?.current()?.game !== action.game) {
          throw new Error(`GameWatch did not take up ${action.game}`);
        }
        return;
      case "game.leave":
        // What was told while he played is filed before the game ends, not after the marker.
        await snapshot();
        game = null;
        await look(2);
        if (daemon.getGameWatch()?.current() !== null)
          throw new Error("GameWatch still sees a game");
        ledger.record({ type: "quiet", state: "game", on: false });
        return;
      case "daemon.restart":
        return restart();
      case "desk.leave": {
        const res = (await daemon.invokeRpc("screenLock.set", { locked: true })) as {
          locked: boolean;
        };
        if (!res.locked) throw new Error("The screen did not lock");
        lastLock = true;
        ledger.record({ type: "quiet", state: "away", on: true });
        return;
      }
      case "desk.return": {
        // What was told while he was away is filed before the unlock, not after the marker.
        await snapshot();
        await daemon.invokeRpc("screenLock.set", { locked: false });
        lastLock = false;
        ledger.record({ type: "quiet", state: "away", on: false });
        // The lock reaches the arbiter through the OS event bus, so the return digest is the
        // arbiter's own: told 15 s after he is back, when anything waited. Not the driver's to
        // schedule (spec Q2 assumed it had to be).
        return;
      }
      case "mission.retryBuild":
        return retryBuild(action.answers);
    }
  }

  try {
    await makeProject();
    daemon = await boot();
    booted = true;
    // Where the evening starts from: the first snapshot every later one is compared with.
    await snapshot();
  } catch (error) {
    await cleanup(booted ? daemon : null);
    throw error;
  }

  return {
    ledger,
    get daemon() {
      return daemon;
    },
    projectDir,
    perform,
    async runStep(step, after) {
      ledger.step(step.id);
      const since = ledger.mark();
      for (const action of step.actions) {
        await perform(action);
        // What the step waits on, from the data: lines she tells some time after the action.
        for (const wait of step.waits ?? []) {
          if (wait.after !== action.do) continue;
          await ledger.waitFor((event) => event.type === "said" && wait.said.test(event.text), {
            since,
            ...(wait.poke === true ? { poke: tickAndLook } : {}),
            ...(wait.everyMs === undefined ? {} : { everyMs: wait.everyMs }),
            label: `her to say ${String(wait.said)}`,
          });
        }
        await after?.(action);
      }
      return snapshot();
    },
    snapshot,
    tick: tickAndLook,
    takeUnusedModelLines: () => modelQueue.splice(0),
    async settle() {
      await daemon.getBrain()?.whenIdle();
      // A line still waiting out Initiative's gap between two lines is told before the evening
      // is scored, so the score sees everything she was going to say.
      await ledger.waitFor(() => initiativeDrained(daemon), {
        since: ledger.mark(),
        poke: snapshot,
        everyMs: 250,
        label: "Initiative to tell what it still holds",
      });
      await daemon.getBrain()?.whenIdle();
      const held = daemon.getInitiative()?.heldCount ?? 0;
      if (held !== 0) throw new Error(`Initiative still holds ${held} thing(s) back`);
      return snapshot();
    },
    stop: () => cleanup(daemon),
  };
}
