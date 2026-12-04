import { BlockList, createConnection, createServer, isIP } from "node:net";
import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
// src/core/eventBus.ts
function topicMatches(pattern, topic) {
	if (!pattern || pattern === "*") return true;
	if (pattern.endsWith("*")) return topic.startsWith(pattern.slice(0, -1));
	return pattern === topic;
}
/**
* Push-driven local event bus with per-rule sliding-window debouncing and rate limiting so
* burst filesystem, systemd journal, D-Bus, MQTT, or webhook events coalesce cleanly.
*/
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
/**
* Decodes an MQTT v3.1.1 PUBLISH packet (fixed header + variable remaining length + UTF-8
* topic + optional packet id when QoS > 0 + UTF-8 payload). Zero external dependencies.
*/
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
Buffer.from([
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10
]);
promisify(execFile);
[
	"import ctypes, json, sys",
	"class XWindowAttributes(ctypes.Structure):",
	"    _fields_ = [",
	"        ('x', ctypes.c_int), ('y', ctypes.c_int), ('width', ctypes.c_int), ('height', ctypes.c_int),",
	"        ('border_width', ctypes.c_int), ('depth', ctypes.c_int), ('visual', ctypes.c_void_p),",
	"        ('root', ctypes.c_ulong), ('c_class', ctypes.c_int), ('bit_gravity', ctypes.c_int),",
	"        ('win_gravity', ctypes.c_int), ('backing_store', ctypes.c_int), ('backing_planes', ctypes.c_ulong),",
	"        ('backing_pixel', ctypes.c_ulong), ('save_under', ctypes.c_int), ('colormap', ctypes.c_ulong),",
	"        ('map_installed', ctypes.c_int), ('map_state', ctypes.c_int), ('all_event_masks', ctypes.c_long),",
	"        ('your_event_mask', ctypes.c_long), ('do_not_propagate_mask', ctypes.c_long), ('override_redirect', ctypes.c_int),",
	"        ('screen', ctypes.c_void_p),",
	"    ]",
	"x11 = ctypes.CDLL('libX11.so.6')",
	"x11.XOpenDisplay.restype = ctypes.c_void_p",
	"x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
	"x11.XDefaultRootWindow.restype = ctypes.c_ulong",
	"x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
	"x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XWindowAttributes)]",
	"x11.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong)]",
	"x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
	"dpy = x11.XOpenDisplay(None)",
	"out = {}",
	"if dpy:",
	"    root = x11.XDefaultRootWindow(dpy)",
	"    for raw in sys.argv[1:]:",
	"        try:",
	"            wid = int(raw, 16)",
	"            attrs = XWindowAttributes()",
	"            if x11.XGetWindowAttributes(dpy, wid, ctypes.byref(attrs)):",
	"                rx, ry, child = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()",
	"                x11.XTranslateCoordinates(dpy, wid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child))",
	"                out[raw] = {'x': rx.value, 'y': ry.value, 'width': max(1, attrs.width), 'height': max(1, attrs.height)}",
	"        except Exception:",
	"            pass",
	"    x11.XCloseDisplay(dpy)",
	"print(json.dumps(out))"
].join("\n");
[
	"import ctypes, sys",
	"class XClientMessageEvent(ctypes.Structure):",
	"    _fields_ = [",
	"        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),",
	"        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong),",
	"        ('format', ctypes.c_int), ('l', ctypes.c_long * 5),",
	"    ]",
	"class XEvent(ctypes.Union):",
	"    _fields_ = [('xclient', XClientMessageEvent), ('pad', ctypes.c_long * 24)]",
	"x11 = ctypes.CDLL('libX11.so.6')",
	"x11.XOpenDisplay.restype = ctypes.c_void_p",
	"x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
	"x11.XDefaultRootWindow.restype = ctypes.c_ulong",
	"x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
	"x11.XDefaultScreen.argtypes = [ctypes.c_void_p]",
	"x11.XInternAtom.restype = ctypes.c_ulong",
	"x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]",
	"x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XEvent)]",
	"x11.XIconifyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]",
	"x11.XFlush.argtypes = [ctypes.c_void_p]",
	"x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
	"wid = int(sys.argv[1], 16)",
	"action = sys.argv[2]",
	"dpy = x11.XOpenDisplay(None)",
	"if not dpy:",
	"    sys.exit(1)",
	"root = x11.XDefaultRootWindow(dpy)",
	"def send_msg(atom_name, data):",
	"    atom = x11.XInternAtom(dpy, atom_name, 0)",
	"    ev = XEvent()",
	"    ev.xclient.type = 33",
	"    ev.xclient.window = wid",
	"    ev.xclient.message_type = atom",
	"    ev.xclient.format = 32",
	"    for idx, val in enumerate(data[:5]):",
	"        ev.xclient.l[idx] = val",
	"    x11.XSendEvent(dpy, root, 0, (1 << 19) | (1 << 20), ctypes.byref(ev))",
	"if action == 'focus':",
	"    send_msg(b'_NET_ACTIVE_WINDOW', [1, 0, 0, 0, 0])",
	"elif action == 'minimize':",
	"    x11.XIconifyWindow(dpy, wid, x11.XDefaultScreen(dpy))",
	"elif action == 'maximize':",
	"    h = x11.XInternAtom(dpy, b'_NET_WM_STATE_MAXIMIZED_HORZ', 0)",
	"    v = x11.XInternAtom(dpy, b'_NET_WM_STATE_MAXIMIZED_VERT', 0)",
	"    send_msg(b'_NET_WM_STATE', [1, h, v, 1, 0])",
	"    send_msg(b'_NET_ACTIVE_WINDOW', [1, 0, 0, 0, 0])",
	"elif action == 'close':",
	"    send_msg(b'_NET_CLOSE_WINDOW', [0, 1, 0, 0, 0])",
	"x11.XFlush(dpy)",
	"x11.XCloseDisplay(dpy)",
	"print('true')"
].join("\n");
[
	"import json, gi",
	"gi.require_version('Atspi', '2.0')",
	"from gi.repository import Atspi",
	"desktop = Atspi.get_desktop(0)",
	"windows = []",
	"order = 0",
	"for i in range(desktop.get_child_count()):",
	"    app = desktop.get_child_at_index(i)",
	"    if not app:",
	"        continue",
	"    app_name = app.get_name() or 'unknown'",
	"    try:",
	"        pid = int(app.get_process_id())",
	"    except Exception:",
	"        pid = -1",
	"    for j in range(app.get_child_count()):",
	"        win = app.get_child_at_index(j)",
	"        if not win:",
	"            continue",
	"        role = win.get_role_name()",
	"        if role not in ('frame', 'dialog', 'window'):",
	"            continue",
	"        st = win.get_state_set()",
	"        if not st.contains(Atspi.StateType.VISIBLE) and not st.contains(Atspi.StateType.SHOWING):",
	"            continue",
	"        x, y, w, h = 0, 0, 800, 600",
	"        try:",
	"            comp = win.get_component_iface()",
	"            if comp:",
	"                ext = comp.get_extents(Atspi.CoordType.SCREEN)",
	"                if ext.width > 0 and ext.height > 0:",
	"                    x, y, w, h = int(ext.x), int(ext.y), int(ext.width), int(ext.height)",
	"        except Exception:",
	"            pass",
	"        order += 1",
	"        windows.append({",
	"            'id': f'atspi:{pid}:{j}',",
	"            'title': (win.get_name() or '')[:160],",
	"            'app': app_name,",
	"            'active': bool(st.contains(Atspi.StateType.ACTIVE)),",
	"            'minimized': bool(st.contains(Atspi.StateType.ICONIFIED)),",
	"            'pid': pid,",
	"            'fullScreen': False,",
	"            'dialog': role == 'dialog',",
	"            'order': order,",
	"            'x': x, 'y': y, 'width': w, 'height': h,",
	"        })",
	"print(json.dumps({'windows': windows, 'width': 1920, 'height': 1080}))"
].join("\n");
// src/core/privacyDefaults.ts
/**
* Canonical privacy defaults shared across `DataRoutingPolicy`, `ExclusionPolicy`,
* `ScreenWatch`, `NoticeWatch`, `SpatialContextBinder`, `operateRules`, `multimodal`,
* and `ruleAudit`.
*/
const CANONICAL_PASSWORD_MANAGER_APPS = [
	"keepass",
	"keepassxc",
	"lastpass",
	"dashlane",
	"enpass",
	"1password",
	"bitwarden",
	"nordpass",
	"protonpass",
	"proton-pass",
	"kwallet",
	"seahorse",
	"pinentry",
	"ksshaskpass",
	"gnome-keyring",
	"authenticator",
	"keyring"
];
const CANONICAL_SECRET_PROMPT_APPS = [
	"polkit",
	"kscreenlocker",
	"gcr-prompter",
	"gnome-screensaver"
];
const CANONICAL_PRIVATE_APPS = [...CANONICAL_PASSWORD_MANAGER_APPS, ...CANONICAL_SECRET_PROMPT_APPS];
new RegExp(`(${[
	...CANONICAL_PRIVATE_APPS.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	"tor-?browser",
	"bank",
	"ledger",
	"electrum"
].join("|")})`, "i");
new RegExp(`(${[
	...CANONICAL_PASSWORD_MANAGER_APPS.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	"gcr-prompter",
	"secrets"
].join("|")})`, "i");
for (const script of Object.values({
	/** Runs the user's command with bash where there is one, as most commands are written for it. */
	run: "c=$(printf %s \"$1\" | base64 -d) || exit 97; if command -v bash >/dev/null 2>&1; then exec bash -c \"$c\"; else exec sh -c \"$c\"; fi",
	read: "p=$(printf %s \"$1\" | base64 -d) || exit 97; exec head -c \"$2\" -- \"$p\"",
	fetch: "p=$(printf %s \"$1\" | base64 -d) || exit 97; exec cat -- \"$p\"",
	/**
	* Written beside the file and moved into place, so a dropped connection leaves the old
	* file whole. A link is followed to the file it points at, which is what is written
	* and what the copy is of; a folder or a special file is refused (94). Before the
	* write, what was there is copied into a folder of its own under ~/.ai-chan-backups
	* ("$3" names it; "-" for no copy) with the file's path beside it; if that copy cannot
	* be made, what was begun of it is removed and nothing is written (98); a file over
	* 100 MB is not copied and so not replaced (95). The new file keeps the old one's
	* owner and permissions where it can. The twenty newest copies are kept.
	*/
	write: "p=$(printf %s \"$1\" | base64 -d) || exit 97; d=\"$HOME/.ai-chan-backups\"; if [ -L \"$p\" ]; then p=$(readlink -f -- \"$p\") || exit 94; fi; if [ -d \"$p\" ]; then exit 94; fi; if [ -e \"$p\" ]; then [ -f \"$p\" ] || exit 94; fi; if [ \"$3\" = \"-\" ]; then :; elif [ -f \"$p\" ]; then s=$(wc -c < \"$p\") || exit 98; [ \"$s\" -le 104857600 ] || exit 95; ( umask 077 && mkdir -p \"$d/$3\" ) && cp -p -- \"$p\" \"$d/$3/file\" && printf %s \"$p\" | base64 | tr -d \"[:space:]\" > \"$d/$3/path\" || { rm -rf -- \"$d/$3\"; exit 98; }; echo kept; fi; t=\"$p.aichan.$$\"; if [ -f \"$p\" ]; then cp -p -- \"$p\" \"$t\" 2>/dev/null || :; fi; if cat > \"$t\" && [ \"$(wc -c < \"$t\")\" -eq \"$2\" ] && mv -f -- \"$t\" \"$p\"; then n=$(ls -1 \"$d\" 2>/dev/null | wc -l); if [ \"$n\" -gt 20 ]; then ls -1 \"$d\" | sort | head -n $((n - 20)) | while read -r o; do case \"$o\" in [0-9]*T*Z-*) rm -rf -- \"$d/$o\";; esac; done; fi; exit 0; fi; rm -f -- \"$t\"; exit 1",
	/** The copies kept, oldest first: one line each of its name, its file's path (base64) and its size. */
	backups: "d=\"$HOME/.ai-chan-backups\"; [ -d \"$d\" ] || exit 0; for b in \"$d\"/*; do if [ -f \"$b/file\" ] && [ -f \"$b/path\" ]; then echo \"$(basename \"$b\") $(cat \"$b/path\") $(wc -c < \"$b/file\")\"; fi; done",
	/** The start of one kept copy, for showing what putting it back would change. */
	backupText: "exec head -c \"$2\" -- \"$HOME/.ai-chan-backups/$1/file\"",
	/**
	* Puts a kept copy ("$1") back where it came from, in one move, after keeping what is
	* there now as a copy of its own ("$2"), so that putting back can itself be undone.
	*/
	restore: "d=\"$HOME/.ai-chan-backups\"; b=\"$d/$1\"; if [ -f \"$b/file\" ] && [ -f \"$b/path\" ]; then :; else exit 96; fi; p=$(base64 -d < \"$b/path\") || exit 97; if [ -d \"$p\" ]; then exit 94; fi; if [ -e \"$p\" ]; then [ -f \"$p\" ] || exit 94; fi; if [ -f \"$p\" ]; then ( umask 077 && mkdir -p \"$d/$2\" ) && cp -p -- \"$p\" \"$d/$2/file\" && cp -- \"$b/path\" \"$d/$2/path\" || { rm -rf -- \"$d/$2\"; exit 98; }; echo kept; fi; t=\"$p.aichan.$$\"; if cp -p -- \"$b/file\" \"$t\" && mv -f -- \"$t\" \"$p\"; then exit 0; fi; rm -f -- \"$t\"; exit 1",
	/**
	* Snapshots a systemd service unit file into ~/.ai-chan-backups/"$3" before changing
	* service state. "$1" is base64 unit name, "$2" is "user" or "system", "$3" is backup id.
	*/
	snapshotService: "u=$(printf %s \"$1\" | base64 -d) || exit 97; d=\"$HOME/.ai-chan-backups\"; p=\"\"; if command -v systemctl >/dev/null 2>&1; then if [ \"$2\" = \"user\" ]; then p=$(systemctl --user show -p FragmentPath --value -- \"$u\" 2>/dev/null); else p=$(systemctl show -p FragmentPath --value -- \"$u\" 2>/dev/null); fi; p=${p#FragmentPath=}; fi; if [ -z \"$p\" ]; then for base in \"$HOME/.config/systemd/user\" /etc/systemd/system /run/systemd/system /lib/systemd/system /usr/lib/systemd/system; do if [ \"$2\" = \"system\" ] && [ \"$base\" = \"$HOME/.config/systemd/user\" ]; then continue; fi; for cand in \"$base/$u\" \"$base/$u.service\"; do if [ -z \"$p\" ] && [ -f \"$cand\" ]; then p=\"$cand\"; fi; done; done; fi; [ -n \"$p\" ] && [ -f \"$p\" ] || exit 0; if [ -L \"$p\" ]; then p=$(readlink -f -- \"$p\") || exit 0; fi; [ -f \"$p\" ] || exit 0; s=$(wc -c < \"$p\") || exit 98; [ \"$s\" -le 104857600 ] || exit 95; ( umask 077 && mkdir -p \"$d/$3\" ) && cp -p -- \"$p\" \"$d/$3/file\" && printf %s \"$p\" | base64 | tr -d \"[:space:]\" > \"$d/$3/path\" || { rm -rf -- \"$d/$3\"; exit 98; }; echo \"kept\"; n=$(ls -1 \"$d\" 2>/dev/null | wc -l); if [ \"$n\" -gt 20 ]; then ls -1 \"$d\" | sort | head -n $((n - 20)) | while read -r o; do case \"$o\" in [0-9]*T*Z-*) rm -rf -- \"$d/$o\";; esac; done; fi",
	/** Adds her key on a line of its own, once, without touching the lines already there. */
	letIn: "umask 077; mkdir -p \"$HOME/.ssh\" || exit 1; f=\"$HOME/.ssh/authorized_keys\"; k=$(printf %s \"$1\" | base64 -d) || exit 97; if [ -s \"$f\" ] && [ \"$(tail -c 1 \"$f\" | wc -l)\" -eq 0 ]; then echo >> \"$f\"; fi; if grep -qxF \"$k\" \"$f\" 2>/dev/null; then exit 0; fi; echo \"$k\" >> \"$f\"",
	/** Takes her key's line out again and leaves every other line as it was. */
	forget: "k=$(printf %s \"$1\" | base64 -d) || exit 97; f=\"$HOME/.ssh/authorized_keys\"; [ -f \"$f\" ] || exit 0; t=\"$f.aichan.$$\"; grep -vF \"$k\" \"$f\" > \"$t\"; cat \"$t\" > \"$f\"; rm -f \"$t\""
})) if (/['\\!\n]/.test(script)) throw new Error("A remote script holds a character it must not.");
// src/core/secrets.ts
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]*?-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
/**
* Blanks out things that look like credentials before anything is kept: a command line
* can carry a token, and a note is replayed into future conversations and sits in a file.
*/
function withoutSecrets(text) {
	return text.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]").replace(/\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1[hidden]").replace(/("(?:[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, "$1\"[hidden]\"").replace(/(--?(?:password|passwd|token|secret|api-key|key)[= ])(\S+)/gi, "$1[hidden]").replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[hidden]@").replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]").replace(/\bastra_tok_[A-Za-z0-9_-]{16,}\b/g, "[hidden]").replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[hidden]").replace(/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]").replace(PRIVATE_KEY_BLOCK_RE, "[redacted-private-key]").replace(PRIVATE_KEY_HEADER_RE, "[redacted-private-key]").replace(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]");
}
[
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
	/(^|\/)AppData\/(?:Local|Roaming)\/(?:Google\/Chrome|Chromium|Microsoft\/Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)(\/|$)/i,
	/(^|\/)AppData\/Roaming\/Mozilla\/Firefox(\/|$)/i,
	/(^|\/)(?:Google\/Chrome|Chromium|Microsoft(?:\/| )Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)\/(?:User Data\/)?(?:Default|Profile \d+|Guest Profile|System Profile)\/Login Data(?:\s+For\s+Account)?(?:-journal|-wal|-shm)?$/i,
	/(^|\/)\.config\/(autostart|systemd)(\/|$)/,
	/(^|\/)\.local\/share\/applications(\/|$)/,
	/^\/(?:private\/)?etc\/(?:systemd\/system|xdg\/autostart)(\/|$)/,
	/(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
	/(^|\/)Start Menu\/Programs\/Startup(\/|$)/i
].map((pattern) => pattern.ignoreCase ? pattern : new RegExp(pattern.source, `${pattern.flags}i`));
const GIT_GLOBAL_OPTS = "(?:\\s+(?:-[Cc](?:\\s+\\S+|\\S+)|--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)(?:=\\S+|\\s+\\S+)|--(?:no-pager|paginate|bare|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|no-lazy-fetch)|-[pP]))*";
const GIT_DESTRUCTIVE_SOURCE = `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n;|&]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$))|reset\\s+--hard\\b|clean\\b[^\\n;|&]*-[a-zA-Z]*f)`;
new RegExp(GIT_DESTRUCTIVE_SOURCE, "i");
new RegExp(`\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f\\b)|reset\\s+--hard|clean\\b)`, "i");
/** True for IPv4 addresses that are not on the public internet. */
function isPrivateIpv4(address) {
	const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	if (!parts) return false;
	const [a, b] = [Number(parts[1]), Number(parts[2])];
	return a === 0 || a === 10 || a === 127 || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 0 || a === 192 && b === 168 || a === 198 && (b === 18 || b === 19) || a >= 224;
}
new BlockList().addSubnet("2000::", 3, "ipv6");
/** Ranges inside the global block that are tunnels or reserved, and can lead back to a private IPv4 address. */
const NOT_REALLY_GLOBAL = new BlockList();
NOT_REALLY_GLOBAL.addSubnet("2002::", 16, "ipv6");
NOT_REALLY_GLOBAL.addSubnet("2001::", 32, "ipv6");
NOT_REALLY_GLOBAL.addSubnet("2001:db8::", 32, "ipv6");
Object.freeze([]);
[.../* @__PURE__ */ new Set([
	"psql",
	"sqlite3",
	"mysql",
	"mariadb",
	"duckdb",
	"sqlcmd",
	"usql",
	"pgcli",
	"mycli"
])];
new RegExp(`(?:^|[;&|(\\n]\\s*)(?:rm|rmdir|mv|dd|mkfs(?:\\.[a-z0-9]+)?|shred|truncate|killall|pkill|format|diskpart)\\b|(?:^|[;&|(\\n]\\s*)kill\\s+-9\\b|(?:^|[;&|(\\n]\\s*)find\\b[^\\n;|&]*(?:\\s-delete\\b|\\s-(?:exec|execdir|ok|okdir)\\s+(?:[^\\s;|&]*\\/)?(?:rm|rmdir|mv|shred|truncate|dd)\\b)|${GIT_DESTRUCTIVE_SOURCE}|\\b(?:chmod|chown)\\b[^\\n;|&]*(?:\\s-[a-zA-Z]*[rR][a-zA-Z]*\\b|\\s--recursive\\b)|\\bsystemctl\\s+(?:stop|disable|mask)\\b|\\b(?:DROP\\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\\s+TABLE|DELETE\\s+FROM)\\b`, "i");
const isOption = (arg) => arg.startsWith("-") && arg !== "-";
/** Options must come from the given list; anything that is not an option is fine. */
function onlyOptions(allowed) {
	return (args) => args.every((arg) => !isOption(arg) || allowed.some((entry) => typeof entry === "string" ? entry === arg : entry.test(arg)));
}
/** First word must be an allowed sub-command; after it, plain words and listed options only. */
function subCommand(first, options = []) {
	const rest = onlyOptions(options);
	return (args) => first.test(args[0] ?? "") && rest(args.slice(1));
}
const PACKAGE_WORDS = [/^--(?:quiet|color=\w+|noconfirm)$/, "-q"];
[.../* @__PURE__ */ new Set([
	"-n",
	"--max-count",
	"--skip"
])];
subCommand(/^-(?:Q[a-z]*|S[sigl]{1,2}|F[lox]?)$/, PACKAGE_WORDS), subCommand(/^-(?:Q[a-z]*|S[si]{1,2})$/, PACKAGE_WORDS), subCommand(/^-(?:Q[a-z]*|S[si]{1,2})$/, PACKAGE_WORDS), subCommand(/^(?:list|search|info|remotes|history)$/, [
	"--user",
	"--system",
	"--app",
	"--runtime",
	"-d",
	"--show-details",
	/^--columns=[\w,]+$/
]), subCommand(/^(?:list|show|search|policy)$/, ["--installed", "--upgradable"]), subCommand(/^(?:show|search|policy|depends)$/), subCommand(/^(?:list|info|search|repolist)$/, ["--installed"]), subCommand(/^-q[ailf]?$/), subCommand(/^-[lsLS]$/), subCommand(/^(?:status|is-active|is-enabled|list-units|list-unit-files)$/, [
	"--user",
	"--no-pager",
	"--all",
	"-l",
	/^--(?:type|state)=[\w,-]+$/
]), subCommand(/^query$/), subCommand(/^(?:list|ls|info|search|deps|outdated|leaves)$/, [
	"--formula",
	"--formulae",
	"--cask",
	"--casks",
	"--versions",
	"--full-name",
	"--multiple",
	"--pinned",
	"--built-from-source",
	"--installed-on-request",
	"--installed-as-dependency",
	"--poured-from-bottle",
	"--json",
	/^--json=v\d+$/,
	"-1",
	"-l",
	"-r",
	"-t"
]);
// node_modules/zod/v4/core/util.js
function getEnumValues(entries) {
	const numericValues = Object.values(entries).filter((v) => typeof v === "number");
	return Object.entries(entries).filter(([k, _]) => numericValues.indexOf(+k) === -1).map(([_, v]) => v);
}
function joinValues(array, separator = "|") {
	return array.map((val) => stringifyPrimitive(val)).join(separator);
}
function jsonStringifyReplacer(_, value) {
	if (typeof value === "bigint") return value.toString();
	return value;
}
var Cached = class {
	constructor(getter) {
		this._getter = getter;
		this._value = void 0;
	}
	get value() {
		const getter = this._getter;
		if (getter !== void 0) {
			this._value = getter();
			this._getter = void 0;
		}
		return this._value;
	}
};
function cached(getter) {
	return new Cached(getter);
}
function nullish(input) {
	return input === null || input === void 0;
}
function cleanRegex(source) {
	const start = source.startsWith("^") ? 1 : 0;
	const end = source.endsWith("$") ? source.length - 1 : source.length;
	return source.slice(start, end);
}
function floatSafeRemainder(val, step) {
	const ratio = val / step;
	const roundedRatio = Math.round(ratio);
	const tolerance = 4 * Number.EPSILON * Math.max(Math.abs(ratio), 1);
	if (Math.abs(ratio - roundedRatio) < tolerance) return 0;
	return ratio - roundedRatio;
}
function assignProp(target, prop, value) {
	Object.defineProperty(target, prop, {
		value,
		writable: true,
		enumerable: true,
		configurable: true
	});
}
/**
* Whichever object a def's `shape` currently answers from: the one the caller passed until the first read, the frozen copy after it.
*
* Its keys and descriptors read without invoking anything, which is what lets a discriminated union check its discriminator, and the cycle walk read a shape, without resolving a getter that references the schema being constructed. A def that answers `shape` from an accessor of its own has none.
*/
function rawShape(def) {
	const desc = Object.getOwnPropertyDescriptor(def, "shape");
	return desc?.get ? desc.get.raw : desc?.value;
}
function sourceShape(schema) {
	return rawShape(schema._zod.def) ?? schema._zod.def.shape;
}
function deferProp(target, key, getter) {
	Object.defineProperty(target, key, {
		get() {
			const value = getter();
			assignProp(this, key, value);
			return value;
		},
		enumerable: true,
		configurable: true
	});
}
function putProp(target, key, value) {
	if (key in target) assignProp(target, key, value);
	else target[key] = value;
}
/**
* Copies `keys` of `source`'s shape onto `target`, each value passed through `wrap`.
*
* A key the source has resolved is copied through now, so the derived shape states it outright and nothing has to resolve it to learn what it holds. A key the source still defers stays deferred, and reads back through the source's own `shape`, so it resolves once and both shapes get that one schema.
*/
function mirrorShape(target, source, keys, wrap) {
	const raw = sourceShape(source);
	for (const key of keys) {
		const desc = Object.getOwnPropertyDescriptor(raw, key);
		if (!desc.enumerable) continue;
		if (desc.get) deferProp(target, key, () => {
			const value = source._zod.def.shape[key];
			return wrap ? wrap(value, key) : value;
		});
		else putProp(target, key, wrap ? wrap(desc.value, key) : desc.value);
	}
}
function mirrorProps(target, source) {
	for (const key of Reflect.ownKeys(source)) {
		const desc = Object.getOwnPropertyDescriptor(source, key);
		if (!desc.enumerable) continue;
		if (desc.get) deferProp(target, key, () => source[key]);
		else putProp(target, key, desc.value);
	}
}
function mergeDefs(...defs) {
	const mergedDescriptors = {};
	for (const def of defs) {
		const descriptors = Object.getOwnPropertyDescriptors(def);
		Object.assign(mergedDescriptors, descriptors);
	}
	return Object.defineProperties({}, mergedDescriptors);
}
function esc(str) {
	return JSON.stringify(str);
}
function slugify(input) {
	return input.toLowerCase().trim().replace(/[^\w\s-]/g, "").replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "");
}
const captureStackTrace = "captureStackTrace" in Error ? Error.captureStackTrace : (..._args) => {};
function isObject(data) {
	return typeof data === "object" && data !== null && !Array.isArray(data);
}
const allowsEval = /* @__PURE__*/ cached(() => {
	if (globalConfig.jitless) return false;
	if (typeof navigator !== "undefined" && navigator?.userAgent?.includes("Cloudflare")) return false;
	try {
		new Function("");
		return true;
	} catch (_) {
		return false;
	}
});
function isPlainObject(o) {
	if (isObject(o) === false) return false;
	const ctor = o.constructor;
	if (ctor === void 0) return true;
	if (typeof ctor !== "function") return true;
	const prot = ctor.prototype;
	if (isObject(prot) === false) return false;
	if (Object.prototype.hasOwnProperty.call(prot, "isPrototypeOf") === false) return false;
	return true;
}
function shallowClone(o) {
	if (isPlainObject(o)) return { ...o };
	if (Array.isArray(o)) return [...o];
	if (o instanceof Map) return new Map(o);
	if (o instanceof Set) return new Set(o);
	return o;
}
const propertyKeyTypes = /* @__PURE__*/ new Set([
	"string",
	"number",
	"symbol"
]);
function escapeRegex(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function clone(inst, def, params) {
	const cl = new inst._zod.constr(def ?? inst._zod.def);
	if (!def || params?.parent) cl._zod.parent = inst;
	return cl;
}
function normalizeParams(_params) {
	const params = _params;
	if (!params) return {};
	if (typeof params === "string") return { error: () => params };
	if (params?.message !== void 0) {
		if (params?.error !== void 0) throw new Error("Cannot specify both `message` and `error` params");
		params.error = params.message;
	}
	delete params.message;
	if (typeof params.error === "string") return {
		...params,
		error: () => params.error
	};
	return params;
}
function stringifyPrimitive(value) {
	if (typeof value === "bigint") return value.toString() + "n";
	if (typeof value === "string") return `"${value}"`;
	return `${value}`;
}
function optionalKeys(shape) {
	return Object.keys(shape).filter((k) => {
		return shape[k]._zod.optin !== void 0 && shape[k]._zod.optout === "optional";
	});
}
const NUMBER_FORMAT_RANGES = /*@__PURE__*/ (() => ({
	safeint: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
	int32: [-2147483648, 2147483647],
	uint32: [0, 4294967295],
	float32: [-34028234663852886e22, 34028234663852886e22],
	float64: [-Number.MAX_VALUE, Number.MAX_VALUE]
}))();
const BIGINT_FORMAT_RANGES = {
	int64: [/* @__PURE__*/ BigInt("-9223372036854775808"), /* @__PURE__*/ BigInt("9223372036854775807")],
	uint64: [/* @__PURE__*/ BigInt(0), /* @__PURE__*/ BigInt("18446744073709551615")]
};
function pick(schema, mask) {
	const currDef = schema._zod.def;
	const checks = currDef.checks;
	if (checks && checks.length > 0) throw new Error(".pick() cannot be used on object schemas containing refinements");
	const newShape = {};
	mirrorShape(newShape, schema, maskedKeys(schema, mask));
	return clone(schema, mergeDefs(currDef, {
		shape: newShape,
		checks: []
	}));
}
function maskedKeys(schema, mask) {
	const raw = sourceShape(schema);
	const keys = [];
	for (const key of Reflect.ownKeys(mask)) {
		if (!Object.getOwnPropertyDescriptor(raw, key)?.enumerable) throw new Error(`Unrecognized key: "${String(key)}"`);
		if (mask[key]) keys.push(key);
	}
	return keys;
}
function omit(schema, mask) {
	const currDef = schema._zod.def;
	const checks = currDef.checks;
	if (checks && checks.length > 0) throw new Error(".omit() cannot be used on object schemas containing refinements");
	const omitted = new Set(maskedKeys(schema, mask));
	const newShape = {};
	mirrorShape(newShape, schema, Reflect.ownKeys(sourceShape(schema)).filter((key) => !omitted.has(key)));
	return clone(schema, mergeDefs(currDef, {
		shape: newShape,
		checks: []
	}));
}
function extend(schema, shape) {
	if (!isPlainObject(shape)) throw new Error("Invalid input to extend: expected a plain object");
	const checks = schema._zod.def.checks;
	if (checks && checks.length > 0) {
		const existingShape = sourceShape(schema);
		for (const key of Reflect.ownKeys(shape)) if (Object.getOwnPropertyDescriptor(existingShape, key) !== void 0) throw new Error("Cannot overwrite keys on object schemas containing refinements. Use `.safeExtend()` instead.");
	}
	return clone(schema, mergeDefs(schema._zod.def, { shape: extended(schema, shape) }));
}
function extended(schema, shape) {
	const newShape = {};
	mirrorShape(newShape, schema, Reflect.ownKeys(sourceShape(schema)));
	mirrorProps(newShape, shape);
	return newShape;
}
function safeExtend(schema, shape) {
	if (!isPlainObject(shape)) throw new Error("Invalid input to safeExtend: expected a plain object");
	return clone(schema, mergeDefs(schema._zod.def, { shape: extended(schema, shape) }));
}
function merge(a, b) {
	if (!b?._zod?.def) throw new Error("Invalid input to merge: expected an object schema. To merge a plain shape, use `.extend()`.");
	if (a._zod.def.checks?.length) throw new Error(".merge() cannot be used on object schemas containing refinements. Use .safeExtend() instead.");
	const newShape = {};
	mirrorShape(newShape, a, Reflect.ownKeys(sourceShape(a)));
	mirrorShape(newShape, b, Reflect.ownKeys(sourceShape(b)));
	return clone(a, mergeDefs(a._zod.def, {
		shape: newShape,
		get catchall() {
			return b._zod.def.catchall;
		},
		checks: b._zod.def.checks ?? []
	}));
}
function partial(Class, schema, mask, name = "partial") {
	const checks = schema._zod.def.checks;
	if (checks && checks.length > 0) throw new Error(`.${name}() cannot be used on object schemas containing refinements`);
	const selected = mask ? new Set(maskedKeys(schema, mask)) : void 0;
	const newShape = {};
	mirrorShape(newShape, schema, Reflect.ownKeys(sourceShape(schema)), Class && ((value, key) => selected && !selected.has(key) ? value : new Class({
		type: "optional",
		innerType: value
	})));
	return clone(schema, mergeDefs(schema._zod.def, {
		shape: newShape,
		checks: []
	}));
}
function required(Class, schema, mask) {
	const selected = mask ? new Set(maskedKeys(schema, mask)) : void 0;
	const newShape = {};
	mirrorShape(newShape, schema, Reflect.ownKeys(sourceShape(schema)), (value, key) => selected && !selected.has(key) ? value : new Class({
		type: "nonoptional",
		innerType: value
	}));
	return clone(schema, mergeDefs(schema._zod.def, { shape: newShape }));
}
function aborted(x, startIndex = 0) {
	if (x.aborted === true) return true;
	for (let i = startIndex; i < x.issues.length; i++) if (x.issues[i]?.continue !== true) return true;
	return false;
}
function explicitlyAborted(x, startIndex = 0) {
	if (x.aborted === true) return true;
	for (let i = startIndex; i < x.issues.length; i++) if (x.issues[i]?.continue === false) return true;
	return false;
}
function prefixIssues(path, issues) {
	return issues.map((iss) => {
		var _a;
		(_a = iss).path ?? (_a.path = []);
		iss.path.unshift(path);
		return iss;
	});
}
function unwrapMessage(message) {
	return typeof message === "string" ? message : message?.message;
}
/** The leading size checks of `defChecks` that set an upper bound, each paired with it. */
function sizeCaps(defChecks) {
	const caps = [];
	for (const ch of defChecks ?? []) {
		const d = ch._zod.def;
		if (!/_(length|size)$|_equals$/.test(d.check)) break;
		const max = d.maximum ?? d.length ?? d.size;
		if (max >= 0) caps.push([max, ch]);
	}
	return caps;
}
function attachSchema(issues, start, inst) {
	var _a;
	for (let i = start; i < issues.length; i++) (_a = issues[i]).schema ?? (_a.schema = inst);
}
function finalizeIssue(iss, ctx, config) {
	var _a;
	const traits = iss.inst?._zod?.traits;
	if (traits?.has("$ZodType")) {
		if (traits.has("$ZodCheck")) (_a = iss).schema ?? (_a.schema = iss.inst);
		else iss.schema = iss.inst;
	}
	const schemaError = iss.schema !== iss.inst ? iss.schema?._zod.def?.error : void 0;
	const message = iss.message ? iss.message : unwrapMessage(iss.inst?._zod.def?.error?.(iss)) ?? unwrapMessage(schemaError?.(iss)) ?? unwrapMessage(ctx?.error?.(iss)) ?? unwrapMessage(config.customError?.(iss)) ?? unwrapMessage(config.localeError?.(iss)) ?? "Invalid input";
	const full = {};
	for (const k of Object.keys(iss)) {
		if (k === "inst" || k === "schema" || k === "continue" || k === "input" || k === "__proto__") continue;
		full[k] = iss[k];
	}
	full.path ?? (full.path = []);
	full.message = message;
	if (ctx?.reportInput) full.input = iss.input;
	return full;
}
const highSurrogate = /[\uD800-\uDBFF]/;
function codePointLength(str) {
	const units = str.length;
	if (!highSurrogate.test(str)) return units;
	let count = units;
	for (let i = 0; i < units - 1; i++) if ((str.charCodeAt(i) & 64512) === 55296 && (str.charCodeAt(i + 1) & 64512) === 56320) {
		count--;
		i++;
	}
	return count;
}
function getLengthableOrigin(input) {
	if (Array.isArray(input)) return "array";
	if (typeof input === "string") return "string";
	return "unknown";
}
function parsedType(data) {
	const t = typeof data;
	switch (t) {
		case "number": return Number.isNaN(data) ? "nan" : "number";
		case "object": {
			if (data === null) return "null";
			if (Array.isArray(data)) return "array";
			const obj = data;
			if (obj && Object.getPrototypeOf(obj) !== Object.prototype && "constructor" in obj && obj.constructor) return obj.constructor.name;
		}
	}
	return t;
}
function issue(...args) {
	const [iss, input, inst] = args;
	if (typeof iss === "string") return {
		message: iss,
		code: "custom",
		input,
		inst
	};
	return { ...iss };
}
/**
* Installs a trait's members on its prototype. Each value builds that member for the instance on first read; the built value shadows the accessor as an own property, so a detached `const { parse } = schema` keeps working.
*
* Call this from a `proto` initializer, which runs once per prototype — never per instance.
*/
function members(proto, table) {
	for (const key in table) {
		const desc = Object.getOwnPropertyDescriptor(table, key);
		if (desc.get) Object.defineProperty(proto, key, {
			...desc,
			enumerable: false
		});
		else defineBound(proto, key, desc.value);
	}
}
/** Shadows a prototype member with an own value, so a getter that builds from the instance runs once. */
function own(inst, key, value, enumerable = true) {
	Object.defineProperty(inst, key, {
		configurable: true,
		writable: true,
		enumerable,
		value
	});
	return value;
}
/** Like {@link own}, for a member that was never an own data property and has to stay out of `Object.keys`. */
function hide(inst, key, value) {
	return own(inst, key, value, false);
}
/** Adds members a table derives from the instance: each builds on first read and shadows as own data, and assignment shadows the same way, as when these were own properties. */
/* @__NO_SIDE_EFFECTS__ */
function derived(computes, table) {
	for (const key in computes) {
		const compute = computes[key];
		Object.defineProperty(table, key, {
			configurable: true,
			enumerable: true,
			get() {
				return own(this, key, compute(this));
			},
			set(value) {
				own(this, key, value);
			}
		});
	}
	return table;
}
function defineBound(proto, key, fn) {
	Object.defineProperty(proto, key, {
		configurable: true,
		get() {
			return this == null ? fn : own(this, key, fn.bind(this));
		},
		set(value) {
			own(this, key, value);
		}
	});
}
/** Returns the prototype to install on, or `undefined` if this group is already installed on it. */
function claim(inst, sentinel) {
	const proto = Object.getPrototypeOf(inst);
	return sentinel in proto ? void 0 : proto;
}
let installing;
let broke = false;
const breaker = {
	configurable: true,
	get() {
		broke = true;
	}
};
/**
* Installs a lazily-derived internal on the `_zod` prototype of `inst`'s
* constructor, computed from the internals object itself and cached there on
* first read. One accessor per constructor rather than one per instance.
*/
function defineLazyInternal(inst, key, compute) {
	const proto = Object.getPrototypeOf(inst._zod);
	if (key in proto && installing !== inst._zod) {
		installing = void 0;
		return;
	}
	installing = inst._zod;
	Object.defineProperty(proto, key, {
		configurable: true,
		get() {
			Object.defineProperty(this, key, breaker);
			const outer = broke;
			broke = false;
			try {
				const value = compute(this);
				if (broke) delete this[key];
				else Object.defineProperty(this, key, {
					configurable: true,
					writable: true,
					value
				});
				broke = broke || outer;
				return value;
			} catch (err) {
				delete this[key];
				broke = broke || outer;
				throw err;
			}
		},
		set(value) {
			Object.defineProperty(this, key, {
				configurable: true,
				writable: true,
				value
			});
		}
	});
}
/**
* Installs `key` on `inst`'s prototype, computed by `make` on first read and cached there as an own
* data property. One accessor per constructor rather than one per instance, because an own accessor
* puts every instance after the first into v8 dictionary mode. The key doubles as the sentinel.
*/
function installLazyProp(inst, key, make, enumerable) {
	const proto = claim(inst, key);
	if (!proto) return;
	Object.defineProperty(proto, key, {
		configurable: true,
		get() {
			const desc = {
				configurable: true,
				writable: true,
				enumerable,
				value: void 0
			};
			Object.defineProperty(this, key, desc);
			desc.value = make(this);
			Object.defineProperty(this, key, desc);
			return desc.value;
		},
		set(value) {
			Object.defineProperty(this, key, {
				configurable: true,
				writable: true,
				enumerable,
				value
			});
		}
	});
}
/** Marks the thunk `_catch` synthesises for a constant catch value. `Function.length` cannot tell that thunk from a user callback — rest and defaulted parameters both report arity 0 — and a user callback reads `ctx.error`, whose issues only finalize correctly against the caller's per-parse error map. Provenance can say what arity cannot. A plain string key rather than `Symbol.for`, whose call at module scope no bundler can prove pure — the same shape that anchored `urlCanParse` into every build. */
const CONSTANT_CATCH = "~constantCatch";
/** Wraps a constant catch value in a thunk tagged with {@link CONSTANT_CATCH}. */
function constantCatch(value) {
	const fn = () => value;
	fn[CONSTANT_CATCH] = true;
	return fn;
}
// node_modules/zod/v4/core/core.js
var _a$1;
const _zodDesc = {
	value: void 0,
	enumerable: false
};
let _E = "captureStackTrace" in Error ? Error : null;
function newError(Definition) {
	const E = _E;
	if (E) {
		const saved = E.stackTraceLimit;
		if (typeof saved === "number") {
			try {
				E.stackTraceLimit = 0;
			} catch {
				_E = null;
				return new Definition();
			}
			try {
				return new Definition();
			} finally {
				E.stackTraceLimit = saved;
			}
		}
	}
	return new Definition();
}
/* @__NO_SIDE_EFFECTS__ */
function $constructor(name, initializer, proto, params) {
	const zodProto = {};
	function Internals(def) {
		this.def = def;
		this.constr = _;
		this.traits = /* @__PURE__ */ new Set();
	}
	Internals.prototype = zodProto;
	const protoMembers = proto;
	const initialized = protoMembers && /* @__PURE__ */ new WeakSet();
	function init(inst, def) {
		if (!inst._zod) {
			_zodDesc.value = new Internals(def);
			try {
				Object.defineProperty(inst, "_zod", _zodDesc);
			} finally {
				_zodDesc.value = void 0;
			}
		} else if (inst._zod.traits.has(name)) return;
		inst._zod.traits.add(name);
		initializer(inst, def);
		if (initialized) {
			const own = Object.getPrototypeOf(inst);
			const ctorProto = inst._zod.constr.prototype;
			let up = own;
			while (up && up !== ctorProto) up = Object.getPrototypeOf(up);
			const target = up ?? own;
			if (!initialized.has(target)) {
				initialized.add(target);
				members(target, protoMembers);
			}
		}
		const proto = _.prototype;
		for (const k in proto) {
			if (!Object.prototype.hasOwnProperty.call(proto, k)) continue;
			if (!(k in inst)) inst[k] = proto[k].bind(inst);
		}
	}
	const Parent = params?.Parent ?? Object;
	class Definition extends Parent {}
	Object.defineProperty(Definition, "name", { value: name });
	function _(def) {
		const inst = params?.Parent ? newError(Definition) : this;
		init(inst, def);
		const deferred = inst._zod.deferred;
		if (deferred) {
			for (const fn of deferred) fn();
			inst._zod.deferred = void 0;
		}
		const pp = globalThis.__zod_globalConfig?.postProcessor;
		if (pp) pp(inst);
		return inst;
	}
	Object.defineProperty(_, "init", { value: init });
	Object.defineProperty(_, Symbol.hasInstance, { value: (inst) => {
		if (params?.Parent && inst instanceof params.Parent) return true;
		return inst?._zod?.traits?.has(name);
	} });
	Object.defineProperty(_, "name", { value: name });
	return _;
}
var $ZodAsyncError = class extends Error {
	constructor() {
		super(`Encountered Promise during synchronous parse. Use .parseAsync() instead.`);
	}
};
var $ZodEncodeError = class extends Error {
	constructor(name) {
		super(`Encountered unidirectional transform during encode: ${name}`);
		this.name = "ZodEncodeError";
	}
};
(_a$1 = globalThis).__zod_globalConfig ?? (_a$1.__zod_globalConfig = {});
const globalConfig = globalThis.__zod_globalConfig;
function config(newConfig) {
	if (newConfig) Object.assign(globalConfig, newConfig);
	return globalConfig;
}
// node_modules/zod/v4/core/errors.js
function _getMessage() {
	const internals = this._zod;
	internals.message ?? (internals.message = JSON.stringify(internals.def, jsonStringifyReplacer, 2));
	return internals.message;
}
function _setMessage(value) {
	this._zod.message = value;
}
const _messageDesc = {
	get: _getMessage,
	set: _setMessage,
	enumerable: true,
	configurable: true
};
const _issuesDesc = {
	value: void 0,
	enumerable: false
};
const _installedToString = /* @__PURE__ */ new WeakSet([Object.prototype, Error.prototype]);
const initializer$1 = (inst, def) => {
	inst.name = "$ZodError";
	_issuesDesc.value = def;
	Object.defineProperty(inst, "issues", _issuesDesc);
	_issuesDesc.value = void 0;
	Object.defineProperty(inst, "message", _messageDesc);
	const proto = Object.getPrototypeOf(inst);
	if (!_installedToString.has(proto)) {
		_installedToString.add(proto);
		Object.defineProperty(proto, "toString", {
			configurable: true,
			enumerable: false,
			get() {
				const value = () => this.message;
				Object.defineProperty(this, "toString", {
					value,
					configurable: true,
					writable: true
				});
				return value;
			},
			set(value) {
				Object.defineProperty(this, "toString", {
					value,
					configurable: true,
					writable: true
				});
			}
		});
	}
};
const $ZodError = /* @__PURE__ */ $constructor("$ZodError", initializer$1);
/** Get-or-create `obj[key]` as an own data property. A path segment naming an inherited member
* ("toString", "constructor") would otherwise read through to the prototype, and assigning
* "__proto__" would hit the setter instead of creating a key. */
function node(obj, key, make) {
	if (!Object.prototype.hasOwnProperty.call(obj, key)) {
		if (key === "__proto__") Object.defineProperty(obj, key, {
			value: make(),
			writable: true,
			enumerable: true,
			configurable: true
		});
		else obj[key] = make();
	}
	return obj[key];
}
function flattenError(error, mapper = (issue) => issue.message) {
	const fieldErrors = {};
	const formErrors = [];
	for (const sub of error.issues) if (sub.path.length > 0) node(fieldErrors, sub.path[0], () => []).push(mapper(sub));
	else formErrors.push(mapper(sub));
	return {
		formErrors,
		fieldErrors
	};
}
function formatError(error, mapper = (issue) => issue.message) {
	const fieldErrors = { _errors: [] };
	const processError = (error, path = []) => {
		for (const issue of error.issues) if (issue.code === "invalid_union" && issue.errors.length) issue.errors.map((issues) => processError({ issues }, [...path, ...issue.path]));
		else if (issue.code === "invalid_key") processError({ issues: issue.issues }, [...path, ...issue.path]);
		else if (issue.code === "invalid_element") processError({ issues: issue.issues }, [...path, ...issue.path]);
		else {
			const fullpath = [...path, ...issue.path];
			if (fullpath.length === 0) fieldErrors._errors.push(mapper(issue));
			else {
				let curr = fieldErrors;
				let i = 0;
				while (i < fullpath.length) {
					const el = fullpath[i];
					const terminal = i === fullpath.length - 1;
					if (el === "_errors") {
						if (terminal) curr._errors.push(mapper(issue));
						i++;
						continue;
					}
					if (!Object.prototype.hasOwnProperty.call(curr, el)) Object.defineProperty(curr, el, {
						value: { _errors: [] },
						enumerable: true,
						writable: true,
						configurable: true
					});
					const node = curr[el];
					if (terminal) node._errors.push(mapper(issue));
					curr = node;
					i++;
				}
			}
		}
	};
	processError(error);
	return fieldErrors;
}
// node_modules/zod/v4/core/parse.js
function finalizeParams(callee, params) {
	return {
		callee: params?.callee ?? callee,
		Err: params?.Err
	};
}
const _parse = (_Err) => {
	const fn = (schema, value, _ctx, _params) => {
		const ctx = _ctx ? {
			..._ctx,
			async: false
		} : { async: false };
		const result = schema._zod.run({
			value,
			issues: []
		}, ctx);
		if (result instanceof Promise) throw new $ZodAsyncError();
		if (result.issues.length) {
			const e = new ((_params?.Err) ?? _Err)(result.issues.map((iss) => finalizeIssue(iss, ctx, config())));
			captureStackTrace(e, _params?.callee ?? fn);
			throw e;
		}
		return result.value;
	};
	return fn;
};
const _parseAsync = (_Err) => {
	const fn = async (schema, value, _ctx, params) => {
		const ctx = _ctx ? {
			..._ctx,
			async: true
		} : { async: true };
		let result = schema._zod.run({
			value,
			issues: []
		}, ctx);
		if (result instanceof Promise) result = await result;
		if (result.issues.length) {
			const e = new ((params?.Err) ?? _Err)(result.issues.map((iss) => finalizeIssue(iss, ctx, config())));
			captureStackTrace(e, params?.callee ?? fn);
			throw e;
		}
		return result.value;
	};
	return fn;
};
const _safeParse = (_Err) => (schema, value, _ctx) => {
	const ctx = _ctx ? {
		..._ctx,
		async: false
	} : { async: false };
	const result = schema._zod.run({
		value,
		issues: []
	}, ctx);
	if (result instanceof Promise) throw new $ZodAsyncError();
	return result.issues.length ? failure(_Err, result.issues, ctx) : {
		success: true,
		data: result.value
	};
};
function failure(Err, issues, ctx) {
	let error;
	return {
		success: false,
		get error() {
			if (!error) {
				error = new Err(issues.map((iss) => finalizeIssue(iss, ctx, config())));
				issues = void 0;
				ctx = void 0;
			}
			return error;
		},
		set error(e) {
			error = e;
			issues = void 0;
			ctx = void 0;
		}
	};
}
const _safeParseAsync = (_Err) => async (schema, value, _ctx) => {
	const ctx = _ctx ? {
		..._ctx,
		async: true
	} : { async: true };
	let result = schema._zod.run({
		value,
		issues: []
	}, ctx);
	if (result instanceof Promise) result = await result;
	return result.issues.length ? failure(_Err, result.issues, ctx) : {
		success: true,
		data: result.value
	};
};
const COMPILE_INVALID = /* @__PURE__ */ Symbol.for("zod.compile.invalid");
const COMPILE_FALLBACK = /* @__PURE__ */ Symbol.for("zod.compile.fallback");
const validate = ((schema, value, _ctx) => {
	const validator = schema._zod.bag.validator;
	if (validator !== void 0) {
		if (validator(value) !== COMPILE_INVALID) return true;
		if (validator.definite === true && _ctx === void 0) return false;
	}
	return validateFallback(schema, value, _ctx);
});
function validateFallback(schema, value, _ctx) {
	const ctx = _ctx ? {
		..._ctx,
		async: false,
		abortEarly: true
	} : {
		async: false,
		abortEarly: true
	};
	const fallbackRun = schema._zod.bag.fallbackRun;
	let result;
	if (fallbackRun) {
		ctx[COMPILE_FALLBACK] = true;
		result = fallbackRun({
			value,
			issues: []
		}, ctx);
	} else result = schema._zod.run({
		value,
		issues: []
	}, ctx);
	if (result instanceof Promise) throw new $ZodAsyncError();
	return result.issues.length === 0;
}
const validateAsync$1 = async (schema, value, _ctx) => {
	const ctx = _ctx ? {
		..._ctx,
		async: true,
		abortEarly: true
	} : {
		async: true,
		abortEarly: true
	};
	let result = schema._zod.run({
		value,
		issues: []
	}, ctx);
	if (result instanceof Promise) result = await result;
	return result.issues.length === 0;
};
const _encode = (_Err) => {
	const parse = _parse(_Err);
	const fn = (schema, value, _ctx, _params) => {
		const ctx = _ctx ? {
			..._ctx,
			direction: "backward"
		} : { direction: "backward" };
		return parse(schema, value, ctx, finalizeParams(fn, _params));
	};
	return fn;
};
const _decode = (_Err) => {
	const parse = _parse(_Err);
	const fn = (schema, value, _ctx, _params) => {
		return parse(schema, value, _ctx, finalizeParams(fn, _params));
	};
	return fn;
};
const _encodeAsync = (_Err) => {
	const parseAsync = _parseAsync(_Err);
	const fn = async (schema, value, _ctx, _params) => {
		const ctx = _ctx ? {
			..._ctx,
			direction: "backward"
		} : { direction: "backward" };
		return await parseAsync(schema, value, ctx, finalizeParams(fn, _params));
	};
	return fn;
};
const _decodeAsync = (_Err) => {
	const parseAsync = _parseAsync(_Err);
	const fn = async (schema, value, _ctx, _params) => {
		return await parseAsync(schema, value, _ctx, finalizeParams(fn, _params));
	};
	return fn;
};
const _safeEncode = (_Err) => (schema, value, _ctx) => {
	const ctx = _ctx ? {
		..._ctx,
		direction: "backward"
	} : { direction: "backward" };
	return _safeParse(_Err)(schema, value, ctx);
};
const _safeDecode = (_Err) => (schema, value, _ctx) => {
	return _safeParse(_Err)(schema, value, _ctx);
};
const _safeEncodeAsync = (_Err) => async (schema, value, _ctx) => {
	const ctx = _ctx ? {
		..._ctx,
		direction: "backward"
	} : { direction: "backward" };
	return _safeParseAsync(_Err)(schema, value, ctx);
};
const _safeDecodeAsync = (_Err) => async (schema, value, _ctx) => {
	return _safeParseAsync(_Err)(schema, value, _ctx);
};
// node_modules/zod/v4/core/regexes.js
/**
* @deprecated CUID v1 is deprecated by its authors due to information leakage
* (timestamps embedded in the id). Use {@link cuid2} instead.
* See https://github.com/paralleldrive/cuid.
*/
const cuid = /^[cC][0-9a-z]{6,}$/;
const cuid2 = /^[0-9a-z]+$/;
const ulid = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/;
const xid = /^[0-9a-vA-V]{20}$/;
const ksuid = /^[A-Za-z0-9]{27}$/;
const nanoid = /^[a-zA-Z0-9_-]{21}$/;
function nanoidOfLength(length) {
	return new RegExp(`^[a-zA-Z0-9_-]{${length}}$`);
}
/** ISO 8601-1 duration regex. Does not support the 8601-2 extensions like negative durations or fractional/negative components. */
const duration = /^P(?:(\d+W)|(?!.*W)(?=\d|T\d)(\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+([.,]\d+)?S)?)?)$/;
/** A regex for any UUID-like identifier: 8-4-4-4-12 hex pattern */
const guid = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
/** Returns a regex for validating an RFC 9562/4122 UUID.
*
* @param version Optionally specify a version 1-8. If no version is specified, all versions are supported. */
const uuid = (version) => {
	if (!version) return /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
	return new RegExp(`^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-${version}[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$`);
};
/** Practical email validation */
const email = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
const _emoji$1 = `^(?=[\\s\\S]*[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\u20E3])[\\p{Extended_Pictographic}\\p{Emoji_Component}]+$`;
function emoji() {
	return new RegExp(_emoji$1, "u");
}
const ipv4 = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
const ipv6 = /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))$/;
const cidrv4 = /^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/([0-9]|[1-2][0-9]|3[0-2])$/;
const cidrv6 = /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
const base64 = /^$|^(?:[0-9a-zA-Z+/]{4})*(?:(?:[0-9a-zA-Z+/]{2}==)|(?:[0-9a-zA-Z+/]{3}=))?$/;
const base64url = /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2,3})?$/;
const httpProtocol = /^https?$/;
const e164 = /^\+[1-9]\d{6,14}$/;
const dateSource = `(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))`;
/** Anchors a pattern source. The interpolation lives here rather than at the call site because
* esbuild will not drop a `@__PURE__` call whose own argument interpolates a variable, but it
* will drop `anchor(dateSource)`. Keeping it inline pinned `date` into every bundle. */
function anchor(source) {
	return new RegExp(`^${source}$`);
}
const date = /*@__PURE__*/ anchor(dateSource);
function timeSource(args) {
	const hhmm = `(?:[01]\\d|2[0-3]):[0-5]\\d`;
	return typeof args.precision === "number" ? args.precision === -1 ? `${hhmm}` : args.precision === 0 ? `${hhmm}:[0-5]\\d` : `${hhmm}:[0-5]\\d\\.\\d{${args.precision}}` : args.seconds ? `${hhmm}:[0-5]\\d(?:\\.\\d+)?` : `${hhmm}(?::[0-5]\\d(?:\\.\\d+)?)?`;
}
function time(args) {
	return new RegExp(`^${timeSource(args)}$`);
}
function datetime(args) {
	const opts = ["Z"];
	if (args.offset) opts.push(`([+-](?:[01]\\d|2[0-3]):[0-5]\\d)`);
	const qualified = `${timeSource({
		precision: args.precision,
		seconds: true
	})}(?:${opts.join("|")})`;
	const timeRegex = args.local ? `${qualified}|${timeSource({ precision: args.precision })}` : qualified;
	return new RegExp(`^${dateSource}T(?:${timeRegex})$`);
}
const anyString = /^[\s\S]{0,}$/;
const number$1 = /^-?\d+(?:\.\d+)?$/;
const boolean$1 = /^(?:true|false)$/i;
const lowercase = /^[^A-Z]*$/;
const uppercase = /^[^a-z]*$/;
// node_modules/zod/v4/core/checks.js
const $ZodCheck = /*@__PURE__*/ $constructor("$ZodCheck", (inst, def) => {
	var _a;
	inst._zod ?? (inst._zod = {});
	inst._zod.def = def;
	(_a = inst._zod).onattach ?? (_a.onattach = []);
});
/** Default `when` for length-based checks: run only on non-nullish values with a `length`. */
const _whenHasLength = (payload) => {
	const val = payload.value;
	return !nullish(val) && val.length !== void 0;
};
const numericOriginMap = {
	number: "number",
	bigint: "bigint",
	object: "date"
};
const $ZodCheckLessThan = /*@__PURE__*/ $constructor("$ZodCheckLessThan", (inst, def) => {
	$ZodCheck.init(inst, def);
	const origin = numericOriginMap[typeof def.value];
	inst._zod.check = (payload) => {
		if (def.inclusive ? payload.value <= def.value : payload.value < def.value) return;
		payload.issues.push({
			origin: numericOriginMap[typeof payload.value] ?? origin,
			code: "too_big",
			maximum: typeof def.value === "object" ? def.value.getTime() : def.value,
			input: payload.value,
			inclusive: def.inclusive,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckGreaterThan = /*@__PURE__*/ $constructor("$ZodCheckGreaterThan", (inst, def) => {
	$ZodCheck.init(inst, def);
	const origin = numericOriginMap[typeof def.value];
	inst._zod.check = (payload) => {
		if (def.inclusive ? payload.value >= def.value : payload.value > def.value) return;
		payload.issues.push({
			origin: numericOriginMap[typeof payload.value] ?? origin,
			code: "too_small",
			minimum: typeof def.value === "object" ? def.value.getTime() : def.value,
			input: payload.value,
			inclusive: def.inclusive,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckMultipleOf = /*@__PURE__*/ $constructor("$ZodCheckMultipleOf", (inst, def) => {
	$ZodCheck.init(inst, def);
	inst._zod.check = (payload) => {
		if (typeof payload.value !== typeof def.value) throw new Error("Cannot mix number and bigint in multiple_of check.");
		if (typeof payload.value === "bigint" ? def.value !== BigInt(0) && payload.value % def.value === BigInt(0) : floatSafeRemainder(payload.value, def.value) === 0) return;
		payload.issues.push({
			origin: typeof payload.value,
			code: "not_multiple_of",
			divisor: def.value,
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckNumberFormat = /*@__PURE__*/ $constructor("$ZodCheckNumberFormat", (inst, def) => {
	$ZodCheck.init(inst, def);
	def.format = def.format || "float64";
	const isInt = def.format?.includes("int");
	const origin = isInt ? "int" : "number";
	const [minimum, maximum] = NUMBER_FORMAT_RANGES[def.format];
	inst._zod.check = (payload) => {
		const input = payload.value;
		if (isInt) {
			if (!Number.isInteger(input)) {
				payload.issues.push({
					expected: origin,
					format: def.format,
					code: "invalid_type",
					continue: false,
					input,
					inst
				});
				return;
			}
			if (!Number.isSafeInteger(input)) {
				if (input > 0) payload.issues.push({
					input,
					code: "too_big",
					maximum: Number.MAX_SAFE_INTEGER,
					note: "Integers must be within the safe integer range.",
					inst,
					origin,
					inclusive: true,
					continue: !def.abort
				});
				else payload.issues.push({
					input,
					code: "too_small",
					minimum: Number.MIN_SAFE_INTEGER,
					note: "Integers must be within the safe integer range.",
					inst,
					origin,
					inclusive: true,
					continue: !def.abort
				});
				return;
			}
		}
		if (input < minimum) payload.issues.push({
			origin: "number",
			input,
			code: "too_small",
			minimum,
			inclusive: true,
			inst,
			continue: !def.abort
		});
		if (input > maximum) payload.issues.push({
			origin: "number",
			input,
			code: "too_big",
			maximum,
			inclusive: true,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckMaxLength = /*@__PURE__*/ $constructor("$ZodCheckMaxLength", (inst, def) => {
	var _a;
	$ZodCheck.init(inst, def);
	(_a = inst._zod.def).when ?? (_a.when = _whenHasLength);
	inst._zod.check = (payload) => {
		const input = payload.value;
		const units = input.length;
		if ((typeof input === "string" && units > def.maximum ? codePointLength(input) : units) <= def.maximum) return;
		const origin = getLengthableOrigin(input);
		payload.issues.push({
			origin,
			code: "too_big",
			maximum: def.maximum,
			inclusive: true,
			input,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckMinLength = /*@__PURE__*/ $constructor("$ZodCheckMinLength", (inst, def) => {
	var _a;
	$ZodCheck.init(inst, def);
	(_a = inst._zod.def).when ?? (_a.when = _whenHasLength);
	inst._zod.check = (payload) => {
		const input = payload.value;
		const units = input.length;
		if ((typeof input === "string" && units >= def.minimum && units < def.minimum * 2 ? codePointLength(input) : units) >= def.minimum) return;
		const origin = getLengthableOrigin(input);
		payload.issues.push({
			origin,
			code: "too_small",
			minimum: def.minimum,
			inclusive: true,
			input,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckLengthEquals = /*@__PURE__*/ $constructor("$ZodCheckLengthEquals", (inst, def) => {
	var _a;
	$ZodCheck.init(inst, def);
	(_a = inst._zod.def).when ?? (_a.when = _whenHasLength);
	inst._zod.check = (payload) => {
		const input = payload.value;
		const units = input.length;
		const length = typeof input === "string" && units >= def.length && units <= def.length * 2 ? codePointLength(input) : units;
		if (length === def.length) return;
		const origin = getLengthableOrigin(input);
		const tooBig = length > def.length;
		payload.issues.push({
			origin,
			...tooBig ? {
				code: "too_big",
				maximum: def.length
			} : {
				code: "too_small",
				minimum: def.length
			},
			inclusive: true,
			exact: true,
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckStringFormat = /*@__PURE__*/ $constructor("$ZodCheckStringFormat", (inst, def) => {
	var _a, _b;
	$ZodCheck.init(inst, def);
	if (def.pattern) (_a = inst._zod).check ?? (_a.check = (payload) => {
		def.pattern.lastIndex = 0;
		if (def.pattern.test(payload.value)) return;
		payload.issues.push({
			origin: "string",
			code: "invalid_format",
			format: def.format,
			input: payload.value,
			...def.pattern ? { pattern: def.pattern.toString() } : {},
			inst,
			continue: !def.abort
		});
	});
	else (_b = inst._zod).check ?? (_b.check = () => {});
});
const $ZodCheckRegex = /*@__PURE__*/ $constructor("$ZodCheckRegex", (inst, def) => {
	$ZodCheckStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		def.pattern.lastIndex = 0;
		if (def.pattern.test(payload.value)) return;
		payload.issues.push({
			origin: "string",
			code: "invalid_format",
			format: "regex",
			input: payload.value,
			pattern: def.pattern.toString(),
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckLowerCase = /*@__PURE__*/ $constructor("$ZodCheckLowerCase", (inst, def) => {
	def.pattern ?? (def.pattern = lowercase);
	$ZodCheckStringFormat.init(inst, def);
});
const $ZodCheckUpperCase = /*@__PURE__*/ $constructor("$ZodCheckUpperCase", (inst, def) => {
	def.pattern ?? (def.pattern = uppercase);
	$ZodCheckStringFormat.init(inst, def);
});
const $ZodCheckIncludes = /*@__PURE__*/ $constructor("$ZodCheckIncludes", (inst, def) => {
	$ZodCheck.init(inst, def);
	const escapedRegex = escapeRegex(def.includes);
	def.pattern = new RegExp(typeof def.position === "number" ? `^.{${def.position},}${escapedRegex}` : escapedRegex);
	inst._zod.check = (payload) => {
		if (payload.value.includes(def.includes, def.position)) return;
		payload.issues.push({
			origin: "string",
			code: "invalid_format",
			format: "includes",
			includes: def.includes,
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckStartsWith = /*@__PURE__*/ $constructor("$ZodCheckStartsWith", (inst, def) => {
	$ZodCheck.init(inst, def);
	const pattern = new RegExp(`^${escapeRegex(def.prefix)}.*`);
	def.pattern ?? (def.pattern = pattern);
	inst._zod.check = (payload) => {
		if (payload.value.startsWith(def.prefix)) return;
		payload.issues.push({
			origin: "string",
			code: "invalid_format",
			format: "starts_with",
			prefix: def.prefix,
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckEndsWith = /*@__PURE__*/ $constructor("$ZodCheckEndsWith", (inst, def) => {
	$ZodCheck.init(inst, def);
	const pattern = new RegExp(`.*${escapeRegex(def.suffix)}$`);
	def.pattern ?? (def.pattern = pattern);
	inst._zod.check = (payload) => {
		if (payload.value.endsWith(def.suffix)) return;
		payload.issues.push({
			origin: "string",
			code: "invalid_format",
			format: "ends_with",
			suffix: def.suffix,
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCheckOverwrite = /*@__PURE__*/ $constructor("$ZodCheckOverwrite", (inst, def) => {
	$ZodCheck.init(inst, def);
	inst._zod.check = (payload) => {
		payload.value = def.tx(payload.value);
	};
});
// node_modules/zod/v4/core/doc.js
var Doc = class {
	constructor(args = [], closed = {}) {
		this.content = [];
		this.indent = 0;
		this.args = args;
		this.closed = closed;
	}
	indented(fn) {
		this.indent += 1;
		try {
			fn(this);
		} finally {
			this.indent -= 1;
		}
	}
	write(arg) {
		if (typeof arg === "function") {
			arg(this, { execution: "sync" });
			arg(this, { execution: "async" });
			return;
		}
		const lines = arg.split("\n").filter((x) => x);
		const minIndent = Math.min(...lines.map((x) => x.length - x.trimStart().length));
		const dedented = lines.map((x) => x.slice(minIndent)).map((x) => " ".repeat(this.indent * 2) + x);
		for (const line of dedented) this.content.push(line);
	}
	compile() {
		const F = Function;
		const content = this?.content ?? [``];
		return new F(...Object.keys(this.closed), `return function (${this.args.join(", ")}) {\n${content.join("\n")}\n};`)(...Object.values(this.closed));
	}
};
// node_modules/zod/v4/core/versions.js
const version = {
	major: 4,
	minor: 6,
	patch: 7
};
// node_modules/zod/v4/core/schemas.js
const $ZodType = /*@__PURE__*/ $constructor("$ZodType", (inst, def) => {
	var _a;
	inst ?? (inst = {});
	inst._zod.def = def;
	inst._zod.bag = inst._zod.bag || {};
	inst._zod.version = version;
	const defChecks = inst._zod.def.checks;
	const checks = inst._zod.traits.has("$ZodCheck") ? [inst, ...defChecks ?? []] : defChecks?.length ? [...defChecks] : [];
	for (const ch of checks) for (const fn of ch._zod.onattach) fn(inst);
	if (checks.length === 0) {
		(_a = inst._zod).deferred ?? (_a.deferred = []);
		inst._zod.deferred?.push(() => {
			inst._zod.run = inst._zod.parse;
		});
	} else {
		const runChecks = (payload, checks, ctx) => {
			if (payload.memo) return payload;
			let isAborted = aborted(payload);
			let asyncResult;
			for (const ch of checks) {
				if (ch._zod.def.when) {
					if (explicitlyAborted(payload)) continue;
					if (!ch._zod.def.when(payload)) continue;
				} else if (isAborted) continue;
				const currLen = payload.issues.length;
				const _ = ch._zod.check(payload);
				if (_ instanceof Promise && ctx?.async === false) throw new $ZodAsyncError();
				if (asyncResult || _ instanceof Promise) asyncResult = (asyncResult ?? Promise.resolve()).then(async () => {
					await _;
					if (payload.issues.length === currLen) return;
					attachSchema(payload.issues, currLen, inst);
					if (!isAborted) isAborted = aborted(payload, currLen);
				});
				else {
					if (payload.issues.length === currLen) continue;
					attachSchema(payload.issues, currLen, inst);
					if (!isAborted) isAborted = aborted(payload, currLen);
				}
			}
			if (asyncResult) return asyncResult.then(() => {
				return payload;
			});
			return payload;
		};
		const handleCanaryResult = (canary, payload, ctx) => {
			if (aborted(canary)) {
				canary.aborted = true;
				return canary;
			}
			const checkResult = runChecks(payload, checks, ctx);
			if (checkResult instanceof Promise) {
				if (ctx.async === false) throw new $ZodAsyncError();
				return checkResult.then((checkResult) => inst._zod.parse(checkResult, ctx));
			}
			return inst._zod.parse(checkResult, ctx);
		};
		inst._zod.run = (payload, ctx) => {
			if (ctx.skipChecks) return inst._zod.parse(payload, ctx);
			if (ctx.direction === "backward") {
				const canary = inst._zod.parse({
					value: payload.value,
					issues: []
				}, {
					...ctx,
					skipChecks: true
				});
				if (canary instanceof Promise) return canary.then((canary) => {
					return handleCanaryResult(canary, payload, ctx);
				});
				return handleCanaryResult(canary, payload, ctx);
			}
			const result = inst._zod.parse(payload, ctx);
			if (result instanceof Promise) {
				if (ctx.async === false) throw new $ZodAsyncError();
				return result.then((result) => runChecks(result, checks, ctx));
			}
			return runChecks(result, checks, ctx);
		};
	}
}, {
	get "~standard"() {
		return hide(this, "~standard", standardProps(this));
	},
	set "~standard"(value) {
		own(this, "~standard", value);
	}
});
/** The Standard Schema surface for `inst`. Shared so wrappers can extend it without forcing it. */
const toStandardResult = (r, ctx) => r.issues.length ? { issues: r.issues.map((iss) => finalizeIssue(iss, ctx, config())) } : { value: r.value };
async function validateAsync(inst, value) {
	const ctx = { async: true };
	return toStandardResult(await inst._zod.run({
		value,
		issues: []
	}, ctx), ctx);
}
function standardProps(inst) {
	return {
		validate: (value) => {
			const ctx = { async: false };
			try {
				const r = inst._zod.run({
					value,
					issues: []
				}, ctx);
				if (!(r instanceof Promise)) return toStandardResult(r, ctx);
			} catch (_) {}
			return validateAsync(inst, value);
		},
		vendor: "zod",
		version: 1
	};
}
const $ZodString = /*@__PURE__*/ $constructor("$ZodString", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.pattern = def.pattern ?? anyString;
	inst._zod.parse = (payload, _) => {
		if (def.coerce) try {
			payload.value = String(payload.value);
		} catch (_) {}
		if (typeof payload.value === "string") return payload;
		payload.issues.push({
			expected: "string",
			code: "invalid_type",
			input: payload.value,
			inst
		});
		return payload;
	};
});
const $ZodStringFormat = /*@__PURE__*/ $constructor("$ZodStringFormat", (inst, def) => {
	$ZodCheckStringFormat.init(inst, def);
	$ZodString.init(inst, def);
});
const $ZodGUID = /*@__PURE__*/ $constructor("$ZodGUID", (inst, def) => {
	def.pattern ?? (def.pattern = guid);
	$ZodStringFormat.init(inst, def);
});
const $ZodUUID = /*@__PURE__*/ $constructor("$ZodUUID", (inst, def) => {
	if (def.version) {
		const v = {
			v1: 1,
			v2: 2,
			v3: 3,
			v4: 4,
			v5: 5,
			v6: 6,
			v7: 7,
			v8: 8
		}[def.version];
		if (v === void 0) throw new Error(`Invalid UUID version: "${def.version}"`);
		def.pattern ?? (def.pattern = uuid(v));
	} else def.pattern ?? (def.pattern = uuid());
	$ZodStringFormat.init(inst, def);
});
const $ZodEmail = /*@__PURE__*/ $constructor("$ZodEmail", (inst, def) => {
	def.pattern ?? (def.pattern = email);
	$ZodStringFormat.init(inst, def);
});
function canParseURL(input) {
	try {
		if (typeof URL !== "undefined" && typeof URL.canParse === "function") return URL.canParse(input);
		new URL(input);
		return true;
	} catch {
		return false;
	}
}
function validateURL(trimmed, def) {
	if (!("normalize" in def) && !("hostname" in def) && !("protocol" in def)) return canParseURL(trimmed) || 2;
	return parseURLObject(trimmed, def);
}
/** Parses a URL while preserving the non-normalizing HTTP guard. */
function parseURLObject(trimmed, def) {
	if (!def.normalize && def.protocol?.source === httpProtocol.source && !/^https?:\/\//i.test(trimmed)) return 1;
	try {
		if (typeof URL !== "undefined") {
			const URLStatic = URL;
			if (typeof URLStatic.parse === "function") return URLStatic.parse(trimmed) ?? 2;
		}
		return new URL(trimmed);
	} catch {
		return 2;
	}
}
const asciiTabOrNewline = /[\t\n\r]/g;
/** The URL parser deletes every ASCII tab, LF and CR from its input before it parses, so `new URL("https://exa\nmple.com")` reports on `example.com`. Applying the same deletion to the returned value closes the half of that divergence which can move the host; the parser's other rewrite, stripping C0 controls at the edges, cannot. */
function stripTabAndNewline(value) {
	return value.replace(asciiTabOrNewline, "");
}
function urlHostnameOk(url, hostname) {
	hostname.lastIndex = 0;
	return hostname.test(url.hostname);
}
function urlProtocolOk(url, protocol) {
	protocol.lastIndex = 0;
	return protocol.test(url.protocol.endsWith(":") ? url.protocol.slice(0, -1) : url.protocol);
}
const $ZodURL = /*@__PURE__*/ $constructor("$ZodURL", (inst, def) => {
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		try {
			const trimmed = payload.value.trim();
			const url = validateURL(trimmed, def);
			if (url === 1) {
				payload.issues.push({
					code: "invalid_format",
					format: "url",
					note: "Invalid URL format",
					input: payload.value,
					inst,
					continue: !def.abort
				});
				return;
			}
			if (url === 2) {
				payload.issues.push({
					code: "invalid_format",
					format: "url",
					input: payload.value,
					inst,
					continue: !def.abort
				});
				return;
			}
			if (url === true) {
				payload.value = stripTabAndNewline(trimmed);
				return;
			}
			if (def.hostname && !urlHostnameOk(url, def.hostname)) payload.issues.push({
				code: "invalid_format",
				format: "url",
				note: "Invalid hostname",
				pattern: def.hostname.source,
				input: payload.value,
				inst,
				continue: !def.abort
			});
			if (def.protocol && !urlProtocolOk(url, def.protocol)) payload.issues.push({
				code: "invalid_format",
				format: "url",
				note: "Invalid protocol",
				pattern: def.protocol.source,
				input: payload.value,
				inst,
				continue: !def.abort
			});
			payload.value = def.normalize ? url.href : stripTabAndNewline(trimmed);
			return;
		} catch (_) {
			payload.issues.push({
				code: "invalid_format",
				format: "url",
				input: payload.value,
				inst,
				continue: !def.abort
			});
		}
	};
});
const $ZodEmoji = /*@__PURE__*/ $constructor("$ZodEmoji", (inst, def) => {
	def.pattern ?? (def.pattern = emoji());
	$ZodStringFormat.init(inst, def);
});
const $ZodNanoID = /*@__PURE__*/ $constructor("$ZodNanoID", (inst, def) => {
	if (def.length !== void 0 && (!Number.isInteger(def.length) || def.length < 1)) throw new Error(`Invalid nanoid length: ${def.length}`);
	def.pattern ?? (def.pattern = def.length === void 0 ? nanoid : nanoidOfLength(def.length));
	$ZodStringFormat.init(inst, def);
});
/**
* @deprecated CUID v1 is deprecated by its authors due to information leakage
* (timestamps embedded in the id). Use {@link $ZodCUID2} instead.
* See https://github.com/paralleldrive/cuid.
*/
const $ZodCUID = /*@__PURE__*/ $constructor("$ZodCUID", (inst, def) => {
	def.pattern ?? (def.pattern = cuid);
	$ZodStringFormat.init(inst, def);
});
const $ZodCUID2 = /*@__PURE__*/ $constructor("$ZodCUID2", (inst, def) => {
	def.pattern ?? (def.pattern = cuid2);
	$ZodStringFormat.init(inst, def);
});
const $ZodULID = /*@__PURE__*/ $constructor("$ZodULID", (inst, def) => {
	def.pattern ?? (def.pattern = ulid);
	$ZodStringFormat.init(inst, def);
});
const $ZodXID = /*@__PURE__*/ $constructor("$ZodXID", (inst, def) => {
	def.pattern ?? (def.pattern = xid);
	$ZodStringFormat.init(inst, def);
});
const $ZodKSUID = /*@__PURE__*/ $constructor("$ZodKSUID", (inst, def) => {
	def.pattern ?? (def.pattern = ksuid);
	$ZodStringFormat.init(inst, def);
});
const $ZodISODateTime = /*@__PURE__*/ $constructor("$ZodISODateTime", (inst, def) => {
	def.pattern ?? (def.pattern = datetime(def));
	$ZodStringFormat.init(inst, def);
});
const $ZodISODate = /*@__PURE__*/ $constructor("$ZodISODate", (inst, def) => {
	def.pattern ?? (def.pattern = date);
	$ZodStringFormat.init(inst, def);
});
const $ZodISOTime = /*@__PURE__*/ $constructor("$ZodISOTime", (inst, def) => {
	def.pattern ?? (def.pattern = time(def));
	$ZodStringFormat.init(inst, def);
});
const $ZodISODuration = /*@__PURE__*/ $constructor("$ZodISODuration", (inst, def) => {
	def.pattern ?? (def.pattern = duration);
	$ZodStringFormat.init(inst, def);
});
const $ZodIPv4 = /*@__PURE__*/ $constructor("$ZodIPv4", (inst, def) => {
	def.pattern ?? (def.pattern = ipv4);
	$ZodStringFormat.init(inst, def);
});
/** An IPv6 address is written with hex digits, colons and dots, and nothing else. The guard is what makes the check below an IPv6 check: `new URL("http://[...]")` parses an authority, not an address, so `@` and `\` re-delimit it and `"::@1\\"` validates against the host `0.0.0.1`. The URL parser also deletes ASCII tab, LF and CR rather than failing, which is how `"::1\n"` validated as `::1`. */
const ipv6Alphabet = /^[0-9a-fA-F:.]+$/;
function isValidIPv6(value) {
	if (!ipv6Alphabet.test(value)) return false;
	return canParseURL(`http://[${value}]`);
}
const $ZodIPv6 = /*@__PURE__*/ $constructor("$ZodIPv6", (inst, def) => {
	def.pattern ?? (def.pattern = ipv6);
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		if (!isValidIPv6(payload.value)) payload.issues.push({
			code: "invalid_format",
			format: "ipv6",
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodCIDRv4 = /*@__PURE__*/ $constructor("$ZodCIDRv4", (inst, def) => {
	def.pattern ?? (def.pattern = cidrv4);
	$ZodStringFormat.init(inst, def);
});
function isValidCIDRv6(value) {
	const parts = value.split("/");
	if (parts.length !== 2) return false;
	const [address, prefix] = parts;
	if (!prefix) return false;
	const prefixNum = Number(prefix);
	if (`${prefixNum}` !== prefix) return false;
	if (prefixNum < 0 || prefixNum > 128) return false;
	return isValidIPv6(address);
}
const $ZodCIDRv6 = /*@__PURE__*/ $constructor("$ZodCIDRv6", (inst, def) => {
	def.pattern ?? (def.pattern = cidrv6);
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		if (!isValidCIDRv6(payload.value)) payload.issues.push({
			code: "invalid_format",
			format: "cidrv6",
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
function isValidBase64(data) {
	if (data === "") return true;
	if (/\s/.test(data)) return false;
	if (data.length % 4 !== 0) return false;
	try {
		atob(data);
		return true;
	} catch {
		return false;
	}
}
const base64Charset = /^[0-9a-zA-Z+/]*={0,2}$/;
const $ZodBase64 = /*@__PURE__*/ $constructor("$ZodBase64", (inst, def) => {
	def.pattern ?? (def.pattern = base64Charset);
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		if (isValidBase64(payload.value)) return;
		payload.issues.push({
			code: "invalid_format",
			format: "base64",
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const base64urlCharset = /^[A-Za-z0-9_-]*$/;
function isValidBase64URL(data) {
	if (!base64urlCharset.test(data)) return false;
	const base64 = data.replace(/[-_]/g, (c) => c === "-" ? "+" : "/");
	return isValidBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
}
const $ZodBase64URL = /*@__PURE__*/ $constructor("$ZodBase64URL", (inst, def) => {
	def.pattern ?? (def.pattern = base64urlCharset);
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		if (isValidBase64URL(payload.value)) return;
		payload.issues.push({
			code: "invalid_format",
			format: "base64url",
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodE164 = /*@__PURE__*/ $constructor("$ZodE164", (inst, def) => {
	def.pattern ?? (def.pattern = e164);
	$ZodStringFormat.init(inst, def);
});
function isValidJWT(token, algorithm = null) {
	try {
		const tokensParts = token.split(".");
		if (tokensParts.length !== 3) return false;
		const [header] = tokensParts;
		if (!header) return false;
		const parsedHeader = JSON.parse(atob(header));
		if ("typ" in parsedHeader && parsedHeader?.typ !== "JWT") return false;
		if (!parsedHeader.alg) return false;
		if (algorithm && (!("alg" in parsedHeader) || parsedHeader.alg !== algorithm)) return false;
		return true;
	} catch {
		return false;
	}
}
const $ZodJWT = /*@__PURE__*/ $constructor("$ZodJWT", (inst, def) => {
	$ZodStringFormat.init(inst, def);
	inst._zod.check = (payload) => {
		if (isValidJWT(payload.value, def.alg)) return;
		payload.issues.push({
			code: "invalid_format",
			format: "jwt",
			input: payload.value,
			inst,
			continue: !def.abort
		});
	};
});
const $ZodNumber = /*@__PURE__*/ $constructor("$ZodNumber", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.pattern = number$1;
	inst._zod.parse = (payload, _ctx) => {
		if (def.coerce) try {
			payload.value = Number(payload.value);
		} catch (_) {}
		const input = payload.value;
		if (typeof input === "number" && !Number.isNaN(input) && Number.isFinite(input)) return payload;
		const received = typeof input === "number" ? Number.isNaN(input) ? "NaN" : !Number.isFinite(input) ? String(input) : void 0 : void 0;
		payload.issues.push({
			expected: "number",
			code: "invalid_type",
			input,
			inst,
			...received ? { received } : {}
		});
		return payload;
	};
});
const $ZodNumberFormat = /*@__PURE__*/ $constructor("$ZodNumberFormat", (inst, def) => {
	$ZodCheckNumberFormat.init(inst, def);
	$ZodNumber.init(inst, def);
});
const $ZodBoolean = /*@__PURE__*/ $constructor("$ZodBoolean", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.pattern = boolean$1;
	inst._zod.parse = (payload, _ctx) => {
		if (def.coerce) try {
			payload.value = Boolean(payload.value);
		} catch (_) {}
		const input = payload.value;
		if (typeof input === "boolean") return payload;
		payload.issues.push({
			expected: "boolean",
			code: "invalid_type",
			input,
			inst
		});
		return payload;
	};
});
const $ZodUnknown = /*@__PURE__*/ $constructor("$ZodUnknown", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.parse = (payload) => payload;
});
const $ZodNever = /*@__PURE__*/ $constructor("$ZodNever", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.parse = (payload, _ctx) => {
		payload.issues.push({
			expected: "never",
			code: "invalid_type",
			input: payload.value,
			inst
		});
		return payload;
	};
});
function capSize(inst, size) {
	const caps = sizeCaps(inst._zod.def.checks);
	if (!caps.length) return;
	const cap = Math.min(...caps.map((c) => c[0]));
	const parse = inst._zod.parse;
	inst._zod.parse = (payload, ctx) => {
		const n = size(payload.value);
		if (n > cap && !ctx?.skipChecks && ctx?.direction !== "backward") {
			for (const [max, ch] of sizeCaps(inst._zod.def.checks)) if (n > max && ch._zod.def.when(payload)) {
				const start = payload.issues.length;
				ch._zod.check(payload);
				payload.issues[start].continue = false;
				attachSchema(payload.issues, start, inst);
				return payload;
			}
		}
		return parse(payload, ctx);
	};
}
const arraySize = (input) => Array.isArray(input) ? input.length : -1;
function handleArrayResult(result, final, index) {
	if (result.issues.length) final.issues.push(...prefixIssues(index, result.issues));
	final.value[index] = result.value;
}
const $ZodArray = /*@__PURE__*/ $constructor("$ZodArray", (inst, def) => {
	$ZodType.init(inst, def);
	const memo = globalConfig.memoizer;
	memo?.attach(inst);
	inst._zod.parse = (payload, ctx) => {
		const input = payload.value;
		if (!Array.isArray(input)) {
			payload.issues.push({
				expected: "array",
				code: "invalid_type",
				input,
				inst
			});
			return payload;
		}
		payload.value = memo ? memo.alloc(inst, payload, Array(input.length), ctx) : Array(input.length);
		const proms = [];
		const abortEarly = ctx?.abortEarly;
		for (let i = 0; i < input.length; i++) {
			const item = input[i];
			const result = def.element._zod.run({
				value: item,
				issues: []
			}, ctx);
			if (result instanceof Promise) proms.push(result.then((result) => handleArrayResult(result, payload, i)));
			else {
				handleArrayResult(result, payload, i);
				if (abortEarly && result.issues.length !== 0 && aborted(result)) break;
			}
		}
		if (proms.length) return Promise.all(proms).then(() => payload);
		return payload;
	};
	capSize(inst, arraySize);
});
function handlePropertyResult(result, final, key, input, optin, optout) {
	const isPresent = key in input;
	const isOptionalOut = optout === "optional";
	if (!isPresent && isOptionalOut && optin === "optional") return;
	if (result.issues.length) {
		if (optin !== void 0 && isOptionalOut && !isPresent) return;
		final.issues.push(...prefixIssues(key, result.issues));
	}
	if (!isPresent && optin === void 0) {
		if (!result.issues.length) final.issues.push({
			code: "invalid_type",
			expected: "nonoptional",
			input: void 0,
			path: [key]
		});
		return;
	}
	if (result.value === void 0) {
		if (isPresent || optin === "defaulted" && !isOptionalOut) final.value[key] = void 0;
	} else final.value[key] = result.value;
}
const NO_SYMBOL_KEYS = [];
function normalizeDef(def) {
	const keys = Object.keys(def.shape);
	const ownSymbols = Object.getOwnPropertySymbols(def.shape);
	const symbolKeys = ownSymbols.length ? ownSymbols : NO_SYMBOL_KEYS;
	const allKeys = symbolKeys.length ? [...keys, ...symbolKeys] : keys;
	for (const k of allKeys) if (!def.shape?.[k]?._zod?.traits?.has("$ZodType")) throw new Error(`Invalid element at key "${String(k)}": expected a Zod schema`);
	const okeys = optionalKeys(def.shape);
	return {
		...def,
		allKeys,
		symbolKeys,
		keySet: new Set(keys),
		numKeys: keys.length,
		optionalKeys: new Set(okeys)
	};
}
function handleCatchall(proms, input, payload, ctx, def, inst, abortEarly) {
	const unrecognized = [];
	const keySet = def.keySet;
	const _catchall = def.catchall._zod;
	const t = _catchall.def.type;
	const optin = _catchall.optin;
	const optout = _catchall.optout;
	let seen = 0;
	for (const key in input) {
		if (abortEarly && payload.issues.length !== seen) {
			if (aborted(payload, seen)) break;
			seen = payload.issues.length;
		}
		if (keySet.has(key)) continue;
		if (key === "__proto__") {
			if (t === "never") unrecognized.push(key);
			continue;
		}
		if (t === "never") {
			unrecognized.push(key);
			continue;
		}
		const r = _catchall.run({
			value: input[key],
			issues: []
		}, ctx);
		if (r instanceof Promise) proms.push(r.then((r) => handlePropertyResult(r, payload, key, input, optin, optout)));
		else handlePropertyResult(r, payload, key, input, optin, optout);
	}
	if (unrecognized.length) payload.issues.push({
		code: "unrecognized_keys",
		keys: unrecognized,
		input,
		inst,
		continue: true
	});
	if (!proms.length) return payload;
	return Promise.all(proms).then(() => {
		return payload;
	});
}
const $ZodObject = /*@__PURE__*/ $constructor("$ZodObject", (inst, def) => {
	$ZodType.init(inst, def);
	const desc = Object.getOwnPropertyDescriptor(def, "shape");
	const sh = desc?.get ? desc.get.raw : def.shape ?? {};
	if (sh) {
		const get = () => {
			const newSh = { ...sh };
			Object.defineProperty(def, "shape", { value: newSh });
			get.raw = newSh;
			return newSh;
		};
		get.raw = sh;
		Object.defineProperty(def, "shape", { get });
	}
	const _normalized = cached(() => normalizeDef(def));
	defineLazyInternal(inst, "propValues", (zod) => {
		const shape = zod.def.shape;
		const propValues = {};
		for (const key in shape) {
			const field = shape[key]._zod;
			if (field.values) {
				if (!Object.prototype.hasOwnProperty.call(propValues, key)) assignProp(propValues, key, /* @__PURE__ */ new Set());
				for (const v of field.values) propValues[key].add(v);
				if (field.optin !== void 0) propValues[key].add(void 0);
			}
		}
		return propValues;
	});
	const isObject$1 = isObject;
	const catchall = def.catchall;
	let value;
	const memo = globalConfig.memoizer;
	memo?.attach(inst);
	inst._zod.parse = (payload, ctx) => {
		value ?? (value = _normalized.value);
		const input = payload.value;
		if (!isObject$1(input)) {
			payload.issues.push({
				expected: "object",
				code: "invalid_type",
				input,
				inst
			});
			return payload;
		}
		payload.value = memo ? memo.alloc(inst, payload, {}, ctx) : {};
		const proms = [];
		const shape = value.shape;
		const abortEarly = ctx?.abortEarly;
		let seen = payload.issues.length;
		for (const key of value.allKeys) {
			if (abortEarly && payload.issues.length !== seen) {
				if (aborted(payload, seen)) break;
				seen = payload.issues.length;
			}
			if (key === "__proto__") continue;
			const el = shape[key];
			const optin = el._zod.optin;
			const optout = el._zod.optout;
			const r = el._zod.run({
				value: input[key],
				issues: []
			}, ctx);
			if (r instanceof Promise) proms.push(r.then((r) => handlePropertyResult(r, payload, key, input, optin, optout)));
			else handlePropertyResult(r, payload, key, input, optin, optout);
		}
		if (!catchall) return proms.length ? Promise.all(proms).then(() => payload) : payload;
		return handleCatchall(proms, input, payload, ctx, _normalized.value, inst, abortEarly === true);
	};
});
const $ZodObjectJIT = /*@__PURE__*/ $constructor("$ZodObjectJIT", (inst, def) => {
	$ZodObject.init(inst, def);
	const superParse = inst._zod.parse;
	const _normalized = cached(() => normalizeDef(def));
	const memo = globalConfig.memoizer;
	const generateFastpass = (shape) => {
		const normalized = _normalized.value;
		const syms = normalized.symbolKeys;
		const doc = new Doc(["payload", "ctx"], {
			shape,
			inst,
			memo,
			syms
		});
		const parseStr = (k) => `shape[${k}]._zod.run({ value: input[${k}], issues: [] }, ctx)`;
		const prefixStr = (id, k) => `
          let ${id}_ab = false;
          for (let i = 0; i < ${id}.issues.length; i++) {
            const iss = ${id}.issues[i];
            iss.path = iss.path ? [${k}, ...iss.path] : [${k}];
            payload.issues.push(iss);
            if (iss.continue !== true) ${id}_ab = true;
          }
          if (${id}_ab && ctx && ctx.abortEarly) {
            payload.value = newResult;
            return payload;
          }`;
		doc.write(`const input = payload.value;`);
		const ids = Object.create(null);
		let counter = 0;
		for (const key of normalized.allKeys) ids[key] = `key_${counter++}`;
		doc.write(memo ? `const newResult = memo.alloc(inst, payload, {}, ctx);` : `const newResult = {};`);
		for (const key of normalized.allKeys) {
			if (key === "__proto__") continue;
			const id = ids[key];
			const k = typeof key === "symbol" ? `syms[${syms.indexOf(key)}]` : esc(key);
			const isPresent = `${k} in input`;
			const schema = shape[key];
			const optin = schema?._zod?.optin;
			const isOptionalIn = optin !== void 0;
			const isOptionalOut = schema?._zod?.optout === "optional";
			doc.write(`const ${id} = ${parseStr(k)};`);
			if (isOptionalIn && isOptionalOut) {
				const assign = optin === "optional" ? `${id}_present` : `${id}.value !== undefined || ${id}_present`;
				doc.write(`
        const ${id}_present = ${isPresent};
        if (!${id}.issues.length || ${id}_present) {
          if (${id}.issues.length) {${prefixStr(id, k)}
          }

          if (${assign}) {
            newResult[${k}] = ${id}.value;
          }
        }

      `);
			} else if (!isOptionalIn) doc.write(`
        const ${id}_present = ${isPresent};
        if (${id}.issues.length) {${prefixStr(id, k)}
        }
        if (!${id}_present && !${id}.issues.length) {
          payload.issues.push({
            code: "invalid_type",
            expected: "nonoptional",
            input: undefined,
            path: [${k}]
          });
          if (ctx && ctx.abortEarly) {
            payload.value = newResult;
            return payload;
          }
        }

        if (${id}_present) {
          newResult[${k}] = ${id}.value;
        }

      `);
			else {
				doc.write(`
        if (${id}.issues.length) {${prefixStr(id, k)}
        }
      `);
				if (optin === "defaulted") doc.write(`newResult[${k}] = ${id}.value;`);
				else doc.write(`
        if (${id}.value !== undefined || ${isPresent}) {
          newResult[${k}] = ${id}.value;
        }
      `);
			}
		}
		doc.write(`payload.value = newResult;`);
		doc.write(`return payload;`);
		return doc.compile();
	};
	let fastpass;
	const isObject$2 = isObject;
	const jit = !globalConfig.jitless;
	const fastEnabled = jit && allowsEval.value;
	const catchall = def.catchall;
	let value;
	inst._zod.parse = (payload, ctx) => {
		value ?? (value = _normalized.value);
		const input = payload.value;
		if (!isObject$2(input)) {
			payload.issues.push({
				expected: "object",
				code: "invalid_type",
				input,
				inst
			});
			return payload;
		}
		if (jit && fastEnabled && ctx?.async === false && ctx.jitless !== true) {
			if (!fastpass) fastpass = generateFastpass(def.shape);
			payload = fastpass(payload, ctx);
			if (!catchall) return payload;
			return handleCatchall([], input, payload, ctx, value, inst, ctx?.abortEarly === true);
		}
		return superParse(payload, ctx);
	};
});
function handleUnionResults(results, final, inst, ctx) {
	for (const result of results) if (result.issues.length === 0) {
		final.value = result.value;
		return final;
	}
	const nonaborted = results.filter((r) => !aborted(r));
	if (nonaborted.length === 1) {
		final.value = nonaborted[0].value;
		return nonaborted[0];
	}
	final.issues.push({
		code: "invalid_union",
		input: final.value,
		inst,
		errors: results.map((result) => result.issues.map((iss) => finalizeIssue(iss, ctx, config())))
	});
	return final;
}
const $ZodUnion = /*@__PURE__*/ $constructor("$ZodUnion", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "optin", (zod) => zod.def.options.some((o) => o._zod.optin === "defaulted") ? "defaulted" : zod.def.options.some((o) => o._zod.optin !== void 0) ? "optional" : void 0);
	defineLazyInternal(inst, "optout", (zod) => zod.def.options.some((o) => o._zod.optout === "optional") ? "optional" : void 0);
	defineLazyInternal(inst, "values", (zod) => {
		if (zod.def.options.every((o) => o._zod.values)) return new Set(zod.def.options.flatMap((option) => Array.from(option._zod.values)));
	});
	defineLazyInternal(inst, "pattern", (zod) => {
		if (zod.def.options.every((o) => o._zod.pattern)) {
			const patterns = zod.def.options.map((o) => o._zod.pattern);
			return new RegExp(`^(${patterns.map((p) => cleanRegex(p.source)).join("|")})$`);
		}
	});
	const first = def.options.length === 1 ? def.options[0]._zod.run : null;
	inst._zod.parse = (payload, ctx) => {
		if (first) return first(payload, ctx);
		let async = false;
		const results = [];
		for (const option of def.options) {
			const result = option._zod.run({
				value: payload.value,
				issues: []
			}, ctx);
			if (result instanceof Promise) {
				results.push(result);
				async = true;
			} else {
				if (result.issues.length === 0) return result;
				results.push(result);
			}
		}
		if (!async) return handleUnionResults(results, payload, inst, ctx);
		return Promise.all(results).then((results) => {
			return handleUnionResults(results, payload, inst, ctx);
		});
	};
});
function discriminatorMap(def) {
	const map = /* @__PURE__ */ new Map();
	for (const option of def.options) {
		const values = option._zod.propValues?.[def.discriminator];
		if (!values || values.size === 0) throw new Error(`Invalid discriminated union option at index "${def.options.indexOf(option)}"`);
		for (const value of values) if (map.has(value)) {
			if (value !== void 0) throw new Error(`Duplicate discriminator value "${String(value)}"`);
			map.set(value, null);
		} else map.set(value, option);
	}
	return map;
}
const $ZodDiscriminatedUnion = /*@__PURE__*/ $constructor("$ZodDiscriminatedUnion", (inst, def) => {
	def.inclusive = false;
	$ZodUnion.init(inst, def);
	const _super = inst._zod.parse;
	defineLazyInternal(inst, "propValues", (zod) => {
		const propValues = {};
		let undefinedCount = 0;
		for (const option of zod.def.options) {
			const pv = option._zod.propValues;
			if (!pv || Object.keys(pv).length === 0) throw new Error(`Invalid discriminated union option at index "${zod.def.options.indexOf(option)}"`);
			if (pv[zod.def.discriminator]?.has(void 0)) undefinedCount++;
			for (const [k, v] of Object.entries(pv)) {
				if (!Object.prototype.hasOwnProperty.call(propValues, k)) assignProp(propValues, k, /* @__PURE__ */ new Set());
				for (const val of v) propValues[k].add(val);
			}
		}
		if (!zod.def.unionFallback && undefinedCount > 1) propValues[zod.def.discriminator]?.delete(void 0);
		return propValues;
	});
	def.options.forEach((option, i) => {
		const propShape = rawShape(option._zod.def);
		if (propShape && !Object.prototype.hasOwnProperty.call(propShape, def.discriminator)) throw new Error(`Invalid discriminated union option at index "${i}"`);
	});
	const disc = cached(() => discriminatorMap(def));
	inst._zod.parse = (payload, ctx) => {
		const input = payload.value;
		if (!isObject(input)) {
			payload.issues.push({
				code: "invalid_type",
				expected: "object",
				input,
				inst
			});
			return payload;
		}
		const value = input?.[def.discriminator];
		const opt = disc.value.get(value);
		if (opt && (value !== void 0 || ctx.direction !== "backward")) return opt._zod.run(payload, ctx);
		if (def.unionFallback || ctx.direction === "backward") return _super(payload, ctx);
		payload.issues.push({
			code: "invalid_union",
			errors: [],
			note: "No matching discriminator",
			discriminator: def.discriminator,
			options: Array.from(disc.value.keys()).filter((value) => disc.value.get(value) !== null),
			input,
			path: [def.discriminator],
			inst
		});
		return payload;
	};
});
const $ZodIntersection = /*@__PURE__*/ $constructor("$ZodIntersection", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.parse = (payload, ctx) => {
		const input = payload.value;
		const left = def.left._zod.run({
			value: input,
			issues: []
		}, ctx);
		const right = def.right._zod.run({
			value: input,
			issues: []
		}, ctx);
		if (left instanceof Promise || right instanceof Promise) return Promise.all([left, right]).then(([left, right]) => {
			return handleIntersectionResults(payload, left, right);
		});
		return handleIntersectionResults(payload, left, right);
	};
});
function mergeValues(a, b) {
	if (a === b) return {
		valid: true,
		data: a
	};
	if (a instanceof Date && b instanceof Date && +a === +b) return {
		valid: true,
		data: a
	};
	if (isPlainObject(a) && isPlainObject(b)) {
		const bKeys = Object.keys(b);
		const sharedKeys = Object.keys(a).filter((key) => bKeys.indexOf(key) !== -1);
		const newObj = {
			...a,
			...b
		};
		if (Object.prototype.hasOwnProperty.call(newObj, "__proto__")) delete newObj.__proto__;
		for (const key of sharedKeys) {
			if (key === "__proto__") continue;
			const sharedValue = mergeValues(a[key], b[key]);
			if (!sharedValue.valid) return {
				valid: false,
				mergeErrorPath: [key, ...sharedValue.mergeErrorPath]
			};
			newObj[key] = sharedValue.data;
		}
		return {
			valid: true,
			data: newObj
		};
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return {
			valid: false,
			mergeErrorPath: []
		};
		const newArray = [];
		for (let index = 0; index < a.length; index++) {
			const itemA = a[index];
			const itemB = b[index];
			const sharedValue = mergeValues(itemA, itemB);
			if (!sharedValue.valid) return {
				valid: false,
				mergeErrorPath: [index, ...sharedValue.mergeErrorPath]
			};
			newArray.push(sharedValue.data);
		}
		return {
			valid: true,
			data: newArray
		};
	}
	return {
		valid: false,
		mergeErrorPath: []
	};
}
function handleIntersectionResults(result, left, right) {
	const unrecKeys = /* @__PURE__ */ new Map();
	let unrecIssue;
	const keyIssues = /* @__PURE__ */ new Map();
	const collect = (iss, side) => {
		let keys;
		if (iss.code === "unrecognized_keys" && !iss.path?.length) {
			unrecIssue ?? (unrecIssue = iss);
			keys = iss.keys;
		} else if (iss.code === "invalid_key" && iss.origin === "record" && iss.path?.length === 1) {
			const k = String(iss.path[0]);
			if (!keyIssues.has(k)) keyIssues.set(k, iss);
			keys = [k];
		} else return false;
		for (const k of keys) {
			if (!unrecKeys.has(k)) unrecKeys.set(k, {});
			unrecKeys.get(k)[side] = true;
		}
		return true;
	};
	for (const iss of left.issues) if (!collect(iss, "l")) result.issues.push(iss);
	for (const iss of right.issues) if (!collect(iss, "r")) result.issues.push(iss);
	const bothKeys = [...unrecKeys].filter(([, f]) => f.l && f.r).map(([k]) => k);
	if (bothKeys.length) {
		const aggregated = unrecIssue ? bothKeys.filter((k) => unrecIssue.keys.includes(k)) : [];
		if (aggregated.length) result.issues.push({
			...unrecIssue,
			keys: aggregated
		});
		for (const k of bothKeys) if (!aggregated.includes(k) && keyIssues.has(k)) result.issues.push(keyIssues.get(k));
	}
	const merged = mergeValues(left.value, right.value);
	if (!merged.valid) {
		if (aborted(result)) return result;
		throw new Error(`Unmergable intersection. Error path: ${JSON.stringify(merged.mergeErrorPath)}`);
	}
	result.value = merged.data;
	return result;
}
const $ZodEnum = /*@__PURE__*/ $constructor("$ZodEnum", (inst, def) => {
	$ZodType.init(inst, def);
	const values = getEnumValues(def.entries);
	const valuesSet = new Set(values);
	inst._zod.values = valuesSet;
	defineLazyInternal(inst, "pattern", (zod) => {
		const patternValues = getEnumValues(zod.def.entries).filter((k) => propertyKeyTypes.has(typeof k));
		return new RegExp(patternValues.length ? `^(${patternValues.map((o) => escapeRegex(o.toString())).join("|")})$` : "^[^\\s\\S]$");
	});
	inst._zod.parse = (payload, _ctx) => {
		const input = payload.value;
		if (valuesSet.has(input)) return payload;
		payload.issues.push({
			code: "invalid_value",
			values,
			input,
			inst
		});
		return payload;
	};
});
const $ZodLiteral = /*@__PURE__*/ $constructor("$ZodLiteral", (inst, def) => {
	$ZodType.init(inst, def);
	const values = new Set(def.values);
	inst._zod.values = values;
	defineLazyInternal(inst, "pattern", (zod) => {
		const vals = zod.def.values;
		return new RegExp(vals.length ? `^(${vals.map((o) => typeof o === "string" ? escapeRegex(o) : o ? escapeRegex(o.toString()) : String(o)).join("|")})$` : "^[^\\s\\S]$");
	});
	inst._zod.parse = (payload, _ctx) => {
		const input = payload.value;
		if (values.has(input)) return payload;
		payload.issues.push({
			code: "invalid_value",
			values: def.values,
			input,
			inst
		});
		return payload;
	};
});
const $ZodTransform = /*@__PURE__*/ $constructor("$ZodTransform", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.optin = "optional";
	globalConfig.memoizer?.guard(inst);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") throw new $ZodEncodeError(inst.constructor.name);
		const _out = def.transform(payload.value, payload);
		if (ctx.async) return (_out instanceof Promise ? _out : Promise.resolve(_out)).then((output) => {
			payload.value = output;
			return payload;
		});
		if (_out instanceof Promise) throw new $ZodAsyncError();
		payload.value = _out;
		return payload;
	};
});
function handleOptionalResult(payload, result) {
	payload.value = result.issues.length ? void 0 : result.value;
	return payload;
}
const $ZodOptional = /*@__PURE__*/ $constructor("$ZodOptional", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "optin", (zod) => zod.def.innerType._zod.optin === "defaulted" ? "defaulted" : "optional");
	inst._zod.optout = "optional";
	defineLazyInternal(inst, "values", (zod) => {
		const values = zod.def.innerType._zod.values;
		return values ? /* @__PURE__ */ new Set([...values, void 0]) : void 0;
	});
	defineLazyInternal(inst, "pattern", (zod) => {
		const pattern = zod.def.innerType._zod.pattern;
		return pattern ? new RegExp(`^(${cleanRegex(pattern.source)})?$`) : void 0;
	});
	inst._zod.parse = (payload, ctx) => {
		if (payload.value === void 0) {
			if (def.innerType._zod.optin !== "defaulted") return payload;
			const result = def.innerType._zod.run({
				value: payload.value,
				issues: []
			}, ctx);
			if (result instanceof Promise) return result.then((result) => handleOptionalResult(payload, result));
			return handleOptionalResult(payload, result);
		}
		return def.innerType._zod.run(payload, ctx);
	};
});
const $ZodExactOptional = /*@__PURE__*/ $constructor("$ZodExactOptional", (inst, def) => {
	$ZodOptional.init(inst, def);
	defineLazyInternal(inst, "values", (zod) => zod.def.innerType._zod.values);
	defineLazyInternal(inst, "pattern", (zod) => zod.def.innerType._zod.pattern);
	inst._zod.parse = (payload, ctx) => {
		return def.innerType._zod.run(payload, ctx);
	};
});
const $ZodNullable = /*@__PURE__*/ $constructor("$ZodNullable", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "optin", (zod) => zod.def.innerType._zod.optin);
	defineLazyInternal(inst, "optout", (zod) => zod.def.innerType._zod.optout);
	defineLazyInternal(inst, "pattern", (zod) => {
		const pattern = zod.def.innerType._zod.pattern;
		return pattern ? new RegExp(`^(${cleanRegex(pattern.source)}|null)$`) : void 0;
	});
	defineLazyInternal(inst, "values", (zod) => {
		return zod.def.innerType._zod.values ? /* @__PURE__ */ new Set([...zod.def.innerType._zod.values, null]) : void 0;
	});
	inst._zod.parse = (payload, ctx) => {
		if (payload.value === null) return payload;
		return def.innerType._zod.run(payload, ctx);
	};
});
const $ZodDefault = /*@__PURE__*/ $constructor("$ZodDefault", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.optin = "defaulted";
	defineLazyInternal(inst, "values", (zod) => zod.def.innerType._zod.values);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") return def.innerType._zod.run(payload, ctx);
		if (payload.value === void 0) {
			payload.value = def.defaultValue;
			/**
			* $ZodDefault returns the default value immediately in forward direction.
			* It doesn't pass the default value into the validator ("prefault"). There's no reason to pass the default value through validation. The validity of the default is enforced by TypeScript statically. Otherwise, it's the responsibility of the user to ensure the default is valid. In the case of pipes with divergent in/out types, you can specify the default on the `in` schema of your ZodPipe to set a "prefault" for the pipe.   */
			return payload;
		}
		const result = def.innerType._zod.run(payload, ctx);
		if (result instanceof Promise) return result.then((result) => handleDefaultResult(result, def));
		return handleDefaultResult(result, def);
	};
});
function handleDefaultResult(payload, def) {
	if (payload.value === void 0) payload.value = def.defaultValue;
	return payload;
}
const $ZodPrefault = /*@__PURE__*/ $constructor("$ZodPrefault", (inst, def) => {
	$ZodType.init(inst, def);
	inst._zod.optin = "defaulted";
	defineLazyInternal(inst, "values", (zod) => zod.def.innerType._zod.values);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") return def.innerType._zod.run(payload, ctx);
		if (payload.value === void 0) payload.value = def.defaultValue;
		return def.innerType._zod.run(payload, ctx);
	};
});
const $ZodNonOptional = /*@__PURE__*/ $constructor("$ZodNonOptional", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "values", (zod) => {
		const v = zod.def.innerType._zod.values;
		return v ? new Set([...v].filter((x) => x !== void 0)) : void 0;
	});
	inst._zod.parse = (payload, ctx) => {
		const result = def.innerType._zod.run(payload, ctx);
		if (result instanceof Promise) return result.then((result) => handleNonOptionalResult(result, inst));
		return handleNonOptionalResult(result, inst);
	};
});
function handleNonOptionalResult(payload, inst) {
	if (!payload.issues.length && payload.value === void 0) payload.issues.push({
		code: "invalid_type",
		expected: "nonoptional",
		input: payload.value,
		inst
	});
	return payload;
}
function handleCatchResult(payload, result, def, ctx) {
	if (!result.issues.length) {
		payload.value = result.value;
		if (result.memo) payload.memo = true;
		return payload;
	}
	payload.value = def.catchValue({
		...result,
		value: payload.value,
		error: { issues: result.issues.map((iss) => finalizeIssue(iss, ctx, config())) },
		input: payload.value
	});
	return payload;
}
const $ZodCatch = /*@__PURE__*/ $constructor("$ZodCatch", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "optin", (zod) => zod.def.innerType._zod.optin === "defaulted" ? "defaulted" : "optional");
	defineLazyInternal(inst, "optout", (zod) => zod.def.innerType._zod.optout);
	defineLazyInternal(inst, "values", (zod) => zod.def.innerType._zod.values);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") return def.innerType._zod.run(payload, ctx);
		const result = def.innerType._zod.run({
			value: payload.value,
			issues: []
		}, ctx);
		if (result instanceof Promise) return result.then((result) => handleCatchResult(payload, result, def, ctx));
		return handleCatchResult(payload, result, def, ctx);
	};
});
const $ZodPipe = /*@__PURE__*/ $constructor("$ZodPipe", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "values", (zod) => zod.def.in._zod.values);
	defineLazyInternal(inst, "optin", (zod) => zod.def.in._zod.optin);
	defineLazyInternal(inst, "optout", (zod) => zod.def.out._zod.optout);
	defineLazyInternal(inst, "propValues", (zod) => zod.def.in._zod.propValues);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") {
			const right = def.out._zod.run(payload, ctx);
			if (right instanceof Promise) return right.then((right) => handlePipeResult(right, def.in, ctx));
			return handlePipeResult(right, def.in, ctx);
		}
		const left = def.in._zod.run(payload, ctx);
		if (left instanceof Promise) return left.then((left) => handlePipeResult(left, def.out, ctx));
		return handlePipeResult(left, def.out, ctx);
	};
});
function handlePipeResult(left, next, ctx) {
	if (left.issues.some((iss) => iss.code !== "unrecognized_keys")) {
		left.aborted = true;
		return left;
	}
	return next._zod.run({
		value: left.value,
		issues: left.issues
	}, ctx);
}
const $ZodReadonly = /*@__PURE__*/ $constructor("$ZodReadonly", (inst, def) => {
	$ZodType.init(inst, def);
	defineLazyInternal(inst, "propValues", (zod) => zod.def.innerType._zod.propValues);
	defineLazyInternal(inst, "values", (zod) => zod.def.innerType._zod.values);
	defineLazyInternal(inst, "optin", (zod) => zod.def.innerType?._zod?.optin);
	defineLazyInternal(inst, "optout", (zod) => zod.def.innerType?._zod?.optout);
	inst._zod.parse = (payload, ctx) => {
		if (ctx.direction === "backward") return def.innerType._zod.run(payload, ctx);
		const result = def.innerType._zod.run(payload, ctx);
		if (result instanceof Promise) return result.then(handleReadonlyResult);
		return handleReadonlyResult(result);
	};
});
function handleReadonlyResult(payload) {
	if (!payload.memo) payload.value = Object.freeze(payload.value);
	return payload;
}
const $ZodCustom = /*@__PURE__*/ $constructor("$ZodCustom", (inst, def) => {
	$ZodCheck.init(inst, def);
	$ZodType.init(inst, def);
	inst._zod.parse = (payload, _) => {
		return payload;
	};
	inst._zod.check = (payload) => {
		const input = payload.value;
		const r = def.fn(input);
		if (r instanceof Promise) return r.then((r) => handleRefineResult(r, payload, input, inst));
		handleRefineResult(r, payload, input, inst);
	};
});
function handleRefineResult(result, payload, input, inst) {
	if (!result) {
		const _iss = {
			code: "custom",
			input,
			inst,
			path: [...inst._zod.def.path ?? []],
			continue: !inst._zod.def.abort
		};
		if (inst._zod.def.params) _iss.params = inst._zod.def.params;
		payload.issues.push(issue(_iss));
	}
}
// node_modules/zod/v4/core/memoizer.js
var $ZodCyclicError = class extends Error {
	constructor() {
		super(`Cannot parse a reference cycle that closes through a transform`);
		this.name = "ZodCyclicError";
	}
};
/** Keyed off the context object every schema in one parse call already shares. */
const STATE = "~memo";
const NO_ISSUES = [];
function isRef(value) {
	return value !== null && typeof value === "object";
}
function cloneIssues(issues) {
	return issues.map((iss) => iss.path ? {
		...iss,
		path: iss.path.slice()
	} : { ...iss });
}
const recursive = /*@__PURE__*/ new WeakMap();
/** What the walk established, in order of certainty: ordered so the strongest answer among children wins. */
const NONE = 0;
const ASSUMED = 1;
const PROVEN = 2;
/** Whether this schema's subtree contains a cycle, so one parse can re-enter it. */
function isRecursive(inst, stack, resolve) {
	const cached = recursive.get(inst);
	if (cached !== void 0) return cached ? PROVEN : NONE;
	if (stack.has(inst)) return PROVEN;
	stack.add(inst);
	let result = NONE;
	const check = (child) => {
		if (result !== PROVEN && child?._zod) {
			const answer = isRecursive(child, stack, resolve);
			if (answer > result) result = answer;
		}
	};
	const shape = (sh, spread) => {
		let answer = NONE;
		for (const key of Reflect.ownKeys(sh)) {
			const desc = Object.getOwnPropertyDescriptor(sh, key);
			if (spread && !desc.enumerable) continue;
			const child = desc.get ? ASSUMED : desc.value?._zod ? isRecursive(desc.value, stack, resolve) : NONE;
			if (child > answer) answer = child;
		}
		return answer;
	};
	const merge = (answer) => {
		if (answer > result) result = answer;
	};
	const def = inst._zod.def;
	switch (def.type) {
		case "object": {
			const raw = rawShape(def);
			merge(raw ? shape(raw, true) : ASSUMED);
			check(def.catchall);
			break;
		}
		case "array":
			check(def.element);
			break;
		case "tuple":
			for (const el of def.items) check(el);
			check(def.rest);
			break;
		case "record":
		case "map":
			check(def.keyType);
			check(def.valueType);
			break;
		case "set":
			check(def.valueType);
			break;
		case "union":
			for (const el of def.options) check(el);
			break;
		case "intersection":
			check(def.left);
			check(def.right);
			break;
		case "optional":
		case "nullable":
		case "default":
		case "prefault":
		case "catch":
		case "readonly":
		case "nonoptional":
		case "promise":
		case "success":
			check(def.innerType);
			break;
		case "pipe":
			check(def.in);
			check(def.out);
			break;
		case "function":
			check(def.input);
			check(def.output);
			break;
		case "lazy": {
			const inner = def._cachedInner ?? (resolve ? inst._zod.innerType : void 0);
			merge(inner ? isRecursive(inner, stack, false) : ASSUMED);
			break;
		}
		case "template_literal":
		case "string":
		case "number":
		case "int":
		case "boolean":
		case "bigint":
		case "symbol":
		case "undefined":
		case "null":
		case "void":
		case "never":
		case "any":
		case "unknown":
		case "date":
		case "nan":
		case "enum":
		case "literal":
		case "file":
		case "transform":
		case "custom": break;
		default: for (const key in def) {
			const desc = Object.getOwnPropertyDescriptor(def, key);
			if (!desc || desc.get) continue;
			const value = desc.value;
			if (!value || typeof value !== "object") continue;
			if (value._zod) check(value);
			else if (Array.isArray(value)) for (const el of value) check(el);
		}
	}
	stack.delete(inst);
	return settle(inst, result);
}
/** An assumed answer must not outlive the resolution that settles it, so only a certain one is cached. */
function settle(inst, answer) {
	if (answer !== ASSUMED) recursive.set(inst, answer === PROVEN);
	return answer;
}
function bucketFor(state, inst) {
	let bucket = state.buckets.get(inst);
	if (!bucket) {
		bucket = /* @__PURE__ */ new WeakMap();
		state.buckets.set(inst, bucket);
	}
	return bucket;
}
let handoff;
const open = [];
const memo = {
	alloc(_inst, payload, empty) {
		const bucket = handoff;
		if (!bucket) return empty;
		handoff = void 0;
		const entry = {
			value: empty,
			issues: null
		};
		bucket.set(payload.value, entry);
		open.push(entry);
		return empty;
	},
	guard(inst) {
		var _a;
		(_a = inst._zod).deferred ?? (_a.deferred = []);
		inst._zod.deferred.push(() => {
			const base = inst._zod.parse;
			const wrapped = (payload, ctx) => {
				if (ctx.direction !== "backward" && isBackEdge(ctx, payload.value)) throw new $ZodCyclicError();
				return base(payload, ctx);
			};
			inst._zod.parse = wrapped;
			if (inst._zod.run === base) inst._zod.run = wrapped;
		});
	},
	attach(inst) {
		var _a;
		let isRecursiveInst;
		let rechecked = false;
		let lastCtx;
		let lastBucket;
		(_a = inst._zod).deferred ?? (_a.deferred = []);
		inst._zod.deferred.push(() => {
			const base = inst._zod.parse;
			const wrapped = (payload, ctx) => {
				if (isRecursiveInst === void 0) {
					const walked = isRecursive(inst, /* @__PURE__ */ new Set(), false);
					if (walked === NONE) {
						inst._zod.parse = base;
						if (inst._zod.run === wrapped) inst._zod.run = base;
						return base(payload, ctx);
					}
					if (walked === PROVEN || rechecked) isRecursiveInst = true;
					else rechecked = true;
				}
				const input = payload.value;
				if (!isRef(input)) return base(payload, ctx);
				let state = ctx[STATE];
				if (!state) {
					state = {
						buckets: /* @__PURE__ */ new WeakMap(),
						backEdges: void 0
					};
					ctx[STATE] = state;
				}
				let bucket;
				if (lastCtx === ctx) bucket = lastBucket;
				else {
					bucket = bucketFor(state, inst);
					lastCtx = ctx;
					lastBucket = bucket;
				}
				const hit = bucket.get(input);
				if (hit) {
					payload.value = hit.value;
					if (hit.issues) {
						if (hit.issues.length) payload.issues.push(...cloneIssues(hit.issues));
					} else {
						payload.memo = true;
						state.backEdges ?? (state.backEdges = /* @__PURE__ */ new WeakSet());
						state.backEdges.add(hit.value);
					}
					return payload;
				}
				handoff = bucket;
				const depth = open.length;
				const result = base(payload, ctx);
				handoff = void 0;
				const entry = open.length > depth ? open.pop() : void 0;
				if (result instanceof Promise) return result.then((r) => {
					if (entry) entry.issues = r.issues.length ? cloneIssues(r.issues) : NO_ISSUES;
					return r;
				});
				if (entry) entry.issues = result.issues.length ? cloneIssues(result.issues) : NO_ISSUES;
				return result;
			};
			inst._zod.parse = wrapped;
			if (inst._zod.run === base) inst._zod.run = wrapped;
		});
	}
};
/** The memoizer that gives containers cycle support. `zod` installs it by default; `zod/mini` opts in with `config({ memoizer: memoizer() })`. */
function memoizer() {
	return memo;
}
/** Whether this value is a node a back-edge resolved to before it finished. */
function isBackEdge(ctx, value) {
	const backEdges = ctx[STATE]?.backEdges;
	return backEdges !== void 0 && isRef(value) && backEdges.has(value);
}
// node_modules/zod/v4/locales/en.js
const error = () => {
	const Sizable = {
		string: {
			unit: "characters",
			verb: "to have"
		},
		file: {
			unit: "bytes",
			verb: "to have"
		},
		array: {
			unit: "items",
			verb: "to have"
		},
		set: {
			unit: "items",
			verb: "to have"
		},
		map: {
			unit: "entries",
			verb: "to have"
		}
	};
	function getSizing(origin) {
		return Sizable[origin] ?? null;
	}
	const FormatDictionary = {
		regex: "input",
		email: "email address",
		url: "URL",
		emoji: "emoji",
		uuid: "UUID",
		uuidv4: "UUIDv4",
		uuidv6: "UUIDv6",
		nanoid: "nanoid",
		guid: "GUID",
		cuid: "cuid",
		cuid2: "cuid2",
		ulid: "ULID",
		xid: "XID",
		ksuid: "KSUID",
		datetime: "ISO datetime",
		date: "ISO date",
		time: "ISO time",
		duration: "ISO duration",
		ipv4: "IPv4 address",
		ipv6: "IPv6 address",
		mac: "MAC address",
		cidrv4: "IPv4 range",
		cidrv6: "IPv6 range",
		base64: "base64-encoded string",
		base64url: "base64url-encoded string",
		json_string: "JSON string",
		e164: "E.164 number",
		currency_code: "currency code",
		credit_card: "credit card number",
		iban: "IBAN",
		jwt: "JWT",
		template_literal: "input"
	};
	const TypeDictionary = { nan: "NaN" };
	function getTypeName(type, input) {
		if (type === "number" && typeof input === "number" && !Number.isFinite(input)) return String(input);
		return TypeDictionary[type] ?? type;
	}
	return (issue) => {
		switch (issue.code) {
			case "invalid_type": return `Invalid input: expected ${getTypeName(issue.expected)}, received ${getTypeName(parsedType(issue.input), issue.input)}`;
			case "invalid_value":
				if (issue.values.length === 1) return `Invalid input: expected ${stringifyPrimitive(issue.values[0])}`;
				return `Invalid option: expected one of ${joinValues(issue.values, "|")}`;
			case "too_big": {
				const adj = issue.exact ? "exactly " : issue.inclusive ? "<=" : "<";
				const sizing = getSizing(issue.origin);
				if (sizing) return `Too big: expected ${issue.origin ?? "value"} to have ${adj}${issue.maximum.toString()} ${sizing.unit ?? "elements"}`;
				return `Too big: expected ${issue.origin ?? "value"} to be ${adj}${issue.maximum.toString()}`;
			}
			case "too_small": {
				const adj = issue.exact ? "exactly " : issue.inclusive ? ">=" : ">";
				const sizing = getSizing(issue.origin);
				if (sizing) return `Too small: expected ${issue.origin} to have ${adj}${issue.minimum.toString()} ${sizing.unit}`;
				return `Too small: expected ${issue.origin} to be ${adj}${issue.minimum.toString()}`;
			}
			case "invalid_format": {
				const _issue = issue;
				if (_issue.format === "starts_with") return `Invalid string: must start with "${_issue.prefix}"`;
				if (_issue.format === "ends_with") return `Invalid string: must end with "${_issue.suffix}"`;
				if (_issue.format === "includes") return `Invalid string: must include "${_issue.includes}"`;
				if (_issue.format === "regex") return `Invalid string: must match pattern ${_issue.pattern}`;
				return `Invalid ${FormatDictionary[_issue.format] ?? issue.format}`;
			}
			case "not_multiple_of": return `Invalid number: must be a multiple of ${issue.divisor}`;
			case "unrecognized_keys": return `Unrecognized key${issue.keys.length > 1 ? "s" : ""}: ${joinValues(issue.keys, ", ")}`;
			case "invalid_key": return `Invalid key in ${issue.origin}`;
			case "invalid_union":
				if (issue.options && Array.isArray(issue.options) && issue.options.length > 0) return `Invalid discriminator value. Expected ${issue.options.map((o) => `'${o}'`).join(" | ")}`;
				if (issue.inclusive === false) return "Invalid input: more than one option matched";
				return "Invalid input";
			case "invalid_element": return `Invalid value in ${issue.origin}`;
			default: return `Invalid input`;
		}
	};
};
function en_default() {
	return { localeError: error() };
}
// node_modules/zod/v4/core/registries.js
var _a;
var $ZodRegistry = class {
	constructor() {
		this._map = /* @__PURE__ */ new WeakMap();
		this._idmap = /* @__PURE__ */ new Map();
	}
	add(schema, ..._meta) {
		const meta = _meta[0];
		this._map.set(schema, meta);
		if (meta && typeof meta === "object" && "id" in meta) this._idmap.set(meta.id, schema);
		return this;
	}
	clear() {
		this._map = /* @__PURE__ */ new WeakMap();
		this._idmap = /* @__PURE__ */ new Map();
		return this;
	}
	remove(schema) {
		const meta = this._map.get(schema);
		if (meta && typeof meta === "object" && "id" in meta) this._idmap.delete(meta.id);
		this._map.delete(schema);
		return this;
	}
	get(schema) {
		const p = schema._zod.parent;
		if (p) {
			const pm = { ...this.get(p) ?? {} };
			delete pm.id;
			const f = {
				...pm,
				...this._map.get(schema)
			};
			return Object.keys(f).length ? f : void 0;
		}
		return this._map.get(schema);
	}
	has(schema) {
		return this._map.has(schema);
	}
};
function registry() {
	return new $ZodRegistry();
}
(_a = globalThis).__zod_globalRegistry ?? (_a.__zod_globalRegistry = registry());
const globalRegistry = globalThis.__zod_globalRegistry;
// node_modules/zod/v4/core/api.js
function snapshotChecks(def) {
	if (def.checks) def.checks = [...def.checks];
	return def;
}
// @__NO_SIDE_EFFECTS__
function _string(Class, params) {
	return new Class(snapshotChecks({
		type: "string",
		...normalizeParams(params)
	}));
}
// @__NO_SIDE_EFFECTS__
function _email(Class, params) {
	return new Class({
		type: "string",
		format: "email",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _guid(Class, params) {
	return new Class({
		type: "string",
		format: "guid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _uuid(Class, params) {
	return new Class({
		type: "string",
		format: "uuid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _uuidv4(Class, params) {
	return new Class({
		type: "string",
		format: "uuid",
		check: "string_format",
		abort: false,
		version: "v4",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _uuidv6(Class, params) {
	return new Class({
		type: "string",
		format: "uuid",
		check: "string_format",
		abort: false,
		version: "v6",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _uuidv7(Class, params) {
	return new Class({
		type: "string",
		format: "uuid",
		check: "string_format",
		abort: false,
		version: "v7",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _url(Class, params) {
	return new Class({
		type: "string",
		format: "url",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _emoji(Class, params) {
	return new Class({
		type: "string",
		format: "emoji",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _nanoid(Class, params) {
	return new Class({
		type: "string",
		format: "nanoid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
/**
* @deprecated CUID v1 is deprecated by its authors due to information leakage
* (timestamps embedded in the id). Use {@link _cuid2} instead.
* See https://github.com/paralleldrive/cuid.
*/
// @__NO_SIDE_EFFECTS__
function _cuid(Class, params) {
	return new Class({
		type: "string",
		format: "cuid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _cuid2(Class, params) {
	return new Class({
		type: "string",
		format: "cuid2",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _ulid(Class, params) {
	return new Class({
		type: "string",
		format: "ulid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _xid(Class, params) {
	return new Class({
		type: "string",
		format: "xid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _ksuid(Class, params) {
	return new Class({
		type: "string",
		format: "ksuid",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _ipv4(Class, params) {
	return new Class({
		type: "string",
		format: "ipv4",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _ipv6(Class, params) {
	return new Class({
		type: "string",
		format: "ipv6",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _cidrv4(Class, params) {
	return new Class({
		type: "string",
		format: "cidrv4",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _cidrv6(Class, params) {
	return new Class({
		type: "string",
		format: "cidrv6",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _base64(Class, params) {
	return new Class({
		type: "string",
		format: "base64",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _base64url(Class, params) {
	return new Class({
		type: "string",
		format: "base64url",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _e164(Class, params) {
	return new Class({
		type: "string",
		format: "e164",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _jwt(Class, params) {
	return new Class({
		type: "string",
		format: "jwt",
		check: "string_format",
		abort: false,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _isoDateTime(Class, params) {
	return new Class({
		type: "string",
		format: "datetime",
		check: "string_format",
		offset: false,
		local: false,
		precision: null,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _isoDate(Class, params) {
	return new Class({
		type: "string",
		format: "date",
		check: "string_format",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _isoTime(Class, params) {
	return new Class({
		type: "string",
		format: "time",
		check: "string_format",
		precision: null,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _isoDuration(Class, params) {
	return new Class({
		type: "string",
		format: "duration",
		check: "string_format",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _number(Class, params) {
	return new Class(snapshotChecks({
		type: "number",
		checks: [],
		...normalizeParams(params)
	}));
}
// @__NO_SIDE_EFFECTS__
function _int(Class, params) {
	return new Class({
		type: "number",
		check: "number_format",
		abort: false,
		format: "safeint",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _boolean(Class, params) {
	return new Class({
		type: "boolean",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _unknown(Class) {
	return new Class({ type: "unknown" });
}
// @__NO_SIDE_EFFECTS__
function _never(Class, params) {
	return new Class({
		type: "never",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _lt(value, params) {
	return new $ZodCheckLessThan({
		check: "less_than",
		...normalizeParams(params),
		value,
		inclusive: false
	});
}
// @__NO_SIDE_EFFECTS__
function _lte(value, params) {
	return new $ZodCheckLessThan({
		check: "less_than",
		...normalizeParams(params),
		value,
		inclusive: true
	});
}
// @__NO_SIDE_EFFECTS__
function _gt(value, params) {
	return new $ZodCheckGreaterThan({
		check: "greater_than",
		...normalizeParams(params),
		value,
		inclusive: false
	});
}
// @__NO_SIDE_EFFECTS__
function _gte(value, params) {
	return new $ZodCheckGreaterThan({
		check: "greater_than",
		...normalizeParams(params),
		value,
		inclusive: true
	});
}
// @__NO_SIDE_EFFECTS__
function _multipleOf(value, params) {
	return new $ZodCheckMultipleOf({
		check: "multiple_of",
		...normalizeParams(params),
		value
	});
}
// @__NO_SIDE_EFFECTS__
function _maxLength(maximum, params) {
	return new $ZodCheckMaxLength({
		check: "max_length",
		...normalizeParams(params),
		maximum
	});
}
// @__NO_SIDE_EFFECTS__
function _minLength(minimum, params) {
	return new $ZodCheckMinLength({
		check: "min_length",
		...normalizeParams(params),
		minimum
	});
}
// @__NO_SIDE_EFFECTS__
function _length(length, params) {
	return new $ZodCheckLengthEquals({
		check: "length_equals",
		...normalizeParams(params),
		length
	});
}
// @__NO_SIDE_EFFECTS__
function _regex(pattern, params) {
	return new $ZodCheckRegex({
		check: "string_format",
		format: "regex",
		...normalizeParams(params),
		pattern
	});
}
// @__NO_SIDE_EFFECTS__
function _lowercase(params) {
	return new $ZodCheckLowerCase({
		check: "string_format",
		format: "lowercase",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _uppercase(params) {
	return new $ZodCheckUpperCase({
		check: "string_format",
		format: "uppercase",
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _includes(includes, params) {
	return new $ZodCheckIncludes({
		check: "string_format",
		format: "includes",
		...normalizeParams(params),
		includes
	});
}
// @__NO_SIDE_EFFECTS__
function _startsWith(prefix, params) {
	return new $ZodCheckStartsWith({
		check: "string_format",
		format: "starts_with",
		...normalizeParams(params),
		prefix
	});
}
// @__NO_SIDE_EFFECTS__
function _endsWith(suffix, params) {
	return new $ZodCheckEndsWith({
		check: "string_format",
		format: "ends_with",
		...normalizeParams(params),
		suffix
	});
}
// @__NO_SIDE_EFFECTS__
function _overwrite(tx) {
	return new $ZodCheckOverwrite({
		check: "overwrite",
		tx
	});
}
// @__NO_SIDE_EFFECTS__
function _normalize(form) {
	return /* @__PURE__ */ _overwrite((input) => input.normalize(form));
}
// @__NO_SIDE_EFFECTS__
function _trim() {
	return /* @__PURE__ */ _overwrite((input) => input.trim());
}
// @__NO_SIDE_EFFECTS__
function _toLowerCase() {
	return /* @__PURE__ */ _overwrite((input) => input.toLowerCase());
}
// @__NO_SIDE_EFFECTS__
function _toUpperCase() {
	return /* @__PURE__ */ _overwrite((input) => input.toUpperCase());
}
// @__NO_SIDE_EFFECTS__
function _slugify() {
	return /* @__PURE__ */ _overwrite((input) => slugify(input));
}
// @__NO_SIDE_EFFECTS__
function _array(Class, element, params) {
	return new Class({
		type: "array",
		element,
		...normalizeParams(params)
	});
}
// @__NO_SIDE_EFFECTS__
function _refine(Class, fn, _params) {
	return new Class({
		type: "custom",
		check: "custom",
		fn,
		...normalizeParams(_params)
	});
}
// @__NO_SIDE_EFFECTS__
function _superRefine(fn, params) {
	const ch = /* @__PURE__ */ _check((payload) => {
		payload.addIssue = (issue$2) => {
			if (typeof issue$2 === "string") payload.issues.push(issue(issue$2, payload.value, ch._zod.def));
			else {
				const _issue = issue$2;
				if (_issue.fatal) _issue.continue = false;
				_issue.code ?? (_issue.code = "custom");
				if (!("input" in _issue)) _issue.input = payload.value;
				_issue.inst ?? (_issue.inst = ch);
				_issue.continue ?? (_issue.continue = !ch._zod.def.abort);
				payload.issues.push(issue(_issue));
			}
		};
		return fn(payload.value, payload);
	}, params);
	return ch;
}
// @__NO_SIDE_EFFECTS__
function _check(fn, params) {
	const ch = new $ZodCheck({
		check: "custom",
		...normalizeParams(params)
	});
	ch._zod.check = fn;
	return ch;
}
// node_modules/zod/v4/core/to-json-schema.js
function assignProps(target, ...sources) {
	for (const source of sources) for (const key of Reflect.ownKeys(source)) if (Object.prototype.propertyIsEnumerable.call(source, key)) assignProp(target, key, source[key]);
	return target;
}
function initializeContext(params) {
	let target = params?.target ?? "draft-2020-12";
	if (target === "draft-4") target = "draft-04";
	if (target === "draft-7") target = "draft-07";
	return {
		processors: params.processors ?? {},
		metadataRegistry: params?.metadata ?? globalRegistry,
		target,
		unrepresentable: params?.unrepresentable ?? "throw",
		override: params?.override ?? (() => {}),
		io: params?.io ?? "output",
		counter: 0,
		seen: /* @__PURE__ */ new Map(),
		sharedDefsExtractedFor: void 0,
		sharedEmitDoneFor: void 0,
		cycles: params?.cycles ?? "ref",
		reused: params?.reused ?? "inline",
		intersections: [],
		deferred: [],
		external: params?.external ?? void 0
	};
}
/**
* Applies the `unrepresentable` setting at a site that has no JSON Schema equivalent. Throws
* `message` unless the setting (or the handler's return value) says otherwise. Returns `true` if a
* custom JSON Schema was written into `json`, in which case the caller must not write its own.
*/
function handleUnrepresentable(schema, ctx, json, params, message) {
	const result = typeof ctx.unrepresentable === "function" ? ctx.unrepresentable({
		zodSchema: schema,
		path: params.path,
		message
	}) : ctx.unrepresentable;
	if (result === "any") return false;
	if (result === void 0 || result === "throw") throw new Error(message);
	Object.assign(json, result);
	return true;
}
function processSchema(schema, ctx, _params = {
	path: [],
	schemaPath: []
}) {
	var _a;
	const def = schema._zod.def;
	const seen = ctx.seen.get(schema);
	if (seen) {
		seen.count++;
		if (_params.schemaPath.includes(schema)) seen.cycle = _params.path;
		return seen.schema;
	}
	const result = {
		schema: {},
		count: 1,
		cycle: void 0,
		path: _params.path
	};
	ctx.seen.set(schema, result);
	ctx.sharedDefsExtractedFor = void 0;
	ctx.sharedEmitDoneFor = void 0;
	const overrideSchema = schema._zod.toJSONSchema?.();
	if (overrideSchema) result.schema = overrideSchema;
	else {
		const params = {
			..._params,
			schemaPath: [..._params.schemaPath, schema],
			path: _params.path
		};
		if (schema._zod.processJSONSchema) schema._zod.processJSONSchema(ctx, result.schema, params);
		else {
			const _json = result.schema;
			const processor = ctx.processors[def.type];
			if (!processor) throw new Error(`[toJSONSchema]: Non-representable type encountered: ${def.type}`);
			processor(schema, ctx, _json, params);
		}
		const parent = schema._zod.parent;
		if (parent) {
			if (!result.ref) result.ref = parent;
			processSchema(parent, ctx, params);
			ctx.seen.get(parent).isParent = true;
		}
	}
	const meta = ctx.metadataRegistry.get(schema);
	if (meta) assignProps(result.schema, meta);
	if (ctx.io === "input" && isTransforming(schema)) {
		delete result.schema.examples;
		delete result.schema.default;
	}
	if (ctx.io === "input" && "_prefault" in result.schema) (_a = result.schema).default ?? (_a.default = result.schema._prefault);
	delete result.schema._prefault;
	return ctx.seen.get(schema).schema;
}
function encodeJSONPointerSegment(segment) {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}
function extractDefs(ctx, schema) {
	const root = ctx.seen.get(schema);
	if (!root) throw new Error("Unprocessed schema. This is a bug in Zod.");
	if (ctx.external && ctx.sharedDefsExtractedFor === ctx.external) return;
	const idToSchema = /* @__PURE__ */ new Map();
	for (const entry of ctx.seen.entries()) {
		const id = ctx.metadataRegistry.get(entry[0])?.id;
		if (id) {
			const existing = idToSchema.get(id);
			if (existing && existing !== entry[0]) throw new Error(`Duplicate schema id "${id}" detected during JSON Schema conversion. Two different schemas cannot share the same id when converted together.`);
			idToSchema.set(id, entry[0]);
		}
	}
	const makeURI = (entry) => {
		const defsSegment = ctx.target === "draft-2020-12" ? "$defs" : "definitions";
		if (ctx.external) {
			const externalId = ctx.external.registry.get(entry[0])?.id;
			const uriGenerator = ctx.external.uri ?? ((id) => id);
			if (externalId) return { ref: uriGenerator(externalId) };
			const id = entry[1].defId ?? entry[1].schema.id ?? `schema${ctx.counter++}`;
			entry[1].defId = id;
			return {
				defId: id,
				ref: `${uriGenerator("__shared")}#/${defsSegment}/${encodeJSONPointerSegment(id)}`
			};
		}
		const uriPrefix = `#`;
		const defUriPrefix = `${uriPrefix}/${defsSegment}/`;
		if (entry[1] === root && !entry[1].schema.id) return { ref: uriPrefix };
		const defId = entry[1].schema.id ?? `__schema${ctx.counter++}`;
		return {
			defId,
			ref: defUriPrefix + encodeJSONPointerSegment(defId)
		};
	};
	const extractToDef = (entry) => {
		if (entry[1].schema.$ref) return;
		const seen = entry[1];
		const { ref, defId } = makeURI(entry);
		seen.def = { ...seen.schema };
		if (defId) seen.defId = defId;
		const schema = seen.schema;
		for (const key in schema) delete schema[key];
		schema.$ref = ref;
	};
	if (ctx.cycles === "throw") for (const entry of ctx.seen.entries()) {
		const seen = entry[1];
		if (seen.cycle) throw new Error(`Cycle detected: #/${seen.cycle?.join("/")}/<root>

Set the \`cycles\` parameter to \`"ref"\` to resolve cyclical schemas with defs.`);
	}
	for (const entry of ctx.seen.entries()) {
		const seen = entry[1];
		if (schema === entry[0]) {
			extractToDef(entry);
			continue;
		}
		if (ctx.external) {
			const ext = ctx.external.registry.get(entry[0])?.id;
			if (schema !== entry[0] && ext) {
				extractToDef(entry);
				continue;
			}
		}
		if (ctx.metadataRegistry.get(entry[0])?.id) {
			extractToDef(entry);
			continue;
		}
		if (seen.cycle) {
			extractToDef(entry);
			continue;
		}
		if (seen.count > 1) {
			if (ctx.reused === "ref") extractToDef(entry);
		}
	}
	if (ctx.external) ctx.sharedDefsExtractedFor = ctx.external;
}
/** Rewrites `anyOf: [{type: "a"}, {type: "b"}]` to `type: ["a", "b"]`, which every JSON Schema draft treats as equivalent and most consumers render far better for the nullable case. Only branches that are a bare type assertion qualify — anything carrying a constraint, `$ref`, `const` or metadata is left alone. Runs after `flattenRef`, so a branch an override decorated or `$defs` extraction turned into a `$ref` is no longer bare and correctly stays in `anyOf`. `oneOf` is excluded: `integer` and `number` overlap, so "exactly one" and "at least one" are not the same there. OpenAPI 3.0 is excluded: its `type` must be a single string. */
function compactTypeUnion(schema) {
	const options = schema.anyOf;
	if (!Array.isArray(options) || options.length === 0 || schema.type !== void 0) return;
	const types = [];
	for (const option of options) {
		if (!option || typeof option !== "object") return;
		compactTypeUnion(option);
		const keys = Object.keys(option);
		if (keys.length !== 1 || keys[0] !== "type") return;
		const type = option.type;
		for (const member of Array.isArray(type) ? type : [type]) {
			if (typeof member !== "string") return;
			if (!types.includes(member)) types.push(member);
		}
	}
	delete schema.anyOf;
	schema.type = types.length === 1 ? types[0] : types;
}
/** Keywords `foldIntersection` knows how to combine. Anything else — `$ref`, `patternProperties`,
* an annotation like `description` — makes a member unfoldable, so a constraint this does not
* understand leaves the `allOf` alone instead of being silently dropped or misattributed. */
const FOLDABLE_KEYS = /* @__PURE__ */ new Set([
	"type",
	"properties",
	"required",
	"additionalProperties"
]);
const UNION_KEYS = ["oneOf", "anyOf"];
/** A member's constraint on a key it does not declare itself. A `catchall` states one; `false`, an absent `additionalProperties`, and the empty schema a loose object emits state nothing. */
function undeclaredConstraint(member) {
	const extra = member.additionalProperties;
	if (extra === void 0 || extra === false || typeof extra !== "object" || extra === null) return null;
	return Object.keys(extra).length ? extra : null;
}
/** Combines object members into the single object they describe together, or returns `null` if any of them carries a keyword outside {@link FOLDABLE_KEYS}. */
function foldObjects(members) {
	const objects = [];
	for (const member of members) {
		if (typeof member !== "object" || member.type !== "object") return null;
		for (const key in member) if (!FOLDABLE_KEYS.has(key)) return null;
		objects.push(member);
	}
	const properties = {};
	const required = /* @__PURE__ */ new Set();
	for (const object of objects) {
		for (const key in object.properties) {
			if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
			const parts = [];
			for (const other of objects) {
				const part = other.properties?.[key] ?? undeclaredConstraint(other);
				if (part === null || part === void 0) continue;
				if (!parts.some((seen) => JSON.stringify(seen) === JSON.stringify(part))) parts.push(part);
			}
			assignProp(properties, key, parts.length === 1 ? parts[0] : foldObjects(parts) ?? { allOf: parts });
		}
		for (const key of object.required ?? []) required.add(key);
	}
	const folded = {
		type: "object",
		properties
	};
	if (required.size) folded.required = [...required];
	if (objects.every((object) => object.additionalProperties === false)) folded.additionalProperties = false;
	else {
		const constraints = [];
		for (const object of objects) {
			const constraint = undeclaredConstraint(object);
			if (constraint && !constraints.some((seen) => JSON.stringify(seen) === JSON.stringify(constraint))) constraints.push(constraint);
		}
		if (constraints.length === 1) folded.additionalProperties = constraints[0];
		else if (constraints.length > 1) folded.additionalProperties = { allOf: constraints };
	}
	return folded;
}
/** `additionalProperties` in an `allOf` member sees only that member's own `properties`, so two
* closed object members reject each other's keys and the schema validates nothing. Zod's parser
* pools the key sets instead — `handleIntersectionResults` reports a key as unrecognized only when
* *every* side rejects it — so the emitted schema has to pool them too, and folding the members
* into one object is the encoding that says so on every target.
*
* This runs from `finalize`, after `extractDefs`, which is what keeps it clear of the `$ref`
* machinery: a member extracted into `$defs` is already a `$ref` by now and declines to fold, so it
* keeps its reference and its own closedness rather than being inlined as a stale copy. */
function foldIntersection(json) {
	const allOf = json.allOf;
	if (!Array.isArray(allOf) || allOf.length < 2) return;
	for (const key of FOLDABLE_KEYS) if (key in json) return;
	const unions = allOf.filter((m) => UNION_KEYS.some((k) => Array.isArray(m[k])));
	let folded = null;
	if (!unions.length) folded = foldObjects(allOf);
	else {
		const union = unions[0];
		const keyword = UNION_KEYS.find((k) => Array.isArray(union[k]));
		if (Object.keys(union).length !== 1) return;
		const rest = allOf.filter((m) => m !== union);
		const branches = union[keyword].map((branch) => foldObjects([...rest, branch]));
		if (branches.some((b) => !b)) return;
		folded = { [keyword]: branches };
	}
	if (!folded) return;
	delete json.allOf;
	assignProps(json, folded);
}
function finalize(ctx, schema) {
	const root = ctx.seen.get(schema);
	if (!root) throw new Error("Unprocessed schema. This is a bug in Zod.");
	const flattenRef = (zodSchema) => {
		const seen = ctx.seen.get(zodSchema);
		if (seen.ref === null) return;
		const schema = seen.def ?? seen.schema;
		const _cached = { ...schema };
		const ref = seen.ref;
		seen.ref = null;
		if (ref) {
			flattenRef(ref);
			const refSeen = ctx.seen.get(ref);
			const refSchema = refSeen.schema;
			if (refSchema.$ref && (ctx.target === "draft-07" || ctx.target === "draft-04" || ctx.target === "openapi-3.0")) {
				schema.allOf = schema.allOf ?? [];
				schema.allOf.push(refSchema);
			} else assignProps(schema, refSchema);
			assignProps(schema, _cached);
			if (zodSchema._zod.parent === ref) for (const key in schema) {
				if (key === "$ref" || key === "allOf") continue;
				if (!(key in _cached)) delete schema[key];
			}
			if (refSchema.$ref && refSeen.def) for (const key in schema) {
				if (key === "$ref" || key === "allOf") continue;
				if (key in refSeen.def && JSON.stringify(schema[key]) === JSON.stringify(refSeen.def[key])) delete schema[key];
			}
		}
		const parent = zodSchema._zod.parent;
		if (parent && parent !== ref) {
			flattenRef(parent);
			const parentSeen = ctx.seen.get(parent);
			if (parentSeen?.schema.$ref) {
				schema.$ref = parentSeen.schema.$ref;
				if (parentSeen.def) for (const key in schema) {
					if (key === "$ref" || key === "allOf") continue;
					if (key in parentSeen.def && JSON.stringify(schema[key]) === JSON.stringify(parentSeen.def[key])) delete schema[key];
				}
			}
		}
		ctx.override({
			zodSchema,
			jsonSchema: schema,
			path: seen.path ?? []
		});
	};
	if (!ctx.external || ctx.sharedEmitDoneFor !== ctx.external) {
		for (const entry of [...ctx.seen.entries()].reverse()) flattenRef(entry[0]);
		if (ctx.target !== "openapi-3.0") for (const entry of ctx.seen.entries()) compactTypeUnion(entry[1].def ?? entry[1].schema);
		for (const rewrite of ctx.deferred) rewrite();
		if (ctx.intersections.length) {
			const carriers = /* @__PURE__ */ new Map();
			for (const seen of ctx.seen.values()) for (const json of [seen.schema, seen.def]) {
				const allOf = json?.allOf;
				if (!Array.isArray(allOf)) continue;
				const existing = carriers.get(allOf);
				if (existing) existing.push(json);
				else carriers.set(allOf, [json]);
			}
			for (const allOf of ctx.intersections) for (const json of carriers.get(allOf) ?? []) foldIntersection(json);
		}
	}
	const result = {};
	if (ctx.target === "draft-2020-12") result.$schema = "https://json-schema.org/draft/2020-12/schema";
	else if (ctx.target === "draft-07") result.$schema = "http://json-schema.org/draft-07/schema#";
	else if (ctx.target === "draft-04") result.$schema = "http://json-schema.org/draft-04/schema#";
	else if (ctx.target === "openapi-3.0") {}
	if (ctx.external?.uri) {
		const id = ctx.external.registry.get(schema)?.id;
		if (!id) throw new Error("Schema is missing an `id` property");
		result.$id = ctx.external.uri(id);
	}
	assignProps(result, root.defId ? root.schema : root.def ?? root.schema);
	const rootMetaId = ctx.metadataRegistry.get(schema)?.id;
	if (rootMetaId !== void 0 && result.id === rootMetaId) delete result.id;
	const defs = ctx.external?.defs ?? {};
	if (!ctx.external || ctx.sharedEmitDoneFor !== ctx.external) for (const entry of ctx.seen.entries()) {
		const seen = entry[1];
		if (seen.def && seen.defId) {
			if (seen.def.id === seen.defId) delete seen.def.id;
			assignProp(defs, seen.defId, seen.def);
		}
	}
	if (ctx.external) ctx.sharedEmitDoneFor = ctx.external;
	if (ctx.external) {} else if (Object.keys(defs).length > 0) {
		if (ctx.target === "draft-2020-12") result.$defs = defs;
		else result.definitions = defs;
	}
	try {
		const finalized = JSON.parse(JSON.stringify(result));
		Object.defineProperty(finalized, "~standard", {
			value: {
				...schema["~standard"],
				jsonSchema: {
					input: createStandardJSONSchemaMethod(schema, "input", ctx.processors),
					output: createStandardJSONSchemaMethod(schema, "output", ctx.processors)
				}
			},
			enumerable: false,
			writable: false
		});
		return finalized;
	} catch (_err) {
		throw new Error("Error converting schema to JSON.");
	}
}
function isTransforming(_schema, _ctx) {
	const ctx = _ctx ?? { seen: /* @__PURE__ */ new Set() };
	if (ctx.seen.has(_schema)) return false;
	ctx.seen.add(_schema);
	const def = _schema._zod.def;
	if (def.type === "transform") return true;
	if (def.type === "array") return isTransforming(def.element, ctx);
	if (def.type === "set") return isTransforming(def.valueType, ctx);
	if (def.type === "lazy") return isTransforming(def.getter(), ctx);
	if (def.type === "promise" || def.type === "optional" || def.type === "nonoptional" || def.type === "nullable" || def.type === "readonly" || def.type === "default" || def.type === "prefault" || def.type === "catch") return isTransforming(def.innerType, ctx);
	if (def.type === "intersection") return isTransforming(def.left, ctx) || isTransforming(def.right, ctx);
	if (def.type === "record" || def.type === "map") return isTransforming(def.keyType, ctx) || isTransforming(def.valueType, ctx);
	if (def.type === "pipe") {
		if (_schema._zod.traits.has("$ZodCodec")) return true;
		return isTransforming(def.in, ctx) || isTransforming(def.out, ctx);
	}
	if (def.type === "object") {
		for (const key in def.shape) if (isTransforming(def.shape[key], ctx)) return true;
		return false;
	}
	if (def.type === "union") {
		for (const option of def.options) if (isTransforming(option, ctx)) return true;
		return false;
	}
	if (def.type === "tuple") {
		for (const item of def.items) if (isTransforming(item, ctx)) return true;
		if (def.rest && isTransforming(def.rest, ctx)) return true;
		return false;
	}
	return false;
}
/**
* Creates a toJSONSchema method for a schema instance.
* This encapsulates the logic of initializing context, processing, extracting defs, and finalizing.
*/
const createToJSONSchemaMethod = (schema, processors = {}) => (params) => {
	const ctx = initializeContext({
		...params,
		processors
	});
	processSchema(schema, ctx);
	extractDefs(ctx, schema);
	return finalize(ctx, schema);
};
const createStandardJSONSchemaMethod = (schema, io, processors = {}) => (params) => {
	const { libraryOptions, target } = params ?? {};
	const ctx = initializeContext({
		...libraryOptions ?? {},
		target,
		io,
		processors
	});
	processSchema(schema, ctx);
	extractDefs(ctx, schema);
	return finalize(ctx, schema);
};
// node_modules/zod/v4/core/json-schema-processors.js
const narrowMin = (agg, key, value) => {
	if (agg[key] === void 0 || value > agg[key]) agg[key] = value;
};
const narrowMax = (agg, key, value) => {
	if (agg[key] === void 0 || value < agg[key]) agg[key] = value;
};
const narrowBoth = (agg, value) => {
	narrowMin(agg, "minimum", value);
	narrowMax(agg, "maximum", value);
};
const addDivisor = (agg, value) => {
	agg.multipleOf ?? (agg.multipleOf = []);
	if (!agg.multipleOf.includes(value)) agg.multipleOf.push(value);
};
const addPattern = (agg, pattern) => {
	agg.patterns ?? (agg.patterns = /* @__PURE__ */ new Set());
	agg.patterns.add(pattern);
};
const intersectMime = (agg, mime) => {
	agg.mime = agg.mime ? agg.mime.filter((m) => mime.includes(m)) : [...mime];
};
const setFormat = (agg, format) => {
	agg.format = format;
	if (format.includes("int")) agg.isInt = true;
};
const minContributor = (agg, def) => narrowMin(agg, "minimum", def.minimum);
const maxContributor = (agg, def) => narrowMax(agg, "maximum", def.maximum);
const formatContributor = (ranges) => (agg, def) => {
	setFormat(agg, def.format);
	const [minimum, maximum] = ranges[def.format];
	narrowMin(agg, "minimum", minimum);
	narrowMax(agg, "maximum", maximum);
};
const contributors = {
	greater_than: (agg, def) => narrowMin(agg, def.inclusive ? "minimum" : "exclusiveMinimum", def.value),
	less_than: (agg, def) => narrowMax(agg, def.inclusive ? "maximum" : "exclusiveMaximum", def.value),
	multiple_of: (agg, def) => addDivisor(agg, def.value),
	number_format: formatContributor(NUMBER_FORMAT_RANGES),
	bigint_format: formatContributor(BIGINT_FORMAT_RANGES),
	min_length: minContributor,
	max_length: maxContributor,
	length_equals: (agg, def) => narrowBoth(agg, def.length),
	min_size: minContributor,
	max_size: maxContributor,
	size_equals: (agg, def) => narrowBoth(agg, def.size),
	string_format: (agg, def) => {
		setFormat(agg, def.format);
		if (def.pattern) addPattern(agg, def.pattern);
		if (def.format === "base64" || def.format === "base64url") agg.contentEncoding = def.format;
		if (def.local || def.precision === -1) agg.laxFormat = true;
	},
	mime_type: (agg, def) => intersectMime(agg, def.mime)
};
function aggregateChecks(schema) {
	const agg = {};
	const def = schema._zod.def;
	const list = schema._zod.traits.has("$ZodCheck") ? [schema, ...def.checks ?? []] : def.checks ?? [];
	for (const ch of list) contributors[ch._zod.def.check]?.(agg, ch._zod.def);
	const bag = schema._zod.bag;
	if (bag.minimum !== void 0) narrowMin(agg, "minimum", bag.minimum);
	if (bag.exclusiveMinimum !== void 0) narrowMin(agg, "exclusiveMinimum", bag.exclusiveMinimum);
	if (bag.maximum !== void 0) narrowMax(agg, "maximum", bag.maximum);
	if (bag.exclusiveMaximum !== void 0) narrowMax(agg, "exclusiveMaximum", bag.exclusiveMaximum);
	if (bag.multipleOf !== void 0) addDivisor(agg, bag.multipleOf);
	if (bag.format !== void 0) {
		agg.format ?? (agg.format = bag.format);
		if (bag.format.includes("int")) agg.isInt = true;
	}
	if (bag.mime) intersectMime(agg, bag.mime);
	for (const pattern of bag.patterns ?? []) addPattern(agg, pattern);
	return agg;
}
const formatMap = {
	guid: "uuid",
	url: "uri",
	datetime: "date-time",
	json_string: "json-string",
	regex: ""
};
const exactPatterns = /* @__PURE__ */ new Map([[base64Charset, base64], [base64urlCharset, base64url]]);
const exactPattern = (p) => exactPatterns.get(p) ?? p;
const stringProcessor = (schema, ctx, _json, _params) => {
	const json = _json;
	json.type = "string";
	const { minimum, maximum, format, patterns, contentEncoding, laxFormat } = aggregateChecks(schema);
	if (typeof minimum === "number") json.minLength = minimum;
	if (typeof maximum === "number") json.maxLength = maximum;
	if (format) {
		json.format = formatMap[format] ?? format;
		if (json.format === "") delete json.format;
		if (format === "time" || laxFormat) delete json.format;
	}
	if (contentEncoding) json.contentEncoding = contentEncoding;
	if (patterns && patterns.size > 0) {
		const patternList = [...patterns].map(exactPattern);
		if (patternList.length === 1) json.pattern = patternList[0].source;
		else if (patternList.length > 1) json.allOf = [...patternList.map((regex) => ({
			...ctx.target === "draft-07" || ctx.target === "draft-04" || ctx.target === "openapi-3.0" ? { type: "string" } : {},
			pattern: regex.source
		}))];
	}
};
const numberProcessor = (schema, ctx, _json, params) => {
	const json = _json;
	const { minimum, maximum, multipleOf, exclusiveMaximum, exclusiveMinimum, isInt } = aggregateChecks(schema);
	json.type = isInt ? "integer" : "number";
	const exMin = typeof exclusiveMinimum === "number" && exclusiveMinimum >= (minimum ?? Number.NEGATIVE_INFINITY);
	const exMax = typeof exclusiveMaximum === "number" && exclusiveMaximum <= (maximum ?? Number.POSITIVE_INFINITY);
	const legacy = ctx.target === "draft-04" || ctx.target === "openapi-3.0";
	if (exMin) {
		if (legacy) {
			json.minimum = exclusiveMinimum;
			json.exclusiveMinimum = true;
		} else json.exclusiveMinimum = exclusiveMinimum;
	} else if (typeof minimum === "number") json.minimum = minimum;
	if (exMax) {
		if (legacy) {
			json.maximum = exclusiveMaximum;
			json.exclusiveMaximum = true;
		} else json.exclusiveMaximum = exclusiveMaximum;
	} else if (typeof maximum === "number") json.maximum = maximum;
	if (multipleOf) {
		const divisors = /* @__PURE__ */ new Set();
		for (const divisor of multipleOf) if (Number.isFinite(divisor) && divisor !== 0) divisors.add(Math.abs(divisor));
		else handleUnrepresentable(schema, ctx, json, params, `A multipleOf divisor of ${divisor} cannot be represented in JSON Schema`);
		const [first, ...rest] = divisors;
		if (first !== void 0) json.multipleOf = first;
		if (rest.length) json.allOf = [...json.allOf ?? [], ...rest.map((m) => ({ multipleOf: m }))];
	}
};
const booleanProcessor = (_schema, _ctx, json, _params) => {
	json.type = "boolean";
};
const neverProcessor = (_schema, _ctx, json, _params) => {
	json.not = {};
};
const enumProcessor = (schema, _ctx, json, _params) => {
	const def = schema._zod.def;
	const values = getEnumValues(def.entries);
	if (values.length === 0) {
		json.not = {};
		return;
	}
	if (values.every((v) => typeof v === "number")) json.type = "number";
	if (values.every((v) => typeof v === "string")) json.type = "string";
	json.enum = values;
};
const literalProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	if (def.values.length === 0) {
		json.not = {};
		return;
	}
	const vals = [];
	for (const val of def.values) if (val === void 0) {
		if (handleUnrepresentable(schema, ctx, json, params, "Literal `undefined` cannot be represented in JSON Schema")) return;
	} else if (typeof val === "bigint") {
		if (handleUnrepresentable(schema, ctx, json, params, "BigInt literals cannot be represented in JSON Schema")) return;
		vals.push(Number(val));
	} else vals.push(val);
	if (vals.length === 0) {} else if (vals.length === 1) {
		const val = vals[0];
		json.type = val === null ? "null" : typeof val;
		if (ctx.target === "draft-04" || ctx.target === "openapi-3.0") json.enum = [val];
		else json.const = val;
	} else {
		if (vals.every((v) => typeof v === "number")) json.type = "number";
		if (vals.every((v) => typeof v === "string")) json.type = "string";
		if (vals.every((v) => typeof v === "boolean")) json.type = "boolean";
		if (vals.every((v) => v === null)) json.type = "null";
		json.enum = vals;
	}
};
const customProcessor = (schema, ctx, json, params) => {
	handleUnrepresentable(schema, ctx, json, params, "Custom types cannot be represented in JSON Schema");
};
const transformProcessor = (schema, ctx, json, params) => {
	handleUnrepresentable(schema, ctx, json, params, "Transforms cannot be represented in JSON Schema");
};
const arrayProcessor = (schema, ctx, _json, params) => {
	const json = _json;
	const def = schema._zod.def;
	const { minimum, maximum } = aggregateChecks(schema);
	if (typeof minimum === "number") json.minItems = minimum;
	if (typeof maximum === "number") json.maxItems = maximum;
	json.type = "array";
	json.items = processSchema(def.element, ctx, {
		...params,
		path: [...params.path, "items"]
	});
};
function inputOptin(schema) {
	const def = schema._zod.def;
	if (def.type === "pipe" && def.in._zod.traits.has("$ZodTransform")) return inputOptin(def.out);
	if (def.type === "catch") return inputOptin(def.innerType);
	return schema._zod.optin;
}
const objectProcessor = (schema, ctx, _json, params) => {
	const json = _json;
	const def = schema._zod.def;
	const shape = def.shape;
	if (Object.getOwnPropertySymbols(shape).length && handleUnrepresentable(schema, ctx, json, params, "Symbol keys cannot be represented in JSON Schema")) return;
	json.type = "object";
	json.properties = {};
	for (const key in shape) assignProp(json.properties, key, processSchema(shape[key], ctx, {
		...params,
		path: [
			...params.path,
			"properties",
			key
		]
	}));
	const requiredKeys = [];
	for (const key of Object.keys(shape)) {
		const field = def.shape[key];
		if (ctx.io === "input" ? inputOptin(field) === void 0 : field._zod.optout === void 0) requiredKeys.push(key);
	}
	if (requiredKeys.length > 0) json.required = requiredKeys;
	if (def.catchall?._zod.def.type === "never") json.additionalProperties = false;
	else if (!def.catchall) {
		if (ctx.io === "output") json.additionalProperties = false;
	} else if (def.catchall) json.additionalProperties = processSchema(def.catchall, ctx, {
		...params,
		path: [...params.path, "additionalProperties"]
	});
};
const unionProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	const isExclusive = def.inclusive === false;
	const options = def.options.map((x, i) => processSchema(x, ctx, {
		...params,
		path: [
			...params.path,
			isExclusive ? "oneOf" : "anyOf",
			i
		]
	}));
	if (isExclusive) json.oneOf = options;
	else json.anyOf = options;
};
const intersectionProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	const a = processSchema(def.left, ctx, {
		...params,
		path: [
			...params.path,
			"allOf",
			0
		]
	});
	const b = processSchema(def.right, ctx, {
		...params,
		path: [
			...params.path,
			"allOf",
			1
		]
	});
	const isSimpleIntersection = (val) => "allOf" in val && Object.keys(val).length === 1;
	const allOf = [...isSimpleIntersection(a) ? a.allOf : [a], ...isSimpleIntersection(b) ? b.allOf : [b]];
	json.allOf = allOf;
	ctx.intersections.push(allOf);
};
const nullableProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	const inner = processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	if (ctx.target === "openapi-3.0") {
		seen.ref = def.innerType;
		json.nullable = true;
	} else json.anyOf = [inner, { type: "null" }];
};
const nonoptionalProcessor = (schema, ctx, _json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
};
/** Round-trips a default value through JSON so the emitted schema is guaranteed to be valid JSON.
* A BigInt has no reliable encoding, so it goes through `unrepresentable` like any other
* unrepresentable value. Returns a sentinel when the caller must not write a default of its own. */
const UNREPRESENTABLE_DEFAULT = Symbol();
function serializeDefaultValue(value, schema, ctx, json, params) {
	let unrepresentable = false;
	const serialized = JSON.stringify(value, (_, val) => {
		if (typeof val !== "bigint") return val;
		unrepresentable = true;
		return null;
	});
	if (!unrepresentable) return JSON.parse(serialized);
	handleUnrepresentable(schema, ctx, json, params, "BigInt defaults cannot be represented in JSON Schema");
	return UNREPRESENTABLE_DEFAULT;
}
const defaultProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
	const value = serializeDefaultValue(def.defaultValue, schema, ctx, json, params);
	if (value !== UNREPRESENTABLE_DEFAULT) json.default = value;
};
const prefaultProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
	if (ctx.io !== "input") return;
	const value = serializeDefaultValue(def.defaultValue, schema, ctx, json, params);
	if (value !== UNREPRESENTABLE_DEFAULT) json._prefault = value;
};
const catchProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
	let catchValue;
	try {
		catchValue = def.catchValue(void 0);
	} catch {
		handleUnrepresentable(schema, ctx, json, params, "Dynamic catch values are not supported in JSON Schema");
		return;
	}
	json.default = catchValue;
};
const pipeProcessor = (schema, ctx, _json, params) => {
	const def = schema._zod.def;
	const inIsTransform = def.in._zod.traits.has("$ZodTransform");
	const innerType = ctx.io === "input" ? inIsTransform ? def.out : def.in : def.out;
	processSchema(innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = innerType;
};
const readonlyProcessor = (schema, ctx, json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
	json.readOnly = true;
};
const optionalProcessor = (schema, ctx, _json, params) => {
	const def = schema._zod.def;
	processSchema(def.innerType, ctx, params);
	const seen = ctx.seen.get(schema);
	seen.ref = def.innerType;
};
// node_modules/zod/v4/classic/errors.js
const _installedErrorProtos = /* @__PURE__ */ new WeakSet([Object.prototype, Error.prototype]);
function _lazyMethod(proto, key, make) {
	Object.defineProperty(proto, key, {
		configurable: true,
		enumerable: false,
		get() {
			const value = make(this);
			Object.defineProperty(this, key, {
				value,
				configurable: true,
				writable: true
			});
			return value;
		},
		set(value) {
			Object.defineProperty(this, key, {
				value,
				configurable: true,
				writable: true
			});
		}
	});
}
const initializer = (inst, issues) => {
	$ZodError.init(inst, issues);
	inst.name = "ZodError";
	const proto = Object.getPrototypeOf(inst);
	if (_installedErrorProtos.has(proto)) return;
	_installedErrorProtos.add(proto);
	_lazyMethod(proto, "format", (self) => (mapper) => formatError(self, mapper));
	_lazyMethod(proto, "flatten", (self) => (mapper) => flattenError(self, mapper));
	_lazyMethod(proto, "addIssue", (self) => (issue) => {
		self.issues.push(issue);
		self.message = JSON.stringify(self.issues, jsonStringifyReplacer, 2);
	});
	_lazyMethod(proto, "addIssues", (self) => (issues) => {
		self.issues.push(...issues);
		self.message = JSON.stringify(self.issues, jsonStringifyReplacer, 2);
	});
	Object.defineProperty(proto, "isEmpty", {
		configurable: true,
		enumerable: false,
		get() {
			return this.issues.length === 0;
		}
	});
};
const ZodRealError = /*@__PURE__*/ $constructor("ZodError", initializer, void 0, { Parent: Error });
// node_modules/zod/v4/classic/parse.js
const parse = /* @__PURE__ */ _parse(ZodRealError);
const parseAsync = /* @__PURE__ */ _parseAsync(ZodRealError);
const safeParse = /* @__PURE__ */ _safeParse(ZodRealError);
const safeParseAsync = /* @__PURE__ */ _safeParseAsync(ZodRealError);
const encode = /* @__PURE__ */ _encode(ZodRealError);
const decode = /* @__PURE__ */ _decode(ZodRealError);
const encodeAsync = /* @__PURE__ */ _encodeAsync(ZodRealError);
const decodeAsync = /* @__PURE__ */ _decodeAsync(ZodRealError);
const safeEncode = /* @__PURE__ */ _safeEncode(ZodRealError);
const safeDecode = /* @__PURE__ */ _safeDecode(ZodRealError);
const safeEncodeAsync = /* @__PURE__ */ _safeEncodeAsync(ZodRealError);
const safeDecodeAsync = /* @__PURE__ */ _safeDecodeAsync(ZodRealError);
// node_modules/zod/v4/classic/schemas.js
function _ensureDefaultLocale() {
	if (!globalConfig.localeError) config(en_default());
}
function _ensureDefaultMemoizer() {
	if (!globalConfig.memoizer) config({ memoizer: memoizer() });
}
const ZodType = /*@__PURE__*/ $constructor("ZodType", (inst, def) => {
	_ensureDefaultLocale();
	$ZodType.init(inst, def);
	inst.def = def;
	inst.type = def.type;
	return inst;
}, {
	check(...chks) {
		const def = this.def;
		return this.clone(mergeDefs(def, { checks: [...def.checks ?? [], ...chks.map((ch) => typeof ch === "function" ? { _zod: {
			check: ch,
			def: { check: "custom" },
			onattach: []
		} } : ch)] }), { parent: true });
	},
	with(...chks) {
		return this.check(...chks);
	},
	clone(def, params) {
		return clone(this, def, params);
	},
	brand() {
		return this;
	},
	register(reg, meta) {
		reg.add(this, meta);
		return this;
	},
	refine(check, params) {
		return this.check(refine(check, params));
	},
	superRefine(refinement, params) {
		return this.check(superRefine(refinement, params));
	},
	overwrite(fn) {
		return this.check(/* @__PURE__ */ _overwrite(fn));
	},
	optional() {
		return optional(this);
	},
	exactOptional() {
		return exactOptional(this);
	},
	nullable() {
		return nullable(this);
	},
	nullish() {
		return optional(nullable(this));
	},
	nonoptional(params) {
		return nonoptional(this, params);
	},
	array() {
		return array(this);
	},
	or(arg) {
		return union([this, arg]);
	},
	and(arg) {
		return intersection(this, arg);
	},
	transform(tx) {
		return pipe(this, transform(tx));
	},
	default(d) {
		return _default(this, d);
	},
	prefault(d) {
		return prefault(this, d);
	},
	catch(params) {
		return _catch(this, params);
	},
	pipe(target) {
		return pipe(this, target);
	},
	readonly() {
		return readonly(this);
	},
	describe(description) {
		const cl = this.clone();
		globalRegistry.add(cl, { description });
		return cl;
	},
	meta(...args) {
		if (args.length === 0) return globalRegistry.get(this);
		const cl = this.clone();
		globalRegistry.add(cl, args[0]);
		return cl;
	},
	isOptional() {
		return this.safeParse(void 0).success;
	},
	isNullable() {
		return this.safeParse(null).success;
	},
	apply(fn, ...args) {
		return args.length === 0 ? fn(this) : fn(this, ...args);
	},
	get "~standard"() {
		return hide(this, "~standard", {
			...standardProps(this),
			jsonSchema: {
				input: createStandardJSONSchemaMethod(this, "input"),
				output: createStandardJSONSchemaMethod(this, "output")
			}
		});
	},
	set "~standard"(value) {
		own(this, "~standard", value);
	},
	parse: function _parse(data, params) {
		return parse(this, data, params, { callee: _parse });
	},
	parseAsync: async function _parseAsync(data, params) {
		return await parseAsync(this, data, params, { callee: _parseAsync });
	},
	safeParse(data, params) {
		return safeParse(this, data, params);
	},
	async safeParseAsync(data, params) {
		return safeParseAsync(this, data, params);
	},
	get spa() {
		return this?.safeParseAsync;
	},
	set spa(value) {
		own(this, "spa", value);
	},
	validate(data, params) {
		return validate(this, data, params);
	},
	validateAsync(data, params) {
		return validateAsync$1(this, data, params);
	},
	encode: function _encode(data, params) {
		return encode(this, data, params, { callee: _encode });
	},
	decode: function _decode(data, params) {
		return decode(this, data, params, { callee: _decode });
	},
	encodeAsync: async function _encodeAsync(data, params) {
		return await encodeAsync(this, data, params, { callee: _encodeAsync });
	},
	decodeAsync: async function _decodeAsync(data, params) {
		return await decodeAsync(this, data, params, { callee: _decodeAsync });
	},
	safeEncode(data, params) {
		return safeEncode(this, data, params);
	},
	safeDecode(data, params) {
		return safeDecode(this, data, params);
	},
	async safeEncodeAsync(data, params) {
		return safeEncodeAsync(this, data, params);
	},
	async safeDecodeAsync(data, params) {
		return safeDecodeAsync(this, data, params);
	},
	toJSONSchema(params) {
		return createToJSONSchemaMethod(this, {})(params);
	},
	get description() {
		return globalRegistry.get(this)?.description;
	},
	get _def() {
		return this._zod.def;
	}
});
/** @internal */
const _ZodString = /*@__PURE__*/ $constructor("_ZodString", (inst, def) => {
	$ZodString.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => stringProcessor(inst, ctx, json, params);
}, /*@__PURE__*/ derived({
	format: (inst) => aggregateChecks(inst).format ?? null,
	minLength: (inst) => aggregateChecks(inst).minimum ?? null,
	maxLength: (inst) => aggregateChecks(inst).maximum ?? null
}, {
	regex(...args) {
		return this.check(/* @__PURE__ */ _regex(...args));
	},
	includes(...args) {
		return this.check(/* @__PURE__ */ _includes(...args));
	},
	startsWith(...args) {
		return this.check(/* @__PURE__ */ _startsWith(...args));
	},
	endsWith(...args) {
		return this.check(/* @__PURE__ */ _endsWith(...args));
	},
	min(...args) {
		return this.check(/* @__PURE__ */ _minLength(...args));
	},
	max(...args) {
		return this.check(/* @__PURE__ */ _maxLength(...args));
	},
	length(...args) {
		return this.check(/* @__PURE__ */ _length(...args));
	},
	nonempty(...args) {
		return this.check(/* @__PURE__ */ _minLength(1, ...args));
	},
	lowercase(params) {
		return this.check(/* @__PURE__ */ _lowercase(params));
	},
	uppercase(params) {
		return this.check(/* @__PURE__ */ _uppercase(params));
	},
	trim() {
		return this.check(/* @__PURE__ */ _trim());
	},
	normalize(...args) {
		return this.check(/* @__PURE__ */ _normalize(...args));
	},
	toLowerCase() {
		return this.check(/* @__PURE__ */ _toLowerCase());
	},
	toUpperCase() {
		return this.check(/* @__PURE__ */ _toUpperCase());
	},
	slugify() {
		return this.check(/* @__PURE__ */ _slugify());
	}
}));
const ZodString = /*@__PURE__*/ $constructor("ZodString", (inst, def) => {
	$ZodString.init(inst, def);
	_ZodString.init(inst, def);
}, {
	email(params) {
		return this.check(/* @__PURE__ */ _email(ZodEmail, params));
	},
	url(params) {
		return this.check(/* @__PURE__ */ _url(ZodURL, params));
	},
	jwt(params) {
		return this.check(/* @__PURE__ */ _jwt(ZodJWT, params));
	},
	emoji(params) {
		return this.check(/* @__PURE__ */ _emoji(ZodEmoji, params));
	},
	guid(params) {
		return this.check(/* @__PURE__ */ _guid(ZodGUID, params));
	},
	uuid(params) {
		return this.check(/* @__PURE__ */ _uuid(ZodUUID, params));
	},
	uuidv4(params) {
		return this.check(/* @__PURE__ */ _uuidv4(ZodUUID, params));
	},
	uuidv6(params) {
		return this.check(/* @__PURE__ */ _uuidv6(ZodUUID, params));
	},
	uuidv7(params) {
		return this.check(/* @__PURE__ */ _uuidv7(ZodUUID, params));
	},
	nanoid(params) {
		return this.check(/* @__PURE__ */ _nanoid(ZodNanoID, params));
	},
	cuid(params) {
		return this.check(/* @__PURE__ */ _cuid(ZodCUID, params));
	},
	cuid2(params) {
		return this.check(/* @__PURE__ */ _cuid2(ZodCUID2, params));
	},
	ulid(params) {
		return this.check(/* @__PURE__ */ _ulid(ZodULID, params));
	},
	base64(params) {
		return this.check(/* @__PURE__ */ _base64(ZodBase64, params));
	},
	base64url(params) {
		return this.check(/* @__PURE__ */ _base64url(ZodBase64URL, params));
	},
	xid(params) {
		return this.check(/* @__PURE__ */ _xid(ZodXID, params));
	},
	ksuid(params) {
		return this.check(/* @__PURE__ */ _ksuid(ZodKSUID, params));
	},
	ipv4(params) {
		return this.check(/* @__PURE__ */ _ipv4(ZodIPv4, params));
	},
	ipv6(params) {
		return this.check(/* @__PURE__ */ _ipv6(ZodIPv6, params));
	},
	cidrv4(params) {
		return this.check(/* @__PURE__ */ _cidrv4(ZodCIDRv4, params));
	},
	cidrv6(params) {
		return this.check(/* @__PURE__ */ _cidrv6(ZodCIDRv6, params));
	},
	e164(params) {
		return this.check(/* @__PURE__ */ _e164(ZodE164, params));
	},
	datetime(params) {
		return this.check(/* @__PURE__ */ _isoDateTime(ZodISODateTime, params));
	},
	date(params) {
		return this.check(/* @__PURE__ */ _isoDate(ZodISODate, params));
	},
	time(params) {
		return this.check(/* @__PURE__ */ _isoTime(ZodISOTime, params));
	},
	duration(params) {
		return this.check(/* @__PURE__ */ _isoDuration(ZodISODuration, params));
	}
});
function string(params) {
	return /* @__PURE__ */ _string(ZodString, params);
}
const ZodStringFormat = /*@__PURE__*/ $constructor("ZodStringFormat", (inst, def) => {
	$ZodStringFormat.init(inst, def);
	_ZodString.init(inst, def);
});
const ZodISODateTime = /*@__PURE__*/ $constructor("ZodISODateTime", (inst, def) => {
	$ZodISODateTime.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodISODate = /*@__PURE__*/ $constructor("ZodISODate", (inst, def) => {
	$ZodISODate.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodISOTime = /*@__PURE__*/ $constructor("ZodISOTime", (inst, def) => {
	$ZodISOTime.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodISODuration = /*@__PURE__*/ $constructor("ZodISODuration", (inst, def) => {
	$ZodISODuration.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodEmail = /*@__PURE__*/ $constructor("ZodEmail", (inst, def) => {
	$ZodEmail.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodGUID = /*@__PURE__*/ $constructor("ZodGUID", (inst, def) => {
	$ZodGUID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodUUID = /*@__PURE__*/ $constructor("ZodUUID", (inst, def) => {
	$ZodUUID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodURL = /*@__PURE__*/ $constructor("ZodURL", (inst, def) => {
	$ZodURL.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodEmoji = /*@__PURE__*/ $constructor("ZodEmoji", (inst, def) => {
	$ZodEmoji.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodNanoID = /*@__PURE__*/ $constructor("ZodNanoID", (inst, def) => {
	$ZodNanoID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
/**
* @deprecated CUID v1 is deprecated by its authors due to information leakage
* (timestamps embedded in the id). Use {@link ZodCUID2} instead.
* See https://github.com/paralleldrive/cuid.
*/
const ZodCUID = /*@__PURE__*/ $constructor("ZodCUID", (inst, def) => {
	$ZodCUID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodCUID2 = /*@__PURE__*/ $constructor("ZodCUID2", (inst, def) => {
	$ZodCUID2.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodULID = /*@__PURE__*/ $constructor("ZodULID", (inst, def) => {
	$ZodULID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodXID = /*@__PURE__*/ $constructor("ZodXID", (inst, def) => {
	$ZodXID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodKSUID = /*@__PURE__*/ $constructor("ZodKSUID", (inst, def) => {
	$ZodKSUID.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodIPv4 = /*@__PURE__*/ $constructor("ZodIPv4", (inst, def) => {
	$ZodIPv4.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodIPv6 = /*@__PURE__*/ $constructor("ZodIPv6", (inst, def) => {
	$ZodIPv6.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodCIDRv4 = /*@__PURE__*/ $constructor("ZodCIDRv4", (inst, def) => {
	$ZodCIDRv4.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodCIDRv6 = /*@__PURE__*/ $constructor("ZodCIDRv6", (inst, def) => {
	$ZodCIDRv6.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodBase64 = /*@__PURE__*/ $constructor("ZodBase64", (inst, def) => {
	$ZodBase64.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodBase64URL = /*@__PURE__*/ $constructor("ZodBase64URL", (inst, def) => {
	$ZodBase64URL.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodE164 = /*@__PURE__*/ $constructor("ZodE164", (inst, def) => {
	$ZodE164.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodJWT = /*@__PURE__*/ $constructor("ZodJWT", (inst, def) => {
	$ZodJWT.init(inst, def);
	ZodStringFormat.init(inst, def);
});
const ZodNumber = /*@__PURE__*/ $constructor("ZodNumber", (inst, def) => {
	$ZodNumber.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => numberProcessor(inst, ctx, json, params);
	inst.isFinite = true;
}, /*@__PURE__*/ derived({
	minValue: (inst) => {
		const { minimum, exclusiveMinimum } = aggregateChecks(inst);
		return Math.max(minimum ?? Number.NEGATIVE_INFINITY, exclusiveMinimum ?? Number.NEGATIVE_INFINITY);
	},
	maxValue: (inst) => {
		const { maximum, exclusiveMaximum } = aggregateChecks(inst);
		return Math.min(maximum ?? Number.POSITIVE_INFINITY, exclusiveMaximum ?? Number.POSITIVE_INFINITY);
	},
	isInt: (inst) => {
		const { isInt, multipleOf } = aggregateChecks(inst);
		return !!isInt || !!multipleOf?.some(Number.isSafeInteger);
	},
	format: (inst) => aggregateChecks(inst).format ?? null
}, {
	gt(value, params) {
		return this.check(/* @__PURE__ */ _gt(value, params));
	},
	gte(value, params) {
		return this.check(/* @__PURE__ */ _gte(value, params));
	},
	min(value, params) {
		return this.check(/* @__PURE__ */ _gte(value, params));
	},
	lt(value, params) {
		return this.check(/* @__PURE__ */ _lt(value, params));
	},
	lte(value, params) {
		return this.check(/* @__PURE__ */ _lte(value, params));
	},
	max(value, params) {
		return this.check(/* @__PURE__ */ _lte(value, params));
	},
	int(params) {
		return this.check(int(params));
	},
	safe(params) {
		return this.check(int(params));
	},
	positive(params) {
		return this.check(/* @__PURE__ */ _gt(0, params));
	},
	nonnegative(params) {
		return this.check(/* @__PURE__ */ _gte(0, params));
	},
	negative(params) {
		return this.check(/* @__PURE__ */ _lt(0, params));
	},
	nonpositive(params) {
		return this.check(/* @__PURE__ */ _lte(0, params));
	},
	multipleOf(value, params) {
		return this.check(/* @__PURE__ */ _multipleOf(value, params));
	},
	step(value, params) {
		return this.check(/* @__PURE__ */ _multipleOf(value, params));
	},
	finite() {
		return this;
	}
}));
function number(params) {
	return /* @__PURE__ */ _number(ZodNumber, params);
}
const ZodNumberFormat = /*@__PURE__*/ $constructor("ZodNumberFormat", (inst, def) => {
	$ZodNumberFormat.init(inst, def);
	ZodNumber.init(inst, def);
});
function int(params) {
	return /* @__PURE__ */ _int(ZodNumberFormat, params);
}
const ZodBoolean = /*@__PURE__*/ $constructor("ZodBoolean", (inst, def) => {
	$ZodBoolean.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => booleanProcessor(inst, ctx, json, params);
});
function boolean(params) {
	return /* @__PURE__ */ _boolean(ZodBoolean, params);
}
const ZodUnknown = /*@__PURE__*/ $constructor("ZodUnknown", (inst, def) => {
	$ZodUnknown.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => void 0;
});
function unknown() {
	return /* @__PURE__ */ _unknown(ZodUnknown);
}
const ZodNever = /*@__PURE__*/ $constructor("ZodNever", (inst, def) => {
	$ZodNever.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => neverProcessor(inst, ctx, json, params);
});
function never(params) {
	return /* @__PURE__ */ _never(ZodNever, params);
}
const ZodArray = /*@__PURE__*/ $constructor("ZodArray", (inst, def) => {
	_ensureDefaultMemoizer();
	$ZodArray.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => arrayProcessor(inst, ctx, json, params);
	inst.element = def.element;
}, {
	min(n, params) {
		return this.check(/* @__PURE__ */ _minLength(n, params));
	},
	nonempty(params) {
		return this.check(/* @__PURE__ */ _minLength(1, params));
	},
	max(n, params) {
		return this.check(/* @__PURE__ */ _maxLength(n, params));
	},
	length(n, params) {
		return this.check(/* @__PURE__ */ _length(n, params));
	},
	unwrap() {
		return this.element;
	}
});
function array(element, params) {
	return /* @__PURE__ */ _array(ZodArray, element, params);
}
const ZodObject = /*@__PURE__*/ $constructor("ZodObject", (inst, def) => {
	_ensureDefaultMemoizer();
	$ZodObjectJIT.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => objectProcessor(inst, ctx, json, params);
	installLazyProp(inst, "shape", (self) => self._zod.def.shape, false);
}, {
	keyof() {
		return _enum(Object.keys(this._zod.def.shape));
	},
	catchall(catchall) {
		return this.clone(mergeDefs(this._zod.def, { catchall }));
	},
	passthrough() {
		return this.clone(mergeDefs(this._zod.def, { catchall: unknown() }));
	},
	loose() {
		return this.clone(mergeDefs(this._zod.def, { catchall: unknown() }));
	},
	strict() {
		return this.clone(mergeDefs(this._zod.def, { catchall: never() }));
	},
	strip() {
		return this.clone(mergeDefs(this._zod.def, { catchall: void 0 }));
	},
	extend(incoming) {
		return extend(this, incoming);
	},
	safeExtend(incoming) {
		return safeExtend(this, incoming);
	},
	merge(other) {
		return merge(this, other);
	},
	pick(mask) {
		return pick(this, mask);
	},
	omit(mask) {
		return omit(this, mask);
	},
	partial(...args) {
		return partial(ZodOptional, this, args[0]);
	},
	exactPartial(...args) {
		return partial(ZodExactOptional, this, args[0], "exactPartial");
	},
	required(...args) {
		return required(ZodNonOptional, this, args[0]);
	}
});
function object(shape, params) {
	const def = {
		type: "object",
		shape: shape ?? {},
		...normalizeParams(params)
	};
	return new ZodObject(def);
}
const ZodUnion = /*@__PURE__*/ $constructor("ZodUnion", (inst, def) => {
	$ZodUnion.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => unionProcessor(inst, ctx, json, params);
	inst.options = def.options;
});
function union(options, params) {
	return new ZodUnion({
		type: "union",
		options,
		...normalizeParams(params)
	});
}
const ZodDiscriminatedUnion = /*@__PURE__*/ $constructor("ZodDiscriminatedUnion", (inst, def) => {
	ZodUnion.init(inst, def);
	$ZodDiscriminatedUnion.init(inst, def);
});
function discriminatedUnion(discriminator, options, params) {
	return new ZodDiscriminatedUnion({
		type: "union",
		options,
		discriminator,
		...normalizeParams(params)
	});
}
const ZodIntersection = /*@__PURE__*/ $constructor("ZodIntersection", (inst, def) => {
	$ZodIntersection.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => intersectionProcessor(inst, ctx, json, params);
});
function intersection(left, right) {
	return new ZodIntersection({
		type: "intersection",
		left,
		right
	});
}
const ZodEnum = /*@__PURE__*/ $constructor("ZodEnum", (inst, def) => {
	$ZodEnum.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => enumProcessor(inst, ctx, json, params);
	inst.enum = def.entries;
	inst.options = [...inst._zod.values];
	const keys = new Set(Object.keys(def.entries));
	inst.extract = (values, params) => {
		const newEntries = {};
		for (const value of values) if (keys.has(value)) newEntries[value] = def.entries[value];
		else throw new Error(`Key ${value} not found in enum`);
		return new ZodEnum({
			...def,
			checks: [],
			...normalizeParams(params),
			entries: newEntries
		});
	};
	inst.exclude = (values, params) => {
		const newEntries = { ...def.entries };
		for (const value of values) if (keys.has(value)) delete newEntries[value];
		else throw new Error(`Key ${value} not found in enum`);
		return new ZodEnum({
			...def,
			checks: [],
			...normalizeParams(params),
			entries: newEntries
		});
	};
});
function _enum(values, params) {
	const entries = Array.isArray(values) ? Object.fromEntries(values.map((v) => [v, v])) : values;
	return new ZodEnum({
		type: "enum",
		entries,
		...normalizeParams(params)
	});
}
const ZodLiteral = /*@__PURE__*/ $constructor("ZodLiteral", (inst, def) => {
	$ZodLiteral.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => literalProcessor(inst, ctx, json, params);
	inst.values = new Set(def.values);
	Object.defineProperty(inst, "value", { get() {
		if (def.values.length > 1) throw new Error("This schema contains multiple valid literal values. Use `.values` instead.");
		return def.values[0];
	} });
});
function literal(value, params) {
	return new ZodLiteral({
		type: "literal",
		values: Array.isArray(value) ? value : [value],
		...normalizeParams(params)
	});
}
const ZodTransform = /*@__PURE__*/ $constructor("ZodTransform", (inst, def) => {
	_ensureDefaultMemoizer();
	$ZodTransform.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => transformProcessor(inst, ctx, json, params);
	inst._zod.parse = (payload, _ctx) => {
		if (_ctx.direction === "backward") throw new $ZodEncodeError(inst.constructor.name);
		payload.addIssue = (issue$1) => {
			if (typeof issue$1 === "string") payload.issues.push(issue(issue$1, payload.value, def));
			else {
				const _issue = issue$1;
				if (_issue.fatal) _issue.continue = false;
				_issue.code ?? (_issue.code = "custom");
				if (!("input" in _issue)) _issue.input = payload.value;
				_issue.inst ?? (_issue.inst = inst);
				payload.issues.push(issue(_issue));
			}
		};
		const output = def.transform(payload.value, payload);
		if (output instanceof Promise) return output.then((output) => {
			payload.value = output;
			return payload;
		});
		payload.value = output;
		return payload;
	};
});
function transform(fn) {
	return new ZodTransform({
		type: "transform",
		transform: fn
	});
}
const ZodOptional = /*@__PURE__*/ $constructor("ZodOptional", (inst, def) => {
	$ZodOptional.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => optionalProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function optional(innerType) {
	return new ZodOptional({
		type: "optional",
		innerType
	});
}
const ZodExactOptional = /*@__PURE__*/ $constructor("ZodExactOptional", (inst, def) => {
	$ZodExactOptional.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => optionalProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function exactOptional(innerType) {
	return new ZodExactOptional({
		type: "optional",
		innerType
	});
}
const ZodNullable = /*@__PURE__*/ $constructor("ZodNullable", (inst, def) => {
	$ZodNullable.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => nullableProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function nullable(innerType) {
	return new ZodNullable({
		type: "nullable",
		innerType
	});
}
const ZodDefault = /*@__PURE__*/ $constructor("ZodDefault", (inst, def) => {
	$ZodDefault.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => defaultProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
	inst.removeDefault = inst.unwrap;
});
function _default(innerType, defaultValue) {
	return new ZodDefault({
		type: "default",
		innerType,
		get defaultValue() {
			return typeof defaultValue === "function" ? defaultValue() : shallowClone(defaultValue);
		}
	});
}
const ZodPrefault = /*@__PURE__*/ $constructor("ZodPrefault", (inst, def) => {
	$ZodPrefault.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => prefaultProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function prefault(innerType, defaultValue) {
	return new ZodPrefault({
		type: "prefault",
		innerType,
		get defaultValue() {
			return typeof defaultValue === "function" ? defaultValue() : shallowClone(defaultValue);
		}
	});
}
const ZodNonOptional = /*@__PURE__*/ $constructor("ZodNonOptional", (inst, def) => {
	$ZodNonOptional.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => nonoptionalProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function nonoptional(innerType, params) {
	return new ZodNonOptional({
		type: "nonoptional",
		innerType,
		...normalizeParams(params)
	});
}
const ZodCatch = /*@__PURE__*/ $constructor("ZodCatch", (inst, def) => {
	$ZodCatch.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => catchProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
	inst.removeCatch = inst.unwrap;
});
function _catch(innerType, catchValue) {
	return new ZodCatch({
		type: "catch",
		innerType,
		catchValue: typeof catchValue === "function" ? catchValue : constantCatch(catchValue)
	});
}
const ZodPipe = /*@__PURE__*/ $constructor("ZodPipe", (inst, def) => {
	$ZodPipe.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => pipeProcessor(inst, ctx, json, params);
	inst.in = def.in;
	inst.out = def.out;
});
function pipe(in_, out) {
	return new ZodPipe({
		type: "pipe",
		in: in_,
		out
	});
}
const ZodReadonly = /*@__PURE__*/ $constructor("ZodReadonly", (inst, def) => {
	$ZodReadonly.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => readonlyProcessor(inst, ctx, json, params);
	inst.unwrap = () => inst._zod.def.innerType;
});
function readonly(innerType) {
	return new ZodReadonly({
		type: "readonly",
		innerType
	});
}
const ZodCustom = /*@__PURE__*/ $constructor("ZodCustom", (inst, def) => {
	$ZodCustom.init(inst, def);
	ZodType.init(inst, def);
	inst._zod.processJSONSchema = (ctx, json, params) => customProcessor(inst, ctx, json, params);
});
function refine(fn, _params = {}) {
	return /* @__PURE__ */ _refine(ZodCustom, fn, _params);
}
function superRefine(fn, params) {
	return /* @__PURE__ */ _superRefine(fn, params);
}
// src/core/standingOrders.ts
/**
* Standing orders: "keep an eye on the render folder and tell me when it has 240
* files", "tell me if the NAS stops answering", "let me know when the service is back".
*
* An order is a check that is run again every few minutes and a condition on what it
* prints. When the condition comes true she is told, and she tells the user. That is
* all an order can do. In particular:
*
* - A check only ever looks. On this PC it must be a command the shell rules recognise
*   as read-only; on another machine it must be one of the plain status commands; or it
*   is a web address, of which only "did it answer, and with what number" is kept.
*   This is checked when the order is made, again when it is read back from disk, and
*   again every time it runs, so an order can never be a way of running something
*   unattended that the user would have been asked about.
* - Making an order is always put to the user, with the exact check and how often.
* - What a check printed is text from outside. It reaches her clipped and marked as such,
*   in a turn where she has no tools.
* - Orders end: after they have spoken (unless they repeat), and after a week either way.
*/
const TELL_WHEN = [
	"contains",
	"missing",
	"changes",
	"above",
	"below",
	"fails",
	"works"
];
const CheckSchema = discriminatedUnion("kind", [object({
	kind: literal("command"),
	/** "here" for this PC, otherwise the id of one of the user's machines. */
	where: string(),
	/** The machine's name when the order was made, for telling the user. */
	whereName: string().max(80).default("this PC"),
	/**
	* Who she signs in as and where, when the order was made. The check runs only while
	* the machine of that id is still this one: an entry pointed at another server since
	* is not what the user agreed to.
	*/
	target: string().max(200).default(""),
	command: string()
}), object({
	kind: literal("address"),
	address: string()
})]);
object({
	id: string(),
	/** What the user asked to be told, in their words. */
	title: string().min(1).max(140),
	check: CheckSchema,
	tellWhen: _enum(TELL_WHEN),
	/** The words or the number the condition is about; empty where it needs none. */
	value: string().max(120).default(""),
	everyMinutes: number().min(1).max(1440),
	/** Speak every time the condition comes true again, not just the first time. */
	repeat: boolean().default(false),
	createdAt: string(),
	expiresAt: string(),
	/** What the check printed the first time, for "tell me when it changes". */
	baseline: string().nullable().default(null),
	/** Whether the condition held at the last look. Null before the first. */
	held: boolean().nullable().default(null),
	lastCheckedAt: string().nullable().default(null)
});
object({
	version: literal(1),
	orders: array(unknown())
});
new RegExp(`(${CANONICAL_PRIVATE_APPS.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "i");
// src/core/permissions.ts
/** The tools the assistant has. Their names are what the model calls. */
const TOOLS = {
	runCommand: "run_command",
	readFile: "read_file",
	writeFile: "write_file",
	webSearch: "web_search",
	readWebPage: "read_web_page",
	remember: "remember",
	recall: "recall",
	forget: "forget",
	findApps: "find_apps",
	openApp: "open_app",
	open: "open",
	shipStatus: "ship_status",
	setReminder: "set_reminder",
	reminders: "reminders",
	startMission: "start_mission",
	planMission: "plan_mission",
	missions: "missions",
	deckLog: "deck_log",
	calculate: "calculate",
	weather: "weather",
	findFiles: "find_files",
	lookAtScreen: "look_at_screen",
	windows: "windows",
	sound: "sound",
	clipboard: "clipboard",
	lockScreen: "lock_screen",
	research: "research",
	selfCheck: "self_check",
	tidyStorage: "tidy_storage",
	operate: "operate",
	listenToPc: "listen_to_pc",
	phone: "phone",
	borrowPhoneCamera: "borrow_phone_camera",
	remote: "remote",
	keepWatch: "keep_watch",
	notifications: "notifications",
	agenda: "agenda"
};
TOOLS.webSearch, TOOLS.recall, TOOLS.findApps, TOOLS.openApp, TOOLS.shipStatus, TOOLS.calculate, TOOLS.weather, TOOLS.sound, TOOLS.lockScreen, TOOLS.selfCheck, TOOLS.listenToPc, TOOLS.notifications;
TOOLS.readFile, TOOLS.webSearch, TOOLS.readWebPage, TOOLS.recall, TOOLS.findApps, TOOLS.shipStatus, TOOLS.calculate, TOOLS.weather, TOOLS.findFiles, TOOLS.lookAtScreen, TOOLS.selfCheck, TOOLS.listenToPc, TOOLS.notifications;
TOOLS.readFile, TOOLS.writeFile, TOOLS.findFiles, TOOLS.runCommand, TOOLS.startMission, TOOLS.remote;
TOOLS.webSearch, TOOLS.research, TOOLS.readWebPage, TOOLS.remote, TOOLS.phone, TOOLS.borrowPhoneCamera, TOOLS.keepWatch;
// src/core/workerMesh.ts
/** Parses an IPv6 address literal (optionally bracketed/zone-suffixed/IPv4-embedded) into 8 16-bit groups. */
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
/** True only for loopback or private LAN/VPN IP addresses; public, metadata, and link-local hosts are refused. */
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
// src/core/listenerSecurity.ts
const DEFAULT_MEMORY_VISIBILITIES = ["public", "shared"];
const DEFAULT_MEMORY_NAMESPACES = [""];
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
/**
* Normalizes a host literal by trimming whitespace, stripping brackets (`[::1]`),
* stripping `%zoneId` suffixes, stripping trailing DNS dots, lowercasing,
* and canonicalizing IPv4-mapped/compatible IPv6 loopback/addresses.
*/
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
/**
* True strictly for loopback hosts (`127.0.0.0/8`, `::1`, `localhost`, `::ffff:127.0.0.1`,
* `0:0:0:0:0:0:0:1`, `[::1]`, etc.). Rejects `0.0.0.0`, `::`, link-local, LAN, and public hosts.
*/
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
/**
* Validates listener bind host policy:
* - `localApi` & `mcpServer`: loopback-only (rejects all non-loopback hosts).
* - `a2a` & `wyoming`: loopback always allowed; private LAN allowed ONLY when `lanOptIn === true`;
*   unspecified (`0.0.0.0`, `::`), link-local/metadata (`169.254.*`, `fe80:*`), and public hosts
*   rejected (unless `allowPublicHostPolicy === true` for non-bogon public hosts).
*/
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
/**
* Stores SHA-256 digests of listener tokens and verifies presented bearer tokens
* in constant time across ALL registered entries (no early exit).
*/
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
	hasScope(verified, requiredScope) {
		return verified.scopes.includes(requiredScope);
	}
	summaries() {
		return this.records.map((r) => ({
			id: r.id,
			label: r.label,
			scopes: [...r.scopes],
			namespaces: [...r.memoryScope.namespaces],
			visibilities: [...r.memoryScope.visibilities],
			kinds: r.memoryScope.kinds ? [...r.memoryScope.kinds] : null,
			allowEpisodes: r.memoryScope.allowEpisodes
		}));
	}
};
/** Normalizes remote IP strings (e.g. `::ffff:127.0.0.1` -> `127.0.0.1`, strips zone ID). */
function normalizeClientIp(rawIp) {
	if (!rawIp || typeof rawIp !== "string") return "unknown";
	return normalizeHostLiteral(rawIp) || "unknown";
}
/**
* Bounded per-client sliding-window rate limiter.
* Enforces independent limits per key (`ip:<ip>` or `ip:<ip>|tok:<id>`)
* and evicts expired/oldest keys once `maxKeys` is reached.
*/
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
	get trackedKeyCount() {
		return this.buckets.size;
	}
};
/** Recursively scrubs string values in JSON-serializable payloads using the supplied scrubber. */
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
// plugins/home-assistant-mqtt/wyoming.ts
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
	onSynthesize;
	onSatelliteEvent;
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
			wakeWords: options.info?.wakeWords ?? ["astra"]
		};
		this.onTranscribe = options.onTranscribe;
		this.onSynthesize = options.onSynthesize;
		this.onSatelliteEvent = options.onSatelliteEvent;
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
	buildInfoEvent() {
		const attribution = {
			name: "Astra Navi",
			url: "https://github.com/bwiemz/astra-navi-desktop"
		};
		return {
			type: "info",
			data: {
				asr: [{
					name: "astra-asr",
					description: this.info.description,
					installed: true,
					version: this.info.version,
					attribution,
					models: [{
						name: "astra-multilingual-asr",
						description: "Local Moonshine / Qwen3-ASR bridge",
						installed: true,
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
					let result;
					try {
						result = this.onTranscribe ? await withDeadline(this.onTranscribe(combined, audioFormat, {
							language: pendingLanguage,
							remoteAddress: remoteIp
						}), this.requestTimeoutMs, "Wyoming transcribe request timed out.") : { text: "" };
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
					return {
						ok: (deps.onCallService ? await deps.onCallService(domain, service, entityId) : { ok: true }).ok,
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
async function execute(input = {}, context = {}) {
	const args = typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"]) ? input["args"] : input;
	const rawAction = typeof context.action === "string" && context.action.trim() && context.action !== "run" ? context.action.trim() : typeof input["tool"] === "string" && input["tool"].trim() ? input["tool"].trim() : "plugin:ha.list_entities";
	return createHomeAssistantMqttPlugin({ brokerHost: typeof args["host"] === "string" && args["host"].trim() ? args["host"].trim() : "192.168.50.10" }).handleTool(rawAction, args);
}
export { WYOMING_PROTOCOL_VERSION, WyomingBridgeServer, WyomingFrameParser, WyomingTcpClient, createHomeAssistantMqttPlugin, execute as default, execute, encodeWyomingEvent };
