import { ALSO_A_THING, CHANGES_IT_RE, FILE_IS, MAKES_IT_RE, OWN_TOOLS, PROGRAMS } from "./deedWords.ts";
import { thingsNamedIn } from "./deviceStates.ts";
import { shellWords, simpleCommands } from "./shellParts.ts";
import type { CallWords } from "./types.ts";

/**
 * The words of a call that worked: what it is called, what it was called with and, where nothing
 * else tells what it did, what it answered. A sentence that says what she did is held against
 * them (`deedEvidence.ts`).
 */

const MOST_NAMES = 200;
const LONGEST_NAME = 160;
const ANSWER_READ = 400;
/** How deep the fields of a connector are read. */
const DEEPEST = 3;

/** Programs whose next words say what they do, with how many of them. The others name it themselves. */
const SAYS_IT_AFTER: ReadonlyMap<string, number> = new Map([
  ...(
    "git docker podman npm pnpm yarn bun pip pip3 uv cargo go systemctl brew apt apt-get dnf snap flatpak helm terraform vercel netlify fly flyctl wrangler heroku firebase loginctl tailscale ufw restic borg rclone virsh pass wg-quick crontab gradle mvn dotnet flutter dart poetry conda firewall-cmd timew task gcalcli khal"
      .split(" ")
      .map((program) => [program, 1] as const)
  ),
  ...("gh glab aws gcloud az kubectl hyprctl swaymsg".split(" ").map((program) => [program, 2] as const)),
]);
/** `docker compose up`, `npm run build`: the first word only says where to look. */
const LEADS_TO_THE_NEXT = new Set("compose container image volume network system rollout run run-script exec x tool pip user".split(" "));
/** Programs that run what a script or a rule of the project says. */
const RUNS_A_SCRIPT =
  /^(?:(?:python|node|ruby|perl|php|lua|deno|tsx|ts-node|rscript|bash|sh|zsh|dash|fish|pwsh|powershell|source)[\d.]*|make|just|gradlew|mvnw|rake|invoke|fab)$/;
const RUNS_ONE_OF_ITS_SCRIPTS = new Set(["npm", "pnpm", "yarn", "bun", "deno", "composer"]);
const OWN_VERBS_OF_NPM =
  /^(?:i|ci|install|add|remove|rm|uninstall|update|upgrade|publish|start|audit|link|pack|version|cache|store|config|dedupe|prune|init|create)$/;
/** Programs that are given a statement: `psql -c "update …"`. */
const TAKES_SQL = /^(?:psql|mysql|mariadb|sqlite3|duckdb)$/;

/** Stands among the places of a call that does not say where it went. */
export const UNKNOWN_PLACE = "?";

const CONNECTOR_RE = /[.:/]|__/;
/** What a field of a connector says it is to do, or do it to. */
const SAYS_WHAT = new Set("action operation op method service command verb event domain entity entity_id resource kind type object".split(" "));
/** Whom or where a field says it goes to. */
const SAYS_WHERE = new Set(
  "to recipient recipients cc bcc email emails contact contacts channel channels handle user users phone chat room team workspace server account attendees people".split(" "),
);
/** `{"on": false}` */
const IS_A_SWITCH = new Set("on enabled active state power muted paused".split(" "));

