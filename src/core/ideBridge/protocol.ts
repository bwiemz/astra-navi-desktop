import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { validateHttpHostHeader } from "../listenerSecurity.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  MAX_DIAGNOSTIC_CODE_CHARS,
  MAX_DIAGNOSTIC_FILE_PATH_CHARS,
  MAX_DIAGNOSTIC_MESSAGE_CHARS,
  MAX_DIAGNOSTIC_SOURCE_CHARS,
  MAX_DIAGNOSTIC_URI_CHARS,
  MAX_WS_FRAME_BYTES,
} from "./constants.ts";
import {
  decodeFileUriInput,
  isPathInsideWorkspace,
  isVscodeRemoteUri,
} from "./pathContainment.ts";
import type {
  IdeCursorContext,
  IdeDiagnostic,
  IdeDiagnosticSeverity,
  IdeLocation,
  IdeRange,
  IdeSymbolInfo,
  ReplyBounds,
} from "./types.ts";

// ---------- Auth & HTTP Security Helpers ----------

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== "string" || !expectedToken) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const provided = match?.[1];
  if (!provided) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function countRawHeader(rawHeaders: readonly string[] | undefined, headerName: string): number {
  if (!Array.isArray(rawHeaders) || rawHeaders.length < 2) return 0;
  const target = headerName.toLowerCase();
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? "").toLowerCase() === target) {
      count += 1;
    }
  }
  return count;
}

export function isAllowedLoopbackHostRequest(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
  expectedPort: number,
): boolean {
  const checked = validateHttpHostHeader(req, {
    mode: "loopback",
    expectedPort,
    allowedHosts: ["127.0.0.1"],
    allowMissingPort: true,
  });
  return checked.ok;
}

export function hasDisallowedOriginRequest(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
): boolean {
  // Native clients / Node / VS Code Extension Host do not send browser Origin headers.
  // Reject ANY Origin header (including duplicates, "null", or cross-origin values) to defeat CSRF.
  if (countRawHeader(req.rawHeaders, "origin") > 0) return true;
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return false;
  if (Array.isArray(originHeader)) return true;
  return originHeader.trim() !== "" || originHeader === "";
}

export function hasDuplicateAuthorizationHeader(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
): boolean {
  if (countRawHeader(req.rawHeaders, "authorization") > 1) return true;
  return Array.isArray(req.headers.authorization);
}

// ---------- RFC 6455 Minimal Zero-Dependency WebSocket Framing ----------

export function encodeWsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface DecodedWsFrame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  data: Buffer;
}

export function decodeWsFrames(
  buf: Buffer,
  maxBytes = MAX_WS_FRAME_BYTES,
): { frames: DecodedWsFrame[]; rest: Buffer; protocolError?: string } {
  const frames: DecodedWsFrame[] = [];
  let offset = 0;

  while (buf.length - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (buf.length < pos + 2) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (buf.length < pos + 8) break;
      const bigLen = buf.readBigUInt64BE(pos);
      if (bigLen > BigInt(maxBytes)) {
        return { frames, rest: Buffer.alloc(0), protocolError: "Frame exceeds maximum size." };
      }
      payloadLen = Number(bigLen);
      pos += 8;
    }

    if (payloadLen > maxBytes) {
      return { frames, rest: Buffer.alloc(0), protocolError: "Frame exceeds maximum size." };
    }

    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + payloadLen) break;

    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskLen;

    const data = Buffer.from(buf.subarray(pos, pos + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    frames.push({ fin, opcode, masked, data });
    offset = pos + payloadLen;
  }

  return { frames, rest: buf.subarray(offset) };
}

export function replyStaysInside(file: string, bounds: ReplyBounds): boolean {
  if ("workspaces" in bounds) {
    return bounds.workspaces.some((ws) => isPathInsideWorkspace(file, ws));
  }
  return (
    bounds.buildRoots.some((root) => isPathInsideWorkspace(file, root)) &&
    bounds.folders.some((folder) => isPathInsideWorkspace(file, folder))
  );
}

