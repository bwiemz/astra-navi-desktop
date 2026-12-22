import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { downloadModelResumable } from "../modelBundle.ts";
import { resolveVisionSidecarPair } from "../models.ts";
import { ensureFileMatchesPin } from "../pinnedDigest.ts";
import type { VisionSpawnArbitrationDecision } from "../resourceGovernor.ts";
import { sanitizeVisionOutput } from "./messages.ts";
import type { LlamaVisionSidecarOptions, VisionSidecarStatus } from "./types.ts";

export const DEFAULT_IDLE_UNLOAD_MS = 2 * 60_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
export const MAX_STDERR_TAIL_CHARS = 4096;
/** Compact overhead margin for a dedicated 0.8B/2B vision sidecar with 4096-token context. */
export const DEDICATED_VISION_VRAM_HEADROOM_BYTES = Math.round(0.55 * 1024 ** 3);
export const BRAIN_COPY_VRAM_HEADROOM_BYTES = Math.round(1.5 * 1024 ** 3);
export const DEFAULT_FAILURE_BACKOFF_BASE_MS = 15_000;
export const DEFAULT_FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
export const DEFAULT_KILL_TIMEOUT_MS = 2_000;

export class SidecarDisposedError extends Error {
  constructor() {
    super("Vision sidecar disposed.");
    this.name = "SidecarDisposedError";
  }
}

