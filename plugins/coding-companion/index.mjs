import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// plugins/coding-companion/index.ts
/**
* Optional Coding Companion Creator Plugin Pack (defaultEnabled: false).
*
* Provides read-only git diff summarization, live IDE diagnostics and cursor symbol
* inspection via Astra's authenticated loopback IDE Bridge, plus an approval-gated
* workspace-contained test runner.
*/
function safePercentDecode(raw, maxPasses = 64) {
	let cur = raw;
	for (let pass = 0; pass < maxPasses; pass += 1) {
		const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
			try {
				return decodeURIComponent(seq);
			} catch {
				return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
					try {
						return decodeURIComponent(one);
					} catch {
						return one;
					}
				});
			}
		});
		if (next === cur) break;
		cur = next;
	}
	return cur;
}
const FILE_URI_PREFIX_RE = /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;
function decodeFileUriInput(raw) {
	let candidate = raw.trim();
	if (!FILE_URI_PREFIX_RE.test(candidate)) {
		if (!/^file%3a/i.test(candidate)) return raw;
		candidate = safePercentDecode(candidate);
		if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
	}
	let decodedPath;
	const afterScheme = candidate.slice(5);
	if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
	else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
	else try {
		decodedPath = fileURLToPath(candidate);
	} catch {
		try {
			const parsed = new URL(candidate);
			if (safePercentDecode(parsed.hostname || "") === "~") decodedPath = `~${parsed.pathname === "/" && !/\/$/.test(candidate) ? "" : parsed.pathname}`;
			else decodedPath = parsed.pathname || candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
		} catch {
			decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
		}
	}
	let decoded = safePercentDecode(decodedPath);
	const slashNorm = decoded.replace(/\\/g, "/");
	if (/^\/+~(?:\/|$)/.test(slashNorm)) decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
	else if (/^~(?:\/|$)/.test(slashNorm)) decoded = slashNorm;
	else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
	return decoded;
}
function resolveCanonicalSync(inputPath) {
	const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
	if (!isAbsolute(clean)) return {
		path: clean,
		loop: false
	};
	let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
	let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
	const buildPath = (segs) => segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;
	const queue = clean.slice(currentRoot.length).split(/\/+/).filter((s) => s.length > 0 && s !== ".");
	let dotDotCount = 0;
	for (const s of queue) if (s === "..") dotDotCount += 1;
	const resolvedSegs = [];
	let missingDepth = 0;
	let hops = 0;
	while (queue.length > 0) {
		const seg = queue.shift();
		if (seg === void 0 || seg === ".") continue;
		if (seg === "..") {
			dotDotCount -= 1;
			if (missingDepth > 0) missingDepth -= 1;
			if (resolvedSegs.length > 0) resolvedSegs.pop();
			continue;
		}
		if (missingDepth > 0) {
			if (dotDotCount === 0) {
				resolvedSegs.push(seg, ...queue);
				break;
			}
			resolvedSegs.push(seg);
			missingDepth += 1;
			continue;
		}
		resolvedSegs.push(seg);
		const candidate = buildPath(resolvedSegs);
		let st;
		try {
			st = lstatSync(candidate);
		} catch (err) {
			const code = err?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				missingDepth = 1;
				if (dotDotCount === 0 && queue.length > 0) {
					resolvedSegs.push(...queue);
					break;
				}
			}
			continue;
		}
		if (st.isSymbolicLink()) {
			hops += 1;
			if (hops > 64) return {
				path: candidate,
				loop: true
			};
			let rawTarget;
			try {
				rawTarget = readlinkSync(candidate);
			} catch {
				return {
					path: candidate,
					loop: true
				};
			}
			let targetNorm = rawTarget.replace(/\\/g, "/");
			if (/^\/\/\?\/UNC\//i.test(targetNorm)) targetNorm = `//${targetNorm.slice(8)}`;
			else if (/^\/\/[?.]\//.test(targetNorm)) targetNorm = targetNorm.slice(4);
			const targetRoot = parse(targetNorm).root;
			if (targetRoot) {
				currentRoot = targetRoot.replace(/\\/g, "/");
				currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
				resolvedSegs.length = 0;
				missingDepth = 0;
				const targetSegs = targetNorm.slice(targetRoot.length).split(/\/+/).filter((s) => s.length > 0 && s !== ".");
				for (const ts of targetSegs) if (ts === "..") dotDotCount += 1;
				queue.unshift(...targetSegs);
			} else if (targetNorm.startsWith("/")) {
				resolvedSegs.length = 0;
				missingDepth = 0;
				const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
				for (const ts of targetSegs) if (ts === "..") dotDotCount += 1;
				queue.unshift(...targetSegs);
			} else {
				resolvedSegs.pop();
				missingDepth = 0;
				const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
				for (const ts of targetSegs) if (ts === "..") dotDotCount += 1;
				queue.unshift(...targetSegs);
			}
		}
	}
	return {
		path: buildPath(resolvedSegs),
		loop: false
	};
}
function canonicalSync(path) {
	return resolveCanonicalSync(path).path;
}
function normalizeComparePath(path) {
	const canon = canonicalSync(path).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
	return process.platform === "win32" ? canon.toLowerCase() : canon;
}
function isInside(path, folder) {
	const p = normalizeComparePath(path);
	const f = normalizeComparePath(folder);
	return p === f || p.startsWith(f.endsWith("/") ? f : `${f}/`);
}
/** Why tests cannot run without a configured/connected IDE Bridge. */
const RUN_TESTS_UNAVAILABLE = "IDE Bridge is not configured for this plugin (set ideBridgeUrl and ideBridgeToken in its settings and allow its loopback address), so it cannot execute workspace tests.";
/** Why diagnostics cannot be read without a connected IDE Bridge. */
const DIAGNOSTICS_UNAVAILABLE = "IDE Bridge is not configured or no editor is connected, so this plugin has no live diagnostics to report.";
/** Why cursor context cannot be read without a connected IDE Bridge. */
const CURSOR_CONTEXT_UNAVAILABLE = "IDE Bridge is not configured or no editor is connected, so this plugin has no active cursor symbol to report.";
const ALLOWED_TEST_COMMAND_PREFIXES = [
	"npm test",
	"npm run test",
	"pnpm test",
	"yarn test",
	"vitest",
	"npx vitest",
	"jest",
	"npx jest",
	"node --test",
	"pytest",
	"cargo test",
	"go test",
	"dotnet test"
];
function hasForbiddenCommandChars(cmd) {
	for (let i = 0; i < cmd.length; i += 1) {
		const code = cmd.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return /[;&|`$<>(){}\\]/.test(cmd);
}
function isAllowedTestCommand(cmd) {
	if (!cmd || cmd.length > 200 || hasForbiddenCommandChars(cmd) || /['"]/.test(cmd)) return false;
	return ALLOWED_TEST_COMMAND_PREFIXES.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `));
}
function isInsideRealWorkspace(targetPath, workspaceDir) {
	const cleanTarget = decodeFileUriInput(targetPath);
	const wsResolved = resolve(workspaceDir);
	if (!isInside(resolve(wsResolved, cleanTarget), wsResolved)) return false;
	const wsRealRes = resolveCanonicalSync(wsResolved);
	if (wsRealRes.loop) return false;
	const targetRealRes = resolveCanonicalSync(isAbsolute(cleanTarget) ? cleanTarget : join(wsResolved, cleanTarget));
	if (targetRealRes.loop) return false;
	return isInside(targetRealRes.path, wsRealRes.path);
}
function summarizeGitDiffStat(diffText) {
	let filesChanged = 0;
	let insertions = 0;
	let deletions = 0;
	for (const line of diffText.split(/\r?\n/)) if (line.startsWith("diff --git ")) filesChanged += 1;
	else if (line.startsWith("+") && !line.startsWith("+++")) insertions += 1;
	else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
	return {
		filesChanged,
		insertions,
		deletions
	};
}
function isLoopbackUrl(rawUrl) {
	try {
		const url = new URL(rawUrl);
		if (url.protocol !== "http:") return false;
		if (url.username || url.password) return false;
		const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "::1";
	} catch {
		return false;
	}
}
/**
* Reads ideBridgeUrl / ideBridgeToken strictly from plugin settings (never from tool args).
* Falls back to `ASTRA_IDE_BRIDGE_STATE` only when explicitly set in host environment.
*/
function ideBridgeSettingsFrom(settings) {
	const baseUrl = typeof settings?.["ideBridgeUrl"] === "string" ? settings["ideBridgeUrl"].trim() : "";
	const token = typeof settings?.["ideBridgeToken"] === "string" ? settings["ideBridgeToken"].trim() : "";
	if (baseUrl && token) {
		if (!isLoopbackUrl(baseUrl)) return null;
		return {
			baseUrl: baseUrl.replace(/\/+$/, ""),
			token
		};
	}
	const statePath = process.env["ASTRA_IDE_BRIDGE_STATE"]?.trim();
	if (!baseUrl && !token && statePath) try {
		const parsed = JSON.parse(readFileSync(statePath, "utf8"));
		const port = parsed["port"];
		const fileToken = parsed["token"];
		if (typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 && typeof fileToken === "string" && fileToken.trim().length >= 16) return {
			baseUrl: `http://127.0.0.1:${port}`,
			token: fileToken.trim()
		};
	} catch {
		return null;
	}
	return null;
}
const BRIDGE_QUERY_TIMEOUT_MS = 1e4;
const BRIDGE_TEST_TIMEOUT_MS = 65e3;
async function bridgePost(conn, path, body, timeoutMs = BRIDGE_QUERY_TIMEOUT_MS) {
	const res = await fetch(`${conn.baseUrl}${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${conn.token}`,
			"content-type": "application/json"
		},
		body: JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs)
	});
	const text = await res.text();
	let json = null;
	try {
		const parsed = text ? JSON.parse(text) : null;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed;
	} catch {
		json = null;
	}
	return {
		status: res.status,
		json
	};
}
function createCodingCompanionPlugin(deps) {
	return {
		id: "coding-companion",
		async handleTool(toolName, args) {
			switch (toolName.replace(/^plugin:/, "")) {
				case "code.git_diff_summary": {
					const diff = await deps.readGitDiff();
					if (!diff.trim()) return {
						ok: false,
						reason: "No diff was given. This plugin cannot run git; pass the diff text as `diff`."
					};
					return {
						ok: true,
						...summarizeGitDiffStat(diff),
						outsideText: true
					};
				}
				case "code.diagnostics": {
					if (!isInsideRealWorkspace(typeof args["path"] === "string" ? args["path"] : deps.workspace, deps.workspace)) throw new Error("Refused diagnostic inspection outside the workspace.");
					const severity = typeof args["severity"] === "string" ? args["severity"].trim() : void 0;
					const fileArg = typeof args["path"] === "string" && args["path"].trim() ? args["path"].trim() : void 0;
					const rawItems = await deps.readDiagnostics({
						...fileArg ? { file: fileArg } : {},
						...severity ? { severity } : {}
					});
					if (rawItems === null) return {
						ok: false,
						reason: DIAGNOSTICS_UNAVAILABLE
					};
					const items = rawItems.filter((d) => isInsideRealWorkspace(d.file, deps.workspace));
					const errors = items.filter((d) => d.severity === "error").length;
					const warnings = items.filter((d) => d.severity === "warning").length;
					const info = items.filter((d) => d.severity === "info").length;
					const hints = items.filter((d) => d.severity === "hint").length;
					return {
						ok: true,
						total: items.length,
						errors,
						warnings,
						info,
						hints,
						items: items.slice(0, 50),
						outsideText: true
					};
				}
				case "code.cursor_symbol": {
					if (!deps.readCursorContext) return {
						ok: false,
						reason: CURSOR_CONTEXT_UNAVAILABLE
					};
					const res = await deps.readCursorContext();
					if (res === null) return {
						ok: false,
						reason: CURSOR_CONTEXT_UNAVAILABLE
					};
					if (!res.ok) return {
						ok: false,
						reason: res.reason
					};
					if (!res.cursor) return {
						ok: true,
						cursor: null,
						symbol: null,
						reason: res.reason ?? "No active text editor is open in the connected IDE.",
						outsideText: true
					};
					if (!isInsideRealWorkspace(res.cursor.file, deps.workspace)) throw new Error("Refused cursor inspection outside the workspace.");
					const safeDefs = res.cursor.definitions?.filter((d) => isInsideRealWorkspace(d.file, deps.workspace));
					const cursor = {
						...res.cursor,
						...safeDefs ? { definitions: safeDefs } : {}
					};
					return {
						ok: true,
						cursor,
						file: cursor.file,
						languageId: cursor.languageId,
						line: cursor.line,
						column: cursor.column,
						lineText: cursor.lineText,
						selection: cursor.selection,
						...cursor.word ? { word: cursor.word } : {},
						symbol: cursor.symbol,
						...cursor.enclosingSymbol !== void 0 ? { enclosingSymbol: cursor.enclosingSymbol } : {},
						...cursor.hover ? { hover: cursor.hover } : {},
						...cursor.definitions ? { definitions: cursor.definitions } : {},
						outsideText: true
					};
				}
				case "code.run_tests": {
					const explicitCmd = typeof args["command"] === "string" && args["command"].trim() ? args["command"].trim() : "";
					const cmd = explicitCmd || "npm test";
					if (!isAllowedTestCommand(cmd)) throw new Error("Refused disallowed test runner command or shell metacharacters.");
					let target;
					if (typeof args["target"] === "string" && args["target"].trim()) {
						const rawTarget = args["target"].trim();
						if (rawTarget.startsWith("-") || rawTarget.length > 260 || hasForbiddenCommandChars(rawTarget) || !isInsideRealWorkspace(rawTarget, deps.workspace)) throw new Error("Refused test target outside the workspace or with unsafe characters.");
						target = rawTarget;
					}
					let filter;
					if (typeof args["filter"] === "string" && args["filter"].trim()) {
						const rawFilter = args["filter"].trim();
						if (rawFilter.startsWith("-") || rawFilter.length > 200 || hasForbiddenCommandChars(rawFilter) || /['"]/.test(rawFilter) || isAbsolute(rawFilter) || /(?:^|[/\\])\.\.(?:$|[/\\])/.test(rawFilter)) throw new Error("Refused unsafe test filter.");
						filter = rawFilter;
					}
					const timeoutMs = typeof args["timeoutMs"] === "number" && Number.isFinite(args["timeoutMs"]) ? Math.max(1e3, Math.min(18e4, Math.round(args["timeoutMs"]))) : void 0;
					const result = await deps.runTests(explicitCmd || cmd, {
						...target ? { target } : {},
						...filter ? { filter } : {},
						...timeoutMs !== void 0 ? { timeoutMs } : {}
					});
					if (result === null) return {
						ok: false,
						command: cmd,
						reason: RUN_TESTS_UNAVAILABLE
					};
					return {
						ok: result.ok !== void 0 ? result.ok && result.exitCode === 0 && (result.failed ?? 0) === 0 : result.exitCode === 0,
						exitCode: result.exitCode,
						summary: result.summary,
						...result.runner !== void 0 ? { runner: result.runner } : {},
						...result.passed !== void 0 ? { passed: result.passed } : {},
						...result.failed !== void 0 ? { failed: result.failed } : {},
						...result.skipped !== void 0 ? { skipped: result.skipped } : {},
						...result.durationMs !== void 0 ? { durationMs: result.durationMs } : {},
						...result.failures !== void 0 ? { failures: result.failures } : {},
						...result.output !== void 0 ? { output: result.output } : {},
						...result.via !== void 0 ? { via: result.via } : {},
						...result.timedOut ? { timedOut: true } : {},
						outsideText: true
					};
				}
				default: throw new Error(`Unsupported coding companion tool "${toolName}".`);
			}
		}
	};
}
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:code.git_diff_summary";
	const workspace = typeof context.workspaceDir === "string" && context.workspaceDir.trim() ? context.workspaceDir.trim() : process.cwd();
	const bridge = ideBridgeSettingsFrom(context.settings);
	let bridgeError = null;
	const out = await createCodingCompanionPlugin({
		workspace,
		readGitDiff: async () => typeof args["diff"] === "string" ? args["diff"] : "",
		readDiagnostics: async (opts) => {
			if (!bridge) return null;
			try {
				const res = await bridgePost(bridge, "/v1/diagnostics", {
					workspace,
					...opts?.file ? { file: opts.file } : {},
					...opts?.severity ? { severity: opts.severity } : {}
				});
				if (res.status === 401 || res.status === 403) {
					bridgeError = res.status === 401 ? "IDE Bridge refused the token." : String(res.json?.["error"] ?? "IDE Bridge refused the request.");
					return null;
				}
				if (res.status !== 200 || !res.json || res.json["ok"] !== true) {
					bridgeError = String(res.json?.["reason"] ?? res.json?.["error"] ?? `IDE Bridge answered HTTP ${res.status}.`);
					return null;
				}
				return (Array.isArray(res.json["diagnostics"]) ? res.json["diagnostics"] : []).filter((item) => typeof item === "object" && item !== null && typeof item["file"] === "string" && typeof item["message"] === "string");
			} catch (err) {
				bridgeError = `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`;
				return null;
			}
		},
		readCursorContext: async () => {
			if (!bridge) return null;
			try {
				const res = await bridgePost(bridge, "/v1/cursor", {
					workspace,
					includeHover: true,
					includeDefinitions: true
				});
				if (res.status === 401) return {
					ok: false,
					reason: "IDE Bridge refused the token."
				};
				if (res.status === 403) return {
					ok: false,
					reason: String(res.json?.["error"] ?? "IDE Bridge refused cursor inspection.")
				};
				if (res.status !== 200 || !res.json) return {
					ok: false,
					reason: `IDE Bridge answered HTTP ${res.status}.`
				};
				if (res.json["ok"] !== true) return {
					ok: false,
					reason: String(res.json["reason"] ?? res.json["error"] ?? "IDE Bridge is not configured or no editor is connected, so this plugin has no active cursor symbol to report.")
				};
				return {
					ok: true,
					cursor: res.json["cursor"] ?? null,
					...typeof res.json["reason"] === "string" ? { reason: res.json["reason"] } : {}
				};
			} catch (err) {
				return {
					ok: false,
					reason: `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`
				};
			}
		},
		runTests: async (cmd, opts) => {
			if (!bridge) return null;
			const explicitCommand = typeof args["command"] === "string" && args["command"].trim() ? cmd : void 0;
			try {
				const reqTimeout = (opts?.timeoutMs ?? 6e4) + 5e3;
				const res = await bridgePost(bridge, "/v1/run-tests", {
					workspace,
					...explicitCommand ? { command: explicitCommand } : {},
					...opts?.target ? { target: opts.target } : {},
					...opts?.filter ? { filter: opts.filter } : {},
					...opts?.timeoutMs !== void 0 ? { timeoutMs: opts.timeoutMs } : {}
				}, Math.max(BRIDGE_TEST_TIMEOUT_MS, reqTimeout));
				if (res.status === 401 || res.status === 403) {
					bridgeError = res.status === 401 ? "IDE Bridge refused the token." : String(res.json?.["error"] ?? "IDE Bridge refused test execution.");
					return null;
				}
				if (res.status !== 200 || !res.json) {
					bridgeError = String(res.json?.["error"] ?? res.json?.["reason"] ?? `IDE Bridge answered HTTP ${res.status}.`);
					return null;
				}
				const j = res.json;
				const exitCode = typeof j["exitCode"] === "number" ? j["exitCode"] : -1;
				return {
					ok: j["ok"] === true,
					exitCode,
					summary: typeof j["summary"] === "string" ? j["summary"] : `exit ${exitCode}`,
					...typeof j["runner"] === "string" ? { runner: j["runner"] } : {},
					...typeof j["passed"] === "number" ? { passed: j["passed"] } : {},
					...typeof j["failed"] === "number" ? { failed: j["failed"] } : {},
					...typeof j["skipped"] === "number" ? { skipped: j["skipped"] } : {},
					...typeof j["durationMs"] === "number" ? { durationMs: j["durationMs"] } : {},
					...Array.isArray(j["failures"]) ? { failures: j["failures"] } : {},
					...typeof j["output"] === "string" ? { output: j["output"] } : {},
					...j["via"] === "ide" || j["via"] === "direct" ? { via: j["via"] } : {},
					...j["timedOut"] === true ? { timedOut: true } : {}
				};
			} catch (err) {
				bridgeError = `Could not reach IDE Bridge: ${err instanceof Error ? err.message : String(err)}`;
				return null;
			}
		}
	}).handleTool(rawAction, args);
	if (out["ok"] === false && bridgeError) return {
		...out,
		reason: bridgeError
	};
	return out;
}
export { CURSOR_CONTEXT_UNAVAILABLE, DIAGNOSTICS_UNAVAILABLE, RUN_TESTS_UNAVAILABLE, createCodingCompanionPlugin, execute as default, execute, ideBridgeSettingsFrom, summarizeGitDiffStat };
