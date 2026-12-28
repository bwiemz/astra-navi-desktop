import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { parse } from "node:path";
import { withoutSecrets } from "../secrets.ts";
import {
  IDE_BRIDGE_PROTOCOL_VERSION,
  IdeTestRunConflictError,
  MAX_DIAGNOSTIC_FILE_PATH_CHARS,
  MAX_HTTP_BODY_BYTES,
  MAX_SESSION_CAPABILITIES,
  MAX_SESSION_WORKSPACES,
  MAX_WS_FRAME_BYTES,
  WS_GUID,
} from "./constants.ts";
import {
  canonicalizeEachOnce,
  canonicalizeWorkspaceDir,
  isPathInsideWorkspace,
  isVscodeRemoteUri,
  mapRemoteWorkspaceUri,
  normalizeCompare,
} from "./pathContainment.ts";
import {
  decodeWsFrames,
  encodeWsFrame,
  hasDisallowedOriginRequest,
  hasDuplicateAuthorizationHeader,
  isAllowedLoopbackHostRequest,
  isLoopbackRemoteAddress,
  normalizeCursorContext,
  normalizeDiagnostic,
  verifyBearerToken,
} from "./protocol.ts";
import type {
  IdeBridgeTransportHost,
  IdeClientSession,
  IdeDiagnostic,
  PendingRpc,
} from "./types.ts";

function sendJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      throw new Error("Request body exceeded maximum allowed size.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export async function handleIdeHttpRequest(
host: IdeBridgeTransportHost,req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
    sendJsonResponse(res, 403, { ok: false, error: "Loopback access only." });
    return;
  }
  if ((req.method ?? "").toUpperCase() === "OPTIONS") {
    sendJsonResponse(res, 403, { ok: false, error: "CORS preflight is disabled." });
    return;
  }
  if (
    hasDisallowedOriginRequest(req) ||
    !isAllowedLoopbackHostRequest(req, host.boundPort)
  ) {
    sendJsonResponse(res, 403, { ok: false, error: "Disallowed Origin or Host header." });
    return;
  }
  if (
    hasDuplicateAuthorizationHeader(req) ||
    !verifyBearerToken(req.headers.authorization, host.token)
  ) {
    sendJsonResponse(res, 401, { ok: false, error: "Unauthorized." });
    return;
  }

  const method = (req.method ?? "GET").toUpperCase();
  const pathname = new URL(req.url ?? "/", `http://127.0.0.1:${host.boundPort}`).pathname;

  try {
    if (method === "GET" && pathname === "/health") {
      sendJsonResponse(res, 200, {
        ok: true,
        protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
        pid: process.pid,
        connectedClients: host.listClients(),
        workspaces: host.listWorkspaces(),
      });
      return;
    }

    if (method === "GET" && pathname === "/v1/workspaces") {
      sendJsonResponse(res, 200, {
        ok: true,
        clients: host.listClients(),
        workspaces: host.listWorkspaces(),
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/diagnostics") {
      const body = await readJsonBody(req);
      const severityRaw = body["severity"];
      const severity =
        severityRaw === "error" ||
        severityRaw === "warning" ||
        severityRaw === "info" ||
        severityRaw === "hint"
          ? severityRaw
          : undefined;
      const result = await host.getDiagnostics({
        ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
        ...(typeof body["file"] === "string" ? { file: body["file"] } : {}),
        ...(severity ? { severity } : {}),
      });
      sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
      return;
    }

    if (method === "POST" && pathname === "/v1/cursor") {
      const body = await readJsonBody(req);
      const result = await host.getCursorContext({
        ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
        ...(typeof body["includeHover"] === "boolean" ? { includeHover: body["includeHover"] } : {}),
        ...(typeof body["includeDefinitions"] === "boolean"
          ? { includeDefinitions: body["includeDefinitions"] }
          : {}),
      });
      sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
      return;
    }

    if (method === "POST" && pathname === "/v1/open-location") {
      const body = await readJsonBody(req);
      const file = typeof body["file"] === "string" ? body["file"] : "";
      const line = typeof body["line"] === "number" ? body["line"] : Number.NaN;
      if (!file.trim()) {
        sendJsonResponse(res, 400, { ok: false, error: "file is required." });
        return;
      }
      if (!Number.isFinite(line) || line < 1) {
        sendJsonResponse(res, 400, { ok: false, error: "line must be a positive number." });
        return;
      }
      const result = await host.openLocation({
        ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
        file,
        line,
        ...(typeof body["column"] === "number" ? { column: body["column"] } : {}),
        ...(typeof body["preserveFocus"] === "boolean"
          ? { preserveFocus: body["preserveFocus"] }
          : {}),
        ...(typeof body["preview"] === "boolean" ? { preview: body["preview"] } : {}),
      });
      sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
      return;
    }

    if (method === "POST" && pathname === "/v1/run-tests") {
      const body = await readJsonBody(req);
      const workspace = typeof body["workspace"] === "string" ? body["workspace"] : "";
      if (!workspace.trim()) {
        sendJsonResponse(res, 400, { ok: false, error: "workspace is required." });
        return;
      }
      const disconnectController = new AbortController();
      const onDisconnect = (): void => {
        if (!res.writableEnded) {
          disconnectController.abort(new Error("Client disconnected."));
        }
      };
      req.on("aborted", onDisconnect);
      res.on("close", onDisconnect);
      if ((!req.complete && req.destroyed) || res.destroyed || req.socket.destroyed) {
        onDisconnect();
      }
      try {
        const result = await host.runTests({
          workspace,
          ...(typeof body["target"] === "string" ? { target: body["target"] } : {}),
          ...(typeof body["filter"] === "string" ? { filter: body["filter"] } : {}),
          ...(typeof body["command"] === "string" ? { command: body["command"] } : {}),
          ...(typeof body["timeoutMs"] === "number" ? { timeoutMs: body["timeoutMs"] } : {}),
          signal: disconnectController.signal,
        });
        sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
      } finally {
        req.off("aborted", onDisconnect);
        res.off("close", onDisconnect);
      }
      return;
    }

    sendJsonResponse(res, 404, { ok: false, error: "Not found." });
  } catch (err) {
    if (err instanceof IdeTestRunConflictError) {
      sendJsonResponse(res, 409, { ok: false, error: "A test run is already in progress." });
      return;
    }
    // His own editor, on this computer and signed in, shows why a request was turned down.
    const message = err instanceof Error ? err.message : "The request could not be answered.";
    const status = /Refused|outside the workspace|symlink loop/i.test(message) ? 403 : 400;
    sendJsonResponse(res, status, { ok: false, error: withoutSecrets(message) });
  }
}

// ---------- WebSocket Upgrade & JSON-RPC Handling ----------

export function handleIdeWsUpgrade(
host: IdeBridgeTransportHost,req: IncomingMessage, socket: Socket, head: Buffer): void {
  const reject = (code: number, text: string): void => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
    reject(403, "Forbidden");
    return;
  }
  if (
    hasDisallowedOriginRequest(req) ||
    !isAllowedLoopbackHostRequest(req, host.boundPort)
  ) {
    reject(403, "Forbidden");
    return;
  }
  if (
    hasDuplicateAuthorizationHeader(req) ||
    !verifyBearerToken(req.headers.authorization, host.token)
  ) {
    reject(401, "Unauthorized");
    return;
  }

  const pathname = new URL(req.url ?? "/", `http://127.0.0.1:${host.boundPort}`).pathname;
  if (pathname !== "/ws") {
    reject(404, "Not Found");
    return;
  }

  const wsKey = typeof req.headers["sec-websocket-key"] === "string" ? req.headers["sec-websocket-key"].trim() : "";
  if (!wsKey) {
    reject(400, "Bad Request");
    return;
  }

  if (host.sessions.size >= host.maxSessions) {
    reject(503, "Service Unavailable");
    return;
  }

  const accept = createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );

  const sessionId = `ide-${randomUUID()}`;
  const now = new Date().toISOString();
  const pendingRpc = new Map<string, PendingRpc>();

  const sendRaw = (payload: Buffer, opcode = 0x1): void => {
    if (!socket.destroyed && socket.writable) {
      socket.write(encodeWsFrame(payload, opcode));
    }
  };

  let cleanedUp = false;
  const cleanupSession = (reason = "IDE session disconnected."): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    host.sessions.delete(sessionId);
    for (const pending of session.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    session.pendingRpc.clear();
    host.emitDiagnosticsSnapshot();
    host.emitClientsChanged();
  };

  const session: IdeClientSession = {
    sessionId,
    socket,
    clientId: sessionId,
    ide: "unknown",
    protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
    workspaces: [],
    presenceWorkspaces: [],
    localPresenceWorkspaces: [],
    capabilities: new Set<string>(),
    connectedAt: now,
    lastSeenAt: now,
    diagnosticsByFile: new Map<string, IdeDiagnostic[]>(),
    lastCursor: null,
    pendingRpc,
    sendJson: (payload) => {
      sendRaw(Buffer.from(JSON.stringify(payload), "utf8"), 0x1);
    },
    close: () => {
      cleanupSession("IDE session closed.");
      if (!socket.destroyed) {
        try {
          sendRaw(Buffer.from([0x03, 0xe8]), 0x8);
        } catch {
          // ignore
        }
        socket.destroy();
      }
    },
  };

  host.sessions.set(sessionId, session);

  let rxBuf: Buffer = Buffer.alloc(0);
  let fragChunks: Buffer[] = [];
  let fragOpcode = 0;

  const processChunk = (chunk: Buffer): void => {
    if (chunk.length === 0) return;
    rxBuf = Buffer.concat([rxBuf, chunk]);
    const decoded = decodeWsFrames(rxBuf);
    rxBuf = decoded.rest;

    if (decoded.protocolError) {
      sendRaw(Buffer.from([0x03, 0xf1]), 0x8); // 1009 Message Too Big
      socket.destroy();
      return;
    }

    for (const frame of decoded.frames) {
      if (!frame.masked) {
        // RFC 6455 §5.1: client-to-server frames MUST be masked
        sendRaw(Buffer.from([0x03, 0xea]), 0x8); // 1002 Protocol Error
        socket.destroy();
        return;
      }
      if (frame.opcode === 0x8) {
        sendRaw(Buffer.from([0x03, 0xe8]), 0x8);
        socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        sendRaw(frame.data, 0xa); // Pong
        session.lastSeenAt = new Date().toISOString();
        continue;
      }
      if (frame.opcode === 0xa) {
        session.lastSeenAt = new Date().toISOString();
        continue;
      }

      if (frame.opcode === 0x1) {
        if (frame.fin) {
          handleWsTextMessage(host, session, frame.data.toString("utf8"));
        } else {
          fragOpcode = 0x1;
          fragChunks = [frame.data];
        }
      } else if (frame.opcode === 0x0 && fragOpcode === 0x1) {
        fragChunks.push(frame.data);
        const totalSize = fragChunks.reduce((acc, b) => acc + b.length, 0);
        if (totalSize > MAX_WS_FRAME_BYTES) {
          sendRaw(Buffer.from([0x03, 0xf1]), 0x8);
          socket.destroy();
          return;
        }
        if (frame.fin) {
          const full = Buffer.concat(fragChunks).toString("utf8");
          fragChunks = [];
          fragOpcode = 0;
          handleWsTextMessage(host, session, full);
        }
      }
    }
  };

  socket.on("data", processChunk);
  // Node http.Server sockets default to allowHalfOpen=true: a client crash / raw TCP FIN
  // without an RFC 6455 0x8 close frame emits 'end' without 'close', so clean up & destroy
  // immediately on 'end' to prevent permanent session-slot leaks and hung pending RPCs.
  socket.on("end", () => {
    cleanupSession("IDE session disconnected.");
    if (!socket.destroyed) {
      socket.destroy();
    }
  });
  socket.on("close", () => {
    cleanupSession("IDE session disconnected.");
  });
  socket.on("error", () => {
    cleanupSession("IDE session disconnected.");
    if (!socket.destroyed) {
      socket.destroy();
    }
  });

  if (head.length > 0) {
    processChunk(head);
  }
}

