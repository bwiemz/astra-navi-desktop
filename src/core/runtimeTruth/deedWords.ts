/**
 * The words for what was done. A sentence of hers has its words for a deed ("I cancelled the
 * meeting"), and a call has its own (`calendar.delete_event`, `docker compose down`, a button
 * "Send"). These tables say which of the one go with which of the other. `deedEvidence.ts` holds a
 * sentence against a call with them, `callWords.ts` reads the words off a call.
 *
 * What is missing here only makes the check stricter: then a call does not back the sentence.
 */

export interface Deed {
  /** Verbs that say it by themselves: "I cancelled it." */
  readonly said?: string;
  /** Verbs that say it only with the thing or the place named: "I turned off your alarm", not "I turned it off". */
  readonly saidOf?: string;
  /** What a call that does it is called. */
  readonly does: string;
  /** What it is done to so often that the call need not name it, with one of the verbs of `said`. */
  readonly usual?: string;
  /** True where only the usual things count, and not what the call names. */
  readonly onlyUsual?: true;
}

const FILES = "files?|folders?";
const WORK = "changes?|work|code|updates?|fix(?:es)?|commits?|branch|repo|repository";
const SITE = "site|website|app|service|backend|frontend|api|page|project|build|release|version|changes?|updates?|server";
const PLAYED = "music|songs?|tracks?|playback|video|player|podcast|playlist|audio";

