import type { TLSSocket } from "node:tls";
import {
  connectPinnedTlsSocket,
  ConnectorSecurityError,
  makeLiveConnectorTaint,
  pinnedHttpsRequest,
  sanitizeUntrustedConnectorText,
  validateAndResolveConnectorHost,
  validateConnectorHttpsUrl,
  type ConnectorDnsLookupAllFn,
  type ConnectorHttpsRequestOptions,
  type ConnectorHttpsResponse,
  type LiveConnectorTaintEnvelope,
} from "./connectorTransport.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";

/**
 * SA-8 Read-Only + Draft-Only Email Connector (IMAP over TLS & JMAP over HTTPS).
 *
 * STRUCTURAL SECURITY INVARIANTS:
 * 1. Structurally OMITS all email transmission (`SEND`, SMTP transport, JMAP `EmailSubmission/*`).
 *    There is ZERO code path in this module to transmit or submit an email.
 * 2. Hard JMAP method firewall: explicitly rejects `EmailSubmission/*`, `Email/destroy`,
 *    `Mailbox/destroy`, `Mailbox/set`, and any `Email/set` containing `destroy`, `update`,
 *    or a `create` object without `keywords["$draft"] === true`.
 * 3. Hard IMAP command firewall: strictly TLS (IMAPS, rejects SMTP ports 25/465/587/2525),
 *    read-only `EXAMINE` + `BODY.PEEK`, and draft-only `APPEND` with `(\Draft)` strictly to
 *    the Drafts mailbox.
 * 4. Every fetched record is stamped `readOutsideText: true`, `localOnly: true`,
 *    `sourceKind: "imported"`, `provenanceClass: "outside_tainted"`, `tainted: true`,
 *    `outside: true` — permanently excluded from Dreaming 2.0 promotion.
 */

export const EMAIL_CONNECTOR_KIND = "email_draft_only" as const;

const FORBIDDEN_SMTP_PORTS: ReadonlySet<number> = new Set([25, 465, 587, 2525]);

export const ALLOWED_JMAP_READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "Core/echo",
  "Mailbox/get",
  "Mailbox/query",
  "Mailbox/queryChanges",
  "Thread/get",
  "Email/query",
  "Email/get",
  "Email/queryChanges",
]);

export const FORBIDDEN_JMAP_METHOD_PATTERNS: readonly RegExp[] = [
  /^EmailSubmission(?:\/|$)/i,
  /^Email\/destroy$/i,
  /^Mailbox\/destroy$/i,
  /^Mailbox\/set$/i,
  /^Identity\/set$/i,
  /^VacationResponse\/set$/i,
  /^SieveScript\//i,
];

export const ALLOWED_IMAP_COMMANDS: ReadonlySet<string> = new Set([
  "CAPABILITY",
  "LOGIN",
  "AUTHENTICATE",
  "LIST",
  "EXAMINE",
  "SEARCH",
  "FETCH",
  "APPEND",
  "NOOP",
  "LOGOUT",
]);

export type JmapMethodInvocation = readonly [
  methodName: string,
  args: Record<string, unknown>,
  callId: string,
];

export interface EmailAddress {
  name?: string;
  email: string;
}

export interface EmailMailboxRecord extends LiveConnectorTaintEnvelope {
  id: string;
  name: string;
  role: string | null;
  totalEmails: number;
  unreadEmails: number;
}

export interface EmailMessageRecord extends LiveConnectorTaintEnvelope {
  id: string;
  threadId: string | null;
  mailboxIds: string[];
  subject: string;
  from: EmailAddress[];
  to: EmailAddress[];
  date: string | null;
  preview: string;
  bodyText: string;
  isDraft: boolean;
}

export interface EmailThreadRecord extends LiveConnectorTaintEnvelope {
  id: string;
  emailIds: string[];
  subject: string;
  participants: string[];
  latestDate: string | null;
  preview: string;
}

export interface EmailDraftInput {
  to: readonly string[];
  cc?: readonly string[];
  subject: string;
  bodyText: string;
  inReplyTo?: string;
  mailboxId?: string;
}

export interface EmailDraftResult extends LiveConnectorTaintEnvelope {
  draftId: string;
  mailboxId: string;
  savedAsDraftOnly: true;
  transmitted: false;
  subject: string;
  to: string[];
}

export interface EmailListOptions {
  mailboxId?: string;
  mailboxName?: string;
  limit?: number;
}

export interface EmailSearchOptions extends EmailListOptions {
  from?: string;
  subject?: string;
}

export interface JmapEmailConnectorConfig {
  protocol: "jmap";
  /** HTTPS JMAP session URL (e.g. `https://api.fastmail.com/jmap/session`). */
  sessionUrl: string;
  /** Optional explicit HTTPS JMAP API URL (otherwise discovered from session). */
  apiUrl?: string;
  /** Optional account ID (otherwise discovered from `primaryAccounts["urn:ietf:params:jmap:mail"]`). */
  accountId?: string;
  /** Sealed write-only Bearer token or Basic password. Never logged or echoed. */
  bearerToken?: string;
  username?: string;
  password?: string;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  caCertPem?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  lookupAll?: ConnectorDnsLookupAllFn;
  /** Optional injectable HTTPS requester for unit tests (still runs full SSRF & JMAP firewall first). */
  httpsImpl?: (opts: ConnectorHttpsRequestOptions) => Promise<ConnectorHttpsResponse>;
}