export function resolveVisionSidecarStatus(args: {
  opts: LlamaVisionSidecarOptions;
  backoffUntilMs: number;
  lastError: string | null;
  runningBaseUrl: string | null;
  hasChild: boolean;
  validateLoopbackUrl: (rawUrl: string) => { ok: true; url: URL } | { ok: false; reason: string };
  findBinary: (explicitPath?: string, extraDirs?: readonly string[]) => string | null;
}): VisionSidecarStatus {
  const { opts, backoffUntilMs, lastError, runningBaseUrl, hasChild, validateLoopbackUrl, findBinary } = args;
    const enabled = opts.enabled ? opts.enabled() : true;
    const pair = resolveVisionSidecarPair(
      opts.brainChoice(),
      opts.modelsDir,
      opts.totalVramBytes?.() ?? null,
    );
    const backoffActive = Date.now() < backoffUntilMs;
    const upgrade = pair.recommendedUpgrade;
    const upgradeAvailable = upgrade !== null && upgrade.missingBytes > 0;
    const upgradeLabel = upgradeAvailable ? upgrade.label : null;
    const upgradeBytes = upgradeAvailable ? upgrade.missingBytes : null;
    const downloadTotalBytes =
      pair.source === "dedicated"
        ? (pair.modelReady ? 0 : (pair.modelDownload?.sizeBytes ?? 0)) +
          (pair.mmprojReady ? 0 : (pair.mmprojDownload?.sizeBytes ?? 0))
        : pair.mmprojReady
          ? 0
          : (pair.mmprojDownload?.sizeBytes ?? null);

    const rawEndpoint = (opts.endpoint?.() ?? "").trim();
    if (rawEndpoint) {
      const check = validateLoopbackUrl(rawEndpoint);
      if (!check.ok) {
        return {
          enabled,
          available: false,
          mode: "unavailable",
          binaryPath: null,
          endpoint: null,
          modelSource: pair.source,
          modelLabel: pair.modelLabel,
          modelPath: pair.modelPath,
          modelReady: pair.modelReady,
          mmprojPath: pair.mmprojPath,
          mmprojReady: pair.mmprojReady,
          mmprojDownload: pair.mmprojDownload,
          downloadTotalBytes,
          upgradeAvailable: false,
          upgradeLabel: null,
          upgradeBytes: null,
          running: false,
          backoffActive,
          lastError: lastError,
          reason: check.reason,
        };
      }
      return {
        enabled,
        available: enabled,
        mode: "loopback-endpoint",
        binaryPath: null,
        endpoint: check.url.origin,
        modelSource: pair.source,
        modelLabel: pair.modelLabel,
        modelPath: pair.modelPath,
        modelReady: pair.modelReady,
        mmprojPath: pair.mmprojPath,
        mmprojReady: pair.mmprojReady,
        mmprojDownload: pair.mmprojDownload,
        downloadTotalBytes,
        upgradeAvailable: false,
        upgradeLabel: null,
        upgradeBytes: null,
        running: true,
        backoffActive,
        lastError: lastError,
        reason: enabled
          ? `Using loopback vision server at ${check.url.origin}.`
          : "Native vision is switched off in Settings.",
      };
    }

    const binaryPath = findBinary(opts.binaryPath?.(), opts.extraBinDirs);
    const available = enabled && binaryPath !== null && pair.ready && pair.mmprojPath !== null;
    let reason =
      pair.source === "dedicated"
        ? `Ready (${pair.modelLabel}; starts on demand alongside your brain).`
        : upgradeAvailable && upgradeLabel
          ? `Ready (using brain projector; switch to ${upgradeLabel} for faster low-VRAM screen inspection).`
          : "Ready (starts on demand when she looks at the screen).";
    if (!enabled) reason = "Switched off in Settings (using Florence-2 + OCR).";
    else if (!binaryPath) reason = "llama-server not found on PATH (falling back to Florence-2 + OCR).";
    else if (!pair.ready || !pair.mmprojPath) {
      if (pair.source === "dedicated") {
        reason = `Compact vision model (${pair.modelLabel}) not downloaded yet.`;
      } else {
        reason = pair.mmprojDownload
          ? `Vision projector (${pair.mmprojDownload.fileName}) not downloaded yet.`
          : "No matching mmproj GGUF found next to this custom model.";
      }
    } else if (backoffActive) {
      const waitSec = Math.max(1, Math.ceil((backoffUntilMs - Date.now()) / 1000));
      reason = `Temporarily cooling down after an error (${waitSec}s left; falling back to Florence-2 + OCR).`;
    }

    return {
      enabled,
      available,
      mode: available ? "managed-sidecar" : "unavailable",
      binaryPath,
      endpoint: runningBaseUrl,
      modelSource: pair.source,
      modelLabel: pair.modelLabel,
      modelPath: pair.modelPath,
      modelReady: pair.modelReady,
      mmprojPath: pair.mmprojPath,
      mmprojReady: pair.mmprojReady,
      mmprojDownload: pair.mmprojDownload,
      downloadTotalBytes: downloadTotalBytes && downloadTotalBytes > 0 ? downloadTotalBytes : null,
      upgradeAvailable,
      upgradeLabel,
      upgradeBytes,
      running: hasChild && runningBaseUrl !== null,
      backoffActive,
      lastError: lastError,
      reason,
    };
}

export async function downloadVisionWeights(
  opts: LlamaVisionSidecarOptions,
  onProgress?: (progress: { received: number; total: number }) => void,
  signal?: AbortSignal,
): Promise<
  | { ok: true; path: string; resetBackoff: boolean; disposeBeforeReset: boolean }
  | { ok: false; reason: string }
