import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nextCronTime, parseCron } from "./cron.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { extractMissionConstraints } from "./goalMissionDecomposer.ts";
import {
  SEALED_ARTIFACT_PREFIX,
  dropSealedArtifactsImpl,
  readStepArtifactImpl,
  sealPlainArtifactsImpl,
  sealedArtifactName,
  writeStepArtifactsImpl,
} from "./missionPlan/artifacts.ts";
import {
  KEPT_FINISHED,
  MAX_MISSIONS,
  MAX_OUTPUT_KEPT,
  MAX_STEER_CHARS,
  MAX_THREAD_ENTRIES,
  MISSIONS_FILE_VERSION,
  RETRY_AFTER_MS,
  checkMissionStepAgainstGoalConstraints,
  copyOf,
  describeFrom,
  pinnedMissionView,
  readMission,
  stepKindOf,
  tidy,
} from "./missionPlan/planningAndViews.ts";
import {
  approveRecoveryProposalImpl,
  maybeProposeBoundedRecoveryImpl,
  rejectRecoveryProposalImpl,
  type MissionRecoveryHost,
} from "./missionPlan/recovery.ts";
import type {
  AnsweredFrom,
  DurableMission,
  MissionCancelOutcome,
  MissionDeps,
  MissionStep,
  MissionThreadEntry,
  PinnedMissionView,
  StepResult,
  StepVerdict,
} from "./missionPlan/types.ts";
import { SealedDocument, isTransientSealedReadError } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  goes,
  listOfWords,
  readIfBusyBefore,
  textsIn,
  type Erased,
  type WordsKept,
} from "./wordsKept.ts";

/**
 * Missions that outlast a conversation: a goal and a list of steps, written down after
 * every change, so that closing her, a restart or a game in between costs nothing.
 *
 * A step is one command, on this PC or on one of the user's machines. Nothing a
 * mission does goes round the rules that hold in conversation: each step is put to the
 * same judgement as the same command typed by her there, and one that would be asked
 * about is asked about, with the exact command shown, before it runs. A mission cannot
 * approve its own steps and neither can she.
 *
 * What it adds is patience and memory:
 * - a step that needs a yes waits for one for as long as it takes, at the PC or (for
 *   the owner, signed in) on a paired phone. A yes is to that command on that machine
 *   as they stood when it was shown, and it does not outlast a restart: what is
 *   written down is never taken as leave to run anything;
 * - a step that fails is tried again a set number of times, then the mission stops
 *   and says so;
 * - a mission can be told to begin at a time, and to hold while a game has the card;
 * - if she was closed while a step was running, nobody knows how far it got: the
 *   mission stops there and asks, and never runs a half-done command again by itself.
 */

export type {
  AnsweredFrom,
  DurableMission,
  MissionArtifact,
  MissionCancelOutcome,
  MissionDeps,
  MissionMachine,
  MissionRecoveryProposal,
  MissionRecoveryProposalInput,
  MissionRequest,
  MissionState,
  MissionStep,
  MissionStepKind,
  MissionThreadEntry,
  MissionToolCall,
  MissionWakeTrigger,
  PinnedMissionStepView,
  PinnedMissionView,
  PlannedStep,
  StepQuestion,
  StepResult,
  StepState,
  StepVerdict,
  StructuredToolStepKind,
} from "./missionPlan/types.ts";

export {
  MAX_MISSIONS,
  MAX_RECOVERY_PROPOSALS,
  MAX_RETRIES,
  MAX_STEPS,
  MISSION_STEP_KINDS,
  RETRY_AFTER_MS,
  describeCancelOutcome,
  describeFrom,
  describeMission,
  describeWake,
  failedStep,
  formatToolStepCommand,
  pinnedMissionView,
  planMission,
  printedBy,
  stepKindOf,
  unseenInCommand,
} from "./missionPlan/planningAndViews.ts";

/** What a mission is for, what it does and what came of it, in anyone's words. */
function wordsOfMission(mission: DurableMission): (string | null)[] {
  return [
    mission.title,
    mission.goal,
    mission.note,
    ...(mission.thread ?? []).map((entry) => entry.text),
    ...mission.steps.flatMap((step) => [
      step.title,
      step.command,
      step.output,
      ...textsIn(step.toolCall?.args),
      ...(step.artifacts ?? []).flatMap((artifact) => [artifact.name, artifact.preview]),
      step.pendingRecovery?.failureReason ?? null,
      step.pendingRecovery?.rationale ?? null,
      step.pendingRecovery?.diff ?? null,
      step.pendingRecovery?.proposed.command ?? null,
      ...textsIn(step.pendingRecovery?.proposed.toolCall?.args),
    ]),
  ];
}

export class MissionBoard {
  private readonly deps: MissionDeps;
  private missions: DurableMission[] = [];
  /** What is under way for each mission: the thing to abort to stop it. */
  private readonly working = new Map<string, AbortController>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The missions whose timer is the wait between two tries of a failed step. */
  private readonly retrying = new Set<string>();
  private readonly pendingNudge = new Set<string>();
  /**
   * When the next try of a failed step may start, by the monotonic clock
   * (`performance.now()`): whoever looks at the mission again before then (a game ending, a
   * nudge that raced the wait being set, a wake), it waits out the rest first.
   */
  private readonly retryNotBefore = new Map<string, number>();
  private readonly pendingArtifacts = new Set<Promise<void>>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private saveChain: Promise<void> = Promise.resolve();
  /**
   * Missions cancelled in memory whose cancel has not yet been written down, with whether
   * that cancel cleared a pending recovery. Nothing about such a cancel is announced until a
   * save writes it down.
   */
  private readonly unsavedCancels = new Map<string, boolean>();
  private disposed = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  /** Missions that were erased and whose step outputs may still be on the disk. */
  private readonly erasedMissions = new Set<string>();

  private readonly sealed: SealedDocument | null;

