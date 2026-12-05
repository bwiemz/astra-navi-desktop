import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";

/**
 * A test run may reach this machine and nothing else.
 *
 * Loading this file changes Node's own network calls, in this process, so that opening a
 * connection to anything but loopback fails at once, before a packet is sent or a name is
 * looked up, and is written down. `tests/setupNetworkGuard.ts` loads it into every test
 * file and fails the test that caused an entry. Node children get it through
 * `NODE_OPTIONS=--import`, which that setup file sets, and write their entries to a file
 * the test reads; this file therefore imports only what Node ships and uses only syntax
 * Node can strip.
 *
 * Loopback is 127.0.0.0/8, ::1, the name `localhost`, and Unix sockets and named pipes.
 * Covered: `net` and `tls` connections (so `http`, `https`, `http2`, `fetch` and
 * `WebSocket`, which are built on them), UDP sends, multicast membership, and DNS, where
 * asking for a real name would give that name to a resolver. Worker threads are started
 * with the guard too. A connection to `localhost` by name has the address the name was
 * looked up as checked as well.
 *
 * What it cannot see is a program that is not Node (ssh, curl, a sandboxed tool), or a
 * Node child given an environment of its own: those are stopped by the kernel in
 * `npm run test:offline`. One case inside Node is not covered either: a UDP socket made
 * with a `lookup` of its own that answers `localhost` with another machine's address.
 */

/** Where children write what was refused in them, one JSON object a line. */
export const GUARD_LOG_ENV = "ASTRA_TEST_NETWORK_GUARD_LOG";
/** The process whose refusals are kept in memory and not in the file: the one running the test. */
export const GUARD_OWNER_ENV = "ASTRA_TEST_NETWORK_GUARD_OWNER";
/** Set to a file to have every process started, and every child the guard loads in, listed there. */
export const GUARD_TRACE_ENV = "ASTRA_TEST_NETWORK_GUARD_TRACE";
export const BLOCKED_CODE = "ERR_TEST_NETWORK_BLOCKED";

export interface BlockedAttempt {
  /** Which call it was, e.g. `net.connect` or `dns.lookup`. */
  kind: string;
  /** Where it was going. */
  destination: string;
  /** Where in the code it was made. */
  stack: string;
  pid: number;
  /** The program, for an entry that came from a child. */
  program: string;
}

interface GuardState {
  attempts: BlockedAttempt[];
  /** Where a WebSocket to `host:port` was asked for; its connection is opened later, from Node's own code. */
  origins: Map<string, string>;
}

const STATE_KEY = Symbol.for("astra-navi.tests.networkGuard");
type WithState = typeof globalThis & { [STATE_KEY]?: GuardState };

const loopback = new net.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/**
 * Whether a host, exactly as Node is given it, is this machine. Node takes a string for an
 * address only when `net.isIP` does, and asks a resolver about anything else, whose answer
 * could be anywhere. So nothing is trimmed or tidied first: `127.0.0.1.`, `[::1]` and
 * ` localhost` are names to Node, and are not this machine here.
 */
export function isLoopbackHost(host: string): boolean {
  if (host.toLowerCase() === "localhost") return true;
  const family = net.isIP(host);
  try {
    if (family === 4) return loopback.check(host, "ipv4");
    // An IPv4 address written as IPv6 (`::ffff:127.0.0.1`) is checked against the IPv4 rule.
    if (family === 6) return loopback.check(host, "ipv6");
  } catch {
    // An address the list cannot read (one with a zone) is not known to be this machine.
  }
  return false;
}

/** Frames of the test runner itself, which say nothing about who opened the connection. */
const RUNNER_FRAME =
  /[\\/]node_modules[\\/](?:vitest|@vitest|tinypool)[\\/]|node:internal\/process\/task_queues/;

/**
 * Gives `error` a stack that starts at whoever called `from` and is deep enough to get
 * through Node's http and tls code to the test, with the test runner's own frames left out.
 */
