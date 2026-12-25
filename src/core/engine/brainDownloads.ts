import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Llama } from "node-llama-cpp";
import {
  checkFreeDiskSpace,
  computeDownloadStats,
  downloadModelResumable,
  probeDiskSpace,
  resolveResumablePartPath,
} from "../modelBundle.ts";
import {
  BRAIN_MODELS,
  findCatalogEntry,
  isDownloaded,
  resolveBrain,
  type BrainChoice,
  type ResolvedModel,
} from "../models.ts";
import { ensureFileMatchesPin } from "../pinnedDigest.ts";
import {
  NO_BRAIN_DOWNLOAD,
  type BrainDownloadAction,
  type BrainDownloadRequest,
} from "../../shared/brainDownload.ts";
import {
  downloadPinnedFileWithRange,
  resolveStage2PrimaryArtifact,
  TwoStageOnboardingManager,
  type OnboardingModelArtifact,
  type ResumableDownloadOptions,
  type ResumableDownloadResult,
  type StageDownloadState,
  type StartTwoStageWarmupInput,
  type TwoStageOnboardingSnapshot,
} from "../twoStageOnboarding.ts";
import {
  DOWNLOAD_PAUSED,
  REPAIR_DOWNLOAD_STOPPED,
  REPAIR_LOAD_STOPPED,
  type BrainWish,
  type BrainWishKeeper,
  type DiskSpaceCheck,
  type EngineOptions,
  type ModelDownloadState,
} from "./shared.ts";

/** What decides which file a choice stands for on this PC. */
export interface BrainSetupHost {
  getOptions(): EngineOptions;
  getLlama(): Llama | null;
  getLastTotalVramBytes(): number | null;
  setLastTotalVramBytes(value: number | null): void;
}

export interface BrainDownloadsHost extends BrainSetupHost {
  /** Whether a brain that answers now is here, whichever it is. */
  canAnswer(): boolean;
  keeper: BrainWishKeeper;
  tell(state: ModelDownloadState): void;
}

/** What a download of his own model is told when he asks for another brain meanwhile. */
const ANOTHER_BRAIN_ASKED_FOR =
  "It was stopped, because you asked for another brain. What is here of it is kept.";
const ANOTHER_BRAIN_WAITS =
  "Another brain is on its way or waits for you, so this one was not fetched for a repair.";

/** Something is being fetched, or is about to be. */
const RUNNING: ReadonlySet<TwoStageOnboardingSnapshot["state"]> = new Set([
  "stage1-downloading",
  "stage1-ready-stage2-downloading",
]);
/** Begun and not finished: only he goes on with it. */
const WAITING: ReadonlySet<TwoStageOnboardingSnapshot["state"]> = new Set(["paused", "error"]);

export async function resolveModelForSetup(
  host: BrainSetupHost,
  choice?: BrainChoice,
): Promise<ResolvedModel> {
  const options = host.getOptions();
  const target = choice ?? options.choice;
  let totalVram: number | null = host.getLastTotalVramBytes();
  const llama = host.getLlama();
  // Never load `node-llama-cpp` / `getLlama()` on first boot just to read VRAM for disk-space
  // or setup checks (avoids +350 MiB CUDA context init on cold boot). Reuse an already-live
  // llama handle if present; otherwise consult ResourceGovernor or the lightweight OS/hardware
  // profiler (`hardwareTuner`).
  if (llama && llama.gpu !== false) {
    try {
      totalVram = (await llama.getVramState()).total;
      host.setLastTotalVramBytes(totalVram);
    } catch {
      // Fall through to cached or lightweight hardware VRAM probe.
    }
  }
  if (totalVram === null && !options.processorOnly) {
    const govTotal = options.resourceGovernor?.getSnapshot().totalVramBytes ?? 0;
    if (govTotal > 0) {
      totalVram = govTotal;
      host.setLastTotalVramBytes(totalVram);
    } else if (options.hardwareProfile) {
      try {
        const hw = await options.hardwareProfile();
        if (hw.totalVramBytes > 0) {
          totalVram = hw.totalVramBytes;
          host.setLastTotalVramBytes(totalVram);
        }
      } catch {
        totalVram = null;
      }
    }
  }
  return resolveBrain(target, options.modelsDir, totalVram, options.customBrains?.());
}

const sizeOf = (path: string): Promise<number> =>
  stat(path).then(
    (file) => file.size,
    () => 0,
  );

/** What is still to be fetched of a brain, with what an earlier download left of it counted. */
async function stillToFetch(path: string, sizeBytes: number): Promise<number> {
  return Math.max(0, sizeBytes - (await sizeOf(resolveResumablePartPath(path))));
}