export const DEEDS: readonly Deed[] = [
  {
    said: "sent|delivered|dispatched|forwarded|shared|emailed|mailed|e-mailed|messaged|texted",
    does: "send|sent|deliver|dispatch|forward|share|reply|post",
    usual: "messages?|texts?|repl(?:y|ies)|notes?|e-?mails?|mails?|answers?",
  },
  { said: "sent|shared|delivered|uploaded", does: "send-file", usual: FILES },
  { said: "sent|posted|submitted", does: "send-request", usual: "requests?|data|webhooks?|payload" },
  {
    said: "posted|tweeted|commented",
    does: "post|tweet|toot|comment",
    usual: "messages?|updates?|comments?|tweets?|notes?|status|news|answers?",
  },
  { said: "replied|answered|responded", does: "reply|respond|answer|comment", usual: "messages?|e-?mails?|mails?" },
  { said: "notified|pinged|alerted|showed|displayed", saidOf: "sent|put", does: "notify|alert|ping|show|display" },
  { said: "rang|ringed|buzzed", does: "ring" },
  {
    said: "created|added|made|set\\s+up",
    saidOf: "saved|wrote|written|filed|opened|started|logged|noted|recorded|stored|scheduled|booked|submitted|drafted|set|put|entered",
    does: "create|add|new|insert|make|append|register|open-one",
  },
  {
    said: "set|scheduled|added|created",
    saidOf: "saved|made|put|started|set\\s+up|noted|planned",
    does: "schedule|remind",
  },
  { said: "booked|reserved", does: "book|reserve|reservation|booking", usual: "tables?|rooms?|seats?" },
  { said: "ordered|bought|purchased", does: "order|buy|purchase|checkout" },
  { said: "paid", does: "pay|payment" },
  { said: "invited", does: "invite" },
  { said: "watched|set\\s+up", saidOf: "turned\\s+on|enabled|added|started|created|switched\\s+on", does: "watch" },
  {
    said: "moved|rescheduled|postponed|snoozed|shifted|delayed|pushed\\s+back",
    saidOf: "updated|changed",
    does: "move|reschedule|snooze|postpone|shift|delay",
  },
  {
    said: "cancell?ed|removed|deleted|dismissed|cleared|called\\s+off",
    saidOf: "turned\\s+off|switched\\s+off|stopped|disabled|took\\s+off",
    does: "cancel|dismiss",
  },
  { said: "cancell?ed|called\\s+off", does: "call-off" },
  { said: "cancell?ed", does: "kill", usual: "downloads?|uploads?|jobs?|process|processes" },
  {
    said: "deleted|removed|erased|wiped|trashed|got\\s+rid\\s+of",
    saidOf: "cancell?ed|cleared|dropped|took\\s+off|cleaned\\s+up|unpinned|took\\s+down",
    does: "delete|deleted|remove|removed|erase|drop|trash|unlink|destroy|unpin|discard|delete-request",
  },
  {
    said: "updated|changed|edited|modified|adjusted",
    saidOf: "fixed|set|corrected|rewrote|marked|configured|replaced|filled\\s+in",
    does: "update|updated|change|edit|modify|patch|replace|config|configure|rewrite|set",
  },
  { said: "wrote|written|rewrote|edited|updated|changed", saidOf: "saved|created", does: "edit-text", usual: FILES },
  {
    // An edit of a text may be anything that is done to what stands in it.
    saidOf:
      "wrote|written|rewrote|edited|updated|changed|removed|deleted|added|renamed|replaced|fixed|moved|turned\\s+on|turned\\s+off|enabled|disabled|switched\\s+on|switched\\s+off|commented\\s+out|refactored|cleaned\\s+up|simplified|corrected|inserted|put|saved|created|cancell?ed|stopped",
    does: "edit-text",
    usual:
      "imports?|functions?|checks?|loops?|lines?|comments?|variables?|options?|flags?|sections?|typos?|bugs?|methods?|class(?:es)?|paragraphs?|sentences?|words?|fields?|types?|logging|features?|headings?|lists?|text|code|blocks?|conditions?|constants?|parameters?|arguments?|properties|property|rules?|errors?",
    onlyUsual: true,
  },
  { said: "saved|stored|exported", saidOf: "wrote|written|created|updated|put|added", does: "save|store|export|dump" },
  { said: "wrote|written", saidOf: "saved|created|updated|put|added", does: "write|wrote", usual: FILES },
  {
    said: "noted|remembered|recorded|logged|saved|wrote(?:\\s+down)?|written(?:\\s+down)?",
    saidOf: "updated|added|put|stored|made",
    does: "note|remember|log",
  },
  { said: "forgot|forgotten", saidOf: "deleted|removed|cleared", does: "forget" },
  { said: "copied|duplicated", saidOf: "put|placed", does: "copy|duplicate", usual: `${FILES}|text|links?` },
  // "Saved it to your clipboard"; "saved the file" needs a call that writes one.
  { saidOf: "saved", does: "copy", usual: "clipboard", onlyUsual: true },
  { said: "renamed", does: "rename|renamed", usual: FILES },
  { said: "staged", saidOf: "added", does: "stage", usual: `${WORK}|files?` },
  { said: "committed", saidOf: "saved", does: "commit", usual: `${WORK}|files?` },
  { said: "pushed", saidOf: "uploaded", does: "push", usual: WORK },
  { said: "pushed|uploaded", does: "push-image", usual: "images?|containers?" },
  { said: "pulled|fetched", saidOf: "updated", does: "pull|fetch", usual: WORK },
  { said: "cloned|checked\\s+out", saidOf: "downloaded", does: "clone", usual: WORK },
  { said: "merged", does: "merge|merged", usual: `${WORK}|pr|prs|pull\\s+requests?|features?` },
  { said: "rebased", does: "rebase", usual: WORK },
  { said: "stashed|shelved|put\\s+aside|set\\s+aside", does: "stash", usual: `${WORK}|files?` },
  {
    said: "reverted|undid|undone|rolled\\s+back|reset|restored|discarded",
    saidOf: "removed|dropped",
    does: "revert|rollback|reset|restore|undo",
    usual: `${WORK}|files?`,
  },
  { said: "checked\\s+out|switched\\s+to", does: "checkout|switch|worktree" },
  { said: "tagged", does: "tag", usual: "release|version|commit" },
  { said: "deployed|shipped|rolled\\s+out|released", does: "deploy|deployment|deployed|ship|rollout|release|released", usual: SITE },
  { said: "published|released", does: "publish|published|release|released", usual: `${SITE}|package|module|crate` },
  { said: "built|rebuilt|compiled|bundled|packaged", does: "build|built|compile|bundle|make|package", usual: `${SITE}|image|package|code` },
  { said: "tested|passed|succeeded", does: "tests?|specs?|check|checks|verify|ci|passed", usual: "tests?|suite|specs?|checks?|code|project|app" },
  { said: "passed|succeeded|completed|finished", does: "build|lint|deploy|sync|backup|install" },
  { said: "ran|executed|triggered", saidOf: "did|finished|completed|performed", does: "run", usual: "scripts?|commands?|job" },
  {
    said: "started|launched|spun\\s+up|brought\\s+up|kicked\\s+off|began|booted",
    saidOf: "opened|turned\\s+on|enabled|put\\s+on|played|resumed|switched\\s+on",
    does: "start|started|launch|up|serve|spawn|begin|resume",
  },
  {
    said: "stopped|killed|ended|terminated|halted|shut\\s+down|quit|aborted",
    saidOf: "cancell?ed|paused|turned\\s+off|closed|took\\s+down|switched\\s+off",
    does: "stop|stopped|kill|terminate|shutdown|down|halt|quit|end|abort",
  },
  { said: "stopped\\s+sharing|unshared", does: "unshare" },
  { said: "restarted|re-started", does: "restart|restarted" },
  { said: "reloaded|re-loaded", does: "reload" },
  { said: "rebooted|restarted", does: "reboot", usual: "computer|machine|pc|system|server|nas|laptop" },
  {
    said: "turned\\s+on|switched\\s+on|enabled|activated|toggled",
    saidOf: "started|opened",
    does: "on|enable|enabled|activate|unmute|unblock|toggle|up",
  },
  {
    said: "turned\\s+off|switched\\s+off|disabled|deactivated|toggled",
    saidOf: "stopped|closed",
    does: "off|disable|disabled|deactivate|mute|block|toggle|down",
  },
  { said: "paused", saidOf: "stopped|turned\\s+off", does: "pause", usual: PLAYED },
  { said: "resumed|un-?paused|played", saidOf: "started|turned\\s+on|put\\s+on", does: "play|resume|unpause", usual: PLAYED },
  { said: "skipped", saidOf: "changed|played", does: "skip|next|previous|prev", usual: PLAYED },
  { said: "muted|silenced", saidOf: "turned\\s+off", does: "mute" },
  { said: "un-?muted", saidOf: "turned\\s+on", does: "unmute" },
  { said: "opened|brought\\s+up|pulled\\s+up", saidOf: "started|launched", does: "open|launch|focus", usual: "page|links?|site|browser|file|app|window" },
  { said: "closed|quit|shut", saidOf: "resolved", does: "close|closed|quit|exit", usual: "window|tab|app" },
  { said: "locked", does: "lock", usual: "screen|computer" },
  { said: "unlocked", does: "unlock" },
  { said: "installed|reinstalled", saidOf: "added|updated|upgraded", does: "install|installed", usual: "packages?|dependenc(?:y|ies)" },
  { said: "uninstalled|purged", saidOf: "removed", does: "uninstall|purge", usual: "packages?" },
  { said: "updated|upgraded", saidOf: "installed", does: "upgrade|upgraded", usual: "system|packages?|software|dependenc(?:y|ies)|apps?|updates?|computer" },
  { said: "downloaded", saidOf: "fetched|saved", does: "download|downloaded", usual: FILES },
  { said: "uploaded", saidOf: "copied", does: "upload|uploaded", usual: FILES },
  { said: "synced|synchroni[sz]ed", saidOf: "copied|updated", does: "sync|synced", usual: FILES },
  { said: "transferred", does: "transfer|sync|upload|download|send-file", usual: FILES },
  { said: "backed\\s+up", does: "backup|backups|back\\s+up|snapshot", usual: FILES },
  { said: "archived|zipped|compressed|packed", does: "archive|zip|compress|pack", usual: FILES },
  { said: "extracted|unzipped|unpacked", does: "extract|unzip|unpack", usual: `${FILES}|archive` },
  { said: "formatted|reformatted", saidOf: "cleaned\\s+up|tidied\\s+up|tidied", does: "format", usual: `${FILES}|code` },
  { said: "linted", does: "lint", usual: `${FILES}|code` },
  { said: "converted|transcoded|resized|encoded", does: "convert|transcode|resize", usual: `${FILES}|videos?|images?|photos?` },
  { said: "printed", saidOf: "sent", does: "print", usual: FILES },
  { said: "generated|rendered|produced", does: "generate|render|report" },
  { said: "submitted|filed", does: "submit" },
  { said: "approved", does: "approve" },
  { said: "completed|finished|checked\\s+off|ticked\\s+off", does: "complete|finish|done" },
  { said: "granted", does: "grant" },
  { said: "revoked", does: "revoke" },
  { said: "rotated", does: "rotate" },
  { said: "cleared|flushed|emptied|cleaned|cleaned\\s+up|tidied|tidied\\s+up", saidOf: "wiped|deleted|removed", does: "clear|flush|empty|clean|prune|wipe|tidy" },
  { said: "connected|paired|joined", does: "connect|pair|join" },
  { said: "disconnected", does: "disconnect" },
  { said: "clicked|pressed|hit|selected|chose|tapped", does: "click|press|select" },
  { said: "typed|entered|filled\\s+in|wrote", does: "type", usual: "text|it|form|field" },
];