function sanitizeWorkspaceList(
host: IdeBridgeTransportHost,
  raw: unknown,
  canonicalize: (dir: string) => string = canonicalizeWorkspaceDir,
): string[] {
  if (!Array.isArray(raw)) return [];
  const configured = host.getConfiguredAllowedWorkspaces();
  // When no allowedWorkspaces are configured and connected IDE workspaces are disabled (default),
  // never accept IDE-advertised workspaces (prevents bearer holder from claiming `/` or `$HOME`).
  if (configured.length === 0 && !host.allowConnectedIdeWorkspaces) {
    return [];
  }
  const valid: string[] = [];
  for (const item of raw) {
    if (valid.length >= MAX_SESSION_WORKSPACES) break;
    if (typeof item !== "string" || !item.trim()) continue;
    const trimmedItem = item.trim();
    const resolvedItem = isVscodeRemoteUri(trimmedItem)
      ? mapRemoteWorkspaceUri(
          trimmedItem,
          host.getRemoteWorkspaceMap(),
          configured.length > 0 ? configured : undefined,
        )
      : trimmedItem;
    if (!resolvedItem) continue;
    try {
      const canon = canonicalize(resolvedItem);
      // Whenever allowedWorkspaces is configured (non-empty), strictly intersect so a connected
      // IDE can NEVER widen the allowlist to `/` or `$HOME`.
      if (configured.length > 0 && !configured.some((root) => isPathInsideWorkspace(canon, root))) {
        continue;
      }
      valid.push(canon);
    } catch {
      // ignore invalid or non-existent workspace entries
    }
  }
  return [...new Set(valid)];
}

