import {
  WyomingBridgeServer,
  WyomingFrameParser,
  WyomingTcpClient,
  encodeWyomingEvent,
  isPrivateLanHost,
  WYOMING_PROTOCOL_VERSION,
  type WyomingAudioFormat,
  type WyomingBridgeOptions,
  type WyomingEvent,
  type WyomingServiceInfo,
} from "./wyoming.ts";

type PushEventSource =
  "inotify" | "ssh-journal" | "dbus" | "webhook" | "mqtt" | "ecosystem" | "api";

interface PushEvent {
  source: PushEventSource;
  topic: string;
  payload: Record<string, unknown>;
  at: number;
  coalescedCount?: number;
}

interface EventRule {
  id: string;
  source?: PushEventSource;
  topicPattern?: string;
  debounceMs?: number;
  maxPerMinute?: number;
  handler(event: PushEvent): void;
}

function topicMatches(pattern: string | undefined, topic: string): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return topic.startsWith(pattern.slice(0, -1));
  }
  return pattern === topic;
}

class LocalEventBus {
  private readonly now: () => number;
  private enabled: boolean;
  private readonly rules = new Map<
    string,
    {
      rule: EventRule;
      timer: NodeJS.Timeout | null;
      pending: PushEvent | null;
      hits: number[];
    }
  >();

  constructor(options?: { enabled?: boolean; now?: () => number }) {
    this.enabled = options?.enabled ?? false;
    this.now = options?.now ?? (() => Date.now());
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      for (const state of this.rules.values()) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.pending = null;
      }
    }
  }

  subscribe(rule: EventRule): () => void {
    this.unsubscribe(rule.id);
    this.rules.set(rule.id, { rule, timer: null, pending: null, hits: [] });
    return () => this.unsubscribe(rule.id);
  }

  subscribeAll(id: string, handler: (event: PushEvent) => void, maxPerMinute = 600): () => void {
    return this.subscribe({
      id,
      topicPattern: "*",
      maxPerMinute,
      handler,
    });
  }

  unsubscribe(id: string): void {
    const state = this.rules.get(id);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.rules.delete(id);
  }

  emit(input: Omit<PushEvent, "at"> & { at?: number }): boolean {
    if (!this.enabled) return false;
    const at = input.at ?? this.now();
    const baseEvent: PushEvent = { ...input, at };
    let matchedAny = false;

    for (const state of this.rules.values()) {
      const { rule } = state;
      if (rule.source && rule.source !== baseEvent.source) continue;
      if (!topicMatches(rule.topicPattern, baseEvent.topic)) continue;
      matchedAny = true;

      const maxPerMin = rule.maxPerMinute ?? 60;
      const cutoff = at - 60_000;
      state.hits = state.hits.filter((t) => t > cutoff);
      if (state.hits.length >= maxPerMin) continue;

      const debounceMs = rule.debounceMs ?? 0;
      if (debounceMs <= 0) {
        state.hits.push(at);
        rule.handler({ ...baseEvent, coalescedCount: 1 });
        continue;
      }

      const prevCount = state.pending?.coalescedCount ?? 0;
      state.pending = { ...baseEvent, coalescedCount: prevCount + 1 };
      if (!state.timer) {
        state.timer = setTimeout(() => {
          state.timer = null;
          const ready = state.pending;
          state.pending = null;
          if (!ready || !this.enabled) return;
          const fireAt = this.now();
          state.hits = state.hits.filter((t) => t > fireAt - 60_000);
          if (state.hits.length >= maxPerMin) return;
          state.hits.push(fireAt);
          rule.handler(ready);
        }, debounceMs);
        state.timer.unref?.();
      }
    }
    return matchedAny;
  }

  dispose(): void {
    for (const state of this.rules.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.rules.clear();
  }
}