export interface ImapEmailConnectorConfig {
  protocol: "imap";
  /** IMAPS hostname (strictly TLS; plaintext IMAP & SMTP ports refused). */
  host: string;
  /** IMAPS port (default 993; SMTP ports 25/465/587/2525 refused). */
  port?: number;
  username: string;
  /** Sealed write-only password. Never logged or echoed. */
  password: string;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  caCertPem?: string;
  timeoutMs?: number;
  lookupAll?: ConnectorDnsLookupAllFn;
}

export type EmailConnectorConfig = JmapEmailConnectorConfig | ImapEmailConnectorConfig;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates that a single JMAP method call is strictly read-only OR draft-only `Email/set`.
 * Unconditionally rejects `EmailSubmission/*`, `Email/destroy`, `Mailbox/destroy`, and any
 * non-draft mutation.
 */
export function assertAllowedJmapMethodCall(invocation: JmapMethodInvocation): void {
  if (!Array.isArray(invocation) || invocation.length < 3) {
    throw new ConnectorSecurityError("WRITE_OPERATION_FORBIDDEN", "Malformed JMAP method invocation.");
  }
  const [rawMethod, args] = invocation;
  const method = typeof rawMethod === "string" ? rawMethod.trim() : "";
  if (!method) {
    throw new ConnectorSecurityError("WRITE_OPERATION_FORBIDDEN", "Empty JMAP method name.");
  }

  for (const forbidden of FORBIDDEN_JMAP_METHOD_PATTERNS) {
    if (forbidden.test(method)) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        `Refused forbidden JMAP method "${method}": email connector is strictly read-only + draft-only (no send/destroy).`,
      );
    }
  }

  if (ALLOWED_JMAP_READ_ONLY_METHODS.has(method)) {
    return;
  }

  if (method === "Email/set") {
    if (!isRecord(args)) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Refused JMAP "Email/set": missing argument object.',
      );
    }
    if (args["destroy"] !== undefined) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Refused JMAP "Email/set" with "destroy": destructive email operations are forbidden.',
      );
    }
    if (args["update"] !== undefined) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Refused JMAP "Email/set" with "update": mutating existing emails is forbidden.',
      );
    }
    const createMap = args["create"];
    if (!isRecord(createMap) || Object.keys(createMap).length === 0) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Refused JMAP "Email/set": only draft creation (`create` with `$draft: true`) is permitted.',
      );
    }
    for (const [clientId, draftObj] of Object.entries(createMap)) {
      if (!isRecord(draftObj)) {
        throw new ConnectorSecurityError(
          "WRITE_OPERATION_FORBIDDEN",
          `Refused JMAP "Email/set" create entry "${clientId}": invalid draft payload.`,
        );
      }
      const keywords = draftObj["keywords"];
      if (!isRecord(keywords) || keywords["$draft"] !== true) {
        throw new ConnectorSecurityError(
          "WRITE_OPERATION_FORBIDDEN",
          `Refused JMAP "Email/set" create entry "${clientId}": must explicitly set keywords["$draft"] = true.`,
        );
      }
      const mailboxIds = draftObj["mailboxIds"];
      if (
        !isRecord(mailboxIds) ||
        Object.entries(mailboxIds).filter(([, v]) => v === true).length === 0
      ) {
        throw new ConnectorSecurityError(
          "WRITE_OPERATION_FORBIDDEN",
          `Refused JMAP "Email/set" create entry "${clientId}": must specify Drafts mailboxIds.`,
        );
      }
    }
    return;
  }

  throw new ConnectorSecurityError(
    "WRITE_OPERATION_FORBIDDEN",
    `Refused non-allowlisted JMAP method "${method}": only read-only queries and draft-only Email/set are permitted.`,
  );
}

/** Validates an entire batch of JMAP methodCalls before any network traffic is sent. */
export function assertAllowedJmapMethodCalls(
  methodCalls: readonly JmapMethodInvocation[],
): void {
  if (!Array.isArray(methodCalls) || methodCalls.length === 0) {
    throw new ConnectorSecurityError("WRITE_OPERATION_FORBIDDEN", "Empty JMAP methodCalls list.");
  }
  for (const call of methodCalls) {
    assertAllowedJmapMethodCall(call);
  }
}

/**
 * Validates an IMAP command verb before writing to the TLS socket.
 * Rejects SELECT, STORE, EXPUNGE, DELETE, RENAME, COPY, MOVE, and any SMTP/SEND verbs.
 */
