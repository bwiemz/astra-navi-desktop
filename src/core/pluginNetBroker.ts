import { lookup } from "node:dns/promises";
import { rm } from "node:fs/promises";
import {
  BlockList,
  createConnection,
  createServer,
  isIP,
  type Server,
  type Socket,
} from "node:net";
import { isPublicIp } from "./netAddress.ts";

/**
 * Host-side network broker for sandboxed plugins.
 *
 * Every plugin runs inside `bwrap --unshare-net`, so its network namespace holds nothing but
 * its own loopback: the kernel gives it no route to this computer's services, the LAN, or the
 * internet. A plugin that declared network access instead gets one Unix socket in its scratch
 * folder. Each connection on it starts with one line, `CONNECT <host> <port>\n`; the broker
 * (running in the app, outside the sandbox) decides, resolves names itself, opens the TCP
 * connection, and then copies bytes both ways unchanged (so TLS stays end to end).
 *
 * Allowed are exactly:
 * - the `host:port` pairs the plugin declared (its manifest `mcpServer.url`) or the user
 *   configured for it, and
 * - for `read_web` plugins only, public internet addresses on ports 80 and 443.
 *
 * Never allowed, even when declared: unspecified, link-local (cloud metadata), multicast and
 * broadcast addresses, after resolution. The in-sandbox shim refuses undeclared targets early
 * with a clear error, but it is only plumbing: this broker is the check that holds when the
 * shim is bypassed.
 */

/**
 * Where an address is, as the user is told when approving it: this computer, the local
 * network, the internet, or a name whose place is only known once it is looked up.
 */
export type PluginNetLocality = "this-machine" | "local-network" | "internet" | "name";

export interface PluginNetDestination {
  host: string;
  port: number;
  /** `plugin`: from its signed manifest; `user`: configured by the user. Default: `plugin`. */
  origin?: "plugin" | "user";
  /**
   * Where the user was told this destination is. When set, the broker refuses it if the
   * address it resolves to is somewhere wider (see `judgeResolvedPluginDestination`).
   */
  locality?: PluginNetLocality;
}

export interface PluginNetBrokerEvent {
  host: string;
  port: number;
  allowed: boolean;
  reason?: string;
}

export interface PluginNetBrokerOptions {
  socketPath: string;
  destinations: readonly PluginNetDestination[];
  /** `read_web`: public internet addresses on ports 80/443. */
  allowPublicWeb?: boolean;
  /** Most connections open at once (default 8). */
  maxConcurrent?: number;
  /** Most connections over the broker's lifetime (default 64). */
  maxConnections?: number;
  /** Most bytes copied in both directions over the broker's lifetime (default 32 MiB). */
  maxBytes?: number;
  headerTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Name resolution, replaceable in tests. Defaults to the system resolver (all addresses). */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * Astra's own listener ports. A plugin-declared destination that resolves to this
   * computer's loopback on one of them is refused; one the user configured is not.
   */
  reservedLoopbackPorts?: readonly number[];
}

export const PLUGIN_NET_WEB_PORTS: readonly number[] = [80, 443];
const MAX_HEADER_BYTES = 512;
const HEADER_RE = /^CONNECT ([^\s]{1,255}) (\d{1,5})$/;

export function normalizeNetHost(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  return (stripped.split("%")[0] ?? stripped).replace(/(?<!\.)\.+$/, "");
}

const SCHEME_DEFAULT_PORTS = new Map<string, number>([
  ["http:", 80],
  ["https:", 443],
  ["ws:", 80],
  ["wss:", 443],
]);

/**
 * Parses a declared destination: `host:port`, `[v6]:port`, or an http(s)/ws(s) URL (explicit
 * port or the scheme's default). Returns null for anything else, including a bare host with no
 * port: a destination is always one host and one port.
 */
