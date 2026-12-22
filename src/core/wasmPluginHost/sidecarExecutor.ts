import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Writable } from "node:stream";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { PolicyContext } from "../permissions.ts";
import { isInsideDataDir } from "../transientDirs.ts";
import type { WasmPluginWsManager } from "../wasmPluginWs.ts";
import type { WasmPluginTrustTier } from "../../shared/wasmCommunityIpc.ts";
import type { WasmWasiTarget } from "../../shared/wasmPluginSandbox.ts";
import {
  isUncOrNetworkPath,
  REVOCATION_ABORT_FAILSAFE_MS,
  REVOCATION_SIGKILL_FALLBACK_MS,
  SIDECAR_HANDSHAKE_TIMEOUT_MS,
} from "./constants.ts";
import {
  type HostcallConcurrencySemaphore,
  type WasmActiveProcessRegistry,
} from "./ndjsonAndProcess.ts";
import { assertOwnStagingDir } from "./stagingAndHelpers.ts";
import type { WasmSpawnOutcome } from "./types.ts";
import { buildCleanWasmHostEnv } from "./wasmtimeProbe.ts";

export async function validateTransientAotCacheDir(options: {
  rawDir: string;
  policyContext: PolicyContext;
  encryptedStore?: EncryptedStore | null;
}): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const clean = options.rawDir.trim();
  if (!clean || !isAbsolute(clean) || clean.includes("\0") || isUncOrNetworkPath(clean)) {
    return { ok: false, reason: "AOT cache directory must be an absolute local path." };
  }
  const resolved = resolve(clean);
  const protectedDirs = new Set<string>(
    (options.policyContext.privateDirs ?? []).filter(
      (d): d is string => typeof d === "string" && d.trim().length > 1,
    ),
  );
  if (options.encryptedStore?.dataDir) {
    protectedDirs.add(options.encryptedStore.dataDir);
  }
  for (const priv of protectedDirs) {
    if (await isInsideDataDir(resolved, priv)) {
      return {
        ok: false,
        reason:
          "Refused AOT .cwasm cache directory inside sealed dataDir/privateDirs; cache must live in owner-only 0700 transient storage.",
      };
    }
  }
  try {
    let exists = false;
    try {
      await lstat(resolved);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (!exists) {
      await mkdir(resolved, { recursive: true, mode: 0o700 });
    }
    await assertOwnStagingDir(resolved);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true, dir: resolved };
}