function deepStack(
  error: Error,
  from: ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown),
): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  try {
    Error.captureStackTrace(error, from);
  } finally {
    Error.stackTraceLimit = limit;
  }
  const kept = (error.stack ?? "").split("\n").filter((line) => !RUNNER_FRAME.test(line));
  error.stack = kept.join("\n");
  return error.stack;
}

function record(kind: string, destination: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `Test network guard: ${kind} to ${destination} was refused. Tests may reach this machine only (127.0.0.0/8, ::1, localhost, Unix sockets).`,
  );
  error.code = BLOCKED_CODE;
  deepStack(error, record);
  const state = (globalThis as WithState)[STATE_KEY];
  const origin = state?.origins.get(destination);
  if (origin !== undefined) state?.origins.delete(destination);
  const attempt: BlockedAttempt = {
    kind,
    destination,
    stack:
      origin === undefined ? (error.stack ?? "") : `${error.stack ?? ""}\nAsked for at:\n${origin}`,
    pid: process.pid,
    program: process.argv.slice(0, 3).join(" "),
  };
  const logFile = process.env[GUARD_LOG_ENV];
  // A worker thread is the owner's process but has a list of its own, which nobody reads.
  const keptInMemory =
    process.env[GUARD_OWNER_ENV] === String(process.pid) && workerThreads.isMainThread;
  if (logFile && !keptInMemory) {
    try {
      appendFileSync(logFile, `${JSON.stringify(attempt)}\n`);
    } catch {
      // A child that cannot see the file (another view of the disk) is still refused.
    }
  }
  state?.attempts.push(attempt);
  return error;
}

