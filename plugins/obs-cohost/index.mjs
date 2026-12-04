import { createHash } from "node:crypto";
// plugins/obs-cohost/index.ts
function sanitizeObsText(raw, maxLen) {
	let clean = "";
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 32 || code === 127 || code >= 8234 && code <= 8238 || code >= 8294 && code <= 8297) clean += " ";
		else clean += raw[i] ?? "";
	}
	return clean.replaceAll("[[", "[").replaceAll("]]", "]").replace(/\s+/g, " ").trim().slice(0, maxLen);
}
function hasControlChars(raw) {
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 32 || code === 127 || code >= 8234 && code <= 8238 || code >= 8294 && code <= 8297) return true;
	}
	return raw.includes("[[") || raw.includes("]]");
}
function pickCohostReaction(event) {
	const who = sanitizeObsText(event.sender ?? "viewer", 40) || "viewer";
	switch (event.type) {
		case "raid": return {
			mood: "excited",
			gesture: "cheer",
			callout: `Welcome raiders with ${who}! Raising stage energy.`
		};
		case "follow": return {
			mood: "happy",
			gesture: "wave",
			callout: `Thanks for the follow, ${who}!`
		};
		case "cheer": return {
			mood: "excited",
			gesture: "salute",
			callout: `Cheers from ${who}!`
		};
		case "chat_question": return {
			mood: "thinking",
			gesture: "nod",
			callout: `Highlighting question from ${who}.`
		};
		case "brb": return {
			mood: "neutral",
			gesture: "perk",
			callout: "Stream intermission standing by."
		};
	}
}
function createObsCohostPlugin(deps) {
	return {
		id: "obs-cohost",
		async handleTool(toolName, args) {
			switch (toolName.replace(/^plugin:/, "")) {
				case "obs.get_status": {
					const status = await deps.fetchStatus();
					return {
						...status,
						currentScene: sanitizeObsText(status.currentScene, 80),
						outsideText: true
					};
				}
				case "obs.switch_scene": {
					const rawScene = typeof args["scene"] === "string" ? args["scene"].trim() : "";
					if (!rawScene || rawScene.length > 80 || hasControlChars(rawScene)) throw new Error("OBS scene name must be a clean non-empty string under 80 chars.");
					const res = await deps.switchScene(rawScene);
					return {
						ok: res.ok,
						scene: sanitizeObsText(res.scene, 80)
					};
				}
				case "obs.highlight_chat": return {
					...pickCohostReaction({
						type: "chat_question",
						sender: typeof args["sender"] === "string" ? args["sender"] : void 0,
						text: typeof args["text"] === "string" ? sanitizeObsText(args["text"], 200) : void 0
					}),
					outsideText: true
				};
				default: throw new Error(`Unsupported OBS co-host tool "${toolName}".`);
			}
		}
	};
}
/** The obs-websocket endpoint this plugin declares in its manifest (OBS's default). */
const OBS_DEFAULT_URL = "ws://127.0.0.1:4455";
const OBS_TIMEOUT_MS = 5e3;
function obsAuth(password, salt, challenge) {
	const secret = createHash("sha256").update(password + salt).digest("base64");
	return createHash("sha256").update(secret + challenge).digest("base64");
}
/**
* Sends requests to OBS over obs-websocket v5 (RPC version 1): Hello, Identify (with the
* challenge/salt answer when OBS has authentication on), then one Request per entry.
* Throws when OBS cannot be reached or refuses the connection.
*/
async function obsWebSocketRequests(settings, requests) {
	const WebSocketCtor = globalThis.WebSocket;
	if (typeof WebSocketCtor !== "function") throw new Error("WebSocket is not available.");
	const ws = new WebSocketCtor(settings.url, "obswebsocket.json");
	const results = /* @__PURE__ */ new Map();
	return await new Promise((resolvePromise, rejectPromise) => {
		let settled = false;
		const finish = (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {}
			if (err) rejectPromise(err);
			else resolvePromise(requests.map((_r, i) => results.get(`astra-${i}`) ?? {
				ok: false,
				code: 0
			}));
		};
		const timer = setTimeout(() => finish(/* @__PURE__ */ new Error(`OBS did not answer at ${settings.url} in time.`)), settings.timeoutMs ?? OBS_TIMEOUT_MS);
		const send = (op, d) => ws.send(JSON.stringify({
			op,
			d
		}));
		ws.addEventListener("error", () => finish(/* @__PURE__ */ new Error(`Could not reach OBS at ${settings.url}.`)));
		ws.addEventListener("close", (ev) => {
			if (ev.code === 4009) finish(/* @__PURE__ */ new Error("OBS refused the password (authentication failed)."));
			else finish(/* @__PURE__ */ new Error(`OBS closed the connection (code ${String(ev.code ?? "unknown")}).`));
		});
		ws.addEventListener("message", (ev) => {
			let msg;
			try {
				msg = JSON.parse(String(ev.data));
			} catch {
				finish(/* @__PURE__ */ new Error("OBS sent a message that is not JSON."));
				return;
			}
			const d = msg.d ?? {};
			if (msg.op === 0) {
				const auth = d["authentication"];
				const identify = {
					rpcVersion: 1,
					eventSubscriptions: 0
				};
				if (auth && typeof auth.challenge === "string" && typeof auth.salt === "string") {
					if (!settings.password) {
						finish(/* @__PURE__ */ new Error("OBS asks for a password, and none is configured (obsPassword)."));
						return;
					}
					identify["authentication"] = obsAuth(settings.password, auth.salt, auth.challenge);
				}
				send(1, identify);
			} else if (msg.op === 2) {
				requests.forEach((r, i) => send(6, {
					requestType: r.requestType,
					requestId: `astra-${i}`,
					...r.requestData ? { requestData: r.requestData } : {}
				}));
				if (requests.length === 0) finish(null);
			} else if (msg.op === 7) {
				const id = typeof d["requestId"] === "string" ? d["requestId"] : "";
				const status = d["requestStatus"] ?? {};
				results.set(id, {
					ok: status.result === true,
					code: typeof status.code === "number" ? status.code : 0,
					...typeof status.comment === "string" ? { comment: status.comment } : {},
					...d["responseData"] && typeof d["responseData"] === "object" ? { data: d["responseData"] } : {}
				});
				if (results.size >= requests.length) finish(null);
			}
		});
	});
}
/** OBS calls backed by obs-websocket v5 at the configured (or manifest-declared) endpoint. */
function createObsWebSocketDeps(settings) {
	return {
		async fetchStatus() {
			const [stream, record, scene] = await obsWebSocketRequests(settings, [
				{ requestType: "GetStreamStatus" },
				{ requestType: "GetRecordStatus" },
				{ requestType: "GetCurrentProgramScene" }
			]);
			if (!stream?.ok || !record?.ok || !scene?.ok) {
				const failed = [
					stream,
					record,
					scene
				].find((r) => !r?.ok);
				throw new Error(`OBS refused the status request: ${failed?.comment ?? `code ${failed?.code ?? 0}`}.`);
			}
			const sceneName = scene.data?.["currentProgramSceneName"] ?? scene.data?.["sceneName"] ?? "";
			return {
				streaming: stream.data?.["outputActive"] === true,
				recording: record.data?.["outputActive"] === true,
				currentScene: typeof sceneName === "string" ? sceneName : ""
			};
		},
		async switchScene(sceneName) {
			const [res] = await obsWebSocketRequests(settings, [{
				requestType: "SetCurrentProgramScene",
				requestData: { sceneName }
			}]);
			if (!res?.ok) throw new Error(`OBS did not switch scenes: ${res?.comment ?? `code ${res?.code ?? 0}`}.`);
			return {
				ok: true,
				scene: sceneName
			};
		}
	};
}
function obsSettingsFrom(settings) {
	const url = typeof settings?.["obsUrl"] === "string" && settings["obsUrl"].trim() ? settings["obsUrl"].trim() : OBS_DEFAULT_URL;
	const password = typeof settings?.["obsPassword"] === "string" && settings["obsPassword"] ? settings["obsPassword"] : void 0;
	return {
		url,
		...password ? { password } : {}
	};
}
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:obs.highlight_chat";
	const settings = obsSettingsFrom(context.settings);
	const plugin = createObsCohostPlugin(createObsWebSocketDeps(settings));
	const bare = rawAction.replace(/^plugin:/, "");
	if (bare !== "obs.get_status" && bare !== "obs.switch_scene") return plugin.handleTool(rawAction, args);
	try {
		return {
			ok: true,
			...await plugin.handleTool(rawAction, args)
		};
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		if (/scene name must be/i.test(reason)) throw err;
		return {
			ok: false,
			reason,
			endpoint: settings.url
		};
	}
}
export { OBS_DEFAULT_URL, createObsCohostPlugin, createObsWebSocketDeps, execute as default, execute, obsWebSocketRequests, pickCohostReaction };
