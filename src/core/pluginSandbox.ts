import { execFile, type ExecException } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isIP } from "node:net";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CostAuditLog } from "./costAudit.ts";
import type { Embedder } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  buildBwrapArgs,
  buildBwrapNodeProbeEnv,
  probeBwrapAvailable,
  runBwrapCommand,
  type SandboxExtraBind,
} from "./microSandbox.ts";
import { McpServerConfigSchema } from "./mcpClient.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  classifyPluginNetLocality,
  expandIpv6Groups,
  parsePluginNetDestination,
  PLUGIN_NET_WEB_PORTS,
  PluginNetBroker,
  type PluginNetBrokerEvent,
  type PluginNetDestination,
} from "./pluginNetBroker.ts";
import {
  getPluginRuntime,
  verifyThirdPartyPlugin,
  type PluginManifest,
  type PluginPermissionScope,
  type PluginTrustMode,
} from "./pluginSdk.ts";
import {
  DEFAULT_TRUSTED_PLUGIN_KEYS_PEM,
  type PluginTrustVerifier,
} from "./pluginSigning.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import { isInside, isPrivatePath, isSensitivePath, type PluginActionTraits } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import type { TransientDirs } from "./transientDirs.ts";
import {
  DEFAULT_WASM_FUEL,
  DEFAULT_WASM_MEMORY_MB,
  executeWasmPlugin,
  MAX_WASM_FUEL,
  MAX_WASM_MEMORY_MB,
  MAX_WASM_PLUGIN_BYTES,
  MIN_WASM_FUEL,
  type WasmActiveProcessRegistry,
} from "./wasmPluginHost.ts";
import type { WasmPluginTrustTier } from "../shared/wasmCommunityIpc.ts";
import type { WasmtimeProbeStatus, WasmWasiTarget } from "../shared/wasmPluginSandbox.ts";

export interface PluginSandboxOptions {
  trustedPublicKeysPem?: readonly string[];
  workspaceDir?: string;
  homeDir?: string;
  pluginsDir?: string;
  approvedTelemetryDirs?: readonly string[];
  approvedRoots?: readonly string[];
  approvedRenderRoots?: readonly string[];
  timeoutMs?: number;
  memoryMb?: number;
  cpuSeconds?: number;
  costAudit?: CostAuditLog | (() => CostAuditLog | undefined);
  requireSignature?: boolean;
  platform?: NodeJS.Platform;
  preferBwrap?: boolean;
  requireBwrap?: boolean;
  probeBwrap?: () => Promise<boolean>;
  probeNodeAllowsNet?: () => Promise<boolean>;
  policyContext?: PolicyContext;
  trustedBundledSha256?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** Most processes/threads inside one plugin run (RLIMIT_NPROC, counted per sandbox). */
  maxProcesses?: number;
  /** Largest file a plugin run may write (RLIMIT_FSIZE). */
  maxFileBytes?: number;
  /** Most open file descriptors (RLIMIT_NOFILE). */
  maxOpenFiles?: number;
  /**
   * Most bytes a run may store in its `/work` and its `/tmp` (each a size-capped tmpfs, so
   * many small files cannot fill the host's disk either).
   */
  maxScratchBytes?: number;
  /** Name resolution used by the network broker; replaceable in tests. */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * Astra's own listener ports (read at each run). A plugin's manifest may not name one of
   * them on loopback; only a destination the user configured can.
   */
  reservedLoopbackPorts?: () => readonly number[];
  /** Optional ExclusionPolicy enforced on WebAssembly preopen roots and read-only shadow staging. */
  exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | undefined);
  /** Optional explicit Wasmtime binary path override (checked absolute local path). */
  wasmtimeBin?: string;
  /** Optional bundled app resources directory containing packaged `wasmtime`. */
  bundledAppDir?: string;
  /** Optional pinned 64-hex SHA-256 digest enforced on Wasmtime binary before `spawn()`. */
  expectedWasmtimeSha256?: string;
  /** Optional checksum manifest mapping `"<version>:<platform>-<arch>"` / `"<platform>-<arch>"` / `"<platform>"` to pinned digests. */
  wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  /** Testable Wasmtime probe override. */
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  /** Optional `TransientDirs` providing `.scratch` for ephemeral WASM staging (never under `dataDir`). */
  transientDirs?: Pick<TransientDirs, "scratch"> | null | (() => Pick<TransientDirs, "scratch"> | null | undefined);
  /** Optional explicit transient scratch root path (must lie outside `dataDir`). */
  transientScratchDir?: string | (() => string | undefined);
  /** Optional active WASM process registry for live revocation kill (`<100ms`). */
  wasmActiveProcessRegistry?: WasmActiveProcessRegistry;
  /** Optional per-run VFS cumulative write byte cap (defaults to 8 MiB). */
  vfsMaxWriteBytesPerRun?: number;
  /** Optional single-file VFS write byte cap (defaults to 4 MiB). */
  vfsMaxWriteFileBytes?: number;
  /** Default deterministic Wasmtime instruction fuel budget for WebAssembly plugins. */
  wasmFuel?: number;
  /** Default linear memory ceiling (MiB) for WebAssembly plugins. */
  wasmMemoryMb?: number;
  /** Optional R-2 hard WASM RAM budget ceiling in bytes (clamped with manifest & governor). */
  wasmMaxMemoryBytes?: number | (() => number | undefined);
  /** Optional `ResourceGovernor` enforcing R-2 WASM RAM caps and slot accounting. */
  resourceGovernor?: ResourceGovernor | null | (() => ResourceGovernor | null | undefined);
  /** Optional strictly local `Embedder` backing manifest-gated `host_embed` calls. */
  embedder?: Embedder | null | (() => Embedder | null | undefined);
  /** Optional `EncryptedStore` backing manifest-gated sealed per-plugin KV (`host_kv_*`). */
  encryptedStore?: EncryptedStore | null | (() => EncryptedStore | null | undefined);
  /**
   * Optional 3-tier WASM trust verifier (e.g. `CommunityPublisherKeyring`) enabling
   * `"first-party"`, `"community-publisher"` (WASM-only), and `"dev-unsigned"` (WASM-only,
   * network/secrets hard-locked). Native JS plugins ALWAYS require `"first-party"`.
   */
  trustVerifier?: PluginTrustVerifier | null | (() => PluginTrustVerifier | null | undefined);
  /** Alias for `trustVerifier` accepting `CommunityPublisherKeyring` / `CommunityPublisherKeyStore`. */
  communityKeyStore?: PluginTrustVerifier | null | (() => PluginTrustVerifier | null | undefined);
}

export interface PluginSandboxExecuteRequest {
  manifest: unknown;
  /** Exact raw `manifest.json` bytes when executing a SHA-256-pinned `"dev-unsigned"` `.wasm`. */
  manifestBytes?: Uint8Array;
  signature?: string | null;
  entryBytes: Uint8Array;
  entryPath?: string;
  action?: string;
  input?: Record<string, unknown>;
  approvedTelemetryDirs?: readonly string[];
  approvedRoots?: readonly string[];
  approvedRenderRoots?: readonly string[];
  timeoutMs?: number;
  taskId?: string;
  trustMode?: PluginTrustMode;
  evalContext?: PolicyContext;
  /** Optional clock override for deterministic publisher key expiry verification. */
  now?: Date;
  /**
   * Destinations the user configured for this plugin (`host:port` or an http(s)/ws(s) URL),
   * reachable through the network broker when the plugin declares `connect_mcp` or `read_web`.
   */
  networkDestinations?: readonly string[];
  /**
   * Settings the user gave this plugin (for example a service URL and token), passed to the
   * plugin as `context.settings`. Never taken from tool input, which the model controls.
   */
  settings?: Readonly<Record<string, PluginSettingValue>>;
  /**
   * Set while offline mode is on, to the words that say so. Destinations away from this
   * computer and the public web are then not reachable in this run: the broker is not given
   * them, as a remote MCP server the user added is not connected while offline.
   */
  holdRemote?: string;
  /**
   * When set, the only `host:port` destinations this run may reach, and no public web: a run
   * given a token or password bound to one address (`pluginSettingsForRun`) can send it
   * nowhere else. A listed one the plugin could not reach anyway stays unreachable.
   */
  onlyDestinations?: readonly string[];
  /**
   * Stops the run: when it aborts, a run not started yet does not start, and a running one's
   * sandbox is killed. The result then has `cancelled: true`.
   */
  signal?: AbortSignal;
  /** Optional per-run WebAssembly fuel ceiling (clamped to host bounds). */
  wasmFuel?: number;
  /** Optional per-run WebAssembly linear memory ceiling in MiB (clamped to host bounds). */
  wasmMemoryMb?: number;
  /** Optional per-run R-2 WebAssembly linear memory ceiling in bytes. */
  wasmMaxMemoryBytes?: number;
  /** Optional per-run WASI target override (`"wasi-0.2"` or `"wasi-0.3"`). */
  wasiTarget?: WasmWasiTarget;
  /** Optional host override that can disable `host_embed` even when declared in manifest. */
  allowLocalEmbed?: boolean;
  /** Optional host override that can disable `host_kv_*` even when declared in manifest. */
  allowKv?: boolean;
  /** Optional per-run VFS cumulative write byte cap (defaults to 8 MiB). */
  vfsMaxWriteBytesPerRun?: number;
  /** Optional single-file VFS write byte cap (defaults to 4 MiB). */
  vfsMaxWriteFileBytes?: number;
}

