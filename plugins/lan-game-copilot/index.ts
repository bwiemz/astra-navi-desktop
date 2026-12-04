import { realpath, readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { isForbiddenProcessMemoryPath } from "../../src/core/antiCheatGuard.ts";
import { isPrivateLanHost } from "../../src/core/workerMesh.ts";

/**
 * Optional Read-Only Official Game Telemetry & LAN Co-op Plugin (`defaultEnabled: false`).
 *
 * Anti-Cheat Safe Contract:
 * - ZERO game-process memory reads (explicitly blocks `/proc/*`, `/dev/*`, raw device paths).
 * - ZERO DirectX/Vulkan DLL injection or overlay hooks.
 * - Strictly HTTP `GET` (`redirect: "error"`) to loopback/RFC1918 LAN hosts or read-only files
 *   inside user-approved telemetry directories (e.g. War Thunder `http://127.0.0.1:8111`,
 *   RimWorld/Minecraft/Factorio file or localhost HTTP status bridges).
 * - All external game payloads are marked `outsideText: true` so prompt-injection guardrails apply.
 */

export type OfficialTelemetryGame = "war-thunder" | "rimworld" | "minecraft" | "factorio";

export interface TelemetrySafetyBoundary {
  readonly readOnly: true;
  readonly zeroMemoryReads: true;
  readonly zeroDllInjection: true;
  readonly transport: "http-get-localhost" | "file-readonly" | "injected-readonly";
}

export interface LanGameTelemetrySnapshot {
  game: string;
  host: string;
  playersOnline: number;
  tickRateHz: number;
  statusLine: string;
  metrics?: Record<string, number | string | boolean>;
  safetyBoundary?: TelemetrySafetyBoundary;
}

export interface OfficialTelemetryResult {
  game: OfficialTelemetryGame;
  source: string;
  summary: string;
  metrics: Record<string, number | string | boolean>;
  readOnly: true;
  outsideText: true;
  safetyBoundary: TelemetrySafetyBoundary;
}

export interface LanGameCopilotDeps {
  allowedHosts?: readonly string[];
  /** Explicit user-approved local directories permitted for read-only game telemetry files. */
  approvedTelemetryDirs?: readonly string[];
  /** Optional custom telemetry callback for existing LAN snapshot callers/tests. */
  fetchTelemetry?: (host: string, game: string) => Promise<LanGameTelemetrySnapshot>;
  /** Injectable strictly read-only HTTP GET fetcher for tests and local bridge calls. */
  httpGetJson?: (url: string, timeoutMs: number) => Promise<unknown>;
  /** Injectable strictly read-only file reader for tests. */
  readLocalTextFile?: (absPath: string, maxBytes: number) => Promise<string>;
}

const MAX_TELEMETRY_BYTES = 512 * 1024; // 512 KB cap
const DEFAULT_HTTP_TIMEOUT_MS = 2_000;

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function finiteNum(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function cleanTelemetryText(raw: unknown, maxLen = 160): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += raw[i];
    else out += " ";
  }
  return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

function normalizePort(raw: unknown, fallback: number): number {
  const port = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return fallback;
  return port;
}

async function defaultHttpGetJson(url: string, timeoutMs: number): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported telemetry URL protocol "${parsed.protocol}".`);
  }
  if (!isPrivateLanHost(parsed.hostname)) {
    throw new Error(
      `Refused non-LAN game telemetry host "${parsed.hostname}". Only loopback or private LAN hosts are allowed.`,
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: { Accept: "application/json, text/plain;q=0.5" },
    });
    if (!response.ok) {
      throw new Error(`Telemetry endpoint returned HTTP ${response.status}.`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_TELEMETRY_BYTES) {
      throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
    }
    let text: string;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_TELEMETRY_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
          }
          chunks.push(value);
        }
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_TELEMETRY_BYTES) {
        throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
      }
    }
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultReadLocalTextFile(absPath: string, maxBytes: number): Promise<string> {
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error("Telemetry target path must be a regular file.");
  }
  if (info.size > maxBytes) {
    throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
  }
  const text = await readFile(absPath, "utf8");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
  }
  return text;
}

/**
 * Resolves and validates a read-only telemetry file path against an explicit list of
 * approved directories, blocking path traversal, symlinks outside root, and `/proc`/`/dev` memory reads.
 */
export async function validateReadOnlyTelemetryPath(
  filePath: string,
  approvedDirs: readonly string[],
  options: { skipRealpath?: boolean } = {},
): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid telemetry file path.");
  }
  if (isForbiddenProcessMemoryPath(trimmed)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${trimmed}".`,
    );
  }
  if (approvedDirs.length === 0) {
    throw new Error(
      "No approved read-only telemetry directories are configured. Grant an explicit telemetry folder first.",
    );
  }

  const candidate = resolve(trimmed);
  if (isForbiddenProcessMemoryPath(candidate)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${candidate}".`,
    );
  }

  const realCandidate = options.skipRealpath
    ? candidate
    : await realpath(candidate).catch(() => candidate);
  if (isForbiddenProcessMemoryPath(realCandidate)) {
    throw new Error(
      `Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${realCandidate}".`,
    );
  }

  for (const dir of approvedDirs) {
    const resolvedDir = resolve(dir);
    const realDir = options.skipRealpath
      ? resolvedDir
      : await realpath(resolvedDir).catch(() => resolvedDir);
    const rel = relative(realDir, realCandidate);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      return realCandidate;
    }
  }
  throw new Error(
    `Refused telemetry file "${trimmed}" outside approved read-only telemetry directories.`,
  );
}

