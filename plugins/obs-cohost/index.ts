import { createHash } from "node:crypto";

/**
 * Optional OBS & Twitch Co-Host Creator Plugin Pack (defaultEnabled: false).
 *
 * Exposes read-only stream status and chat highlight formatters plus an approval-gated
 * scene switch action backed by local OBS WebSocket/MCP and Astra's expanded gestures.
 */

export interface ObsStatusSnapshot {
  streaming: boolean;
  recording: boolean;
  currentScene: string;
  viewerCount?: number;
}

export interface CohostStreamEvent {
  type: "raid" | "follow" | "cheer" | "chat_question" | "brb";
  sender?: string;
  text?: string;
}

export interface CohostReaction {
  mood: "happy" | "excited" | "thinking" | "surprised" | "neutral";
  gesture: "cheer" | "wave" | "salute" | "nod" | "perk";
  callout: string;
}

export interface ObsCohostDeps {
  fetchStatus(): Promise<ObsStatusSnapshot>;
  switchScene(sceneName: string): Promise<{ ok: boolean; scene: string }>;
}

function sanitizeObsText(raw: string, maxLen: number): string {
  let clean = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      clean += " ";
    } else {
      clean += raw[i] ?? "";
    }
  }
  return clean
    .replaceAll("[[", "[")
    .replaceAll("]]", "]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return raw.includes("[[") || raw.includes("]]");
}

export function pickCohostReaction(event: CohostStreamEvent): CohostReaction {
  const who = sanitizeObsText(event.sender ?? "viewer", 40) || "viewer";
  switch (event.type) {
    case "raid":
      return {
        mood: "excited",
        gesture: "cheer",
        callout: `Welcome raiders with ${who}! Raising stage energy.`,
      };
    case "follow":
      return {
        mood: "happy",
        gesture: "wave",
        callout: `Thanks for the follow, ${who}!`,
      };
    case "cheer":
      return {
        mood: "excited",
        gesture: "salute",
        callout: `Cheers from ${who}!`,
      };
    case "chat_question":
      return {
        mood: "thinking",
        gesture: "nod",
        callout: `Highlighting question from ${who}.`,
      };
    case "brb":
      return {
        mood: "neutral",
        gesture: "perk",
        callout: "Stream intermission standing by.",
      };
  }
}

