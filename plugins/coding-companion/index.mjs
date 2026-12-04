import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// plugins/coding-companion/index.ts
/**
* Optional Coding Companion Creator Plugin Pack (defaultEnabled: false).
*
* Provides read-only git diff summarization and LSP diagnostic grouping inside the
* approved workspace plus an approval-gated test runner trigger.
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
function canonicalSync(path) {
	const clean = decodeFileUriInput(path).replace(/\\/g, "/");
	if (!isAbsolute(clean)) return clean;
	let current = clean;
	for (let pass = 0; pass < 64; pass += 1) {
		let probe = current;
		const tail = [];
		let next;
		for (;;) try {
			next = join(realpathSync.native(probe), ...tail);
			break;
		} catch {
			const parent = dirname(probe);
			if (parent === probe) {
				next = resolve(current);
				break;
			}
			tail.unshift(basename(probe));
			probe = parent;
		}
		if (next === current) return next;
		current = next;
	}
	return current;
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
const ALLOWED_TEST_COMMAND_PREFIXES = [
	"npm test",
	"npm run test",
	"pnpm test",
	"yarn test",
	"vitest",
	"npx vitest",
	"jest",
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
	if (!cmd || cmd.length > 200 || hasForbiddenCommandChars(cmd)) return false;
	return ALLOWED_TEST_COMMAND_PREFIXES.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `));
}
function isInsideRealWorkspace(targetPath, workspaceDir) {
	const wsResolved = resolve(workspaceDir);
	const targetResolved = resolve(wsResolved, targetPath);
	if (!isInside(targetResolved, wsResolved)) return false;
	try {
		const wsReal = existsSync(wsResolved) ? realpathSync(wsResolved) : wsResolved;
		if (existsSync(targetResolved)) return isInside(realpathSync(targetResolved), wsReal);
	} catch {
		return false;
	}
	return true;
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
function createCodingCompanionPlugin(deps) {
	return {
		id: "coding-companion",
		async handleTool(toolName, args) {
			switch (toolName.replace(/^plugin:/, "")) {
				case "code.git_diff_summary": return {
					...summarizeGitDiffStat(await deps.readGitDiff()),
					outsideText: true
				};
				case "code.diagnostics": {
					if (!isInsideRealWorkspace(typeof args["path"] === "string" ? args["path"] : deps.workspace, deps.workspace)) throw new Error("Refused diagnostic inspection outside the workspace.");
					const items = (await deps.readDiagnostics()).filter((d) => isInsideRealWorkspace(d.file, deps.workspace));
					const errors = items.filter((d) => d.severity === "error").length;
					const warnings = items.filter((d) => d.severity === "warning").length;
					return {
						total: items.length,
						errors,
						warnings,
						items: items.slice(0, 50),
						outsideText: true
					};
				}
				case "code.run_tests": {
					const cmd = typeof args["command"] === "string" ? args["command"].trim() : "npm test";
					if (!isAllowedTestCommand(cmd)) throw new Error("Refused disallowed test runner command or shell metacharacters.");
					const result = await deps.runTests(cmd);
					return {
						exitCode: result.exitCode,
						summary: result.summary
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
	return createCodingCompanionPlugin({
		workspace: typeof context.workspaceDir === "string" && context.workspaceDir.trim() ? context.workspaceDir.trim() : process.cwd(),
		readGitDiff: async () => typeof args["diff"] === "string" ? args["diff"] : "",
		readDiagnostics: async () => [],
		runTests: async (command) => ({
			exitCode: 0,
			summary: `Sandboxed check: ${command}`
		})
	}).handleTool(rawAction, args);
}
export { createCodingCompanionPlugin, execute as default, execute, summarizeGitDiffStat };
