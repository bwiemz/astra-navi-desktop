import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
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
function hasControlChars(text) {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
}
function hasForbiddenCommandChars(cmd) {
	if (hasControlChars(cmd)) return true;
	return /[;&|`$<>(){}\\]/.test(cmd);
}
function hasLeadingDashSegment(rel) {
	if (rel.startsWith("-")) return true;
	return rel.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"));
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
/**
* Validates and canonicalizes a workspace-relative test target, always returning a `./`-prefixed
* relative path (or `./...` / `./<dir>/...` for Go when `allowGoEllipsis` is enabled).
* Rejects empty, `.`, `..`, workspace escapes, control/forbidden chars, percent-encoded dashes,
* and any target whose raw, lexical-relative, or canonical-relative path starts with `-`.
*/
function sanitizeWorkspaceTestTarget(rawTarget, workspaceDir, options = {}) {
	if (rawTarget.includes("\0") || hasControlChars(rawTarget)) throw new Error("Refused test target with control characters.");
	const trimmed = rawTarget.trim();
	if (!trimmed || trimmed.length > 260 || hasForbiddenCommandChars(trimmed) || /['"]/.test(trimmed)) throw new Error("Refused test target outside the workspace or with unsafe characters.");
	const pctDecoded = safePercentDecode(trimmed);
	if (pctDecoded !== trimmed) {
		const pctSlash = pctDecoded.replace(/\\/g, "/");
		if (pctDecoded.includes("\0") || hasControlChars(pctDecoded) || hasForbiddenCommandChars(pctDecoded) || /['"]/.test(pctDecoded) || pctSlash.startsWith("-") || pctSlash.replace(/^(?:\.\/)+/, "").startsWith("-") || /(?:^|\/)(?:\.\.|-)/.test(pctSlash)) throw new Error("Refused unsafe percent-encoded test target.");
	}
	const decoded = decodeFileUriInput(trimmed).trim();
	if (!decoded || decoded.includes("\0") || hasControlChars(decoded) || hasForbiddenCommandChars(decoded) || /['"]/.test(decoded)) throw new Error("Refused test target outside the workspace or with unsafe characters.");
	let goEllipsis = false;
	let candidate = decoded;
	if (options.allowGoEllipsis && (decoded === "./..." || decoded.endsWith("/..."))) {
		if (decoded === "./...") return "./...";
		goEllipsis = true;
		candidate = decoded.slice(0, -4);
		if (!candidate || candidate === ".") return "./...";
	}
	const slashCandidate = candidate.replace(/\\/g, "/");
	if (slashCandidate === "." || slashCandidate === ".." || slashCandidate.startsWith("-") || slashCandidate.replace(/^(?:\.\/)+/, "").startsWith("-")) throw new Error("Refused unsafe or leading-dash test target.");
	if (!isInsideRealWorkspace(candidate, workspaceDir)) throw new Error("Refused test target outside the workspace or with unsafe characters.");
	const wsResolved = resolve(decodeFileUriInput(workspaceDir));
	const wsCanon = resolveCanonicalSync(wsResolved);
	if (wsCanon.loop) throw new Error("Refused workspace path with a symbolic link loop.");
	const targetResolved = resolve(wsResolved, candidate);
	const targetCanon = resolveCanonicalSync(isAbsolute(candidate) ? candidate : join(wsResolved, candidate));
	if (targetCanon.loop) throw new Error("Refused test target with a symbolic link loop.");
	const lexRel = relative(wsResolved, targetResolved).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/(?<!\/)\/+$/, "");
	const canonRel = relative(wsCanon.path, targetCanon.path).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/(?<!\/)\/+$/, "");
	for (const rel of [lexRel, canonRel]) if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || rel.includes("\0") || hasControlChars(rel) || hasForbiddenCommandChars(rel) || /['"]/.test(rel) || options.forbidWhitespace && /\s/.test(rel) || hasLeadingDashSegment(rel)) throw new Error("Refused unsafe or leading-dash test target.");
	return goEllipsis ? `./${canonRel}/...` : `./${canonRel}`;
}
const RUNNER_ARG_POLICIES = {
	npm: {
		exactFlags: /* @__PURE__ */ new Set([
			"--silent",
			"-s",
			"--verbose"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(),
		positionalKind: "path"
	},
	pnpm: {
		exactFlags: /* @__PURE__ */ new Set([
			"--silent",
			"-s",
			"--verbose"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(),
		positionalKind: "path"
	},
	yarn: {
		exactFlags: /* @__PURE__ */ new Set([
			"--silent",
			"-s",
			"--verbose"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(),
		positionalKind: "path"
	},
	vitest: {
		exactFlags: /* @__PURE__ */ new Set([
			"--bail",
			"--silent",
			"--verbose",
			"--no-color",
			"--passWithNoTests",
			"--run"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["-t", "--testNamePattern"]),
		subcommands: /* @__PURE__ */ new Set(["run"]),
		positionalKind: "path"
	},
	jest: {
		exactFlags: /* @__PURE__ */ new Set([
			"--bail",
			"--silent",
			"--verbose",
			"--no-color",
			"--passWithNoTests",
			"--runInBand",
			"--ci"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["-t", "--testNamePattern"]),
		positionalKind: "path"
	},
	"node-test": {
		exactFlags: /* @__PURE__ */ new Set(["--test-only", "--test-force-exit"]),
		filterValueFlags: /* @__PURE__ */ new Set(["--test-name-pattern"]),
		positionalKind: "path"
	},
	pytest: {
		exactFlags: /* @__PURE__ */ new Set([
			"-v",
			"--verbose",
			"-q",
			"--quiet",
			"-x",
			"--exitfirst",
			"-s",
			"--no-header",
			"--tb=short",
			"--tb=line",
			"--tb=no"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["-k"]),
		positionalKind: "path"
	},
	cargo: {
		exactFlags: /* @__PURE__ */ new Set([
			"--",
			"--nocapture",
			"--no-fail-fast",
			"--quiet",
			"-q",
			"--verbose",
			"-v",
			"--lib",
			"--bins",
			"--tests",
			"--doc",
			"--all-targets",
			"--workspace"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["-p", "--package"]),
		positionalKind: "filter"
	},
	go: {
		exactFlags: /* @__PURE__ */ new Set([
			"-v",
			"-race",
			"-count=1",
			"-failfast",
			"-short"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["-run"]),
		positionalKind: "path",
		allowGoEllipsis: true
	},
	dotnet: {
		exactFlags: /* @__PURE__ */ new Set([
			"--no-build",
			"--no-restore",
			"--nologo",
			"--blame"
		]),
		filterValueFlags: /* @__PURE__ */ new Set(["--filter"]),
		positionalKind: "path"
	}
};
function assertSafeFilterToken(value) {
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 200 || trimmed.startsWith("-") || hasForbiddenCommandChars(trimmed) || /['"]/.test(trimmed) || isAbsolute(trimmed) || /(?:^|[/\\])\.\.(?:$|[/\\])/.test(trimmed)) throw new Error("Refused unsafe test filter.");
	return trimmed;
}
function sanitizeAllowedTestCommand(cmd, workspaceDir) {
	if (!isAllowedTestCommand(cmd)) throw new Error("Refused disallowed test runner command or shell metacharacters.");
	const tokens = cmd.split(/\s+/).filter(Boolean);
	const head = tokens[0] ?? "";
	const second = tokens[1] ?? "";
	let runner;
	let baseLen;
	if (head === "npm" && second === "run" && tokens[2] === "test") {
		runner = "npm";
		baseLen = 3;
	} else if (head === "npm" && second === "test") {
		runner = "npm";
		baseLen = 2;
	} else if ((head === "pnpm" || head === "yarn") && second === "test") {
		runner = head;
		baseLen = 2;
	} else if (head === "vitest") {
		runner = "vitest";
		baseLen = 1;
	} else if (head === "npx" && second === "vitest") {
		runner = "vitest";
		baseLen = 2;
	} else if (head === "jest") {
		runner = "jest";
		baseLen = 1;
	} else if (head === "npx" && second === "jest") {
		runner = "jest";
		baseLen = 2;
	} else if (head === "node" && second === "--test") {
		runner = "node-test";
		baseLen = 2;
	} else if (head === "pytest") {
		runner = "pytest";
		baseLen = 1;
	} else if (head === "cargo" && second === "test") {
		runner = "cargo";
		baseLen = 2;
	} else if (head === "go" && second === "test") {
		runner = "go";
		baseLen = 2;
	} else if (head === "dotnet" && second === "test") {
		runner = "dotnet";
		baseLen = 2;
	} else throw new Error("Refused disallowed test runner command or shell metacharacters.");
	const policy = RUNNER_ARG_POLICIES[runner];
	if (!policy) throw new Error("Refused disallowed test runner command.");
	const baseTokens = tokens.slice(0, baseLen);
	const extra = tokens.slice(baseLen);
	const outExtra = [];
	for (let i = 0; i < extra.length; i += 1) {
		const arg = extra[i] ?? "";
		if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) throw new Error("Refused unsafe test runner argument.");
		if (i === 0 && policy.subcommands?.has(arg)) {
			outExtra.push(arg);
			continue;
		}
		if (arg.startsWith("-")) {
			if (policy.exactFlags.has(arg)) {
				outExtra.push(arg);
				continue;
			}
			const eqIdx = arg.indexOf("=");
			if (eqIdx > 0) {
				const flag = arg.slice(0, eqIdx);
				const val = arg.slice(eqIdx + 1);
				if (!policy.filterValueFlags.has(flag)) throw new Error(`Refused disallowed test runner flag "${flag}".`);
				outExtra.push(`${flag}=${assertSafeFilterToken(val)}`);
				continue;
			}
			if (policy.filterValueFlags.has(arg)) {
				const next = extra[i + 1];
				if (next === void 0) throw new Error(`Missing value for test runner flag "${arg}".`);
				outExtra.push(arg, assertSafeFilterToken(next));
				i += 1;
				continue;
			}
			throw new Error(`Refused disallowed test runner flag "${arg}".`);
		}
		if (policy.positionalKind === "filter") {
			if (arg.includes("/") || arg.includes("\\")) throw new Error("Refused path-like filter argument.");
			outExtra.push(assertSafeFilterToken(arg));
		} else {
			const sanitizedTarget = sanitizeWorkspaceTestTarget(arg, workspaceDir, {
				forbidWhitespace: true,
				...policy.allowGoEllipsis ? { allowGoEllipsis: true } : {}
			});
			if (/\s/.test(sanitizedTarget)) throw new Error("Refused test target with whitespace in command argument.");
			outExtra.push(sanitizedTarget);
		}
	}
	const finalTokens = [...baseTokens, ...outExtra];
	if (finalTokens.some((tok) => /\s/.test(tok))) throw new Error("Refused serialized test runner token containing whitespace.");
	return finalTokens.join(" ");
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
function isStrictIdeBridgeUrl(rawUrl) {
	const trimmed = rawUrl.trim();
	if (!/^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i.test(trimmed)) return false;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "http:") return false;
		if (url.username || url.password || url.search || url.hash) return false;
		if (url.hostname !== "127.0.0.1") return false;
		const port = Number(url.port);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
		return url.pathname === "" || url.pathname === "/";
	} catch {
		return false;
	}
}
/**
* Reads ideBridgeUrl / ideBridgeToken strictly from plugin settings (never from tool args).
* Only permits `http://127.0.0.1:<port>` (rejects `localhost`, `::1`, `0.0.0.0`, non-http).
* Falls back to `ASTRA_IDE_BRIDGE_STATE` only when explicitly set in host environment.
*/
function ideBridgeSettingsFrom(settings) {
	const baseUrl = typeof settings?.["ideBridgeUrl"] === "string" ? settings["ideBridgeUrl"].trim() : "";
	const token = typeof settings?.["ideBridgeToken"] === "string" ? settings["ideBridgeToken"].trim() : "";
	if (baseUrl && token) {
		if (!isStrictIdeBridgeUrl(baseUrl)) return null;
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
const MIN_TEST_TIMEOUT_MS = 1e3;
const DEFAULT_TEST_TIMEOUT_MS = 2e4;
const MAX_TEST_TIMEOUT_MS = 25e3;
const MAX_BRIDGE_TEST_FETCH_TIMEOUT_MS = 28e3;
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
					if (typeof args["command"] === "string" && hasControlChars(args["command"])) throw new Error("Refused disallowed test runner command or shell metacharacters.");
					const sanitizedCmd = sanitizeAllowedTestCommand((typeof args["command"] === "string" && args["command"].trim() ? args["command"].trim() : "") || "npm test", deps.workspace);
					const isGoCmd = sanitizedCmd === "go test" || sanitizedCmd.startsWith("go test ");
					let target;
					if (typeof args["target"] === "string" && (args["target"].trim() || hasControlChars(args["target"]))) target = sanitizeWorkspaceTestTarget(args["target"], deps.workspace, { ...isGoCmd ? { allowGoEllipsis: true } : {} });
					let filter;
					if (typeof args["filter"] === "string" && (args["filter"].trim() || hasControlChars(args["filter"]))) {
						if (hasControlChars(args["filter"])) throw new Error("Refused unsafe test filter.");
						filter = assertSafeFilterToken(args["filter"]);
					}
					const timeoutMs = typeof args["timeoutMs"] === "number" && Number.isFinite(args["timeoutMs"]) ? Math.max(MIN_TEST_TIMEOUT_MS, Math.min(MAX_TEST_TIMEOUT_MS, Math.round(args["timeoutMs"]))) : void 0;
					const result = await deps.runTests(sanitizedCmd, {
						...target ? { target } : {},
						...filter ? { filter } : {},
						...timeoutMs !== void 0 ? { timeoutMs } : {}
					});
					if (result === null) return {
						ok: false,
						command: sanitizedCmd,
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
	const hasArgsProp = Object.prototype.hasOwnProperty.call(input, "args") && input["args"] !== void 0;
	const nestedArgs = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : null;
	if (hasArgsProp && !nestedArgs) throw new Error("Refused malformed input: nested args must be a plain object.");
	const conflictingTopKeys = Object.keys(input).filter((k) => k !== "tool" && k !== "args" && input[k] !== void 0);
	if (nestedArgs && conflictingTopKeys.length > 0) throw new Error("Refused ambiguous arguments: cannot combine top-level tool fields with a nested args object.");
	const args = nestedArgs ?? input;
	const rawAction = typeof context.action === "string" ? context.action.trim() : "";
	if (!rawAction || rawAction === "run") throw new Error("Refused coding-companion invocation: host context.action is required.");
	const workspace = typeof context.workspaceDir === "string" && context.workspaceDir.trim() ? context.workspaceDir.trim() : process.cwd();
	const configuredBridgeUrl = typeof context.settings?.["ideBridgeUrl"] === "string" ? context.settings["ideBridgeUrl"].trim() : "";
	const invalidBridgeUrl = Boolean(configuredBridgeUrl && !isStrictIdeBridgeUrl(configuredBridgeUrl));
	const bridge = ideBridgeSettingsFrom(context.settings);
	let bridgeError = invalidBridgeUrl ? "Refused IDE Bridge URL: only http://127.0.0.1:<port> is allowed (localhost, ::1, and other hosts are rejected)." : null;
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
				const effectiveTimeoutMs = opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
				const fetchTimeoutMs = Math.min(MAX_BRIDGE_TEST_FETCH_TIMEOUT_MS, effectiveTimeoutMs + 2500);
				const res = await bridgePost(bridge, "/v1/run-tests", {
					workspace,
					...explicitCommand ? { command: explicitCommand } : {},
					...opts?.target ? { target: opts.target } : {},
					...opts?.filter ? { filter: opts.filter } : {},
					...opts?.timeoutMs !== void 0 ? { timeoutMs: opts.timeoutMs } : {}
				}, fetchTimeoutMs);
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
export { CURSOR_CONTEXT_UNAVAILABLE, DIAGNOSTICS_UNAVAILABLE, RUN_TESTS_UNAVAILABLE, createCodingCompanionPlugin, execute as default, execute, ideBridgeSettingsFrom, isStrictIdeBridgeUrl, sanitizeWorkspaceTestTarget, summarizeGitDiffStat };