export function createObsCohostPlugin(deps: ObsCohostDeps) {
  return {
    id: "obs-cohost",
    async handleTool(
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const bareName = toolName.replace(/^plugin:/, "");
      switch (bareName) {
        case "obs.get_status": {
          const status = await deps.fetchStatus();
          return {
            ...status,
            currentScene: sanitizeObsText(status.currentScene, 80),
            outsideText: true,
          };
        }
        case "obs.switch_scene": {
          const rawScene = typeof args["scene"] === "string" ? args["scene"].trim() : "";
          if (!rawScene || rawScene.length > 80 || hasControlChars(rawScene)) {
            throw new Error("OBS scene name must be a clean non-empty string under 80 chars.");
          }
          const res = await deps.switchScene(rawScene);
          return { ok: res.ok, scene: sanitizeObsText(res.scene, 80) };
        }
        case "obs.highlight_chat": {
          const reaction = pickCohostReaction({
            type: "chat_question",
            sender: typeof args["sender"] === "string" ? args["sender"] : undefined,
            text: typeof args["text"] === "string" ? sanitizeObsText(args["text"], 200) : undefined,
          });
          return { ...reaction, outsideText: true };
        }
        default:
          throw new Error(`Unsupported OBS co-host tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
  settings?: Record<string, unknown>;
}

/** The obs-websocket endpoint this plugin declares in its manifest (OBS's default). */
export const OBS_DEFAULT_URL = "ws://127.0.0.1:4455";
const OBS_TIMEOUT_MS = 5000;

export interface ObsWebSocketSettings {
  url: string;
  password?: string;
  timeoutMs?: number;
}

interface ObsRequestResult {
  ok: boolean;
  code: number;
  comment?: string;
  data?: Record<string, unknown>;
}

function obsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash("sha256")
    .update(password + salt)
    .digest("base64");
  return createHash("sha256")
    .update(secret + challenge)
    .digest("base64");
}

/**
 * Sends requests to OBS over obs-websocket v5 (RPC version 1): Hello, Identify (with the
 * challenge/salt answer when OBS has authentication on), then one Request per entry.
 * Throws when OBS cannot be reached or refuses the connection.
 */
export async function obsWebSocketRequests(
  settings: ObsWebSocketSettings,
  requests: ReadonlyArray<{ requestType: string; requestData?: Record<string, unknown> }>,
): Promise<ObsRequestResult[]> {
  const WebSocketCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (typeof WebSocketCtor !== "function") throw new Error("WebSocket is not available.");
  const ws = new WebSocketCtor(settings.url, "obswebsocket.json");
  const results = new Map<string, ObsRequestResult>();
  return await new Promise<ObsRequestResult[]>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      if (err) rejectPromise(err);
      else
        resolvePromise(
          requests.map((_r, i) => results.get(`astra-${i}`) ?? { ok: false, code: 0 }),
        );
    };
    const timer = setTimeout(
      () => finish(new Error(`OBS did not answer at ${settings.url} in time.`)),
      settings.timeoutMs ?? OBS_TIMEOUT_MS,
    );
    const send = (op: number, d: Record<string, unknown>): void =>
      ws.send(JSON.stringify({ op, d }));
    ws.addEventListener("error", () =>
      finish(new Error(`Could not reach OBS at ${settings.url}.`)),
    );
    ws.addEventListener("close", (ev: { code?: number }) => {
      if (ev.code === 4009) finish(new Error("OBS refused the password (authentication failed)."));
      else finish(new Error(`OBS closed the connection (code ${String(ev.code ?? "unknown")}).`));
    });
    ws.addEventListener("message", (ev: { data?: unknown }) => {
      let msg: { op?: number; d?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(ev.data)) as { op?: number; d?: Record<string, unknown> };
      } catch {
        finish(new Error("OBS sent a message that is not JSON."));
        return;
      }
      const d = msg.d ?? {};
      if (msg.op === 0) {
        const auth = d["authentication"] as { challenge?: unknown; salt?: unknown } | undefined;
        const identify: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: 0 };
        if (auth && typeof auth.challenge === "string" && typeof auth.salt === "string") {
          if (!settings.password) {
            finish(new Error("OBS asks for a password, and none is configured (obsPassword)."));
            return;
          }
          identify["authentication"] = obsAuth(settings.password, auth.salt, auth.challenge);
        }
        send(1, identify);
      } else if (msg.op === 2) {
        requests.forEach((r, i) =>
          send(6, {
            requestType: r.requestType,
            requestId: `astra-${i}`,
            ...(r.requestData ? { requestData: r.requestData } : {}),
          }),
        );
        if (requests.length === 0) finish(null);
      } else if (msg.op === 7) {
        const id = typeof d["requestId"] === "string" ? d["requestId"] : "";
        const status = (d["requestStatus"] ?? {}) as {
          result?: unknown;
          code?: unknown;
          comment?: unknown;
        };
        results.set(id, {
          ok: status.result === true,
          code: typeof status.code === "number" ? status.code : 0,
          ...(typeof status.comment === "string" ? { comment: status.comment } : {}),
          ...(d["responseData"] && typeof d["responseData"] === "object"
            ? { data: d["responseData"] as Record<string, unknown> }
            : {}),
        });
        if (results.size >= requests.length) finish(null);
      }
    });
  });
}

/** OBS calls backed by obs-websocket v5 at the configured (or manifest-declared) endpoint. */
export function createObsWebSocketDeps(settings: ObsWebSocketSettings): ObsCohostDeps {
  return {
    async fetchStatus() {
      const [stream, record, scene] = await obsWebSocketRequests(settings, [
        { requestType: "GetStreamStatus" },
        { requestType: "GetRecordStatus" },
        { requestType: "GetCurrentProgramScene" },
      ]);
      if (!stream?.ok || !record?.ok || !scene?.ok) {
        const failed = [stream, record, scene].find((r) => !r?.ok);
        throw new Error(
          `OBS refused the status request: ${failed?.comment ?? `code ${failed?.code ?? 0}`}.`,
        );
      }
      const sceneName = scene.data?.["currentProgramSceneName"] ?? scene.data?.["sceneName"] ?? "";
      return {
        streaming: stream.data?.["outputActive"] === true,
        recording: record.data?.["outputActive"] === true,
        currentScene: typeof sceneName === "string" ? sceneName : "",
      };
    },
    async switchScene(sceneName) {
      const [res] = await obsWebSocketRequests(settings, [
        { requestType: "SetCurrentProgramScene", requestData: { sceneName } },
      ]);
      if (!res?.ok) {
        throw new Error(`OBS did not switch scenes: ${res?.comment ?? `code ${res?.code ?? 0}`}.`);
      }
      return { ok: true, scene: sceneName };
    },
  };
}

function obsSettingsFrom(settings: Record<string, unknown> | undefined): ObsWebSocketSettings {
  const url =
    typeof settings?.["obsUrl"] === "string" && settings["obsUrl"].trim()
      ? settings["obsUrl"].trim()
      : OBS_DEFAULT_URL;
  const password =
    typeof settings?.["obsPassword"] === "string" && settings["obsPassword"]
      ? settings["obsPassword"]
      : undefined;
  return { url, ...(password ? { password } : {}) };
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
        : "plugin:obs.highlight_chat";
  const settings = obsSettingsFrom(context.settings);
  const plugin = createObsCohostPlugin(createObsWebSocketDeps(settings));
  const bare = rawAction.replace(/^plugin:/, "");
  if (bare !== "obs.get_status" && bare !== "obs.switch_scene") {
    return plugin.handleTool(rawAction, args);
  }
  try {
    return { ok: true, ...(await plugin.handleTool(rawAction, args)) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Bad scene names are the caller's error; everything else is OBS being unreachable,
    // unconfigured or refusing, which is reported rather than claimed as success.
    if (/scene name must be/i.test(reason)) throw err;
    return { ok: false, reason, endpoint: settings.url };
  }
}

export default execute;
