import { readFile, realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
// plugins/lan-game-copilot/index.ts
const FORBIDDEN_MEMORY_PATH_PATTERNS = [
	/^\/proc\/(?:self|\d+)\/(?:mem|pagemap|maps|smaps|auxv|syscall|environ)$/i,
	/^\/dev\/(?:mem|kmem|port)$/i,
	/^\\\\[.?]\\(?:physicaldrive|globalroot|device)/i,
	/^\/[.?]\/(?:physicaldrive|globalroot|device)/i,
	/^\/+(?:\?\/)?device\/(?:physicalmemory|harddisk|ksecdd)/i,
	/^\\+(?:\?\\)?device\\(?:physicalmemory|harddisk|ksecdd)/i
];
function isForbiddenProcessMemoryPath(filePath) {
	const normalized = filePath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
	if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(normalized))) return true;
	if (FORBIDDEN_MEMORY_PATH_PATTERNS.some((re) => re.test(filePath.trim()))) return true;
	return false;
}
function isPrivateIpv4(address) {
	const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	if (!parts) return false;
	const [a, b] = [Number(parts[1]), Number(parts[2])];
	return a === 0 || a === 10 || a === 127 || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 0 || a === 192 && b === 168 || a === 198 && (b === 18 || b === 19) || a >= 224;
}
function parseIpv6Groups(rawHost) {
	const stripped = rawHost.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
	let addr = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
	if (!addr || !addr.includes(":")) return null;
	const lastColon = addr.lastIndexOf(":");
	const tail = addr.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
		if (!v4) return null;
		const octets = [
			Number(v4[1]),
			Number(v4[2]),
			Number(v4[3]),
			Number(v4[4])
		];
		if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
		const hi = ((octets[0] ?? 0) << 8 | (octets[1] ?? 0)).toString(16);
		const lo = ((octets[2] ?? 0) << 8 | (octets[3] ?? 0)).toString(16);
		addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
	}
	const doubleColons = addr.split("::");
	if (doubleColons.length > 2) return null;
	const parsePart = (part) => {
		if (!part) return [];
		const segs = part.split(":");
		const out = [];
		for (const s of segs) {
			if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
			out.push(Number.parseInt(s, 16));
		}
		return out;
	};
	if (doubleColons.length === 2) {
		const left = parsePart(doubleColons[0] ?? "");
		const right = parsePart(doubleColons[1] ?? "");
		if (!left || !right || left.length + right.length >= 8) return null;
		const zeros = new Array(8 - left.length - right.length).fill(0);
		return [
			...left,
			...zeros,
			...right
		];
	}
	const groups = parsePart(addr);
	if (!groups || groups.length !== 8) return null;
	return groups;
}
function isNonMetadataPrivateIpv4(addr) {
	if (isIP(addr) !== 4 || !isPrivateIpv4(addr)) return false;
	const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
	if (first === 0 || first >= 224) return false;
	if (addr.startsWith("169.254.")) return false;
	return true;
}
function isPrivateLanHost(host) {
	const stripped = host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
	const clean = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
	if (!clean) return false;
	if (clean === "localhost" || clean.endsWith(".local")) return true;
	if (isIP(clean) === 4) return isNonMetadataPrivateIpv4(clean);
	const groups = parseIpv6Groups(clean);
	if (!groups) return false;
	const g0 = groups[0] ?? 0;
	const g1 = groups[1] ?? 0;
	const g2 = groups[2] ?? 0;
	const g3 = groups[3] ?? 0;
	const g4 = groups[4] ?? 0;
	const g5 = groups[5] ?? 0;
	const g6 = groups[6] ?? 0;
	const g7 = groups[7] ?? 0;
	const allZeroPrefix4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
	const allZeroPrefix5 = allZeroPrefix4 && g4 === 0;
	const formatV4 = (hi, lo) => `${hi >>> 8 & 255}.${hi & 255}.${lo >>> 8 & 255}.${lo & 255}`;
	if (allZeroPrefix5 && g5 === 0) {
		if (g6 === 0 && g7 === 0) return false;
		if (g6 === 0 && g7 === 1) return true;
		return isNonMetadataPrivateIpv4(formatV4(g6, g7));
	}
	if (allZeroPrefix5 && g5 === 65535) return isNonMetadataPrivateIpv4(formatV4(g6, g7));
	if (allZeroPrefix4 && g4 === 65535 && g5 === 0) return isNonMetadataPrivateIpv4(formatV4(g6, g7));
	if (g0 === 8194) return isNonMetadataPrivateIpv4(formatV4(g1, g2));
	if (g0 === 100 && g1 === 65435 && (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 || g2 === 1)) return isNonMetadataPrivateIpv4(formatV4(g6, g7));
	if (g0 === 8193 && (g1 === 0 || g1 === 3512)) return false;
	if (g0 === 256 && g1 === 0 && g2 === 0 && g3 === 0) return false;
	if ((g0 & 65472) === 65216) return false;
	if ((g0 & 65472) === 65152 || (g0 & 65280) === 65280) return false;
	return (g0 & 65024) === 64512;
}
const MAX_TELEMETRY_BYTES = 524288;
const DEFAULT_HTTP_TIMEOUT_MS = 2e3;
function asRecord(val) {
	return typeof val === "object" && val !== null && !Array.isArray(val) ? val : null;
}
function finiteNum(val, fallback = 0) {
	return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}
