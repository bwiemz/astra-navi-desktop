import { mkdir, stat } from "node:fs/promises";
import type { Llama } from "node-llama-cpp";
import {
  computeDownloadStats,
  downloadModelResumable,
  probeDiskSpace,
  resolveResumablePartPath,
} from "../modelBundle.ts";
import { isDownloaded, resolveBrain, type BrainChoice, type ResolvedModel } from "../models.ts";
import type { DiskSpaceCheck, EngineOptions, ModelDownloadState } from "./shared.ts";

export interface DownloadManagerHost {
  getOptions(): EngineOptions;
  getLlama(): Llama | null;
  getLastTotalVramBytes(): number | null;
  setLastTotalVramBytes(value: number | null): void;
  getDlState(): ModelDownloadState;
  downloadState(): ModelDownloadState;
  emitDownloadState(next: ModelDownloadState): void;
  getBgDownloadPromise(): Promise<ModelDownloadState> | null;
  setBgDownloadPromise(promise: Promise<ModelDownloadState> | null): void;
  getBgDownloadAbort(): AbortController | null;
  setBgDownloadAbort(controller: AbortController | null): void;
  getDownloadAbort(): AbortController | null;
  getDownloadPausedByUser(): boolean;
  setDownloadPausedByUser(paused: boolean): void;
  /** Notes a start or a pause; the answer tells whether nothing else was asked for since. */
  noteDownloadAsked(): () => boolean;
  getLastDownloadChoice(): BrainChoice | undefined;
  setLastDownloadChoice(choice: BrainChoice | undefined): void;
}

