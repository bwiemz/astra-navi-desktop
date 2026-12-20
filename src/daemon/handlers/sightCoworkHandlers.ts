import type { ConfigStore } from "../../core/config.ts";
import {
  persistPrivacyChoicesPatch,
  readPersistedPrivacyChoices,
} from "../../core/privacyLifecycle.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type {
  TiledChangeOptions,
  VideoFrameInput,
  VisualRect,
} from "../../core/multimodal.ts";
import type { Reach } from "../../core/reach.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type { SharedAttention } from "../../core/sharedAttention.ts";
import type {
  CoWorkingExternalEvent,
  CoWorkingObservation,
  CoWorkingPermittedScope,
  CoWorkingSessionController,
  CoWorkingWindowMeta,
  Sight,
} from "../../core/sight.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type { RealtimeReflexController } from "./realtimeReflexHandlers.ts";

const MAX_RPC_FRAME_PIXELS = 1920 * 1080;
const MAX_RECENT_OBSERVATIONS = 20;
const MAX_RPC_EXCLUDE_RECTS = 64;

export interface SightCoworkHandlerDeps {
  config: ConfigStore;
  getReach: () => Reach | null;
  getEngine: () => LocalEngine | null;
  getSharedAttention: () => SharedAttention | null;
  getRealtimeReflex?: () => RealtimeReflexController | null;
  isLocked: () => boolean;
}

function parseVisualRect(raw: unknown): VisualRect | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const x = typeof obj["x"] === "number" && Number.isFinite(obj["x"]) ? obj["x"] : Number.NaN;
  const y = typeof obj["y"] === "number" && Number.isFinite(obj["y"]) ? obj["y"] : Number.NaN;
  const width =
    typeof obj["width"] === "number" && Number.isFinite(obj["width"]) ? obj["width"] : Number.NaN;
  const height =
    typeof obj["height"] === "number" && Number.isFinite(obj["height"])
      ? obj["height"]
      : Number.NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
    return null;
  }
  const units =
    obj["units"] === "normalized" || obj["units"] === "pixels" ? obj["units"] : undefined;
  return { x, y, width, height, ...(units ? { units } : {}) };
}