  constructor(deps: MissionDeps) {
    this.deps = deps;
    this.sealed = deps.encryptedStore ? new SealedDocument(deps.file, deps.encryptedStore) : null;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private artifactsDir(): string {
    return this.deps.artifactsDir ?? join(dirname(this.deps.file), "mission-artifacts");
  }

  private recoveryHost(): MissionRecoveryHost {
    return {
      deps: this.deps,
      findMission: (id) => this.missions.find((entry) => entry.id === id),
      now: () => this.now(),
      ensureLoaded: () => this.ensureLoaded(),
      pushThread: (mission, by, kind, text, at) => this.pushThread(mission, by, kind, text, at),
      save: () => this.save(),
      notifyPinned: () => this.notifyPinned(),
      advance: (id) => this.advance(id),
    };
  }

  private notifyPinned(): void {
    try {
      const pinned = this.pinnedView();
      // A cancel not yet written down is not announced: devices and the inbox would show it
      // as done. The save that writes it down announces it (see `announceSavedCancels`).
      if (pinned && this.unsavedCancels.has(pinned.id)) return;
      this.deps.onChanged?.(pinned);
    } catch {
      // notifying remote viewers must never disrupt the mission board
    }
  }

  private pushThread(
    mission: DurableMission,
    by: MissionThreadEntry["by"],
    kind: MissionThreadEntry["kind"],
    text: string,
    at: Date = this.now(),
  ): MissionThreadEntry | null {
    const cleaned = tidy(withoutSecrets(text), MAX_STEER_CHARS);
    if (!cleaned) return null;
    const entry: MissionThreadEntry = {
      id: `t-${randomBytes(3).toString("hex")}`,
      at: at.toISOString(),
      by,
      kind,
      text: cleaned,
    };
    const list = (mission.thread ??= []);
    list.push(entry);
    while (list.length > MAX_THREAD_ENTRIES) list.shift();
    return entry;
  }

  private recordArtifacts(
    mission: DurableMission,
    stepIndex: number,
    step: MissionStep,
    result: StepResult,
  ): Promise<void> {
    const task = this.writeArtifacts(mission, stepIndex, step, result).finally(() => {
      this.pendingArtifacts.delete(task);
    });
    this.pendingArtifacts.add(task);
    return task;
  }

  private async writeArtifacts(
    mission: DurableMission,
    stepIndex: number,
    step: MissionStep,
    result: StepResult,
  ): Promise<void> {
    await writeStepArtifactsImpl({
      mission,
      stepIndex,
      step,
      result,
      artifactsDir: this.artifactsDir(),
      encryptedStore: this.deps.encryptedStore,
      isDisposed: () => this.disposed,
      now: () => this.now(),
    });
  }

  /** Reads a saved artifact belonging to a mission step, or null if absent. */
  async readArtifact(missionId: string, artifactId: string): Promise<string | null> {
    return readStepArtifactImpl({
      mission: this.missions.find((entry) => entry.id === missionId),
      artifactId,
      artifactsDir: this.artifactsDir(),
      encryptedStore: this.deps.encryptedStore,
    });
  }

  private async sealPlainArtifacts(enc: EncryptedStore): Promise<void> {
    await sealPlainArtifactsImpl(this.artifactsDir(), enc);
  }

  /** Deletes the sealed step outputs of a mission that is let go. */
  private async dropSealedArtifacts(enc: EncryptedStore, missionId: string): Promise<void> {
    await dropSealedArtifactsImpl(enc, missionId);
  }

  /** Lazily loads persisted missions once so CLI or early-startup writes never overwrite existing missions. */
  async ensureLoaded(options: { advance?: boolean } = {}): Promise<void> {
    if (!this.loaded) {
      if (!this.loadPromise) {
        this.loadPromise = this.loadFromDisk()
          .then(() => {
            this.loaded = true;
          })
          .finally(() => {
            this.loadPromise = null;
          });
      }
      await this.loadPromise;
    }
    if (options.advance === true) {
      for (const mission of this.missions) {
        if (mission.state === "planned") this.advance(mission.id);
      }
    }
  }

  /**
   * Reads the missions written down and takes each up where it stood. A step that was
   * running when she was closed is marked as interrupted, and its mission stops there.
   *
   * A yes written down for a step that has not run is not kept: the file is a record,
   * not leave to act, so nothing in it can make a command run unasked. A restart
   * therefore costs one more question for a step that was approved and still waiting.
   */
  async load(): Promise<void> {
    await this.ensureLoaded({ advance: true });
  }

  private async loadFromDisk(): Promise<void> {
    let found: DurableMission[] = [];
    let text: string | null = null;
    try {
      text = this.sealed ? await this.sealed.read() : await readFile(this.deps.file, "utf8");
    } catch (error) {
      // none written down yet
      if (this.sealed) console.warn("[missions] the missions could not be read:", error);
    }
    if (text !== null) {
      let lost = false;
      try {
        const raw = JSON.parse(text) as { version?: unknown; missions?: unknown } | null;
        if (typeof raw?.version === "number" && raw.version > MISSIONS_FILE_VERSION) {
          // A newer version wrote this: it is not read as hers, and is kept as it is.
          lost = true;
        } else if (Array.isArray(raw?.missions)) {
          found = raw.missions.flatMap((entry) => {
            const mission = readMission(entry);
            if (!mission) lost = true;
            return mission ? [mission] : [];
          });
        } else {
          lost = true;
        }
      } catch {
        lost = true;
      }
      // What could not be read is about to be written over: one copy of it is kept.
      if (lost) {
        if (this.sealed) {
          // The sealed file is moved aside by the next write, under a name that says it did not open.
          this.sealed.keepAsideOnNextWrite();
          console.warn(
            `[missions] part of ${this.deps.file} could not be read as missions; the file is kept as it is when the missions are next written down`,
          );
        } else {
          const bad = `${this.deps.file}.bad`;
          await writeFile(bad, text, { encoding: "utf8", mode: 0o600 })
            .then(() => chmod(bad, 0o600))
            .catch((error: unknown) =>
              console.warn("[missions] the unreadable file could not be kept:", error),
            );
          console.warn(
            `[missions] part of ${this.deps.file} could not be read as missions; a copy is in ${this.deps.file}.bad`,
          );
        }
      }
    }
    let changed = false;
    for (const mission of found) {
      for (const step of mission.steps) {
        if (step.state !== "done" && step.state !== "skipped" && step.approved) {
          step.approved = null;
          changed = true;
        }
        if (step.state === "running") {
          step.state = "interrupted";
          mission.state = "blocked";
          mission.note = `She was closed while "${step.title}" was running, so how far it got is not known. Look, then resume or cancel.`;
          changed = true;
        } else if (step.state === "asking") {
          // The question was lost with the window it was in: it is put again.
          step.state = "waiting";
          changed = true;
        }
      }
      if (mission.state === "running" || mission.state === "awaiting_approval") {
        mission.state = "planned";
        changed = true;
      }
      if (
        this.deps.handsOff !== undefined &&
        !this.deps.handsOff() &&
        mission.state === "blocked" &&
        mission.pausedByHandsOff &&
        !mission.steps.some(
          (step) =>
            step.state === "interrupted" || step.state === "failed" || step.state === "refused",
        )
      ) {
        mission.state = "planned";
        mission.pausedByHandsOff = null;
        mission.note = null;
        this.pushThread(
          mission,
          { from: "mission" },
          "state",
          'Resumed after "Hands off the controls" was turned off.',
        );
        changed = true;
      }
    }
    this.missions = found;
    if (this.deps.encryptedStore) {
      await this.sealPlainArtifacts(this.deps.encryptedStore).catch((error: unknown) =>
        console.warn("[missions] the step outputs kept in plain files could not be sealed:", error),
      );
    }
    if (changed) await this.save();
    if (this.pinnedView()) this.notifyPinned();
  }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(
      { version: MISSIONS_FILE_VERSION, missions: this.missions },
      null,
      2,
    );
    // Every cancel made so far is in this snapshot: once it is written, they all are.
    const cancelsCovered = [...this.unsavedCancels.keys()];
    const { file } = this.deps;
    const sealed = this.sealed;
    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(async () => {
        if (sealed) {
          await sealed.write(snapshot);
        } else {
          await mkdir(dirname(file), { recursive: true });
          await writeFileDurably(file, snapshot);
        }
        this.announceSavedCancels(cancelsCovered);
        this.deps.onSaved?.();
      });
    return this.saveChain;
  }