/** Parses official War Thunder `http://127.0.0.1:8111/state` + `/indicators` JSON cleanly. */
export function parseWarThunderTelemetry(
  statePayload: unknown,
  indicatorsPayload?: unknown,
): { summary: string; metrics: Record<string, number | string | boolean> } {
  const state = asRecord(statePayload) ?? {};
  const ind = asRecord(indicatorsPayload) ?? {};
  const valid = state["valid"] !== false;
  const iasKmh = Math.round(finiteNum(state["IAS, km/h"], finiteNum(ind["speed"], 0)));
  const tasKmh = Math.round(finiteNum(state["TAS, km/h"], iasKmh));
  const altM = Math.round(finiteNum(state["H, m"], finiteNum(ind["altitude_10k"], 0)));
  const mach = Number(finiteNum(state["M"], 0).toFixed(2));
  const throttlePct = Math.round(finiteNum(state["throttle 1, %"], finiteNum(ind["throttle"], 0) * 100));
  const fuelKg = Math.round(finiteNum(state["Mfuel, kg"], 0));
  const fuelMaxKg = Math.round(finiteNum(state["Mfuel0, kg"], 0));
  const oilTempC = Math.round(finiteNum(state["oil temp 1, C"], 0));
  const waterTempC = Math.round(finiteNum(state["water temp 1, C"], 0));
  const gearPct = Math.round(finiteNum(state["gear, %"], 0));
  const flapsPct = Math.round(finiteNum(state["flaps, %"], 0));
  const aircraft = cleanTelemetryText(ind["type"], 64) || "aircraft";
  const fuelPct = fuelMaxKg > 0 ? Math.round((fuelKg / fuelMaxKg) * 100) : 0;

  const summary = valid
    ? `${aircraft}: IAS ${iasKmh} km/h (M${mach}), Alt ${altM} m, Thr ${throttlePct}%, Fuel ${fuelPct}%`
    : "War Thunder hangar/menu (no active flight telemetry)";
  return {
    summary,
    metrics: {
      valid,
      aircraft,
      iasKmh,
      tasKmh,
      altitudeM: altM,
      mach,
      throttlePct,
      fuelKg,
      fuelPct,
      oilTempC,
      waterTempC,
      gearPct,
      flapsPct,
    },
  };
}