function cleanTelemetryText(raw, maxLen = 160) {
	if (typeof raw !== "string") return "";
	let out = "";
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code >= 32 && code !== 127) out += raw[i];
		else out += " ";
	}
	return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}
function isLoopbackHost(host) {
	const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
	return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}
function normalizePort(raw, fallback) {
	const port = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return fallback;
	return port;
}
async function defaultHttpGetJson(url, timeoutMs) {
	const parsed = new URL(url);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Unsupported telemetry URL protocol "${parsed.protocol}".`);
	if (!isPrivateLanHost(parsed.hostname)) throw new Error(`Refused non-LAN game telemetry host "${parsed.hostname}". Only loopback or private LAN hosts are allowed.`);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(parsed.toString(), {
			method: "GET",
			redirect: "error",
			signal: controller.signal,
			headers: { Accept: "application/json, text/plain;q=0.5" }
		});
		if (!response.ok) throw new Error(`Telemetry endpoint returned HTTP ${response.status}.`);
		const contentLength = Number(response.headers.get("content-length") ?? "0");
		if (Number.isFinite(contentLength) && contentLength > MAX_TELEMETRY_BYTES) throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
		let text;
		if (response.body) {
			const reader = response.body.getReader();
			const chunks = [];
			let total = 0;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					total += value.byteLength;
					if (total > MAX_TELEMETRY_BYTES) {
						await reader.cancel().catch(() => void 0);
						throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
					}
					chunks.push(value);
				}
			}
			text = Buffer.concat(chunks).toString("utf8");
		} else {
			text = await response.text();
			if (Buffer.byteLength(text, "utf8") > MAX_TELEMETRY_BYTES) throw new RangeError(`Telemetry payload exceeded ${MAX_TELEMETRY_BYTES} byte safety cap.`);
		}
		return JSON.parse(text);
	} finally {
		clearTimeout(timer);
	}
}
async function defaultReadLocalTextFile(absPath, maxBytes) {
	const info = await stat(absPath);
	if (!info.isFile()) throw new Error("Telemetry target path must be a regular file.");
	if (info.size > maxBytes) throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
	const text = await readFile(absPath, "utf8");
	if (Buffer.byteLength(text, "utf8") > maxBytes) throw new RangeError(`Telemetry file exceeds ${maxBytes} byte safety cap.`);
	return text;
}
/**
* Resolves and validates a read-only telemetry file path against an explicit list of
* approved directories, blocking path traversal, symlinks outside root, and `/proc`/`/dev` memory reads.
*/
async function validateReadOnlyTelemetryPath(filePath, approvedDirs, options = {}) {
	const trimmed = filePath.trim();
	if (!trimmed || trimmed.includes("\0")) throw new Error("Invalid telemetry file path.");
	if (isForbiddenProcessMemoryPath(trimmed)) throw new Error(`Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${trimmed}".`);
	if (approvedDirs.length === 0) throw new Error("No approved read-only telemetry directories are configured. Grant an explicit telemetry folder first.");
	const candidate = resolve(trimmed);
	if (isForbiddenProcessMemoryPath(candidate)) throw new Error(`Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${candidate}".`);
	const realCandidate = options.skipRealpath ? candidate : await realpath(candidate).catch(() => candidate);
	if (isForbiddenProcessMemoryPath(realCandidate)) throw new Error(`Anti-Cheat Safe Game Mode refused forbidden process/kernel memory path "${realCandidate}".`);
	for (const dir of approvedDirs) {
		const resolvedDir = resolve(dir);
		const realDir = options.skipRealpath ? resolvedDir : await realpath(resolvedDir).catch(() => resolvedDir);
		const rel = relative(realDir, realCandidate);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return realCandidate;
	}
	throw new Error(`Refused telemetry file "${trimmed}" outside approved read-only telemetry directories.`);
}
/** Parses official War Thunder `http://127.0.0.1:8111/state` + `/indicators` JSON cleanly. */
function parseWarThunderTelemetry(statePayload, indicatorsPayload) {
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
	const fuelPct = fuelMaxKg > 0 ? Math.round(fuelKg / fuelMaxKg * 100) : 0;
	return {
		summary: valid ? `${aircraft}: IAS ${iasKmh} km/h (M${mach}), Alt ${altM} m, Thr ${throttlePct}%, Fuel ${fuelPct}%` : "War Thunder hangar/menu (no active flight telemetry)",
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
			flapsPct
		}
	};
}
/** Parses opt-in read-only RimWorld JSON status bridge payload. */
function parseRimWorldTelemetry(payload) {
	const rec = asRecord(payload) ?? {};
	const colony = cleanTelemetryText(rec["colonyName"] ?? rec["colony"], 64) || "Colony";
	const colonists = Math.max(0, Math.round(finiteNum(rec["colonists"] ?? rec["colonistCount"], 0)));
	const avgMoodPct = Math.round(finiteNum(rec["averageMoodPct"] ?? rec["moodPct"], 0));
	const foodDays = Number(finiteNum(rec["foodDays"], 0).toFixed(1));
	const powerNetW = Math.round(finiteNum(rec["powerNetW"] ?? rec["powerNet"], 0));
	const raidActive = rec["raidActive"] === true || rec["activeThreat"] === true;
	const biome = cleanTelemetryText(rec["biome"], 48) || "unknown";
	const weather = cleanTelemetryText(rec["weather"], 48) || "clear";
	return {
		summary: `${colony} (${biome}, ${weather}): ${colonists} colonists, mood ${avgMoodPct}%, food ${foodDays}d, power ${powerNetW >= 0 ? "+" : ""}${powerNetW}W${raidActive ? " [THREAT ACTIVE]" : ""}`,
		metrics: {
			colony,
			colonists,
			avgMoodPct,
			foodDays,
			powerNetW,
			raidActive,
			biome,
			weather
		}
	};
}
/** Parses opt-in read-only Minecraft status JSON or sanitized log tail payload. */
function parseMinecraftTelemetry(payload) {
	if (typeof payload === "string") {
		const lines = payload.split(/\r?\n/).map((l) => cleanTelemetryText(l, 140)).filter(Boolean);
		const lastLine = lines[lines.length - 1] ?? "idle";
		return {
			summary: `Minecraft log: ${lastLine}`,
			metrics: {
				linesRead: lines.length,
				lastLine,
				tickRateHz: 20
			}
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
			health
		}
	};
}
/** Parses opt-in read-only Factorio `script-output` JSON or localhost status payload. */
function parseFactorioTelemetry(payload) {
	const rec = asRecord(payload) ?? {};
	const playersOnline = Math.max(0, Math.round(finiteNum(rec["playersOnline"] ?? rec["players"], 0)));
	const ups = Number(Math.max(0, Math.min(60, finiteNum(rec["ups"] ?? rec["tickRateHz"], 60))).toFixed(1));
	const rocketsLaunched = Math.max(0, Math.round(finiteNum(rec["rocketsLaunched"] ?? rec["rockets"], 0)));
	const powerSatisfactionPct = Math.round(Math.max(0, Math.min(100, finiteNum(rec["powerSatisfactionPct"] ?? rec["powerPct"], 100))));
	const evolutionPct = Number(Math.max(0, Math.min(100, finiteNum(rec["evolutionPct"], 0))).toFixed(1));
	const alerts = Math.max(0, Math.round(finiteNum(rec["alerts"] ?? rec["alertCount"], 0)));
	return {
		summary: `Factorio: ${ups} UPS, ${playersOnline} player(s), power ${powerSatisfactionPct}%, rockets ${rocketsLaunched}, evo ${evolutionPct}%, alerts ${alerts}`,
		metrics: {
			playersOnline,
			tickRateHz: ups,
			rocketsLaunched,
			powerSatisfactionPct,
			evolutionPct,
			alerts
		}
	};
}
function createLanGameCopilotPlugin(deps = {}) {
	const timers = /* @__PURE__ */ new Map();
	const notes = [];
	const httpGetJson = deps.httpGetJson ?? defaultHttpGetJson;
	const readLocalTextFile = deps.readLocalTextFile ?? defaultReadLocalTextFile;
	const approvedDirs = deps.approvedTelemetryDirs ?? [];
	function assertLanHost(host, requireLoopback = false) {
		const clean = host.trim() || "127.0.0.1";
		if (!isPrivateLanHost(clean)) throw new Error(`Refused non-LAN game telemetry host "${clean}". Only loopback or private LAN hosts are allowed.`);
		if (requireLoopback && !isLoopbackHost(clean)) throw new Error(`Official localhost telemetry requires a loopback host (127.0.0.1 / localhost / ::1); refused "${clean}".`);
		if (deps.allowedHosts && deps.allowedHosts.length > 0 && !deps.allowedHosts.includes(clean)) throw new Error(`Game host "${clean}" is not in the approved LAN host list.`);
		return clean;
	}
	async function readOfficialTelemetry(args) {
		const rawGame = typeof args["game"] === "string" ? args["game"].trim().toLowerCase() : "";
		const game = {
			"war-thunder": "war-thunder",
			warthunder: "war-thunder",
			wt: "war-thunder",
			rimworld: "rimworld",
			minecraft: "minecraft",
			factorio: "factorio"
		}[rawGame];
		if (!game) throw new Error(`Unsupported official telemetry game "${rawGame}". Supported read-only bridges: war-thunder, rimworld, minecraft, factorio.`);
		const filePath = typeof args["filePath"] === "string" ? args["filePath"].trim() : "";
		if (filePath) {
			if (game === "war-thunder") throw new Error("War Thunder uses its official read-only localhost HTTP API (http://127.0.0.1:8111), not file reads.");
			const safePath = await validateReadOnlyTelemetryPath(filePath, approvedDirs, { skipRealpath: Boolean(deps.readLocalTextFile) });
			const rawText = await readLocalTextFile(safePath, MAX_TELEMETRY_BYTES);
			let payload = rawText;
			if (game !== "minecraft" || rawText.trimStart().startsWith("{")) payload = JSON.parse(rawText);
			const parsed = game === "rimworld" ? parseRimWorldTelemetry(payload) : game === "minecraft" ? parseMinecraftTelemetry(payload) : parseFactorioTelemetry(payload);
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
					transport: "file-readonly"
				}
			};
		}
		const host = assertLanHost(typeof args["host"] === "string" ? args["host"] : "127.0.0.1", game === "war-thunder");
		const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
		if (game === "war-thunder") {
			const base = `http://${urlHost}:${normalizePort(args["port"], 8111)}`;
			const parsed = parseWarThunderTelemetry(await httpGetJson(`${base}/state`, DEFAULT_HTTP_TIMEOUT_MS), await httpGetJson(`${base}/indicators`, DEFAULT_HTTP_TIMEOUT_MS).catch(() => void 0));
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
					transport: "http-get-localhost"
				}
			};
		}
		const port = normalizePort(args["port"], {
			rimworld: 8112,
			minecraft: 8113,
			factorio: 8114
		}[game]);
		const rawEndpointPath = typeof args["endpointPath"] === "string" ? args["endpointPath"].trim() : "/status.json";
		if (!rawEndpointPath.startsWith("/") || rawEndpointPath.includes("..") || rawEndpointPath.includes("://")) throw new Error(`Invalid read-only telemetry endpointPath "${rawEndpointPath}".`);
		const url = `http://${urlHost}:${port}${rawEndpointPath}`;
		const payload = await httpGetJson(url, DEFAULT_HTTP_TIMEOUT_MS);
		const parsed = game === "rimworld" ? parseRimWorldTelemetry(payload) : game === "minecraft" ? parseMinecraftTelemetry(payload) : parseFactorioTelemetry(payload);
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
				transport: "http-get-localhost"
			}
		};
	}
	return {
		id: "lan-game-copilot",
		async handleTool(toolName, args) {
			switch (toolName.replace(/^plugin:/, "")) {
				case "game.official_telemetry": return { ...await readOfficialTelemetry(args) };
				case "game.telemetry_snapshot": {
					const host = assertLanHost(typeof args["host"] === "string" ? args["host"] : "127.0.0.1");
					const game = typeof args["game"] === "string" && args["game"].trim() ? args["game"].trim() : "local-game";
					const snap = deps.fetchTelemetry ? await deps.fetchTelemetry(host, game) : {
						game,
						host,
						playersOnline: 0,
						tickRateHz: game.toLowerCase() === "factorio" ? 60 : 20,
						statusLine: "standby"
					};
					return {
						...snap,
						readOnly: true,
						outsideText: true,
						safetyBoundary: snap.safetyBoundary ?? {
							readOnly: true,
							zeroMemoryReads: true,
							zeroDllInjection: true,
							transport: "injected-readonly"
						}
					};
				}
				case "game.match_timer": {
					const label = typeof args["label"] === "string" ? args["label"].trim() : "objective";
					if ((typeof args["action"] === "string" ? args["action"].trim() : "read") === "start") {
						const secRaw = typeof args["durationSec"] === "number" ? args["durationSec"] : 180;
						const durationSec = Math.max(5, Math.min(86400, Math.round(secRaw)));
						const startedAt = Date.now();
						timers.set(label, {
							label,
							startedAt,
							durationSec
						});
						return {
							label,
							durationSec,
							remainingSec: durationSec,
							status: "running"
						};
					}
					const entry = timers.get(label);
					if (!entry) return {
						label,
						status: "idle",
						remainingSec: 0
					};
					const elapsed = (Date.now() - entry.startedAt) / 1e3;
					const remainingSec = Math.max(0, Math.round(entry.durationSec - elapsed));
					return {
						label: entry.label,
						durationSec: entry.durationSec,
						remainingSec,
						status: remainingSec > 0 ? "running" : "expired"
					};
				}
				case "game.overlay_note": {
					const text = typeof args["text"] === "string" ? args["text"].replace(/\s+/g, " ").trim().slice(0, 160) : "";
					if (!text) throw new Error("game.overlay_note requires non-empty `text`.");
					notes.push(text);
					if (notes.length > 10) notes.shift();
					return {
						ok: true,
						count: notes.length,
						latest: text
					};
				}
				default: throw new Error(`Unknown plugin tool "${toolName}".`);
			}
		}
	};
}
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:game.telemetry_snapshot";
	return createLanGameCopilotPlugin({ approvedTelemetryDirs: Array.isArray(args["approvedTelemetryDirs"]) ? args["approvedTelemetryDirs"].filter((v) => typeof v === "string" && v.trim().length > 0) : [] }).handleTool(rawAction, args);
}
export { createLanGameCopilotPlugin, execute as default, execute, parseFactorioTelemetry, parseMinecraftTelemetry, parseRimWorldTelemetry, parseWarThunderTelemetry, validateReadOnlyTelemetryPath };