// ---------- Diagnostic / Cursor Normalization ----------

function normalizeSeverity(raw: unknown): IdeDiagnosticSeverity {
  if (raw === "error" || raw === 0 || raw === 1) return "error";
  if (raw === "warning" || raw === 2) return "warning";
  if (raw === "hint" || raw === 4) return "hint";
  return "info";
}

export function normalizeDiagnostic(
  raw: unknown,
  remoteMapper?: (uri: string) => string | undefined,
): IdeDiagnostic | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  let fileRaw =
    typeof r["file"] === "string"
      ? r["file"].trim()
      : typeof r["uri"] === "string"
        ? isVscodeRemoteUri(r["uri"])
          ? r["uri"].trim()
          : decodeFileUriInput(r["uri"]).trim()
        : "";
  if (isVscodeRemoteUri(fileRaw)) {
    const mapped = remoteMapper?.(fileRaw);
    if (!mapped) return null;
    fileRaw = mapped;
  }
  const message = typeof r["message"] === "string" ? r["message"].trim() : "";
  if (!fileRaw || fileRaw.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS || !message) return null;
  const line = typeof r["line"] === "number" && Number.isFinite(r["line"]) ? Math.max(1, Math.round(r["line"])) : 1;
  const column = typeof r["column"] === "number" && Number.isFinite(r["column"]) ? Math.max(1, Math.round(r["column"])) : 1;
  const endLine = typeof r["endLine"] === "number" && Number.isFinite(r["endLine"]) ? Math.max(line, Math.round(r["endLine"])) : line;
  const endColumn = typeof r["endColumn"] === "number" && Number.isFinite(r["endColumn"]) ? Math.max(1, Math.round(r["endColumn"])) : column;
  const uri =
    typeof r["uri"] === "string" && r["uri"].length <= MAX_DIAGNOSTIC_URI_CHARS
      ? r["uri"]
      : undefined;
  const source =
    typeof r["source"] === "string" && r["source"].trim()
      ? withoutSecrets(r["source"].trim()).slice(0, MAX_DIAGNOSTIC_SOURCE_CHARS)
      : undefined;
  const code =
    typeof r["code"] === "string" && r["code"].trim()
      ? withoutSecrets(r["code"].trim()).slice(0, MAX_DIAGNOSTIC_CODE_CHARS)
      : typeof r["code"] === "number" && Number.isFinite(r["code"])
        ? r["code"]
        : undefined;
  const diag: IdeDiagnostic = {
    file: fileRaw,
    line,
    column,
    endLine,
    endColumn,
    severity: normalizeSeverity(r["severity"]),
    message: withoutSecrets(message).slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS),
    ...(uri !== undefined ? { uri } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(code !== undefined ? { code } : {}),
  };
  return diag;
}

function normalizeRange(raw: unknown): IdeRange | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["startLine"] !== "number") return null;
  return {
    startLine: Math.max(1, Math.round(r["startLine"])),
    startColumn: Math.max(1, Math.round(Number(r["startColumn"] ?? 1))),
    endLine: Math.max(1, Math.round(Number(r["endLine"] ?? r["startLine"]))),
    endColumn: Math.max(1, Math.round(Number(r["endColumn"] ?? 1))),
  };
}

/** A selection range from the wire: whole or nothing. 1-based integers, end not before start. */
function normalizeSelectionRange(raw: unknown): IdeRange | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const { startLine, startColumn, endLine, endColumn } = r;
  const all = [startLine, startColumn, endLine, endColumn];
  if (!all.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1)) {
    return null;
  }
  const [sl, sc, el, ec] = all as [number, number, number, number];
  if (el < sl || (el === sl && ec < sc)) return null;
  return { startLine: sl, startColumn: sc, endLine: el, endColumn: ec };
}