function parseVisualRectList(raw: unknown): VisualRect[] {
  if (!Array.isArray(raw)) return [];
  if (raw.length > MAX_RPC_EXCLUDE_RECTS) {
    throw new Error(
      `Too many exclusion rectangles (${raw.length}); maximum allowed is ${MAX_RPC_EXCLUDE_RECTS}.`,
    );
  }
  const out: VisualRect[] = [];
  for (const item of raw) {
    const parsed = parseVisualRect(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return out.length > 0 ? out : undefined;
}

function parseScope(raw: unknown): CoWorkingPermittedScope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const apps = parseStringList(obj["apps"]);
  const titleIncludes = parseStringList(obj["titleIncludes"]);
  const ownApps = parseStringList(obj["ownApps"]);
  const permittedRegion = parseVisualRect(obj["permittedRegion"]);
  const excludeRects = parseVisualRectList(obj["excludeRects"]);
  return {
    ...(apps ? { apps } : {}),
    ...(titleIncludes ? { titleIncludes } : {}),
    ...(ownApps ? { ownApps } : {}),
    ...(permittedRegion ? { permittedRegion } : {}),
    ...(excludeRects.length > 0 ? { excludeRects } : {}),
  };
}

function parseTiledOptions(
  raw: unknown,
): Omit<TiledChangeOptions, "excludeRects" | "permittedRegion"> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Omit<TiledChangeOptions, "excludeRects" | "permittedRegion"> = {};
  if (typeof obj["tileWidth"] === "number" && Number.isFinite(obj["tileWidth"])) {
    out.tileWidth = Math.max(1, Math.trunc(obj["tileWidth"]));
  }
  if (typeof obj["tileHeight"] === "number" && Number.isFinite(obj["tileHeight"])) {
    out.tileHeight = Math.max(1, Math.trunc(obj["tileHeight"]));
  }
  if (typeof obj["tileCols"] === "number" && Number.isFinite(obj["tileCols"])) {
    out.tileCols = Math.max(1, Math.trunc(obj["tileCols"]));
  }
  if (typeof obj["tileRows"] === "number" && Number.isFinite(obj["tileRows"])) {
    out.tileRows = Math.max(1, Math.trunc(obj["tileRows"]));
  }
  if (
    typeof obj["tileChangeThreshold"] === "number" &&
    Number.isFinite(obj["tileChangeThreshold"])
  ) {
    out.tileChangeThreshold = Math.max(0, Math.min(1, obj["tileChangeThreshold"]));
  }
  if (typeof obj["minAdjacentTiles"] === "number" && Number.isFinite(obj["minAdjacentTiles"])) {
    out.minAdjacentTiles = Math.max(1, Math.trunc(obj["minAdjacentTiles"]));
  }
  if (obj["connectivity"] === 4 || obj["connectivity"] === 8) {
    out.connectivity = obj["connectivity"];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function decodeLuma(params: Record<string, unknown>, expectedLen: number): Uint8Array {
  if (typeof params["lumaBase64"] === "string" && params["lumaBase64"].length > 0) {
    const raw = params["lumaBase64"];
    const maxEncodedLen = Math.ceil(expectedLen / 3) * 4 + 16;
    if (raw.length > maxEncodedLen) {
      throw new Error(
        `Oversized lumaBase64 payload (${raw.length} chars > max ${maxEncodedLen} for ${expectedLen} bytes).`,
      );
    }
    const buf = Buffer.from(raw, "base64");
    if (buf.length !== expectedLen) {
      buf.fill(0);
      throw new Error(
        `Invalid lumaBase64 length: expected ${expectedLen} bytes, received ${buf.length}.`,
      );
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (Array.isArray(params["luma"])) {
    const arr = params["luma"];
    if (arr.length !== expectedLen) {
      throw new Error(`Invalid luma array length: expected ${expectedLen}, received ${arr.length}.`);
    }
    const out = new Uint8Array(expectedLen);
    for (let i = 0; i < expectedLen; i += 1) {
      const v = Number(arr[i]);
      out[i] = Number.isFinite(v) ? Math.max(0, Math.min(255, Math.trunc(v))) : 0;
    }
    return out;
  }
  throw new Error('Frame input requires "lumaBase64" or numeric "luma" array.');
}

function sanitizeMetadata(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (typeof v === "string") {
      out[k] = withoutSecrets(v);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeExternalEvent(
  event: CoWorkingExternalEvent | undefined,
): CoWorkingExternalEvent | undefined {
  if (!event) return undefined;
  const cleanMeta = sanitizeMetadata(event.metadata);
  return {
    ...event,
    source: withoutSecrets(event.source),
    summary: withoutSecrets(event.summary),
    ...(event.app !== undefined ? { app: withoutSecrets(event.app) } : {}),
    ...(event.title !== undefined ? { title: withoutSecrets(event.title) } : {}),
    ...(event.path !== undefined ? { path: withoutSecrets(event.path) } : {}),
    ...(event.url !== undefined ? { url: withoutSecrets(event.url) } : {}),
    ...(cleanMeta ? { metadata: cleanMeta } : {}),
  };
}

function sanitizeObservation(obs: CoWorkingObservation): CoWorkingObservation {
  const cleanControls = obs.controls?.map((ctrl) => ({
    ...ctrl,
    name: withoutSecrets(ctrl.name),
    ...(ctrl.value !== undefined ? { value: withoutSecrets(ctrl.value) } : {}),
  }));
  const cleanExternal = sanitizeExternalEvent(obs.externalEvent);
  return {
    ...obs,
    app: withoutSecrets(obs.app),
    text: withoutSecrets(obs.text),
    title: withoutSecrets(obs.title),
    ...(cleanControls ? { controls: cleanControls } : {}),
    ...(cleanExternal ? { externalEvent: cleanExternal } : {}),
  };
}

/**
 * Daemon RPC handlers for explicit foreground co-working sessions backed by `Sight`'s
 * tiled visual change detector (`VideoBufferWatch` tiled mode) and `ResourceGovernor`.
 *
 * Strictly lazy: zero timers, zero captures, and zero allocations at daemon boot until
 * `sight.cowork.start` is explicitly invoked.
 */
export function createSightCoworkHandlers(
  deps: SightCoworkHandlerDeps,
): Record<string, DaemonRpcHandler> {
  const recentObservations: CoWorkingObservation[] = [];

  const getSight = (): Sight | null => deps.getReach()?.handsServices.sight ?? null;

  const assertUnlockedAndActive = (op: string): void => {
    if (deps.config.value.handsOff === true) {
      throw new Error(`Refused ${op}: "Hands off the controls" is enabled.`);
    }
    if (deps.isLocked()) {
      throw new Error(`Refused ${op}: vault is locked.`);
    }
  };

  /**
   * Resolves the authoritative live OS foreground window identity for screen capture scoping.
   * NEVER falls back to pinned `SharedAttention` / `SpatialBinding` targets so a pinned focus
   * (e.g. Unreal Editor) can never override the actual foreground application (e.g. Calculator)
   * or bypass fail-closed pre-capture suppression when the foreground app is unknown.
   */
  const getAuthoritativeForegroundWindowMeta = async (): Promise<CoWorkingWindowMeta | null> => {
    const sight = getSight();
    if (sight) {
      const fromSight = await sight.getAuthoritativeForegroundWindowMeta();
      if (fromSight) return fromSight;
    }
    const reachAdapter = deps.getReach()?.handsServices.adapter;
    if (reachAdapter) {
      const layout = await reachAdapter.windowManager.layout().catch(() => null);
      const active = layout?.windows.find((win) => win.active && !win.minimized);
      if (active) {
        const hasBounds =
          typeof active.x === "number" &&
          Number.isFinite(active.x) &&
          typeof active.y === "number" &&
          Number.isFinite(active.y) &&
          typeof active.width === "number" &&
          Number.isFinite(active.width) &&
          active.width > 0 &&
          typeof active.height === "number" &&
          Number.isFinite(active.height) &&
          active.height > 0;
        const desktopBounds =
          layout && layout.width > 0 && layout.height > 0
            ? { width: Math.trunc(layout.width), height: Math.trunc(layout.height) }
            : undefined;
        return {
          app: active.app,
          title: active.title,
          ...(active.id ? { windowId: active.id } : {}),
          ...(typeof active.pid === "number" && Number.isFinite(active.pid) ? { pid: active.pid } : {}),
          ...(hasBounds
            ? {
                windowBounds: {
                  x: Math.round(active.x),
                  y: Math.round(active.y),
                  width: Math.round(active.width),
                  height: Math.round(active.height),
                },
              }
            : {}),
          ...(desktopBounds ? { desktopBounds } : {}),
        };
      }
    }
    return null;
  };

  const ensureConfiguredController = (sight: Sight): CoWorkingSessionController => {
    return sight.getCoWorkingController({
      exclusionPolicy: () => deps.getEngine()?.getExclusionPolicy(),
      antiCheatGuard: () => deps.getReach()?.handsServices.antiCheatGuard,
      isHandsOff: () => deps.config.value.handsOff === true,
      isLocked: () => deps.isLocked(),
      skipApps: () => deps.config.value.sight.watchSkip,
      getActiveWindowMeta: () => getAuthoritativeForegroundWindowMeta(),
      onObservation: (obs) => {
        if (deps.isLocked() || deps.config.value.handsOff === true) return;
        recentObservations.push(sanitizeObservation(obs));
        if (recentObservations.length > MAX_RECENT_OBSERVATIONS) {
          recentObservations.shift();
        }
      },
    });
  };

  return {
    "sight.cowork.start": async (params) => {
      assertUnlockedAndActive("sight.cowork.start");
      const sight = getSight();
      if (!sight) {
        throw new Error("Sight is not initialized on this daemon.");
      }
      recentObservations.length = 0;

      const intervalMs =
        typeof params["intervalMs"] === "number" && Number.isFinite(params["intervalMs"])
          ? params["intervalMs"]
          : undefined;
      const maxFrames =
        typeof params["maxFrames"] === "number" && Number.isFinite(params["maxFrames"])
          ? params["maxFrames"]
          : undefined;
      const sessionId =
        typeof params["sessionId"] === "string" && params["sessionId"].trim()
          ? params["sessionId"].trim()
          : undefined;
      const parsedScope = parseScope(params["scope"]);
      const hasExplicitScopeParam =
        params["scope"] !== undefined &&
        params["scope"] !== null &&
        typeof params["scope"] === "object" &&
        !Array.isArray(params["scope"]);
      const persistedScope = readPersistedPrivacyChoices(deps.config).coWorkingScope;
      const scope: CoWorkingPermittedScope =
        hasExplicitScopeParam
          ? parsedScope
          : persistedScope
            ? {
                ...(persistedScope.apps ? { apps: [...persistedScope.apps] } : {}),
                ...(persistedScope.titleIncludes
                  ? { titleIncludes: [...persistedScope.titleIncludes] }
                  : {}),
                ...(persistedScope.ownApps ? { ownApps: [...persistedScope.ownApps] } : {}),
                ...(persistedScope.permittedRegion
                  ? { permittedRegion: { ...persistedScope.permittedRegion } }
                  : {}),
                ...(persistedScope.excludeRects
                  ? { excludeRects: persistedScope.excludeRects.map((r) => ({ ...r })) }
                  : {}),
              }
            : parsedScope;
      const tiled = parseTiledOptions(params["tiled"]);
      const targetPid =
        typeof params["pid"] === "number" && Number.isInteger(params["pid"]) && params["pid"] > 0
          ? params["pid"]
          : null;

      const status = sight.startCoWorkingSession(
        {
          ...(sessionId ? { sessionId } : {}),
          ...(intervalMs !== undefined ? { intervalMs } : {}),
          ...(maxFrames !== undefined ? { maxFrames } : {}),
          scope,
          ...(tiled ? { tiled } : {}),
          sampleFrame: async (signal, ctx) => {
            const sampler = sight.createProductionCoWorkingFrameSampler({
              getWindowMeta: () => getAuthoritativeForegroundWindowMeta(),
              getPermittedRegion: () => sight.getCoWorkingStatus().scope.permittedRegion,
            });
            const sampled = await sampler(signal, ctx);
            const rawFrame =
              sampled && "frame" in sampled ? sampled.frame : sampled;
            if (rawFrame && !deps.isLocked() && deps.config.value.handsOff !== true) {
              void deps
                .getRealtimeReflex?.()
                ?.feedObservedFrame({
                  width: rawFrame.width,
                  height: rawFrame.height,
                  luma: rawFrame.luma,
                  atMs: rawFrame.atMs,
                  ...(rawFrame.app ? { app: rawFrame.app } : {}),
                  ...(rawFrame.title ? { title: rawFrame.title } : {}),
                })
                .catch(() => undefined);
            }
            return sampled;
          },
          readAccessibility: async ({ frame }) => {
            const hands = deps.getReach()?.handsServices.hands;
            if (!hands || !targetPid) return null;
            const list = await hands
              .controls({ pid: targetPid, title: frame.title, app: frame.app })
              .catch(() => null);
            if (!list) return null;
            const summary = list.text.join("\n").trim();
            if (!summary && list.controls.length === 0) return null;
            return { text: summary, controls: list.controls, summary };
          },
        },
        {
          exclusionPolicy: () => deps.getEngine()?.getExclusionPolicy(),
          antiCheatGuard: () => deps.getReach()?.handsServices.antiCheatGuard,
          isHandsOff: () => deps.config.value.handsOff === true,
          isLocked: () => deps.isLocked(),
          skipApps: () => deps.config.value.sight.watchSkip,
          getActiveWindowMeta: () => getAuthoritativeForegroundWindowMeta(),
          onObservation: (obs) => {
            if (deps.isLocked() || deps.config.value.handsOff === true) return;
            recentObservations.push(sanitizeObservation(obs));
            if (recentObservations.length > MAX_RECENT_OBSERVATIONS) {
              recentObservations.shift();
            }
          },
        },
      );

      await persistPrivacyChoicesPatch(deps.config, {
        coWorkingStopped: false,
        coWorkingScope: {
          ...(scope.apps ? { apps: [...scope.apps] } : {}),
          ...(scope.titleIncludes ? { titleIncludes: [...scope.titleIncludes] } : {}),
          ...(scope.ownApps ? { ownApps: [...scope.ownApps] } : {}),
          ...(scope.permittedRegion ? { permittedRegion: { ...scope.permittedRegion } } : {}),
          ...(scope.excludeRects
            ? { excludeRects: scope.excludeRects.map((r) => ({ ...r })) }
            : {}),
        },
      }).catch(() => undefined);

      return {
        ok: true,
        status,
        telemetry: sight.getCoWorkingTelemetry(),
      };
    },

    "sight.cowork.stop": async (params) => {
      const sight = getSight();
      recentObservations.length = 0;
      await persistPrivacyChoicesPatch(deps.config, {
        coWorkingStopped: true,
      }).catch(() => undefined);
      if (!sight) {
        return { ok: true, telemetry: null };
      }
      const reason =
        typeof params["reason"] === "string" && params["reason"].trim()
          ? params["reason"].trim()
          : "rpc-stop";
      const telemetry = sight.stopCoWorkingSession(reason);
      return {
        ok: true,
        status: sight.getCoWorkingStatus(),
        telemetry,
      };
    },

    "sight.cowork.status": async () => {
      const sight = getSight();
      const lockedOrHandsOff = deps.isLocked() || deps.config.value.handsOff === true;
      if (lockedOrHandsOff) {
        recentObservations.length = 0;
        if (sight && sight.getCoWorkingStatus().active) {
          sight.getCoWorkingController().notifySafetyStateChanged();
        }
      }
      if (!sight) {
        return { available: false, status: null, telemetry: null, recentObservations: [] };
      }
      return {
        available: true,
        status: sight.getCoWorkingStatus(),
        telemetry: sight.getCoWorkingTelemetry(),
        recentObservations: lockedOrHandsOff ? [] : [...recentObservations],
      };
    },

    "sight.cowork.telemetry": async () => {
      const sight = getSight();
      return {
        available: sight !== null,
        telemetry: sight ? sight.getCoWorkingTelemetry() : null,
      };
    },

    "sight.cowork.setExcludeRects": async (params) => {
      assertUnlockedAndActive("sight.cowork.setExcludeRects");
      const sight = getSight();
      if (!sight) {
        throw new Error("Sight is not initialized on this daemon.");
      }
      const rects = parseVisualRectList(params["excludeRects"]);
      const controller = ensureConfiguredController(sight);
      controller.setExcludeRects(rects);
      const existingScope = readPersistedPrivacyChoices(deps.config).coWorkingScope ?? {};
      await persistPrivacyChoicesPatch(deps.config, {
        coWorkingScope: {
          ...existingScope,
          excludeRects: rects.map((r) => ({ ...r })),
        },
      }).catch(() => undefined);
      return {
        ok: true,
        status: sight.getCoWorkingStatus(),
      };
    },

    "sight.cowork.pushFrame": async (params) => {
      assertUnlockedAndActive("sight.cowork.pushFrame");
      const sight = getSight();
      if (!sight) {
        throw new Error("Sight is not initialized on this daemon.");
      }
      const width =
        typeof params["width"] === "number" && Number.isFinite(params["width"])
          ? Math.trunc(params["width"])
          : 0;
      const height =
        typeof params["height"] === "number" && Number.isFinite(params["height"])
          ? Math.trunc(params["height"])
          : 0;
      if (width <= 0 || height <= 0 || width * height > MAX_RPC_FRAME_PIXELS) {
        throw new Error(
          `Invalid frame dimensions ${width}x${height} (max ${MAX_RPC_FRAME_PIXELS} pixels).`,
        );
      }
      const luma = decodeLuma(params, width * height);
      try {
        const frame: VideoFrameInput = {
          atMs:
            typeof params["atMs"] === "number" && Number.isFinite(params["atMs"])
              ? params["atMs"]
              : Date.now(),
          width,
          height,
          luma,
          app: typeof params["app"] === "string" ? params["app"] : "",
          title: typeof params["title"] === "string" ? params["title"] : "",
          ...(typeof params["appName"] === "string" ? { appName: params["appName"] } : {}),
          ...(typeof params["processName"] === "string"
            ? { processName: params["processName"] }
            : {}),
          ...(typeof params["windowTitle"] === "string"
            ? { windowTitle: params["windowTitle"] }
            : {}),
          ...(typeof params["windowId"] === "string" ? { windowId: params["windowId"] } : {}),
          ...(typeof params["sourceApp"] === "string" ? { sourceApp: params["sourceApp"] } : {}),
          ...(params["isPrivate"] === true ? { isPrivate: true } : {}),
        };
        const controller = ensureConfiguredController(sight);
        const outcome = await controller.evaluateFrame(frame);
        let reflexFeed: { dispatched: boolean; reason?: string; sampleCount: number } | undefined;
        const reflex = deps.getRealtimeReflex?.() ?? null;
        if (reflex && !outcome.suppressed && outcome.captured) {
          reflexFeed = await reflex
            .feedObservedFrame({
              width: frame.width,
              height: frame.height,
              luma: frame.luma,
              atMs: frame.atMs,
              ...(frame.app ? { app: frame.app } : {}),
              ...(frame.title ? { title: frame.title } : {}),
            })
            .catch(() => undefined);
        }
        return {
          ok: true,
          outcome: {
            ...outcome,
            ...(outcome.observation
              ? { observation: sanitizeObservation(outcome.observation) }
              : {}),
          },
          ...(reflexFeed ? { reflexFeed } : {}),
          telemetry: sight.getCoWorkingTelemetry(),
        };
      } finally {
        // Always zero transient RPC decode buffer even if evaluation throws.
        luma.fill(0);
      }
    },

    "sight.cowork.pushExternalEvent": async (params) => {
      assertUnlockedAndActive("sight.cowork.pushExternalEvent");
      const sight = getSight();
      if (!sight) {
        throw new Error("Sight is not initialized on this daemon.");
      }
      const kind =
        params["kind"] === "build_log" ||
        params["kind"] === "os_event" ||
        params["kind"] === "app_event"
          ? params["kind"]
          : "app_event";
      const source =
        typeof params["source"] === "string" && params["source"].trim()
          ? params["source"].trim()
          : "external";
      const summary = typeof params["summary"] === "string" ? params["summary"] : "";
      const event: CoWorkingExternalEvent = {
        kind,
        source,
        summary,
        ...(typeof params["app"] === "string" ? { app: params["app"] } : {}),
        ...(typeof params["title"] === "string" ? { title: params["title"] } : {}),
        ...(typeof params["path"] === "string" ? { path: params["path"] } : {}),
        ...(typeof params["url"] === "string" ? { url: params["url"] } : {}),
        ...(typeof params["atMs"] === "number" && Number.isFinite(params["atMs"])
          ? { atMs: params["atMs"] }
          : {}),
      };
      const controller = ensureConfiguredController(sight);
      const result = controller.pushExternalEvent(event);
      return {
        ok: result.accepted,
        ...result,
        ...(result.observation ? { observation: sanitizeObservation(result.observation) } : {}),
        telemetry: sight.getCoWorkingTelemetry(),
      };
    },
  };
}
