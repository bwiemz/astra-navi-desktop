import { createSocket as createDgramSocket, type Socket as DgramSocket } from "node:dgram";

interface LoopbackMdnsSocketEntry {
  readonly port: number;
  readonly type: "udp" | "udp4" | "udp6";
  readonly listeners: Set<
    (netInterface: string | undefined, peerAddress: string, peerPort: number, data: Uint8Array) => void
  >;
}

const loopbackMdnsSockets = new Set<LoopbackMdnsSocketEntry>();

export function isMulticastOrMdnsOptions(options: {
  listeningPort?: number;
  listeningAddress?: string;
}): boolean {
  if (options.listeningPort === 5353) return true;
  const addr = (options.listeningAddress ?? "").toLowerCase();
  return addr === "224.0.0.251" || addr === "ff02::fb";
}

function resolveLoopbackMdnsRelayPort(): number | null {
  const raw = process.env["ASTRA_MATTER_LOOPBACK_MDNS_PORT"]?.trim();
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const port = Number.parseInt(raw, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

export function createLoopbackMdnsSocket(options: {
  type: "udp" | "udp4" | "udp6";
  listeningPort?: number;
}): {
  maxPayloadSize: number;
  addMembership(_address: string): void;
  dropMembership(_address: string): void;
  onData(
    listener: (
      netInterface: string | undefined,
      peerAddress: string,
      peerPort: number,
      data: Uint8Array,
    ) => void,
  ): { close(): Promise<void> };
  send(host: string, port: number, data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  readonly port: number;
  supports(_type: unknown, _address?: string): boolean;
} {
  const entry: LoopbackMdnsSocketEntry = {
    port: options.listeningPort ?? 5353,
    type: options.type,
    listeners: new Set(),
  };
  loopbackMdnsSockets.add(entry);
  const peerIp = options.type === "udp6" ? "::1" : "127.0.0.1";

  // Optional strictly-loopback 127.0.0.1 UDP mDNS relay for cross-process local E2E
  // (never transmits off-machine or to multicast 224.0.0.251).
  const relayPort = options.type !== "udp6" ? resolveLoopbackMdnsRelayPort() : null;
  let relaySock: DgramSocket | null = null;
  if (relayPort !== null) {
    const sock = createDgramSocket("udp4");
    sock.on("message", (msg) => {
      const copy = new Uint8Array(msg);
      for (const cb of entry.listeners) {
        try {
          cb("lo", "127.0.0.1", entry.port, copy);
        } catch {
          // Isolate peer callback errors.
        }
      }
    });
    sock.on("error", () => undefined);
    sock.bind(0, "127.0.0.1", () => {
      sock.unref();
      // Register this loopback mDNS endpoint with the local relay.
      sock.send(Buffer.from("ASTRA_MDNS_REG"), relayPort, "127.0.0.1");
    });
    relaySock = sock;
  }

  return {
    maxPayloadSize: 1280,
    addMembership: () => undefined,
    dropMembership: () => undefined,
    onData: (listener) => {
      entry.listeners.add(listener);
      return {
        close: async () => {
          entry.listeners.delete(listener);
        },
      };
    },
    send: async (_host, port, data) => {
      const copy = new Uint8Array(data);
      if (relaySock && relayPort !== null) {
        relaySock.send(Buffer.from(copy), relayPort, "127.0.0.1");
      }
      queueMicrotask(() => {
        for (const target of loopbackMdnsSockets) {
          if (target === entry) continue;
          if (target.port !== port) continue;
          if (target.type !== entry.type && target.type !== "udp" && entry.type !== "udp") continue;
          for (const cb of target.listeners) {
            try {
              cb("lo", peerIp, entry.port, copy);
            } catch {
              // Isolate peer callback errors.
            }
          }
        }
      });
    },
    close: async () => {
      entry.listeners.clear();
      loopbackMdnsSockets.delete(entry);
      if (relaySock) {
        const s = relaySock;
        relaySock = null;
        await new Promise<void>((done) => {
          try {
            s.close(() => done());
          } catch {
            done();
          }
        });
      }
    },
    get port() {
      return entry.port;
    },
    supports: () => true,
  };
}