function normalizeSymbol(raw: unknown): IdeSymbolInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r["name"] === "string" ? r["name"].trim() : "";
  const kind = typeof r["kind"] === "string" ? r["kind"].trim() : "";
  const range = normalizeRange(r["range"]);
  if (!name || !kind || !range) return null;
  const selectionRange = normalizeRange(r["selectionRange"]);
  return {
    name: name.slice(0, 200),
    kind: kind.slice(0, 60),
    ...(typeof r["detail"] === "string" && r["detail"] ? { detail: withoutSecrets(r["detail"]).slice(0, 400) } : {}),
    ...(typeof r["containerName"] === "string" && r["containerName"]
      ? { containerName: r["containerName"].slice(0, 200) }
      : {}),
    range,
    ...(selectionRange ? { selectionRange } : {}),
  };
}

export function normalizeCursorContext(
  raw: unknown,
  remoteMapper?: (uri: string) => string | undefined,
): IdeCursorContext | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  let file = typeof r["file"] === "string" ? r["file"].trim() : "";
  if (!file && typeof r["uri"] === "string" && isVscodeRemoteUri(r["uri"])) {
    file = r["uri"].trim();
  }
  if (isVscodeRemoteUri(file)) {
    const mapped = remoteMapper?.(file);
    if (!mapped) return null;
    file = mapped;
  }
  if (!file) return null;
  const line = typeof r["line"] === "number" && Number.isFinite(r["line"]) ? Math.max(1, Math.round(r["line"])) : 1;
  const column = typeof r["column"] === "number" && Number.isFinite(r["column"]) ? Math.max(1, Math.round(r["column"])) : 1;
  const hover = Array.isArray(r["hover"])
    ? r["hover"]
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        .map((h) => withoutSecrets(h).slice(0, 2000))
        .slice(0, 10)
    : undefined;
  const definitions = Array.isArray(r["definitions"])
    ? r["definitions"]
        .map((d): IdeLocation | null => {
          if (!d || typeof d !== "object") return null;
          const loc = d as Record<string, unknown>;
          if (typeof loc["file"] !== "string" || !loc["file"]) return null;
          let defFile = loc["file"].trim();
          if (isVscodeRemoteUri(defFile)) {
            const mapped = remoteMapper?.(defFile);
            if (!mapped) return null;
            defFile = mapped;
          }
          return {
            file: defFile,
            line: Math.max(1, Math.round(Number(loc["line"] ?? 1))),
            column: Math.max(1, Math.round(Number(loc["column"] ?? 1))),
            ...(typeof loc["endLine"] === "number" ? { endLine: Math.max(1, Math.round(loc["endLine"])) } : {}),
            ...(typeof loc["endColumn"] === "number" ? { endColumn: Math.max(1, Math.round(loc["endColumn"])) } : {}),
          };
        })
        .filter((d): d is IdeLocation => d !== null)
        .slice(0, 20)
    : undefined;

  const selectionRange = normalizeSelectionRange(r["selectionRange"]);
  const version = r["documentVersion"];
  const documentVersion =
    typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : undefined;

  return {
    file,
    ...(typeof r["uri"] === "string" ? { uri: r["uri"] } : {}),
    languageId: typeof r["languageId"] === "string" ? r["languageId"].slice(0, 64) : "plaintext",
    line,
    column,
    lineText: typeof r["lineText"] === "string" ? withoutSecrets(r["lineText"]).slice(0, 1000) : "",
    selection: typeof r["selection"] === "string" ? withoutSecrets(r["selection"]).slice(0, 4000) : "",
    ...(typeof r["word"] === "string" && r["word"] ? { word: r["word"].slice(0, 200) } : {}),
    symbol: normalizeSymbol(r["symbol"]),
    ...(r["enclosingSymbol"] !== undefined
      ? { enclosingSymbol: normalizeSymbol(r["enclosingSymbol"]) }
      : {}),
    ...(hover && hover.length > 0 ? { hover } : {}),
    ...(definitions && definitions.length > 0 ? { definitions } : {}),
    ...(typeof r["active"] === "boolean" ? { active: r["active"] } : {}),
    ...(selectionRange ? { selectionRange } : {}),
    ...(documentVersion !== undefined ? { documentVersion } : {}),
    ...(typeof r["dirty"] === "boolean" ? { dirty: r["dirty"] } : {}),
  };
}
