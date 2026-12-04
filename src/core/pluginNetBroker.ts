import { lookup } from "node:dns/promises";
import { rm } from "node:fs/promises";
import { createConnection, createServer, isIP, type Server, type Socket } from "node:net";
import { isPublicIp } from "./riskRules.ts";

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

export interface PluginNetDestination {
  host: string;
  port: number;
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
}

export const PLUGIN_NET_WEB_PORTS: readonly number[] = [80, 443];
const MAX_HEADER_BYTES = 512;
const HEADER_RE = /^CONNECT ([^\s]{1,255}) (\d{1,5})$/;

export function normalizeNetHost(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  return (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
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

function ipv4Octets(address: string): number[] | null {
  if (isIP(address) !== 4) return null;
  return address.split(".").map((o) => Number(o));
}

/**
 * Addresses a plugin may never reach, declared or not: unspecified, link-local (where cloud
 * metadata lives), multicast and broadcast, including IPv4 written inside IPv6.
 */
export function isForbiddenPluginAddress(address: string): boolean {
  const clean = normalizeNetHost(address);
  const kind = isIP(clean);
  if (kind === 0) return true;
  if (kind === 4) {
    const o = ipv4Octets(clean);
    if (!o) return true;
    const [a = 0, b = 0] = o;
    return a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  const mapped = /^(?:::ffff:|::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  if (mapped?.[1]) return isForbiddenPluginAddress(mapped[1]);
  if (clean === "::" || /^0*(?::0*){7}$/.test(clean)) return true;
  const first = Number.parseInt(clean.split(":")[0] || "0", 16);
  return (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

async function defaultResolveHost(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

type Decision = { ok: true; address: string } | { ok: false; reason: string };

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
      })),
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
    try {
      addresses = isIP(target) ? [target] : await this.options.resolveHost(target);
    } catch {
      return { ok: false, reason: `Could not resolve ${host}.` };
    }
    if (addresses.length === 0) return { ok: false, reason: `Could not resolve ${host}.` };
    if (addresses.some((a) => isForbiddenPluginAddress(a))) {
      return {
        ok: false,
        reason: `${host} resolves to a link-local, unspecified or multicast address.`,
      };
    }
    if (web && !addresses.every((a) => isPublicIp(normalizeNetHost(a)))) {
      return { ok: false, reason: `${host} is not a public internet address.` };
    }
    const first = addresses[0];
    return first
      ? { ok: true, address: normalizeNetHost(first) }
      : { ok: false, reason: `Could not resolve ${host}.` };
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
