import { clean, MAX_CALENDAR_BYTES, readCalendar, type Occurrence } from "../calendarFile.ts";
import { occurrencesIn } from "../calendarRepeats.ts";
import {
  ConnectorSecurityError,
  makeLiveConnectorTaint,
  pinnedHttpsRequest,
  sanitizeUntrustedConnectorText,
  validateConnectorHttpsUrl,
  type ConnectorDnsLookupAllFn,
  type ConnectorHttpsRequestOptions,
  type ConnectorHttpsResponse,
  type LiveConnectorTaintEnvelope,
} from "./connectorTransport.ts";

/**
 * SA-8 Strictly Read-Only CalDAV Calendar Connector (`REPORT calendar-query` / `VCALENDAR`/`VEVENT`).
 *
 * STRUCTURAL SECURITY INVARIANTS:
 * 1. Structurally OMITS `PUT`, `DELETE`, `MKCALENDAR`, `POST`, `PATCH`, `PROPPATCH`, `MOVE`,
 *    and `COPY` — ZERO code path exists to create, modify, or delete calendar resources.
 * 2. Strictly enforces HTTPS + SSRF guard (rejects loopback/link-local/cloud metadata unless
 *    explicitly private-LAN-pinned with a 64-hex DER SHA-256 certificate pin verified
 *    pre-transmit on `secureConnect`).
 * 3. Every fetched event, description, and attendee note is marked `readOutsideText: true`,
 *    `localOnly: true`, `sourceKind: "imported"`, `provenanceClass: "outside_tainted"`,
 *    `tainted: true`, `outside: true`, and `own: false` — permanently excluded from Dreaming 2.0
 *    and always nonce-framed when wired into `AgendaWatch`.
 */

export const CALDAV_CONNECTOR_KIND = "caldav_calendar" as const;

export const ALLOWED_CALDAV_HTTP_METHODS: ReadonlySet<string> = new Set([
  "REPORT",
  "PROPFIND",
  "GET",
]);

export interface CalDavConnectorConfig {
  /** HTTPS CalDAV calendar collection URL (e.g. `https://caldav.example.com/dav/calendars/user/work/`). */
  calendarUrl: string;
  /** User-facing calendar label (e.g. "Work CalDAV"). */
  calendarName?: string;
  /** Optional Basic auth username. */
  username?: string;
  /** Sealed write-only password. Never logged or echoed. */
  password?: string;
  /** Sealed write-only Bearer token. Never logged or echoed. */
  bearerToken?: string;
  allowPrivateLanPinned?: boolean;
  pinnedCertSha256?: string;
  caCertPem?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  lookupAll?: ConnectorDnsLookupAllFn;
  /** Optional injectable HTTPS requester for unit tests (always runs full SSRF + verb guard first). */
  httpsImpl?: (opts: ConnectorHttpsRequestOptions) => Promise<ConnectorHttpsResponse>;
}

export interface CalDavEventRecord extends LiveConnectorTaintEnvelope {
  uid: string;
  title: string;
  location: string;
  description: string;
  organizer: string | null;
  attendees: string[];
  start: Date;
  end: Date | null;
  allDay: boolean;
  calendar: string;
  own: false;
}

export interface CalDavFetchResult {
  events: CalDavEventRecord[];
  items: Occurrence[];
  unread: string[];
}

export interface CalDavAgendaFeed {
  readonly name: string;
  readonly connectorKind: typeof CALDAV_CONNECTOR_KIND;
  between(from: Date, to: Date): Promise<{ items: Occurrence[]; unread: string[] }>;
}

/**
 * Enforces strictly read-only CalDAV HTTP verbs (`REPORT`, `PROPFIND`, `GET`).
 * Unconditionally refuses `PUT`, `DELETE`, `MKCALENDAR`, `POST`, `PATCH`, `PROPPATCH`, etc.
 */
