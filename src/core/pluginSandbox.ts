import { execFile, type ExecException } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CostAuditLog } from "./costAudit.ts";
import {
  buildBwrapArgs,
  buildBwrapNodeProbeEnv,
  probeBwrapAvailable,
  runBwrapCommand,
  type SandboxExtraBind,
} from "./microSandbox.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  verifyThirdPartyPlugin,
  type PluginManifest,
  type PluginPermissionScope,
  type PluginTrustMode,
} from "./pluginSdk.ts";
import { DEFAULT_TRUSTED_PLUGIN_KEYS_PEM } from "./pluginSigning.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";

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
}

export interface PluginSandboxExecuteRequest {
  manifest: unknown;
  signature: string;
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
}

export interface PluginSandboxResult {
  ok: boolean;
  blocked: boolean;
  timedOut: boolean;
  isolated: boolean;
  sandboxBackend: "bwrap" | "none";
  result?: unknown;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  reason?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MEMORY_MB = 512;
const DEFAULT_CPU_SECONDS = 15;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;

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

function buildNetworkGuardSource(options: {
  allowWeb: boolean;
  allowMcp: boolean;
  allowedLanHosts: readonly string[];
}): string {
  const { allowWeb, allowMcp, allowedLanHosts } = options;
  return `
import { createRequire } from "node:module";
import { syncBuiltinESMExports } from "node:module";

const allowWeb = ${JSON.stringify(allowWeb)};
const allowMcp = ${JSON.stringify(allowMcp)};
const allowedLanHosts = new Set(${JSON.stringify(allowedLanHosts.map((h) => h.toLowerCase()))});

function parseIpv6Groups(raw) {
  let addr = String(raw || "").trim().replace(/^\\[(.*)\\]$/, "$1").toLowerCase().split("%")[0].replace(/\\.+$/, "");
  if (!addr || !addr.includes(":")) return null;
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(tail);
    if (!v4) return null;
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = addr.slice(0, lastColon + 1) + hi + ":" + lo;
  }
  const doubleColons = addr.split("::");
  if (doubleColons.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const segs = part.split(":");
    const out = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(Number.parseInt(s, 16));
    }
    return out;
  };
  if (doubleColons.length === 2) {
    const left = parsePart(doubleColons[0]);
    const right = parsePart(doubleColons[1]);
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeros = new Array(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }
  const groups = parsePart(addr);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function normalizeMappedIpv4(rawHost) {
  const host = String(rawHost || "").trim().replace(/^\\[(.*)\\]$/, "$1").toLowerCase().split("%")[0].replace(/\\.+$/, "");
  const groups = parseIpv6Groups(host);
  if (!groups) return host;
  const allZeroPrefix5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (allZeroPrefix5 && groups[5] === 0xffff) {
    const hi = groups[6];
    const lo = groups[7];
    return ((hi >>> 8) & 0xff) + "." + (hi & 0xff) + "." + ((lo >>> 8) & 0xff) + "." + (lo & 0xff);
  }
  if (allZeroPrefix5 && groups[5] === 0) {
    if (groups[6] === 0 && groups[7] === 0) return "::";
    if (groups[6] === 0 && groups[7] === 1) return "::1";
    const hi = groups[6];
    const lo = groups[7];
    return ((hi >>> 8) & 0xff) + "." + (hi & 0xff) + "." + ((lo >>> 8) & 0xff) + "." + (lo & 0xff);
  }
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return "fe80:" + groups.slice(1).map((g) => g.toString(16)).join(":");
  }
  return groups.map((g) => g.toString(16)).join(":");
}

function isLanHostAllowed(rawHost) {
  const host = normalizeMappedIpv4(rawHost);
  if (!host) return false;
  if (
    host === "metadata.google.internal" ||
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    host.startsWith("0.") ||
    host.startsWith("fe80:") ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    host === "::" ||
    host === "::0" ||
    host === "0:0:0:0:0:0:0:0" ||
    /^(?:0{1,4}:){7}0{1,4}$/.test(host) ||
    /^::0+$/.test(host)
  ) {
    return false;
  }
  if (allowedLanHosts.size > 0 && allowedLanHosts.has(host)) return true;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal")) {
    return true;
  }
  const v4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  const c = Number(v4[3]);
  const d = Number(v4[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function assertTargetAllowed(rawUrlOrHost) {
  if (allowWeb) return;
  if (!allowMcp) {
    const err = new Error("Plugin network access denied: missing read_web or connect_mcp permission.");
    err.code = "ERR_ACCESS_DENIED";
    throw err;
  }
  let host = String(rawUrlOrHost || "").trim();
  if (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      host = "";
    }
  }
  if (!isLanHostAllowed(host)) {
    const err = new Error("Plugin connect_mcp network access denied for non-LAN host.");
    err.code = "ERR_ACCESS_DENIED";
    throw err;
  }
}

if (!allowWeb) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url || "";
    assertTargetAllowed(url);
    try {
      return await origFetch(input, init);
    } catch (err) {
      if (err && typeof err === "object" && err.cause && err.cause.code === "ERR_ACCESS_DENIED") {
        throw err.cause;
      }
      throw err;
    }
  };
  if (typeof globalThis.WebSocket === "function") {
    const OrigWebSocket = globalThis.WebSocket;
    class GuardedWebSocket extends OrigWebSocket {
      constructor(url, protocols) {
        const urlStr = url instanceof URL ? url.toString() : String(url ?? "");
        assertTargetAllowed(urlStr);
        if (protocols !== undefined) {
          super(urlStr, protocols);
        } else {
          super(urlStr);
        }
      }
    }
    try {
      Object.defineProperty(globalThis, "WebSocket", {
        value: GuardedWebSocket,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    } catch {
      globalThis.WebSocket = GuardedWebSocket;
    }
  }
  const require = createRequire(import.meta.url);
  const SENSITIVE_OPTION_KEYS = [
    "host",
    "hostname",
    "port",
    "path",
    "socketPath",
    "localAddress",
    "localPort",
    "family",
    "hints",
    "lookup",
    "fd",
    "protocol",
    "servername",
    "href",
    "origin",
    "createConnection",
    "agent",
    "signal",
    "socket",
    "auth",
    "autoSelectFamily",
    "autoSelectFamilyAttemptTimeout",
  ];
  const STRING_OPTION_KEYS = [
    "host",
    "hostname",
    "path",
    "socketPath",
    "localAddress",
    "protocol",
    "servername",
    "href",
    "origin",
  ];
  const sanitizeOptionsObject = (obj) => {
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return obj;
    for (const ownKey of Object.getOwnPropertyNames(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, ownKey);
      if (desc && (desc.get || desc.set)) {
        const err = new Error("Plugin connect_mcp network access denied: getter options property is not allowed.");
        err.code = "ERR_ACCESS_DENIED";
        throw err;
      }
    }
    let proto = Object.getPrototypeOf(obj);
    while (proto && proto !== Object.prototype) {
      for (const key of SENSITIVE_OPTION_KEYS) {
        const desc = Object.getOwnPropertyDescriptor(proto, key);
        if (desc && (desc.get || desc.set)) {
          const err = new Error("Plugin connect_mcp network access denied: prototype getter options property is not allowed.");
          err.code = "ERR_ACCESS_DENIED";
          throw err;
        }
      }
      proto = Object.getPrototypeOf(proto);
    }
    if (typeof obj.lookup === "function" && !Object.isExtensible(obj)) {
      const err = new Error("Plugin connect_mcp network access denied: non-extensible options.lookup cannot be guarded.");
      err.code = "ERR_ACCESS_DENIED";
      throw err;
    }
    const clean = {};
    for (const key of Object.keys(obj)) {
      clean[key] = obj[key];
    }
    for (const key of SENSITIVE_OPTION_KEYS) {
      if (key in obj && !Object.prototype.hasOwnProperty.call(clean, key)) {
        clean[key] = obj[key];
      }
    }
    for (const sKey of STRING_OPTION_KEYS) {
      const val = clean[sKey];
      if (val !== undefined && val !== null && typeof val !== "string") {
        const err = new Error("Plugin connect_mcp network access denied: non-string network option.");
        err.code = "ERR_ACCESS_DENIED";
        throw err;
      }
    }
    if (clean.port !== undefined && clean.port !== null && typeof clean.port !== "number" && typeof clean.port !== "string") {
      const err = new Error("Plugin connect_mcp network access denied: invalid port option.");
      err.code = "ERR_ACCESS_DENIED";
      throw err;
    }
    if (clean.localPort !== undefined && clean.localPort !== null && typeof clean.localPort !== "number" && typeof clean.localPort !== "string") {
      const err = new Error("Plugin connect_mcp network access denied: invalid localPort option.");
      err.code = "ERR_ACCESS_DENIED";
      throw err;
    }
    return clean;
  };
  const sanitizeConnectArgs = (args) => {
    if (Array.isArray(args[0])) {
      const inner = args[0].map((item) =>
        typeof item === "object" && item !== null && !Array.isArray(item)
          ? sanitizeOptionsObject(item)
          : item,
      );
      for (const sym of Object.getOwnPropertySymbols(args[0])) {
        const desc = Object.getOwnPropertyDescriptor(args[0], sym);
        if (desc && !desc.get && !desc.set) {
          inner[sym] = desc.value;
        }
      }
      return [inner, ...args.slice(1)];
    }
    return args.map((item) =>
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? sanitizeOptionsObject(item)
        : item,
    );
  };
  const LOOKUP_GUARDED = Symbol("astraLookupGuarded");
  const wrapLookupFn = (origLookup) => {
    if (origLookup[LOOKUP_GUARDED]) return origLookup;
    const wrapped = function (hostname, optionsOrCb, maybeCb) {
      const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
      const opts = typeof optionsOrCb === "object" && optionsOrCb !== null ? optionsOrCb : undefined;
      if (typeof cb !== "function") {
        return origLookup.call(this, hostname, optionsOrCb, maybeCb);
      }
      return origLookup.call(this, hostname, ...(opts ? [opts] : []), (err, address, family) => {
        if (err) return cb(err, address, family);
        try {
          if (Array.isArray(address)) {
            for (const item of address) {
              const addr = typeof item === "string" ? item : item?.address;
              assertTargetAllowed(addr || "");
            }
          } else {
            assertTargetAllowed(address || "");
          }
        } catch (guardErr) {
          return cb(guardErr);
        }
        return cb(null, address, family);
      });
    };
    wrapped[LOOKUP_GUARDED] = true;
    return wrapped;
  };
  const guardLookupOption = (args) => {
    if (allowWeb || !allowMcp) return;
    const targetArgs = Array.isArray(args[0]) ? args[0] : args;
    for (const candidate of targetArgs) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
      const desc = Object.getOwnPropertyDescriptor(candidate, "lookup");
      if (desc && desc.get) {
        const err = new Error("Plugin connect_mcp network access denied: getter options.lookup is not allowed.");
        err.code = "ERR_ACCESS_DENIED";
        throw err;
      }
      if (typeof candidate.lookup === "function" && !candidate.lookup[LOOKUP_GUARDED]) {
        const wrapped = wrapLookupFn(candidate.lookup);
        try {
          Object.defineProperty(candidate, "lookup", {
            value: wrapped,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } catch {
          const err = new Error("Plugin connect_mcp network access denied: non-extensible options.lookup cannot be guarded.");
          err.code = "ERR_ACCESS_DENIED";
          throw err;
        }
      }
    }
  };
  const extractSocketTarget = (args) => {
    const targetArgs = Array.isArray(args[0]) ? args[0] : args;
    const first = targetArgs[0];
    const second = targetArgs[1];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      if (first.path || first.socketPath) return "";
      if (first.host !== undefined && first.host !== null && first.host !== "") {
        return typeof first.host === "string" ? first.host : "";
      }
      if (first.hostname !== undefined && first.hostname !== null && first.hostname !== "") {
        return typeof first.hostname === "string" ? first.hostname : "";
      }
      if (first.port !== undefined && first.port !== null && first.port !== "") {
        return "localhost";
      }
      return "";
    }
    if (typeof first === "number" || (typeof first === "string" && /^\\d+$/.test(first.trim()))) {
      if (typeof second === "string") {
        return second === "" ? "localhost" : second;
      }
      if (typeof second === "object" && second !== null) {
        if (second.path || second.socketPath) return "";
        if (second.host || second.hostname) return second.host || second.hostname;
      }
      return "localhost";
    }
    return "";
  };
  for (const modName of ["node:http", "node:https"]) {
    try {
      const mod = require(modName);
      for (const fnName of ["request", "get"]) {
        const orig = mod[fnName];
        if (typeof orig === "function") {
          mod[fnName] = (...args) => {
            const cleanArgs = [...args];
            const first = cleanArgs[0];
            const second = cleanArgs[1];
            if (typeof first === "string" || first instanceof URL) {
              const urlStr = first instanceof URL ? first.toString() : first;
              cleanArgs[0] = urlStr;
              if (typeof second === "object" && second !== null) {
                const cleanSecond = sanitizeOptionsObject(second);
                cleanArgs[1] = cleanSecond;
                if (cleanSecond.socketPath) {
                  assertTargetAllowed("");
                }
                if (cleanSecond.host || cleanSecond.hostname) {
                  assertTargetAllowed(cleanSecond.host || cleanSecond.hostname);
                }
                guardLookupOption([cleanSecond]);
              }
              assertTargetAllowed(urlStr);
            } else if (typeof first === "object" && first !== null) {
              const cleanFirst = sanitizeOptionsObject(first);
              cleanArgs[0] = cleanFirst;
              if (cleanFirst.socketPath) {
                assertTargetAllowed("");
              } else {
                const target =
                  cleanFirst.hostname ||
                  cleanFirst.host ||
                  (cleanFirst.port !== undefined && cleanFirst.port !== null && cleanFirst.port !== "" ? "localhost" : "");
                assertTargetAllowed(target);
              }
              guardLookupOption([cleanFirst]);
            } else {
              assertTargetAllowed("");
            }
            return orig.apply(mod, cleanArgs);
          };
        }
      }
    } catch {}
  }
  try {
    const netMod = require("node:net");
    for (const fnName of ["connect", "createConnection"]) {
      const orig = netMod[fnName];
      if (typeof orig === "function") {
        netMod[fnName] = (...args) => {
          const cleanArgs = sanitizeConnectArgs(args);
          assertTargetAllowed(extractSocketTarget(cleanArgs));
          guardLookupOption(cleanArgs);
          return orig.apply(netMod, cleanArgs);
        };
      }
    }
    const origSocketConnect = netMod.Socket?.prototype?.connect;
    if (typeof origSocketConnect === "function") {
      netMod.Socket.prototype.connect = function (...args) {
        const cleanArgs = sanitizeConnectArgs(args);
        assertTargetAllowed(extractSocketTarget(cleanArgs));
        guardLookupOption(cleanArgs);
        return origSocketConnect.apply(this, cleanArgs);
      };
    }
  } catch {}
  try {
    const http2Mod = require("node:http2");
    const origHttp2Connect = http2Mod.connect;
    if (typeof origHttp2Connect === "function") {
      http2Mod.connect = (...args) => {
        const cleanArgs = [...args];
        const first = cleanArgs[0];
        const second = cleanArgs[1];
        if (typeof second === "object" && second !== null) {
          const cleanSecond = sanitizeOptionsObject(second);
          cleanArgs[1] = cleanSecond;
          if (cleanSecond.path || cleanSecond.socketPath) {
            assertTargetAllowed("");
          }
          if (cleanSecond.host || cleanSecond.hostname) {
            assertTargetAllowed(cleanSecond.host || cleanSecond.hostname);
          }
          guardLookupOption([cleanSecond]);
        }
        if (typeof first === "string" || first instanceof URL) {
          const urlStr = first instanceof URL ? first.toString() : first;
          cleanArgs[0] = urlStr;
          assertTargetAllowed(urlStr);
        } else if (typeof first === "object" && first !== null) {
          const cleanFirst = sanitizeOptionsObject(first);
          cleanArgs[0] = cleanFirst;
          if (cleanFirst.path || cleanFirst.socketPath) {
            assertTargetAllowed("");
          } else {
            const target =
              cleanFirst.hostname ||
              cleanFirst.host ||
              (cleanFirst.port !== undefined && cleanFirst.port !== null && cleanFirst.port !== "" ? "localhost" : "");
            assertTargetAllowed(target);
          }
          guardLookupOption([cleanFirst]);
        } else {
          assertTargetAllowed("");
        }
        return origHttp2Connect.apply(http2Mod, cleanArgs);
      };
    }
  } catch {}
  try {
    const tlsMod = require("node:tls");
    const origTlsConnect = tlsMod.connect;
    if (typeof origTlsConnect === "function") {
      tlsMod.connect = (...args) => {
        const cleanArgs = sanitizeConnectArgs(args);
        const targetArgs = Array.isArray(cleanArgs[0]) ? cleanArgs[0] : cleanArgs;
        const first = targetArgs[0];
        const hasSocket =
          typeof first === "object" && first !== null && !Array.isArray(first) && first.socket && typeof first.socket === "object";
        if (!hasSocket) {
          assertTargetAllowed(extractSocketTarget(cleanArgs));
          for (const candidate of targetArgs) {
            if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
              if (candidate.path || candidate.socketPath) {
                assertTargetAllowed("");
              }
              if (candidate.host || candidate.hostname) {
                assertTargetAllowed(candidate.host || candidate.hostname);
              }
            }
          }
          guardLookupOption(cleanArgs);
        }
        return origTlsConnect.apply(tlsMod, cleanArgs);
      };
    }
  } catch {}
  try {
    const dgramMod = require("node:dgram");
    const origSocket = dgramMod.createSocket;
    if (typeof origSocket === "function") {
      dgramMod.createSocket = (...args) => {
        if (!allowMcp) {
          assertTargetAllowed("");
        }
        return origSocket.apply(dgramMod, args);
      };
    }
    const dgramProto = dgramMod.Socket?.prototype;
    if (dgramProto) {
      const origDgramConnect = dgramProto.connect;
      if (typeof origDgramConnect === "function") {
        dgramProto.connect = function (port, address, ...rest) {
          const target = typeof address === "string" && address !== "" ? address : (this?.type === "udp6" ? "::1" : "127.0.0.1");
          assertTargetAllowed(target);
          return origDgramConnect.call(this, port, address, ...rest);
        };
      }
      const origDgramConnectSync = dgramProto.connectSync;
      if (typeof origDgramConnectSync === "function") {
        dgramProto.connectSync = function (port, address, ...rest) {
          const target = typeof address === "string" && address !== "" ? address : (this?.type === "udp6" ? "::1" : "127.0.0.1");
          assertTargetAllowed(target);
          return origDgramConnectSync.call(this, port, address, ...rest);
        };
      }
      const origDgramSendto = dgramProto.sendto;
      if (typeof origDgramSendto === "function") {
        dgramProto.sendto = function (...args) {
          const address = args[4];
          assertTargetAllowed(typeof address === "string" && address !== "" ? address : "");
          return origDgramSendto.apply(this, args);
        };
      }
      const origDgramSend = dgramProto.send;
      if (typeof origDgramSend === "function") {
        dgramProto.send = function (...args) {
          let connectedAddr = null;
          try {
            if (typeof this?.remoteAddress === "function") {
              connectedAddr = this.remoteAddress()?.address ?? null;
            }
          } catch {}
          if (connectedAddr !== null) {
            assertTargetAllowed(connectedAddr);
          } else {
            let target = "";
            if (args.length >= 5 && typeof args[4] !== "function") {
              target = args[4] == null || args[4] === "" ? "127.0.0.1" : (typeof args[4] === "string" ? args[4] : "");
            } else if (args.length >= 3 && typeof args[2] === "string") {
              target = args[2] === "" ? "127.0.0.1" : args[2];
            } else if (
              (args.length === 2 && typeof args[1] === "number") ||
              (args.length === 3 && typeof args[1] === "number" && typeof args[2] === "function") ||
              (args.length === 4 && typeof args[1] === "number" && typeof args[2] === "number" && typeof args[3] === "number") ||
              (args.length === 5 && typeof args[4] === "function")
            ) {
              target = "127.0.0.1";
            }
            assertTargetAllowed(target);
          }
          return origDgramSend.apply(this, args);
        };
      }
    }
  } catch {}
  try {
    const dnsMod = require("node:dns");
    const dnsPromisesMod = require("node:dns/promises");
    const parseDnsServerHost = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return "";
      if (s.startsWith("[")) {
        const end = s.indexOf("]");
        return end > 1 ? s.slice(1, end) : s;
      }
      const firstColon = s.indexOf(":");
      const lastColon = s.lastIndexOf(":");
      if (firstColon !== -1 && firstColon === lastColon) {
        return s.slice(0, firstColon);
      }
      return s;
    };
    const assertDnsServersAllowed = (servers) => {
      if (!allowMcp) {
        assertTargetAllowed("");
      }
      if (!Array.isArray(servers)) {
        assertTargetAllowed("");
      }
      for (const srv of servers) {
        assertTargetAllowed(parseDnsServerHost(srv));
      }
    };
    const assertDnsRecordsAllowed = (fnName, records) => {
      if (allowWeb) return;
      if (!allowMcp) assertTargetAllowed("");
      if (!records) return;
      if (fnName === "lookup") {
        if (Array.isArray(records)) {
          for (const item of records) {
            assertTargetAllowed(typeof item === "string" ? item : item?.address || "");
          }
        } else {
          const addr = typeof records === "string" ? records : records?.address || "";
          assertTargetAllowed(addr);
        }
        return;
      }
      if (!Array.isArray(records)) return;
      if (fnName === "resolve4" || fnName === "resolve6") {
        for (const item of records) {
          assertTargetAllowed(typeof item === "string" ? item : item?.address || "");
        }
      } else if (fnName === "resolveCname" || fnName === "resolveNs" || fnName === "resolvePtr") {
        for (const item of records) {
          assertTargetAllowed(typeof item === "string" ? item : "");
        }
      } else if (fnName === "resolveMx") {
        for (const item of records) {
          assertTargetAllowed(item?.exchange || "");
        }
      } else if (fnName === "resolveSrv") {
        for (const item of records) {
          assertTargetAllowed(item?.name || "");
        }
      } else if (fnName === "resolveAny") {
        for (const item of records) {
          if (item && typeof item === "object") {
            if (item.address) assertTargetAllowed(item.address);
            if (item.exchange) assertTargetAllowed(item.exchange);
            if (item.value && (item.type === "CNAME" || item.type === "NS" || item.type === "PTR")) {
              assertTargetAllowed(item.value);
            }
          }
        }
      }
    };
    const DNS_RESOLVE_METHODS = [
      "resolve",
      "resolve4",
      "resolve6",
      "resolveAny",
      "resolveCaa",
      "resolveCname",
      "resolveMx",
      "resolveNaptr",
      "resolveNs",
      "resolvePtr",
      "resolveSoa",
      "resolveSrv",
      "resolveTlsa",
      "resolveTxt",
    ];
    const guardCallbackDnsTarget = (mod, fnName, orig) => {
      if (typeof orig !== "function") return orig;
      return function (target, ...rest) {
        assertTargetAllowed(typeof target === "string" ? target : "");
        const lastIdx = rest.length - 1;
        const cb = lastIdx >= 0 && typeof rest[lastIdx] === "function" ? rest[lastIdx] : null;
        if (cb && !allowWeb) {
          const wrappedCb = function (err, ...cbArgs) {
            if (err) return cb.call(this, err, ...cbArgs);
            try {
              assertDnsRecordsAllowed(fnName, cbArgs[0]);
            } catch (guardErr) {
              return cb.call(this, guardErr);
            }
            return cb.call(this, null, ...cbArgs);
          };
          const nextRest = [...rest];
          nextRest[lastIdx] = wrappedCb;
          return orig.apply(this === mod ? mod : this, [target, ...nextRest]);
        }
        return orig.apply(this === mod ? mod : this, [target, ...rest]);
      };
    };
    const guardPromiseDnsTarget = (mod, fnName, orig) => {
      if (typeof orig !== "function") return orig;
      return async function (target, ...rest) {
        assertTargetAllowed(typeof target === "string" ? target : "");
        const res = await orig.apply(this === mod ? mod : this, [target, ...rest]);
        assertDnsRecordsAllowed(fnName, res);
        return res;
      };
    };

    if (typeof dnsMod.lookup === "function") {
      dnsMod.lookup = guardCallbackDnsTarget(dnsMod, "lookup", dnsMod.lookup);
    }
    if (typeof dnsMod.lookupService === "function") {
      const origLookupService = dnsMod.lookupService;
      dnsMod.lookupService = function (address, port, cb) {
        assertTargetAllowed(typeof address === "string" ? address : "");
        return origLookupService.call(dnsMod, address, port, cb);
      };
    }
    if (typeof dnsMod.reverse === "function") {
      const origReverse = dnsMod.reverse;
      dnsMod.reverse = function (ip, cb) {
        assertTargetAllowed(typeof ip === "string" ? ip : "");
        return origReverse.call(dnsMod, ip, cb);
      };
    }
    if (typeof dnsMod.setServers === "function") {
      const origSetServers = dnsMod.setServers;
      dnsMod.setServers = function (servers) {
        assertDnsServersAllowed(servers);
        return origSetServers.call(dnsMod, servers);
      };
    }
    for (const fnName of DNS_RESOLVE_METHODS) {
      if (typeof dnsMod[fnName] === "function") {
        dnsMod[fnName] = guardCallbackDnsTarget(dnsMod, fnName, dnsMod[fnName]);
      }
    }

    if (typeof dnsPromisesMod.lookup === "function") {
      dnsPromisesMod.lookup = guardPromiseDnsTarget(dnsPromisesMod, "lookup", dnsPromisesMod.lookup);
    }
    if (typeof dnsPromisesMod.lookupService === "function") {
      const origPromiseLookupService = dnsPromisesMod.lookupService;
      dnsPromisesMod.lookupService = async function (address, port) {
        assertTargetAllowed(typeof address === "string" ? address : "");
        return origPromiseLookupService.call(dnsPromisesMod, address, port);
      };
    }
    if (typeof dnsPromisesMod.reverse === "function") {
      const origPromiseReverse = dnsPromisesMod.reverse;
      dnsPromisesMod.reverse = async function (ip) {
        assertTargetAllowed(typeof ip === "string" ? ip : "");
        return origPromiseReverse.call(dnsPromisesMod, ip);
      };
    }
    if (typeof dnsPromisesMod.setServers === "function") {
      const origPromiseSetServers = dnsPromisesMod.setServers;
      dnsPromisesMod.setServers = function (servers) {
        assertDnsServersAllowed(servers);
        return origPromiseSetServers.call(dnsPromisesMod, servers);
      };
    }
    for (const fnName of DNS_RESOLVE_METHODS) {
      if (typeof dnsPromisesMod[fnName] === "function") {
        dnsPromisesMod[fnName] = guardPromiseDnsTarget(dnsPromisesMod, fnName, dnsPromisesMod[fnName]);
      }
    }

    const patchResolverClass = (holder, isPromiseApi) => {
      const OrigResolver = holder?.Resolver;
      if (typeof OrigResolver !== "function") return;
      const proto = OrigResolver.prototype;
      if (proto) {
        for (const fnName of [...DNS_RESOLVE_METHODS, "reverse"]) {
          if (typeof proto[fnName] === "function") {
            proto[fnName] = isPromiseApi
              ? guardPromiseDnsTarget(proto, fnName, proto[fnName])
              : guardCallbackDnsTarget(proto, fnName, proto[fnName]);
          }
        }
        const baseProto = Object.getPrototypeOf(proto);
        if (baseProto) {
          if (typeof baseProto.setServers === "function" && !baseProto.setServers.__astraGuarded) {
            const origBaseSetServers = baseProto.setServers;
            const wrappedSetServers = function (servers) {
              assertDnsServersAllowed(servers);
              return origBaseSetServers.call(this, servers);
            };
            wrappedSetServers.__astraGuarded = true;
            baseProto.setServers = wrappedSetServers;
          }
          if (typeof baseProto.setLocalAddress === "function" && !baseProto.setLocalAddress.__astraGuarded) {
            const origSetLocal = baseProto.setLocalAddress;
            const wrappedSetLocal = function (ipv4, ipv6) {
              if (!allowMcp) assertTargetAllowed("");
              if (ipv4) assertTargetAllowed(ipv4);
              if (ipv6) assertTargetAllowed(ipv6);
              return origSetLocal.call(this, ipv4, ipv6);
            };
            wrappedSetLocal.__astraGuarded = true;
            baseProto.setLocalAddress = wrappedSetLocal;
          }
        }
      }
      class GuardedResolver extends OrigResolver {
        constructor(...args) {
          if (!allowMcp) {
            assertTargetAllowed("");
          }
          super(...args);
        }
      }
      holder.Resolver = GuardedResolver;
    };

    patchResolverClass(dnsMod, false);
    patchResolverClass(dnsPromisesMod, true);
  } catch {}
  syncBuiltinESMExports();
}
`;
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
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private readonly tempDirs = new Set<string>();
  private disposed = false;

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

    if (this.platform !== "linux") {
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
    if (request.entryBytes.byteLength > MAX_PLUGIN_BYTES) {
      return this.blockedResult(
        `Plugin bundle exceeds maximum size (${request.entryBytes.byteLength} > ${MAX_PLUGIN_BYTES} bytes).`,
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

    const verified = await verifyThirdPartyPlugin({
      manifest: request.manifest,
      signature: request.signature,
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
    const verifiedManifest: PluginManifest = verified.manifest;

    const perms = new Set<PluginPermissionScope>(verifiedManifest.permissions);
    const allowReadWs = perms.has("read_workspace") || perms.has("write_workspace");
    const allowWriteWs = perms.has("write_workspace");
    const allowWeb = perms.has("read_web");
    const allowMcp = perms.has("connect_mcp");
    const allowedLanHosts = (verifiedManifest.tools ?? [])
      .map((t) => t.endpointHost)
      .filter((h): h is string => typeof h === "string" && h.length > 0);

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

    try {
      if (this.disposed) {
        return this.blockedResult("PluginSandbox has been disposed.");
      }
      const entryFilename = "__plugin_entry__.mjs";
      const runnerFilename = "__plugin_runner__.mjs";
      const resultFilename = "__plugin_result__.json";

      await writeFile(join(scratchDir, entryFilename), request.entryBytes, { mode: 0o600 });

      const guardSrc = buildNetworkGuardSource({
        allowWeb,
        allowMcp,
        allowedLanHosts,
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

      if (allowWeb || allowMcp) {
        for (const etcFile of ["/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf"]) {
          if (existsSync(etcFile)) {
            const resolvedEtc = await realpath(etcFile).catch(() => etcFile);
            extraBinds.push({
              hostPath: resolvedEtc,
              containerPath: etcFile,
              readOnly: true,
            });
          }
        }
        for (const etcDir of ["/etc/ssl", "/etc/ca-certificates", "/etc/pki"]) {
          if (existsSync(etcDir)) {
            extraBinds.push({
              hostPath: etcDir,
              containerPath: etcDir,
              readOnly: true,
            });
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

      const args = buildBwrapArgs({
        runtime: "node",
        scratchDir,
        scriptFilename: runnerFilename,
        inputMounts: [],
        extraBinds,
        allowNetwork: allowWeb || allowMcp,
        nodeExecArgs,
        cpuSeconds: this.cpuSeconds,
        memoryMb: this.memoryMb,
      });

      const ac = new AbortController();
      this.activeAbortControllers.add(ac);
      let outcome;
      try {
        outcome = await runBwrapCommand(args, {
          scratchDir,
          wallMs: timeoutMs,
          signal: ac.signal,
        });
      } finally {
        this.activeAbortControllers.delete(ac);
      }

      const stdout = withoutSecrets(outcome.stdout);
      const stderr = withoutSecrets(outcome.stderr);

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
      if (rawResult !== null) {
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

      const fallbackErr = withoutSecrets(
        stderr || `Plugin exited with status ${String(outcome.exitCode)}.`,
      );
      return {
        ok: false,
        blocked: /ERR_ACCESS_DENIED|denied|permission/i.test(fallbackErr),
        timedOut: false,
        isolated: true,
        sandboxBackend: "bwrap",
        stdout,
        stderr,
        reason: fallbackErr,
        error: fallbackErr,
      };
    } finally {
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