function trace(line: string): void {
  const traceFile = process.env[GUARD_TRACE_ENV];
  if (!traceFile) return;
  try {
    appendFileSync(traceFile, `${line}\n`);
  } catch {
    // Listing what ran is a help, not a rule.
  }
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/** Where `socket.connect(...)` is going, read the way Node reads its arguments. */
function connectDestination(args: readonly unknown[]): { host: string; port: string } | null {
  let first = args[0];
  // `net.connect` and `tls.connect` hand over `[options, callback]`, already sorted out.
  if (Array.isArray(first)) first = first[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { host?: unknown; port?: unknown; path?: unknown };
    if (options.path) return null;
    const host = typeof options.host === "string" && options.host ? options.host : "localhost";
    return { host, port: String(options.port ?? "") };
  }
  // A string that is not a port number is the path of a Unix socket or named pipe.
  if (typeof first === "string" && !(Number(first) >= 0)) return null;
  const second = args[1];
  return { host: typeof second === "string" && second ? second : "localhost", port: String(first) };
}

function guardTcp(): void {
  const proto = net.Socket.prototype as unknown as { connect: AnyFunction };
  const realConnect = proto.connect;
  proto.connect = function guardedConnect(this: unknown, ...args: unknown[]): unknown {
    const to = connectDestination(args);
    if (to !== null && !isLoopbackHost(to.host)) {
      const error = record("net.connect", `${to.host}:${to.port}`);
      const socket = this as net.Socket;
      // As a refused connection arrives: an 'error' event on the next turn, never a packet.
      // Until then it is on its way, as a real one would be, so nothing is built on it.
      (socket as { connecting: boolean }).connecting = true;
      process.nextTick(() => socket.destroy(error));
      return socket;
    }
    // By name, so a lookup decides where it really goes.
    if (to !== null && net.isIP(to.host) === 0) {
      return realConnect.apply(this, withCheckedLookup(args, to));
    }
    return realConnect.apply(this, args);
  };
}

/**
 * `localhost` is a name, and what it stands for is decided by a lookup: the system's, or
 * one the caller hands over in `lookup`. Either could answer with an address that is not
 * this machine, so the answer is checked as well, before a connection is opened to it.
 * Gives back the arguments of `connect` with a lookup that does that.
 */
function withCheckedLookup(args: unknown[], to: { host: string; port: string }): unknown[] {
  // Taken now, read only if the answer is refused: by then the stack no longer shows who asked.
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const asked = new Error("connect");
  Error.stackTraceLimit = limit;

  const checked = (given: unknown): AnyFunction => {
    const real = (typeof given === "function" ? given : dns.lookup) as AnyFunction;
    return function checkedLookup(this: unknown, ...lookupArgs: unknown[]): unknown {
      const done = lookupArgs[lookupArgs.length - 1];
      if (typeof done !== "function") return real.apply(this, lookupArgs);
      const answer = (error: unknown, address: unknown, family: unknown): void => {
        const found = Array.isArray(address)
          ? address.map((entry: unknown) => (entry as { address?: unknown } | null)?.address)
          : [address];
        const off = error
          ? undefined
          : found.find((entry) => typeof entry !== "string" || !isLoopbackHost(entry));
        if (error || found.length === 0 || off === undefined) {
          (done as AnyFunction)(error, address, family);
          return;
        }
        const destination = `${to.host}:${to.port} (looked up as ${String(off)})`;
        const stack = (asked.stack ?? "").split("\n").filter((line) => !RUNNER_FRAME.test(line));
        (globalThis as WithState)[STATE_KEY]?.origins.set(destination, stack.join("\n"));
        (done as AnyFunction)(record("net.connect", destination));
      };
      return real.apply(this, [...lookupArgs.slice(0, -1), answer]);
    };
  };

  const first = args[0];
  // `net.connect` and `tls.connect` hand over `[options, callback]`, already sorted out.
  if (Array.isArray(first)) {
    const options = first[0] as Record<string, unknown>;
    first[0] = { ...options, lookup: checked(options["lookup"]) };
    return args;
  }
  if (typeof first === "object" && first !== null) {
    const options = first as Record<string, unknown>;
    return [{ ...options, lookup: checked(options["lookup"]) }, ...args.slice(1)];
  }
  // `connect(port, host, callback)`, where host and callback may each be left out.
  const callback = args.slice(1).find((arg) => typeof arg === "function");
  const options = { port: first, host: to.host, lookup: checked(undefined) };
  return callback === undefined ? [options] : [options, callback];
}

/** The address of `socket.send(...)`, read the way Node reads its arguments. */
function sendAddress(args: readonly unknown[]): { address: unknown; callback: unknown } {
  const [, , length, port, address, callback] = args;
  // The long form: send(message, offset, length, port, address, callback).
  if (address || (port && typeof port !== "function")) return { address, callback };
  // The short form: send(message, port, address, callback).
  return { address: length, callback: typeof length === "function" ? length : port };
}

function guardUdp(): void {
  const proto = dgram.Socket.prototype as unknown as Record<string, AnyFunction>;
  const realSend = proto["send"];
  const realConnect = proto["connect"];
  if (!realSend || !realConnect) throw new Error("node:dgram has no send or connect to guard");

  proto["send"] = function guardedSend(this: unknown, ...args: unknown[]): unknown {
    const { address, callback } = sendAddress(args);
    // No address: a connected socket (checked when it connected) or the default, loopback.
    if (typeof address === "string" && address && !isLoopbackHost(address)) {
      const error = record("dgram.send", address);
      const socket = this as dgram.Socket;
      process.nextTick(() => {
        if (typeof callback === "function") (callback as (err: Error) => void)(error);
        else socket.emit("error", error);
      });
      return undefined;
    }
    return realSend.apply(this, args);
  };

  proto["connect"] = function guardedConnect(this: unknown, ...args: unknown[]): unknown {
    const address = args[1];
    if (typeof address === "string" && address && !isLoopbackHost(address)) {
      const error = record("dgram.connect", `${address}:${String(args[0])}`);
      const socket = this as dgram.Socket;
      const callback = args[2];
      process.nextTick(() => {
        if (typeof callback === "function") (callback as (err: Error) => void)(error);
        else socket.emit("error", error);
      });
      return undefined;
    }
    return realConnect.apply(this, args);
  };

  // Joining a group announces this machine to the local network.
  for (const name of ["addMembership", "addSourceSpecificMembership"]) {
    const real = proto[name];
    if (!real) continue;
    proto[name] = function guardedMembership(this: unknown, ...args: unknown[]): unknown {
      const group = String(name === "addMembership" ? args[0] : args[1]);
      if (isLoopbackHost(group)) return real.apply(this, args);
      throw record(`dgram.${name}`, group);
    };
  }
}

/**
 * Whether asking for this name stays on this machine. `lookup` of an address or of
 * `localhost` does: the system answers both itself. `resolve*` and `reverse` send their
 * question to a name server whatever the name, so they pass only for `localhost` (for
 * `reverse`, a loopback address) and only when every name server they would ask is itself
 * on this machine. `lookupService` passes for a loopback address.
 */
function dnsQuestionIsLocal(method: string, name: unknown, servers: () => string[]): boolean {
  if (typeof name !== "string" || name === "") return method === "lookup";
  if (method === "lookup") return net.isIP(name) !== 0 || name.toLowerCase() === "localhost";
  if (method === "lookupService") return isLoopbackHost(name);
  // The question itself is sent, so it also matters who it is sent to.
  const local = method === "reverse" ? isLoopbackHost(name) : name.toLowerCase() === "localhost";
  return local && servers().every(nameServerIsLoopback);
}

/** A name server as `getServers()` lists it: `127.0.0.53`, `127.0.0.1:5353`, `[::1]:53`. */
function nameServerIsLoopback(server: string): boolean {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(server);
  if (bracketed) return isLoopbackHost(bracketed[1] ?? "");
  return isLoopbackHost(net.isIP(server) !== 0 ? server : server.replace(/:\d+$/, ""));
}

/** The name servers a `resolve*` call would ask: the resolver's own, or the process's. */
function nameServersOf(resolver: unknown): string[] {
  try {
    const own = (resolver as { getServers?: unknown } | null | undefined)?.getServers;
    const listed: unknown = typeof own === "function" ? own.call(resolver) : dns.getServers();
    if (Array.isArray(listed) && listed.length > 0) return listed.map(String);
  } catch {
    // Not known: counted as not this machine, below.
  }
  return ["unknown"];
}

const DNS_METHOD = /^(?:lookup|lookupService|reverse|resolve[A-Za-z0-9]*)$/;

function guardDnsObject(target: object, label: string, promised: boolean): void {
  const holder = target as Record<string, unknown>;
  for (const method of Object.getOwnPropertyNames(holder)) {
    if (!DNS_METHOD.test(method)) continue;
    const real = holder[method];
    if (typeof real !== "function") continue;
    const realCall = real as AnyFunction;
    const guarded = function guardedDns(this: unknown, ...args: unknown[]): unknown {
      if (dnsQuestionIsLocal(method, args[0], () => nameServersOf(this))) {
        return realCall.apply(this, args);
      }
      const error = record(`${label}.${method}`, String(args[0]));
      if (promised) return Promise.reject(error);
      const callback = args[args.length - 1];
      if (typeof callback === "function") {
        process.nextTick(() => (callback as (err: Error) => void)(error));
        return {};
      }
      throw error;
    };
    // `util.promisify(dns.lookup)` goes through a function hung on the original.
    for (const symbol of Object.getOwnPropertySymbols(realCall)) {
      const promisified = (realCall as unknown as Record<symbol, unknown>)[symbol];
      if (typeof promisified !== "function") continue;
      const realPromised = promisified as AnyFunction;
      Object.defineProperty(guarded, symbol, {
        configurable: true,
        value: function guardedPromisified(this: unknown, ...args: unknown[]): unknown {
          if (dnsQuestionIsLocal(method, args[0], () => nameServersOf(this))) {
            return realPromised.apply(this, args);
          }
          return Promise.reject(record(`${label}.${method}`, String(args[0])));
        },
      });
    }
    holder[method] = guarded;
  }
}

function guardDns(): void {
  guardDnsObject(dns, "dns", false);
  guardDnsObject(dns.Resolver.prototype, "dns.Resolver", false);
  guardDnsObject(dns.promises, "dns.promises", true);
  guardDnsObject(dns.promises.Resolver.prototype, "dns.promises.Resolver", true);
}

function httpDestination(input: unknown): { host: string; port: string } | null {
  let url: URL;
  try {
    const text =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: unknown } | null)?.url ?? "");
    url = new URL(text);
  } catch {
    return null;
  }
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure && url.protocol !== "http:" && url.protocol !== "ws:") return null;
  // A URL writes an IPv6 address in brackets; the connection is given it without them.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return { host, port: url.port || (secure ? "443" : "80") };
}