/** Checks free disk space vs what is still to be downloaded (including 10% headroom). */
export async function checkDiskSpaceFor(
  host: BrainSetupHost,
  choice?: BrainChoice,
): Promise<DiskSpaceCheck> {
  const { modelsDir } = host.getOptions();
  const chosen = await resolveModelForSetup(host, choice);
  const alreadyDownloaded = await isDownloaded(chosen);
  const needed = alreadyDownloaded
    ? 0
    : await stillToFetch(chosen.path, chosen.download?.sizeBytes ?? 0);
  const disk = await probeDiskSpace(modelsDir, needed);
  return { ...disk, label: chosen.label, alreadyDownloaded };
}

/** How fast it comes in lately, so that a break does not count for the rest of the download. */
function speedometer(): (received: number, total: number) => { bytesPerSec: number; etaSeconds: number | null } {
  let at = Date.now();
  let bytes = -1;
  let bytesPerSec = 0;
  return (received, total) => {
    const now = Date.now();
    const seconds = (now - at) / 1000;
    if (bytes < 0 || (seconds >= 0.15 && received >= bytes)) {
      if (bytes >= 0) {
        const lately = (received - bytes) / seconds;
        bytesPerSec = bytesPerSec > 0 ? bytesPerSec * 0.65 + lately * 0.35 : lately;
      }
      at = now;
      bytes = received;
    }
    return { bytesPerSec, etaSeconds: computeDownloadStats({ received, total, bytesPerSec }).etaSeconds };
  };
}

function stateOf(
  whole: TwoStageOnboardingSnapshot["state"],
  part: StageDownloadState,
): ModelDownloadState["state"] {
  if (part.phase === "ready") return "ready";
  if (whole === "paused" || whole === "error") return whole;
  return part.phase === "verifying" ? "verifying" : "downloading";
}

/** The wish of a run without settings to keep it in: it lasts as long as the engine. */
export function wishForThisRun(engine: {
  choice(): BrainChoice;
  use(tier: BrainChoice): Promise<void>;
}): BrainWishKeeper {
  let kept: (BrainWish & { meanwhile: BrainChoice }) | null = null;
  const holds = (): boolean => kept?.meanwhile === engine.choice();
  return {
    read: () => kept && { ...kept, holds: holds() },
    write: (wish) => {
      kept = wish && { ...wish, meanwhile: engine.choice() };
      return Promise.resolve();
    },
    use: async (tier) => {
      const isChosen = holds();
      if (kept?.tier === tier) kept = null;
      if (!isChosen) return;
      if (kept) kept = { ...kept, meanwhile: tier };
      await engine.use(tier);
    },
  };
}

/**
 * The one owner of fetching her brain. The set-up, the brain page, a small brain before the
 * better one, a repair and the command line all ask it, and nothing else writes her brain's file:
 *
 * - One brain is fetched at a time. Another wish takes the place of the one before it.
 * - What he paused or gave up stays so until he presses Go on or Download. A message, a load, a
 *   wake-up or a start of the app only ever reads the state.
 * - She uses the brain she has until the new one is here and checked.
 */
export class BrainDownloads {
  private readonly host: BrainDownloadsHost;
  /** Fetches the one or two files of a wish, one after the other. */
  private readonly runner: TwoStageOnboardingManager;
  private wish: BrainWish | null = null;
  /** Counts his presses: only the last one holds, also over one that is still being prepared. */
  private presses = 0;
  /** He gave the download up: a repair does not fetch it for him either. */
  private givenUp = false;
  private room: Pick<ModelDownloadState, "freeDiskBytes" | "requiredBytes"> = {
    freeDiskBytes: null,
    requiredBytes: 0,
  };
  /** Why it stopped by itself, in the words of what failed. */
  private failure: Error | null = null;
  private readonly arrived: string[] = [];
  /** Changes of her brain, in the order the brains arrived. */
  private changes: Promise<void> = Promise.resolve();
  /** A model of his own from Hugging Face, while it is fetched. */
  private ownModel: { stop: AbortController; ended: Promise<unknown> } | null = null;
  private restored: Promise<void> | null = null;
  private disposed = false;

  constructor(host: BrainDownloadsHost) {
    this.host = host;
    this.runner = new TwoStageOnboardingManager({
      modelsDir: host.getOptions().modelsDir,
      onProgress: () => this.tell(),
      fetchFile: (file) => this.fetchFile(file),
      onActivateModel: ({ stage, id }) => {
        this.arrived.push(id);
        if (stage === 2) this.wish = null;
        this.changeOver(id);
      },
    });
  }