/** `create_task`, `rename-files.py` and `Wi-Fi` as their words, small. */
export function wordsIn(text: string): string[] {
  return (
    text
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .replace(/pull[\s_-]?requests?/g, "pr")
      // "Call a service" says no more than "call".
      .replace(/call[\s_-]service/g, " ")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** A name whole and in parts: "old.log", "old", "log". */
function nameAndParts(text: string): string[] {
  const whole = text.toLowerCase().match(/[\p{L}\p{N}#@][\p{L}\p{N}._@/-]*[\p{L}\p{N}]/gu) ?? [];
  return [...whole.flatMap((word) => [word, word.split("/").at(-1) ?? word]), ...wordsIn(text)];
}

class Words {
  readonly does = new Set<string>();
  readonly of = new Set<string>();
  readonly names = new Set<string>();
  readonly at = new Set<string>();

  /** A row of the tables: "cancel: reminder alarm timer". */
  addListed(row: string): void {
    const [does = "", of = ""] = row.split(":");
    for (const word of does.split(" ")) if (word) this.does.add(word);
    for (const word of of.split(" ")) if (word) this.of.add(word);
  }
  /**
   * The words of a name. "Delete note" deletes and "create note" makes one: what may be a deed or
   * its result is the deed only where no other word is, or one that says that it is made.
   */
  addNamed(words: readonly string[]): void {
    const plain = words.filter((word) => CHANGES_IT_RE.test(word) && !ALSO_A_THING.has(word));
    const resultToo = plain.every((word) => MAKES_IT_RE.test(word));
    for (const word of words) {
      if (plain.includes(word) || (resultToo && ALSO_A_THING.has(word))) this.does.add(word);
      if (!plain.includes(word)) this.of.add(word);
    }
  }
  addNames(text: string, read = LONGEST_NAME): void {
    for (const word of nameAndParts(text.slice(0, read))) if (this.names.size < MOST_NAMES) this.names.add(word);
    if (/\bhttps?:\/\//.test(text)) this.of.add("link");
    for (const [end, thing] of FILE_IS) if (end.test(text.slice(0, read))) this.of.add(thing);
  }
  addPlaces(text: string): void {
    for (const word of nameAndParts(text.slice(0, LONGEST_NAME))) if (this.at.size < MOST_NAMES) this.at.add(word);
  }
  result(): CallWords | undefined {
    if (this.does.size === 0) return undefined;
    return { does: [...this.does], of: [...this.of], names: [...this.names], at: [...this.at] };
  }
}

function unquoted(word: string): string {
  return word.replace(/^["']|["']$/g, "");
}

function programOf(word: string): string {
  return (word.split(/[\\/]/).at(-1) ?? "").replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
}

/** What `PROGRAMS` has for a command, by the longest name of it that stands there. */
function listed(program: string, args: readonly string[]): string | undefined {
  const flags = args.filter((arg) => arg.startsWith("-")).join(" ");
  const plain = args.filter((arg) => !/^[-"']/.test(arg));
  const withFlag =
    program === "tar" && /^(?:-\w*x|x)/.test(args[0] ?? "") ? "tar -x"
    : program === "git" && plain[0] === "branch" && /(?:^|\s)(?:-[dD]\b|--delete)/.test(flags) ? "git branch -d"
    : program === "git" && /^(?:checkout|switch)$/.test(plain[0] ?? "") && /(?:^|\s)(?:-[bBcC]\b|--create)/.test(flags) ? "git checkout -b"
    : program === "curl" && /(?:^|\s)-\w*[oO]\b/.test(flags) ? "curl -o"
    : program === "curl" && /(?:^|\s)(?:-\w*X|--request)[\s=]*["']?DELETE\b/i.test(args.join(" ")) ? "curl delete"
    : program === "curl" && /(?:^|\s)(?:-\w*[dFX]|--(?:data|form|json|request))/.test(flags) ? "curl post"
    : undefined;
  const names = [withFlag, [program, ...plain.slice(0, 2)].join(" "), [program, plain[0]].join(" "), program];
  return names.map((name) => (name === undefined ? undefined : PROGRAMS.get(name))).find((row) => row !== undefined);
}

/** Addresses that pass on what they are given as a message. */
const CARRIES_MESSAGES_RE = /\b(?:web)?hooks?\b|\b(?:slack|discord|telegram|teams|mattermost|matrix|twilio|ntfy|pushover|mailgun|sendgrid)\b/i;
const SHOWS_A_NOTICE_RE = /\bNotifications\.Notify\b/;

/** Adds the words of one simple command; false when they do not tell what it does. */
function addCommand(words: Words, command: string): boolean {
  const [first = "", ...args] = shellWords(command);
  const program = programOf(first);
  const plain = args.filter((arg) => !/^[-"']/.test(arg));
  words.addListed("run: command");
  for (const arg of args) words.addNames(unquoted(arg));
  const isNotice = program === "notify-send" || SHOWS_A_NOTICE_RE.test(command);
  const row = isNotice ? PROGRAMS.get("notify-send") : listed(program, args);
  if (row !== undefined) words.addListed(row);
  if (row === PROGRAMS.get("curl post") && CARRIES_MESSAGES_RE.test(command)) words.addListed("send post: message");
  // The words of a notice are its text, and not where it went.
  if (program !== "git" && !isNotice) for (const arg of [program, ...plain]) words.addPlaces(arg);

  if (/[\\/]|\.\w{1,4}$/.test(first) && row === undefined && !SAYS_IT_AFTER.has(program) && !RUNS_A_SCRIPT.test(program)) {
    // `./sync-notes.sh`: only its name tells.
    words.addListed("start: script");
    words.addNamed(wordsIn(program.replace(/\.\w{1,4}$/, "")));
    return false;
  }
  if (RUNS_A_SCRIPT.test(program)) {
    const script = (args[0] === "-m" ? args[1] : plain[0]) ?? "";
    if (program === "make" && script === "") {
      words.addListed("build");
      return true;
    }
    words.addListed("start: script");
    words.addNamed(wordsIn(programOf(script).replace(/\.\w{1,4}$/, "")));
    return false;
  }
  if (TAKES_SQL.test(program)) {
    const statement = args.filter((arg) => /^["']/.test(arg)).join(" ").toLowerCase();
    for (const [verb] of statement.matchAll(/\b(?:insert|update|delete|drop|create)\b/g)) words.does.add(verb);
    return true;
  }
  const script = plain[0] === "run" || plain[0] === "run-script" ? plain[1] : plain[0];
  if (RUNS_ONE_OF_ITS_SCRIPTS.has(program) && script !== undefined && !OWN_VERBS_OF_NPM.test(script)) {
    const said = wordsIn(script);
    words.addListed("start: script");
    words.addNamed(said);
    return said.some((word) => CHANGES_IT_RE.test(word));
  }
  const many = SAYS_IT_AFTER.get(program);
  if (many !== undefined) {
    const from = LEADS_TO_THE_NEXT.has(plain[0] ?? "") ? 1 : 0;
    const said = plain.slice(0, from + many).flatMap(wordsIn);
    // `git stash pop` puts back what `git stash` took, and `docker push` pushes no code: the listed
    // words are the whole of it.
    if (row === undefined || !(program === "git" || row.startsWith("push-image"))) words.addNamed(said);
    return row !== undefined || said.some((word) => CHANGES_IT_RE.test(word));
  }
  if (row === undefined) words.addNamed(wordsIn(program));
  return row !== undefined;
}

/** True when the words of a simple command, one that does not only look, tell what it does. */
export function tellsWhatItDoes(simpleCommand: string): boolean {
  return addCommand(new Words(), simpleCommand);
}

/** What a command does besides being run, in the words of the table: "send", "commit". */
export function deedsOfCommand(command: string): readonly string[] {
  const words = new Words();
  for (const one of simpleCommands(command)) addCommand(words, one);
  words.does.delete("run");
  return [...words.does];
}

/** A line of an answer that something did not happen, or only may: "0 emails sent", "would be deleted". */
const NOT_DONE_LINE_RE =
  /\b(?:no|not|none|nothing|never|0|zero|without|un\w+ed|would|will|could|can|cannot|should|must|may|if|to\s+be|fail\w*|error\w*|skip\w*|dry|pending|queued|draft\w*|already)\b|n't\b/i;
/** What an answer says was done, in the words of the table. */
const TOLD_RE =
  /\b(?:sent|posted|deployed|merged|deleted|removed|renamed|published|released|uploaded|downloaded|synced|installed|upgraded|updated|created|built|copied|restarted|started|stopped|closed|submitted|booked|cancell?ed|scheduled|committed|pushed|archived|extracted|formatted|converted|generated|saved)\b/gi;

function addTold(words: Words, answer: string): void {
  for (const line of answer.slice(0, 4_000).split("\n")) {
    if (NOT_DONE_LINE_RE.test(line)) continue;
    for (const [told] of line.matchAll(TOLD_RE)) words.does.add(told.toLowerCase());
  }
}

function addField(words: Words, key: string, value: unknown, ofConnector: boolean, depth = 0): void {
  if (value !== null && typeof value === "object") {
    if (depth >= DEEPEST) return;
    const inner = Array.isArray(value) ? value.slice(0, 20).map((one) => [key, one] as const) : Object.entries(value);
    for (const [name, one] of inner) addField(words, name, one, ofConnector, depth + 1);
    return;
  }
  const name = key.toLowerCase();
  const written = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  if (ofConnector && IS_A_SWITCH.has(name) && (typeof value === "boolean" || /^(?:on|off|true|false)$/i.test(written))) {
    words.does.add(value === true || /^(?:on|true)$/i.test(written) ? "on" : "off");
  }
  if (SAYS_WHERE.has(name)) words.addPlaces(written);
  if (ofConnector && SAYS_WHAT.has(name) && written.length <= 40) words.addNamed(wordsIn(written));
  // A whole text is what she wrote, not what the call was for.
  if (written.length <= LONGEST_NAME && !written.includes("\n")) words.addNames(written);
}

/** `reminders`, `missions`: the field that is filled in says what to do. */
const FIELDS_THAT_SAY_IT = ["cancel", "move", "stop", "resume", "unpin", "pin", "note"] as const;

function actionOf(fields: Record<string, unknown> | null): string {
  const action = fields?.["action"];
  if (typeof action === "string" && action.trim() !== "") return action.trim().toLowerCase();
  return FIELDS_THAT_SAY_IT.find((field) => fields?.[field] !== undefined && fields[field] !== false && fields[field] !== "") ?? "";
}

/** What a press of Ctrl+Enter does in every program that sends something. */
const SENDS_KEYS_RE = /^(?:ctrl|cmd|meta)\s*\+\s*(?:enter|return)$/i;

function addPressed(words: Words, fields: Record<string, unknown> | null, answer: string): void {
  const label = typeof fields?.["name"] === "string" ? fields["name"] : "";
  const keys = typeof fields?.["keys"] === "string" ? fields["keys"].trim() : "";
  words.addListed("click press: button");
  words.addNamed(wordsIn(label));
  words.addNames(label);
  if (SENDS_KEYS_RE.test(keys)) words.addListed("send submit");
  if (words.does.has("submit")) words.addListed(": form");
  // A switch named after a thing turns it on or off; which of the two, the screen shows.
  if (thingsNamedIn(label).length > 0) words.addListed("toggle");
  const window = /\bin\s+(\S[^\n]*?)[.!]?(?:\s+Check\b|\n|$)/.exec(answer)?.[1];
  if (window === undefined) words.at.add(UNKNOWN_PLACE);
  else words.addPlaces(window);
}

/** What a thing is called that was brought into a state, by the last word of `statesMeantBy`. */
const BROUGHT_ABOUT: ReadonlyMap<string, string> = new Map([
  ["on", "on"],
  ["off", "off"],
  ["skipped", "skip"],
  ["connected", "connect"],
  ["disconnected", "disconnect"],
]);

function addStates(words: Words, states: readonly string[]): void {
  for (const state of states) {
    const at = state.lastIndexOf(" ");
    words.does.add(BROUGHT_ABOUT.get(state.slice(at + 1)) ?? "set");
    words.addNames(state);
  }
}

/** Tools whose name or title is what they open or close, and as good as a place: "I opened Spotify." */
const OPENS_BY_NAME = new Set(["open_app", "open", "open_path", "windows"]);

/**
 * The words of a call that changed something. `commands` are the simple commands of a shell that
 * did, `states` what the call was to bring about (`statesMeantBy`). `unread` is true when nothing
 * but its words tell what it did: then its answer is one of them.
 */
export function wordsOfCall(call: {
  readonly tool: string;
  readonly fields: Record<string, unknown> | null;
  readonly commands: readonly string[] | undefined;
  readonly states: readonly string[];
  readonly recipients: readonly string[];
  readonly answer: string;
  readonly unread: boolean;
}): CallWords | undefined {
  const words = new Words();
  const tool = call.tool.toLowerCase();
  const answer = call.answer.replace(/^Exit code \d+ \([a-z]+\)[^\n]*\n?/, "").trim();
  addStates(words, call.states);
  for (const recipient of call.recipients) words.addPlaces(recipient);
  if (call.commands !== undefined) {
    for (const one of call.commands) addCommand(words, one);
  } else {
    const action = actionOf(call.fields);
    if (tool === "operate") addPressed(words, call.fields, answer);
    else {
      const own = OWN_TOOLS.get(`${tool} ${action}`) ?? OWN_TOOLS.get(tool);
      if (own !== undefined) words.addListed(own);
      else {
        const parts = call.tool.split(/[.:/]|__/).filter((part) => part !== "" && !/^(?:mcp|plugin)$/i.test(part));
        words.addNamed([...wordsIn(parts.at(-1) ?? ""), ...wordsIn(action)]);
      }
      words.addPlaces(call.tool);
    }
    for (const [key, value] of Object.entries(call.fields ?? {})) {
      if (key === "action") continue;
      addField(words, key, value, CONNECTOR_RE.test(tool));
      if (OPENS_BY_NAME.has(tool) && typeof value === "string") words.addPlaces(value);
    }
  }
  // What she is to be reminded of is not what was taken off or put there.
  if (!/^(?:set_)?reminders?$/.test(tool)) words.addNames(answer, ANSWER_READ);
  if (call.unread) addTold(words, answer);
  return words.result();
}