/**
 * `fetch` and `WebSocket` open their connection later, from Node's own code, where the
 * stack no longer shows who asked. A refused `fetch` is therefore refused here, and a
 * `WebSocket` leaves a note of where it was asked for. A redirect to another host is still
 * caught at the connection.
 */
function guardFetchAndWebSocket(state: GuardState): void {
  const realFetch = globalThis.fetch;
  if (typeof realFetch === "function") {
    globalThis.fetch = function guardedFetch(
      ...args: Parameters<typeof fetch>
    ): ReturnType<typeof fetch> {
      const to = httpDestination(args[0]);
      if (to !== null && !isLoopbackHost(to.host)) {
        const cause = record("fetch", `${to.host}:${to.port}`);
        return Promise.reject(new TypeError("fetch failed", { cause }));
      }
      return realFetch(...args);
    };
  }
  const RealWebSocket = globalThis.WebSocket;
  if (typeof RealWebSocket === "function") {
    globalThis.WebSocket = class GuardedWebSocket extends RealWebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        const to = httpDestination(args[0]);
        if (to !== null && !isLoopbackHost(to.host)) {
          state.origins.set(
            `${to.host}:${to.port}`,
            deepStack(new Error("new WebSocket"), GuardedWebSocket),
          );
        }
        super(...args);
      }
    };
  }
}

