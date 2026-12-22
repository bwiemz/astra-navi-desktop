import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { isAbsolute, posix } from "node:path";
import type { PluginNetBrokerEvent, PluginNetDestination } from "../pluginNetBroker.ts";
import type { PluginPermissionScope } from "../pluginSdk.ts";
import {
  getPluginWasiTarget,
  inspectWasmBinary,
} from "../pluginWasmMeta.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  verifyProofCarryingWasiPlugin,
} from "../proofCarryingWasi.ts";
import { tidyPrivateRuntimeDir } from "../ramDir.ts";
import { isInside } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { WasmPluginKvStore, type HostKvFrameRequest } from "../wasmPluginKv.ts";
import { WasmPluginVfs, type HostVfsFrameRequest, type WasmVfsMount } from "../wasmPluginVfs.ts";
import { WasmPluginWsManager, type HostWsFrameRequest, type WasmHostWsPolicy } from "../wasmPluginWs.ts";
import {
  getRecordedAstraWasmHostBinaryDigest,
  getRecordedWasmtimeBinaryDigest,
  locateAstraWasmHost,
  verifyAstraWasmHostBinaryPreSpawn,
  verifyWasmtimeBinaryPreSpawn,
} from "../wasmtimeLocator.ts";
import type { WasmPluginTrustTier } from "../../shared/wasmCommunityIpc.ts";
import {
  ASTRA_WASM_PROTOCOL_VERSION,
  MIN_WASMTIME_WASI02_MAJOR,
  MIN_WASMTIME_WASI03_MAJOR,
  type WasmWasiTarget,
} from "../../shared/wasmPluginSandbox.ts";
import {
  computeClampedWasmMemoryBytes,
  DEFAULT_WASM_MAX_STDERR_BYTES,
  DEFAULT_WASM_MAX_STDOUT_BYTES,
  describeWasmLimitTrap,
  isUncOrNetworkPath,
  MAX_IN_FLIGHT_HOSTCALLS,
  MAX_QUEUED_HOSTCALLS,
  MAX_WASM_FUEL,
  MAX_WASM_TIMEOUT_MS,
  MIN_WASM_FUEL,
  MIN_WASM_MEMORY_BYTES,
  scrubUnknown,
} from "./constants.ts";
import { runDirectWasmtimeProcess } from "./directProcessRunner.ts";
import {
  executeMediatedWasmEmbed,
  executeMediatedWasmHttpImpl,
  validateWasmPreopenRootImpl,
} from "./hostMediation.ts";
import {
  defaultWasmActiveProcessRegistry,
  HostcallConcurrencySemaphore,
} from "./ndjsonAndProcess.ts";
import {
  executeViaAstraWasmHostSidecar,
  validateTransientAotCacheDir,
} from "./sidecarExecutor.ts";
import {
  blockedOutcome,
  resolveChecksumManifestDigest,
  stageWasmInTransientScratch,
} from "./stagingAndHelpers.ts";
import type {
  HostEmbedFrameRequest,
  HostHttpFrameRequest,
  PreparedWasmStaging,
  WasmHostEmbedPolicy,
  WasmHostHttpPolicy,
  WasmHostSidecarInfo,
  WasmPluginExecuteOptions,
  WasmPluginExecutionOutcome,
  WasmPreopenMount,
  WasmSpawnOutcome,
} from "./types.ts";
import { buildWasmtimeRunArgsImpl, probeWasmtimeImpl } from "./wasmtimeProbe.ts";