/** Words for a deed that are as often its result: `create_note`, `delete_note`. */
export const ALSO_A_THING: ReadonlySet<string> = new Set(
  "note log order book booking reservation backup backups snapshot report schedule post tweet comment reply answer share print test tests spec specs check checks build release deployment lock archive watch sync tag branch payment image package ring exit remind lint format copy".split(" "),
);

/** With one of these, the result is the deed: `create_backup` backs up, `run_tests` tests. */
export const MAKES_IT_RE = /^(?:create|add|new|make|send|submit|place|start|run|trigger|do)$/;

/** True for a word that tells of a change. */
export const CHANGES_IT_RE = new RegExp(`^(?:${DEEDS.map((deed) => deed.does).join("|")})$`);

/** Words for the same thing: `create_task` is asked for as a reminder, a card or an item. */
export const SAME_THING: readonly (readonly string[])[] = [
  ["reminder", "alarm", "timer", "remind"],
  ["event", "meeting", "appointment", "invite", "invitation", "calendar", "agenda", "schedule"],
  ["note", "memo", "memory"],
  ["log", "journal", "entry"],
  ["page", "doc", "document"],
  ["page", "note"],
  ["task", "todo", "item", "card", "reminder"],
  ["issue", "ticket", "bug"],
  ["pr", "pull", "mr", "request"],
  ["message", "text", "reply", "note", "sms", "dm"],
  ["email", "mail", "message", "reply"],
  ["container", "service", "stack", "docker", "compose"],
  ["server", "service", "site", "dev", "serve"],
  ["process", "program", "app", "application", "job"],
  ["folder", "directory"],
  ["photo", "picture", "image"],
  ["package", "dependency", "library", "module"],
  ["music", "song", "track", "player", "playlist", "playback", "spotify"],
  ["light", "lamp", "bulb"],
  ["window", "app", "tab"],
  ["notification", "notice", "notify"],
  ["firewall", "ufw"],
  ["vpn", "tailscale", "wireguard", "wg"],
  ["cron", "crontab", "job"],
  ["script", "job"],
  ["linter", "lint"],
  ["mission", "job", "research"],
  ["mode", "theme", "scheme"],
];