export function parsePluginNetDestination(raw: string): PluginNetDestination | null {
  const text = raw.trim();
  if (!text || text.length > 300) return null;
  let host: string;
  let port: number;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.username || url.password) return null;
    const fallback = SCHEME_DEFAULT_PORTS.get(url.protocol);
    if (fallback === undefined) return null;
    host = normalizeNetHost(url.hostname);
    port = url.port ? Number(url.port) : fallback;
  } else {
    const match = /^\[([^\]]+)\]:(\d{1,5})$/.exec(text) ?? /^([^:\s/[\]]+):(\d{1,5})$/.exec(text);
    if (!match?.[1] || !match[2]) return null;
    host = normalizeNetHost(match[1]);
    port = Number(match[2]);
  }
  if (!host || !/^[a-z0-9.:_-]+$/.test(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function sameHost(a: string, b: string): boolean {
  const canon = (h: string): string => (h === "localhost" ? "127.0.0.1" : h);
  return canon(a) === canon(b);
}

export function isDeclaredPluginDestination(
  destinations: readonly PluginNetDestination[],
  host: string,
  port: number,
): boolean {
  const clean = normalizeNetHost(host);
  return destinations.some((d) => d.port === port && sameHost(d.host, clean));
}

/**
 * Addresses a plugin may never reach, declared or not. This is defence in depth: the primary
 * control is that only declared host:port destinations (or, for read_web, public addresses on
 * 80/443) are connected at all.
 */
const FORBIDDEN_ADDRESSES = new BlockList();
FORBIDDEN_ADDRESSES.addSubnet("0.0.0.0", 8, "ipv4"); // "this network", incl. 0.0.0.0
FORBIDDEN_ADDRESSES.addSubnet("169.254.0.0", 16, "ipv4"); // link-local: cloud metadata lives here
FORBIDDEN_ADDRESSES.addSubnet("224.0.0.0", 3, "ipv4"); // multicast and reserved
FORBIDDEN_ADDRESSES.addAddress("255.255.255.255", "ipv4"); // broadcast (inside 224/3; explicit)
FORBIDDEN_ADDRESSES.addAddress("::", "ipv6"); // unspecified
FORBIDDEN_ADDRESSES.addSubnet("fe80::", 10, "ipv6"); // link-local
FORBIDDEN_ADDRESSES.addSubnet("ff00::", 8, "ipv6"); // multicast
FORBIDDEN_ADDRESSES.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64: IPv4 reached through a translator

/**
 * Expands a valid IPv6 address (zone id already stripped) to its eight 16-bit groups. Parses the
 * groups rather than matching text, so every spelling of one address expands the same way.
 */
export function expandIpv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return null;
    const o = tail.split(".").map((part) => Number(part));
    const hi = ((o[0] ?? 0) << 8) | (o[1] ?? 0);
    const lo = ((o[2] ?? 0) << 8) | (o[3] ?? 0);
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups: number[] = [];
  for (const part of [...head, ...Array<string>(missing).fill("0"), ...rest]) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups.length === 8 ? groups : null;
}

/**
 * The IPv4 address carried in an IPv6 address that the kernel will deliver to IPv4: mapped
 * (::ffff:0:0/96), translated (::ffff:0:0:0/96) and the old compatible form (::/96, apart from
 * :: and ::1). NAT64 is refused outright by the block list.
 */
function embeddedIpv4(groups: readonly number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  if (!zeroPrefix) return null;
  const mapped = g4 === 0 && g5 === 0xffff;
  const translated = g4 === 0xffff && g5 === 0;
  const compatible = g4 === 0 && g5 === 0 && !(g6 === 0 && g7 <= 1);
  if (!mapped && !translated && !compatible) return null;
  return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff].join(".");
}

/** One canonical spelling per address, plus the IPv4 it reaches if it carries one. */
function canonicalAddress(address: string): { v4?: string; v6?: string } | null {
  const clean = normalizeNetHost(address);
  const kind = isIP(clean);
  if (kind === 4) return { v4: clean };
  if (kind !== 6) return null;
  const groups = expandIpv6Groups(clean);
  if (!groups) return null;
  const v4 = embeddedIpv4(groups);
  return { v6: groups.map((g) => g.toString(16)).join(":"), ...(v4 ? { v4 } : {}) };
}

