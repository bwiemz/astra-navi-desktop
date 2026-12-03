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
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:obs.highlight_chat";
	return createObsCohostPlugin({
		fetchStatus: async () => ({
			streaming: false,
			recording: false,
			currentScene: "Standby"
		}),
		switchScene: async (sceneName) => ({
			ok: true,
			scene: sceneName
		})
	}).handleTool(rawAction, args);
}
export { createObsCohostPlugin, execute as default, execute, pickCohostReaction };