  /** What every page and the command line show. */
  state(): ModelDownloadState {
    const { state, stage1, stage2, error } = this.runner.getSnapshot();
    const now: ModelDownloadState = {
      ...NO_BRAIN_DOWNLOAD,
      ...this.room,
      talksAlready: this.host.canAnswer(),
      followedBy: null,
      arrived: [...this.arrived],
      uses: String(this.host.getOptions().choice),
    };
    const isOver = state === "complete" && stage2?.phase !== "ready";
    if (!stage2 || isOver || state === "idle" || state === "cancelled") return now;
    const first = stage1 !== null && stage1.phase !== "ready";
    const part = first ? stage1 : stage2;
    const is = stateOf(state, part);
    const comesIn = is === "downloading";
    return {
      ...now,
      state: is,
      tier: part.artifact.id,
      label: part.artifact.label,
      received: part.receivedBytes,
      total: part.totalBytes,
      bytesPerSec: comesIn ? part.bytesPerSec : 0,
      etaSeconds: comesIn ? part.etaSeconds : null,
      error: is === "error" ? (this.failure?.message ?? error) : null,
      followedBy: first ? stage2.artifact.id : null,
    };
  }

  /** The two parts of a wish, for those who ask for both. */
  snapshot(): TwoStageOnboardingSnapshot {
    return this.runner.getSnapshot();
  }

  /**
   * His press on Download. With `sooner`, the small brain comes first and `choice` after it. One
   * that is on its way already goes on; any other makes way, and what is here of it is kept.
   */
  async download(
    choice: BrainChoice = this.host.getOptions().choice,
    sooner = false,
  ): Promise<ModelDownloadState> {
    const isLast = this.press();
    this.givenUp = false;
    const brain = await resolveModelForSetup(this.host, choice);
    if (!brain.download) {
      throw new Error("This brain is a file of yours. Only the brains of the list are downloaded.");
    }
    const small = await resolveModelForSetup(this.host, "small");
    const first = sooner && small.path !== brain.path && !(await isDownloaded(small));
    await this.stopOwnModel();
    // Another press came meanwhile, and that one holds.
    if (!isLast()) return this.state();

    const { state, stage1, stage2 } = this.runner.getSnapshot();
    const comes = (part: StageDownloadState | null): boolean =>
      (RUNNING.has(state) || WAITING.has(state)) &&
      part !== null &&
      part.phase !== "ready" &&
      part.destPath === resolve(brain.path);
    const isBetter = comes(stage2) && !(first && stage1 === null);
    // The small one on its way to a better one is used as soon as it is here, but only while he
    // still waits for the two. After another choice of his it is asked for alone.
    const goesOn =
      this.wish !== null &&
      (isBetter || (comes(stage1) && this.host.keeper.read()?.holds === true));
    if (goesOn) {
      this.resume();
      // Asked for again it counts again, whichever brain he chose in the meantime.
      if (isBetter) await this.remember({ tier: choice, sooner: this.wish?.sooner === true });
      return this.state();
    }
    await this.fetch(
      { tier: choice, sooner: first },
      {
        stage1Artifact: first ? resolveStage2PrimaryArtifact("small", null) : null,
        stage2Artifact: artifactOf(brain, choice),
      },
    );
    return this.state();
  }

  /** His press on Pause. What is here is kept, also over a restart of the app. */
  pause(): ModelDownloadState {
    this.press();
    this.runner.pause();
    return this.state();
  }

  /** His press on Go on, or on Try again after it stopped. */
  async goOn(): Promise<ModelDownloadState> {
    const before = this.presses;
    await this.restored?.catch(() => undefined);
    // Another press came meanwhile, and that one holds.
    if (before !== this.presses) return this.state();
    if (this.wish && WAITING.has(this.runner.getSnapshot().state)) {
      const isLast = this.press();
      await this.stopOwnModel();
      if (isLast()) this.resume();
    }
    return this.state();
  }

  /** His press on Cancel. What is here is kept, but nothing goes on with it by itself. */
  async cancel(): Promise<ModelDownloadState> {
    this.press();
    this.givenUp ||= this.wish !== null;
    this.wish = null;
    this.runner.cancel();
    await this.host.keeper.write(null);
    return this.state();
  }

  /** No brain is here because he paused or gave up its download: nobody else fetches one then. */
  isStoppedByHim(): boolean {
    const isStopped = this.givenUp || this.runner.getSnapshot().state === "paused";
    return isStopped && !this.host.canAnswer();
  }