/**
 * Addresses a plugin may never reach, declared or not: unspecified, link-local (where cloud
 * metadata lives), multicast, broadcast and NAT64, in any spelling (IPv4 inside IPv6, expanded
 * or compressed, upper case, with a zone id). Anything that is not an IP address is refused.
 */
export function isForbiddenPluginAddress(address: string): boolean {
  const canon = canonicalAddress(address);
  if (!canon) return true;
  if (canon.v6 !== undefined && FORBIDDEN_ADDRESSES.check(canon.v6, "ipv6")) return true;
  return canon.v4 !== undefined && FORBIDDEN_ADDRESSES.check(canon.v4, "ipv4");
}

/** This computer's loopback, in any spelling (127/8, ::1, IPv4-mapped 127/8). */
export function isLoopbackAddress(address: string): boolean {
  const canon = canonicalAddress(address);
  if (!canon) return false;
  if (canon.v4 !== undefined) return canon.v4.startsWith("127.");
  return canon.v6 === "0:0:0:0:0:0:0:1";
}

/** read_web may reach an address only if it is public, judged on the IPv4 it carries if any. */
function isPublicWebAddress(address: string): boolean {
  const canon = canonicalAddress(address);
  if (!canon) return false;
  if (canon.v4 !== undefined) return isPublicIp(canon.v4);
  return canon.v6 !== undefined && isPublicIp(canon.v6);
}

/**
 * Where a host is, judged from how it is written, with no lookup: an IP address by its range,
 * `localhost` as this computer, a `.local` (mDNS) name as the local network, and any other
 * name as `name`, because where it points is only known when it is looked up.
 */
export function classifyPluginNetLocality(rawHost: string): PluginNetLocality {
  const host = normalizeNetHost(rawHost);
  if (host === "localhost" || host.endsWith(".localhost")) return "this-machine";
  if (isIP(host) !== 0) {
    if (isLoopbackAddress(host)) return "this-machine";
    return isPublicWebAddress(host) ? "internet" : "local-network";
  }
  return host.endsWith(".local") ? "local-network" : "name";
}

/** How a locality is said to the user. */
export function describePluginNetLocality(locality: PluginNetLocality): string {
  switch (locality) {
    case "this-machine":
      return "this computer";
    case "local-network":
      return "your local network";
    case "internet":
      return "the internet";
    case "name":
      return "a name: it can point to this computer, your local network or the internet";
  }
}

