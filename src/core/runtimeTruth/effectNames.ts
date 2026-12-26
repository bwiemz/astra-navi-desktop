import type { ReceiptActionKind } from "./types.ts";

/**
 * What a call whose effect cannot be read may have been about, by its own words: the script is
 * called `sync-notes.sh`, the button "Send", the plugin `spotify`. One table for every such call.
 * It backs no claim. It tells whether a later call was another try of one that failed, and what a
 * look was at.
 */
const EVENT_WORDS = String.raw`cal|g?calendars?|caldav|khal|gcalcli|events?|meetings?|appointments?|agenda|schedul\w*|invit\w+`;
const REMINDER_WORDS = String.raw`remind\w*|alarms?|timers?|to ?dos?|tasks?|alerts?|notify|cron\w*|at \d+`;
const NOTE_WORDS = String.raw`notes?|notebook|notion|obsidian|evernote|onenote|joplin|logseq|keep|memos?|memor(?:y|ies)|journal|diary|wiki|g?docs?`;
const SERVICE_WORDS = String.raw`(?:re ?)?(?:start|load)\w*|stop\w*|kill\w*|services?|daemons?|servers?|containers?|compose|launch\w*|up|down`;

const KIND_WORDS: readonly (readonly [readonly ReceiptActionKind[], string])[] = [
  [["reminder_create", "reminder_cancel"], `${REMINDER_WORDS}|${EVENT_WORDS}`],
  [["calendar_write"], EVENT_WORDS],
  [["note_save", "note_delete"], NOTE_WORDS],
  [["test_run"], String.raw`(?:run)?tests?|specs?|checks?|suite|ci|verify|tox|nox|e2e|cypress|playwright|bats|passed|passing`],
  [["build_run"], String.raw`builds?|built|compil\w*|bundl\w*|packag\w*|make|dist|gradlew?|mvnw?|bazel|ninja`],
  [["deploy", "publish_release"], String.raw`deploy\w*|publish\w*|releas\w*|ship\w*|rollout|prod\w*|staging|vercel|netlify|upload\w*|r?sync\w*`],
  [["git_commit"], String.raw`commit\w*|checkpoint|releas\w*|r?sync\w*`],
  [["git_push"], String.raw`push\w*|publish\w*|releas\w*|ship\w*|upload\w*|deploy\w*|r?sync\w*`],
  [["git_branch_switch"], String.raw`branch\w*|checkout|switch\w*|worktree`],
  [["package_install"], String.raw`install\w*|setup|bootstrap|deps|dependenc\w+|packages?|upgrad\w+`],
  [["package_uninstall"], String.raw`uninstall\w*|remov\w+|purg\w+|clean\w*|packages?`],
  [["service_start", "service_stop", "service_restart", "service_reload"], SERVICE_WORDS],
  [["dnd_toggle"], String.raw`dnd|do not disturb|notif\w*|focus|quiet|silen\w+|settings?`],
  [["system_setting"], String.raw`wi ?fi|wlan|bluetooth|network\w*|airplane|dark|light|theme|night|bright\w*|display|screen|notif\w*|settings?|prefer\w*|config\w*|toggle\w*|vpn`],
  [["media_control"], String.raw`music|songs?|tracks?|play\w*|paus\w*|resum\w*|skip\w*|next|prev\w*|stop\w*|spotify|media|mpv|vlc|mpris|youtube|videos?`],
  [["audio_volume"], String.raw`volume|vol|audio|sound|(?:un ?)?mut\w+|loud\w*|quiet\w*|speakers?|mic\w*|alsa|pulse\w*`],
  [["message_send"], String.raw`sen[dt]|\w*mail\w*|smtp|messag\w*|texts?|sms|notif\w*|post\w*|repl(?:y|ies)|shar\w+|slack|discord|telegram|signal|whatsapp|matrix|chats?|teams|webhook|pings?`],
  [["form_submit"], String.raw`submit\w*|forms?|issues?|tickets?|prs?|pull requests?|merg\w*|clos\w*|approv\w*|send|jira|linear|github|gitlab`],
  [["backup_sync"], String.raw`back ?ups?|r?sync\w*|archiv\w*|upload\w*|download\w*|transfer\w*|cop(?:y|ies)|restic|borg|rclone`],
  [["access_change"], String.raw`grant\w*|revok\w*|rotat\w*|(?:un)?lock\w*|permissions?|access|keys?|tokens?|roles?|firewall|ufw`],
  [["cache_clear"], String.raw`caches?|clear\w*|flush\w*|clean\w*|wip\w*|purg\w*|clipboard|history`],
  [["file_write"], String.raw`files?|writ\w*|sav\w+|edit\w*|renam\w+|updat\w+|fix\w*|format\w*|patch\w*|convert\w*|generat\w+|creat\w+|mov\w+|cop(?:y|ies)|export\w*|download\w*|sort\w*|merg\w*|replac\w+`],
  [["file_delete"], String.raw`delet\w*|remov\w*|rm|clean\w*|tidy|wip\w+|purg\w+|trash|prun\w+|unlink`],
  [["file_read"], String.raw`files?|read\w*|open\w*|load\w*|pars\w+|view\w*`],
];

/** A button that keeps or takes away what the window shows: which list that is, it does not say. */
const KEEPING_BUTTON_WORDS = String.raw`save\w*|add|create|done|submit|set|confirm|enter|return|ctrl s|cmd s`;
const REMOVING_BUTTON_WORDS = String.raw`delete|remove|cancel|dismiss|clear`;

const NAMES_KINDS = KIND_WORDS.map(([kinds, words]) => [kinds, new RegExp(String.raw`\b(?:${words})\b`)] as const);
const NAMES_KEEPING = new RegExp(String.raw`\b(?:${KEEPING_BUTTON_WORDS})\b`);
const NAMES_REMOVING = new RegExp(String.raw`\b(?:${REMOVING_BUTTON_WORDS})\b`);

/** `createReminder`, `sync-notes.sh` and `Wi-Fi` as separate small words. */
function plainWords(text: string): string {
  return text
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ");
}

/** The kinds a text names; `button` is what was pressed on the screen, where "Save" alone may be enough. */
export function kindsNamedIn(text: string, options: { button?: string } = {}): ReceiptActionKind[] {
  const words = plainWords(text);
  const kinds = new Set<ReceiptActionKind>();
  for (const [named, re] of NAMES_KINDS) {
    if (re.test(words)) for (const kind of named) kinds.add(kind);
  }
  const button = plainWords(options.button ?? "");
  if (NAMES_KEEPING.test(button)) kinds.add("reminder_create").add("calendar_write").add("note_save");
  if (NAMES_REMOVING.test(button)) kinds.add("reminder_cancel").add("note_delete");
  return [...kinds];
}