/**
 * A worker thread has Node modules of its own, without these changes, and reads
 * `NODE_OPTIONS` only from an environment it is handed. So a worker run from a file is
 * handed one that loads this file and nothing else. A worker given its code as text does
 * not wait for that, so the text is made to load this file first.
 */
function guardWorkerThreads(): void {
  const holder = workerThreads as unknown as { Worker: typeof workerThreads.Worker };
  const RealWorker = holder.Worker;
  const importFlag = `--import=${import.meta.url}`;
  const guardFile = JSON.stringify(fileURLToPath(import.meta.url));
  // Not a bare `require`: text written as an ES module has none.
  const loadFirst = `process.getBuiltinModule("node:module").createRequire(${guardFile})(${guardFile});\n`;
  holder.Worker = class GuardedWorker extends RealWorker {
    constructor(...args: ConstructorParameters<typeof workerThreads.Worker>) {
      const [file, options] = args;
      if (options?.eval === true && typeof file === "string") {
        super(`${loadFirst}${file}`, options);
        return;
      }
      const given = options?.env;
      // A shared environment (a symbol) cannot be handed over changed, so there the flag
      // goes in the worker's own options. An option a worker may not have makes this throw,
      // which is better than a worker nobody is watching.
      if (given !== undefined && (typeof given !== "object" || given === null)) {
        const execArgv = [...(options?.execArgv ?? process.execArgv), importFlag];
        super(file, { ...options, execArgv });
        return;
      }
      // Added to whatever options the worker was to have, never in place of them.
      const base = given ?? process.env;
      const asked = String(base["NODE_OPTIONS"] ?? "");
      const withGuard = asked.includes(importFlag) ? asked : `${asked} ${importFlag}`.trim();
      super(file, { ...options, env: { ...base, NODE_OPTIONS: withGuard } });
    }
  };
}