export function assertAllowedImapCommand(rawCommandLine: string): void {
  const trimmed = rawCommandLine.trim();
  const verb = (trimmed.split(/\s+/)[0] ?? "").toUpperCase();
  if (!ALLOWED_IMAP_COMMANDS.has(verb)) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused forbidden IMAP command "${verb || "(empty)"}": only read-only inspection and Drafts APPEND are allowed.`,
    );
  }
  if (verb === "APPEND") {
    const appendMatch = /^APPEND\s+(?:"((?:[^"\\]|\\.)+)"|([^\s"]+))\s+\(\\Draft\)(?:\s|$)/i.exec(
      trimmed,
    );
    if (!appendMatch) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Refused IMAP APPEND without explicit Drafts mailbox and "(\\Draft)" flag.',
      );
    }
    const targetMailbox = (appendMatch[1] ?? appendMatch[2] ?? "").trim();
    if (!/drafts?/i.test(targetMailbox)) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        `Refused IMAP APPEND targeting non-Drafts mailbox "${targetMailbox}".`,
      );
    }
  }
  if (verb === "FETCH" && /\bBODY\[/i.test(trimmed)) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      "Refused mutating IMAP FETCH BODY[]; must use read-only BODY.PEEK[].",
    );
  }
}

function sanitizeHeaderValue(raw: string, fieldName: string): string {
  const cleaned = withoutUnseen(raw, { keepBreaks: false }).trim();
  if (/[\r\n]/.test(cleaned)) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused CRLF header injection in draft ${fieldName}.`,
    );
  }
  return cleaned.slice(0, 500);
}

function sanitizeEmailAddressList(list: readonly string[], fieldName: string): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const clean = sanitizeHeaderValue(raw, fieldName);
    if (!clean) continue;
    if (!/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/.test(clean)) {
      throw new ConnectorSecurityError(
        "INVALID_URL",
        `Invalid email address in draft ${fieldName}: "${clean.slice(0, 64)}".`,
      );
    }
    out.push(clean);
  }
  return out;
}

function buildAuthHeader(username?: string, password?: string, bearerToken?: string): Record<string, string> {
  if (bearerToken && bearerToken.trim()) {
    return { Authorization: `Bearer ${bearerToken.trim()}` };
  }
  if (username && password) {
    const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    return { Authorization: `Basic ${encoded}` };
  }
  return {};
}

function parseAddressArray(raw: unknown): EmailAddress[] {
  if (!Array.isArray(raw)) return [];
  const out: EmailAddress[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const email = typeof item["email"] === "string" ? sanitizeUntrustedConnectorText(item["email"], 256) : "";
    if (!email) continue;
    const name = typeof item["name"] === "string" ? sanitizeUntrustedConnectorText(item["name"], 160) : "";
    out.push(name ? { name, email } : { email });
  }
  return out;
}

function extractJmapBodyText(emailObj: Record<string, unknown>): string {
  const bodyValues = isRecord(emailObj["bodyValues"]) ? emailObj["bodyValues"] : null;
  const textBody = Array.isArray(emailObj["textBody"]) ? emailObj["textBody"] : [];
  if (bodyValues) {
    for (const part of textBody) {
      if (isRecord(part) && typeof part["partId"] === "string") {
        const val = bodyValues[part["partId"]];
        if (isRecord(val) && typeof val["value"] === "string") {
          return sanitizeUntrustedConnectorText(val["value"], 6_000);
        }
      }
    }
    for (const val of Object.values(bodyValues)) {
      if (isRecord(val) && typeof val["value"] === "string") {
        return sanitizeUntrustedConnectorText(val["value"], 6_000);
      }
    }
  }
  if (typeof emailObj["preview"] === "string") {
    return sanitizeUntrustedConnectorText(emailObj["preview"], 1_000);
  }
  return "";
}

function toTaintedEmailRecord(emailObj: Record<string, unknown>): EmailMessageRecord {
  const id = typeof emailObj["id"] === "string" ? emailObj["id"] : "";
  const threadId = typeof emailObj["threadId"] === "string" ? emailObj["threadId"] : null;
  const mailboxIds = isRecord(emailObj["mailboxIds"])
    ? Object.entries(emailObj["mailboxIds"])
        .filter(([, v]) => v === true)
        .map(([k]) => k)
    : [];
  const subject =
    typeof emailObj["subject"] === "string"
      ? sanitizeUntrustedConnectorText(emailObj["subject"], 300)
      : "(no subject)";
  const preview =
    typeof emailObj["preview"] === "string"
      ? sanitizeUntrustedConnectorText(emailObj["preview"], 500)
      : "";
  const bodyText = extractJmapBodyText(emailObj);
  const date = typeof emailObj["receivedAt"] === "string" ? emailObj["receivedAt"] : null;
  const keywords = isRecord(emailObj["keywords"]) ? emailObj["keywords"] : {};
  const isDraft = keywords["$draft"] === true;

  return {
    ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
    id,
    threadId,
    mailboxIds,
    subject,
    from: parseAddressArray(emailObj["from"]),
    to: parseAddressArray(emailObj["to"]),
    date,
    preview,
    bodyText,
    isDraft,
  };
}

