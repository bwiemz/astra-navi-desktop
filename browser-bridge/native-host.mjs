#!/usr/bin/env node
/**
 * Astra Navi Desktop — Browser Native Messaging Host (`app.astranavi.dom_bridge`).
 *
 * Bridges Chrome/Firefox stdio Native Messaging (32-bit LE length-prefixed JSON) with a
 * private local user IPC socket / Windows named pipe so the desktop app can request
 * read-only DOM extraction on allowlisted origins.
 */
import { createServer } from "node:net";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const MAX_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const ALLOWED_BRIDGE_ACTIONS = new Set([
  "read-page",
  "ping",
  "webmcp-discover",
  "webmcp-invoke",
]);

/**
 * A socket, never under the app's data folder: `$XDG_RUNTIME_DIR/astra-navi/dom-bridge.sock`
 * where the session has a runtime folder, else in the user's cache folder. The desktop app
 * works out the same path (`defaultDomBridgeSocketPath` in `src/core/semanticBridge.ts`).
 */
export function defaultDomSocketPath(platform = process.platform) {
  const override = process.env["ASTRA_NAVI_DOM_SOCKET"];
  if (override) return override;
  if (platform === "win32") return "\\\\.\\pipe\\astra-navi-dom-bridge";
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime && isAbsolute(runtime)) return join(runtime, "astra-navi", "dom-bridge.sock");
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "astra-navi", "dom-bridge.sock");
  }
  const cache = process.env["XDG_CACHE_HOME"];
  const base = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
  return join(base, "astra-navi", "dom-bridge.sock");
}

export function encodeFrame(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_BYTES) throw new Error("Frame exceeded 1 MiB native messaging limit.");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function createFrameDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len > MAX_BYTES) {
        buf = Buffer.alloc(0);
        return;
      }
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString("utf8");
      buf = buf.subarray(4 + len);
      try {
        onMessage(JSON.parse(body));
      } catch {
        // ignore malformed frames
      }
    }
  };
}

function writeStdout(payload) {
  process.stdout.write(encodeFrame(payload));
}

if (import.meta.main) {
  const pending = new Map();
  let seq = 0;

  if (process.argv.includes("--stdio-echo")) {
    process.stdin.on(
      "data",
      createFrameDecoder((msg) => {
        if (msg && msg.action === "ping") {
          writeStdout({ id: msg.id ?? "ping", ok: true, data: { alive: true } });
        } else {
          writeStdout({ id: msg && msg.id ? msg.id : "echo", ok: true, data: msg });
        }
      }),
    );
  } else {
    const socketPath = defaultDomSocketPath();
    if (process.platform !== "win32") {
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
      try {
        unlinkSync(socketPath);
      } catch {
        // ignore missing stale socket
      }
    }

    process.stdin.on(
      "data",
      createFrameDecoder((msg) => {
        if (!msg || typeof msg.id !== "string") return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }),
    );

    const server = createServer((conn) => {
      conn.on(
        "data",
        createFrameDecoder((req) => {
          const id = typeof req?.id === "string" ? req.id : `req-${++seq}`;
          const action = typeof req?.action === "string" ? req.action : "read-page";
          if (!ALLOWED_BRIDGE_ACTIONS.has(action)) {
            conn.write(encodeFrame({ id, ok: false, error: "Unsupported bridge action." }));
            return;
          }
          const timer = setTimeout(() => {
            pending.delete(id);
            try {
              conn.write(encodeFrame({ id, ok: false, error: "Browser extension timed out." }));
            } catch {
              // ignore closed client
            }
          }, REQUEST_TIMEOUT_MS);
          pending.set(id, {
            timer,
            resolve: (res) => {
              try {
                conn.write(encodeFrame(res));
              } catch {
                // ignore closed client
              }
            },
          });
          const forwarded = {
            id,
            action,
            ...(typeof req?.url === "string" ? { url: req.url } : {}),
          };
          if (action === "webmcp-discover" || action === "webmcp-invoke") {
            if (typeof req?.tabId === "number" && Number.isInteger(req.tabId)) {
              forwarded.tabId = req.tabId;
            }
            if (typeof req?.frameId === "number" && Number.isInteger(req.frameId)) {
              forwarded.frameId = req.frameId;
            }
            if (typeof req?.expectedOrigin === "string") {
              forwarded.expectedOrigin = req.expectedOrigin;
            }
            if (typeof req?.documentSessionNonce === "string") {
              forwarded.documentSessionNonce = req.documentSessionNonce;
            }
            if (typeof req?.toolName === "string") {
              forwarded.toolName = req.toolName;
            }
            if (
              req?.arguments &&
              typeof req.arguments === "object" &&
              !Array.isArray(req.arguments)
            ) {
              forwarded.arguments = req.arguments;
            }
          }
          writeStdout(forwarded);
        }),
      );
    });

    server.listen(socketPath, () => {
      if (process.platform !== "win32") {
        try {
          chmodSync(socketPath, 0o600);
        } catch {
          // best-effort permission hardening
        }
      }
    });

    const cleanup = () => {
      server.close();
      if (process.platform !== "win32") {
        try {
          unlinkSync(socketPath);
        } catch {
          // ignore
        }
      }
      process.exit(0);
    };
    process.stdin.on("end", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("SIGINT", cleanup);
  }
}