export type PluginSettingValue = string | number | boolean | readonly string[];

export interface PluginSandboxResult {
  ok: boolean;
  blocked: boolean;
  timedOut: boolean;
  isolated: boolean;
  sandboxBackend: "bwrap" | "wasmtime" | "none";
  trustTier?: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  wasiTarget?: WasmWasiTarget;
  effectiveMemoryBytes?: number;
  peakInFlightHostcalls?: number;
  result?: unknown;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  reason?: string;
  error?: string;
  /** The run was stopped through its `signal` before it finished. */
  cancelled?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
export const PLUGIN_SANDBOX_MAX_TIMEOUT_MS = MAX_TIMEOUT_MS;
const DEFAULT_MEMORY_MB = 512;
const DEFAULT_CPU_SECONDS = 15;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
/**
 * Writable private memory Node 24 holds before running any code, mostly V8's code-range
 * reservation: ~560 MiB idle VmData on x64 (-> 640 MiB baseline) versus ~370 MiB idle VmData
 * on arm64 (352..384 MiB on ubuntu-24.04-arm -> 448 MiB baseline). RLIMIT_DATA counts it, so a
 * plugin's memory budget is this plus `memoryMb`.
 */
export function nodeDataBaselineMb(arch: string = process.arch): number {
  return arch === "arm64" ? 448 : 640;
}
export const NODE_DATA_BASELINE_MB = nodeDataBaselineMb();
const DEFAULT_MAX_PROCESSES = 48;
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_OPEN_FILES = 256;
const NET_BROKER_SOCKET = ".net.sock";
const DEFAULT_MAX_SCRATCH_BYTES = 128 * 1024 * 1024;
/** Unix socket paths are limited to 107 bytes on Linux; stay well inside that. */
const MAX_SOCKET_PATH_LENGTH = 100;

/** A folder for the broker's socket whose path is short enough to listen on. */
async function makeBrokerSocketDir(): Promise<string> {
  const probe = (base: string): string => join(base, "astra-nb-XXXXXX", NET_BROKER_SOCKET);
  const base = probe(tmpdir()).length <= MAX_SOCKET_PATH_LENGTH ? tmpdir() : "/tmp";
  return mkdtemp(join(base, "astra-nb-"));
}

/** Certificate bundles only (never e.g. /etc/ssl/private), for TLS through the broker. */
export const CA_CERTIFICATE_PATHS: readonly string[] = [
  "/etc/ssl/certs",
  "/etc/ssl/cert.pem",
  "/etc/ca-certificates",
  "/etc/pki/tls/certs",
  "/etc/pki/tls/cert.pem",
  "/etc/pki/ca-trust",
];

export type ProbeExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
) => unknown;

const BWRAP_ALLOW_NET_PROBE_TIMEOUT_MS = 8_000;

let bwrapNodeAllowsNetCache: boolean | null = null;
let bwrapNodeAllowsNetInFlight: Promise<boolean> | null = null;
let bwrapNodeAllowsNetEpoch = 0;

function isDeterministicUnsupportedFlagError(
  error: ExecException | null,
  stderr: string | undefined,
): boolean {
  if (!error) return false;
  if (error.killed || error.signal != null) return false;
  if (typeof error.code !== "number") return false;
  if (error.code === 9) return true;
  const detail = `${stderr ?? ""}\n${error.message ?? ""}`;
  return /(?:bad|unknown|unrecognized)\s+option/i.test(detail);
}

export function resetBwrapNodeAllowsNetCacheForTest(): void {
  bwrapNodeAllowsNetEpoch += 1;
  bwrapNodeAllowsNetCache = null;
  bwrapNodeAllowsNetInFlight = null;
}

export function probeBwrapNodeAllowsNet(runExecFile: ProbeExecFileFn = execFile): Promise<boolean> {
  if (bwrapNodeAllowsNetCache !== null) {
    return Promise.resolve(bwrapNodeAllowsNetCache);
  }
  if (bwrapNodeAllowsNetInFlight) {
    return bwrapNodeAllowsNetInFlight;
  }

  const epoch = bwrapNodeAllowsNetEpoch;
  let settledSynchronously = false;
  let resolveProbe!: (value: boolean) => void;
  const inFlight = new Promise<boolean>((resolve) => {
    resolveProbe = resolve;
  });
  bwrapNodeAllowsNetInFlight = inFlight;

  const finish = (value: boolean, cacheable: boolean): void => {
    settledSynchronously = true;
    if (cacheable && epoch === bwrapNodeAllowsNetEpoch) {
      bwrapNodeAllowsNetCache = value;
    }
    if (bwrapNodeAllowsNetInFlight === inFlight) {
      bwrapNodeAllowsNetInFlight = null;
    }
    resolveProbe(value);
  };

  try {
    runExecFile(
      "node",
      ["--permission", "--allow-net", "-e", ""],
      { env: buildBwrapNodeProbeEnv(), timeout: BWRAP_ALLOW_NET_PROBE_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (!error) {
          finish(true, true);
          return;
        }
        if (isDeterministicUnsupportedFlagError(error, stderr)) {
          finish(false, true);
          return;
        }
        finish(false, false);
      },
    );
  } catch {
    if (!settledSynchronously) {
      finish(false, false);
    }
  }

  return inFlight;
}

/**
 * Destinations a plugin may reach through the broker: its manifest's `mcpServer.url` (with
 * `connect_mcp`) and those the user configured for it (with `connect_mcp` or `read_web`).
 * A tool's `endpointHost` names a host but no port, so it grants nothing on its own.
 * Fails closed on a configured destination that cannot be parsed.
 */
/** One network destination a plugin will be able to reach, and who asked for it. */
export interface PluginNetDestinationView {
  /** `host:port` (IPv6 hosts in brackets). */
  destination: string;
  /** `plugin`: declared in its signed manifest; `user`: configured by the user for it. */
  origin: "plugin" | "user";
  /** Set when the destination will be refused, with the reason. */
  refused?: string;
}

export interface AstraDynamicLoopbackPortsInput {
  /** Additional ephemeral or dynamic loopback ports (e.g. `ManagedLlamaServerBackend`, `ValveGsiServer`). */
  dynamicPorts?: readonly (number | null | undefined)[];
  /** Active `ManagedLlamaServerBackend` loopback port, when running. */
  llamaServerPort?: number | null;
  /** Active `ValveGsiServer` loopback port, when running. */
  valveGsiPort?: number | null;
}

const registeredDynamicLoopbackPorts = new Map<string, number>();

/**
 * Registers a dynamic loopback listener port (e.g. `ManagedLlamaServerBackend`, `ValveGsiServer`)
 * so `astraListenerPorts()` automatically protects it from plugin manifests and broker SSRF.
 * Returns an unregister disposer for deterministic cleanup on server stop.
 */
export function registerDynamicLoopbackPort(owner: string, port: number): () => void {
  const key = owner.trim();
  if (key && Number.isInteger(port) && port > 0 && port <= 65535) {
    registeredDynamicLoopbackPorts.set(key, port);
  }
  return () => {
    if (key && registeredDynamicLoopbackPorts.get(key) === port) {
      registeredDynamicLoopbackPorts.delete(key);
    }
  };
}

/** Removes a previously registered dynamic loopback listener port by owner key. */
export function unregisterDynamicLoopbackPort(owner: string): void {
  const key = owner.trim();
  if (key) registeredDynamicLoopbackPorts.delete(key);
}

/** Returns all currently registered dynamic loopback listener ports. */
export function listDynamicLoopbackPorts(): number[] {
  return [...new Set(registeredDynamicLoopbackPorts.values())].filter(
    (port) => Number.isInteger(port) && port > 0 && port <= 65535,
  );
}

/**
 * The listener ports Astra itself serves (including optional dynamic loopback services such as
 * `ManagedLlamaServerBackend` and `ValveGsiServer`); a plugin must not be handed these on loopback.
 */
export function astraListenerPorts(
  cfg: {
    listeners: {
      localApi: { port: number };
      mcpServer: { port: number };
      a2a: { port: number };
      wyoming: { port: number };
      sync: { port: number };
    };
    devices: { stationPort: number };
    tacticalOfficer?: {
      valveGsi?: { enabled?: boolean; port?: number };
    };
  },
  extra?: readonly (number | null | undefined)[] | AstraDynamicLoopbackPortsInput,
): number[] {
  const { listeners, devices } = cfg;
  const candidates: Array<number | null | undefined> = [
    listeners.localApi.port,
    listeners.mcpServer.port,
    listeners.a2a.port,
    listeners.wyoming.port,
    listeners.sync.port,
    devices.stationPort,
  ];
  if (
    cfg.tacticalOfficer?.valveGsi?.enabled === true &&
    typeof cfg.tacticalOfficer.valveGsi.port === "number"
  ) {
    candidates.push(cfg.tacticalOfficer.valveGsi.port);
  }
  if (Array.isArray(extra)) {
    candidates.push(...extra);
  } else if (extra && typeof extra === "object") {
    const dynamic = extra as AstraDynamicLoopbackPortsInput;
    if (dynamic.llamaServerPort !== undefined) candidates.push(dynamic.llamaServerPort);
    if (dynamic.valveGsiPort !== undefined) candidates.push(dynamic.valveGsiPort);
    if (dynamic.dynamicPorts) candidates.push(...dynamic.dynamicPorts);
  }
  for (const dynamicPort of registeredDynamicLoopbackPorts.values()) {
    candidates.push(dynamicPort);
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const port of candidates) {
    if (
      typeof port === "number" &&
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535 &&
      !seen.has(port)
    ) {
      seen.add(port);
      out.push(port);
    }
  }
  return out;
}