  private readonly missionWords = listOfWords<DurableMission>({
    ready: async () => {
      await this.ensureLoaded();
      await readIfBusyBefore(this.sealed, () => this.loadFromDisk());
    },
    all: () => this.missions,
    words: wordsOfMission,
    tools: (mission) => mission.steps.flatMap((step) => step.toolCall?.tool ?? []),
    at: (mission) => mission.createdAt,
    remove: (gone) => {
      for (const { id } of gone) {
        this.halt(id);
        this.erasedMissions.add(id);
      }
      this.missions = this.missions.filter((mission) => !gone.has(mission));
      if ([...gone].some((mission) => mission.pinnedToDevices)) this.notifyPinned();
    },
    save: () => this.save(),
    document: () => this.sealed,
  });

  /** The missions, and what their steps printed, which is kept in files of its own. */
  readonly words: WordsKept = {
    find: async (erased) => {
      const found = await this.missionWords.find(erased);
      const { printed } = await this.artifactsHolding(erased);
      return [...found, ...printed.map(({ text }) => text)];
    },
    drop: async (erased) => {
      const { dropped, unopened = 0 } = await this.missionWords.drop(erased);
      const { printed, unread } = await this.artifactsHolding(erased);
      for (const { path } of printed) await rm(path, { force: true });
      for (const id of this.erasedMissions) {
        await (this.deps.encryptedStore
          ? this.dropSealedArtifacts(this.deps.encryptedStore, id)
          : rm(join(this.artifactsDir(), id), { recursive: true, force: true }));
        this.erasedMissions.delete(id);
      }
      // A step names what it printed by its file: one that is gone is not named any more.
      const gone = new Set(printed.map(({ name }) => name));
      for (const mission of this.missions) {
        for (const step of mission.steps) {
          if (!step.artifacts) continue;
          step.artifacts = step.artifacts.filter(
            ({ file }) => !gone.has(sealedArtifactName(mission.id, file)),
          );
        }
      }
      if (gone.size > 0) await this.save();
      const damaged = unopened + unread;
      return { dropped: dropped + gone.size, ...(damaged > 0 ? { unopened: damaged } : {}) };
    },
  };

  /** The sealed step outputs that hold it, and how many do not open. */
  private async artifactsHolding(
    erased: Erased,
  ): Promise<{ printed: { name: string; path: string; text: string }[]; unread: number }> {
    const enc = this.deps.encryptedStore;
    const printed: { name: string; path: string; text: string }[] = [];
    let unread = 0;
    if (!enc) return { printed, unread };
    await Promise.allSettled([...this.pendingArtifacts, ...this.pendingCleanups]);
    for (const name of await readdir(enc.dataDir)) {
      if (!name.startsWith(SEALED_ARTIFACT_PREFIX) || !name.endsWith(".enc")) continue;
      const path = join(enc.dataDir, name);
      try {
        const text = (await enc.readEncrypted(name)).toString("utf8");
        if (goes(erased, [text], (await stat(path)).mtimeMs)) printed.push({ name, path, text });
      } catch (error) {
        if (isTransientSealedReadError(error)) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread += 1;
      }
    }
    return { printed, unread };
  }

  /** Resolves once everything changed so far has been written down. */
  whenSaved(): Promise<void> {
    return this.saveChain.catch(() => undefined);
  }

  list(): DurableMission[] {
    return this.missions.map(copyOf);
  }

  get(id: string): DurableMission | null {
    const mission = this.missions.find((entry) => entry.id === id);
    return mission ? copyOf(mission) : null;
  }

  /** The single mission currently pinned for paired devices, or null. */
  pinned(): DurableMission | null {
    const mission = this.missions.find((entry) => entry.pinnedToDevices === true);
    return mission ? copyOf(mission) : null;
  }

  pinnedView(): PinnedMissionView | null {
    const mission = this.missions.find((entry) => entry.pinnedToDevices === true);
    return mission ? pinnedMissionView(mission) : null;
  }

  /** Pins one mission for paired devices (at the PC only). Replaces any earlier pin. */
  async pinToDevices(id: string): Promise<DurableMission | null> {
    await this.ensureLoaded();
    const target = this.missions.find((entry) => entry.id === id);
    if (!target || target.state === "cancelled") return null;
    for (const entry of this.missions) {
      if (entry.id !== id && entry.pinnedToDevices) entry.pinnedToDevices = false;
    }
    target.pinnedToDevices = true;
    this.pushThread(target, { from: "pc" }, "state", "Pinned to paired devices from the PC.");
    await this.save();
    this.notifyPinned();
    return copyOf(target);
  }