/** Parses opt-in read-only RimWorld JSON status bridge payload. */
export function parseRimWorldTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  const rec = asRecord(payload) ?? {};
  const colony = cleanTelemetryText(rec["colonyName"] ?? rec["colony"], 64) || "Colony";
  const colonists = Math.max(0, Math.round(finiteNum(rec["colonists"] ?? rec["colonistCount"], 0)));
  const avgMoodPct = Math.round(finiteNum(rec["averageMoodPct"] ?? rec["moodPct"], 0));
  const foodDays = Number(finiteNum(rec["foodDays"], 0).toFixed(1));
  const powerNetW = Math.round(finiteNum(rec["powerNetW"] ?? rec["powerNet"], 0));
  const raidActive = rec["raidActive"] === true || rec["activeThreat"] === true;
  const biome = cleanTelemetryText(rec["biome"], 48) || "unknown";
  const weather = cleanTelemetryText(rec["weather"], 48) || "clear";

  const summary =
    `${colony} (${biome}, ${weather}): ${colonists} colonists, mood ${avgMoodPct}%, ` +
    `food ${foodDays}d, power ${powerNetW >= 0 ? "+" : ""}${powerNetW}W${raidActive ? " [THREAT ACTIVE]" : ""}`;
  return {
    summary,
    metrics: {
      colony,
      colonists,
      avgMoodPct,
      foodDays,
      powerNetW,
      raidActive,
      biome,
      weather,
    },
  };
}

/** Parses opt-in read-only Minecraft status JSON or sanitized log tail payload. */
export function parseMinecraftTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  if (typeof payload === "string") {
    const lines = payload
      .split(/\r?\n/)
      .map((l) => cleanTelemetryText(l, 140))
      .filter(Boolean);
    const lastLine = lines[lines.length - 1] ?? "idle";
    return {
      summary: `Minecraft log: ${lastLine}`,
      metrics: {
        linesRead: lines.length,
        lastLine,
        tickRateHz: 20,
      },
    };
  }
  const rec = asRecord(payload) ?? {};
  const playersOnline = Math.max(0, Math.round(finiteNum(rec["playersOnline"] ?? rec["players"], 0)));
  const tps = Number(Math.max(0, Math.min(20, finiteNum(rec["tps"] ?? rec["tickRateHz"], 20))).toFixed(1));
  const dimension = cleanTelemetryText(rec["dimension"], 48) || "overworld";
  const biome = cleanTelemetryText(rec["biome"], 48) || "plains";
  const day = Math.max(0, Math.round(finiteNum(rec["day"], 0)));
  const health = Number(finiteNum(rec["health"], 20).toFixed(1));

  return {
    summary: `Minecraft (${dimension}/${biome}, day ${day}): ${playersOnline} player(s), ${tps} TPS, HP ${health}`,
    metrics: {
      playersOnline,
      tickRateHz: tps,
      dimension,
      biome,
      day,
      health,
    },
  };
}

/** Parses opt-in read-only Factorio `script-output` JSON or localhost status payload. */
export function parseFactorioTelemetry(payload: unknown): {
  summary: string;
  metrics: Record<string, number | string | boolean>;
} {
  const rec = asRecord(payload) ?? {};
  const playersOnline = Math.max(0, Math.round(finiteNum(rec["playersOnline"] ?? rec["players"], 0)));
  const ups = Number(Math.max(0, Math.min(60, finiteNum(rec["ups"] ?? rec["tickRateHz"], 60))).toFixed(1));
  const rocketsLaunched = Math.max(0, Math.round(finiteNum(rec["rocketsLaunched"] ?? rec["rockets"], 0)));
  const powerSatisfactionPct = Math.round(
    Math.max(0, Math.min(100, finiteNum(rec["powerSatisfactionPct"] ?? rec["powerPct"], 100))),
  );
  const evolutionPct = Number(
    Math.max(0, Math.min(100, finiteNum(rec["evolutionPct"], 0))).toFixed(1),
  );
  const alerts = Math.max(0, Math.round(finiteNum(rec["alerts"] ?? rec["alertCount"], 0)));

  return {
    summary: `Factorio: ${ups} UPS, ${playersOnline} player(s), power ${powerSatisfactionPct}%, rockets ${rocketsLaunched}, evo ${evolutionPct}%, alerts ${alerts}`,
    metrics: {
      playersOnline,
      tickRateHz: ups,
      rocketsLaunched,
      powerSatisfactionPct,
      evolutionPct,
      alerts,
    },
  };
}