export function assertReadOnlyCalDavMethod(method: string): "REPORT" | "PROPFIND" | "GET" {
  const upper = method.trim().toUpperCase();
  if (!ALLOWED_CALDAV_HTTP_METHODS.has(upper)) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused mutating CalDAV HTTP method "${upper || "(empty)"}": CalDavConnector is strictly read-only (omits PUT/DELETE/MKCALENDAR).`,
    );
  }
  return upper as "REPORT" | "PROPFIND" | "GET";
}

function formatCalDavUtcTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** Builds an RFC 4791 read-only `calendar-query` REPORT XML body bounded to `[from, to]`. */
export function buildCalDavCalendarQueryXml(from: Date, to: Date): string {
  const start = formatCalDavUtcTimestamp(from);
  const end = formatCalDavUtcTimestamp(to);
  return [
    '<?xml version="1.0" encoding="utf-8" ?>',
    '<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
    "  <D:prop>",
    "    <D:getetag/>",
    "    <C:calendar-data/>",
    "  </D:prop>",
    "  <C:filter>",
    '    <C:comp-filter name="VCALENDAR">',
    '      <C:comp-filter name="VEVENT">',
    `        <C:time-range start="${start}" end="${end}"/>`,
    "      </C:comp-filter>",
    "    </C:comp-filter>",
    "  </C:filter>",
    "</C:calendar-query>",
  ].join("\n");
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Linear-time, XXE-proof extractor for `<calendar-data>` blocks from a CalDAV `multistatus`
 * XML response (supports any namespace prefix and CDATA sections). Also accepts raw `VCALENDAR`.
 */
export function extractCalendarDataBlocks(responseText: string): string[] {
  const bounded = responseText.slice(0, MAX_CALENDAR_BYTES);
  if (/^\s*BEGIN:VCALENDAR\b/i.test(bounded)) {
    return [bounded];
  }

  const blocks: string[] = [];
  const openRe = /<(?:[A-Za-z0-9_-]+:)?calendar-data\b[^>]*>/gi;
  const closeRe = /<\/(?:[A-Za-z0-9_-]+:)?calendar-data\s*>/gi;

  let cursor = 0;
  while (cursor < bounded.length) {
    openRe.lastIndex = cursor;
    const openMatch = openRe.exec(bounded);
    if (!openMatch) break;
    const contentStart = openMatch.index + openMatch[0].length;
    if (openMatch[0].endsWith("/>")) {
      cursor = contentStart;
      continue;
    }
    closeRe.lastIndex = contentStart;
    const closeMatch = closeRe.exec(bounded);
    if (!closeMatch) break;
    let inner = bounded.slice(contentStart, closeMatch.index).trim();
    if (inner.startsWith("<![CDATA[") && inner.endsWith("]]>")) {
      inner = inner.slice(9, -3);
    } else {
      inner = decodeXmlEntities(inner);
    }
    if (/BEGIN:VCALENDAR\b/i.test(inner)) {
      blocks.push(inner);
    }
    cursor = closeMatch.index + closeMatch[0].length;
  }
  return blocks;
}

interface ExtraVeventMetadata {
  description: string;
  organizer: string | null;
  attendees: string[];
}

function unescapeIcalText(raw: string): string {
  return raw
    .replace(/\\n/gi, "\n")
    .replace(/\\([,;\\])/g, "$1")
    .trim();
}

/** Extracts untrusted `DESCRIPTION`, `ORGANIZER`, and `ATTENDEE` notes keyed by `UID` or `SUMMARY`. */
function extractUntrustedVeventExtras(icalText: string): Map<string, ExtraVeventMetadata> {
  const unfolded = icalText
    .slice(0, MAX_CALENDAR_BYTES)
    .replace(/\r\n?/g, "\n")
    .replace(/\n[ \t]/g, "");
  const lines = unfolded.split("\n");
  const out = new Map<string, ExtraVeventMetadata>();

  let inEvent = false;
  let nested = 0;
  let uid = "";
  let summary = "";
  let description = "";
  let organizer: string | null = null;
  let attendees: string[] = [];

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      inEvent = true;
      nested = 0;
      uid = "";
      summary = "";
      description = "";
      organizer = null;
      attendees = [];
      continue;
    }
    if (!inEvent) continue;
    if (upper.startsWith("BEGIN:")) {
      nested += 1;
      continue;
    }
    if (upper.startsWith("END:") && upper !== "END:VEVENT") {
      nested = Math.max(0, nested - 1);
      continue;
    }
    if (upper === "END:VEVENT") {
      const meta: ExtraVeventMetadata = {
        description: sanitizeUntrustedConnectorText(description, 2_000),
        organizer: organizer ? sanitizeUntrustedConnectorText(organizer, 200) : null,
        attendees: attendees.slice(0, 32).map((a) => sanitizeUntrustedConnectorText(a, 200)),
      };
      if (uid) out.set(`uid:${uid}`, meta);
      if (summary) out.set(`title:${summary}`, meta);
      inEvent = false;
      continue;
    }
    if (nested > 0) continue;

    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const propName = (head.split(";")[0] ?? "").trim().toUpperCase();
    if (propName === "UID" && !uid) {
      uid = value.trim().slice(0, 300);
    } else if (propName === "SUMMARY" && !summary) {
      summary = clean(value);
    } else if (propName === "DESCRIPTION" && !description) {
      description = unescapeIcalText(value);
    } else if (propName === "ORGANIZER" && !organizer) {
      const cnMatch = /;CN=([^;:]+)/i.exec(head);
      const cn = cnMatch?.[1]?.replace(/^"|"$/g, "").trim() ?? "";
      const mailto = value.replace(/^mailto:/i, "").trim();
      organizer = cn ? `${cn} <${mailto}>` : mailto;
    } else if (propName === "ATTENDEE" && attendees.length < 32) {
      const cnMatch = /;CN=([^;:]+)/i.exec(head);
      const cn = cnMatch?.[1]?.replace(/^"|"$/g, "").trim() ?? "";
      const mailto = value.replace(/^mailto:/i, "").trim();
      const label = cn ? `${cn} <${mailto}>` : mailto;
      if (label) attendees.push(label);
    }
  }
  return out;
}

/**
 * Parses one or more iCalendar (`VCALENDAR`) blocks into strictly tainted `CalDavEventRecord`s
 * expanded within `[from, to]`.
 */
export function parseCalDavCalendars(
  icalBlocks: readonly string[],
  calendarName: string,
  from: Date,
  to: Date,
): CalDavFetchResult {
  const safeCalName = clean(calendarName) || "CalDAV";
  const events: CalDavEventRecord[] = [];
  const items: Occurrence[] = [];
  const unread: string[] = [];

  for (const block of icalBlocks) {
    const read = readCalendar(block);
    for (const note of read.notes) {
      unread.push(`${safeCalName} (${note})`);
    }
    const extras = extractUntrustedVeventExtras(block);
    const uidByTitle = new Map<string, string>();
    for (const ev of read.events) {
      if (ev.uid && !uidByTitle.has(ev.title)) {
        uidByTitle.set(ev.title, ev.uid);
      }
    }
    const expanded = occurrencesIn(read.events, safeCalName, from, to);
    for (const occ of expanded) {
      const uid = uidByTitle.get(occ.title) ?? `caldav-${occ.start.getTime()}`;
      const extra = extras.get(`uid:${uid}`) ?? extras.get(`title:${occ.title}`);
      const forcedExternalOcc: Occurrence = {
        ...occ,
        calendar: safeCalName,
        own: false,
      };
      items.push(forcedExternalOcc);
      events.push({
        ...makeLiveConnectorTaint(CALDAV_CONNECTOR_KIND),
        uid,
        title: forcedExternalOcc.title,
        location: forcedExternalOcc.location,
        description: extra?.description ?? "",
        organizer: extra?.organizer ?? null,
        attendees: extra?.attendees ?? [],
        start: forcedExternalOcc.start,
        end: forcedExternalOcc.end,
        allDay: forcedExternalOcc.allDay,
        calendar: safeCalName,
        own: false,
      });
    }
  }

  events.sort((a, b) => a.start.getTime() - b.start.getTime());
  items.sort((a, b) => a.start.getTime() - b.start.getTime());
  return { events, items, unread };
}

function buildAuthHeader(config: CalDavConnectorConfig): Record<string, string> {
  if (config.bearerToken && config.bearerToken.trim()) {
    return { Authorization: `Bearer ${config.bearerToken.trim()}` };
  }
  if (config.username && config.password) {
    const encoded = Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64");
    return { Authorization: `Basic ${encoded}` };
  }
  return {};
}

/**
 * Strictly Read-Only CalDAV Calendar Connector.
 * Structurally omits `PUT`, `DELETE`, `MKCALENDAR`, and all calendar mutation methods.
 */
export class CalDavConnector {
  readonly connectorKind = CALDAV_CONNECTOR_KIND;
  readonly readOnly = true as const;

  private readonly config: CalDavConnectorConfig;

  constructor(config: CalDavConnectorConfig) {
    if (!config.calendarUrl.trim()) {
      throw new ConnectorSecurityError("INVALID_URL", "CalDAV calendarUrl is required.");
    }
    this.config = config;
  }

  get calendarName(): string {
    return clean(this.config.calendarName ?? "") || "CalDAV";
  }

  /**
   * Executes a strictly read-only CalDAV request (`REPORT`, `PROPFIND`, or `GET`).
   * Refuses all write verbs BEFORE any network I/O.
   */
  async executeReadOnlyRequest(
    method: string,
    opts: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<ConnectorHttpsResponse> {
    const safeMethod = assertReadOnlyCalDavMethod(method);
    // Validate HTTPS + SSRF + TLS pin BEFORE calling any test double!
    await validateConnectorHttpsUrl(this.config.calendarUrl, {
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      lookupAll: this.config.lookupAll,
    });

    const requestOpts: ConnectorHttpsRequestOptions = {
      url: this.config.calendarUrl,
      method: safeMethod,
      headers: {
        ...buildAuthHeader(this.config),
        ...(opts.headers ?? {}),
      },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      caCertPem: this.config.caCertPem,
      timeoutMs: this.config.timeoutMs,
      maxResponseBytes: this.config.maxResponseBytes ?? MAX_CALENDAR_BYTES,
      lookupAll: this.config.lookupAll,
    };
    if (this.config.httpsImpl) {
      return this.config.httpsImpl(requestOpts);
    }
    return pinnedHttpsRequest(requestOpts);
  }

  /** Fetches upcoming CalDAV events via read-only `REPORT` (`calendar-query`). */
  async fetchUpcomingEvents(from: Date, to: Date): Promise<CalDavFetchResult> {
    const queryXml = buildCalDavCalendarQueryXml(from, to);
    const res = await this.executeReadOnlyRequest("REPORT", {
      headers: {
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
        Accept: "application/xml, text/xml, text/calendar",
      },
      body: queryXml,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`CalDAV REPORT failed with HTTP ${res.statusCode}.`);
    }
    const blocks = extractCalendarDataBlocks(res.text);
    return parseCalDavCalendars(blocks, this.calendarName, from, to);
  }

  /** Agenda-compatible read-only window query (`own: false` on every item). */
  async between(from: Date, to: Date): Promise<{ items: Occurrence[]; unread: string[] }> {
    const result = await this.fetchUpcomingEvents(from, to);
    return { items: result.items, unread: result.unread };
  }

  /** Returns a read-only feed adapter that plugs directly into Phase 4's `AgendaWatch`. */
  asAgendaFeed(): CalDavAgendaFeed {
    return {
      name: this.calendarName,
      connectorKind: CALDAV_CONNECTOR_KIND,
      between: (from: Date, to: Date) => this.between(from, to),
    };
  }
}