  /** Unpins the pinned mission (or the named one if it is pinned). */
  async unpinFromDevices(id?: string): Promise<boolean> {
    await this.ensureLoaded();
    let changed = false;
    for (const entry of this.missions) {
      if (entry.pinnedToDevices && (id === undefined || entry.id === id)) {
        entry.pinnedToDevices = false;
        this.pushThread(entry, { from: "pc" }, "state", "Unpinned from paired devices.");
        changed = true;
      }
    }
    if (!changed) return false;
    await this.save();
    this.notifyPinned();
    return true;
  }

  /** Appends a steering note to a mission thread (devices may steer only the pinned mission). */
  async steer(id: string, text: string, by: AnsweredFrom): Promise<DurableMission | null> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (!mission || mission.state === "completed" || mission.state === "cancelled") return null;
    if (by.from === "device" && !mission.pinnedToDevices) return null;
    const entry = this.pushThread(mission, by, "note", text);
    if (!entry) return null;
    await this.save();
    if (mission.pinnedToDevices) this.notifyPinned();
    this.deps.onSteered?.(copyOf(mission), entry);
    return copyOf(mission);
  }

  /**
   * Stops the pinned mission from a paired device; refuses if not pinned or already finished.
   * True only when this request cancelled it and that was written down.
   */
  async cancelPinned(id: string, by: AnsweredFrom): Promise<boolean> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (!mission || !mission.pinnedToDevices) return false;
    return (await this.cancel(id, by)) === "cancelled";
  }

  /** Wakes missions waiting on a standing order once that order triggers. */
  async wakeForOrder(orderId: string, summary?: string): Promise<number> {
    await this.ensureLoaded();
    let woken = 0;
    const now = this.now();
    const touchedIds: string[] = [];
    for (const mission of this.missions) {
      if (
        mission.state === "planned" &&
        mission.wake?.kind === "standing_order" &&
        mission.wake.orderId === orderId &&
        mission.wakeMet === false
      ) {
        mission.wakeMet = true;
        this.pushThread(
          mission,
          { from: "mission" },
          "state",
          summary ? `Standing order triggered: ${summary}` : `Standing order ${orderId} triggered.`,
          now,
        );
        touchedIds.push(mission.id);
        woken += 1;
      }
    }
    if (woken === 0) return 0;
    await this.save();
    if (touchedIds.some((id) => this.missions.find((m) => m.id === id)?.pinnedToDevices)) {
      this.notifyPinned();
    }
    for (const id of touchedIds) this.advance(id);
    return woken;
  }

  private open(): DurableMission[] {
    return this.missions.filter(
      (mission) => mission.state !== "completed" && mission.state !== "cancelled",
    );
  }

  /** Takes a planned mission on and begins it. Throws, in words for her, when there are too many. */
  async add(mission: DurableMission): Promise<DurableMission> {
    await this.ensureLoaded();
    // A plan with a step the rules will not have at all is not taken on: better said
    // now than after the steps before it have run and left the job half done.
    for (const [index, step] of mission.steps.entries()) {
      const constraintViolation = checkMissionStepAgainstGoalConstraints(mission.goal, step);
      if (constraintViolation) {
        throw new Error(
          `Step ${index + 1} ("${step.title}") violates mission constraints: ${constraintViolation} Nothing was taken on.`,
        );
      }
      const verdict = await this.deps.judge(structuredClone(step));
      if (verdict.decision === "refuse") {
        throw new Error(
          `Step ${index + 1} ("${step.title}") would not be allowed: ${verdict.reason} Nothing was taken on. Change that step or leave it out, and plan again.`,
        );
      }
    }
    if (this.open().length >= MAX_MISSIONS) {
      throw new Error(
        `${MAX_MISSIONS} missions are already open. Cancel one, or wait for one to finish.`,
      );
    }
    // The same plan taken on twice is one mission wanted once: a small model, told its
    // "it is set" was not believed, has been seen to plan the whole thing again.
    const same = this.open().find(
      (other) =>
        other.title === mission.title &&
        other.steps.length === mission.steps.length &&
        other.steps.every((step, index) => {
          const candidate = mission.steps[index];
          if (!candidate) return false;
          return (
            stepKindOf(step) === stepKindOf(candidate) &&
            step.command === candidate.command &&
            step.where === candidate.where &&
            JSON.stringify(step.toolCall ?? null) === JSON.stringify(candidate.toolCall ?? null)
          );
        }),
    );
    if (same) {
      throw new Error(
        `That mission is already taken on, as [${same.id}]. It was not planned again.`,
      );
    }
    const copy = copyOf(mission);
    let displacedPin = false;
    if (copy.pinnedToDevices) {
      for (const other of this.missions) {
        if (other.pinnedToDevices) {
          other.pinnedToDevices = false;
          displacedPin = true;
        }
      }
      this.pushThread(copy, { from: "pc" }, "state", "Pinned to paired devices from the PC.");
    }
    this.missions.push(copy);
    this.trim();
    try {
      await this.save();
    } catch (error) {
      // Not written down means not taken on: it must not start at a later look or restart.
      this.missions = this.missions.filter((entry) => entry.id !== mission.id);
      throw new Error(
        `The mission could not be written down, so it was not taken on: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (copy.pinnedToDevices || displacedPin) this.notifyPinned();
    this.advance(mission.id);
    return copyOf(copy);
  }

  private trim(): void {
    const finished = this.missions
      .filter((mission) => mission.state === "completed" || mission.state === "cancelled")
      .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
    const drop = new Set(finished.slice(KEPT_FINISHED).map((mission) => mission.id));
    if (drop.size > 0) {
      this.missions = this.missions.filter((mission) => !drop.has(mission.id));
      const enc = this.deps.encryptedStore;
      for (const droppedId of drop) {
        const task = (
          enc
            ? this.dropSealedArtifacts(enc, droppedId)
            : rm(join(this.artifactsDir(), droppedId), { recursive: true, force: true })
        )
          .catch(() => undefined)
          .finally(() => {
            this.pendingCleanups.delete(task);
          });
        this.pendingCleanups.add(task);
      }
    }
  }

  /**
   * Stops a mission for good. A step that is running is stopped. The outcome says which of
   * the cases it was (see `MissionCancelOutcome`); asking twice cancels once.
   */
  async cancel(id: string, by: AnsweredFrom = { from: "pc" }): Promise<MissionCancelOutcome> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (!mission) return "missing";
    if (mission.state === "completed") return "already_finished";
    if (mission.state === "cancelled") {
      if (!this.unsavedCancels.has(id)) return "already_cancelled";
      // An earlier cancel halted it but was not written down: this request writes it down.
      return (await this.saveCancel(id)) ? "cancelled" : "failed";
    }
    mission.state = "cancelled";
    mission.finishedAt = this.now().toISOString();
    mission.note = null;
    mission.pausedByHandsOff = null;
    // A stop that cannot be written down still stops what is running now.
    this.halt(id);
    let clearedRecovery = false;
    for (const step of mission.steps) {
      if (step.state === "asking" || step.state === "running") step.state = "waiting";
      if (step.pendingRecovery?.status === "pending") clearedRecovery = true;
      step.pendingRecovery = null;
    }
    this.pushThread(mission, by, "state", `Mission cancelled (${describeFrom(by)}).`);
    this.unsavedCancels.set(id, clearedRecovery);
    // Announced by the save that writes it down, and not before.
    return (await this.saveCancel(id)) ? "cancelled" : "failed";
  }

  /**
   * Tells the recovery listener and paired devices about the cancels a save has just written
   * down: this request's, or one an earlier save failed to write. Each is told once.
   */
  private announceSavedCancels(ids: readonly string[]): void {
    for (const id of ids) {
      const clearedRecovery = this.unsavedCancels.get(id);
      if (clearedRecovery === undefined) continue; // an earlier save already announced it
      this.unsavedCancels.delete(id);
      if (clearedRecovery) {
        try {
          this.deps.onRecoveryCleared?.(id, "cancelled");
        } catch {
          // ignore listener failure
        }
      }
      if (this.missions.find((entry) => entry.id === id)?.pinnedToDevices) this.notifyPinned();
    }
  }

  /** Writes a cancel down; false (and a warning) when that could not be done. */
  private async saveCancel(id: string): Promise<boolean> {
    try {
      await this.save();
      return true;
    } catch (error) {
      console.warn(`[missions] the cancel of ${id} could not be written down:`, error);
      return false;
    }
  }

  /**
   * Takes a blocked mission up again at the step it stopped at: a step that failed or
   * was refused is tried or asked about again; one that was interrupted is run again
   * only because the user, having looked, said to.
   */
  async resume(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (!mission || mission.state !== "blocked") return false;
    let clearedRecovery = false;
    for (const step of mission.steps) {
      if (step.state === "failed" || step.state === "refused" || step.state === "interrupted") {
        step.state = "waiting";
        step.tried = 0;
        step.approved = null;
        // Resuming without explicitly approving a recovery proposal never applies it.
        if (step.pendingRecovery?.status === "pending") {
          step.pendingRecovery = null;
          clearedRecovery = true;
        }
      }
    }
    mission.state = "planned";
    mission.note = null;
    mission.pausedByHandsOff = null;
    this.pushThread(mission, { from: "pc" }, "state", "Resumed from the PC.");
    await this.save();
    if (clearedRecovery) {
      try {
        this.deps.onRecoveryCleared?.(id, "resumed");
      } catch {
        // ignore listener failure
      }
    }
    if (mission.pinnedToDevices) this.notifyPinned();
    this.advance(id);
    return true;
  }

  /**
   * Explicitly approves a pending bounded (`<= 2`) recovery proposal for a blocked mission step
   * (`O-5`). Applies the revised command/toolCall ONLY after human approval + fresh `judge()`
   * validation, then resumes execution from that step.
   */
  async approveRecoveryProposal(
    missionId: string,
    proposalId: string,
    by: AnsweredFrom = { from: "pc" },
  ): Promise<{ ok: boolean; reason?: string; mission?: DurableMission }> {
    return approveRecoveryProposalImpl(this.recoveryHost(), missionId, proposalId, by);
  }

  /** Rejects a pending recovery proposal without mutating the failed step; mission stays blocked. */
  async rejectRecoveryProposal(
    missionId: string,
    proposalId: string,
    by: AnsweredFrom = { from: "pc" },
  ): Promise<boolean> {
    return rejectRecoveryProposalImpl(this.recoveryHost(), missionId, proposalId, by);
  }

  /** Pauses a planned/running/awaiting mission into `blocked` state without discarding progress. */
  async pause(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (
      !mission ||
      mission.state === "completed" ||
      mission.state === "cancelled" ||
      mission.state === "blocked"
    ) {
      return false;
    }
    this.halt(id);
    for (const step of mission.steps) {
      if (step.state === "running") step.state = "interrupted";
      else if (step.state === "asking") step.state = "waiting";
    }
    mission.state = "blocked";
    mission.note = "Paused from Mission Control.";
    mission.pausedByHandsOff = null;
    this.pushThread(mission, { from: "pc" }, "state", "Paused from Mission Control.");
    await this.save();
    if (mission.pinnedToDevices) this.notifyPinned();
    return true;
  }

  /** Rolls incomplete/failed steps (or the last completed step) back to waiting checkpoint state. */
  async rollback(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const mission = this.missions.find((entry) => entry.id === id);
    if (!mission || mission.steps.length === 0) return false;
    this.halt(id);
    const firstNotDone = mission.steps.findIndex(
      (s) => s.state !== "done" && s.state !== "skipped",
    );
    const resetFrom = firstNotDone === -1 ? mission.steps.length - 1 : firstNotDone;
    let clearedRecovery = false;
    for (let i = resetFrom; i < mission.steps.length; i += 1) {
      const step = mission.steps[i];
      if (!step) continue;
      step.state = "waiting";
      step.tried = 0;
      step.output = "";
      step.approved = null;
      step.finishedAt = null;
      if (step.pendingRecovery?.status === "pending") clearedRecovery = true;
      step.pendingRecovery = null;
    }
    mission.state = "blocked";
    mission.finishedAt = null;
    mission.pausedByHandsOff = null;
    mission.note = `Rolled back to step ${resetFrom + 1} checkpoint.`;
    this.pushThread(mission, { from: "pc" }, "state", mission.note);
    await this.save();
    if (clearedRecovery) {
      try {
        this.deps.onRecoveryCleared?.(id, "rolled_back");
      } catch {
        // ignore listener failure
      }
    }
    if (mission.pinnedToDevices) this.notifyPinned();
    return true;
  }

  private halt(id: string): void {
    this.working.get(id)?.abort();
    this.working.delete(id);
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.retrying.delete(id);
    this.pendingNudge.delete(id);
  }

  /**
   * Synchronously aborts all active mission step loops and cancels pending retry/wake timers
   * in `< 1 ms` (used by the "Hands off the controls" kill switch before any async I/O).
   */
  abortActiveSync(): number {
    const ids = new Set<string>([...this.working.keys(), ...this.timers.keys()]);
    for (const id of ids) {
      this.halt(id);
      this.retryNotBefore.delete(id);
    }
    return ids.size;
  }

  /**
   * Pauses every active (`running`, `planned`, `awaiting_approval`) mission into `blocked`
   * state without discarding completed steps, aborting running commands immediately first.
   * When `options.byHandsOff` is true, idle/scheduled missions (`planned` / `awaiting_approval`
   * with no running step) record `pausedByHandsOff` so turning Hands-Off back off restores them
   * cleanly while interrupted running missions remain blocked pending owner review.
   */
  async pauseAll(
    reason = 'Paused because "Hands off the controls" was enabled.',
    options?: { byHandsOff?: boolean },
  ): Promise<number> {
    this.abortActiveSync();
    await this.ensureLoaded();
    let paused = 0;
    let anyPinned = false;
    const pausedMissions: DurableMission[] = [];
    const byHandsOff = options?.byHandsOff === true;
    const pausedAt = this.now().toISOString();
    for (const mission of this.missions) {
      if (
        mission.state !== "running" &&
        mission.state !== "planned" &&
        mission.state !== "awaiting_approval"
      ) {
        continue;
      }
      const previousState = mission.state;
      const hadRunningStep = mission.steps.some((step) => step.state === "running");
      this.halt(mission.id);
      this.retryNotBefore.delete(mission.id);
      for (const step of mission.steps) {
        if (step.state === "running") step.state = "interrupted";
        else if (step.state === "asking") step.state = "waiting";
      }
      mission.state = "blocked";
      mission.note = reason;
      if (byHandsOff && !hadRunningStep) {
        mission.pausedByHandsOff = {
          previousState: previousState === "awaiting_approval" ? "awaiting_approval" : "planned",
          pausedAt,
        };
      } else {
        mission.pausedByHandsOff = null;
      }
      this.pushThread(mission, { from: "pc" }, "state", reason);
      paused += 1;
      if (mission.pinnedToDevices) anyPinned = true;
      pausedMissions.push(copyOf(mission));
    }
    if (paused > 0) {
      await this.save().catch((error: unknown) =>
        console.warn("[missions] could not save hands-off pause:", error),
      );
      if (anyPinned) this.notifyPinned();
      for (const m of pausedMissions) {
        this.deps.tell(m, reason);
      }
    }
    return paused;
  }

  /**
   * Restores idle/scheduled missions that were paused strictly by "Hands off the controls"
   * back to `"planned"` state and reschedules their wake timers. Missions with interrupted,
   * failed, or refused steps remain `"blocked"` until the owner explicitly resumes them.
   */
  async resumeHandsOffPaused(): Promise<number> {
    await this.ensureLoaded();
    let resumed = 0;
    let anyPinned = false;
    const toAdvance = new Set<string>();
    for (const mission of this.missions) {
      if (mission.state === "planned" && !this.timers.has(mission.id)) {
        // Missions resumed manually while Hands-Off was on (or paused synchronously before a rapid
        // off-toggle) stayed "planned" without a wake timer once workLoop yielded to handsOff.
        if (this.working.has(mission.id)) {
          this.pendingNudge.add(mission.id);
        } else {
          toAdvance.add(mission.id);
        }
        continue;
      }
      if (mission.state !== "blocked" || !mission.pausedByHandsOff) continue;
      const hasStoppedStep = mission.steps.some(
        (step) =>
          step.state === "interrupted" || step.state === "failed" || step.state === "refused",
      );
      if (hasStoppedStep) {
        mission.pausedByHandsOff = null;
        continue;
      }
      for (const step of mission.steps) {
        if (step.state === "asking") step.state = "waiting";
      }
      mission.state = "planned";
      mission.pausedByHandsOff = null;
      mission.note = null;
      this.pushThread(
        mission,
        { from: "pc" },
        "state",
        'Resumed after "Hands off the controls" was turned off.',
      );
      resumed += 1;
      toAdvance.add(mission.id);
      if (mission.pinnedToDevices) anyPinned = true;
    }
    if (resumed > 0) {
      await this.save().catch((error: unknown) =>
        console.warn("[missions] could not save hands-off resume:", error),
      );
      if (anyPinned) this.notifyPinned();
    }
    if (!this.disposed && toAdvance.size > 0) {
      for (const id of toAdvance) this.advance(id);
    }
    return resumed;
  }

  /** Stops everything, for when she closes. What was running is found interrupted next time. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const id of [...this.working.keys(), ...this.timers.keys()]) this.halt(id);
    await Promise.allSettled([...this.pendingArtifacts, ...this.pendingCleanups]);
    await this.whenSaved();
  }

  /** Looks at a mission again in a while. `retry`: the wait is between two tries of a step. */
  private later(id: string, ms: number, retry = false): void {
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.retrying.delete(id);
      this.advance(id);
    }, ms);
    timer.unref();
    this.timers.set(id, timer);
    if (retry) this.retrying.add(id);
    else this.retrying.delete(id);
  }

  /**
   * Looks at a held mission again now: for when a game ends, say. One that is waiting
   * out the time between two tries of a failed step is left to wait: that pause is
   * there for the machine's sake, not the game's.
   */
  nudge(): void {
    for (const mission of this.missions) {
      if (mission.state === "planned" && !this.retrying.has(mission.id)) {
        if (this.working.has(mission.id)) {
          this.pendingNudge.add(mission.id);
        } else {
          this.advance(mission.id);
        }
      }
    }
  }

  private block(mission: DurableMission, note: string): void {
    mission.state = "blocked";
    mission.note = note;
    this.deps.tell(copyOf(mission), note);
  }

  /** Carries a mission forward until it finishes, stops, or has to wait. */
  private advance(id: string): void {
    if (this.disposed || this.working.has(id)) return;
    const stop = new AbortController();
    this.working.set(id, stop);
    void this.work(id, stop.signal)
      .catch((error: unknown) => console.warn("[missions] a mission could not go on:", error))
      .finally(() => {
        if (this.working.get(id) === stop) this.working.delete(id);
        // A nudge that came while it worked is followed now, unless that work ended in a
        // wait between two tries: that wait is not cut short (see `nudge`). The nudge can
        // come while the failed try is still being written down, before the wait is set.
        if (this.pendingNudge.delete(id) && !this.disposed && !this.retrying.has(id)) {
          this.advance(id);
        }
      });
  }

  private async work(id: string, signal: AbortSignal): Promise<void> {
    try {
      await this.workLoop(id, signal);
    } catch (error: unknown) {
      if (signal.aborted) return;
      const mission = this.missions.find((entry) => entry.id === id);
      if (!mission || mission.state === "completed" || mission.state === "cancelled") {
        console.warn("[missions] a mission could not go on:", error);
        return;
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      for (const step of mission.steps) {
        if (step.state === "running") step.state = "interrupted";
        else if (step.state === "asking") step.state = "waiting";
      }
      this.pushThread(
        mission,
        { from: "mission" },
        "state",
        `Paused because saving mission state failed: ${errMsg}`,
      );
      this.block(
        mission,
        `Mission "${mission.title}" paused because saving mission state failed (${errMsg}). Resume once storage is available.`,
      );
      await this.save().catch(() => undefined);
      if (mission.pinnedToDevices) this.notifyPinned();
    }
  }

  private async workLoop(id: string, signal: AbortSignal): Promise<void> {
    const lookAgain = this.deps.lookAgainMs ?? 60_000;
    for (;;) {
      const mission = this.missions.find((entry) => entry.id === id);
      if (!mission || signal.aborted) return;
      if (mission.state !== "planned" && mission.state !== "running") return;
      if (this.deps.handsOff?.() === true) return;
      // The wait between two tries is never cut short, whoever asked to look again now.
      const notBefore = this.retryNotBefore.get(id);
      if (notBefore !== undefined) {
        const left = notBefore - performance.now();
        if (left > 0) {
          this.later(id, Math.ceil(left), true);
          return;
        }
        this.retryNotBefore.delete(id);
      }
      // Waiting on a standing-order wake trigger: resumes when wakeForOrder() fires.
      if (mission.wake?.kind === "standing_order" && mission.wakeMet === false) {
        return;
      }
      // Not before its time, and not on top of a game.
      const now = this.now();
      if (mission.notBefore && now.getTime() < Date.parse(mission.notBefore)) {
        const wait = Date.parse(mission.notBefore) - now.getTime();
        this.later(id, Math.min(Math.max(wait, 1000), 6 * 60 * 60_000));
        return;
      }
      if (mission.yieldToGames && this.deps.gameOn?.()) {
        this.later(id, lookAgain);
        return;
      }
      if (mission.wake?.kind === "idle_gpu") {
        if (this.deps.gameOn?.()) {
          this.later(id, lookAgain);
          return;
        }
        if (this.deps.gpuBusy) {
          const busy = await this.deps.gpuBusy().catch(() => null);
          if (signal.aborted) return;
          if (busy !== null && busy > mission.wake.maxBusyPercent) {
            this.later(id, lookAgain);
            return;
          }
        }
      }
      const index = mission.steps.findIndex(
        (step) => step.state !== "done" && step.state !== "skipped",
      );
      const step = mission.steps[index];
      if (!step) {
        mission.runs = (mission.runs ?? 0) + 1;
        if (mission.wake?.kind === "cron" && mission.wake.repeat) {
          const schedule = parseCron(mission.wake.expression);
          const next = "problem" in schedule ? null : nextCronTime(schedule, now);
          if (next) {
            mission.state = "planned";
            mission.notBefore = next.toISOString();
            mission.note = null;
            for (const item of mission.steps) {
              item.state = "waiting";
              item.tried = 0;
              // Every recurring run re-asks any step that requires approval.
              item.approved = null;
              item.finishedAt = null;
            }
            this.pushThread(
              mission,
              { from: "mission" },
              "state",
              `Run #${mission.runs} completed; next scheduled run at ${next.toISOString()}.`,
              now,
            );
            await this.save();
            if (mission.pinnedToDevices) this.notifyPinned();
            this.deps.tell(
              copyOf(mission),
              `Mission "${mission.title}" finished run #${mission.runs}. Next run at ${next.toISOString()}.`,
            );
            const wait = next.getTime() - now.getTime();
            this.later(id, Math.min(Math.max(wait, 1000), 6 * 60 * 60_000));
            return;
          }
        }
        mission.state = "completed";
        mission.finishedAt = now.toISOString();
        mission.note = null;
        this.pushThread(mission, { from: "mission" }, "state", `Mission "${mission.title}" is done.`, now);
        const wasPinned = mission.pinnedToDevices === true;
        this.trim();
        await this.save();
        if (wasPinned) this.notifyPinned();
        this.deps.tell(copyOf(mission), `Mission "${mission.title}" is done.`);
        return;
      }
      if (step.state === "failed" || step.state === "refused" || step.state === "interrupted") {
        // Only `resume` takes these up again.
        mission.state = "blocked";
        await this.save();
        if (mission.pinnedToDevices) this.notifyPinned();
        return;
      }

      // Enforce negative constraints derived strictly from the mission goal BEFORE judging, asking, or executing.
      const goalConstraints = mission.goal.trim() ? extractMissionConstraints(mission.goal) : null;
      const constraintViolation = checkMissionStepAgainstGoalConstraints(mission.goal, step);
      let verdict: StepVerdict;
      let print = "";
      if (constraintViolation) {
        verdict = { decision: "refuse", reason: constraintViolation };
      } else {
        try {
          verdict = await this.deps.judge(structuredClone(step));
          if (
            verdict.decision === "allow" &&
            goalConstraints &&
            goalConstraints.unparsedNegativeClauses.length > 0
          ) {
            verdict = {
              decision: "ask",
              sensitive: false,
              reason: `Mission goal includes restriction(s) that could not be enforced automatically (${goalConstraints.unparsedNegativeClauses.join("; ")}). Confirm step "${step.title}" before running.`,
            };
          }
          if (verdict.decision === "ask") print = this.deps.fingerprint(structuredClone(step));
        } catch (error) {
          verdict = {
            decision: "refuse",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (signal.aborted) return;
      if (verdict.decision === "refuse") {
        step.state = "refused";
        step.approved = null;
        step.finishedAt = this.now().toISOString();
        this.pushThread(
          mission,
          { from: "mission" },
          "state",
          `Step ${index + 1} ("${step.title}") not allowed: ${verdict.reason}`,
        );
        this.block(
          mission,
          `Step ${index + 1} of "${mission.title}" ("${step.title}") is not allowed: ${verdict.reason}`,
        );
        await this.save();
        if (mission.pinnedToDevices) this.notifyPinned();
        return;
      }
      if (verdict.decision === "ask") {
        // A yes holds for exactly what was shown: the same command, on the same machine
        // at the same address. Anything else is asked about anew.
        if (step.approved && step.approved.print !== print) step.approved = null;
        // A yes given on a device does not reach a step that now touches where passwords
        // or keys are kept (what its command points at may have changed since): those
        // are asked at the PC only.
        if (step.approved && verdict.sensitive && step.approved.by.from !== "pc") {
          step.approved = null;
        }
        if (!step.approved) {
          step.state = "asking";
          mission.state = "awaiting_approval";
          this.pushThread(
            mission,
            { from: "mission" },
            "approval",
            `Waiting for approval on step ${index + 1} ("${step.title}"): ${verdict.reason}`,
          );
          await this.save();
          if (mission.pinnedToDevices) this.notifyPinned();
          let answer: { allowed: boolean; by: AnsweredFrom } | null;
          try {
            answer = await this.deps.ask(
              {
                mission: copyOf(mission),
                index,
                step: structuredClone(step),
                sensitive: verdict.sensitive,
                reason: verdict.reason,
              },
              signal,
            );
          } catch {
            answer = null;
          }
          // Cancelled, or she is closing: the question stays open for next time.
          if (signal.aborted) return;
          if (answer === null) {
            step.state = "waiting";
            mission.state = "planned";
            await this.save();
            if (mission.pinnedToDevices) this.notifyPinned();
            this.later(id, lookAgain);
            return;
          }
          if (!answer.allowed) {
            step.state = "refused";
            step.finishedAt = this.now().toISOString();
            this.pushThread(
              mission,
              answer.by,
              "approval",
              `Denied step ${index + 1} ("${step.title}") ${describeFrom(answer.by)}.`,
            );
            this.block(
              mission,
              `You said no to step ${index + 1} of "${mission.title}" ("${step.title}"), so it stopped there.`,
            );
            await this.save();
            if (mission.pinnedToDevices) this.notifyPinned();
            return;
          }
          const by: AnsweredFrom =
            answer.by.from === "pc"
              ? { from: "pc" }
              : { from: "device", name: answer.by.name.slice(0, 60) };
          step.approved = {
            at: this.now().toISOString(),
            by,
            print,
          };
          this.pushThread(
            mission,
            by,
            "approval",
            `Approved step ${index + 1} ("${step.title}") ${describeFrom(by)}.`,
          );
          // The answer may have been hours in coming: everything is looked at once
          // more from the top (a game begun meanwhile, the rules, the machine) before
          // the step runs under this yes.
          step.state = "waiting";
          mission.state = "planned";
          await this.save();
          if (mission.pinnedToDevices) this.notifyPinned();
          continue;
        }
      }

      step.state = "running";
      step.tried += 1;
      mission.state = "running";
      await this.save();
      if (mission.pinnedToDevices) this.notifyPinned();
      // Cancelled while that was being written down: nothing is started. (On another
      // machine a command begun and then stopped has still begun.)
      if (signal.aborted) return;
      const result = await this.deps
        .run(structuredClone(step), signal)
        .catch((error: unknown): StepResult => ({
          ok: false,
          output: error instanceof Error ? error.message : String(error),
        }));
      // Stopped under it (cancelled, or she is closing): what is written down stands
      // as "running", and is found as interrupted when she is next started.
      if (signal.aborted) return;
      step.output = result.output.slice(-MAX_OUTPUT_KEPT);
      await this.recordArtifacts(mission, index, step, result);
      if (signal.aborted) return;
      if (result.ok) {
        step.state = result.skipped === true ? "skipped" : "done";
        step.finishedAt = this.now().toISOString();
        this.pushThread(
          mission,
          { from: "mission" },
          "step",
          result.skipped === true
            ? `Skipped step ${index + 1}: ${step.title}`
            : `Completed step ${index + 1}: ${step.title}`,
        );
        await this.save();
        if (mission.pinnedToDevices) this.notifyPinned();
        continue;
      }
      if (step.tried <= step.retries) {
        // Tried again in a while. It is judged again first, and runs under the yes it
        // has only if it is still the command, on the machine, that the yes was for.
        step.state = "waiting";
        mission.state = "planned";
        // The wait starts now, before the failed try is written down: a nudge while it is
        // being written finds the mission already waiting.
        const retryAfterMs = this.deps.retryAfterMs ?? RETRY_AFTER_MS;
        this.retryNotBefore.set(id, performance.now() + retryAfterMs);
        this.retrying.add(id);
        this.pushThread(
          mission,
          { from: "mission" },
          "step",
          `Step ${index + 1} ("${step.title}") attempt ${step.tried} failed; retrying.`,
        );
        await this.save();
        if (mission.pinnedToDevices) this.notifyPinned();
        this.later(id, retryAfterMs, true);
        return;
      }
      step.state = "failed";
      step.finishedAt = this.now().toISOString();
      this.pushThread(
        mission,
        { from: "mission" },
        "step",
        `Step ${index + 1} ("${step.title}") failed${step.tried > 1 ? ` after ${step.tried} tries` : ""}.`,
      );
      const recoveryNote = await this.maybeProposeBoundedRecovery(mission, index, step, signal);
      if (signal.aborted) return;
      this.block(
        mission,
        recoveryNote ??
          `Step ${index + 1} of "${mission.title}" ("${step.title}") did not work${step.tried > 1 ? ` after ${step.tried} tries` : ""}, so it stopped there.`,
      );
      await this.save();
      if (mission.pinnedToDevices) this.notifyPinned();
      return;
    }
  }

  private async maybeProposeBoundedRecovery(
    mission: DurableMission,
    stepIndex: number,
    step: MissionStep,
    signal: AbortSignal,
  ): Promise<string | null> {
    return maybeProposeBoundedRecoveryImpl(this.recoveryHost(), mission, stepIndex, step, signal);
  }
}