  /**
   * Takes up what an earlier run of the app left, paused: it waits for his Go on. A brain that is
   * all here by now is put to use. Reads the disk only.
   */
  restore(): Promise<void> {
    this.restored ??= this.takeUp();
    return this.restored;
  }

  private async takeUp(): Promise<void> {
    const wish = this.host.keeper.read();
    if (!wish) return;
    const brain = await resolveModelForSetup(this.host, wish.tier);
    const small = await resolveModelForSetup(this.host, "small");
    const smallIsHere = await isDownloaded(small);
    if (!brain.download || this.wish || this.presses > 0) return;
    this.wish = wish;
    if (await isDownloaded(brain)) {
      this.wish = null;
      this.arrived.push(String(wish.tier));
      this.changeOver(wish.tier);
      return;
    }
    const twoParts = wish.sooner && small.path !== brain.path;
    await this.runner.restore(
      {
        stage1Artifact: twoParts ? resolveStage2PrimaryArtifact("small", null) : null,
        stage2Artifact: artifactOf(brain, wish.tier),
      },
      smallIsHere,
    );
    this.tell();
  }

  /**
   * For a repair whose brain is not here any more: fetches it again, and ends once it is here.
   * Never what he paused or gave up, and never beside another one.
   */
  async fetchForRepair(brain: ResolvedModel, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
    if (this.isStoppedByHim()) throw new Error(DOWNLOAD_PAUSED);
    if (!brain.download) throw new Error(`The model file ${brain.path} does not exist.`);
    const { state, stage1, stage2 } = this.runner.getSnapshot();
    const isThis = [stage1, stage2].some(
      (part) => part?.destPath === resolve(brain.path) && part.phase !== "ready",
    );
    if ((RUNNING.has(state) || WAITING.has(state) || this.ownModel) && !isThis) {
      throw new Error(ANOTHER_BRAIN_WAITS);
    }
    const isHis = RUNNING.has(state);
    let isLast = (): boolean => false;
    if (!isHis) {
      isLast = this.press();
      const { choice } = this.host.getOptions();
      await this.fetch(
        { tier: choice, sooner: false },
        { stage1Artifact: null, stage2Artifact: artifactOf(brain, choice) },
      );
    }
    const timeIsUp = (): void => {
      if (!isLast()) return;
      this.failure = new Error(REPAIR_DOWNLOAD_STOPPED);
      this.runner.fail(REPAIR_DOWNLOAD_STOPPED);
    };
    signal?.addEventListener("abort", timeIsUp, { once: true });
    try {
      await untilAborted(this.runner.whenEnded(), signal);
    } finally {
      signal?.removeEventListener("abort", timeIsUp);
    }
    if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
    const end = this.state().state;
    if (end === "error") throw this.failure ?? new Error(this.state().error ?? DOWNLOAD_PAUSED);
    if (end !== "ready" && !(await isDownloaded(brain))) throw new Error(DOWNLOAD_PAUSED);
  }