/** What a file is, by the end of its name: "I sent the photo" of `beach.jpg`. */
export const FILE_IS: readonly (readonly [end: RegExp, thing: string])[] = [
  [/\.(?:jpe?g|png|gif|webp|heic|svg)\b/i, "photo"],
  [/\.(?:mp4|mkv|mov|webm|avi)\b/i, "video"],
  [/\.(?:mp3|flac|ogg|wav|m4a|opus)\b/i, "song"],
  [/\.(?:pdf|docx?|odt|rtf|txt|md|pages)\b/i, "document"],
  [/\.(?:zip|tar|t?gz|7z|rar|xz|zst)\b/i, "archive"],
];

/** Names of the places a message, a page or a file can go to. One that is named has to be the call's own. */
export const PLACES =
  "slack|discord|teams|telegram|whatsapp|signal|matrix|mattermost|notion|obsidian|evernote|onenote|joplin|todoist|trello|asana|jira|linear|github|gitlab|bitbucket|drive|dropbox|icloud|onedrive|spotify|youtube|twitter|mastodon|bluesky|facebook|instagram|linkedin|reddit|gmail|outlook|clipboard|printer|trash|twilio|homebrew|npm|docker\\s+hub";

/** Places named in more than one way, each with what a call for it is called. */
export const PLACES_BY_ANOTHER_NAME: readonly (readonly [said: string, called: string])[] = [
  ["e-?mails?|e-?mailed|mails?|mailed|inbox", "e-?mail|mail|gmail|outlook|thunderbird"],
  ["phone|pixel|iphone|android|mobile|tablet", "phone|pixel|iphone|android|mobile|tablet|kdeconnect"],
  ["calendar|agenda", "calendar|agenda|cal|gcal|gcalcli|khal|caldav"],
  ["(?:text\\s+message|texted|sms)", "phone|sms|twilio|whatsapp|signal|telegram|kdeconnect|messages"],
];