export async function resolveModelForSetup(
  host: DownloadManagerHost,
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

/** Checks free disk space vs what is still to be downloaded (including 10% headroom). */
export async function checkDiskSpaceFor(
  host: DownloadManagerHost,
  choice?: BrainChoice,
): Promise<DiskSpaceCheck> {
  const options = host.getOptions();
  const target = choice ?? options.choice;
  const chosen = await resolveModelForSetup(host, target);
  const alreadyDownloaded = await isDownloaded(chosen);
  const kept = await stat(resolveResumablePartPath(chosen.path)).then(
    (part) => part.size,
    () => 0,
  );
  const needed = alreadyDownloaded ? 0 : Math.max(0, (chosen.download?.sizeBytes ?? 0) - kept);
  const disk = await probeDiskSpace(options.modelsDir, needed);
  return {
    availableBytes: disk.availableBytes,
    requiredBytes: disk.requiredBytes,
    enough: disk.enough,
    label: chosen.label,
    alreadyDownloaded,
  };
}

export function createProgressTracker(
  host: Pick<DownloadManagerHost, "getOptions" | "emitDownloadState">,
  tier: string,
  label: string,
  totalFallback: number,
  freeDiskBytes: number | null,
  requiredBytes: number,
): (progress: { received: number; total: number }) => void {
  let lastAt = Date.now();
  let lastBytes = -1;
  let lastEmitAt = 0;
  let ewmaBps = 0;
  return ({ received, total }) => {
    const effectiveTotal = total || totalFallback;
    const now = Date.now();
    if (lastBytes < 0) {
      lastBytes = received;
      lastAt = now;
    } else {
      const dt = (now - lastAt) / 1000;
      const delta = received - lastBytes;
      if (dt >= 0.15 && delta >= 0) {
        const instBps = delta / dt;
        ewmaBps = ewmaBps > 0 ? ewmaBps * 0.65 + instBps * 0.35 : instBps;
        lastBytes = received;
        lastAt = now;
      }
    }
    const stats = computeDownloadStats({
      received,
      total: effectiveTotal,
      bytesPerSec: ewmaBps,
    });
    const shouldEmit = now - lastEmitAt >= 200 || (effectiveTotal > 0 && received >= effectiveTotal);
    if (!shouldEmit) return;
    lastEmitAt = now;
    host.getOptions().onStatus({
      stage: "downloading",
      label,
      received,
      total: effectiveTotal,
      bytesPerSec: ewmaBps,
      etaSeconds: stats.etaSeconds,
      paused: false,
      freeDiskBytes,
    });
    host.emitDownloadState({
      state: effectiveTotal > 0 && received >= effectiveTotal ? "verifying" : "downloading",
      tier,
      label,
      received,
      total: effectiveTotal,
      bytesPerSec: ewmaBps,
      etaSeconds: stats.etaSeconds,
      freeDiskBytes,
      requiredBytes,
      error: null,
    });
  };
}

/**
 * Starts (or attaches to) a non-blocking resumable model download in the background so the
 * user can continue onboarding, preview voices, or inspect their 3D avatar while weights fetch.
 */
export async function startBackgroundDownload(
  host: DownloadManagerHost,
  choice?: BrainChoice,
): Promise<ModelDownloadState> {
  const options = host.getOptions();
  const target = choice ?? options.choice;
  host.setLastDownloadChoice(target);
  const running = host.getBgDownloadAbort();
  if (running && !running.signal.aborted && host.getDlState().tier === String(target)) {
    return host.downloadState();
  }
  const stillAsked = host.noteDownloadAsked();
  if (running) {
    running.abort();
    await host.getBgDownloadPromise()?.catch(() => undefined);
  }

  const chosen = await resolveModelForSetup(host, target);
  const dlSpec = chosen.download;
  const totalBytes = dlSpec?.sizeBytes ?? 0;
  const disk = await probeDiskSpace(host.getOptions().modelsDir, totalBytes);
  const isHere = await isDownloaded(chosen);
  // Paused, or asked for once more, while the old one ended and the disk was read: a second
  // download beside the one that was asked for last could not be paused.
  if (!stillAsked()) return host.downloadState();
  if (isHere) {
    const readyState: ModelDownloadState = {
      state: "ready",
      tier: String(target),
      label: chosen.label,
      received: totalBytes,
      total: totalBytes,
      bytesPerSec: 0,
      etaSeconds: 0,
      freeDiskBytes: disk.availableBytes,
      requiredBytes: 0,
      error: null,
    };
    host.emitDownloadState(readyState);
    return readyState;
  }
  if (!dlSpec) {
    const missingState: ModelDownloadState = {
      state: "error",
      tier: String(target),
      label: chosen.label,
      received: 0,
      total: 0,
      bytesPerSec: 0,
      etaSeconds: null,
      freeDiskBytes: disk.availableBytes,
      requiredBytes: disk.requiredBytes,
      error: `Custom model file does not exist: ${chosen.path}`,
    };
    host.emitDownloadState(missingState);
    return missingState;
  }

  host.setDownloadPausedByUser(false);
  const abort = new AbortController();
  host.setBgDownloadAbort(abort);
  host.emitDownloadState({
    state: "downloading",
    tier: String(target),
    label: chosen.label,
    received: 0,
    total: totalBytes,
    bytesPerSec: 0,
    etaSeconds: null,
    freeDiskBytes: disk.availableBytes,
    requiredBytes: disk.requiredBytes,
    error: null,
  });

  const tracker = createProgressTracker(
    host,
    String(target),
    chosen.label,
    totalBytes,
    disk.availableBytes,
    disk.requiredBytes,
  );

  const run = (async (): Promise<ModelDownloadState> => {
    try {
      await mkdir(host.getOptions().modelsDir, { recursive: true });
      await downloadModelResumable({
        url: dlSpec.url,
        destPath: chosen.path,
        expectedSizeBytes: totalBytes,
        expectedSha256: dlSpec.sha256,
        signal: abort.signal,
        cleanupPartialOnAbort: false,
        onProgress: tracker,
      });
      const doneState: ModelDownloadState = {
        state: "ready",
        tier: String(target),
        label: chosen.label,
        received: totalBytes,
        total: totalBytes,
        bytesPerSec: 0,
        etaSeconds: 0,
        freeDiskBytes: disk.availableBytes,
        requiredBytes: disk.requiredBytes,
        error: null,
      };
      host.emitDownloadState(doneState);
      return doneState;
    } catch (error) {
      // Stopped because she was given another brain: it waits like one he paused, and did not fail.
      const makesWay = host.getOptions().choice !== target;
      if (abort.signal.aborted && (host.getDownloadPausedByUser() || makesWay)) {
        const pausedState: ModelDownloadState = {
          ...host.getDlState(),
          state: "paused",
          bytesPerSec: 0,
          etaSeconds: null,
          error: null,
        };
        host.getOptions().onStatus({
          stage: "downloading",
          label: chosen.label,
          received: pausedState.received,
          total: pausedState.total,
          bytesPerSec: 0,
          etaSeconds: null,
          paused: true,
          freeDiskBytes: disk.availableBytes,
        });
        host.emitDownloadState(pausedState);
        return pausedState;
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      const errState: ModelDownloadState = {
        ...host.getDlState(),
        state: "error",
        bytesPerSec: 0,
        etaSeconds: null,
        error: errMsg,
      };
      host.getOptions().onStatus({
        stage: "downloading",
        label: chosen.label,
        received: errState.received,
        total: errState.total,
        bytesPerSec: 0,
        etaSeconds: null,
        paused: false,
        error: errMsg,
        freeDiskBytes: disk.availableBytes,
      });
      host.emitDownloadState(errState);
      return errState;
    } finally {
      if (host.getBgDownloadAbort() === abort) {
        host.setBgDownloadAbort(null);
        host.setBgDownloadPromise(null);
      }
    }
  })();

  host.setBgDownloadPromise(run);
  return host.downloadState();
}

/** Pauses an in-progress background or active model download while preserving `.part` bytes. */
export function pauseDownload(host: DownloadManagerHost): ModelDownloadState {
  host.noteDownloadAsked();
  const dlState = host.getDlState();
  const bgAbort = host.getBgDownloadAbort();
  const dlAbort = host.getDownloadAbort();
  if (dlState.state !== "downloading" && !bgAbort && !dlAbort) {
    return host.downloadState();
  }
  host.setDownloadPausedByUser(true);
  bgAbort?.abort();
  dlAbort?.abort();
  const pausedState: ModelDownloadState = {
    ...dlState,
    state: "paused",
    bytesPerSec: 0,
    etaSeconds: null,
    error: null,
  };
  host.emitDownloadState(pausedState);
  return pausedState;
}

/** Resumes a paused download from where `.part` stopped via HTTP Range requests. */
export async function resumeDownload(host: DownloadManagerHost): Promise<ModelDownloadState> {
  return startBackgroundDownload(host, host.getLastDownloadChoice() ?? host.getOptions().choice);
}