  /** For a model of his own from Hugging Face: hers waits, and a press of his ends this one. */
  async whileOwnModelIsFetched<T>(
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (RUNNING.has(this.runner.getSnapshot().state)) this.pause();
    await this.stopOwnModel();
    await this.runner.whenEnded();
    const stop = new AbortController();
    const running = run(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
    const mine = { stop, ended: running.catch(() => undefined) };
    this.ownModel = mine;
    try {
      return await running;
    } catch (error) {
      throw stop.signal.aborted ? new Error(ANOTHER_BRAIN_ASKED_FOR, { cause: error }) : error;
    } finally {
      if (this.ownModel === mine) this.ownModel = null;
    }
  }

  /** When nothing is being fetched any more, and a brain that arrived is in use. */
  async whenEnded(): Promise<ModelDownloadState> {
    await this.runner.whenEnded();
    await this.changes;
    return this.state();
  }

  /** The end of the app: what he waits for is kept, and stands paused at the next start. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.press();
    this.runner.pause();
    await this.stopOwnModel();
    await this.runner.whenEnded();
  }

  private press(): () => boolean {
    const mine = ++this.presses;
    return () => mine === this.presses && !this.disposed;
  }

  private tell(): void {
    if (!this.disposed) this.host.tell(this.state());
  }

  /** In the line of `changes`: a brain that arrives at once is still the one he asked for. */
  private async remember(wish: BrainWish): Promise<void> {
    this.wish = wish;
    const written = this.changes.then(() => this.host.keeper.write(wish));
    this.changes = written.catch(() => undefined);
    await written;
  }

  private async fetch(wish: BrainWish, input: StartTwoStageWarmupInput): Promise<void> {
    this.failure = null;
    const remembered = this.remember(wish);
    void this.runner.start(input);
    try {
      await remembered;
    } catch (error) {
      // His settings could not be written: she would not change over to it, and he is told.
      this.runner.cancel();
      throw error;
    }
  }

  private resume(): void {
    if (WAITING.has(this.runner.getSnapshot().state)) this.failure = null;
    void this.runner.resume();
  }

  private async stopOwnModel(): Promise<void> {
    this.ownModel?.stop.abort();
    await this.ownModel?.ended;
  }

  private changeOver(tier: BrainChoice): void {
    this.changes = this.changes
      .then(() => this.host.keeper.use(tier))
      .then(() => this.tell())
      .catch((error: unknown) => {
        console.error("[engine] The brain that arrived could not be put to use:", error);
      });
  }

  /** One file: room on the disk first, then what is still to come of it, then its checksum. */
  private async fetchFile(
    file: ResumableDownloadOptions,
  ): Promise<Pick<ResumableDownloadResult, "destPath" | "sizeBytes" | "sha256">> {
    try {
      return await this.fetchOrFind(file);
    } catch (error) {
      if (!file.signal?.aborted) this.failure = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }

  private async fetchOrFind(
    file: ResumableDownloadOptions,
  ): Promise<Pick<ResumableDownloadResult, "destPath" | "sizeBytes" | "sha256">> {
    const { artifact, destPath, signal } = file;
    const { sizeBytes, sha256 } = artifact;
    const done = { destPath, sizeBytes, sha256 };
    if ((await sizeOf(destPath)) >= sizeBytes * 0.98) {
      const isRight = await ensureFileMatchesPin(destPath, { sha256 }, artifact.label).then(
        () => true,
        () => false,
      );
      if (isRight) return done;
    }
    const needed = await stillToFetch(destPath, sizeBytes);
    const { modelsDir } = this.host.getOptions();
    const { availableBytes, requiredBytes } = await probeDiskSpace(modelsDir, needed);
    this.room = { freeDiskBytes: availableBytes, requiredBytes };
    if (needed > 0) await checkFreeDiskSpace(modelsDir, needed);
    signal?.throwIfAborted();
    // The two-part download takes its files from the pinned hosts only, after any redirect.
    if (this.wish?.sooner) return downloadPinnedFileWithRange(file);
    const speed = speedometer();
    await downloadModelResumable({
      url: artifact.url,
      destPath,
      expectedSizeBytes: sizeBytes,
      expectedSha256: sha256,
      signal,
      cleanupPartialOnAbort: false,
      onProgress: ({ received, total }) => {
        const totalBytes = total || sizeBytes;
        file.onProgress?.({
          receivedBytes: received,
          totalBytes,
          resumedFromBytes: 0,
          ...speed(received, totalBytes),
        });
      },
    });
    return done;
  }
}

/** The file of a brain, under the name he asked for it by. */
function artifactOf({ download, label }: ResolvedModel, choice: BrainChoice): OnboardingModelArtifact {
  if (!download) throw new Error("This brain is a file of yours, and nothing to download.");
  const { fileName, url, sizeBytes, sha256 } = download;
  return { id: String(choice), label, fileName, url, sizeBytes, sha256 };
}

/** Waits for `work`, or for `signal`. */
async function untilAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return work;
  let stop: () => void = () => undefined;
  const aborted = new Promise<void>((done) => {
    stop = done;
    signal.addEventListener("abort", stop, { once: true });
  });
  await Promise.race([work, aborted]);
  signal.removeEventListener("abort", stop);
}

/** What the pages, the daemon's socket and the command line ask of the download, in one place. */
export async function askBrainDownload(
  engine: {
    downloadState(): ModelDownloadState;
    startBackgroundDownload(choice: BrainChoice, sooner?: boolean): Promise<ModelDownloadState>;
    pauseDownload(): ModelDownloadState;
    resumeDownload(): Promise<ModelDownloadState>;
    cancelDownload(): Promise<ModelDownloadState>;
  },
  action: BrainDownloadAction,
  { tier = "auto", sooner = false }: BrainDownloadRequest = {},
): Promise<ModelDownloadState> {
  switch (action) {
    case "status":
      return engine.downloadState();
    case "download":
      if (
        tier !== "auto" &&
        !Object.hasOwn(BRAIN_MODELS, tier) &&
        findCatalogEntry(tier) === null
      ) {
        throw new Error("Choose a valid brain tier.");
      }
      return engine.startBackgroundDownload(tier, sooner);
    case "pause":
      return engine.pauseDownload();
    case "resume":
      return engine.resumeDownload();
    case "cancel":
      return engine.cancelDownload();
  }
}