export async function executeViaAstraWasmHostSidecar(params: {
  sidecarBinaryPath: string;
  wasmtimeBinaryPath: string;
  wasmFilePath: string;
  activeScratchDir: string;
  aotCacheDir?: string;
  platform: NodeJS.Platform;
  runId: string;
  pluginId: string;
  trustTier: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  wasiTarget: WasmWasiTarget;
  fuel: number;
  memoryBytes: number;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  invokePayload: Record<string, unknown>;
  processRegistry: WasmActiveProcessRegistry;
  hostcallSemaphore: HostcallConcurrencySemaphore;
  wsManager: WasmPluginWsManager;
  signal?: AbortSignal;
  dispatchHostFrame: (
    parsed: Record<string, unknown>,
    reply: (resp: unknown) => void,
    trackPromise: (p: Promise<void>) => void,
  ) => boolean;
}): Promise<WasmSpawnOutcome> {
  const token = randomBytes(32).toString("hex");
  const nonce = randomBytes(16).toString("hex");
  const useFd3 = process.platform !== "win32";
  const sidecarArgs: string[] = [
    "serve",
    ...(useFd3 ? ["--auth-fd", "3"] : []),
    "--wasmtime-bin",
    params.wasmtimeBinaryPath,
    ...(params.aotCacheDir ? ["--cache-dir", params.aotCacheDir] : []),
    "--protocol",
    "ndjson",
  ];
  const childEnv = buildCleanWasmHostEnv(params.platform);
  if (!useFd3) {
    childEnv["ASTRA_WASM_HOST_AUTH_TOKEN"] = token;
  }

  return new Promise<WasmSpawnOutcome>((resolveSpawn) => {
    const child = spawn(params.sidecarBinaryPath, sidecarArgs, {
      cwd: params.activeScratchDir,
      env: childEnv,
      stdio: useFd3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const childStdin = child.stdin;
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (!childStdin || !childStdout || !childStderr) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolveSpawn({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        outputExceeded: false,
        hostCallBlocked: false,
        protocolViolation: null,
        revokedReason: null,
        peakInFlightHostcalls: 0,
        finalFrame: null,
        spawnError: "Failed attaching stdio pipes to astra-wasm-host sidecar.",
      });
      return;
    }

    if (useFd3) {
      const authPipe = child.stdio[3] as Writable | null | undefined;
      if (authPipe) {
        authPipe.on("error", () => undefined);
        authPipe.end(`${token}\n`);
      }
    }

    let lineBuffer = "";
    let stderrText = "";
    let stderrBytes = 0;
    let guestStdout = "";
    let guestStderr = "";
    let guestExitCode: number | null = null;
    let timedOut = false;
    let outputExceeded = false;
    let hostCallBlocked = false;
    let protocolViolation: string | null = null;
    let revokedReason: string | null = null;
    let finalFrame: { ok?: boolean; result?: unknown; error?: string } | null = null;
    let aotCacheHit = false;
    let aotCacheKey: string | null = null;
    let authenticated = false;
    let execResolved = false;
    let settled = false;
    let exited = false;
    const exitWaiters = new Set<() => void>();
    const inFlightHostCalls = new Set<Promise<void>>();

    const notifyExited = (): void => {
      if (exited) return;
      exited = true;
      for (const w of exitWaiters) w();
      exitWaiters.clear();
    };

    const writeControl = (obj: Record<string, unknown>): void => {
      if (!settled && !exited && !childStdin.destroyed && !childStdin.writableEnded) {
        childStdin.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const terminateFast = (sig: NodeJS.Signals): void => {
      params.wsManager.closeAll();
      try {
        if (!childStdin.destroyed) childStdin.destroy();
      } catch {
        // ignore
      }
      try {
        child.kill(sig);
      } catch {
        try {
          child.kill();
        } catch {
          // already gone
        }
      }
    };

    const abortForRevocation = (reason: string): Promise<void> => {
      if (!revokedReason) revokedReason = reason;
      if (exited || settled || child.exitCode !== null || child.signalCode !== null) {
        notifyExited();
        return Promise.resolve();
      }
      return new Promise<void>((resolveAbort) => {
        let done = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
        let failsafeTimer: ReturnType<typeof setTimeout> | null = null;
        const finishAbort = (): void => {
          if (done) return;
          done = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          if (failsafeTimer) clearTimeout(failsafeTimer);
          exitWaiters.delete(finishAbort);
          resolveAbort();
        };
        exitWaiters.add(finishAbort);
        // Send authenticated sidecar abort command first for clean <100ms worker kill + stream cleanup.
        writeControl({
          kind: "abort",
          id: `abort-${params.runId}`,
          runId: params.runId,
          reason,
        });
        fallbackTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            terminateFast("SIGKILL");
          }
        }, REVOCATION_SIGKILL_FALLBACK_MS);
        failsafeTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            terminateFast("SIGKILL");
          }
          finishAbort();
        }, REVOCATION_ABORT_FAILSAFE_MS);
      });
    };

    const unregisterProcess = params.processRegistry.register({
      runId: params.runId,
      pluginId: params.pluginId,
      trustTier: params.trustTier,
      ...(params.publisherKeyId ? { publisherKeyId: params.publisherKeyId } : {}),
      ...(params.publisherFingerprintSha256
        ? { publisherFingerprintSha256: params.publisherFingerprintSha256 }
        : {}),
      ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
      startedAtMs: Date.now(),
      abort: abortForRevocation,
    });

    const finish = (
      exitCode: number | null,
      sig: NodeJS.Signals | null,
      spawnError?: string,
    ): void => {
      if (settled) return;
      settled = true;
      notifyExited();
      unregisterProcess();
      clearTimeout(handshakeTimer);
      clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      params.wsManager.closeAll();
      resolveSpawn({
        exitCode: guestExitCode ?? exitCode,
        signal: sig,
        stdout: guestStdout,
        stderr: guestStderr || stderrText,
        timedOut,
        outputExceeded,
        hostCallBlocked,
        protocolViolation,
        revokedReason,
        peakInFlightHostcalls: params.hostcallSemaphore.peakInFlight,
        finalFrame,
        aotCacheHit,
        aotCacheKey,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    const handshakeTimer = setTimeout(() => {
      if (!authenticated) {
        terminateFast("SIGKILL");
        finish(null, null, "astra-wasm-host sidecar handshake timed out.");
      }
    }, SIDECAR_HANDSHAKE_TIMEOUT_MS);

    const killTimer = setTimeout(() => {
      timedOut = true;
      writeControl({
        kind: "abort",
        id: `timeout-${params.runId}`,
        runId: params.runId,
        reason: `Plugin execution timed out after ${params.timeoutMs}ms.`,
      });
      setTimeout(() => {
        if (!exited) terminateFast("SIGKILL");
      }, 30);
    }, params.timeoutMs + 750);

    const onAbort = (): void => {
      writeControl({
        kind: "abort",
        id: `sig-${params.runId}`,
        runId: params.runId,
        reason: "Run aborted by caller AbortSignal.",
      });
      setTimeout(() => {
        if (!exited) terminateFast("SIGKILL");
      }, 25);
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const handleControlLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      const kind = msg["kind"];
      if (!authenticated) {
        if (kind === "hello_ok" && msg["ok"] === true && msg["nonce"] === nonce) {
          authenticated = true;
          clearTimeout(handshakeTimer);
          writeControl({
            kind: "exec",
            runId: params.runId,
            pluginId: params.pluginId,
            ...(params.publisherKeyId ? { publisherKeyId: params.publisherKeyId } : {}),
            wasmFilePath: params.wasmFilePath,
            wasmtimeBin: params.wasmtimeBinaryPath,
            wasiTarget: params.wasiTarget,
            fuel: params.fuel,
            memoryBytes: params.memoryBytes,
            timeoutMs: params.timeoutMs,
            maxStdoutBytes: params.maxStdoutBytes,
            maxStderrBytes: params.maxStderrBytes,
            useAotCache: Boolean(params.aotCacheDir),
            ...(params.aotCacheDir ? { cacheDir: params.aotCacheDir } : {}),
            preopens: [],
            invokePayload: params.invokePayload,
          });
          return;
        }
        const err = typeof msg["error"] === "string" ? msg["error"] : "Sidecar authentication failed.";
        terminateFast("SIGKILL");
        finish(null, null, err);
        return;
      }

      if (kind === "guest_hostcall") {
        const frame = msg["frame"];
        if (typeof frame === "object" && frame !== null && !Array.isArray(frame)) {
          params.dispatchHostFrame(
            frame as Record<string, unknown>,
            (resp) => {
              if (
                resp &&
                typeof resp === "object" &&
                (resp as { blocked?: unknown }).blocked === true
              ) {
                hostCallBlocked = true;
              }
              writeControl({ kind: "host_reply", runId: params.runId, frame: resp });
            },
            (p) => {
              inFlightHostCalls.add(p);
              void p.finally(() => inFlightHostCalls.delete(p));
            },
          );
        }
        return;
      }

      if (kind === "abort_ok") {
        writeControl({ kind: "shutdown" });
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.end();
        }
        return;
      }

      if (kind === "exec_result") {
        execResolved = true;
        if (msg["ok"] === false) {
          const errMsg =
            typeof msg["error"] === "string" ? msg["error"] : "astra-wasm-host rejected execution.";
          if (msg["blocked"] === true) {
            protocolViolation = errMsg;
            hostCallBlocked = true;
          } else {
            guestStderr = errMsg;
          }
        } else {
          guestExitCode = typeof msg["exitCode"] === "number" ? msg["exitCode"] : null;
          guestStdout = typeof msg["stdout"] === "string" ? msg["stdout"] : "";
          guestStderr = typeof msg["stderr"] === "string" ? msg["stderr"] : "";
          if (msg["timedOut"] === true) timedOut = true;
          if (msg["outputExceeded"] === true) outputExceeded = true;
          if (typeof msg["protocolViolation"] === "string" && msg["protocolViolation"]) {
            protocolViolation = msg["protocolViolation"];
            hostCallBlocked = true;
          }
          if (msg["aotCacheHit"] === true) aotCacheHit = true;
          if (typeof msg["aotCacheKey"] === "string") aotCacheKey = msg["aotCacheKey"];
          const ff = msg["finalFrame"];
          if (typeof ff === "object" && ff !== null && !Array.isArray(ff)) {
            const ffObj = ff as Record<string, unknown>;
            finalFrame = {
              ok: ffObj["ok"] === true,
              ...(ffObj["result"] !== undefined ? { result: ffObj["result"] } : {}),
              ...(typeof ffObj["error"] === "string" ? { error: ffObj["error"] } : {}),
            };
          }
        }
        writeControl({ kind: "shutdown" });
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.end();
        }
      }
    };

    childStdout.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        handleControlLine(line);
        nl = lineBuffer.indexOf("\n");
      }
    });

    childStderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= params.maxStderrBytes) return;
      const remaining = params.maxStderrBytes - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrText += slice.toString("utf8");
    });

    childStdin.on("error", () => undefined);
    child.on("exit", () => notifyExited());
    child.on("error", (err) => finish(null, null, err.message));
    child.on("close", (code, sig) => {
      notifyExited();
      if (lineBuffer.trim()) {
        handleControlLine(lineBuffer);
        lineBuffer = "";
      }
      void Promise.allSettled([...inFlightHostCalls]).finally(() => {
        if (!execResolved && !revokedReason && !timedOut && !protocolViolation && !authenticated) {
          finish(code, sig, stderrText.trim() || "astra-wasm-host exited before hello handshake.");
        } else {
          finish(code, sig);
        }
      });
    });

    // Send authenticated hello frame as the very first message (token never on argv!).
    writeControl({ kind: "hello", token, nonce });
  });
}