> {
    const pair = resolveVisionSidecarPair(
      opts.brainChoice(),
      opts.modelsDir,
      opts.totalVramBytes?.() ?? null,
    );
    // If the user is currently on a legacy brain projector, clicking Download migrates them
    // cleanly to the dedicated compact vision pair.
    if (pair.source === "brain" && pair.recommendedUpgrade) {
      const up = pair.recommendedUpgrade;
      const needModel = !up.modelReady;
      const needMmproj = !up.mmprojReady;
      const modelTotal = needModel ? up.modelDownload.sizeBytes : 0;
      const mmprojTotal = needMmproj ? up.mmprojDownload.sizeBytes : 0;
      const combinedTotal = modelTotal + mmprojTotal;

      if (needModel) {
        await mkdir(dirname(up.modelPath), { recursive: true });
        await downloadModelResumable({
          url: up.modelDownload.url,
          destPath: up.modelPath,
          expectedSizeBytes: up.modelDownload.sizeBytes,
          expectedSha256: up.modelDownload.sha256,
          signal,
          onProgress: onProgress
            ? (p) => onProgress({ received: p.received, total: combinedTotal || p.total })
            : undefined,
        });
      }
      if (needMmproj) {
        await mkdir(dirname(up.mmprojPath), { recursive: true });
        await downloadModelResumable({
          url: up.mmprojDownload.url,
          destPath: up.mmprojPath,
          expectedSizeBytes: up.mmprojDownload.sizeBytes,
          expectedSha256: up.mmprojDownload.sha256,
          signal,
          onProgress: onProgress
            ? (p) =>
                onProgress({
                  received: modelTotal + p.received,
                  total: combinedTotal || p.total,
                })
            : undefined,
        });
      }
      return { ok: true, path: up.mmprojPath, resetBackoff: true, disposeBeforeReset: true };
    }
    if (pair.ready && pair.mmprojPath) {
      return { ok: true, path: pair.mmprojPath, resetBackoff: true, disposeBeforeReset: false };
    }
    if (!pair.mmprojDownload || !pair.mmprojPath) {
      return {
        ok: false,
        reason: "No official vision model download is listed for this configuration.",
      };
    }

    const needModel = pair.source === "dedicated" && !pair.modelReady && pair.modelDownload !== null;
    const needMmproj = !pair.mmprojReady;
    const modelTotal = needModel ? (pair.modelDownload?.sizeBytes ?? 0) : 0;
    const mmprojTotal = needMmproj ? pair.mmprojDownload.sizeBytes : 0;
    const combinedTotal = modelTotal + mmprojTotal;

    if (needModel && pair.modelDownload) {
      await mkdir(dirname(pair.modelPath), { recursive: true });
      await downloadModelResumable({
        url: pair.modelDownload.url,
        destPath: pair.modelPath,
        expectedSizeBytes: pair.modelDownload.sizeBytes,
        expectedSha256: pair.modelDownload.sha256,
        signal,
        onProgress: onProgress
          ? (p) => onProgress({ received: p.received, total: combinedTotal || p.total })
          : undefined,
      });
    }
    if (needMmproj) {
      await mkdir(dirname(pair.mmprojPath), { recursive: true });
      await downloadModelResumable({
        url: pair.mmprojDownload.url,
        destPath: pair.mmprojPath,
        expectedSizeBytes: pair.mmprojDownload.sizeBytes,
        expectedSha256: pair.mmprojDownload.sha256,
        signal,
        onProgress: onProgress
          ? (p) =>
              onProgress({
                received: modelTotal + p.received,
                total: combinedTotal || p.total,
              })
          : undefined,
      });
    }
    return { ok: true, path: pair.mmprojPath, resetBackoff: true, disposeBeforeReset: false };
}

export async function ensureSidecarPinnedFiles(
  opts: LlamaVisionSidecarOptions,
  modelPath: string,
  mmprojPath: string,
): Promise<void> {
    const pair = resolveVisionSidecarPair(
      opts.brainChoice(),
      opts.modelsDir,
      opts.totalVramBytes?.() ?? null,
    );
    if (pair.modelPath === modelPath && pair.modelSha256) {
      await ensureFileMatchesPin(modelPath, { sha256: pair.modelSha256 }, pair.modelLabel);
    }
    const mmprojPin = pair.mmprojPath === mmprojPath ? pair.mmprojDownload?.sha256 : undefined;
    if (mmprojPin) {
      const label = `Vision projector ${pair.mmprojDownload?.fileName ?? ""}`.trim();
      await ensureFileMatchesPin(mmprojPath, { sha256: mmprojPin }, label);
    }
}