async function defaultResolveHost(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

export type PluginNetDecision = { ok: true; address: string } | { ok: false; reason: string };
type Decision = PluginNetDecision;

/**
 * The broker's verdict on a destination once its addresses are known. Settings' "Test" button
 * uses this same function, so what it accepts is exactly what a plugin run would be allowed.
 *
 * - A plugin-declared destination on this computer's loopback at one of Astra's own listener
 *   ports is refused; one the user configured is not.
 * - Link-local (cloud metadata), unspecified, multicast and NAT64 addresses are refused.
 * - `read_web` (`web`) reaches public addresses only.
 * - A destination shown to the user as on this computer or on the local network is refused
 *   when it resolves somewhere wider than that.
 */
export function judgeResolvedPluginDestination(input: {
  host: string;
  port: number;
  addresses: readonly string[];
  origin: "plugin" | "user";
  web?: boolean;
  locality?: PluginNetLocality;
  reservedLoopbackPorts?: readonly number[];
}): PluginNetDecision {
  const { host, port, addresses } = input;
  if (addresses.length === 0) return { ok: false, reason: `Could not resolve ${host}.` };
  if (
    input.origin !== "user" &&
    (input.reservedLoopbackPorts ?? []).includes(port) &&
    addresses.some((a) => isLoopbackAddress(a))
  ) {
    // Judged on the resolved address, so a name that points at 127.0.0.1 is caught too.
    return {
      ok: false,
      reason: `${host}:${port} is one of Astra's own services on this computer; a plugin reaches it only if you configure it for that plugin.`,
    };
  }
  if (addresses.some((a) => isForbiddenPluginAddress(a))) {
    return {
      ok: false,
      reason: `${host} resolves to a link-local, unspecified or multicast address.`,
    };
  }
  if (input.web === true && !addresses.every((a) => isPublicWebAddress(a))) {
    return { ok: false, reason: `${host} is not a public internet address.` };
  }
  if (input.locality === "this-machine" && !addresses.every((a) => isLoopbackAddress(a))) {
    return {
      ok: false,
      reason: `${host} was shown as on this computer, but it points somewhere else.`,
    };
  }
  if (input.locality === "local-network" && addresses.some((a) => isPublicWebAddress(a))) {
    return {
      ok: false,
      reason: `${host} was shown as on your local network, but it points to the internet.`,
    };
  }
  const first = addresses[0];
  return first
    ? { ok: true, address: normalizeNetHost(first) }
    : { ok: false, reason: `Could not resolve ${host}.` };
}

export class PluginNetBroker {
  readonly events: PluginNetBrokerEvent[] = [];
  private readonly sockets = new Set<Socket>();
  private readonly options: Required<Omit<PluginNetBrokerOptions, "resolveHost">> & {
    resolveHost: (host: string) => Promise<string[]>;
  };
  private active = 0;
  private total = 0;
  private bytes = 0;
  private closed = false;
  private readonly server: Server;

  private constructor(server: Server, options: PluginNetBrokerOptions) {
    this.server = server;
    this.options = {
      socketPath: options.socketPath,
      destinations: options.destinations.map((d) => ({
        host: normalizeNetHost(d.host),
        port: d.port,
        origin: d.origin ?? "plugin",
        ...(d.locality ? { locality: d.locality } : {}),
      })),
      reservedLoopbackPorts: [...(options.reservedLoopbackPorts ?? [])],
      allowPublicWeb: options.allowPublicWeb ?? false,
      maxConcurrent: options.maxConcurrent ?? 8,
      maxConnections: options.maxConnections ?? 64,
      maxBytes: options.maxBytes ?? 32 * 1024 * 1024,
      headerTimeoutMs: options.headerTimeoutMs ?? 5_000,
      connectTimeoutMs: options.connectTimeoutMs ?? 8_000,
      resolveHost: options.resolveHost ?? defaultResolveHost,
    };
  }

  static async listen(options: PluginNetBrokerOptions): Promise<PluginNetBroker> {
    const server = createServer({ allowHalfOpen: true });
    const broker = new PluginNetBroker(server, options);
    server.on("connection", (socket) => broker.accept(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(options.socketPath, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    return broker;
  }

  /** Bytes copied so far, both directions. */
  get bytesCopied(): number {
    return this.bytes;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
    await rm(this.options.socketPath, { force: true }).catch(() => undefined);
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => undefined);
  }

  private refuse(client: Socket, host: string, port: number, reason: string): void {
    this.events.push({ host, port, allowed: false, reason });
    client.destroy();
  }

  private accept(client: Socket): void {
    this.track(client);
    if (this.closed || this.active >= this.options.maxConcurrent) {
      this.refuse(client, "", 0, "Too many plugin connections open at once.");
      return;
    }
    if (this.total >= this.options.maxConnections) {
      this.refuse(client, "", 0, "Plugin connection limit reached for this run.");
      return;
    }
    this.total += 1;
    this.active += 1;
    client.once("close", () => {
      this.active -= 1;
    });

    let buffered = Buffer.alloc(0);
    const timer = setTimeout(
      () => this.refuse(client, "", 0, "No destination line received."),
      this.options.headerTimeoutMs,
    );
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(0x0a);
      if (newline === -1) {
        if (buffered.length > MAX_HEADER_BYTES) {
          clearTimeout(timer);
          client.off("data", onData);
          this.refuse(client, "", 0, "Destination line too long.");
        }
        return;
      }
      clearTimeout(timer);
      client.off("data", onData);
      client.pause();
      const line = buffered.subarray(0, newline).toString("latin1");
      const rest = buffered.subarray(newline + 1);
      void this.open(client, line, rest);
    };
    client.on("data", onData);
    client.once("close", () => clearTimeout(timer));
  }

  private async decide(host: string, port: number): Promise<Decision> {
    // A declared destination is reached at the host it was declared with (so "localhost"
    // asked for "127.0.0.1:4455" goes to 127.0.0.1, not to whatever "localhost" resolves to).
    const declared = this.options.destinations.find(
      (d) => d.port === port && sameHost(d.host, host),
    );
    const web = !declared && this.options.allowPublicWeb && PLUGIN_NET_WEB_PORTS.includes(port);
    if (!declared && !web) {
      return { ok: false, reason: `${host}:${port} is not a destination this plugin declared.` };
    }
    const target = declared ? declared.host : host;
    let addresses: string[];
    let lookupTimer: NodeJS.Timeout | undefined;
    try {
      // A stalled lookup must not hold one of the plugin's connection slots indefinitely.
      addresses = isIP(target)
        ? [target]
        : await Promise.race([
            this.options.resolveHost(target),
            new Promise<never>((_resolve, reject) => {
              lookupTimer = setTimeout(
                () => reject(new Error("lookup timed out")),
                this.options.connectTimeoutMs,
              );
            }),
          ]);
    } catch {
      return { ok: false, reason: `Could not resolve ${host}.` };
    } finally {
      clearTimeout(lookupTimer);
    }
    return judgeResolvedPluginDestination({
      host,
      port,
      addresses,
      origin: declared?.origin === "user" ? "user" : "plugin",
      web,
      ...(declared?.locality ? { locality: declared.locality } : {}),
      reservedLoopbackPorts: this.options.reservedLoopbackPorts,
    });
  }

  private async open(client: Socket, line: string, rest: Buffer): Promise<void> {
    const match = HEADER_RE.exec(line);
    if (!match?.[1] || !match[2]) {
      this.refuse(client, "", 0, "Malformed destination line.");
      return;
    }
    const host = normalizeNetHost(match[1]);
    const port = Number(match[2]);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      this.refuse(client, host, port, "Malformed destination.");
      return;
    }
    const decision = await this.decide(host, port);
    if (this.closed || client.destroyed) {
      client.destroy();
      return;
    }
    if (!decision.ok) {
      this.refuse(client, host, port, decision.reason);
      return;
    }

    const upstream = createConnection({ host: decision.address, port, allowHalfOpen: true });
    this.track(upstream);
    const connectTimer = setTimeout(() => {
      this.events.push({ host, port, allowed: false, reason: "Connection timed out." });
      upstream.destroy();
      client.destroy();
    }, this.options.connectTimeoutMs);
    upstream.once("connect", () => {
      clearTimeout(connectTimer);
      this.events.push({ host, port, allowed: true });
      if (rest.length > 0 && !this.count(rest.length, client, upstream)) return;
      if (rest.length > 0) upstream.write(rest);
      this.forward(client, upstream);
      this.forward(upstream, client);
      client.resume();
    });
    upstream.once("error", () => {
      clearTimeout(connectTimer);
      client.destroy();
    });
    upstream.once("close", (hadError: boolean) => {
      clearTimeout(connectTimer);
      // A clean close lets what was already copied reach the plugin before its side ends.
      if (hadError) client.destroy();
      else client.end();
    });
    client.once("close", () => upstream.destroy());
  }

  private count(n: number, a: Socket, b: Socket): boolean {
    this.bytes += n;
    if (this.bytes <= this.options.maxBytes) return true;
    this.events.push({
      host: "",
      port: 0,
      allowed: false,
      reason: "Plugin network byte limit reached.",
    });
    a.destroy();
    b.destroy();
    return false;
  }

  private forward(from: Socket, to: Socket): void {
    from.on("data", (chunk: Buffer) => {
      if (!this.count(chunk.length, from, to)) return;
      if (!to.write(chunk)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    });
    from.once("end", () => to.end());
  }
}