export function createLanGameCopilotPlugin(deps: LanGameCopilotDeps = {}) {
  const timers = new Map<string, { label: string; startedAt: number; durationSec: number }>();
  const notes: string[] = [];
  const httpGetJson = deps.httpGetJson ?? defaultHttpGetJson;
  const readLocalTextFile = deps.readLocalTextFile ?? defaultReadLocalTextFile;
  const approvedDirs = deps.approvedTelemetryDirs ?? [];

  function assertLanHost(host: string, requireLoopback = false): string {
    const clean = host.trim() || "127.0.0.1";
    if (!isPrivateLanHost(clean)) {
      throw new Error(
        `Refused non-LAN game telemetry host "${clean}". Only loopback or private LAN hosts are allowed.`,
      );
    }
    if (requireLoopback && !isLoopbackHost(clean)) {
      throw new Error(
        `Official localhost telemetry requires a loopback host (127.0.0.1 / localhost / ::1); refused "${clean}".`,
      );
    }
    if (deps.allowedHosts && deps.allowedHosts.length > 0 && !deps.allowedHosts.includes(clean)) {
      throw new Error(`Game host "${clean}" is not in the approved LAN host list.`);
    }
    return clean;
  }

  async function readOfficialTelemetry(args: Record<string, unknown>): Promise<OfficialTelemetryResult> {
    const rawGame = typeof args["game"] === "string" ? args["game"].trim().toLowerCase() : "";
    const gameMap: Record<string, OfficialTelemetryGame> = {
      "war-thunder": "war-thunder",
      warthunder: "war-thunder",
      wt: "war-thunder",
      rimworld: "rimworld",
      minecraft: "minecraft",
      factorio: "factorio",
    };
    const game = gameMap[rawGame];
    if (!game) {
      throw new Error(
        `Unsupported official telemetry game "${rawGame}". Supported read-only bridges: war-thunder, rimworld, minecraft, factorio.`,
      );
    }

    const filePath = typeof args["filePath"] === "string" ? args["filePath"].trim() : "";
    if (filePath) {
      if (game === "war-thunder") {
        throw new Error(
          "War Thunder uses its official read-only localhost HTTP API (http://127.0.0.1:8111), not file reads.",
        );
      }
      const safePath = await validateReadOnlyTelemetryPath(filePath, approvedDirs, {
        skipRealpath: Boolean(deps.readLocalTextFile),
      });
      const rawText = await readLocalTextFile(safePath, MAX_TELEMETRY_BYTES);
      let payload: unknown = rawText;
      if (game !== "minecraft" || rawText.trimStart().startsWith("{")) {
        payload = JSON.parse(rawText) as unknown;
      }
      const parsed =
        game === "rimworld"
          ? parseRimWorldTelemetry(payload)
          : game === "minecraft"
            ? parseMinecraftTelemetry(payload)
            : parseFactorioTelemetry(payload);
      return {
        game,
        source: `file:${safePath}`,
        summary: parsed.summary,
        metrics: parsed.metrics,
        readOnly: true,
        outsideText: true,
        safetyBoundary: {
          readOnly: true,
          zeroMemoryReads: true,
          zeroDllInjection: true,
          transport: "file-readonly",
        },
      };
    }

    const host = assertLanHost(
      typeof args["host"] === "string" ? args["host"] : "127.0.0.1",
      game === "war-thunder",
    );
    const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

    if (game === "war-thunder") {
      const port = normalizePort(args["port"], 8111);
      const base = `http://${urlHost}:${port}`;
      const state = await httpGetJson(`${base}/state`, DEFAULT_HTTP_TIMEOUT_MS);
      const indicators = await httpGetJson(`${base}/indicators`, DEFAULT_HTTP_TIMEOUT_MS).catch(
        () => undefined,
      );
      const parsed = parseWarThunderTelemetry(state, indicators);
      return {
        game: "war-thunder",
        source: `${base}/state`,
        summary: parsed.summary,
        metrics: parsed.metrics,
        readOnly: true,
        outsideText: true,
        safetyBoundary: {
          readOnly: true,
          zeroMemoryReads: true,
          zeroDllInjection: true,
          transport: "http-get-localhost",
        },
      };
    }

    const defaultPorts: Record<Exclude<OfficialTelemetryGame, "war-thunder">, number> = {
      rimworld: 8112,
      minecraft: 8113,
      factorio: 8114,
    };
    const port = normalizePort(args["port"], defaultPorts[game]);
    const rawEndpointPath =
      typeof args["endpointPath"] === "string" ? args["endpointPath"].trim() : "/status.json";
    if (!rawEndpointPath.startsWith("/") || rawEndpointPath.includes("..") || rawEndpointPath.includes("://")) {
      throw new Error(`Invalid read-only telemetry endpointPath "${rawEndpointPath}".`);
    }
    const url = `http://${urlHost}:${port}${rawEndpointPath}`;
    const payload = await httpGetJson(url, DEFAULT_HTTP_TIMEOUT_MS);
    const parsed =
      game === "rimworld"
        ? parseRimWorldTelemetry(payload)
        : game === "minecraft"
          ? parseMinecraftTelemetry(payload)
          : parseFactorioTelemetry(payload);
    return {
      game,
      source: url,
      summary: parsed.summary,
      metrics: parsed.metrics,
      readOnly: true,
      outsideText: true,
      safetyBoundary: {
        readOnly: true,
        zeroMemoryReads: true,
        zeroDllInjection: true,
        transport: "http-get-localhost",
      },
    };
  }

  return {
    id: "lan-game-copilot",
    async handleTool(toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      const bare = toolName.replace(/^plugin:/, "");
      switch (bare) {
        case "game.official_telemetry": {
          const result = await readOfficialTelemetry(args);
          return { ...result };
        }
        case "game.telemetry_snapshot": {
          const host = assertLanHost(typeof args["host"] === "string" ? args["host"] : "127.0.0.1");
          const game =
            typeof args["game"] === "string" && args["game"].trim()
              ? args["game"].trim()
              : "local-game";
          const snap = deps.fetchTelemetry
            ? await deps.fetchTelemetry(host, game)
            : {
                game,
                host,
                playersOnline: 0,
                tickRateHz: game.toLowerCase() === "factorio" ? 60 : 20,
                statusLine: "standby",
              };
          return {
            ...snap,
            readOnly: true,
            outsideText: true,
            safetyBoundary: snap.safetyBoundary ?? {
              readOnly: true,
              zeroMemoryReads: true,
              zeroDllInjection: true,
              transport: "injected-readonly",
            },
          };
        }
        case "game.match_timer": {
          const label = typeof args["label"] === "string" ? args["label"].trim() : "objective";
          const action = typeof args["action"] === "string" ? args["action"].trim() : "read";
          if (action === "start") {
            const secRaw = typeof args["durationSec"] === "number" ? args["durationSec"] : 180;
            const durationSec = Math.max(5, Math.min(86_400, Math.round(secRaw)));
            const startedAt = Date.now();
            timers.set(label, { label, startedAt, durationSec });
            return { label, durationSec, remainingSec: durationSec, status: "running" };
          }
          const entry = timers.get(label);
          if (!entry) return { label, status: "idle", remainingSec: 0 };
          const elapsed = (Date.now() - entry.startedAt) / 1000;
          const remainingSec = Math.max(0, Math.round(entry.durationSec - elapsed));
          return {
            label: entry.label,
            durationSec: entry.durationSec,
            remainingSec,
            status: remainingSec > 0 ? "running" : "expired",
          };
        }
        case "game.overlay_note": {
          const text =
            typeof args["text"] === "string"
              ? args["text"].replace(/\s+/g, " ").trim().slice(0, 160)
              : "";
          if (!text) throw new Error("game.overlay_note requires non-empty `text`.");
          notes.push(text);
          if (notes.length > 10) notes.shift();
          return { ok: true, count: notes.length, latest: text };
        }
        default:
          throw new Error(`Unknown plugin tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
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
        : "plugin:game.telemetry_snapshot";
  const approvedTelemetryDirs = Array.isArray(args["approvedTelemetryDirs"])
    ? args["approvedTelemetryDirs"].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : [];
  const plugin = createLanGameCopilotPlugin({ approvedTelemetryDirs });
  return plugin.handleTool(rawAction, args);
}

export default execute;