/**
 * What her own tools do, in the words above, and after a colon what they do it to; by tool or by
 * "tool action". A tool that is not listed is read by its name.
 */
export const OWN_TOOLS: ReadonlyMap<string, string> = new Map([
  ["set_reminder", "schedule: reminder alarm timer"],
  ["reminders cancel", "cancel: reminder alarm timer"],
  ["reminders move", "move: reminder alarm timer"],
  ["agenda add", "schedule create: event agenda"],
  ["agenda remove", "cancel delete: event agenda"],
  ["agenda cancel", "cancel delete: event agenda"],
  ["agenda delete", "cancel delete: event agenda"],
  ["agenda move", "move: event agenda"],
  ["agenda update", "move update: event agenda"],
  ["keep_watch", "watch: notification"],
  ["watch_build", "watch: notification"],
  ["remember", "note: note memory"],
  ["forget", "forget delete: note memory"],
  ["deck_log", "note update: log note"],
  ["save_task", "save: task"],
  ["clipboard write", "copy: clipboard"],
  ["phone send_text", "send: message text note notification"],
  ["phone ping", "send ping: message note notification"],
  ["phone send_link", "send: message link page notification"],
  ["phone send_file", "send-file: file phone"],
  ["phone ring", "ring: phone"],
  ["open_app", "open start: app"],
  ["open_path", "open: page file"],
  ["open", "open: page file app"],
  ["windows close", "close: window"],
  ["windows focus", "open focus: window"],
  ["sound pause", "pause: music"],
  ["sound stop", "stop: music"],
  ["sound play", "play resume: music"],
  ["sound next", "skip: music"],
  ["sound previous", "skip restart: music"],
  ["sound mute", "mute: sound"],
  ["sound unmute", "unmute: sound"],
  ["sound set_volume", "change set: volume sound"],
  ["lock_screen", "lock: screen"],
  ["tidy_storage", "tidy clean move: storage file"],
  ["missions stop", "stop call-off: mission research"],
  ["missions resume", "start resume: mission research"],
  ["missions pin", "pin share: mission phone"],
  ["missions unpin", "unpin remove unshare: mission phone pin"],
  ["missions note", "note: mission"],
  ["start_mission", "start: mission"],
  ["plan_mission", "start plan: mission"],
  ["research", "start: mission research"],
  ["activate_skill", "activate enable on: skill"],
  ["write_file", "write edit-text: file"],
  ["edit_file", "edit-text: file"],
  ["delete_file", "delete: file"],
  ["remote write_file", "write edit-text: file"],
  ["remote restore", "restore: file backup"],
  ["remote send_file", "send-file copy upload transfer: file"],
  ["remote fetch_file", "copy download fetch transfer: file"],
]);