export async function chooseSidecarGpuLayers(
  opts: LlamaVisionSidecarOptions,
  modelPath: string,
  mmprojPath: string,
  source: "dedicated" | "brain",
): Promise<{ gpuLayers: "0" | "99"; arbitration?: VisionSpawnArbitrationDecision }> {
    const gpuBusy = opts.gpuBusy?.() === true;
    const localModelLoaded = opts.localModelLoaded?.() === true;

    let fileBytes = 0;
    let statOk = true;
    try {
      fileBytes = statSync(modelPath).size + statSync(mmprojPath).size;
    } catch {
      statOk = false;
    }
    const headroomBytes =
      source === "dedicated"
        ? DEDICATED_VISION_VRAM_HEADROOM_BYTES
        : BRAIN_COPY_VRAM_HEADROOM_BYTES;
    const requiredBytes = fileBytes + headroomBytes;

    if (opts.resourceGovernor) {
      if (!statOk && localModelLoaded) return { gpuLayers: "0" };
      const freeVram = (await opts.freeVramBytes?.().catch(() => null)) ?? null;
      const decision = await opts.resourceGovernor.arbitrateVisionSpawn({
        modelPath,
        mmprojPath,
        source,
        estimatedVramBytes: requiredBytes,
        estimatedRamBytes: requiredBytes,
        freeVramBytes: freeVram,
        localModelLoaded,
        gpuBusy,
      });
      return { gpuLayers: decision.gpuLayers, arbitration: decision };
    }

    if (gpuBusy) return { gpuLayers: "0" };
    if (localModelLoaded) {
      // Main local node-llama-cpp model is still loaded in VRAM (e.g. mid-turn look_at_screen).
      // A dedicated 0.8B/2B vision model needs much less headroom (~0.45 GiB) and fits on GPU
      // beside the brain on most cards; a full brain copy requires full headroom or drops to CPU.
      const freeVram = (await opts.freeVramBytes?.().catch(() => null)) ?? null;
      if (freeVram === null || !statOk) return { gpuLayers: "0" };
      return { gpuLayers: freeVram >= requiredBytes ? "99" : "0" };
    }
    return { gpuLayers: "99" };
}

export async function waitForSidecarHealth(
  fetchImpl: typeof fetch,
  startupTimeoutMs: number,
  baseUrl: string,
  apiKey: string | null,
  getSpawnError: () => Error | null,
  getStderrTail: () => string,
  isActiveChild: () => boolean,
  isDisposed: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
    const deadline = Date.now() + (startupTimeoutMs);
    const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    while (Date.now() < deadline) {
      if (isDisposed()) throw new SidecarDisposedError();
      if (signal?.aborted) throw new Error("Vision sidecar startup aborted.");
      const spawnErr = getSpawnError();
      if (spawnErr) {
        throw new Error(`Failed to spawn llama-server: ${spawnErr.message}`);
      }
      if (!isActiveChild()) {
        if (isDisposed()) throw new SidecarDisposedError();
        const tail = sanitizeVisionOutput(getStderrTail()).slice(-300);
        throw new Error(
          `llama-server exited before becoming ready.${tail ? ` (${tail})` : ""}`,
        );
      }
      try {
        const res = await fetchImpl(`${baseUrl}/health`, {
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(1500),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) {
          if (isDisposed()) throw new SidecarDisposedError();
          return;
        }
      } catch (err) {
        if (err instanceof SidecarDisposedError) throw err;
        // Still booting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (isDisposed()) throw new SidecarDisposedError();
    throw new Error("Timed out waiting for local llama-server vision sidecar.");
}

export function terminateSidecarChild(child: ChildProcess, killTimeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const timeoutMs = Math.max(100, killTimeoutMs);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(escalateTimer);
        clearTimeout(hardTimer);
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);

      const escalateTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            done();
          }
        }
      }, timeoutMs);
      escalateTimer.unref?.();

      const hardTimer = setTimeout(done, killTimeoutMs + 1000);
      hardTimer.unref?.();

      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
}
