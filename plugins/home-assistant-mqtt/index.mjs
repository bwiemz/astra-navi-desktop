import { createHash, timingSafeEqual } from "node:crypto";
import { createConnection, createServer, isIP } from "node:net";
// plugins/home-assistant-mqtt/wyoming.ts
const DEFAULT_MEMORY_VISIBILITIES = ["public", "shared"];
const DEFAULT_MEMORY_NAMESPACES = [""];
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]*?-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
function withoutSecrets(text) {
	return text.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]").replace(/\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1[hidden]").replace(/("(?:[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, "$1\"[hidden]\"").replace(/(--?(?:password|passwd|token|secret|api-key|key)[= ])(\S+)/gi, "$1[hidden]").replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[hidden]@").replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]").replace(/\bastra_tok_[A-Za-z0-9_-]{16,}\b/g, "[hidden]").replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[hidden]").replace(/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]").replace(PRIVATE_KEY_BLOCK_RE, "[redacted-private-key]").replace(PRIVATE_KEY_HEADER_RE, "[redacted-private-key]").replace(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]");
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
function formatMappedIpv4(hi, lo) {
	return `${hi >>> 8 & 255}.${hi & 255}.${lo >>> 8 & 255}.${lo & 255}`;
}
function isLoopbackIpv4(addr) {
	if (isIP(addr) !== 4) return false;
	return Number.parseInt(addr.split(".")[0] ?? "-1", 10) === 127;
}
function isLinkLocalOrUnspecifiedOrMulticast(rawClean) {
	if (rawClean === "0.0.0.0" || rawClean === "::") return true;
	if (isIP(rawClean) === 4) {
		const first = Number.parseInt(rawClean.split(".")[0] ?? "-1", 10);
		if (first === 0 || first >= 224) return true;
		if (rawClean.startsWith("169.254.")) return true;
		return false;
	}
	const groups = parseIpv6Groups(rawClean);
	if (!groups) return false;
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
	const allZero5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
	if (allZero5 && g5 === 0) {
		if (g6 === 0 && g7 === 0) return true;
		if (g6 === 0 && g7 === 1) return false;
		return isLinkLocalOrUnspecifiedOrMulticast(formatMappedIpv4(g6, g7));
	}
	if (allZero5 && g5 === 65535) return isLinkLocalOrUnspecifiedOrMulticast(formatMappedIpv4(g6, g7));
	if ((g0 & 65472) === 65152 || (g0 & 65280) === 65280) return true;
	return false;
}
function normalizeHostLiteral(rawHost) {
	const trimmed = rawHost.trim().replace(/\.+$/, "");
	if (!trimmed) return "";
	const unbracketed = trimmed.replace(/^\[(.*)\]$/, "$1");
	const clean = (unbracketed.split("%")[0] ?? unbracketed).replace(/\.+$/, "").toLowerCase();
	if (!clean) return "";
	if (isIP(clean) === 4) return clean;
	const groups = parseIpv6Groups(clean);
	if (!groups) return clean;
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
	const allZero5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
	if (allZero5 && g5 === 0) {
		if (g6 === 0 && g7 === 0) return "::";
		if (g6 === 0 && g7 === 1) return "::1";
		const embedded = formatMappedIpv4(g6, g7);
		if (isLoopbackIpv4(embedded)) return embedded;
	}
	if (allZero5 && g5 === 65535) return formatMappedIpv4(g6, g7);
	return clean;
}
function isStrictLoopbackHost(rawHost) {
	if (typeof rawHost !== "string") return false;
	const trimmed = rawHost.trim();
	if (!trimmed) return false;
	if (trimmed.includes("@") || trimmed.includes("/") || trimmed.includes("\\")) return false;
	const norm = normalizeHostLiteral(trimmed);
	if (!norm) return false;
	if (norm === "localhost" || norm === "::1") return true;
	if (isIP(norm) === 4) return isLoopbackIpv4(norm);
	return false;
}
function validateListenerBindHost(listener, rawHost, options = {}) {
	const trimmed = typeof rawHost === "string" ? rawHost.trim() : "";
	if (!trimmed) return {
		ok: false,
		reason: `${listener} bind host must not be empty.`
	};
	if (/[\s@/?#\\]/.test(trimmed)) return {
		ok: false,
		reason: `${listener} bind host contains invalid characters.`
	};
	const normalized = normalizeHostLiteral(trimmed);
	if (!normalized) return {
		ok: false,
		reason: `${listener} bind host is invalid.`
	};
	if (isStrictLoopbackHost(normalized)) return {
		ok: true,
		host: normalized,
		scope: "loopback"
	};
	if (listener === "localApi" || listener === "mcpServer") return {
		ok: false,
		reason: `${listener} is loopback-only and cannot bind to non-loopback host "${trimmed}".`
	};
	if (isLinkLocalOrUnspecifiedOrMulticast(normalized)) return {
		ok: false,
		reason: `${listener} cannot bind to unspecified, link-local, metadata, or multicast address "${trimmed}".`
	};
	if (isPrivateLanHost(normalized)) {
		if (options.lanOptIn !== true) return {
			ok: false,
			reason: `${listener} LAN bind to "${trimmed}" requires explicit lanOptIn: true.`
		};
		return {
			ok: true,
			host: normalized,
			scope: "lan"
		};
	}
	if (options.allowPublicHostPolicy === true) return {
		ok: true,
		host: normalized,
		scope: "public"
	};
	return {
		ok: false,
		reason: `${listener} rejects non-LAN/public bind host "${trimmed}" without explicit policy.`
	};
}
function extractBearerToken(authorizationHeader) {
	if (typeof authorizationHeader !== "string") return null;
	const trimmed = authorizationHeader.trim();
	const match = /^Bearer\s+(.+)$/i.exec(trimmed);
	if (!match) return null;
	const token = match[1]?.trim() ?? "";
	return token.length > 0 ? token : null;
}
function sha256Hex(value) {
	return createHash("sha256").update(value, "utf8").digest("hex");
}
function normalizeMemoryAccessScope(input) {
	const rawNamespaces = input?.namespaces ? [...new Set(input.namespaces.map((n) => n.trim()))] : [...DEFAULT_MEMORY_NAMESPACES];
	const allowAllNamespaces = rawNamespaces.includes("*");
	const namespaces = rawNamespaces.length > 0 ? rawNamespaces : [...DEFAULT_MEMORY_NAMESPACES];
	const validVisibilities = [
		"public",
		"shared",
		"private"
	];
	const rawVisibilities = input?.visibilities ? input.visibilities.filter((v) => validVisibilities.includes(v)) : [...DEFAULT_MEMORY_VISIBILITIES];
	const visibilities = [...new Set(rawVisibilities)];
	const kinds = input?.kinds && input.kinds.length > 0 ? [...new Set(input.kinds)] : null;
	const hasDefaultOrWildcardNamespace = allowAllNamespaces || namespaces.includes("");
	const hasSharedVisibility = visibilities.includes("shared");
	const defaultAllowEpisodes = hasDefaultOrWildcardNamespace && hasSharedVisibility;
	return {
		namespaces,
		allowAllNamespaces,
		visibilities,
		kinds,
		allowEpisodes: input?.allowEpisodes ?? defaultAllowEpisodes
	};
}
var ListenerTokenRegistry = class {
	records = [];
	defaultScopes;
	constructor(entries, options = {}) {
		this.defaultScopes = options.defaultScopes ?? ["read:health"];
		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i];
			if (!entry || typeof entry.token !== "string" || entry.token.trim().length === 0) throw new Error(`ListenerTokenRegistry entry at index ${i} must have a non-empty token.`);
			const token = entry.token.trim();
			const digest = createHash("sha256").update(token, "utf8").digest();
			const id = entry.id?.trim() || `tok_${sha256Hex(token).slice(0, 12)}`;
			const label = entry.label?.trim() || id;
			const principal = entry.principal?.trim() || id;
			const scopes = entry.scopes ? [...new Set(entry.scopes)] : [...this.defaultScopes];
			const memoryScope = normalizeMemoryAccessScope(entry.memoryScope);
			this.records.push({
				id,
				label,
				principal,
				...entry.taskId ? { taskId: entry.taskId } : {},
				tokenDigest: digest,
				scopes,
				memoryScope
			});
		}
	}
	get size() {
		return this.records.length;
	}
	verify(presentedToken) {
		if (!presentedToken || typeof presentedToken !== "string") return null;
		const trimmed = presentedToken.trim();
		if (!trimmed) return null;
		const candidateDigest = createHash("sha256").update(trimmed, "utf8").digest();
		let matched = null;
		for (const record of this.records) if (record.tokenDigest.length === candidateDigest.length && timingSafeEqual(record.tokenDigest, candidateDigest)) matched = record;
		if (!matched) return null;
		return {
			id: matched.id,
			label: matched.label,
			principal: matched.principal,
			...matched.taskId ? { taskId: matched.taskId } : {},
			scopes: matched.scopes,
			memoryScope: matched.memoryScope
		};
	}
};
function normalizeClientIp(rawIp) {
	if (!rawIp || typeof rawIp !== "string") return "unknown";
	return normalizeHostLiteral(rawIp) || "unknown";
}
var PerClientRateLimiter = class {
	limit;
	windowMs;
	maxKeys;
	nowFn;
	buckets = /* @__PURE__ */ new Map();
	constructor(options) {
		this.limit = Math.max(1, Math.floor(options.limit));
		this.windowMs = Math.max(1e3, Math.floor(options.windowMs ?? 6e4));
		this.maxKeys = Math.max(16, Math.floor(options.maxKeys ?? 2048));
		this.nowFn = options.now ?? (() => Date.now());
	}
	pruneKey(key, now) {
		const existing = this.buckets.get(key);
		if (!existing || existing.length === 0) {
			if (existing) this.buckets.delete(key);
			return [];
		}
		const cutoff = now - this.windowMs;
		const kept = existing.filter((ts) => ts > cutoff);
		if (kept.length > 0) this.buckets.set(key, kept);
		else this.buckets.delete(key);
		return kept;
	}
	evictIfNeeded(now) {
		if (this.buckets.size < this.maxKeys) return;
		for (const key of [...this.buckets.keys()]) this.pruneKey(key, now);
		while (this.buckets.size >= this.maxKeys) {
			const oldest = this.buckets.keys().next().value;
			if (oldest === void 0) break;
			this.buckets.delete(oldest);
		}
	}
	consume(key) {
		const now = this.nowFn();
		const kept = this.pruneKey(key, now);
		if (kept.length >= this.limit) {
			const resetAtMs = (kept[0] ?? now) + this.windowMs;
			return {
				allowed: false,
				remaining: 0,
				retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1e3)),
				resetAtMs
			};
		}
		if (!this.buckets.has(key)) this.evictIfNeeded(now);
		kept.push(now);
		this.buckets.set(key, kept);
		const oldest = kept[0] ?? now;
		return {
			allowed: true,
			remaining: Math.max(0, this.limit - kept.length),
			retryAfterSeconds: 0,
			resetAtMs: oldest + this.windowMs
		};
	}
};
function scrubSecretsRecursive(value, scrubber, depth = 0) {
	if (depth > 16) return "[truncated]";
	if (typeof value === "string") return scrubber(value);
	if (Array.isArray(value)) return value.map((item) => scrubSecretsRecursive(item, scrubber, depth + 1));
	if (typeof value === "object" && value !== null) {
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = scrubSecretsRecursive(v, scrubber, depth + 1);
		return out;
	}
	return value;
}
/**
* Wyoming Protocol JSON-over-TCP Server & Client Bridge for ESP32 / RPi Voice Satellites
* (Rhasspy / Home Assistant Assist Pipeline wire protocol).
*
* Wire framing:
*   `<UTF-8 JSON header line>\n`
*   `<optional data_length bytes of UTF-8 JSON>`
*   `<optional payload_length bytes of binary payload (e.g. 16-bit PCM audio)>`
*
* Security boundaries:
* - Binds strictly to loopback by default (`lanOptIn: false`), or private LAN (`lanOptIn: true`).
* - Rejects TCP sockets whose `remoteAddress` violates the active loopback/LAN policy.
* - Requires explicit pre-auth `auth` handshake verified via `ListenerTokenRegistry` before
*   accepting any operational frame or emitting onto `LocalEventBus`.
* - Enforces frame/buffer/response size caps, auth/idle/request timeouts, connection limits,
*   and bounded per-client rate limiting.
*/
const WYOMING_PROTOCOL_VERSION = "1.5.2";
const MAX_HEADER_LINE_BYTES = 16384;
const MAX_DATA_BYTES = 65536;
const MAX_PAYLOAD_BYTES = 2097152;
const MAX_UTTERANCE_AUDIO_BYTES = 10485760;
const MAX_TYPE_LENGTH = 64;
const MAX_PARSER_BUFFER_BYTES = 2179072;
const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 4;
const DEFAULT_AUTH_TIMEOUT_MS = 5e3;
const DEFAULT_IDLE_TIMEOUT_MS = 3e4;
const DEFAULT_REQUEST_TIMEOUT_MS = 15e3;
const DEFAULT_RATE_LIMIT_PER_MIN = 120;
const DEFAULT_MAX_FRAMES_PER_MIN = 600;
const DEFAULT_MAX_RESPONSE_BYTES = 2097152;
const DEFAULT_MAX_TTS_AUDIO_BYTES = 2097152;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 32768;
const DEFAULT_MAX_BACKPRESSURE_BYTES = 1048576;
const DEFAULT_MAX_PENDING_FRAMES = 64;
function withDeadline(promise, timeoutMs, message) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(message));
		}, timeoutMs);
		timer.unref?.();
		promise.then((val) => {
			clearTimeout(timer);
			resolve(val);
		}, (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}
/** Encodes a Wyoming protocol event into JSON-line + optional data + binary payload bytes. */
function encodeWyomingEvent(event) {
	const payload = event.payload && event.payload.length > 0 ? event.payload : null;
	const dataObj = event.data && Object.keys(event.data).length > 0 ? event.data : void 0;
	const headerObj = {
		type: event.type,
		version: event.version ?? "1.5.2"
	};
	if (dataObj) headerObj["data"] = dataObj;
	if (payload) headerObj["payload_length"] = payload.length;
	const headerBuf = Buffer.from(`${JSON.stringify(headerObj)}\n`, "utf8");
	return payload ? Buffer.concat([headerBuf, payload]) : headerBuf;
}
/**
* Incremental streaming parser for Wyoming JSON-over-TCP frames.
* Handles arbitrary TCP segment boundaries and enforces strict frame-size limits.
*/
var WyomingFrameParser = class {
	buffer = Buffer.alloc(0);
	pending = null;
	push(chunk) {
		if (chunk.length === 0) return [];
		if (this.buffer.length + chunk.length > MAX_PARSER_BUFFER_BYTES) {
			this.reset();
			throw new Error("Wyoming parser buffer exceeded maximum allowed size.");
		}
		this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
		const events = [];
		for (;;) {
			if (!this.pending) {
				const nl = this.buffer.indexOf(10);
				if (nl === -1) {
					if (this.buffer.length > MAX_HEADER_LINE_BYTES) throw new Error("Wyoming header line exceeded maximum allowed size.");
					break;
				}
				if (nl > MAX_HEADER_LINE_BYTES) throw new Error("Wyoming header line exceeded maximum allowed size.");
				const line = this.buffer.subarray(0, nl).toString("utf8").trim();
				this.buffer = this.buffer.subarray(nl + 1);
				if (!line) continue;
				let parsed;
				try {
					parsed = JSON.parse(line);
				} catch {
					throw new Error("Malformed Wyoming JSON header line.");
				}
				if (typeof parsed["type"] !== "string" || parsed["type"].trim().length === 0) throw new Error("Wyoming event header missing required string \"type\".");
				const frameType = parsed["type"].trim();
				if (frameType.length > MAX_TYPE_LENGTH) throw new Error("Wyoming event type exceeded maximum allowed length.");
				const dataLength = typeof parsed["data_length"] === "number" && Number.isInteger(parsed["data_length"]) ? parsed["data_length"] : 0;
				const payloadLength = typeof parsed["payload_length"] === "number" && Number.isInteger(parsed["payload_length"]) ? parsed["payload_length"] : 0;
				if (dataLength < 0 || dataLength > MAX_DATA_BYTES) throw new Error(`Wyoming data_length ${dataLength} out of bounds.`);
				if (payloadLength < 0 || payloadLength > MAX_PAYLOAD_BYTES) throw new Error(`Wyoming payload_length ${payloadLength} out of bounds.`);
				const inlineData = typeof parsed["data"] === "object" && parsed["data"] !== null && !Array.isArray(parsed["data"]) ? { ...parsed["data"] } : {};
				if (Buffer.byteLength(JSON.stringify(inlineData), "utf8") + dataLength > MAX_DATA_BYTES) throw new Error("Wyoming combined data payload exceeded maximum allowed size.");
				this.pending = {
					type: frameType,
					...typeof parsed["version"] === "string" ? { version: parsed["version"] } : {},
					inlineData,
					dataLength,
					payloadLength
				};
			}
			const needed = this.pending.dataLength + this.pending.payloadLength;
			if (this.buffer.length < needed) break;
			let mergedData = this.pending.inlineData;
			let cursor = 0;
			if (this.pending.dataLength > 0) {
				const rawDataStr = this.buffer.subarray(0, this.pending.dataLength).toString("utf8");
				cursor = this.pending.dataLength;
				let extraData;
				try {
					extraData = JSON.parse(rawDataStr);
				} catch {
					throw new Error("Malformed Wyoming trailing data JSON payload.");
				}
				if (typeof extraData === "object" && extraData !== null && !Array.isArray(extraData)) {
					mergedData = {
						...mergedData,
						...extraData
					};
					if (Buffer.byteLength(JSON.stringify(mergedData), "utf8") > MAX_DATA_BYTES) throw new Error("Wyoming merged data payload exceeded maximum allowed size.");
				}
			}
			let payload;
			if (this.pending.payloadLength > 0) payload = Buffer.from(this.buffer.subarray(cursor, cursor + this.pending.payloadLength));
			this.buffer = this.buffer.subarray(needed);
			events.push({
				type: this.pending.type,
				...this.pending.version ? { version: this.pending.version } : {},
				...Object.keys(mergedData).length > 0 ? { data: mergedData } : {},
				...payload ? { payload } : {}
			});
			this.pending = null;
		}
		return events;
	}
	reset() {
		this.buffer = Buffer.alloc(0);
		this.pending = null;
	}
};
/**
* Authenticated, loopback/LAN-only Wyoming Protocol TCP server bridging ESP32 / Raspberry Pi
* voice satellites to Astra Navi's ASR, TTS, and `LocalEventBus`.
*/
var WyomingBridgeServer = class {
	host;
	lanOptIn;
	requestedPort;
	bus;
	info;
	tokenRegistry;
	maxConnections;
	maxConnectionsPerIp;
	authTimeoutMs;
	idleTimeoutMs;
	requestTimeoutMs;
	maxResponseBytes;
	maxTtsAudioBytes;
	maxTranscriptBytes;
	maxSocketBackpressureBytes;
	preAuthLimiter;
	controlLimiter;
	frameLimiter;
	onTranscribe;
	asrInstalled;
	onSynthesize;
	onSatelliteEvent;
	inputGate;
	server = null;
	sockets = /* @__PURE__ */ new Set();
	drainingSockets = /* @__PURE__ */ new Set();
	socketIps = /* @__PURE__ */ new Map();
	constructor(options = {}) {
		const rawHost = (options.host ?? "127.0.0.1").trim();
		this.lanOptIn = options.lanOptIn ?? false;
		const bindCheck = validateListenerBindHost("wyoming", rawHost, { lanOptIn: this.lanOptIn });
		if (!bindCheck.ok) throw new Error(`Refused non-LAN Wyoming bind host "${rawHost}": ${bindCheck.reason}`);
		this.host = bindCheck.host;
		this.requestedPort = options.port ?? 10700;
		const tokenEntries = [];
		for (const entry of options.tokens ?? []) if (typeof entry === "string") tokenEntries.push({ token: entry });
		else tokenEntries.push(entry);
		if (options.authToken && options.authToken.trim()) tokenEntries.push({
			id: "wyoming_primary",
			label: "Wyoming Auth Token",
			token: options.authToken.trim()
		});
		if (options.psk && options.psk.trim()) tokenEntries.push({
			id: "wyoming_psk",
			label: "Wyoming PSK",
			token: options.psk.trim()
		});
		if (tokenEntries.length === 0) throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
		this.tokenRegistry = new ListenerTokenRegistry(tokenEntries, { defaultScopes: ["wyoming:satellite"] });
		this.maxConnections = Math.max(1, Math.trunc(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS));
		this.maxConnectionsPerIp = Math.max(1, Math.trunc(options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP));
		this.authTimeoutMs = Math.max(50, Math.trunc(options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS));
		this.idleTimeoutMs = Math.max(50, Math.trunc(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
		this.requestTimeoutMs = Math.max(50, Math.trunc(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
		this.maxResponseBytes = Math.max(1024, Math.trunc(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES));
		this.maxTtsAudioBytes = Math.max(1024, Math.trunc(options.maxTtsAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES));
		this.maxTranscriptBytes = Math.max(256, Math.trunc(options.maxTranscriptBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES));
		this.maxSocketBackpressureBytes = Math.max(1024, Math.trunc(options.maxSocketBackpressureBytes ?? DEFAULT_MAX_BACKPRESSURE_BYTES));
		const rateLimitPerMinute = Math.max(1, Math.trunc(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MIN));
		const maxFramesPerMinute = Math.max(rateLimitPerMinute, Math.trunc(options.maxFramesPerMinute ?? DEFAULT_MAX_FRAMES_PER_MIN));
		this.preAuthLimiter = new PerClientRateLimiter({
			limit: Math.max(rateLimitPerMinute, 30),
			windowMs: 6e4,
			now: options.rateLimitNow
		});
		this.controlLimiter = new PerClientRateLimiter({
			limit: rateLimitPerMinute,
			windowMs: 6e4,
			now: options.rateLimitNow
		});
		this.frameLimiter = new PerClientRateLimiter({
			limit: maxFramesPerMinute,
			windowMs: 6e4,
			now: options.rateLimitNow
		});
		this.bus = options.bus;
		this.info = {
			name: options.info?.name ?? "Astra Navi Wyoming Bridge",
			description: options.info?.description ?? "Local-first Wyoming ASR/TTS/Satellite bridge for ESP32 and Raspberry Pi voice satellites.",
			version: options.info?.version ?? "1.0.0",
			languages: options.info?.languages ?? [
				"en",
				"ja",
				"zh"
			],
			voices: options.info?.voices ?? [{
				name: "astra",
				languages: [
					"en",
					"ja",
					"zh"
				],
				description: "Astra Navi voice"
			}],
			wakeWords: options.info?.wakeWords ?? ["astra"],
			asrModel: options.info?.asrModel ?? {
				name: "astra-multilingual-asr",
				description: "Speech recognition supplied by the host of this bridge"
			}
		};
		this.onTranscribe = options.onTranscribe;
		this.asrInstalled = options.asrInstalled;
		this.onSynthesize = options.onSynthesize;
		this.onSatelliteEvent = options.onSatelliteEvent;
		this.inputGate = options.inputGate;
	}
	isRemoteAddressAllowed(rawAddress) {
		const remoteIp = normalizeClientIp(rawAddress);
		if (!remoteIp || remoteIp === "unknown") return false;
		if (!this.lanOptIn) return isStrictLoopbackHost(remoteIp);
		return isStrictLoopbackHost(remoteIp) || isPrivateLanHost(remoteIp);
	}
	async start() {
		if (this.server) {
			const addr = this.server.address();
			return {
				host: this.host,
				port: addr?.port ?? this.requestedPort
			};
		}
		if (this.tokenRegistry.size === 0) throw new Error("WyomingBridgeServer requires an explicit non-empty authToken, psk, or tokens list.");
		const bindCheck = validateListenerBindHost("wyoming", this.host, { lanOptIn: this.lanOptIn });
		if (!bindCheck.ok) throw new Error(`Refused Wyoming bind host "${this.host}": ${bindCheck.reason}`);
		const server = createServer((socket) => this.handleConnection(socket));
		server.maxConnections = this.maxConnections;
		this.server = server;
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.requestedPort, this.host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const addr = server.address();
		return {
			host: this.host,
			port: addr.port
		};
	}
	address() {
		if (!this.server) return null;
		const addr = this.server.address();
		return addr ? {
			host: this.host,
			port: addr.port
		} : null;
	}
	async stop() {
		const server = this.server;
		this.server = null;
		for (const socket of this.sockets) socket.destroy();
		for (const socket of this.drainingSockets) socket.destroy();
		this.sockets.clear();
		this.drainingSockets.clear();
		this.socketIps.clear();
		if (!server) return;
		await new Promise((resolve) => {
			server.close(() => resolve());
		});
	}
	/** The host's answer to whether its speech model can be used now; no answer counts as yes. */
	transcriberUsable() {
		try {
			return this.asrInstalled?.() ?? true;
		} catch {
			return false;
		}
	}
	buildInfoEvent() {
		const attribution = {
			name: "Astra Navi",
			url: "https://github.com/bwiemz/astra-navi-desktop"
		};
		const canTranscribe = this.onTranscribe !== void 0 && this.transcriberUsable();
		return {
			type: "info",
			data: {
				asr: [{
					name: "astra-asr",
					description: this.info.description,
					installed: canTranscribe,
					version: this.info.version,
					attribution,
					models: [{
						name: this.info.asrModel?.name ?? "astra-multilingual-asr",
						description: this.info.asrModel?.description ?? "",
						installed: canTranscribe,
						version: this.info.version,
						attribution,
						languages: [...this.info.languages]
					}]
				}],
				tts: [{
					name: "astra-tts",
					description: this.info.description,
					installed: true,
					version: this.info.version,
					attribution,
					voices: (this.info.voices ?? []).map((v) => ({
						name: v.name,
						description: v.description ?? v.name,
						installed: true,
						version: this.info.version,
						attribution,
						languages: [...v.languages]
					}))
				}],
				satellite: {
					name: this.info.name,
					description: this.info.description,
					installed: true,
					version: this.info.version,
					attribution,
					area: "lan-home",
					active_wake_words: [...this.info.wakeWords ?? []]
				}
			}
		};
	}
	handleConnection(socket) {
		const remoteIp = normalizeClientIp(socket.remoteAddress);
		if (!this.isRemoteAddressAllowed(socket.remoteAddress)) {
			socket.destroy();
			return;
		}
		if (this.sockets.size >= this.maxConnections) {
			socket.destroy();
			return;
		}
		let ipConnCount = 0;
		for (const ip of this.socketIps.values()) if (ip === remoteIp) ipConnCount += 1;
		if (ipConnCount >= this.maxConnectionsPerIp) {
			socket.destroy();
			return;
		}
		if (!this.preAuthLimiter.consume(`ip:${remoteIp}`).allowed) {
			this.drainingSockets.add(socket);
			let drainTimer = null;
			const finishDrain = () => {
				if (drainTimer) {
					clearTimeout(drainTimer);
					drainTimer = null;
				}
				this.drainingSockets.delete(socket);
			};
			socket.once("close", finishDrain);
			socket.on("error", () => {
				finishDrain();
				if (!socket.destroyed) socket.destroy();
			});
			if (!socket.destroyed && socket.writable) {
				drainTimer = setTimeout(() => {
					drainTimer = null;
					if (!socket.destroyed) socket.destroy();
				}, 250);
				drainTimer.unref?.();
				try {
					socket.end(encodeWyomingEvent({
						type: "error",
						data: {
							code: "rate_limited",
							text: "Wyoming connection rate limit exceeded."
						}
					}));
				} catch {
					finishDrain();
					socket.destroy();
				}
			} else {
				finishDrain();
				socket.destroy();
			}
			return;
		}
		this.sockets.add(socket);
		this.socketIps.set(socket, remoteIp);
		const parser = new WyomingFrameParser();
		let audioChunks = [];
		let audioBytes = 0;
		let audioFormat = {
			rate: 16e3,
			width: 2,
			channels: 1
		};
		let pendingLanguage;
		let chain = Promise.resolve();
		let authenticated = false;
		let verifiedToken = null;
		let closed = false;
		let pendingFrames = 0;
		let authTimer = null;
		let forceDestroyTimer = null;
		const cleanup = () => {
			closed = true;
			if (authTimer) {
				clearTimeout(authTimer);
				authTimer = null;
			}
			if (forceDestroyTimer) {
				clearTimeout(forceDestroyTimer);
				forceDestroyTimer = null;
			}
			this.sockets.delete(socket);
			this.socketIps.delete(socket);
		};
		socket.on("close", cleanup);
		socket.on("error", cleanup);
		const writeEvent = (ev) => {
			if (socket.destroyed || !socket.writable) return false;
			if (socket.writableLength > this.maxSocketBackpressureBytes) {
				closed = true;
				socket.destroy();
				return false;
			}
			const encoded = encodeWyomingEvent(ev);
			if (encoded.length > this.maxResponseBytes) {
				if (ev.type !== "error") {
					const errBuf = encodeWyomingEvent({
						type: "error",
						data: {
							code: "response_too_large",
							text: "Wyoming response exceeded maximum size."
						}
					});
					if (errBuf.length <= this.maxResponseBytes) socket.write(errBuf);
				}
				return false;
			}
			socket.write(encoded);
			return true;
		};
		const closeSocketWithFrame = (ev) => {
			if (closed) return;
			closed = true;
			if (authTimer) {
				clearTimeout(authTimer);
				authTimer = null;
			}
			if (!socket.destroyed && socket.writable) {
				if (!forceDestroyTimer) {
					forceDestroyTimer = setTimeout(() => {
						forceDestroyTimer = null;
						if (!socket.destroyed) socket.destroy();
					}, 250);
					forceDestroyTimer.unref?.();
				}
				try {
					socket.end(encodeWyomingEvent(ev));
				} catch {
					if (forceDestroyTimer) {
						clearTimeout(forceDestroyTimer);
						forceDestroyTimer = null;
					}
					socket.destroy();
				}
			} else socket.destroy();
		};
		authTimer = setTimeout(() => {
			if (!authenticated && !closed) closeSocketWithFrame({
				type: "error",
				data: {
					code: "auth_timeout",
					text: "Wyoming authentication timed out."
				}
			});
		}, this.authTimeoutMs);
		authTimer.unref?.();
		socket.setTimeout(this.idleTimeoutMs);
		socket.on("timeout", () => {
			closed = true;
			socket.destroy();
		});
		const extractAuthCandidate = (data) => {
			if (!data) return null;
			for (const field of [
				"token",
				"authToken",
				"psk",
				"bearerToken"
			]) {
				const val = data[field];
				if (typeof val === "string" && val.trim().length > 0) return val.trim();
			}
			const authz = data["authorization"];
			if (typeof authz === "string") return extractBearerToken(authz);
			return null;
		};
		const processEvent = async (ev) => {
			if (closed) return;
			if (!authenticated) {
				if (!this.preAuthLimiter.consume(`ip:${remoteIp}`).allowed) {
					closeSocketWithFrame({
						type: "error",
						data: {
							code: "rate_limited",
							text: "Wyoming authentication rate limit exceeded."
						}
					});
					return;
				}
				if (ev.type !== "auth" && ev.type !== "authenticate") {
					closeSocketWithFrame({
						type: "error",
						data: {
							code: "unauthorized",
							text: "Wyoming authentication required."
						}
					});
					return;
				}
				const candidate = extractAuthCandidate(ev.data);
				const verified = this.tokenRegistry.verify(candidate);
				if (!verified) {
					closeSocketWithFrame({
						type: "error",
						data: {
							code: "unauthorized",
							text: "Invalid Wyoming authentication credentials."
						}
					});
					return;
				}
				if (authTimer) {
					clearTimeout(authTimer);
					authTimer = null;
				}
				authenticated = true;
				verifiedToken = verified;
				writeEvent({
					type: "auth-ok",
					data: {
						authenticated: true,
						tokenId: verified.id
					}
				});
				return;
			}
			if (ev.type === "auth" || ev.type === "authenticate") {
				writeEvent({
					type: "auth-ok",
					data: {
						authenticated: true,
						tokenId: verifiedToken?.id ?? "unknown"
					}
				});
				return;
			}
			const clientKey = `ip:${remoteIp}|tok:${verifiedToken?.id ?? "unknown"}`;
			if (!(ev.type === "audio-chunk" ? this.frameLimiter : this.controlLimiter).consume(clientKey).allowed) {
				closeSocketWithFrame({
					type: "error",
					data: {
						code: "rate_limited",
						text: "Wyoming rate limit exceeded."
					}
				});
				return;
			}
			if (ev.type !== "describe" && ev.type !== "ping") {
				const blockedReason = this.inputGate?.() ?? null;
				if (blockedReason !== null) {
					audioChunks = [];
					audioBytes = 0;
					writeEvent({
						type: "error",
						data: {
							code: "blocked",
							text: withoutSecrets(blockedReason)
						}
					});
					return;
				}
			}
			this.onSatelliteEvent?.(ev, remoteIp);
			if (this.bus) this.bus.emit({
				source: "mqtt",
				topic: `wyoming/${ev.type}`,
				payload: {
					type: ev.type,
					remoteIp,
					data: scrubSecretsRecursive(ev.data ?? {}, withoutSecrets),
					payloadBytes: ev.payload?.length ?? 0
				}
			});
			switch (ev.type) {
				case "describe":
					writeEvent(this.buildInfoEvent());
					return;
				case "ping":
					writeEvent({
						type: "pong",
						data: ev.data?.["text"] ? { text: String(ev.data["text"]) } : {}
					});
					return;
				case "transcribe":
					audioChunks = [];
					audioBytes = 0;
					pendingLanguage = typeof ev.data?.["language"] === "string" ? ev.data["language"] : void 0;
					return;
				case "audio-start":
					audioChunks = [];
					audioBytes = 0;
					audioFormat = {
						rate: Number(ev.data?.["rate"] ?? 16e3) || 16e3,
						width: Number(ev.data?.["width"] ?? 2) || 2,
						channels: Number(ev.data?.["channels"] ?? 1) || 1
					};
					return;
				case "audio-chunk":
					if (ev.payload && ev.payload.length > 0) {
						if (audioBytes + ev.payload.length > MAX_UTTERANCE_AUDIO_BYTES) {
							writeEvent({
								type: "error",
								data: {
									code: "audio_too_large",
									text: "Satellite utterance audio exceeded maximum buffer size."
								}
							});
							audioChunks = [];
							audioBytes = 0;
							return;
						}
						audioChunks.push(ev.payload);
						audioBytes += ev.payload.length;
					}
					return;
				case "audio-stop": {
					const combined = Buffer.concat(audioChunks);
					audioChunks = [];
					audioBytes = 0;
					if (!this.onTranscribe) {
						writeEvent({
							type: "error",
							data: {
								code: "not_available",
								text: "This bridge has no speech recognition, so the audio was not transcribed."
							}
						});
						return;
					}
					let result;
					try {
						result = await withDeadline(this.onTranscribe(combined, audioFormat, {
							language: pendingLanguage,
							remoteAddress: remoteIp
						}), this.requestTimeoutMs, "Wyoming transcribe request timed out.");
					} catch (err) {
						const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
						writeEvent({
							type: "error",
							data: {
								code: msg.includes("timed out") ? "request_timeout" : "handler_error",
								text: msg
							}
						});
						return;
					}
					if (Buffer.byteLength(result.text, "utf8") > this.maxTranscriptBytes) {
						writeEvent({
							type: "error",
							data: {
								code: "response_too_large",
								text: "Transcript exceeded maximum response size."
							}
						});
						return;
					}
					writeEvent({
						type: "transcript",
						data: {
							text: result.text,
							...result.language ? { language: result.language } : {}
						}
					});
					return;
				}
				case "synthesize": {
					const text = typeof ev.data?.["text"] === "string" ? ev.data["text"].trim() : "";
					const voiceData = ev.data?.["voice"];
					if (!text) {
						writeEvent({
							type: "error",
							data: {
								code: "empty_text",
								text: "synthesize requires non-empty text."
							}
						});
						return;
					}
					let synth;
					try {
						synth = this.onSynthesize ? await withDeadline(this.onSynthesize(text, {
							voice: typeof voiceData?.name === "string" ? voiceData.name : void 0,
							language: typeof voiceData?.language === "string" ? voiceData.language : void 0,
							remoteAddress: remoteIp
						}), this.requestTimeoutMs, "Wyoming synthesize request timed out.") : {
							audioPcm: Buffer.alloc(0),
							format: {
								rate: 24e3,
								width: 2,
								channels: 1
							}
						};
					} catch (err) {
						const msg = withoutSecrets(err instanceof Error ? err.message : String(err));
						writeEvent({
							type: "error",
							data: {
								code: msg.includes("timed out") ? "request_timeout" : "handler_error",
								text: msg
							}
						});
						return;
					}
					if (synth.audioPcm.length > this.maxTtsAudioBytes || synth.audioPcm.length > this.maxResponseBytes) {
						writeEvent({
							type: "error",
							data: {
								code: "response_too_large",
								text: "Synthesized audio exceeded maximum response size."
							}
						});
						return;
					}
					writeEvent({
						type: "audio-start",
						data: {
							rate: synth.format.rate,
							width: synth.format.width,
							channels: synth.format.channels
						}
					});
					const chunkSize = 16384;
					for (let off = 0; off < synth.audioPcm.length; off += chunkSize) {
						const slice = synth.audioPcm.subarray(off, Math.min(synth.audioPcm.length, off + chunkSize));
						if (!writeEvent({
							type: "audio-chunk",
							data: {
								rate: synth.format.rate,
								width: synth.format.width,
								channels: synth.format.channels
							},
							payload: slice
						})) return;
					}
					writeEvent({ type: "audio-stop" });
					return;
				}
				default: return;
			}
		};
		socket.on("data", (chunk) => {
			if (closed) return;
			let events;
			try {
				events = parser.push(chunk);
			} catch (err) {
				closeSocketWithFrame({
					type: "error",
					data: {
						code: "protocol_error",
						text: withoutSecrets(err instanceof Error ? err.message : "Invalid Wyoming frame.")
					}
				});
				return;
			}
			for (const ev of events) {
				if (closed) break;
				if (pendingFrames >= DEFAULT_MAX_PENDING_FRAMES) {
					closeSocketWithFrame({
						type: "error",
						data: {
							code: "rate_limited",
							text: "Too many queued Wyoming frames."
						}
					});
					return;
				}
				pendingFrames += 1;
				chain = chain.then(() => processEvent(ev)).catch((err) => {
					writeEvent({
						type: "error",
						data: {
							code: "handler_error",
							text: withoutSecrets(err instanceof Error ? err.message : String(err))
						}
					});
				}).finally(() => {
					pendingFrames = Math.max(0, pendingFrames - 1);
				});
			}
		});
	}
};
/** Lightweight loopback/LAN-only Wyoming TCP client for satellites and integration verification. */
var WyomingTcpClient = class {
	host;
	port;
	authToken;
	maxResponseAudioBytes;
	maxQueueSize;
	socket = null;
	parser = new WyomingFrameParser();
	queue = [];
	waiters = [];
	streamError = null;
	constructor(host, port, options = {}) {
		if (!isStrictLoopbackHost(host) && !isPrivateLanHost(host)) throw new Error(`Refused non-LAN Wyoming server host "${host}".`);
		this.host = host;
		this.port = port;
		this.authToken = options.authToken?.trim() || options.psk?.trim() || void 0;
		this.maxResponseAudioBytes = Math.max(1024, Math.trunc(options.maxResponseAudioBytes ?? DEFAULT_MAX_TTS_AUDIO_BYTES));
		this.maxQueueSize = Math.max(8, Math.trunc(options.maxQueueSize ?? 512));
	}
	rejectAllWaiters(err) {
		this.streamError = err;
		while (this.waiters.length > 0) this.waiters.shift()?.reject(err);
	}
	async connect(timeoutMs = 5e3) {
		if (this.socket) return;
		this.streamError = null;
		await new Promise((resolve, reject) => {
			const socket = createConnection({
				host: this.host,
				port: this.port
			});
			const timer = setTimeout(() => {
				socket.destroy();
				reject(/* @__PURE__ */ new Error(`Timed out connecting to Wyoming server ${this.host}:${this.port}.`));
			}, timeoutMs);
			socket.once("connect", () => {
				clearTimeout(timer);
				this.socket = socket;
				socket.on("data", (chunk) => {
					let events;
					try {
						events = this.parser.push(chunk);
					} catch (err) {
						const parseErr = err instanceof Error ? err : new Error(String(err));
						this.rejectAllWaiters(parseErr);
						socket.destroy();
						return;
					}
					for (const ev of events) {
						const waiter = this.waiters.shift();
						if (waiter) waiter.resolve(ev);
						else if (this.queue.length < this.maxQueueSize) this.queue.push(ev);
						else {
							this.rejectAllWaiters(/* @__PURE__ */ new Error("WyomingTcpClient receive queue overflow."));
							socket.destroy();
							return;
						}
					}
				});
				socket.on("close", () => {
					this.rejectAllWaiters(/* @__PURE__ */ new Error("Wyoming connection closed."));
				});
				socket.on("error", (err) => {
					this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
				});
				resolve();
			});
			socket.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});
		if (this.authToken) await this.authenticate(this.authToken);
	}
	async authenticate(token) {
		const secret = token?.trim() || this.authToken;
		if (!secret) throw new Error("WyomingTcpClient.authenticate requires a non-empty authToken.");
		this.send({
			type: "auth",
			data: { token: secret }
		});
		const reply = await this.nextEvent();
		if (reply.type === "error") throw new Error(`Wyoming auth failed: ${String(reply.data?.["text"] ?? "unauthorized")}`);
		return reply;
	}
	send(event) {
		if (!this.socket || this.socket.destroyed) throw new Error("WyomingTcpClient is not connected.");
		this.socket.write(encodeWyomingEvent(event));
	}
	async nextEvent(timeoutMs = 5e3) {
		const queued = this.queue.shift();
		if (queued) return queued;
		if (this.streamError) throw this.streamError;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.waiters.findIndex((w) => w.resolve === onResolve);
				if (idx >= 0) this.waiters.splice(idx, 1);
				reject(/* @__PURE__ */ new Error("Timed out waiting for Wyoming response event."));
			}, timeoutMs);
			const onResolve = (ev) => {
				clearTimeout(timer);
				resolve(ev);
			};
			const onReject = (err) => {
				clearTimeout(timer);
				reject(err);
			};
			this.waiters.push({
				resolve: onResolve,
				reject: onReject
			});
		});
	}
	async describe() {
		this.send({ type: "describe" });
		return this.nextEvent();
	}
	async transcribe(audioPcm, format = {
		rate: 16e3,
		width: 2,
		channels: 1
	}, language) {
		this.send({
			type: "transcribe",
			...language ? { data: { language } } : {}
		});
		this.send({
			type: "audio-start",
			data: { ...format }
		});
		this.send({
			type: "audio-chunk",
			data: { ...format },
			payload: audioPcm
		});
		this.send({ type: "audio-stop" });
		return this.nextEvent();
	}
	async synthesize(text, voice) {
		this.send({
			type: "synthesize",
			data: {
				text,
				...voice ? { voice } : {}
			}
		});
		let format = {
			rate: 24e3,
			width: 2,
			channels: 1
		};
		const chunks = [];
		let totalBytes = 0;
		for (;;) {
			const ev = await this.nextEvent();
			if (ev.type === "error") throw new Error(`Wyoming synthesize error: ${String(ev.data?.["text"] ?? "unknown")}`);
			if (ev.type === "audio-start") format = {
				rate: Number(ev.data?.["rate"] ?? 24e3),
				width: Number(ev.data?.["width"] ?? 2),
				channels: Number(ev.data?.["channels"] ?? 1)
			};
			else if (ev.type === "audio-chunk" && ev.payload) {
				totalBytes += ev.payload.length;
				if (totalBytes > this.maxResponseAudioBytes) throw new Error("Wyoming synthesize audio response exceeded maximum allowed bytes.");
				chunks.push(ev.payload);
			} else if (ev.type === "audio-stop") return {
				format,
				audioPcm: Buffer.concat(chunks)
			};
		}
	}
	async close() {
		const socket = this.socket;
		this.socket = null;
		if (!socket) return;
		if (socket.destroyed) return;
		await new Promise((resolve) => {
			socket.once("close", () => resolve());
			socket.end();
		});
	}
};
// plugins/home-assistant-mqtt/index.ts
function topicMatches(pattern, topic) {
	if (!pattern || pattern === "*") return true;
	if (pattern.endsWith("*")) return topic.startsWith(pattern.slice(0, -1));
	return pattern === topic;
}
var LocalEventBus = class {
	now;
	enabled;
	rules = /* @__PURE__ */ new Map();
	constructor(options) {
		this.enabled = options?.enabled ?? false;
		this.now = options?.now ?? (() => Date.now());
	}
	isEnabled() {
		return this.enabled;
	}
	setEnabled(on) {
		this.enabled = on;
		if (!on) for (const state of this.rules.values()) {
			if (state.timer) clearTimeout(state.timer);
			state.timer = null;
			state.pending = null;
		}
	}
	subscribe(rule) {
		this.unsubscribe(rule.id);
		this.rules.set(rule.id, {
			rule,
			timer: null,
			pending: null,
			hits: []
		});
		return () => this.unsubscribe(rule.id);
	}
	subscribeAll(id, handler, maxPerMinute = 600) {
		return this.subscribe({
			id,
			topicPattern: "*",
			maxPerMinute,
			handler
		});
	}
	unsubscribe(id) {
		const state = this.rules.get(id);
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		this.rules.delete(id);
	}
	emit(input) {
		if (!this.enabled) return false;
		const at = input.at ?? this.now();
		const baseEvent = {
			...input,
			at
		};
		let matchedAny = false;
		for (const state of this.rules.values()) {
			const { rule } = state;
			if (rule.source && rule.source !== baseEvent.source) continue;
			if (!topicMatches(rule.topicPattern, baseEvent.topic)) continue;
			matchedAny = true;
			const maxPerMin = rule.maxPerMinute ?? 60;
			const cutoff = at - 6e4;
			state.hits = state.hits.filter((t) => t > cutoff);
			if (state.hits.length >= maxPerMin) continue;
			const debounceMs = rule.debounceMs ?? 0;
			if (debounceMs <= 0) {
				state.hits.push(at);
				rule.handler({
					...baseEvent,
					coalescedCount: 1
				});
				continue;
			}
			const prevCount = state.pending?.coalescedCount ?? 0;
			state.pending = {
				...baseEvent,
				coalescedCount: prevCount + 1
			};
			if (!state.timer) {
				state.timer = setTimeout(() => {
					state.timer = null;
					const ready = state.pending;
					state.pending = null;
					if (!ready || !this.enabled) return;
					const fireAt = this.now();
					state.hits = state.hits.filter((t) => t > fireAt - 6e4);
					if (state.hits.length >= maxPerMin) return;
					state.hits.push(fireAt);
					rule.handler(ready);
				}, debounceMs);
				state.timer.unref?.();
			}
		}
		return matchedAny;
	}
	dispose() {
		for (const state of this.rules.values()) if (state.timer) clearTimeout(state.timer);
		this.rules.clear();
	}
};
function parseMqttPublishPacket(packet) {
	if (packet.length < 4) return null;
	const first = packet.readUInt8(0);
	if (first >> 4 !== 3) return null;
	const qos = first >> 1 & 3;
	if (qos > 2) return null;
	let multiplier = 1;
	let remaining = 0;
	let offset = 1;
	let encoded;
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
	return {
		topic,
		payload,
		qos
	};
}
const DOMAIN_SERVICE_RE = /^[a-z0-9_]{1,32}\.[a-z0-9_]{1,40}$/;
const ENTITY_ID_RE = /^[a-z0-9_]{1,32}\.[a-z0-9_.-]{1,64}$/;
function createHomeAssistantMqttPlugin(deps = {}) {
	const defaultHost = deps.brokerHost ?? "192.168.50.10";
	if (!isPrivateLanHost(defaultHost)) throw new Error(`Refused non-LAN Home Assistant host "${defaultHost}".`);
	const bus = deps.bus ?? new LocalEventBus({ enabled: true });
	const entities = /* @__PURE__ */ new Map();
	for (const e of deps.initialEntities ?? []) entities.set(e.entityId, { ...e });
	return {
		id: "home-assistant-mqtt",
		bus,
		wyomingBridge: deps.wyoming ? new WyomingBridgeServer({
			...deps.wyoming,
			bus
		}) : null,
		createWyomingBridge(options = {}) {
			return new WyomingBridgeServer({
				...options,
				bus
			});
		},
		ingestMqttPacket(packet, host = defaultHost) {
			if (!isPrivateLanHost(host)) throw new Error(`Refused MQTT packet from non-LAN host "${host}".`);
			const parsed = parseMqttPublishPacket(packet);
			if (!parsed) return false;
			entities.set(parsed.topic.replace(/\//g, "."), {
				entityId: parsed.topic,
				state: parsed.payload.slice(0, 120),
				lastChanged: (/* @__PURE__ */ new Date()).toISOString()
			});
			return bus.emit({
				source: "mqtt",
				topic: parsed.topic,
				payload: {
					raw: parsed.payload.slice(0, 240),
					qos: parsed.qos,
					host
				}
			});
		},
		async handleTool(toolName, args) {
			const bare = toolName.replace(/^plugin:/, "");
			const host = typeof args["host"] === "string" && args["host"].trim() ? args["host"].trim() : defaultHost;
			if (!isPrivateLanHost(host)) throw new Error(`Refused non-LAN Home Assistant host "${host}".`);
			switch (bare) {
				case "ha.list_entities": {
					const domain = typeof args["domain"] === "string" ? args["domain"].trim() : "";
					const list = [...entities.values()].filter((e) => !domain || e.entityId.startsWith(`${domain}.`));
					return {
						host,
						count: list.length,
						entities: list,
						outsideText: true
					};
				}
				case "ha.sensor_state": {
					const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
					if (!ENTITY_ID_RE.test(entityId)) throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
					return {
						host,
						entityId,
						found: entities.get(entityId) ?? null,
						outsideText: true
					};
				}
				case "ha.call_service": {
					const targetService = typeof args["service"] === "string" ? args["service"].trim() : "";
					const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
					if (!DOMAIN_SERVICE_RE.test(targetService)) throw new Error(`Invalid HA service "${targetService}" (expected domain.service).`);
					if (!ENTITY_ID_RE.test(entityId)) throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
					const parts = targetService.split(".");
					const domain = parts[0] ?? "";
					const service = parts[1] ?? "";
					if (!deps.onCallService) return {
						ok: false,
						host,
						domain,
						service,
						entityId,
						reason: "No Home Assistant connection is configured to perform the call."
					};
					return {
						ok: (await deps.onCallService(domain, service, entityId)).ok,
						host,
						domain,
						service,
						entityId
					};
				}
				default: throw new Error(`Unknown plugin tool "${toolName}".`);
			}
		}
	};
}
const HA_TIMEOUT_MS = 8e3;
/** Reads haUrl / haToken from the plugin's settings; null when either is missing. */
function homeAssistantRestSettingsFrom(settings) {
	const baseUrl = typeof settings?.["haUrl"] === "string" ? settings["haUrl"].trim() : "";
	const token = typeof settings?.["haToken"] === "string" ? settings["haToken"].trim() : "";
	if (!baseUrl || !token) return null;
	return {
		baseUrl: baseUrl.replace(/\/+$/, ""),
		token
	};
}
async function haRequest(rest, method, path, body) {
	const res = await fetch(`${rest.baseUrl}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${rest.token}`,
			"content-type": "application/json"
		},
		...body ? { body: JSON.stringify(body) } : {},
		redirect: "error",
		signal: AbortSignal.timeout(HA_TIMEOUT_MS)
	});
	const text = await res.text();
	let json;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	return {
		status: res.status,
		json
	};
}
function haEntityFrom(raw) {
	if (!raw || typeof raw !== "object") return null;
	const r = raw;
	if (typeof r["entity_id"] !== "string") return null;
	return {
		entityId: r["entity_id"],
		state: typeof r["state"] === "string" ? r["state"].slice(0, 120) : String(r["state"] ?? ""),
		lastChanged: typeof r["last_changed"] === "string" ? r["last_changed"] : ""
	};
}
/**
* The three Home Assistant tools over its REST API (GET /api/states, GET /api/states/<id>,
* POST /api/services/<domain>/<service>). The host is the configured one only: the `host`
* argument the model passes is ignored, so a token is never sent anywhere else.
*/
async function handleHomeAssistantRestTool(rest, toolName, args) {
	const bare = toolName.replace(/^plugin:/, "");
	let host;
	try {
		host = new URL(rest.baseUrl).hostname.replace(/^\[|\]$/g, "");
	} catch {
		return {
			ok: false,
			reason: `Home Assistant URL "${rest.baseUrl}" is not a valid URL.`
		};
	}
	if (!isPrivateLanHost(host)) return {
		ok: false,
		reason: `Refused non-LAN Home Assistant host "${host}".`
	};
	const failed = (status) => ({
		ok: false,
		host,
		reason: status === 401 || status === 403 ? "Home Assistant refused the token." : `Home Assistant answered HTTP ${status}.`
	});
	switch (bare) {
		case "ha.list_entities": {
			const domain = typeof args["domain"] === "string" ? args["domain"].trim() : "";
			const res = await haRequest(rest, "GET", "/api/states");
			if (res.status !== 200 || !Array.isArray(res.json)) return failed(res.status);
			const list = res.json.map(haEntityFrom).filter((e) => e !== null).filter((e) => !domain || e.entityId.startsWith(`${domain}.`));
			return {
				ok: true,
				host,
				count: list.length,
				entities: list.slice(0, 200),
				outsideText: true
			};
		}
		case "ha.sensor_state": {
			const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
			if (!ENTITY_ID_RE.test(entityId)) throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
			const res = await haRequest(rest, "GET", `/api/states/${encodeURIComponent(entityId)}`);
			if (res.status === 404) return {
				ok: true,
				host,
				entityId,
				found: null,
				outsideText: true
			};
			if (res.status !== 200) return failed(res.status);
			return {
				ok: true,
				host,
				entityId,
				found: haEntityFrom(res.json),
				outsideText: true
			};
		}
		case "ha.call_service": {
			const targetService = typeof args["service"] === "string" ? args["service"].trim() : "";
			const entityId = typeof args["entityId"] === "string" ? args["entityId"].trim() : "";
			if (!DOMAIN_SERVICE_RE.test(targetService)) throw new Error(`Invalid HA service "${targetService}" (expected domain.service).`);
			if (!ENTITY_ID_RE.test(entityId)) throw new Error(`Invalid Home Assistant entityId "${entityId}".`);
			const [domain = "", service = ""] = targetService.split(".");
			const res = await haRequest(rest, "POST", `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, { entity_id: entityId });
			if (res.status !== 200) return {
				...failed(res.status),
				domain,
				service,
				entityId
			};
			const changed = Array.isArray(res.json) ? res.json.length : 0;
			return {
				ok: true,
				host,
				domain,
				service,
				entityId,
				changedStates: changed
			};
		}
		default: throw new Error(`Unknown plugin tool "${toolName}".`);
	}
}
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:ha.list_entities";
	if (typeof args["host"] === "string" && args["host"].trim() && !isPrivateLanHost(args["host"])) throw new Error(`Refused non-LAN Home Assistant host "${args["host"].trim()}".`);
	const rest = homeAssistantRestSettingsFrom(context.settings);
	if (!rest) return {
		ok: false,
		reason: "Home Assistant is not configured for this plugin (set haUrl and haToken in its settings, and add haUrl to its destinations)."
	};
	try {
		return await handleHomeAssistantRestTool(rest, rawAction, args);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		if (/^Invalid |^Unknown plugin tool/.test(reason)) throw err;
		return {
			ok: false,
			reason: `Could not reach Home Assistant: ${reason}`
		};
	}
}
export { WYOMING_PROTOCOL_VERSION, WyomingBridgeServer, WyomingFrameParser, WyomingTcpClient, createHomeAssistantMqttPlugin, execute as default, execute, encodeWyomingEvent, handleHomeAssistantRestTool, homeAssistantRestSettingsFrom };