/**
 * The IDE's folders for her presence, and for choosing which session opens a file that an
 * approved build root already permits (G30): each must be an existing absolute folder (remote
 * ones only through his own remote map), canonical, at most MAX_SESSION_WORKSPACES. A
 * filesystem root is dropped, since a project is never one and it would match every path.
 * Unlike `sanitizeWorkspaceList` it does not intersect with the allowed roots, so these folders
 * grant nothing by themselves: never use them for a permission, a tool's workspace, a context
 * answer or a log line. The worst a false entry can do is send her avatar to an IDE window, or
 * send that IDE the path, line and column of a file a build root permits. `local` holds the
 * folders named as local paths: only those may choose the session for a build-root file.
 */
function presenceWorkspaceList(
host: IdeBridgeTransportHost,
  raw: unknown,
  canonicalize: (dir: string) => string = canonicalizeWorkspaceDir,
): { folders: string[]; local: string[] } {
  if (!Array.isArray(raw)) return { folders: [], local: [] };
  const valid = new Set<string>();
  const local = new Set<string>();
  for (const item of raw) {
    if (valid.size >= MAX_SESSION_WORKSPACES) break;
    if (typeof item !== "string" || !item.trim()) continue;
    const trimmedItem = item.trim();
    const remote = isVscodeRemoteUri(trimmedItem);
    const localItem = remote
      ? mapRemoteWorkspaceUri(trimmedItem, host.getRemoteWorkspaceMap())
      : trimmedItem;
    if (!localItem) continue;
    try {
      const canon = canonicalize(localItem);
      if (parse(canon).root === canon) continue;
      valid.add(canon);
      if (!remote) local.add(canon);
    } catch {
      // Not an existing absolute folder: nothing to look for.
    }
  }
  return { folders: [...valid], local: [...local] };
}

function countSessionDiagnostics(session: IdeClientSession): number {
  let total = 0;
  for (const list of session.diagnosticsByFile.values()) {
    total += list.length;
  }
  return total;
}

function applySessionDiagnostics(
host: IdeBridgeTransportHost,
  session: IdeClientSession,
  params: Record<string, unknown>,
): void {
  const fullSync = params["fullSync"] === true;
  const rawList = Array.isArray(params["diagnostics"]) ? params["diagnostics"] : [];

  if (fullSync) {
    session.diagnosticsByFile.clear();
    let total = 0;
    for (const item of rawList) {
      if (total >= host.maxTotalDiagnosticsPerSession) break;
      const diag = normalizeDiagnostic(item, (uri) => host.mapRemoteUriForServer(uri));
      if (!diag) continue;
      const key = normalizeCompare(diag.file);
      let bucket = session.diagnosticsByFile.get(key);
      if (!bucket) {
        if (session.diagnosticsByFile.size >= host.maxDiagnosticFilesPerSession) {
          continue;
        }
        bucket = [];
        session.diagnosticsByFile.set(key, bucket);
      }
      if (bucket.length >= host.maxDiagnosticsPerFile) {
        continue;
      }
      bucket.push(diag);
      total += 1;
    }
    return;
  }

  const rawFileInput = typeof params["file"] === "string" ? params["file"].trim() : "";
  const rawFile = isVscodeRemoteUri(rawFileInput)
    ? (host.mapRemoteUriForServer(rawFileInput) ?? "")
    : rawFileInput;
  if (!rawFile || rawFile.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS) return;

  const key = normalizeCompare(rawFile);
  const maxForThisFile = Math.min(
    host.maxDiagnosticsPerFile,
    host.maxTotalDiagnosticsPerSession,
  );
  const list: IdeDiagnostic[] = [];
  for (const item of rawList) {
    if (list.length >= maxForThisFile) break;
    const diag = normalizeDiagnostic(item, (uri) => host.mapRemoteUriForServer(uri));
    if (diag) list.push(diag);
  }

  // Remove existing key first so re-insertion refreshes LRU/FIFO order.
  session.diagnosticsByFile.delete(key);
  if (list.length === 0) return;

  while (session.diagnosticsByFile.size >= host.maxDiagnosticFilesPerSession) {
    const oldestKey = session.diagnosticsByFile.keys().next().value;
    if (oldestKey === undefined) break;
    session.diagnosticsByFile.delete(oldestKey);
  }

  let currentTotal = countSessionDiagnostics(session);
  while (
    currentTotal + list.length > host.maxTotalDiagnosticsPerSession &&
    session.diagnosticsByFile.size > 0
  ) {
    const oldestKey = session.diagnosticsByFile.keys().next().value;
    if (oldestKey === undefined) break;
    const removed = session.diagnosticsByFile.get(oldestKey);
    session.diagnosticsByFile.delete(oldestKey);
    currentTotal -= removed?.length ?? 0;
  }

  session.diagnosticsByFile.set(key, list);
}