function isLoopbackHost(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "localhost" || clean.endsWith(".localhost")) return true;
  if (isIP(clean) === 4) return clean.startsWith("127.");
  if (isIP(clean) !== 6) return false;
  const groups = expandIpv6Groups(clean);
  if (!groups) return false;
  const zero5 = groups.slice(0, 5).every((g) => g === 0);
  if (zero5 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) return true; // ::1
  return zero5 && groups[5] === 0xffff && (groups[6] ?? 0) >> 8 === 127; // ::ffff:127.x.y.z
}

function formatDestination(d: PluginNetDestination): string {
  return `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`;
}

/**
 * A manifest's `mcpServer` is held to the rules of an MCP server the user adds by hand
 * (`McpServerConfigSchema`): a command may not be a shell wrapper or an unpinned launcher, a
 * URL may not be a metadata or link-local address, plain http is for this computer and the
 * local network only, and a server on the internet needs sign-in (OAuth) details, which a
 * manifest cannot carry, so a manifest cannot name one.
 */
export function checkManifestMcpServer(
  manifest: PluginManifest,
): { ok: true } | { ok: false; reason: string } {
  const server = manifest.mcpServer;
  if (!server) return { ok: true };
  const checked = McpServerConfigSchema.safeParse({
    id: "plugin-manifest-server",
    transport: server.transport,
    ...(server.command !== undefined ? { command: server.command } : {}),
    ...(server.args !== undefined ? { args: server.args } : {}),
    ...(server.url !== undefined ? { url: server.url } : {}),
  });
  if (checked.success) return { ok: true };
  const why = checked.error.issues[0]?.message ?? "It is not a usable MCP server.";
  return {
    ok: false,
    reason: `Plugin "${manifest.id}" declares an MCP server Astra refuses: ${why}`,
  };
}

/**
 * Every destination a plugin will be able to reach, for the approval screen and for the
 * sandbox: its manifest's mcpServer (when it declares connect_mcp) and what the user
 * configured for it. A manifest-declared loopback destination on one of Astra's own listener
 * ports is refused: a plugin may talk to this computer's services only where the user said so.
 */
export function describePluginNetDestinations(
  manifest: PluginManifest,
  options: {
    allowMcp: boolean;
    allowWeb: boolean;
    configured?: readonly string[];
    reservedLoopbackPorts?: readonly number[];
  },
):
  | { ok: true; views: PluginNetDestinationView[]; destinations: PluginNetDestination[] }
  | { ok: false; reason: string } {
  const views: PluginNetDestinationView[] = [];
  const destinations: PluginNetDestination[] = [];
  const reserved = new Set(options.reservedLoopbackPorts ?? []);
  const add = (d: PluginNetDestination, origin: "plugin" | "user"): void => {
    const existing = views.find((v) => v.destination === formatDestination(d));
    if (existing) {
      // The user configuring it as well lifts a refusal on the plugin's own declaration.
      if (origin === "user") {
        existing.origin = "user";
        if (existing.refused) {
          delete existing.refused;
          destinations.push({ ...d, origin: "user", locality: classifyPluginNetLocality(d.host) });
        } else {
          const kept = destinations.find((e) => e.host === d.host && e.port === d.port);
          if (kept) kept.origin = "user";
        }
      }
      return;
    }
    const view: PluginNetDestinationView = { destination: formatDestination(d), origin };
    if (origin === "plugin" && reserved.has(d.port) && isLoopbackHost(d.host)) {
      view.refused = `${view.destination} is one of Astra's own services; a plugin reaches it only if you configure it for that plugin.`;
    } else {
      // A name that only resolves to loopback is caught by the broker at connect time.
      destinations.push({ ...d, origin, locality: classifyPluginNetLocality(d.host) });
    }
    views.push(view);
  };
  const serverCheck = checkManifestMcpServer(manifest);
  if (!serverCheck.ok) return serverCheck;
  if (options.allowMcp && manifest.mcpServer?.transport === "http" && manifest.mcpServer.url) {
    const declared = parsePluginNetDestination(manifest.mcpServer.url);
    if (!declared) {
      return { ok: false, reason: `Plugin "${manifest.id}" declares an unusable mcpServer.url.` };
    }
    add(declared, "plugin");
  }
  if (options.allowMcp || options.allowWeb) {
    for (const raw of options.configured ?? []) {
      const parsed = parsePluginNetDestination(raw);
      if (!parsed) {
        return {
          ok: false,
          reason: `Configured network destination "${raw.slice(0, 120)}" for plugin "${manifest.id}" is not host:port or an http(s)/ws(s) URL.`,
        };
      }
      add(parsed, "user");
    }
  }
  return { ok: true, views, destinations };
}

export function collectPluginNetDestinations(
  manifest: PluginManifest,
  options: {
    allowMcp: boolean;
    allowWeb: boolean;
    configured?: readonly string[];
    reservedLoopbackPorts?: readonly number[];
  },
): { ok: true; destinations: PluginNetDestination[] } | { ok: false; reason: string } {
  const described = describePluginNetDestinations(manifest, options);
  if (!described.ok) return described;
  const refused = described.views.find((v) => v.refused);
  if (refused?.refused) return { ok: false, reason: `Refused: ${refused.refused}` };
  return { ok: true, destinations: described.destinations };
}

/**
 * What one run of this plugin is given, for the tool-sequence guard: the same reading of
 * its manifest that `PluginSandbox.execute` acts on. It reads the user's data when the
 * sandbox mounts her folder and the user's approved folders into it (`read_workspace`,
 * `write_workspace`), and it reaches off this computer when it may use the open web
 * (`read_web`) or any destination that is not this computer's own loopback. Destinations
 * that cannot be worked out count as reaching out.
 */
export function pluginActionTraits(
  manifest: PluginManifest,
  configured: readonly string[] = [],
): PluginActionTraits {
  const perms = new Set<PluginPermissionScope>(manifest.permissions);
  const allowWeb = perms.has("read_web");
  const allowMcp = perms.has("connect_mcp");
  const described = describePluginNetDestinations(manifest, { allowMcp, allowWeb, configured });
  return {
    readsLocalData: perms.has("read_workspace") || perms.has("write_workspace"),
    reachesOffMachine:
      allowWeb ||
      !described.ok ||
      described.destinations.some((destination) => !isLoopbackHost(destination.host)),
    pluginId: manifest.id,
  };
}

let setuidBwrapCache: boolean | null = null;

/**
 * True when the `bwrap` on the sandbox PATH is setuid-root. Such a bwrap may run without a new
 * user namespace, and RLIMIT_NPROC would then count every process of the user rather than only
 * the sandbox's, so the process limit is left off there.
 */
export function isSetuidBwrap(): boolean {
  if (setuidBwrapCache !== null) return setuidBwrapCache;
  let setuid = false;
  for (const dir of ["/usr/local/bin", "/usr/bin", "/bin"]) {
    try {
      const info = statSync(join(dir, "bwrap"));
      setuid = (info.mode & 0o4000) !== 0;
      break;
    } catch {
      // not in this directory
    }
  }
  setuidBwrapCache = setuid;
  return setuid;
}

/** Explains a sandbox exit caused by one of its resource limits, or null. */
export function describeLimitExit(
  exitCode: number | null,
  stderr: string,
  limits: { cpuSeconds: number; memoryMb: number; maxFileBytes: number },
): string | null {
  if (
    /out of memory|Allocation failed|Reached heap limit|Failed to reserve virtual memory/i.test(
      stderr,
    )
  ) {
    return `Plugin ran out of memory (limit ${limits.memoryMb} MiB).`;
  }
  switch (exitCode) {
    case 128 + 24:
      return `Plugin was stopped at its CPU-time limit (${limits.cpuSeconds}s).`;
    case 128 + 25:
      return `Plugin was stopped at its file-size limit (${Math.round(limits.maxFileBytes / (1024 * 1024))} MiB).`;
    case 128 + 9:
      return `Plugin was killed by a resource limit (CPU time ${limits.cpuSeconds}s or memory ${limits.memoryMb} MiB).`;
    case 128 + 6:
      return `Plugin aborted, most likely out of memory (limit ${limits.memoryMb} MiB).`;
    default:
      return null;
  }
}

/** True when `path` lies inside one of her own data folders (`PolicyContext.privateDirs`). */
function isInsidePrivateDir(path: string, context: PolicyContext): boolean {
  return (context.privateDirs ?? []).some(
    (dir) => typeof dir === "string" && dir.trim().length > 1 && isInside(path, dir),
  );
}