/** What programs do whose name or subcommand does not say it in the words above. */
export const PROGRAMS: ReadonlyMap<string, string> = new Map([
  ["git add", "stage: file change"],
  ["git branch", "create: branch"],
  ["git checkout -b", "create checkout switch: branch"],
  ["git branch -d", "delete: branch"],
  ["git commit", "commit: change work update"],
  ["git reset", "reset: change commit"],
  ["git restore", "restore: change"],
  ["git stash", "stash: change work"],
  ["git stash pop", "restore"],
  ["git stash apply", "restore"],
  ["git stash drop", "delete"],
  ["git stash clear", "delete"],
  ["git worktree", "create checkout: worktree branch"],
  ["git rm", "delete: file"],
  ["git mv", "move rename: file"],
  ["docker run", "start: container"],
  ["podman run", "start: container"],
  ["docker compose", ": container service stack"],
  ["docker push", "push-image: image"],
  ["docker rm", "delete: container"],
  ["docker rmi", "delete: image"],
  ["npm i", "install: package"],
  ["npm ci", "install: package"],
  ["npm add", "install: package"],
  ["pnpm add", "install: package"],
  ["pnpm i", "install: package"],
  ["yarn add", "install: package"],
  ["bun add", "install: package"],
  ["cargo add", "install: package"],
  ["uv add", "install: package"],
  ["pacman", "install: package"],
  ["tsc", "build compile"],
  ["gcc", "build compile"],
  ["mv", "move rename: file"],
  ["cp", "copy: file"],
  ["rm", "delete: file"],
  ["rmdir", "delete: folder"],
  ["trash", "delete: file trash"],
  ["mkdir", "create: folder"],
  ["touch", "create: file"],
  ["ln", "create: link"],
  ["kill", "kill stop: process"],
  ["pkill", "kill stop: process"],
  ["killall", "kill stop: process"],
  ["wget", "download: file"],
  ["curl -o", "download: file"],
  ["curl post", "send-request"],
  ["curl delete", "delete-request"],
  ["rsync", "copy sync transfer backup: file"],
  ["scp", "copy upload transfer: file"],
  ["rclone", "copy sync upload backup: file"],
  ["restic", "backup"],
  ["borg", "backup"],
  ["pg_dump", "backup: database"],
  ["mysqldump", "backup: database"],
  ["tar", "archive compress backup: file"],
  ["tar -x", "extract unpack: file"],
  ["zip", "zip archive compress: file"],
  ["unzip", "unzip extract unpack: file"],
  ["7z", "zip archive compress: file"],
  ["gzip", "compress: file"],
  ["gunzip", "extract unpack: file"],
  ["ffmpeg", "convert: video audio"],
  ["convert", "convert: image"],
  ["magick", "convert: image"],
  ["pandoc", "convert: document"],
  ["prettier", "format: file"],
  ["black", "format: file"],
  ["gofmt", "format: file"],
  ["rustfmt", "format: file"],
  ["xdg-open", "open: page file browser"],
  ["firefox", "open: page browser"],
  ["chromium", "open: page browser"],
  ["google-chrome", "open: page browser"],
  ["code", "open: file editor"],
  ["notify-send", "show notify: notification"],
  ["playerctl next", "skip: music"],
  ["playerctl previous", "skip: music"],
  ["lp", "print: document printer"],
  ["lpr", "print: document printer"],
  ["mail", "send: email"],
  ["sendmail", "send: email"],
  ["msmtp", "send: email"],
  ["mutt", "send: email"],
  ["swaks", "send: email"],
  ["kdeconnect-cli", "send: phone"],
  ["at", "schedule: job"],
  ["reboot", "reboot"],
  ["shutdown", "shutdown"],
  ["ufw", "change: firewall"],
  ["tailscale", "change: vpn"],
  ["gh pr create", "create open-one submit: pr"],
  ["gh issue create", "create open-one submit: issue"],
  ["gh release create", "create publish release"],
  ["npm run dev", "start: dev server"],
]);