function handleWsTextMessage(
host: IdeBridgeTransportHost,session: IdeClientSession, rawText: string): void {
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    msg = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  session.lastSeenAt = new Date().toISOString();

  // JSON-RPC response to a Bridge -> IDE request
  if (typeof msg["id"] === "string" && !("method" in msg)) {
    const pending = session.pendingRpc.get(msg["id"]);
    if (!pending) return;
    session.pendingRpc.delete(msg["id"]);
    clearTimeout(pending.timer);
    if (msg["error"] && typeof msg["error"] === "object") {
      const errRec = msg["error"] as Record<string, unknown>;
      pending.reject(new Error(String(errRec["message"] ?? "IDE RPC error")));
    } else {
      pending.resolve(msg["result"]);
    }
    return;
  }

  const method = typeof msg["method"] === "string" ? msg["method"] : "";
  const params =
    msg["params"] && typeof msg["params"] === "object" && !Array.isArray(msg["params"])
      ? (msg["params"] as Record<string, unknown>)
      : {};

  switch (method) {
    case "ide/hello": {
      if (typeof params["clientId"] === "string" && params["clientId"].trim()) {
        session.clientId = params["clientId"].trim().slice(0, 120);
      }
      if (typeof params["ide"] === "string" && params["ide"].trim()) {
        session.ide = params["ide"].trim().slice(0, 64);
      } else if (typeof params["clientName"] === "string" && params["clientName"].trim()) {
        session.ide = params["clientName"].trim().slice(0, 64);
      }
      if (typeof params["ideVersion"] === "string") {
        session.ideVersion = params["ideVersion"].slice(0, 64);
      }
      if (typeof params["extensionVersion"] === "string") {
        session.extensionVersion = params["extensionVersion"].slice(0, 64);
      }
      if (typeof params["protocolVersion"] === "number") {
        session.protocolVersion = params["protocolVersion"];
      }
      const canonicalize = canonicalizeEachOnce();
      session.workspaces = sanitizeWorkspaceList(host, params["workspaces"], canonicalize);
      const presence = presenceWorkspaceList(host, params["workspaces"], canonicalize);
      session.presenceWorkspaces = presence.folders;
      session.localPresenceWorkspaces = presence.local;
      session.capabilities.clear();
      if (Array.isArray(params["capabilities"])) {
        for (const cap of params["capabilities"]) {
          if (session.capabilities.size >= MAX_SESSION_CAPABILITIES) break;
          if (typeof cap === "string" && cap.trim()) {
            session.capabilities.add(cap.trim().slice(0, 64));
          }
        }
      }
      session.sendJson({
        jsonrpc: "2.0",
        method: "bridge/welcome",
        params: {
          protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
          sessionId: session.sessionId,
          serverPid: process.pid,
        },
      });
      host.emitClientsChanged();
      break;
    }
    case "ide/workspacesChanged": {
      const canonicalize = canonicalizeEachOnce();
      session.workspaces = sanitizeWorkspaceList(host, params["workspaces"], canonicalize);
      const presence = presenceWorkspaceList(host, params["workspaces"], canonicalize);
      session.presenceWorkspaces = presence.folders;
      session.localPresenceWorkspaces = presence.local;
      host.emitClientsChanged();
      break;
    }
    case "ide/diagnosticsChanged":
    case "ide/diagnostics": {
      applySessionDiagnostics(host, session, params);
      host.emitDiagnosticsSnapshot();
      break;
    }
    case "ide/cursorChanged":
    case "ide/cursor": {
      session.lastCursor = normalizeCursorContext(params["cursor"], (uri) =>
        host.mapRemoteUriForServer(uri),
      );
      break;
    }
    case "ide/ping": {
      session.sendJson({
        jsonrpc: "2.0",
        method: "bridge/pong",
        params: { at: new Date().toISOString() },
      });
      break;
    }
    default:
      break;
  }
}
