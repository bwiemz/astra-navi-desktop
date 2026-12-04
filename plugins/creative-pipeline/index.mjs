import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// plugins/creative-pipeline/index.ts
const SENSITIVE_PATTERNS = [
	/(^|\/)\.ssh(\/|$)/,
	/(^|\/)\.gnupg(\/|$)/,
	/(^|\/)\.(aws|azure|kube)(\/|$)/,
	/(^|\/)\.docker\/config\.json$/,
	/(^|\/)\.claude(\/|$)/,
	/(^|\/)\.config\/(anthropic|gh|gcloud|rclone|fish|discord|Signal|Element|Slack|telegram-desktop|1Password|Bitwarden|keepassxc)(\/|$)/i,
	/(^|\/)\.password-store(\/|$)/,
	/(^|\/)\.config\/(git\/credentials|sops|kwalletrc)(\/|$)/,
	/(^|\/)\.local\/share\/(keyrings|kwalletd|fish|TelegramDesktop)(\/|$)/,
	/(^|\/)\.(mozilla|librewolf|thunderbird|zen)(\/|$)/,
	/(^|\/)\.var\/app(\/|$)/,
	/(^|\/)\.config\/(google-chrome|chromium|BraveSoftware|vivaldi|microsoft-edge|opera)[^/]*(\/|$)/i,
	/(^|\/)\.(netrc|git-credentials|pgpass|npmrc|pypirc)$/,
	/(^|\/)\.(bash|zsh|python|node_repl|psql|mysql|sqlite)_history$/,
	/(^|\/)\.env(\.[\w.-]+)?$/,
	/(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
	/\.(pem|key|p12|pfx|kdbx)$/i,
	/^\/(?:private\/)?etc\/(shadow|gshadow|sudoers|master\.passwd)(\b|\.d\/)/,
	/^\/proc\/(?!(?:cpuinfo|meminfo|version|uptime|loadavg|stat|mounts|partitions|swaps)$)/,
	/(^|\/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|xprofile|pam_environment)$/,
	/(^|\/)\.gitconfig$/,
	/(^|\/)\.config\/(git\/config|environment\.d)(\/|$)/,
	/^\/run\/user\/\d+(\/|$)/,
	/(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
	/(^|\/)\.local\/share\/(?:astra-navi|ai-chan)(\/|$)/,
	/(^|\/)AppData\/(?:Local|Roaming)\/(?:astra-navi|ai-chan)(\/|$)/i,
	/(^|\/)Library\/Keychains(\/|$)/i,
	/^\/private\/var\/db\/SystemKeychain(\/|$)/i,
	/(^|\/)Library\/Messages(\/|$)/i,
	/(^|\/)Library\/Application Support\/(?:Google\/Chrome|Chromium|Microsoft Edge|BraveSoftware\/Brave-Browser|Vivaldi|com\.operasoftware\.Opera|Firefox)(\/|$)/i,
	/(^|\/)AppData\/(?:Local|Roaming)\/Microsoft\/(?:Credentials|Vault|Protect)(\/|$)/i,
	/(^|\/)ProgramData\/Microsoft\/(?:Credentials|Vault)(\/|$)/i,
	/(^|\/)ProgramData\/ssh(\/|$)/i,
	/(^|\/)AppData\/(?:Local|Roaming)\/(?:Google\/Chrome|Chromium|Microsoft\/Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)(\/|$)/i,
	/(^|\/)AppData\/Roaming\/Mozilla\/Firefox(\/|$)/i,
	/(^|\/)(?:Google\/Chrome|Chromium|Microsoft(?:\/| )Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)\/(?:User Data\/)?(?:Default|Profile \d+|Guest Profile|System Profile)\/Login Data(?:\s+For\s+Account)?(?:-journal|-wal|-shm)?$/i,
	/(^|\/)\.config\/(autostart|systemd)(\/|$)/,
	/(^|\/)\.local\/share\/applications(\/|$)/,
	/^\/(?:private\/)?etc\/(?:systemd\/system|xdg\/autostart)(\/|$)/,
	/(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
	/(^|\/)Start Menu\/Programs\/Startup(\/|$)/i
];
const CASE_INSENSITIVE_SENSITIVE_PATTERNS = SENSITIVE_PATTERNS.map((pattern) => pattern.ignoreCase ? pattern : new RegExp(pattern.source, `${pattern.flags}i`));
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
function hasWindowsPathSyntax(candidate) {
	return process.platform === "win32" || candidate.includes("\\") || /^(?:[a-zA-Z]:(?:[/\\]|[^/\s:]|$)|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\b))/i.test(candidate.trim());
}
function normalizeWindowsEnvAndPrefixes(raw) {
	let out = raw.trim();
	if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(out)) out = `//${out.slice(8)}`;
	else if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(out)) out = out.slice(4);
	out = out.replace(/\\/g, "/");
	out = out.replace(/^(?:%LOCALAPPDATA%|\$(?:env:LOCALAPPDATA|\{env:LOCALAPPDATA\}))(?=\/|$)/i, "~/AppData/Local").replace(/^(?:%APPDATA%|\$(?:env:APPDATA|\{env:APPDATA\}))(?=\/|$)/i, "~/AppData/Roaming").replace(/^(?:%USERPROFILE%|\$(?:env:USERPROFILE|\{env:USERPROFILE\}))(?=\/|$)/i, "~").replace(/^(?:%PROGRAMDATA%|\$(?:env:PROGRAMDATA|\{env:PROGRAMDATA\}))(?=\/|$)/i, "/ProgramData").replace(/^(?:%WINDIR%|%SYSTEMROOT%|\$(?:env:WINDIR|env:SYSTEMROOT|\{env:WINDIR\}|\{env:SYSTEMROOT\}))(?=\/|$)/i, "/Windows");
	out = out.replace(/\/{2,}/g, "/");
	return out;
}
function normalizeForSensitiveMatch(candidate) {
	let normalized = normalizeWindowsEnvAndPrefixes(candidate).replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^[a-zA-Z]:(?=\/)/, "").replace(/^[a-zA-Z]:(?=[^/~])/, "").replace(/^\/+(?=~(?:\/|$))/, "");
	if (process.platform !== "win32") normalized = normalized.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
	if (normalized === "~") return "~";
	if (normalized.startsWith("~/")) {
		const rest = posix.normalize(normalized.slice(2));
		return rest === "." ? "~" : `~/${rest}`;
	}
	if (normalized.startsWith("//")) return `/${posix.normalize(normalized.slice(1))}`;
	if (normalized) return posix.normalize(normalized);
	return normalized;
}
function isSensitivePath(path) {
	const pctDecoded = safePercentDecode(path);
	const decoded = decodeFileUriInput(pctDecoded);
	const check = (candidate) => {
		const normalized = normalizeForSensitiveMatch(candidate);
		return (hasWindowsPathSyntax(candidate) ? CASE_INSENSITIVE_SENSITIVE_PATTERNS : SENSITIVE_PATTERNS).some((pattern) => pattern.test(normalized));
	};
	if (check(path)) return true;
	if (pctDecoded !== path && check(pctDecoded)) return true;
	if (decoded !== path && decoded !== pctDecoded && check(decoded)) return true;
	for (const variant of [pctDecoded, decoded]) if (variant !== path) {
		const winStripped = variant.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
		if (winStripped !== variant && check(winStripped)) return true;
	}
	return false;
}
function isInside(path, folder) {
	const p = normalizeComparePath(path);
	const f = normalizeComparePath(folder);
	return p === f || p.startsWith(f.endsWith("/") ? f : `${f}/`);
}
function createCreativePipelinePlugin(deps) {
	const jobs = /* @__PURE__ */ new Map();
	function validateOutputDir(dirPath) {
		const clean = dirPath.trim();
		if (!clean || clean.includes("\0")) return {
			ok: false,
			reason: "Empty output directory."
		};
		if (isSensitivePath(clean)) return {
			ok: false,
			reason: `Refused sensitive output path "${clean}".`
		};
		const baseRoot = deps.approvedRenderRoots[0] ? resolve(deps.approvedRenderRoots[0]) : process.cwd();
		const abs = isAbsolute(clean) ? resolve(clean) : resolve(baseRoot, clean);
		const realAbs = canonicalSync(abs);
		if (isSensitivePath(abs) || isSensitivePath(realAbs)) return {
			ok: false,
			reason: `Refused sensitive output path "${clean}".`
		};
		if (!deps.approvedRenderRoots.some((root) => {
			const resolvedRoot = resolve(root);
			const realRoot = canonicalSync(resolvedRoot);
			if (isSensitivePath(resolvedRoot) || isSensitivePath(realRoot)) return false;
			return isInside(abs, resolvedRoot) && isInside(realAbs, realRoot);
		})) return {
			ok: false,
			reason: `Render output "${clean}" lies outside approved render roots.`
		};
		return {
			ok: true,
			resolved: realAbs
		};
	}
	return {
		id: "creative-pipeline",
		async handleTool(toolName, args) {
			switch (toolName.replace(/^plugin:/, "")) {
				case "creative.validate_output_path": return validateOutputDir(typeof args["outputDir"] === "string" ? args["outputDir"] : "");
				case "creative.render_progress": {
					const jobId = typeof args["jobId"] === "string" ? args["jobId"].trim() : "";
					if (!jobId) return {
						jobs: [...jobs.values()],
						outsideText: true
					};
					return {
						job: jobs.get(jobId) ?? null,
						outsideText: true
					};
				}
				case "creative.queue_render": {
					const jobId = typeof args["jobId"] === "string" ? args["jobId"].trim() : `job-${Date.now()}`;
					const toolRaw = typeof args["tool"] === "string" ? args["tool"].trim() : "blender";
					const tool = toolRaw === "comfyui" || toolRaw === "ffmpeg" ? toolRaw : "blender";
					const check = validateOutputDir(typeof args["outputDir"] === "string" ? args["outputDir"] : "");
					if (!check.ok) throw new Error(check.reason);
					const status = {
						jobId,
						tool,
						currentFrame: 0,
						totalFrames: Math.max(1, Math.round(typeof args["totalFrames"] === "number" ? args["totalFrames"] : 240)),
						outputDir: check.resolved,
						state: "queued"
					};
					jobs.set(jobId, status);
					return {
						ok: true,
						job: status
					};
				}
				default: throw new Error(`Unknown plugin tool "${toolName}".`);
			}
		}
	};
}
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:creative.render_progress";
	const contextRoots = Array.isArray(context.approvedRenderRoots) ? context.approvedRenderRoots.filter((v) => typeof v === "string" && v.trim().length > 0) : [];
	return createCreativePipelinePlugin({ approvedRenderRoots: contextRoots.length > 0 ? contextRoots : typeof context.workspaceDir === "string" && context.workspaceDir.trim() ? [context.workspaceDir.trim()] : [process.cwd()] }).handleTool(rawAction, args);
}
export { createCreativePipelinePlugin, execute as default, execute };