function quoteImapString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new ConnectorSecurityError("WRITE_OPERATION_FORBIDDEN", "Refused control characters in IMAP argument.");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function parseRfc5322Summary(uid: string, rawHeadersAndBody: string, mailboxName: string): EmailMessageRecord {
  const splitIdx = rawHeadersAndBody.search(/\r?\n\r?\n/);
  const headerPart = splitIdx >= 0 ? rawHeadersAndBody.slice(0, splitIdx) : rawHeadersAndBody;
  const bodyPart = splitIdx >= 0 ? rawHeadersAndBody.slice(splitIdx).trim() : "";

  const headers = new Map<string, string>();
  const unfolded = headerPart.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
  }

  const parseAddrHeader = (raw: string | undefined): EmailAddress[] => {
    if (!raw) return [];
    const out: EmailAddress[] = [];
    for (const part of raw.split(",")) {
      const m = /<([^>\s]+@[^>\s]+)>/.exec(part);
      const email = m?.[1] ?? part.trim();
      if (!email.includes("@")) continue;
      const name = m ? part.slice(0, m.index).replace(/^["'\s]+|["'\s]+$/g, "") : "";
      out.push({
        ...(name ? { name: sanitizeUntrustedConnectorText(name, 160) } : {}),
        email: sanitizeUntrustedConnectorText(email, 256),
      });
    }
    return out;
  };

  const subject = sanitizeUntrustedConnectorText(headers.get("subject") ?? "(no subject)", 300);
  const bodyText = sanitizeUntrustedConnectorText(bodyPart, 6_000);
  const preview = bodyText.slice(0, 300);
  const dateRaw = headers.get("date");
  const dateMs = dateRaw ? Date.parse(dateRaw) : Number.NaN;

  return {
    ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
    id: uid,
    threadId: headers.get("message-id")?.trim() ?? null,
    mailboxIds: [mailboxName],
    subject,
    from: parseAddrHeader(headers.get("from")),
    to: parseAddrHeader(headers.get("to")),
    date: Number.isFinite(dateMs) ? new Date(dateMs).toISOString() : null,
    preview,
    bodyText,
    isDraft: /drafts?/i.test(mailboxName),
  };
}

/**
 * Minimal read-only + Drafts-APPEND IMAP4 client running strictly over a pre-verified pinned TLS socket.
 */
class PinnedImapSession {
  private readonly socket: TLSSocket;
  private buffer = "";
  private tagCounter = 0;

  constructor(socket: TLSSocket) {
    this.socket = socket;
  }

  private readUntil(predicate: (buf: string) => number, timeoutMs = 15_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const existing = predicate(this.buffer);
      if (existing >= 0) {
        const chunk = this.buffer.slice(0, existing);
        this.buffer = this.buffer.slice(existing);
        resolve(chunk);
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new ConnectorSecurityError("TIMEOUT", "IMAP response timed out."));
      }, timeoutMs);
      timer.unref();
      const onData = (data: Buffer): void => {
        this.buffer += data.toString("utf8");
        if (this.buffer.length > 4 * 1024 * 1024) {
          cleanup();
          reject(new ConnectorSecurityError("RESPONSE_TOO_LARGE", "IMAP response exceeded 4 MiB cap."));
          return;
        }
        const idx = predicate(this.buffer);
        if (idx >= 0) {
          const chunk = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx);
          cleanup();
          resolve(chunk);
        }
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("IMAP TLS connection closed unexpectedly."));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.socket.off("data", onData);
        this.socket.off("error", onError);
        this.socket.off("close", onClose);
      };
      this.socket.on("data", onData);
      this.socket.once("error", onError);
      this.socket.once("close", onClose);
    });
  }

  async readGreeting(timeoutMs?: number): Promise<string> {
    return this.readUntil((buf) => {
      const nl = buf.indexOf("\n");
      return nl >= 0 ? nl + 1 : -1;
    }, timeoutMs);
  }

  async command(cmd: string, timeoutMs?: number): Promise<string> {
    assertAllowedImapCommand(cmd);
    this.tagCounter += 1;
    const tag = `A${String(this.tagCounter).padStart(4, "0")}`;
    this.socket.write(`${tag} ${cmd}\r\n`, "utf8");
    const response = await this.readUntil((buf) => {
      const re = new RegExp(`(?:^|\\r?\\n)${tag} (?:OK|NO|BAD)[^\\n]*\\n`, "m");
      const m = re.exec(buf);
      return m ? m.index + m[0].length : -1;
    }, timeoutMs);
    const statusRe = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)([^\\r\\n]*)`, "m");
    const statusMatch = statusRe.exec(response);
    if (!statusMatch || statusMatch[1] !== "OK") {
      throw new Error(withoutSecrets(`IMAP command failed (${statusMatch?.[1] ?? "ERR"}).`));
    }
    return response;
  }

  async appendDraft(mailboxName: string, rfc5322Message: string, timeoutMs?: number): Promise<string> {
    if (!/drafts?/i.test(mailboxName)) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        "Refused IMAP APPEND targeting a non-Drafts mailbox.",
      );
    }
    const payloadBuf = Buffer.from(rfc5322Message, "utf8");
    const cmdHead = `APPEND ${quoteImapString(mailboxName)} (\\Draft) {${payloadBuf.byteLength}}`;
    assertAllowedImapCommand(cmdHead);
    this.tagCounter += 1;
    const tag = `A${String(this.tagCounter).padStart(4, "0")}`;
    this.socket.write(`${tag} ${cmdHead}\r\n`, "utf8");
    // Wait for server continuation "+ " or immediate tagged status
    const cont = await this.readUntil((buf) => {
      const nl = buf.indexOf("\n");
      return nl >= 0 ? nl + 1 : -1;
    }, timeoutMs);
    if (!cont.startsWith("+")) {
      throw new Error("IMAP server did not accept APPEND draft literal continuation.");
    }
    this.socket.write(payloadBuf);
    this.socket.write("\r\n", "utf8");
    const response = await this.readUntil((buf) => {
      const re = new RegExp(`(?:^|\\r?\\n)${tag} (?:OK|NO|BAD)[^\\n]*\\n`, "m");
      const m = re.exec(buf);
      return m ? m.index + m[0].length : -1;
    }, timeoutMs);
    if (!new RegExp(`(?:^|\\r?\\n)${tag} OK\\b`, "m").test(response)) {
      throw new Error("IMAP APPEND draft was rejected by the server.");
    }
    return response;
  }

  close(): void {
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
  }
}

/**
 * Read-Only + Draft-Only Email Connector supporting JMAP (HTTPS) and IMAP (IMAPS TLS).
 *
 * Structurally OMITS `send`, `sendEmail`, `sendMessage`, `submitEmail`, and SMTP transport.
 */
export class EmailConnector {
  readonly connectorKind = EMAIL_CONNECTOR_KIND;
  readonly draftOnly = true as const;
  readonly canSend = false as const;

  private readonly config: EmailConnectorConfig;
  private cachedJmapSession: { apiUrl: string; accountId: string } | null = null;

  constructor(config: EmailConnectorConfig) {
    if (config.protocol === "imap") {
      const port = config.port ?? 993;
      if (FORBIDDEN_SMTP_PORTS.has(port)) {
        throw new ConnectorSecurityError(
          "WRITE_OPERATION_FORBIDDEN",
          `Refused SMTP port ${port}: EmailConnector strictly omits SMTP and only supports IMAPS read/draft-only access.`,
        );
      }
      if (!config.host.trim()) {
        throw new ConnectorSecurityError("INVALID_URL", "IMAPS host is required.");
      }
    } else if (config.protocol === "jmap") {
      if (!config.sessionUrl.trim()) {
        throw new ConnectorSecurityError("INVALID_URL", "JMAP sessionUrl is required.");
      }
    } else {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        'Unsupported email connector protocol; only "jmap" and "imap" (draft-only) are permitted.',
      );
    }
    this.config = config;
  }

  private async runHttps(opts: ConnectorHttpsRequestOptions): Promise<ConnectorHttpsResponse> {
    // Always enforce SSRF + TLS validation BEFORE calling any injected test double!
    await validateConnectorHttpsUrl(opts.url, {
      allowPrivateLanPinned: opts.allowPrivateLanPinned,
      pinnedCertSha256: opts.pinnedCertSha256,
      lookupAll: opts.lookupAll,
    });
    if (this.config.protocol === "jmap" && this.config.httpsImpl) {
      return this.config.httpsImpl(opts);
    }
    return pinnedHttpsRequest(opts);
  }

  private async resolveJmapSession(): Promise<{ apiUrl: string; accountId: string }> {
    if (this.config.protocol !== "jmap") {
      throw new Error("JMAP session requested on non-JMAP email connector.");
    }
    if (this.cachedJmapSession) return this.cachedJmapSession;
    if (this.config.apiUrl && this.config.accountId) {
      await validateConnectorHttpsUrl(this.config.apiUrl, {
        allowPrivateLanPinned: this.config.allowPrivateLanPinned,
        pinnedCertSha256: this.config.pinnedCertSha256,
        lookupAll: this.config.lookupAll,
      });
      this.cachedJmapSession = { apiUrl: this.config.apiUrl, accountId: this.config.accountId };
      return this.cachedJmapSession;
    }

    const res = await this.runHttps({
      url: this.config.sessionUrl,
      method: "GET",
      headers: {
        Accept: "application/json",
        ...buildAuthHeader(this.config.username, this.config.password, this.config.bearerToken),
      },
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      caCertPem: this.config.caCertPem,
      timeoutMs: this.config.timeoutMs,
      maxResponseBytes: this.config.maxResponseBytes,
      lookupAll: this.config.lookupAll,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`JMAP session discovery failed with HTTP ${res.statusCode}.`);
    }
    const parsed: unknown = JSON.parse(res.text);
    if (!isRecord(parsed) || typeof parsed["apiUrl"] !== "string") {
      throw new Error("JMAP session response missing apiUrl.");
    }
    const primaryAccounts = isRecord(parsed["primaryAccounts"]) ? parsed["primaryAccounts"] : {};
    const accountId =
      this.config.accountId ??
      (typeof primaryAccounts["urn:ietf:params:jmap:mail"] === "string"
        ? primaryAccounts["urn:ietf:params:jmap:mail"]
        : "");
    if (!accountId) {
      throw new Error("JMAP session response missing primary mail accountId.");
    }
    // Re-validate discovered apiUrl against the exact same SSRF / TLS / pin policy!
    await validateConnectorHttpsUrl(parsed["apiUrl"], {
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      lookupAll: this.config.lookupAll,
    });
    this.cachedJmapSession = { apiUrl: parsed["apiUrl"], accountId };
    return this.cachedJmapSession;
  }

  /**
   * Executes a guarded JMAP request. Structurally rejects `EmailSubmission/*`,
   * `Email/destroy`, `Mailbox/destroy`, and any non-draft write BEFORE any network I/O.
   */
  async executeJmapRequest(
    methodCalls: readonly JmapMethodInvocation[],
  ): Promise<readonly [string, Record<string, unknown>, string][]> {
    // Structural firewall runs FIRST — before any session discovery or socket connect!
    assertAllowedJmapMethodCalls(methodCalls);

    if (this.config.protocol !== "jmap") {
      throw new Error("executeJmapRequest is only supported when protocol is jmap.");
    }
    const session = await this.resolveJmapSession();
    const payload = JSON.stringify({
      using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
      methodCalls: methodCalls.map(([name, args, callId]) => [
        name,
        { accountId: session.accountId, ...args },
        callId,
      ]),
    });

    const res = await this.runHttps({
      url: session.apiUrl,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...buildAuthHeader(this.config.username, this.config.password, this.config.bearerToken),
      },
      body: payload,
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      caCertPem: this.config.caCertPem,
      timeoutMs: this.config.timeoutMs,
      maxResponseBytes: this.config.maxResponseBytes,
      lookupAll: this.config.lookupAll,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`JMAP API request failed with HTTP ${res.statusCode}.`);
    }
    const parsed: unknown = JSON.parse(res.text);
    if (!isRecord(parsed) || !Array.isArray(parsed["methodResponses"])) {
      throw new Error("Malformed JMAP response: missing methodResponses.");
    }
    return parsed["methodResponses"] as [string, Record<string, unknown>, string][];
  }

  private async withImapSession<T>(fn: (session: PinnedImapSession) => Promise<T>): Promise<T> {
    if (this.config.protocol !== "imap") {
      throw new Error("IMAP session requested on non-IMAP email connector.");
    }
    const port = this.config.port ?? 993;
    if (FORBIDDEN_SMTP_PORTS.has(port)) {
      throw new ConnectorSecurityError("WRITE_OPERATION_FORBIDDEN", `Refused SMTP port ${port}.`);
    }
    // Validate host/port + SSRF + pin BEFORE opening TLS socket
    await validateAndResolveConnectorHost({
      host: this.config.host,
      port,
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      lookupAll: this.config.lookupAll,
    });
    const { socket } = await connectPinnedTlsSocket({
      host: this.config.host,
      port,
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      caCertPem: this.config.caCertPem,
      timeoutMs: this.config.timeoutMs,
      lookupAll: this.config.lookupAll,
    });
    const session = new PinnedImapSession(socket);
    try {
      await session.readGreeting(this.config.timeoutMs);
      await session.command(
        `LOGIN ${quoteImapString(this.config.username)} ${quoteImapString(this.config.password)}`,
        this.config.timeoutMs,
      );
      return await fn(session);
    } finally {
      await session.command("LOGOUT", 3_000).catch(() => undefined);
      session.close();
    }
  }

  /** Lists mailboxes/folders read-only. Every item is stamped tainted & local-only. */
  async listMailboxes(): Promise<EmailMailboxRecord[]> {
    if (this.config.protocol === "jmap") {
      const responses = await this.executeJmapRequest([["Mailbox/get", {}, "mb0"]]);
      const mbResp = responses.find(([name]) => name === "Mailbox/get")?.[1];
      const list = Array.isArray(mbResp?.["list"]) ? mbResp["list"] : [];
      const out: EmailMailboxRecord[] = [];
      for (const item of list) {
        if (!isRecord(item) || typeof item["id"] !== "string") continue;
        out.push({
          ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
          id: item["id"],
          name: sanitizeUntrustedConnectorText(
            typeof item["name"] === "string" ? item["name"] : item["id"],
            120,
          ),
          role: typeof item["role"] === "string" ? item["role"].toLowerCase() : null,
          totalEmails: typeof item["totalEmails"] === "number" ? item["totalEmails"] : 0,
          unreadEmails: typeof item["unreadEmails"] === "number" ? item["unreadEmails"] : 0,
        });
      }
      return out;
    }

    return this.withImapSession(async (session) => {
      const raw = await session.command('LIST "" "*"', this.config.timeoutMs);
      const out: EmailMailboxRecord[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (?:"([^"]+)"|(\S+))/i.exec(line.trim());
        if (!m) continue;
        const attrs = (m[1] ?? "").toLowerCase();
        const name = (m[2] ?? m[3] ?? "").trim();
        if (!name) continue;
        const role = attrs.includes("\\drafts") || /^drafts$/i.test(name)
          ? "drafts"
          : attrs.includes("\\inbox") || /^inbox$/i.test(name)
            ? "inbox"
            : attrs.includes("\\sent")
              ? "sent"
              : null;
        out.push({
          ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
          id: name,
          name: sanitizeUntrustedConnectorText(name, 120),
          role,
          totalEmails: 0,
          unreadEmails: 0,
        });
      }
      return out;
    });
  }

  /** Read-only folder listing alias. */
  async listFolders(): Promise<EmailMailboxRecord[]> {
    return this.listMailboxes();
  }

  /** Lists email messages read-only (never marks messages as read). */
  async listMessages(options: EmailListOptions = {}): Promise<EmailMessageRecord[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    if (this.config.protocol === "jmap") {
      const filter: Record<string, unknown> = {};
      if (options.mailboxId) filter["inMailbox"] = options.mailboxId;
      const responses = await this.executeJmapRequest([
        [
          "Email/query",
          {
            ...(Object.keys(filter).length > 0 ? { filter } : {}),
            sort: [{ property: "receivedAt", isAscending: false }],
            limit,
          },
          "q0",
        ],
        [
          "Email/get",
          {
            "#ids": { resultOf: "q0", name: "Email/query", path: "/ids" },
            properties: [
              "id",
              "threadId",
              "mailboxIds",
              "subject",
              "from",
              "to",
              "receivedAt",
              "preview",
              "keywords",
              "textBody",
              "bodyValues",
            ],
            fetchTextBodyValues: true,
            maxBodyValueBytes: 16_384,
          },
          "g0",
        ],
      ]);
      const getResp = responses.find(([name]) => name === "Email/get")?.[1];
      const list = Array.isArray(getResp?.["list"]) ? getResp["list"] : [];
      return list.filter(isRecord).map(toTaintedEmailRecord);
    }

    return this.imapFetchMessages(options.mailboxName ?? options.mailboxId ?? "INBOX", "ALL", limit);
  }

  /** Searches email messages read-only. Every returned record is tainted & local-only. */
  async searchMessages(query: string, options: EmailSearchOptions = {}): Promise<EmailMessageRecord[]> {
    const cleanQuery = withoutUnseen(query, { keepBreaks: false }).trim().slice(0, 200);
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    if (this.config.protocol === "jmap") {
      const filter: Record<string, unknown> = {};
      if (cleanQuery) filter["text"] = cleanQuery;
      if (options.mailboxId) filter["inMailbox"] = options.mailboxId;
      if (options.from) filter["from"] = options.from.trim().slice(0, 120);
      if (options.subject) filter["subject"] = options.subject.trim().slice(0, 120);

      const responses = await this.executeJmapRequest([
        [
          "Email/query",
          {
            filter,
            sort: [{ property: "receivedAt", isAscending: false }],
            limit,
          },
          "sq0",
        ],
        [
          "Email/get",
          {
            "#ids": { resultOf: "sq0", name: "Email/query", path: "/ids" },
            properties: [
              "id",
              "threadId",
              "mailboxIds",
              "subject",
              "from",
              "to",
              "receivedAt",
              "preview",
              "keywords",
              "textBody",
              "bodyValues",
            ],
            fetchTextBodyValues: true,
            maxBodyValueBytes: 16_384,
          },
          "sg0",
        ],
      ]);
      const getResp = responses.find(([name]) => name === "Email/get")?.[1];
      const list = Array.isArray(getResp?.["list"]) ? getResp["list"] : [];
      return list.filter(isRecord).map(toTaintedEmailRecord);
    }

    const criteria = cleanQuery ? `TEXT ${quoteImapString(cleanQuery)}` : "ALL";
    return this.imapFetchMessages(options.mailboxName ?? options.mailboxId ?? "INBOX", criteria, limit);
  }

  /** Lists conversation threads read-only, grouped by threadId. */
  async listThreads(options: EmailListOptions = {}): Promise<EmailThreadRecord[]> {
    const messages = await this.listMessages(options);
    const grouped = new Map<string, EmailMessageRecord[]>();
    for (const msg of messages) {
      const tid = msg.threadId ?? msg.id;
      const bucket = grouped.get(tid) ?? [];
      bucket.push(msg);
      grouped.set(tid, bucket);
    }
    const threads: EmailThreadRecord[] = [];
    for (const [threadId, msgs] of grouped.entries()) {
      const first = msgs[0];
      if (!first) continue;
      const participants = [
        ...new Set(msgs.flatMap((m) => [...m.from, ...m.to].map((a) => a.email))),
      ];
      threads.push({
        ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
        id: threadId,
        emailIds: msgs.map((m) => m.id),
        subject: first.subject,
        participants,
        latestDate: first.date,
        preview: first.preview,
      });
    }
    return threads;
  }

  /** Fetches a single message read-only by ID. */
  async getMessage(messageId: string): Promise<EmailMessageRecord | null> {
    const cleanId = messageId.trim();
    if (!cleanId) return null;
    if (this.config.protocol === "jmap") {
      const responses = await this.executeJmapRequest([
        [
          "Email/get",
          {
            ids: [cleanId],
            properties: [
              "id",
              "threadId",
              "mailboxIds",
              "subject",
              "from",
              "to",
              "receivedAt",
              "preview",
              "keywords",
              "textBody",
              "bodyValues",
            ],
            fetchTextBodyValues: true,
            maxBodyValueBytes: 32_768,
          },
          "one0",
        ],
      ]);
      const getResp = responses.find(([name]) => name === "Email/get")?.[1];
      const list = Array.isArray(getResp?.["list"]) ? getResp["list"] : [];
      const first = list.find(isRecord);
      return first ? toTaintedEmailRecord(first) : null;
    }

    if (!/^\d+$/.test(cleanId)) {
      throw new ConnectorSecurityError("INVALID_URL", "IMAP message ID must be numeric.");
    }
    const msgs = await this.imapFetchMessages("INBOX", cleanId, 1, [cleanId]);
    return msgs[0] ?? null;
  }

  private async imapFetchMessages(
    mailboxName: string,
    searchCriteria: string,
    limit: number,
    explicitSeqs?: readonly string[],
  ): Promise<EmailMessageRecord[]> {
    return this.withImapSession(async (session) => {
      await session.command(`EXAMINE ${quoteImapString(mailboxName)}`, this.config.timeoutMs);
      let seqs: string[];
      if (explicitSeqs) {
        seqs = [...explicitSeqs];
      } else {
        const searchResp = await session.command(`SEARCH ${searchCriteria}`, this.config.timeoutMs);
        const searchLine = searchResp
          .split(/\r?\n/)
          .find((l) => l.trim().toUpperCase().startsWith("* SEARCH"));
        seqs = searchLine
          ? searchLine
              .trim()
              .split(/\s+/)
              .slice(2)
              .filter((tok) => /^\d+$/.test(tok))
              .slice(-limit)
              .reverse()
          : [];
      }
      const out: EmailMessageRecord[] = [];
      for (const seq of seqs.slice(0, limit)) {
        const fetchResp = await session.command(`FETCH ${seq} (BODY.PEEK[])`, this.config.timeoutMs);
        const litMatch = /\{(\d+)\}\r?\n/.exec(fetchResp);
        const rawMsg = litMatch?.[1]
          ? fetchResp.slice(
              litMatch.index + litMatch[0].length,
              litMatch.index + litMatch[0].length + Number.parseInt(litMatch[1], 10),
            )
          : fetchResp;
        out.push(parseRfc5322Summary(seq, rawMsg, mailboxName));
      }
      return out;
    });
  }

  /**
   * DRAFT-ONLY creation: saves a draft strictly to the Drafts mailbox (`$draft: true` in JMAP,
   * `APPEND "Drafts" (\Draft)` in IMAP). NEVER transmits or submits email.
   */
  async createDraft(input: EmailDraftInput): Promise<EmailDraftResult> {
    const to = sanitizeEmailAddressList(input.to, "to");
    if (to.length === 0) {
      throw new ConnectorSecurityError("INVALID_URL", "Draft requires at least one valid recipient.");
    }
    const cc = input.cc ? sanitizeEmailAddressList(input.cc, "cc") : [];
    const subject = sanitizeHeaderValue(input.subject, "subject") || "(no subject)";
    const bodyText = withoutUnseen(input.bodyText, { keepBreaks: true }).slice(0, 64_000);
    const inReplyTo = input.inReplyTo ? sanitizeHeaderValue(input.inReplyTo, "inReplyTo") : undefined;

    if (this.config.protocol === "jmap") {
      const mailboxes = await this.listMailboxes();
      const draftsBox =
        (input.mailboxId
          ? mailboxes.find((m) => m.id === input.mailboxId && (m.role === "drafts" || /drafts?/i.test(m.name)))
          : undefined) ??
        mailboxes.find((m) => m.role === "drafts") ??
        mailboxes.find((m) => /^drafts?$/i.test(m.name));
      if (!draftsBox) {
        throw new ConnectorSecurityError(
          "WRITE_OPERATION_FORBIDDEN",
          "Could not locate a Drafts mailbox; refusing to save draft anywhere else.",
        );
      }

      const createPayload: Record<string, unknown> = {
        mailboxIds: { [draftsBox.id]: true },
        keywords: { $draft: true },
        to: to.map((email) => ({ email })),
        ...(cc.length > 0 ? { cc: cc.map((email) => ({ email })) } : {}),
        subject,
        ...(inReplyTo ? { inReplyTo: [inReplyTo] } : {}),
        bodyValues: {
          body: { value: bodyText, isEncodingProblem: false, isTruncated: false },
        },
        textBody: [{ partId: "body", type: "text/plain" }],
      };

      const responses = await this.executeJmapRequest([
        ["Email/set", { create: { draft1: createPayload } }, "d0"],
      ]);
      const setResp = responses.find(([name]) => name === "Email/set")?.[1];
      const created = isRecord(setResp?.["created"]) ? setResp["created"] : null;
      const createdDraft = created && isRecord(created["draft1"]) ? created["draft1"] : null;
      const draftId = typeof createdDraft?.["id"] === "string" ? createdDraft["id"] : "";
      if (!draftId) {
        throw new Error("JMAP server did not confirm draft creation.");
      }

      return {
        ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
        draftId,
        mailboxId: draftsBox.id,
        savedAsDraftOnly: true,
        transmitted: false,
        subject,
        to,
      };
    }

    // IMAPS draft-only APPEND to Drafts mailbox
    const mailboxes = await this.listMailboxes();
    const draftsBox =
      mailboxes.find((m) => m.role === "drafts") ??
      mailboxes.find((m) => /^drafts?$/i.test(m.name));
    if (!draftsBox) {
      throw new ConnectorSecurityError(
        "WRITE_OPERATION_FORBIDDEN",
        "Could not locate an IMAP Drafts mailbox; refusing to APPEND elsewhere.",
      );
    }

    const rfc5322Lines = [
      `To: ${to.join(", ")}`,
      ...(cc.length > 0 ? [`Cc: ${cc.join(", ")}`] : []),
      `Subject: ${subject}`,
      ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="utf-8"',
      "",
      bodyText.replace(/\r?\n/g, "\r\n"),
    ];
    const rfc5322 = rfc5322Lines.join("\r\n");

    const draftId = await this.withImapSession(async (session) => {
      const resp = await session.appendDraft(draftsBox.name, rfc5322, this.config.timeoutMs);
      const uidMatch = /\[APPENDUID\s+\d+\s+(\d+)\]/i.exec(resp);
      return uidMatch?.[1] ?? `imap-draft-${Date.now()}`;
    });

    return {
      ...makeLiveConnectorTaint(EMAIL_CONNECTOR_KIND),
      draftId,
      mailboxId: draftsBox.name,
      savedAsDraftOnly: true,
      transmitted: false,
      subject,
      to,
    };
  }
}