/** With the trace file set: one line for each process started from this one. */
function traceSpawns(): void {
  if (!process.env[GUARD_TRACE_ENV]) return;
  const describe = (file: unknown, args: unknown, env: unknown): string => {
    const list = Array.isArray(args) ? args.map(String) : [];
    const carries =
      env === undefined
        ? (process.env["NODE_OPTIONS"] ?? "").includes("networkGuard")
        : Array.isArray(env)
          ? env.some((pair) => /^NODE_OPTIONS=.*networkGuard/.test(String(pair)))
          : String((env as Record<string, unknown> | null)?.["NODE_OPTIONS"] ?? "").includes(
              "networkGuard",
            );
    // The start and the end: what a program is asked to reach (ssh, curl) comes last.
    const flat = list.join(" ").replace(/\s+/g, " ");
    const shown = flat.length <= 1600 ? flat : `${flat.slice(0, 800)} … ${flat.slice(-800)}`;
    return `spawn\t${basename(String(file))}\t${carries ? "guard-in-env" : "no-guard-in-env"}\t${shown}`;
  };
  const proto = childProcess.ChildProcess.prototype as unknown as { spawn: AnyFunction };
  const realSpawn = proto.spawn;
  proto.spawn = function tracedSpawn(this: unknown, ...args: unknown[]): unknown {
    const options = args[0] as { file?: unknown; args?: unknown; envPairs?: unknown } | undefined;
    // `args[0]` repeats the program's name; what follows is what it was given.
    const given = Array.isArray(options?.args) ? options.args.slice(1) : [];
    trace(describe(options?.file, given, options?.envPairs ?? []));
    return realSpawn.apply(this, args);
  };
  const holder = childProcess as unknown as Record<string, AnyFunction>;
  for (const name of ["spawnSync", "execFileSync"]) {
    const real = holder[name];
    if (!real) continue;
    holder[name] = function tracedSync(this: unknown, ...args: unknown[]): unknown {
      const options = args.find(
        (arg) => typeof arg === "object" && arg !== null && !Array.isArray(arg),
      );
      trace(describe(args[0], args[1], (options as { env?: unknown } | undefined)?.env));
      return real.apply(this, args);
    };
  }
  const realExecSync = holder["execSync"];
  if (realExecSync) {
    holder["execSync"] = function tracedExecSync(this: unknown, ...args: unknown[]): unknown {
      trace(
        describe("sh", ["-c", String(args[0])], (args[1] as { env?: unknown } | undefined)?.env),
      );
      return realExecSync.apply(this, args);
    };
  }
}

/** Puts the guard in place, once for a process. */
export function installNetworkGuard(): void {
  const holder = globalThis as WithState;
  if (holder[STATE_KEY]) return;
  const state: GuardState = { attempts: [], origins: new Map() };
  holder[STATE_KEY] = state;
  guardTcp();
  guardUdp();
  guardDns();
  guardFetchAndWebSocket(state);
  guardWorkerThreads();
  traceSpawns();
  // `import { lookup } from "node:dns"` reads a copy; this brings the copies up to date.
  syncBuiltinESMExports();
  trace(
    `loaded\t${basename(process.argv[0] ?? "")}\t${process.argv.slice(1, 4).join(" ").slice(0, 160)}`,
  );
}

/** What was refused in this process since the last call; the list is emptied. */
export function takeBlockedAttempts(): BlockedAttempt[] {
  const state = (globalThis as WithState)[STATE_KEY];
  if (!state) return [];
  return state.attempts.splice(0, state.attempts.length);
}

installNetworkGuard();