function parseMqttPublishPacket(
  packet: Buffer,
): { topic: string; payload: string; qos: number } | null {
  if (packet.length < 4) return null;
  const first = packet.readUInt8(0);
  const packetType = first >> 4;
  if (packetType !== 3) return null;
  const qos = (first >> 1) & 0x03;
  if (qos > 2) return null;

  let multiplier = 1;
  let remaining = 0;
  let offset = 1;
  let encoded: number;
  do {
    if (offset >= packet.length || offset > 4) return null;
    encoded = packet.readUInt8(offset);
    offset += 1;
    remaining += (encoded & 127) * multiplier;
    multiplier *= 128;
  } while ((encoded & 128) !== 0);

  if (offset + remaining > packet.length) return null;
  const end = offset + remaining;
  if (offset + 2 > end) return null;
  const topicLen = packet.readUInt16BE(offset);
  offset += 2;
  if (offset + topicLen > end) return null;
  const topic = packet.subarray(offset, offset + topicLen).toString("utf8");
  offset += topicLen;
  if (qos > 0) {
    if (offset + 2 > end) return null;
    offset += 2;
  }
  const payload = packet.subarray(offset, end).toString("utf8");
  if (!topic) return null;
  return { topic, payload, qos };
}

export {
  WyomingBridgeServer,
  WyomingFrameParser,
  WyomingTcpClient,
  encodeWyomingEvent,
  WYOMING_PROTOCOL_VERSION,
  type WyomingAudioFormat,
  type WyomingBridgeOptions,
  type WyomingEvent,
  type WyomingServiceInfo,
};

/**
 * Optional Home Assistant, LAN MQTT & Wyoming Satellite Bridge Plugin (`defaultEnabled: false`).
 *
 * Connects exclusively to private LAN Home Assistant / MQTT / Wyoming hosts (`isPrivateLanHost`),
 * parses incoming MQTT v3.1.1 PUBLISH payloads into normalized `LocalEventBus` events,
 * hosts an optional Wyoming JSON-over-TCP bridge for ESP32 / RPi voice satellites,
 * and gates physical device service calls behind approval & hands-off checks.
 */

export interface HaEntityState {
  entityId: string;
  state: string;
  lastChanged: string;
}

export interface HomeAssistantPluginDeps {
  brokerHost?: string;
  bus?: LocalEventBus;
  initialEntities?: readonly HaEntityState[];
  onCallService?: (domain: string, service: string, entityId: string) => Promise<{ ok: boolean }>;
  wyoming?: Omit<WyomingBridgeOptions, "bus">;
}

const DOMAIN_SERVICE_RE = /^[a-z0-9_]{1,32}\.[a-z0-9_]{1,40}$/;
const ENTITY_ID_RE = /^[a-z0-9_]{1,32}\.[a-z0-9_.-]{1,64}$/;