function scrubUnknown(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Source of the module the sandbox runner imports before the plugin.
 *
 * The plugin's network namespace is empty (`--unshare-net`), so this module grants nothing by
 * itself; it routes TCP and TLS connections to declared destinations through the host broker's
 * Unix socket (see `pluginNetBroker.ts`) and refuses everything else early with a clear
 * `ERR_ACCESS_DENIED`. The broker re-checks every connection, so getting around this module
 * gains a plugin nothing.
 */
function buildNetworkGuardSource(options: {
  brokerSocketPath: string | null;
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  declaresNetwork: boolean;
  /** What waits while offline, so the plugin is told why instead of "not declared". */
  held?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
}): string {
  const { brokerSocketPath, destinations, allowPublicWeb, declaresNetwork } = options;
  const held = options.held ?? null;
  return `
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const net = require("node:net");
const tls = require("node:tls");
const BROKER = ${JSON.stringify(brokerSocketPath)};
const DESTINATIONS = ${JSON.stringify(destinations.map((d) => ({ host: d.host, port: d.port })))};
const WEB = ${JSON.stringify(allowPublicWeb)};
const DECLARES_NETWORK = ${JSON.stringify(declaresNetwork)};
const WEB_PORTS = ${JSON.stringify(PLUGIN_NET_WEB_PORTS)};
const HELD = ${JSON.stringify(
    held
      ? {
          reason: held.reason,
          destinations: held.destinations.map((d) => ({ host: d.host, port: d.port })),
          publicWeb: held.publicWeb,
        }
      : null,
  )};
const TUNNEL = Symbol("astraBrokerTunnel");

function normHost(raw) {
  const s = String(raw ?? "").trim().replace(/^\\[(.*)\\]$/, "$1").toLowerCase();
  return (s.split("%")[0] ?? s).replace(/\\.+$/, "");
}
function sameHost(a, b) {
  const canon = (h) => (h === "localhost" ? "127.0.0.1" : h);
  return canon(a) === canon(b);
}
function obviouslyLocal(host) {
  if (host === "localhost" || /\\.(?:localhost|local|lan|internal|home\\.arpa)$/.test(host)) return true;
  const kind = net.isIP(host);
  if (kind === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (kind === 6) {
    return host === "::" || host === "::1" || /^(?:fc|fd|fe[89ab]|ff)/.test(host) || host.startsWith("::ffff:");
  }
  return false;
}
function denied(what) {
  const err = new Error("Plugin network access denied: " + what);
  err.code = "ERR_ACCESS_DENIED";
  return err;
}
function check(rawHost, rawPort) {
  const host = normHost(rawHost) || "localhost";
  const port = Number(rawPort);
  if (!DECLARES_NETWORK) {
    throw denied(host + ":" + String(rawPort) + " (this plugin did not declare network access).");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw denied(host + " has no valid port.");
  if (BROKER && DESTINATIONS.some((d) => d.port === port && sameHost(d.host, host))) {
    return { host, port };
  }
  if (BROKER && WEB && WEB_PORTS.includes(port) && !obviouslyLocal(host)) return { host, port };
  if (
    HELD &&
    (HELD.destinations.some((d) => d.port === port && sameHost(d.host, host)) ||
      (HELD.publicWeb && WEB_PORTS.includes(port) && !obviouslyLocal(host)))
  ) {
    throw denied(host + ":" + port + " waits. " + HELD.reason);
  }
  throw denied(host + ":" + port + " is not a destination this plugin declared.");
}
function header(target) {
  return "CONNECT " + target.host + " " + target.port + "\\n";
}
function isPath(value) {
  return value !== undefined && value !== null && value !== "";
}

const origSocketConnect = net.Socket.prototype.connect;
function normalizeSocketArgs(args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const cb = typeof list[list.length - 1] === "function" ? list[list.length - 1] : null;
  const first = list[0];
  if (first !== null && typeof first === "object") return [first, cb];
  if (typeof first === "string" && !/^\\s*\\d+\\s*$/.test(first)) return [{ path: first }, cb];
  const opts = { port: first };
  if (typeof list[1] === "string") opts.host = list[1];
  return [opts, cb];
}
net.Socket.prototype.connect = function (...args) {
  if (this[TUNNEL]) return origSocketConnect.apply(this, args);
  const [opts, cb] = normalizeSocketArgs(args);
  if (isPath(opts.path) || isPath(opts.socketPath)) throw denied("local sockets are not reachable.");
  if (this instanceof tls.TLSSocket) throw denied("open TLS connections with tls.connect().");
  const target = check(opts.host ?? opts.hostname ?? "localhost", opts.port);
  this[TUNNEL] = true;
  const ret = cb ? origSocketConnect.call(this, { path: BROKER }, cb) : origSocketConnect.call(this, { path: BROKER });
  this.write(header(target));
  return ret;
};

const origTlsConnect = tls.connect;
function normalizeTlsArgs(args) {
  const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
  const rest = cb ? args.slice(0, -1) : args;
  const first = rest[0];
  if (first !== null && typeof first === "object") return [{ ...first }, cb];
  if (typeof first === "string" && !/^\\s*\\d+\\s*$/.test(first)) {
    const extra = rest[1] !== null && typeof rest[1] === "object" ? rest[1] : {};
    return [{ ...extra, path: first }, cb];
  }
  let opts = { port: first };
  let i = 1;
  if (typeof rest[1] === "string") {
    opts.host = rest[1];
    i = 2;
  }
  if (rest[i] !== null && typeof rest[i] === "object") opts = { ...rest[i], ...opts };
  return [opts, cb];
}
tls.connect = function (...args) {
  const [opts, cb] = normalizeTlsArgs(args);
  if (opts.socket) return origTlsConnect.apply(tls, args);
  if (isPath(opts.path)) throw denied("local sockets are not reachable.");
  const rawHost = opts.host ?? "localhost";
  const target = check(rawHost, opts.port);
  const raw = new net.Socket();
  raw[TUNNEL] = true;
  origSocketConnect.call(raw, { path: BROKER });
  raw.write(header(target));
  const sniHost = normHost(rawHost);
  const servername = opts.servername ?? (net.isIP(sniHost) ? undefined : sniHost);
  const tlsOpts = { ...opts, socket: raw, host: rawHost, ...(servername ? { servername } : {}) };
  return cb ? origTlsConnect.call(tls, tlsOpts, cb) : origTlsConnect.call(tls, tlsOpts);
};

function checkUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return;
  }
  const defaults = { "http:": 80, "https:": 443, "ws:": 80, "wss:": 443 };
  const port = url.port ? Number(url.port) : defaults[url.protocol];
  if (port === undefined) throw denied("unsupported URL scheme " + url.protocol);
  check(url.hostname, port);
}
const origFetch = globalThis.fetch;
if (typeof origFetch === "function") {
  globalThis.fetch = async function (input, init) {
    // Stringify once: an object whose toString changes between calls must not pass the check
    // with one URL and then be fetched with another.
    const isRequest = typeof Request === "function" && input instanceof Request;
    const target = isRequest ? input : input instanceof URL ? input.href : String(input);
    checkUrl(isRequest ? target.url : target);
    try {
      return await origFetch(target, init);
    } catch (err) {
      if (err?.cause?.code === "ERR_ACCESS_DENIED") throw err.cause;
      throw err;
    }
  };
}
if (typeof globalThis.WebSocket === "function") {
  const OrigWebSocket = globalThis.WebSocket;
  class GuardedWebSocket extends OrigWebSocket {
    constructor(url, protocols) {
      const target = url instanceof URL ? url.href : String(url);
      checkUrl(target);
      if (protocols !== undefined) super(target, protocols);
      else super(target);
    }
  }
  globalThis.WebSocket = GuardedWebSocket;
}

const dgram = require("node:dgram");
dgram.createSocket = function () {
  throw denied("UDP is not available to plugins.");
};
const DNS_METHODS = [
  "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
  "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa",
  "resolveSrv", "resolveTlsa", "resolveTxt", "reverse", "setServers",
];
for (const mod of [require("node:dns"), require("node:dns/promises")]) {
  for (const name of DNS_METHODS) {
    if (typeof mod[name] === "function") {
      const orig = mod[name];
      mod[name] = function (hostname, ...rest) {
        // An IP literal needs no resolver (Node answers it locally); names are resolved by the
        // host-side broker, never from inside the sandbox.
        if (name === "lookup" && typeof hostname === "string" && net.isIP(hostname) !== 0) {
          return orig.call(this, hostname, ...rest);
        }
        throw denied("name lookups happen outside the sandbox.");
      };
    }
  }
  if (typeof mod.Resolver === "function") {
    mod.Resolver = class {
      constructor() {
        throw denied("name lookups happen outside the sandbox.");
      }
    };
  }
}
syncBuiltinESMExports();
`;
}

/** The result of a run stopped through its signal: it did not finish, and did nothing more. */
function cancelledResult(
  signal: AbortSignal,
  started: boolean,
  stdout: string,
  stderr: string,
): PluginSandboxResult {
  const raw: unknown = signal.reason;
  const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  const reason = `Stopped: ${why || "the run was aborted."}`;
  return {
    ok: false,
    blocked: false,
    timedOut: false,
    cancelled: true,
    isolated: started,
    sandboxBackend: started ? "bwrap" : "none",
    ...(started ? { stdout, stderr } : {}),
    reason,
    error: reason,
  };
}

export class PluginSandbox {
  private readonly trustedPublicKeysPem: string[];
  private readonly workspaceDir?: string;
  private readonly homeDir?: string;
  private readonly pluginsDir?: string;
  private readonly approvedTelemetryDirs?: string[];
  private readonly approvedRoots?: string[];
  private readonly approvedRenderRoots?: string[];
  private readonly timeoutMs: number;
  private readonly memoryMb: number;
  private readonly cpuSeconds: number;
  private readonly costAudit?: CostAuditLog | (() => CostAuditLog | undefined);
  private readonly platform: NodeJS.Platform;
  private readonly probeBwrap: () => Promise<boolean>;
  private readonly probeNodeAllowsNet: () => Promise<boolean>;
  private readonly policyContext?: PolicyContext;
  private readonly maxProcesses: number;
  private readonly maxFileBytes: number;
  private readonly maxScratchBytes: number;
  private readonly maxOpenFiles: number;
  private readonly resolveHost?: (host: string) => Promise<string[]>;
  private readonly reservedLoopbackPorts?: () => readonly number[];
  private readonly exclusionPolicy?: ExclusionPolicy | (() => ExclusionPolicy | undefined);
  private readonly wasmtimeBin?: string;
  private readonly bundledAppDir?: string;
  private readonly expectedWasmtimeSha256?: string;
  private readonly wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  private readonly probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  private readonly transientDirs?:
    | Pick<TransientDirs, "scratch">
    | null
    | (() => Pick<TransientDirs, "scratch"> | null | undefined);
  private readonly transientScratchDir?: string | (() => string | undefined);
  private readonly wasmActiveProcessRegistry?: WasmActiveProcessRegistry;
  private readonly vfsMaxWriteBytesPerRun?: number;
  private readonly vfsMaxWriteFileBytes?: number;
  private readonly wasmFuel: number;
  private readonly wasmMemoryMb: number;
  private readonly wasmMaxMemoryBytes?: number | (() => number | undefined);
  private readonly resourceGovernor?: ResourceGovernor | null | (() => ResourceGovernor | null | undefined);
  private readonly embedder?: Embedder | null | (() => Embedder | null | undefined);
  private readonly encryptedStore?: EncryptedStore | null | (() => EncryptedStore | null | undefined);
  private readonly trustVerifier?:
    | PluginTrustVerifier
    | null
    | (() => PluginTrustVerifier | null | undefined);
  private readonly communityKeyStore?:
    | PluginTrustVerifier
    | null
    | (() => PluginTrustVerifier | null | undefined);
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private readonly tempDirs = new Set<string>();
  private disposed = false;
  private netEvents: PluginNetBrokerEvent[] = [];

  /**
   * What the network broker allowed and refused in the most recent run that had one, with the
   * reason for each refusal. A plugin only sees a closed connection; this says why.
   */
  get lastNetEvents(): readonly PluginNetBrokerEvent[] {
    return this.netEvents;
  }

  constructor(options: PluginSandboxOptions = {}) {
    this.trustedPublicKeysPem = [
      ...(options.trustedPublicKeysPem ?? DEFAULT_TRUSTED_PLUGIN_KEYS_PEM),
    ];
    this.workspaceDir = options.workspaceDir;
    this.homeDir = options.homeDir;
    this.pluginsDir = options.pluginsDir;
    this.approvedTelemetryDirs = options.approvedTelemetryDirs?.filter(
      (v) => typeof v === "string" && v.trim().length > 0,
    );
    this.approvedRoots = options.approvedRoots?.filter(
      (v) => typeof v === "string" && v.trim().length > 0,
    );
    this.approvedRenderRoots = options.approvedRenderRoots?.filter(
      (v) => typeof v === "string" && v.trim().length > 0,
    );
    this.timeoutMs = Math.max(
      100,
      Math.min(MAX_TIMEOUT_MS, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
    );
    this.memoryMb = Math.max(64, Math.min(1024, Math.trunc(options.memoryMb ?? DEFAULT_MEMORY_MB)));
    this.cpuSeconds = Math.max(
      1,
      Math.min(30, Math.trunc(options.cpuSeconds ?? DEFAULT_CPU_SECONDS)),
    );
    this.costAudit = options.costAudit;
    this.platform = options.platform ?? process.platform;
    this.probeBwrap = options.probeBwrap ?? probeBwrapAvailable;
    this.probeNodeAllowsNet = options.probeNodeAllowsNet ?? probeBwrapNodeAllowsNet;
    this.policyContext = options.policyContext;
    this.maxProcesses = Math.max(
      16,
      Math.min(256, Math.trunc(options.maxProcesses ?? DEFAULT_MAX_PROCESSES)),
    );
    this.maxScratchBytes = Math.max(
      4 * 1024 * 1024,
      Math.min(
        1024 * 1024 * 1024,
        Math.trunc(options.maxScratchBytes ?? DEFAULT_MAX_SCRATCH_BYTES),
      ),
    );
    this.maxFileBytes = Math.max(
      64 * 1024,
      Math.min(1024 * 1024 * 1024, Math.trunc(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES)),
    );
    this.maxOpenFiles = Math.max(
      64,
      Math.min(4096, Math.trunc(options.maxOpenFiles ?? DEFAULT_MAX_OPEN_FILES)),
    );
    this.resolveHost = options.resolveHost;
    this.reservedLoopbackPorts = options.reservedLoopbackPorts;
    this.exclusionPolicy = options.exclusionPolicy;
    this.wasmtimeBin = options.wasmtimeBin;
    this.bundledAppDir = options.bundledAppDir;
    this.expectedWasmtimeSha256 = options.expectedWasmtimeSha256;
    this.wasmtimeChecksumManifest = options.wasmtimeChecksumManifest;
    this.probeWasmtime = options.probeWasmtime;
    this.transientDirs = options.transientDirs;
    this.transientScratchDir = options.transientScratchDir;
    this.wasmActiveProcessRegistry = options.wasmActiveProcessRegistry;
    this.vfsMaxWriteBytesPerRun = options.vfsMaxWriteBytesPerRun;
    this.vfsMaxWriteFileBytes = options.vfsMaxWriteFileBytes;
    this.wasmFuel = Math.max(
      MIN_WASM_FUEL,
      Math.min(MAX_WASM_FUEL, Math.trunc(options.wasmFuel ?? DEFAULT_WASM_FUEL)),
    );
    this.wasmMemoryMb = Math.max(
      8,
      Math.min(MAX_WASM_MEMORY_MB, Math.trunc(options.wasmMemoryMb ?? DEFAULT_WASM_MEMORY_MB)),
    );
    this.wasmMaxMemoryBytes = options.wasmMaxMemoryBytes;
    this.resourceGovernor = options.resourceGovernor;
    this.embedder = options.embedder;
    this.encryptedStore = options.encryptedStore;
    this.trustVerifier = options.trustVerifier;
    this.communityKeyStore = options.communityKeyStore;
  }

  private blockedResult(reason: string): PluginSandboxResult {
    return {
      ok: false,
      blocked: true,
      timedOut: false,
      isolated: false,
      sandboxBackend: "none",
      reason: withoutSecrets(reason),
      error: withoutSecrets(reason),
    };
  }

  private buildPolicyContext(evalContext?: PolicyContext): PolicyContext {
    if (evalContext) return evalContext;
    if (this.policyContext) return this.policyContext;
    return {
      workspace: this.workspaceDir ?? process.cwd(),
      ...(this.homeDir ? { home: this.homeDir } : {}),
    };
  }

  private async validateEntryPath(entryPath: string): Promise<string | null> {
    if (!entryPath.trim() || entryPath.includes("\0")) {
      return "Plugin entryPath is invalid.";
    }
    const ctx = this.buildPolicyContext();
    const resolvedInput = isAbsolute(entryPath)
      ? resolve(entryPath)
      : resolve(this.pluginsDir ?? this.workspaceDir ?? process.cwd(), entryPath);
    const realEntry = await realpath(resolvedInput).catch(() => resolvedInput);
    const pluginsDir = this.pluginsDir;
    const realPluginsDir = pluginsDir
      ? await realpath(pluginsDir).catch(() => resolve(pluginsDir))
      : null;
    // The host chooses where the plugins folder lives, so only the part of the entry path the
    // bundle controls (below that folder) is judged by the sensitive-name patterns; her own data
    // folders are refused wherever they are. Judging the whole path refused every bundled plugin
    // when the app ran from a checkout under a `.claude/` folder.
    const insidePluginsDir = realPluginsDir !== null && isInside(realEntry, realPluginsDir);
    const privateEntry = insidePluginsDir
      ? isSensitivePath(relative(realPluginsDir, realEntry)) ||
        isInsidePrivateDir(resolvedInput, ctx) ||
        isInsidePrivateDir(realEntry, ctx)
      : isPrivatePath(resolvedInput, ctx) || isPrivatePath(realEntry, ctx);
    if (privateEntry) {
      return "Refused loading plugin entry from a private path.";
    }
    if (realPluginsDir !== null) {
      const allowedInPlugins = insidePluginsDir;
      const wsDir = this.workspaceDir;
      const allowedInWorkspace = wsDir
        ? isInside(realEntry, await realpath(wsDir).catch(() => resolve(wsDir)))
        : false;
      if (!allowedInPlugins && !allowedInWorkspace) {
        return "Refused plugin entryPath escaping pluginsDir.";
      }
    }
    return null;
  }

  private recordAudit(manifest: PluginManifest, request: PluginSandboxExecuteRequest): void {
    const audit = typeof this.costAudit === "function" ? this.costAudit() : this.costAudit;
    if (!audit) return;
    audit.record({
      taskId: request.taskId?.trim() || manifest.id,
      kind: "tool_disclosure",
      sourceKind: "plugin",
      disclosedDataKinds: [...manifest.permissions],
      disclosedTargets: [manifest.id],
      inputTokens: 0,
      outputTokens: 0,
    });
  }

  async execute(request: PluginSandboxExecuteRequest): Promise<PluginSandboxResult> {
    if (this.disposed) {
      return this.blockedResult("PluginSandbox has been disposed.");
    }
    if (request.signal?.aborted) {
      return cancelledResult(request.signal, false, "", "");
    }

    const requestedWasm =
      typeof request.manifest === "object" &&
      request.manifest !== null &&
      (request.manifest as Record<string, unknown>)["runtime"] === "wasm";

    if (!requestedWasm && this.platform !== "linux") {
      return this.blockedResult(
        `Sandboxed plugins are Linux-only (require rootless bubblewrap \`bwrap\`; unsupported on ${this.platform}).`,
      );
    }

    const ctx = this.buildPolicyContext(request.evalContext);
    if (ctx.handsOff === true) {
      return this.blockedResult("Hands-off mode blocks plugin execution.");
    }

    if (!(request.entryBytes instanceof Uint8Array) || request.entryBytes.byteLength === 0) {
      return this.blockedResult("Plugin entryBytes must be non-empty.");
    }
    const maxEntryBytes = requestedWasm ? MAX_WASM_PLUGIN_BYTES : MAX_PLUGIN_BYTES;
    if (request.entryBytes.byteLength > maxEntryBytes) {
      return this.blockedResult(
        `Plugin bundle exceeds maximum size (${request.entryBytes.byteLength} > ${maxEntryBytes} bytes).`,
      );
    }

    if (request.entryPath !== undefined) {
      const entryPathErr = await this.validateEntryPath(request.entryPath);
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      if (entryPathErr) {
        return this.blockedResult(entryPathErr);
      }
    }

    const liveTrustVerifier =
      (typeof this.trustVerifier === "function" ? this.trustVerifier() : this.trustVerifier) ??
      (typeof this.communityKeyStore === "function"
        ? this.communityKeyStore()
        : this.communityKeyStore) ??
      null;

    let verifiedManifest: PluginManifest;
    let trustTier: WasmPluginTrustTier;
    let publisherKeyId: string | undefined;
    let publisherFingerprintSha256: string | undefined;

    if (liveTrustVerifier) {
      const trustVerified = await liveTrustVerifier.verifyPluginBundle(
        {
          manifest: request.manifest,
          ...(request.manifestBytes ? { manifestBytes: request.manifestBytes } : {}),
          ...(request.signature !== undefined ? { signature: request.signature } : {}),
          entryBytes: request.entryBytes,
          ...(request.evalContext ? { evalContext: request.evalContext } : {}),
          ...(request.now ? { now: request.now } : {}),
        },
        { firstPartyPublicKeysPem: this.trustedPublicKeysPem },
      );
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      if (!trustVerified.ok) {
        return this.blockedResult(trustVerified.reason);
      }
      verifiedManifest = trustVerified.manifest;
      trustTier = trustVerified.trustTier;
      if (
        trustVerified.trustTier === "first-party" ||
        trustVerified.trustTier === "community-publisher"
      ) {
        publisherKeyId = trustVerified.publisherKeyId;
        publisherFingerprintSha256 = trustVerified.publisherFingerprintSha256;
      }
      // Critical WASM-only invariant (defense in depth): native JS plugins MUST fail closed
      // on any trust tier other than "first-party".
      if (getPluginRuntime(verifiedManifest) !== "wasm" && trustTier !== "first-party") {
        return this.blockedResult(
          `Native JS plugin "${verifiedManifest.id}" requires a valid first-party Astra release signature; "${trustTier}" is strictly WASM-only.`,
        );
      }
    } else {
      const verified = await verifyThirdPartyPlugin({
        manifest: request.manifest,
        signature: request.signature ?? "",
        entryBytes: request.entryBytes,
        trustedPublicKeysPem: this.trustedPublicKeysPem,
        evalContext: request.evalContext,
      });
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      if (!verified.ok) {
        return this.blockedResult(verified.reason);
      }
      verifiedManifest = verified.manifest;
      trustTier = "first-party";
    }

    const trustMeta: Pick<
      PluginSandboxResult,
      "trustTier" | "publisherKeyId" | "publisherFingerprintSha256"
    > = {
      trustTier,
      ...(publisherKeyId ? { publisherKeyId } : {}),
      ...(publisherFingerprintSha256 ? { publisherFingerprintSha256 } : {}),
    };

    const perms = new Set<PluginPermissionScope>(verifiedManifest.permissions);
    const allowReadWs = perms.has("read_workspace") || perms.has("write_workspace");
    const allowWriteWs = perms.has("write_workspace");
    const allowWeb = perms.has("read_web");
    const allowMcp = perms.has("connect_mcp");

    // Defense-in-depth runtime hard-lock for "dev-unsigned" quarantine:
    // never allow write_workspace, network, hosts, MCP bridges, HTTP, WS, or secrets/settings.
    if (
      trustTier === "dev-unsigned" &&
      (allowWriteWs || allowWeb || allowMcp || verifiedManifest.mcpServer !== undefined)
    ) {
      return this.blockedResult(
        `Dev-unsigned WASM plugin "${verifiedManifest.id}" cannot access write_workspace, network, hosts, HTTP, WebSocket, or MCP bridges.`,
      );
    }

    const reservedPorts = this.reservedLoopbackPorts?.() ?? [];
    const destinationsRes =
      trustTier === "dev-unsigned"
        ? ({ ok: true, destinations: [] } as const)
        : collectPluginNetDestinations(verifiedManifest, {
            allowMcp,
            allowWeb,
            configured: request.networkDestinations,
            reservedLoopbackPorts: reservedPorts,
          });
    if (!destinationsRes.ok) {
      return this.blockedResult(destinationsRes.reason);
    }
    // Offline: what is away from this computer waits, as a remote MCP server the user added
    // does. The broker is not given it, so it cannot be reached however the plugin asks.
    const holdRemote = trustTier === "dev-unsigned" ? null : request.holdRemote?.trim() || null;
    const heldDestinations = holdRemote
      ? destinationsRes.destinations.filter(
          (d) => (d.locality ?? classifyPluginNetLocality(d.host)) !== "this-machine",
        )
      : [];
    const only = request.onlyDestinations ? new Set(request.onlyDestinations) : null;
    const destinations =
      trustTier === "dev-unsigned"
        ? []
        : destinationsRes.destinations.filter(
            (d) =>
              !heldDestinations.includes(d) &&
              (only === null ||
                only.has(`${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`)),
          );
    const allowWebNow = trustTier === "dev-unsigned" ? false : allowWeb && !holdRemote && only === null;
    const declaresNetwork = trustTier === "dev-unsigned" ? false : allowWeb || allowMcp;
    const effectiveSettings = trustTier === "dev-unsigned" ? {} : (request.settings ?? {});
    const useBroker = destinations.length > 0 || allowWebNow;

    if (getPluginRuntime(verifiedManifest) === "wasm") {
      const timeoutMs = Math.max(
        100,
        Math.min(MAX_TIMEOUT_MS, Math.trunc(request.timeoutMs ?? this.timeoutMs)),
      );
      const wasmFuel = Math.max(
        MIN_WASM_FUEL,
        Math.min(MAX_WASM_FUEL, Math.trunc(request.wasmFuel ?? this.wasmFuel)),
      );
      const wasmMemoryMb = Math.max(
        8,
        Math.min(MAX_WASM_MEMORY_MB, Math.trunc(request.wasmMemoryMb ?? this.wasmMemoryMb)),
      );
      let markWasmDone!: () => void;
      const wasmTracker = new Promise<void>((resolveDone) => {
        markWasmDone = resolveDone;
      });
      this.activeExecutions.add(wasmTracker);
      const ac = new AbortController();
      this.activeAbortControllers.add(ac);
      const stopRun = (): void => ac.abort(request.signal?.reason);
      request.signal?.addEventListener("abort", stopRun, { once: true });
      if (request.signal?.aborted) ac.abort(request.signal.reason);

      try {
        if (this.disposed) {
          return this.blockedResult("PluginSandbox has been disposed.");
        }
        this.recordAudit(verifiedManifest, request);
        const liveExclusionPolicy =
          typeof this.exclusionPolicy === "function"
            ? this.exclusionPolicy()
            : this.exclusionPolicy;
        const liveGovernor =
          typeof this.resourceGovernor === "function"
            ? this.resourceGovernor()
            : this.resourceGovernor;
        const liveEmbedder =
          typeof this.embedder === "function" ? this.embedder() : this.embedder;
        const liveEncryptedStore =
          typeof this.encryptedStore === "function"
            ? this.encryptedStore()
            : this.encryptedStore;
        const defaultWasmMaxBytes =
          typeof this.wasmMaxMemoryBytes === "function"
            ? this.wasmMaxMemoryBytes()
            : this.wasmMaxMemoryBytes;
        const wasmMaxMemoryBytes = request.wasmMaxMemoryBytes ?? defaultWasmMaxBytes;
        const liveTransientDirs =
          typeof this.transientDirs === "function"
            ? this.transientDirs()
            : this.transientDirs;
        const liveTransientScratchDir =
          typeof this.transientScratchDir === "function"
            ? this.transientScratchDir()
            : this.transientScratchDir;
        const vfsMaxWriteBytesPerRun = request.vfsMaxWriteBytesPerRun ?? this.vfsMaxWriteBytesPerRun;
        const vfsMaxWriteFileBytes = request.vfsMaxWriteFileBytes ?? this.vfsMaxWriteFileBytes;
        const outcome = await executeWasmPlugin({
          manifest: verifiedManifest,
          entryBytes: request.entryBytes,
          action: request.action ?? "run",
          input: request.input ?? {},
          settings: effectiveSettings,
          trustTier,
          ...(publisherKeyId ? { publisherKeyId } : {}),
          ...(publisherFingerprintSha256 ? { publisherFingerprintSha256 } : {}),
          policyContext: ctx,
          ...(liveExclusionPolicy ? { exclusionPolicy: liveExclusionPolicy } : {}),
          platform: this.platform,
          ...(this.workspaceDir ? { workspaceDir: this.workspaceDir } : {}),
          ...(request.approvedTelemetryDirs ?? this.approvedTelemetryDirs
            ? { approvedTelemetryDirs: request.approvedTelemetryDirs ?? this.approvedTelemetryDirs }
            : {}),
          ...(request.approvedRoots ?? this.approvedRoots
            ? { approvedRoots: request.approvedRoots ?? this.approvedRoots }
            : {}),
          ...(request.approvedRenderRoots ?? this.approvedRenderRoots
            ? { approvedRenderRoots: request.approvedRenderRoots ?? this.approvedRenderRoots }
            : {}),
          destinations,
          allowPublicWeb: allowWebNow,
          declaresNetwork,
          holdRemote: holdRemote
            ? { reason: holdRemote, destinations: heldDestinations, publicWeb: allowWeb }
            : null,
          reservedLoopbackPorts: reservedPorts,
          ...(this.resolveHost ? { resolveHost: this.resolveHost } : {}),
          timeoutMs,
          memoryMb: wasmMemoryMb,
          fuel: wasmFuel,
          ...(request.wasiTarget ? { wasiTarget: request.wasiTarget } : {}),
          ...(wasmMaxMemoryBytes !== undefined ? { wasmMaxMemoryBytes } : {}),
          ...(liveGovernor ? { resourceGovernor: liveGovernor } : {}),
          ...(liveEmbedder ? { embedder: liveEmbedder } : {}),
          ...(request.allowLocalEmbed !== undefined
            ? { allowLocalEmbed: request.allowLocalEmbed }
            : {}),
          ...(liveEncryptedStore ? { encryptedStore: liveEncryptedStore } : {}),
          ...(request.allowKv !== undefined ? { allowKv: request.allowKv } : {}),
          ...(vfsMaxWriteBytesPerRun !== undefined ? { vfsMaxWriteBytesPerRun } : {}),
          ...(vfsMaxWriteFileBytes !== undefined ? { vfsMaxWriteFileBytes } : {}),
          ...(liveTransientDirs ? { transientDirs: liveTransientDirs } : {}),
          ...(liveTransientScratchDir ? { transientScratchDir: liveTransientScratchDir } : {}),
          ...(this.wasmActiveProcessRegistry
            ? { activeProcessRegistry: this.wasmActiveProcessRegistry }
            : {}),
          ...(this.wasmtimeBin ? { wasmtimeBin: this.wasmtimeBin } : {}),
          ...(this.bundledAppDir ? { bundledAppDir: this.bundledAppDir } : {}),
          ...(this.expectedWasmtimeSha256
            ? { expectedWasmtimeSha256: this.expectedWasmtimeSha256 }
            : {}),
          ...(this.wasmtimeChecksumManifest
            ? { wasmtimeChecksumManifest: this.wasmtimeChecksumManifest }
            : {}),
          ...(this.probeWasmtime ? { probeWasmtime: this.probeWasmtime } : {}),
          signal: ac.signal,
        });
        this.netEvents = [...outcome.netEvents];
        const { netEvents: _ignoredEvents, ...sandboxResult } = outcome;
        void _ignoredEvents;
        return { ...sandboxResult, ...trustMeta };
      } finally {
        request.signal?.removeEventListener("abort", stopRun);
        this.activeAbortControllers.delete(ac);
        this.activeExecutions.delete(wasmTracker);
        markWasmDone();
      }
    }

    if (this.platform !== "linux") {
      return this.blockedResult(
        `Sandboxed plugins are Linux-only (require rootless bubblewrap \`bwrap\`; unsupported on ${this.platform}).`,
      );
    }

    if (!(await this.probeBwrap())) {
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      return this.blockedResult(
        "Rootless bubblewrap (`bwrap`) sandbox is unavailable; refusing unsandboxed execution.",
      );
    }
    if (this.disposed) {
      return this.blockedResult("PluginSandbox has been disposed.");
    }

    const timeoutMs = Math.max(
      100,
      Math.min(MAX_TIMEOUT_MS, Math.trunc(request.timeoutMs ?? this.timeoutMs)),
    );

    const scratchDir = await mkdtemp(join(tmpdir(), "astra-plugin-sbox-"));
    this.tempDirs.add(scratchDir);

    let markExecDone!: () => void;
    const execTracker = new Promise<void>((resolveDone) => {
      markExecDone = resolveDone;
    });
    this.activeExecutions.add(execTracker);
    let broker: PluginNetBroker | null = null;
    let brokerDir: string | null = null;

    try {
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      const entryFilename = "__plugin_entry__.mjs";
      const runnerFilename = "__plugin_runner__.mjs";
      const resultFilename = "__plugin_result__.json";

      await writeFile(join(scratchDir, entryFilename), request.entryBytes, { mode: 0o600 });

      if (useBroker) {
        try {
          brokerDir = await makeBrokerSocketDir();
          const socketPath = join(brokerDir, NET_BROKER_SOCKET);
          if (socketPath.length > MAX_SOCKET_PATH_LENGTH) {
            throw new Error(`socket path "${socketPath}" is too long`);
          }
          broker = await PluginNetBroker.listen({
            socketPath,
            destinations,
            allowPublicWeb: allowWebNow,
            reservedLoopbackPorts: reservedPorts,
            ...(this.resolveHost ? { resolveHost: this.resolveHost } : {}),
          });
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          return this.blockedResult(`Plugin network broker could not start: ${why}`);
        }
      }

      const guardSrc = buildNetworkGuardSource({
        brokerSocketPath: broker ? `/work/${NET_BROKER_SOCKET}` : null,
        declaresNetwork: allowWeb || allowMcp,
        destinations,
        allowPublicWeb: allowWebNow,
        held: holdRemote
          ? { reason: holdRemote, destinations: heldDestinations, publicWeb: allowWeb }
          : null,
      });

      this.recordAudit(verifiedManifest, request);

      const sanitizeConfiguredRoots = async (
        rawRoots: readonly string[] | undefined,
      ): Promise<string[]> => {
        if (!rawRoots || rawRoots.length === 0) return [];
        const out: string[] = [];
        for (const raw of rawRoots) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const resolved = resolve(trimmed);
          const real = await realpath(resolved).catch(() => resolved);
          if (
            isPrivatePath(trimmed, ctx) ||
            isPrivatePath(resolved, ctx) ||
            isPrivatePath(real, ctx)
          ) {
            throw new Error(`Refused private configured plugin root "${trimmed}".`);
          }
          if (!out.includes(resolved)) out.push(resolved);
        }
        return out;
      };

      const resolvedWorkspace =
        allowReadWs && this.workspaceDir ? resolve(this.workspaceDir) : undefined;
      const telemetryDirs = allowReadWs
        ? await sanitizeConfiguredRoots(request.approvedTelemetryDirs ?? this.approvedTelemetryDirs)
        : [];
      const configuredVaultRoots = await sanitizeConfiguredRoots(
        request.approvedRoots ?? this.approvedRoots,
      );
      const vaultRoots =
        allowReadWs && configuredVaultRoots.length > 0
          ? configuredVaultRoots
          : resolvedWorkspace
            ? [resolvedWorkspace]
            : undefined;
      const configuredRenderRoots = await sanitizeConfiguredRoots(
        request.approvedRenderRoots ?? this.approvedRenderRoots,
      );
      const renderRoots =
        allowReadWs && configuredRenderRoots.length > 0
          ? configuredRenderRoots
          : resolvedWorkspace
            ? [resolvedWorkspace]
            : undefined;

      const execContext = {
        action: request.action ?? "run",
        ...(resolvedWorkspace ? { workspaceDir: resolvedWorkspace } : {}),
        ...(telemetryDirs.length > 0 ? { approvedTelemetryDirs: telemetryDirs } : {}),
        ...(vaultRoots && vaultRoots.length > 0 ? { approvedRoots: vaultRoots } : {}),
        ...(renderRoots && renderRoots.length > 0 ? { approvedRenderRoots: renderRoots } : {}),
        settings: { ...request.settings },
      };

      const runnerSrc = [
        guardSrc,
        `import { writeFileSync } from "node:fs";`,
        `const payload = ${JSON.stringify({
          action: request.action ?? "run",
          input: request.input ?? {},
          context: execContext,
        })};`,
        `try {`,
        `  const mod = await import(${JSON.stringify(`/work/${entryFilename}`)});`,
        `  const fn = typeof mod.execute === "function" ? mod.execute : typeof mod.run === "function" ? mod.run : typeof mod.default === "function" ? mod.default : null;`,
        `  if (!fn) throw new Error("Plugin module does not export an execute/run/default function.");`,
        `  const out = await fn(payload.input, payload.context);`,
        `  writeFileSync(${JSON.stringify(`/work/${resultFilename}`)}, JSON.stringify({ ok: true, result: out }), "utf8");`,
        `} catch (err) {`,
        `  const baseMsg = err instanceof Error ? (err.message || (Array.isArray(err.errors) ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ") : "") || err.code || err.name) : String(err);`,
        `  const msg = err instanceof Error && err.cause instanceof Error && !baseMsg.includes(err.cause.message) ? \`\${baseMsg}: \${err.cause.message}\` : baseMsg;`,
        `  writeFileSync(${JSON.stringify(`/work/${resultFilename}`)}, JSON.stringify({ ok: false, error: msg }), "utf8");`,
        `  process.exitCode = 1;`,
        `}`,
      ].join("\n");
      await writeFile(join(scratchDir, runnerFilename), runnerSrc, {
        encoding: "utf8",
        mode: 0o600,
      });

      const extraBinds: SandboxExtraBind[] = [];
      const allowFsRead: string[] = ["/work"];
      const allowFsWrite: string[] = ["/work"];

      if (broker) {
        // Names are resolved by the broker outside the sandbox, so no resolver files are
        // mounted; certificate stores are, for TLS that stays end to end through the broker.
        for (const certPath of CA_CERTIFICATE_PATHS) {
          if (existsSync(certPath)) {
            extraBinds.push({ hostPath: certPath, containerPath: certPath, readOnly: true });
          }
        }
      }

      if (allowReadWs && this.workspaceDir && existsSync(this.workspaceDir)) {
        const resolvedWs = resolve(this.workspaceDir);
        const realWs = await realpath(resolvedWs).catch(() => resolvedWs);
        extraBinds.push({
          hostPath: realWs,
          containerPath: resolvedWs,
          readOnly: !allowWriteWs,
        });
        allowFsRead.push(resolvedWs);
        if (realWs !== resolvedWs) {
          extraBinds.push({
            hostPath: realWs,
            containerPath: realWs,
            readOnly: !allowWriteWs,
          });
          allowFsRead.push(realWs);
        }
        if (allowWriteWs) {
          allowFsWrite.push(resolvedWs);
          if (realWs !== resolvedWs) allowFsWrite.push(realWs);
        }
      }

      if (allowReadWs) {
        const extraHostRoots = new Set<string>([
          ...telemetryDirs,
          ...configuredVaultRoots,
          ...configuredRenderRoots,
        ]);
        for (const dir of extraHostRoots) {
          if (!existsSync(dir)) continue;
          const resolvedDir = resolve(dir);
          const realDir = await realpath(resolvedDir).catch(() => resolvedDir);
          if (
            resolvedWorkspace &&
            (isInside(resolvedDir, resolvedWorkspace) || isInside(realDir, resolvedWorkspace))
          ) {
            continue;
          }
          const dirWrite = allowWriteWs && configuredRenderRoots.includes(dir);
          extraBinds.push({
            hostPath: realDir,
            containerPath: resolvedDir,
            readOnly: !dirWrite,
          });
          allowFsRead.push(resolvedDir);
          if (realDir !== resolvedDir) {
            extraBinds.push({
              hostPath: realDir,
              containerPath: realDir,
              readOnly: !dirWrite,
            });
            allowFsRead.push(realDir);
          }
          if (dirWrite) {
            allowFsWrite.push(resolvedDir);
            if (realDir !== resolvedDir) allowFsWrite.push(realDir);
          }
        }
      }

      // On Node versions whose permission model gates sockets, the broker's Unix socket needs
      // `--allow-net`; the namespace has no other route, so it grants nothing more.
      const allowNetInBwrap = (allowWeb || allowMcp) && (await this.probeNodeAllowsNet());
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      const nodeExecArgs = [
        "--permission",
        ...(allowNetInBwrap ? ["--allow-net"] : []),
        ...allowFsRead.map((p) => `--allow-fs-read=${p}`),
        ...allowFsWrite.map((p) => `--allow-fs-write=${p}`),
      ];

      // The result file is the one host file the run writes (RLIMIT_FSIZE bounds it).
      await writeFile(join(scratchDir, resultFilename), "", { mode: 0o600 });
      const args = buildBwrapArgs({
        runtime: "node",
        scratchDir,
        scriptFilename: runnerFilename,
        tmpSizeBytes: this.maxScratchBytes,
        workTmpfs: {
          sizeBytes: this.maxScratchBytes,
          files: [
            { hostPath: join(scratchDir, entryFilename), name: entryFilename },
            { hostPath: join(scratchDir, runnerFilename), name: runnerFilename },
            { hostPath: join(scratchDir, resultFilename), name: resultFilename, writable: true },
            ...(broker && brokerDir
              ? [
                  {
                    hostPath: join(brokerDir, NET_BROKER_SOCKET),
                    name: NET_BROKER_SOCKET,
                    writable: true,
                  },
                ]
              : []),
          ],
        },
        inputMounts: [],
        extraBinds,
        // Always an empty network namespace; declared destinations go through the broker.
        allowNetwork: false,
        nodeExecArgs,
        cpuSeconds: this.cpuSeconds,
        memoryMb: this.memoryMb,
        extraLimits: {
          nodeDataBytes: (NODE_DATA_BASELINE_MB + this.memoryMb) * 1024 * 1024,
          ...(isSetuidBwrap() ? {} : { maxProcesses: this.maxProcesses }),
          maxFileBytes: this.maxFileBytes,
          maxOpenFiles: this.maxOpenFiles,
          noCoreDumps: true,
        },
      });

      const ac = new AbortController();
      this.activeAbortControllers.add(ac);
      // The caller's stop kills the sandbox as disposing does.
      const stopRun = (): void => ac.abort();
      request.signal?.addEventListener("abort", stopRun, { once: true });
      if (request.signal?.aborted) ac.abort();
      let outcome;
      try {
        outcome = await runBwrapCommand(args, {
          scratchDir,
          wallMs: timeoutMs,
          signal: ac.signal,
        });
      } finally {
        request.signal?.removeEventListener("abort", stopRun);
        this.activeAbortControllers.delete(ac);
      }

      const stdout = withoutSecrets(outcome.stdout);
      const stderr = withoutSecrets(outcome.stderr);

      // Stopped before it wrote its answer: it did not finish. One that finished just as the
      // stop came keeps its answer, so a resumed run does not do the work twice.
      if (request.signal?.aborted) {
        const written = await readFile(join(scratchDir, resultFilename), "utf8").catch(() => "");
        if (!written) return cancelledResult(request.signal, true, stdout, stderr);
      }

      if (outcome.timedOut) {
        return {
          ok: false,
          blocked: false,
          timedOut: true,
          isolated: true,
          sandboxBackend: "bwrap",
          stdout,
          stderr,
          reason: `Plugin execution timed out after ${timeoutMs}ms.`,
          error: `Plugin execution timed out after ${timeoutMs}ms.`,
        };
      }

      const rawResult = await readFile(join(scratchDir, resultFilename), "utf8").catch(() => null);
      if (rawResult !== null && rawResult !== "") {
        try {
          const parsed = JSON.parse(rawResult) as {
            ok?: boolean;
            result?: unknown;
            error?: string;
          };
          if (parsed.ok) {
            const clean = scrubUnknown(parsed.result);
            return {
              ok: true,
              blocked: false,
              timedOut: false,
              isolated: true,
              sandboxBackend: "bwrap",
              ...trustMeta,
              result: clean,
              output: clean,
              stdout,
              stderr,
            };
          }
          const errMsg = withoutSecrets(
            parsed.error || stderr || `Plugin exited with status ${String(outcome.exitCode)}.`,
          );
          return {
            ok: false,
            blocked: /ERR_ACCESS_DENIED|denied|permission/i.test(errMsg),
            timedOut: false,
            isolated: true,
            sandboxBackend: "bwrap",
            stdout,
            stderr,
            reason: errMsg,
            error: errMsg,
          };
        } catch {
          // fall through to generic non-zero exit handling
        }
      }

      const limitHit = describeLimitExit(outcome.exitCode, stderr, {
        cpuSeconds: this.cpuSeconds,
        memoryMb: this.memoryMb,
        maxFileBytes: this.maxFileBytes,
      });
      const fallbackErr = withoutSecrets(
        limitHit ?? (stderr || `Plugin exited with status ${String(outcome.exitCode)}.`),
      );
      return {
        ok: false,
        blocked: limitHit === null && /ERR_ACCESS_DENIED|denied|permission/i.test(fallbackErr),
        timedOut: false,
        isolated: true,
        sandboxBackend: "bwrap",
        stdout,
        stderr,
        reason: fallbackErr,
        error: fallbackErr,
      };
    } finally {
      if (broker) this.netEvents = [...broker.events];
      await broker?.close().catch(() => undefined);
      if (brokerDir) await rm(brokerDir, { recursive: true, force: true }).catch(() => undefined);
      this.tempDirs.delete(scratchDir);
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
      this.activeExecutions.delete(execTracker);
      markExecDone();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const ac of this.activeAbortControllers) {
      ac.abort();
    }
    this.activeAbortControllers.clear();
    await Promise.allSettled([...this.activeExecutions]);
    const dirs = [...this.tempDirs];
    this.tempDirs.clear();
    await Promise.all(
      dirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => undefined)),
    );
  }

  async close(): Promise<void> {
    await this.dispose();
  }
}