export async function executeWasmPluginImpl(
  options: WasmPluginExecuteOptions,
): Promise<WasmPluginExecutionOutcome> {
  const netEvents: PluginNetBrokerEvent[] = [];

  if (options.signal?.aborted) {
    const raw: unknown = options.signal.reason;
    const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
    const reason = `Stopped: ${why || "the run was aborted."}`;
    return {
      ok: false,
      blocked: false,
      timedOut: false,
      cancelled: true,
      isolated: false,
      sandboxBackend: "none",
      reason,
      error: reason,
      netEvents,
    };
  }

  const binCheck = inspectWasmBinary(options.entryBytes);
  if (!binCheck.ok) {
    return blockedOutcome(binCheck.reason, netEvents);
  }

  const wasiTarget: WasmWasiTarget = options.wasiTarget ?? getPluginWasiTarget(options.manifest);

  const trustTier: WasmPluginTrustTier = options.trustTier ?? "first-party";
  const envProofFormat = options.manifest.verificationEnvelope?.proofFormat;
  const requestsProofCarrying =
    trustTier === PROOF_CARRYING_WASI_TRUST_TIER ||
    options.manifest.verificationEnvelope?.requestedTrustTier === PROOF_CARRYING_WASI_TRUST_TIER ||
    envProofFormat === "verus-quint-pcc-v1" ||
    envProofFormat === "dafny-quint-pcc-v1";

  if (requestsProofCarrying) {
    if (wasiTarget !== "wasi-0.3") {
      return blockedOutcome(
        `Refused "${options.manifest.id}": verified-proof-carrying tier strictly requires WASI 0.3 (got "${wasiTarget}").`,
        netEvents,
      );
    }
    const pccCheck = await verifyProofCarryingWasiPlugin({
      manifest: options.manifest,
      ...(options.manifestBytes ? { manifestBytes: options.manifestBytes } : {}),
      pluginSignature: options.pluginSignature,
      wasmBytes: options.entryBytes,
      ...(options.pluginTrustedPublicKeysPem
        ? { trustedPluginPublicKeysPem: options.pluginTrustedPublicKeysPem }
        : {}),
      proofBundle: options.proofCarryingBundle,
      trustedProofAuthorityPublicKeysPem: options.proofAuthorityPublicKeysPem ?? [],
      ...(options.revokedProofCertIds ? { revokedProofCertIds: options.revokedProofCertIds } : {}),
      ...(options.revokedProofAuthorityFingerprints
        ? { revokedProofAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
        : {}),
      ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
      ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
      ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
      evalContext: options.policyContext,
    });
    if (!pccCheck.ok) {
      return blockedOutcome(`[${pccCheck.code}] ${pccCheck.reason}`, netEvents);
    }
  }

  const probe = options.probeWasmtime
    ? await options.probeWasmtime()
    : await probeWasmtimeImpl({
        platform: options.platform,
        ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
        ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
        ...(options.expectedWasmtimeSha256
          ? { expectedSha256: options.expectedWasmtimeSha256 }
          : {}),
        ...(options.wasmtimeChecksumManifest
          ? { checksumManifest: options.wasmtimeChecksumManifest }
          : {}),
      });
  const targetReady =
    wasiTarget === "wasi-0.3"
      ? probe.available && probe.wasi03Supported
      : probe.available && (probe.wasi02Supported ?? probe.wasi03Supported);
  if (!targetReady || !probe.binaryPath) {
    return blockedOutcome(
      probe.reason ??
        `Wasmtime ${wasiTarget === "wasi-0.3" ? MIN_WASMTIME_WASI03_MAJOR : MIN_WASMTIME_WASI02_MAJOR}+ (${wasiTarget}) is unavailable; refusing unsandboxed WebAssembly execution.`,
      netEvents,
    );
  }

  const isDevUnsigned = trustTier === "dev-unsigned";
  // Defense-in-depth runtime hard-lock for unsigned local dev `.wasm` quarantine:
  // unconditionally disable write_workspace, host_http, host_ws, network, allowed destinations, and secrets/settings.
  const effectiveDeclaresNetwork = isDevUnsigned ? false : options.declaresNetwork;
  const effectiveAllowPublicWeb = isDevUnsigned ? false : options.allowPublicWeb;
  const effectiveDestinations: readonly PluginNetDestination[] = isDevUnsigned
    ? []
    : options.destinations;
  const effectiveHoldRemote = isDevUnsigned ? null : options.holdRemote;
  const effectiveSettings: Readonly<Record<string, unknown>> = isDevUnsigned
    ? {}
    : { ...options.settings };

  const perms = new Set<PluginPermissionScope>(options.manifest.permissions);
  const allowReadWs = perms.has("read_workspace") || perms.has("write_workspace");
  const allowWriteWs = !isDevUnsigned && perms.has("write_workspace");
  const allowEmbed = perms.has("embed") && options.allowLocalEmbed !== false;
  const allowKv = perms.has("kv") && options.allowKv !== false;

  // R-2 WASM RAM Cap: strictly clamp to min(manifestCap, governorBudget) and track slot cleanly.
  const ramClamp = computeClampedWasmMemoryBytes({
    requestedMemoryMb: options.memoryMb,
    manifestMaxMemoryMb: options.manifest.wasmMaxMemoryMb,
    explicitMaxMemoryBytes: options.wasmMaxMemoryBytes,
    resourceGovernor: options.resourceGovernor,
  });
  if (!ramClamp.ok) {
    return blockedOutcome(ramClamp.reason, netEvents);
  }
  let effectiveMemoryBytes = ramClamp.memoryBytes;
  let acquiredGovernorSlotId: string | null = null;

  const governor = options.resourceGovernor ?? null;
  if (governor) {
    const slotId = `wasm:${options.manifest.id}:${randomBytes(6).toString("hex")}`;
    let alloc = await governor.requestAllocation({
      id: slotId,
      kind: "wasm",
      label: `WASM Plugin (${options.manifest.id})`,
      vramBytes: 0,
      ramBytes: effectiveMemoryBytes,
      priority: 30,
      evictable: false,
    });
    if (!alloc.granted) {
      const remainingHeadroom = Math.max(
        0,
        alloc.cpuRamCapBytes - Math.max(0, alloc.projectedRamBytes - effectiveMemoryBytes),
      );
      if (remainingHeadroom >= MIN_WASM_MEMORY_BYTES && remainingHeadroom < effectiveMemoryBytes) {
        effectiveMemoryBytes = remainingHeadroom;
        alloc = await governor.requestAllocation({
          id: slotId,
          kind: "wasm",
          label: `WASM Plugin (${options.manifest.id})`,
          vramBytes: 0,
          ramBytes: effectiveMemoryBytes,
          priority: 30,
          evictable: false,
        });
      }
      if (!alloc.granted) {
        return blockedOutcome(alloc.reason, netEvents);
      }
    }
    acquiredGovernorSlotId = slotId;
  }

  let staged: PreparedWasmStaging | null = null;
  const wsPolicy: WasmHostWsPolicy = {
    declaresNetwork: effectiveDeclaresNetwork,
    destinations: effectiveDestinations,
    allowPublicWeb: effectiveAllowPublicWeb,
    holdRemote: effectiveHoldRemote,
    reservedLoopbackPorts: options.reservedLoopbackPorts,
    resolveHost: options.resolveHost,
    events: netEvents,
  };
  const wsManager = new WasmPluginWsManager(wsPolicy, options.signal);

  try {
    try {
      staged = await stageWasmInTransientScratch({
        entryBytes: options.entryBytes,
        transientDirs: options.transientDirs,
        transientScratchDir: options.transientScratchDir,
        policyContext: options.policyContext,
        encryptedStore: options.encryptedStore,
        workspaceDir: options.workspaceDir,
      });
    } catch (err) {
      return blockedOutcome(
        err instanceof Error ? err.message : String(err),
        netEvents,
      );
    }

    const wasmFilePath = staged.wasmFilePath;
    // ZERO raw `--dir` preopens for BOTH read_workspace AND write_workspace!
    // Every workspace & extra root mount is strictly mediated through WasmPluginVfs.
    const preopens: WasmPreopenMount[] = [];
    const vfsMounts: WasmVfsMount[] = [];
    const guestMounts: Array<{ guestPath: string; readOnly: boolean; kind: string; transport: "vfs" }> = [];
    let workspaceGuestPath: string | null = null;

    if (allowReadWs) {
      let realWorkspace: string | null = null;
      if (options.workspaceDir && existsSync(options.workspaceDir)) {
        const checked = await validateWasmPreopenRootImpl(
          options.workspaceDir,
          options.policyContext,
          options.exclusionPolicy,
        );
        if (!checked.ok) {
          return blockedOutcome(checked.reason, netEvents);
        }
        realWorkspace = checked.realPath;
        workspaceGuestPath = "/workspace";
        vfsMounts.push({
          guestPath: workspaceGuestPath,
          realPath: realWorkspace,
          kind: "workspace",
          writable: allowWriteWs,
        });
        guestMounts.push({
          guestPath: workspaceGuestPath,
          readOnly: !allowWriteWs,
          kind: "workspace",
          transport: "vfs",
        });
      }

      const extraSpecs: Array<{ raw: string; writable: boolean; kind: string }> = [
        ...(options.approvedTelemetryDirs ?? []).map((raw) => ({
          raw,
          writable: false,
          kind: "telemetry",
        })),
        ...(options.approvedRoots ?? []).map((raw) => ({
          raw,
          writable: false,
          kind: "vault",
        })),
        ...(options.approvedRenderRoots ?? []).map((raw) => ({
          raw,
          writable: allowWriteWs,
          kind: "render",
        })),
      ];

      const seenReal = new Set<string>(realWorkspace ? [realWorkspace] : []);
      let extraIndex = 0;
      for (const spec of extraSpecs) {
        if (!spec.raw.trim()) continue;
        const checked = await validateWasmPreopenRootImpl(
          spec.raw,
          options.policyContext,
          options.exclusionPolicy,
        );
        if (!checked.ok) {
          return blockedOutcome(checked.reason, netEvents);
        }
        if (seenReal.has(checked.realPath)) continue;
        if (realWorkspace && isInside(checked.realPath, realWorkspace)) continue;
        seenReal.add(checked.realPath);

        extraIndex += 1;
        const guestPath = posix.join("/roots", String(extraIndex));
        vfsMounts.push({
          guestPath,
          realPath: checked.realPath,
          kind: spec.kind,
          writable: spec.writable,
        });
        guestMounts.push({
          guestPath,
          readOnly: !spec.writable,
          kind: spec.kind,
          transport: "vfs",
        });
      }
    }

    const vfs = new WasmPluginVfs({
      enabled: allowReadWs,
      allowWrite: allowWriteWs,
      trustTier,
      mounts: vfsMounts,
      policyContext: options.policyContext,
      exclusionPolicy: options.exclusionPolicy,
      platform: options.platform,
      ...(options.vfsMaxWriteBytesPerRun !== undefined
        ? { maxWriteBytesPerRun: options.vfsMaxWriteBytesPerRun }
        : {}),
      ...(options.vfsMaxWriteFileBytes !== undefined
        ? { maxWriteFileBytes: options.vfsMaxWriteFileBytes }
        : {}),
    });
    const kvStore = new WasmPluginKvStore({
      pluginId: options.manifest.id,
      enabled: allowKv,
      encryptedStore: options.encryptedStore ?? null,
    });
    const embedPolicy: WasmHostEmbedPolicy = {
      allowEmbed,
      embedder: options.embedder ?? null,
    };
    const embedState = { count: 0 };

    const effectiveMemoryMb = Math.max(1, Math.round(effectiveMemoryBytes / (1024 * 1024)));
    const fuel = Math.max(MIN_WASM_FUEL, Math.min(MAX_WASM_FUEL, Math.trunc(options.fuel)));
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_WASM_TIMEOUT_MS, Math.trunc(options.timeoutMs)),
    );
    const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_WASM_MAX_STDOUT_BYTES;
    const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_WASM_MAX_STDERR_BYTES;

    const wasmtimeArgs = buildWasmtimeRunArgsImpl({
      wasmFilePath,
      preopens,
      fuel,
      memoryBytes: effectiveMemoryBytes,
      timeoutMs,
      wasiTarget,
      ...(typeof probe.majorVersion === "number"
        ? { wasmtimeMajorVersion: probe.majorVersion }
        : {}),
    });

    const invokePayload = {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "invoke",
      action: options.action,
      input: options.input,
      context: {
        action: options.action,
        ...(workspaceGuestPath ? { workspaceDir: workspaceGuestPath } : {}),
        guestMounts,
        settings: effectiveSettings,
        capabilities: {
          fsRead: allowReadWs,
          fsWrite: allowWriteWs,
          vfsRead: allowReadWs,
          vfsWrite: allowWriteWs,
          network: effectiveDeclaresNetwork,
          publicWeb: effectiveAllowPublicWeb,
          ws: effectiveDeclaresNetwork,
          embed: allowEmbed,
          kv: allowKv,
          trustTier,
          wasiTarget,
          memoryCapBytes: effectiveMemoryBytes,
          allowedDestinations: effectiveDestinations.map((d) =>
            `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`,
          ),
          workspaceGuestPath,
        },
      },
    };

    const httpPolicy: WasmHostHttpPolicy = {
      declaresNetwork: effectiveDeclaresNetwork,
      destinations: effectiveDestinations,
      allowPublicWeb: effectiveAllowPublicWeb,
      holdRemote: effectiveHoldRemote,
      reservedLoopbackPorts: options.reservedLoopbackPorts,
      resolveHost: options.resolveHost,
      events: netEvents,
    };
    const httpState = { count: 0 };

    const wasmtimeBinaryPath = probe.binaryPath;
    const pinnedPreSpawnSha =
      options.expectedWasmtimeSha256 ??
      resolveChecksumManifestDigest(
        options.wasmtimeChecksumManifest,
        probe.version,
        process.platform,
        process.arch,
      ) ??
      getRecordedWasmtimeBinaryDigest(wasmtimeBinaryPath);
    if (pinnedPreSpawnSha !== null) {
      const preSpawnIntegrity = await verifyWasmtimeBinaryPreSpawn(wasmtimeBinaryPath, {
        expectedSha256: pinnedPreSpawnSha,
        platform: process.platform,
      });
      if (!preSpawnIntegrity.ok) {
        return blockedOutcome(
          preSpawnIntegrity.reason ?? "Wasmtime binary failed pre-spawn SHA-256 verification.",
          netEvents,
        );
      }
    } else {
      if (
        !wasmtimeBinaryPath ||
        !isAbsolute(wasmtimeBinaryPath) ||
        wasmtimeBinaryPath.includes("\0") ||
        isUncOrNetworkPath(wasmtimeBinaryPath)
      ) {
        return blockedOutcome(
          `Refused unsafe or non-absolute Wasmtime binary path "${withoutSecrets(String(wasmtimeBinaryPath))}".`,
          netEvents,
        );
      }
      const binStat = await stat(wasmtimeBinaryPath).catch(() => null);
      if (!binStat || !binStat.isFile()) {
        return blockedOutcome(
          `Wasmtime binary at "${withoutSecrets(wasmtimeBinaryPath)}" is unavailable before spawn.`,
          netEvents,
        );
      }
    }

    const activeScratchDir = staged.runDir;
    const processRegistry = options.activeProcessRegistry ?? defaultWasmActiveProcessRegistry;
    const runId = `wasm-run-${randomBytes(8).toString("hex")}`;
    const hostcallSemaphore = new HostcallConcurrencySemaphore(
      MAX_IN_FLIGHT_HOSTCALLS,
      MAX_QUEUED_HOSTCALLS,
    );

    // Optional Phase 5 `P5-5` lean Rust `astra-wasm-host` sidecar discovery + verification.
    // Explicit `astraWasmHostBin` / `ASTRA_NAVI_WASM_HOST_BIN` fails closed if missing/tampered;
    // otherwise prefers the sidecar when available and falls back seamlessly to direct `wasmtime` CLI.
    let validatedAotCacheDir: string | undefined;
    if (options.aotCacheDir?.trim()) {
      const checkedCache = await validateTransientAotCacheDir({
        rawDir: options.aotCacheDir,
        policyContext: options.policyContext,
        encryptedStore: options.encryptedStore,
      });
      if (!checkedCache.ok) {
        return blockedOutcome(checkedCache.reason, netEvents);
      }
      validatedAotCacheDir = checkedCache.dir;
    }

    const explicitSidecarConfigured = Boolean(
      options.astraWasmHostBin?.trim() || process.env["ASTRA_NAVI_WASM_HOST_BIN"]?.trim(),
    );
    let activeSidecar: { binaryPath: string; version: string | null } | null = null;
    if (options.preferSidecar !== false) {
      const sidecarProbe = options.probeAstraWasmHost
        ? await options.probeAstraWasmHost()
        : await locateAstraWasmHost({
            platform: options.platform,
            ...(options.astraWasmHostBin ? { explicitPath: options.astraWasmHostBin } : {}),
            ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
            ...(options.expectedAstraWasmHostSha256
              ? { expectedSha256: options.expectedAstraWasmHostSha256 }
              : {}),
            ...(options.astraWasmHostChecksumManifest
              ? { checksumManifest: options.astraWasmHostChecksumManifest }
              : {}),
            requireTarget: wasiTarget,
          });

      if (sidecarProbe.ok && sidecarProbe.binaryPath) {
        const pinnedSidecarSha =
          options.expectedAstraWasmHostSha256 ??
          resolveChecksumManifestDigest(
            options.astraWasmHostChecksumManifest,
            sidecarProbe.version,
            process.platform,
            process.arch,
          ) ??
          getRecordedAstraWasmHostBinaryDigest(sidecarProbe.binaryPath);
        const sidecarIntegrity = await verifyAstraWasmHostBinaryPreSpawn(sidecarProbe.binaryPath, {
          ...(pinnedSidecarSha ? { expectedSha256: pinnedSidecarSha } : {}),
          platform: process.platform,
        });
        if (!sidecarIntegrity.ok) {
          if (explicitSidecarConfigured || pinnedSidecarSha !== null) {
            return blockedOutcome(
              sidecarIntegrity.reason ??
                "astra-wasm-host sidecar failed pre-spawn SHA-256 verification.",
              netEvents,
            );
          }
        } else {
          activeSidecar = {
            binaryPath: sidecarProbe.binaryPath,
            version: sidecarProbe.version,
          };
        }
      } else if (explicitSidecarConfigured) {
        return blockedOutcome(
          sidecarProbe.reason ?? "Configured astra-wasm-host sidecar binary is unavailable.",
          netEvents,
        );
      }
    }

    const dispatchGuestHostFrame = (
      parsed: Record<string, unknown>,
      writeHostResponse: (resp: unknown) => void,
      trackPromise: (p: Promise<void>) => void,
      isCancelled: () => boolean,
    ): boolean => {
      const dispatchWork = (
        work: () => Promise<unknown>,
        fallbackResultKind: string,
        fallbackId: string,
      ): void => {
        const p = hostcallSemaphore
          .run(async () => {
            if (isCancelled() || options.signal?.aborted) {
              return null;
            }
            return work();
          })
          .then((resp) => {
            if (resp !== null) writeHostResponse(resp);
          })
          .catch((err) => {
            writeHostResponse({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: fallbackResultKind,
              id: fallbackId,
              ok: false,
              blocked: true,
              error: withoutSecrets(err instanceof Error ? err.message : String(err)),
            });
          });
        trackPromise(p);
      };

      const kind = parsed["kind"];
      if (kind === "host_http") {
        const reqFrame = parsed as unknown as HostHttpFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "req";
        if (isDevUnsigned) {
          netEvents.push({
            host: "denied",
            port: 0,
            allowed: false,
            reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
          });
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_http_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            }),
            "host_http_result",
            id,
          );
          return true;
        }
        dispatchWork(
          () => executeMediatedWasmHttpImpl(reqFrame, httpPolicy, httpState, options.signal),
          "host_http_result",
          id,
        );
        return true;
      }
      if (
        kind === "host_vfs_read" ||
        kind === "host_vfs_list" ||
        kind === "host_vfs_stat" ||
        kind === "host_vfs_write" ||
        kind === "host_vfs_mkdir" ||
        kind === "host_vfs_rename"
      ) {
        const reqFrame = parsed as unknown as HostVfsFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "vfs";
        if (
          isDevUnsigned &&
          (kind === "host_vfs_write" || kind === "host_vfs_mkdir" || kind === "host_vfs_rename")
        ) {
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_vfs_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks workspace writes; only read-only VFS is permitted.",
            }),
            "host_vfs_result",
            id,
          );
          return true;
        }
        dispatchWork(() => vfs.dispatch(reqFrame), "host_vfs_result", id);
        return true;
      }
      if (kind === "host_embed") {
        const reqFrame = parsed as unknown as HostEmbedFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "embed";
        dispatchWork(
          () => executeMediatedWasmEmbed(reqFrame, embedPolicy, embedState),
          "host_embed_result",
          id,
        );
        return true;
      }
      if (
        kind === "host_kv_get" ||
        kind === "host_kv_set" ||
        kind === "host_kv_delete" ||
        kind === "host_kv_list"
      ) {
        const reqFrame = parsed as unknown as HostKvFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "kv";
        dispatchWork(() => kvStore.dispatch(reqFrame), "host_kv_result", id);
        return true;
      }
      if (
        kind === "host_ws_open" ||
        kind === "host_ws_send" ||
        kind === "host_ws_recv" ||
        kind === "host_ws_close" ||
        kind === "host_ws_exchange"
      ) {
        const reqFrame = parsed as unknown as HostWsFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "ws";
        if (isDevUnsigned) {
          netEvents.push({
            host: "denied",
            port: 0,
            allowed: false,
            reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
          });
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_ws_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            }),
            "host_ws_result",
            id,
          );
          return true;
        }
        dispatchWork(() => wsManager.dispatch(reqFrame), "host_ws_result", id);
        return true;
      }
      return false;
    };

    const spawnOutcome: WasmSpawnOutcome = activeSidecar
      ? await executeViaAstraWasmHostSidecar({
          sidecarBinaryPath: activeSidecar.binaryPath,
          wasmtimeBinaryPath,
          wasmFilePath,
          activeScratchDir,
          ...(validatedAotCacheDir ? { aotCacheDir: validatedAotCacheDir } : {}),
          platform: options.platform,
          runId,
          pluginId: options.manifest.id,
          trustTier,
          ...(options.publisherKeyId ? { publisherKeyId: options.publisherKeyId } : {}),
          ...(options.publisherFingerprintSha256
            ? { publisherFingerprintSha256: options.publisherFingerprintSha256 }
            : {}),
          wasiTarget,
          fuel,
          memoryBytes: effectiveMemoryBytes,
          timeoutMs,
          maxStdoutBytes,
          maxStderrBytes,
          invokePayload,
          processRegistry,
          hostcallSemaphore,
          wsManager,
          ...(options.signal ? { signal: options.signal } : {}),
          dispatchHostFrame: (frame, reply, track) =>
            dispatchGuestHostFrame(frame, reply, track, () => false),
        })
      : await runDirectWasmtimeProcess({
          wasmtimeBinaryPath,
          wasmtimeArgs,
          activeScratchDir,
          platform: options.platform,
          runId,
          pluginId: options.manifest.id,
          trustTier,
          ...(options.publisherKeyId ? { publisherKeyId: options.publisherKeyId } : {}),
          ...(options.publisherFingerprintSha256
            ? { publisherFingerprintSha256: options.publisherFingerprintSha256 }
            : {}),
          timeoutMs,
          maxStdoutBytes,
          maxStderrBytes,
          invokePayload,
          processRegistry,
          hostcallSemaphore,
          wsManager,
          ...(options.signal ? { signal: options.signal } : {}),
          dispatchHostFrame: dispatchGuestHostFrame,
        });

    const hostSidecar: WasmHostSidecarInfo = activeSidecar
      ? {
          used: true,
          binaryPath: activeSidecar.binaryPath,
          version: activeSidecar.version,
          ...(spawnOutcome.aotCacheHit !== undefined
            ? { aotCacheHit: spawnOutcome.aotCacheHit }
            : {}),
          ...(spawnOutcome.aotCacheKey !== undefined
            ? { aotCacheKey: spawnOutcome.aotCacheKey }
            : {}),
          protocol: "AWHF/1+ndjson",
        }
      : { used: false, binaryPath: null, version: null };

    const stdout = withoutSecrets(spawnOutcome.stdout);
    const stderr = withoutSecrets(spawnOutcome.stderr);

    if (spawnOutcome.spawnError) {
      return blockedOutcome(
        `Failed to launch Wasmtime sandbox: ${spawnOutcome.spawnError}`,
        netEvents,
      );
    }

    if (spawnOutcome.revokedReason) {
      const reason = withoutSecrets(spawnOutcome.revokedReason);
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        cancelled: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (spawnOutcome.protocolViolation) {
      const reason = withoutSecrets(spawnOutcome.protocolViolation);
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (options.signal?.aborted && !spawnOutcome.finalFrame) {
      const raw: unknown = options.signal.reason;
      const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
      const reason = `Stopped: ${why || "the run was aborted."}`;
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        cancelled: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (spawnOutcome.outputExceeded) {
      const reason = `Plugin output exceeded the ${Math.round(maxStdoutBytes / (1024 * 1024))} MiB stdout limit.`;
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    const trap = describeWasmLimitTrap(stderr, { fuel, memoryMb: effectiveMemoryMb, timeoutMs });
    if (spawnOutcome.timedOut || trap?.kind === "timeout") {
      const reason = `Plugin execution timed out after ${timeoutMs}ms.`;
      return {
        ok: false,
        blocked: false,
        timedOut: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (trap) {
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason: trap.reason,
        error: trap.reason,
        netEvents,
      };
    }

    if (spawnOutcome.finalFrame) {
      if (spawnOutcome.finalFrame.ok) {
        const clean = scrubUnknown(spawnOutcome.finalFrame.result ?? {});
        return {
          ok: true,
          blocked: false,
          timedOut: false,
          isolated: true,
          sandboxBackend: "wasmtime",
          hostSidecar,
          trustTier,
          wasiTarget,
          effectiveMemoryBytes,
          peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
          result: clean,
          output: clean,
          stdout,
          stderr,
          netEvents,
        };
      }
      const errMsg = withoutSecrets(
        spawnOutcome.finalFrame.error ||
          stderr ||
          `WebAssembly plugin exited with status ${String(spawnOutcome.exitCode)}.`,
      );
      return {
        ok: false,
        blocked:
          spawnOutcome.hostCallBlocked ||
          /denied|permission|capability|not capable|not permitted|read-only|no such file|enoent|eacces|blocked|forbidden|quota|limit|cap|exhausted|symlink|reparse|traversal|git control|excluded|not downloaded|outside approved|unsafe|unsupported|quarantine|hard-locks/i.test(
            errMsg,
          ),
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason: errMsg,
        error: errMsg,
        netEvents,
      };
    }

    const fallbackErr = withoutSecrets(
      stderr.trim() ||
        `WebAssembly plugin exited with status ${String(spawnOutcome.exitCode)} without returning a valid result frame.`,
    );
    return {
      ok: false,
      blocked: /denied|permission|capability|not capable|not permitted/i.test(fallbackErr),
      timedOut: false,
      isolated: true,
      sandboxBackend: "wasmtime",
      hostSidecar,
      trustTier,
      wasiTarget,
      effectiveMemoryBytes,
      peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
      stdout,
      stderr,
      reason: fallbackErr,
      error: fallbackErr,
      netEvents,
    };
  } finally {
    wsManager.closeAll();
    if (governor && acquiredGovernorSlotId) {
      await governor.releaseSlot(acquiredGovernorSlotId).catch(() => undefined);
    }
    if (staged) {
      await rm(staged.runDir, { recursive: true, force: true }).catch(() => undefined);
      if (staged.privateRuntimeDir) {
        await tidyPrivateRuntimeDir(staged.privateRuntimeDir).catch(() => undefined);
      }
    }
  }
}