export function createHomeAssistantMqttPlugin(deps: HomeAssistantPluginDeps = {}) {
  const defaultHost = deps.brokerHost ?? "192.168.50.10";
  if (!isPrivateLanHost(defaultHost)) {
    throw new Error(`Refused non-LAN Home Assistant host "${defaultHost}".`);
  }

  const bus = deps.bus ?? new LocalEventBus({ enabled: true });
  const entities = new Map<string, HaEntityState>();
  for (const e of deps.initialEntities ?? []) {
    entities.set(e.entityId, { ...e });
  }
  const wyomingBridge = deps.wyoming ? new WyomingBridgeServer({ ...deps.wyoming, bus }) : null;

  return {
    id: "home-assistant-mqtt",
    bus,
    wyomingBridge,
    createWyomingBridge(options: Omit<WyomingBridgeOptions, "bus"> = {}): WyomingBridgeServer {
      return new WyomingBridgeServer({ ...options, bus });
    },
    ingestMqttPacket(packet: Buffer, host = defaultHost): boolean {
      if (!isPrivateLanHost(host)) {
        throw new Error(`Refused MQTT packet from non-LAN host "${host}".`);
      }
      const parsed = parseMqttPublishPacket(packet);
      if (!parsed) return false;
      entities.set(parsed.topic.replace(/\//g, "."), {
        entityId: parsed.topic,
        state: parsed.payload.slice(0, 120),
        lastChanged: new Date().toISOString(),
      });
      return bus.emit({
        source: "mqtt",
        topic: parsed.topic,
        payload: { raw: parsed.payload.slice(0, 240), qos: parsed.qos, host },
      });
    },
    async handleTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const bare = toolName.replace(/^plugin:/, "");
      const host =
        typeof args["host"] === "string" && args["host"].trim() ? args["host"].trim() : defaultHost;
      if (!isPrivateLanHost(host)) {
        throw new Error(`Refused non-LAN Home Assistant host "${host}".`);
      }
      switch (bare) {
        case "ha.list_entities": {
          const domain = typeof args["domain"] === "string" ? args["domain"].trim() : "";
          const list = [...entities.values()].filter(
            (e) => !domain || e.entityId.startsWith(`${domain}.`),
          );
          return { host, count: list.length, entities: list, outsideText: true };
        }
        case "ha.sensor_state": {
          const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
          if (!ENTITY_ID_RE.test(entityId)) {
            throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
          }
          const found = entities.get(entityId) ?? null;
          return { host, entityId, found, outsideText: true };
        }
        case "ha.call_service": {
          const targetService = typeof args["service"] === "string" ? args["service"].trim() : "";
          const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
          if (!DOMAIN_SERVICE_RE.test(targetService)) {
            throw new Error(`Invalid HA service "${targetService}" (expected domain.service).`);
          }
          if (!ENTITY_ID_RE.test(entityId)) {
            throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
          }
          const parts = targetService.split(".");
          const domain = parts[0] ?? "";
          const service = parts[1] ?? "";
          if (!deps.onCallService) {
            return {
              ok: false,
              host,
              domain,
              service,
              entityId,
              reason: "No Home Assistant connection is configured to perform the call.",
            };
          }
          const res = await deps.onCallService(domain, service, entityId);
          return { ok: res.ok, host, domain, service, entityId };
        }
        default:
          throw new Error(`Unknown plugin tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
  settings?: Record<string, unknown>;
}

const HA_TIMEOUT_MS = 8000;

export interface HomeAssistantRestSettings {
  /** Base URL of Home Assistant, e.g. http://192.168.50.10:8123 (must be on the LAN). */
  baseUrl: string;
  /** A Home Assistant long-lived access token. */
  token: string;
}

/** Reads haUrl / haToken from the plugin's settings; null when either is missing. */
export function homeAssistantRestSettingsFrom(
  settings: Record<string, unknown> | undefined,
): HomeAssistantRestSettings | null {
  const baseUrl = typeof settings?.["haUrl"] === "string" ? settings["haUrl"].trim() : "";
  const token = typeof settings?.["haToken"] === "string" ? settings["haToken"].trim() : "";
  if (!baseUrl || !token) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
}

async function haRequest(
  rest: HomeAssistantRestSettings,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${rest.baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${rest.token}`,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(HA_TIMEOUT_MS),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function haEntityFrom(raw: unknown): HaEntityState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["entity_id"] !== "string") return null;
  return {
    entityId: r["entity_id"],
    state: typeof r["state"] === "string" ? r["state"].slice(0, 120) : String(r["state"] ?? ""),
    lastChanged: typeof r["last_changed"] === "string" ? r["last_changed"] : "",
  };
}

/**
 * The three Home Assistant tools over its REST API (GET /api/states, GET /api/states/<id>,
 * POST /api/services/<domain>/<service>). The host is the configured one only: the `host`
 * argument the model passes is ignored, so a token is never sent anywhere else.
 */
export async function handleHomeAssistantRestTool(
  rest: HomeAssistantRestSettings,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const bare = toolName.replace(/^plugin:/, "");
  let host: string;
  try {
    host = new URL(rest.baseUrl).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return { ok: false, reason: `Home Assistant URL "${rest.baseUrl}" is not a valid URL.` };
  }
  if (!isPrivateLanHost(host)) {
    return { ok: false, reason: `Refused non-LAN Home Assistant host "${host}".` };
  }
  const failed = (status: number): Record<string, unknown> => ({
    ok: false,
    host,
    reason:
      status === 401 || status === 403
        ? "Home Assistant refused the token."
        : `Home Assistant answered HTTP ${status}.`,
  });
  switch (bare) {
    case "ha.list_entities": {
      const domain = typeof args["domain"] === "string" ? args["domain"].trim() : "";
      const res = await haRequest(rest, "GET", "/api/states");
      if (res.status !== 200 || !Array.isArray(res.json)) return failed(res.status);
      const list = res.json
        .map(haEntityFrom)
        .filter((e): e is HaEntityState => e !== null)
        .filter((e) => !domain || e.entityId.startsWith(`${domain}.`));
      return {
        ok: true,
        host,
        count: list.length,
        entities: list.slice(0, 200),
        outsideText: true,
      };
    }
    case "ha.sensor_state": {
      const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
      if (!ENTITY_ID_RE.test(entityId)) {
        throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
      }
      const res = await haRequest(rest, "GET", `/api/states/${encodeURIComponent(entityId)}`);
      if (res.status === 404) return { ok: true, host, entityId, found: null, outsideText: true };
      if (res.status !== 200) return failed(res.status);
      return { ok: true, host, entityId, found: haEntityFrom(res.json), outsideText: true };
    }
    case "ha.call_service": {
      const targetService = typeof args["service"] === "string" ? args["service"].trim() : "";
      const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
      if (!DOMAIN_SERVICE_RE.test(targetService)) {
        throw new Error(`Invalid HA service "${targetService}" (expected domain.service).`);
      }
      if (!ENTITY_ID_RE.test(entityId)) {
        throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
      }
      const [domain = "", service = ""] = targetService.split(".");
      const res = await haRequest(
        rest,
        "POST",
        `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
        { entity_id: entityId },
      );
      if (res.status !== 200) return { ...failed(res.status), domain, service, entityId };
      const changed = Array.isArray(res.json) ? res.json.length : 0;
      return { ok: true, host, domain, service, entityId, changedStates: changed };
    }
    default:
      throw new Error(`Unknown plugin tool "${toolName}".`);
  }
}

export async function execute(
  input: Record<string, unknown> = {},
  context: PluginExecuteContext = {},
): Promise<Record<string, unknown>> {
  const args =
    typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"])
      ? (input["args"] as Record<string, unknown>)
      : input;
  const rawAction =
    typeof context.action === "string" && context.action.trim() && context.action !== "run"
      ? context.action.trim()
      : typeof input["tool"] === "string" && input["tool"].trim()
        ? input["tool"].trim()
        : "plugin:ha.list_entities";
  // The host is never taken from the model; a non-LAN one is still refused outright.
  if (typeof args["host"] === "string" && args["host"].trim() && !isPrivateLanHost(args["host"])) {
    throw new Error(`Refused non-LAN Home Assistant host "${args["host"].trim()}".`);
  }
  const rest = homeAssistantRestSettingsFrom(context.settings);
  if (!rest) {
    // No entity data or service call is invented: without a configured Home Assistant this
    // plugin has nothing to read and nothing to switch.
    return {
      ok: false,
      reason:
        "Home Assistant is not configured for this plugin (set haUrl and haToken in its settings, and add haUrl to its destinations).",
    };
  }
  try {
    return await handleHomeAssistantRestTool(rest, rawAction, args);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (/^Invalid |^Unknown plugin tool/.test(reason)) throw err;
    return { ok: false, reason: `Could not reach Home Assistant: ${reason}` };
  }
}

export default execute;
