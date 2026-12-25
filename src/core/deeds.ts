import {
  isOption,
  isScript,
  isTestFile,
  operands,
  programName,
  remakes,
  SETTING,
  startedBy,
  wordsIn,
  wordsOfName,
} from "./commandWords.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";

/**
 * Something done once and for all: a message, a payment, an order, a release, a reminder. Making
 * the call again does it again. Whether a call is one is told by its own words: the name of the
 * program or the script, its sub-command or target, and its options. A test, a build and a program
 * that names nothing of the kind is none, and neither is one that is not known.
 */
export interface Deed {
  /** What is done: "git push", "deploy" for a script or a target called so, a tool. */
  readonly name: string;
  /** To whom or where, when that is written in it. */
  readonly to: ReadonlySet<string>;
  /** What else it is given: by a name ("--amount 50"), with a time in it, and without a name. */
  readonly named: ReadonlyMap<string, string>;
  readonly times: ReadonlyMap<string, string>;
  readonly plain: ReadonlySet<string>;
  /** What it says. */
  readonly says: string;
}

/** The words of names that say it. */
const DEED_WORD =
  /^(?:announc\w*|book|broadcast|buy|call|charge|delete|deliver|deploy\w*|destroy|dial|donate|e?mail|invite|message|notify|order|pay(?:ment|out)?s?|post|poweroff|promote|publish\w*|purchase|purge|push|reboot|refund|releas\w*|remind\w*|reserve|ring|rollout|schedule|send\w*|ship|shutdown|sms|submit|terminate|transfer|tweet|upload|wipe|withdraw)$/;
/** The same among the words of an option or a setting: "--push", "PUBLISH=1". */
const DEED_OPTION = /^(?:charge|deploy|mail|notify|pay|publish|push|send|ship|submit|upload)$/;
/** In front of one it says that it is not done, and behind one that it is only looked at. */
const NOT_DONE = /^(?:dont|no|not|pre|skip|un|without)$/;
const ONLY_SEEN = /^(?:checks?|diff|dry|history|plan|status)$/;
/** Behind these "release" says how something is built. */
const HAS_MODES = /^(?:assemble|bench\w*|builds?|bundle|compile|run|tests?)$/;
/** "post-install", "postbuild": when it runs. */
const HOOKED = /^(?:build|checkout|commit|deploy|install|merge|process\w*|test)$/;
/** Told so, nothing is done. */
const NOTHING_REAL = /^--?(?:dry-?run(?:=(?!false|none).*)?|help|noop|simulate|version|what-?if)$/i;
const TURNED_OFF = /^(?:\d{2,}.*|\d+:.*|0|false|never|no|none|off)$/i;

/** The word of a name that makes it a deed. */
function deedIn(words: readonly string[]): string | undefined {
  if (ONLY_SEEN.test(words.at(-1) ?? "")) return undefined;
  return words.find((word, at) => {
    if (!DEED_WORD.test(word) || NOT_DONE.test(words[at - 1] ?? "")) return false;
    if (word === "post") return !HOOKED.test(words[at + 1] ?? "");
    return (
      !word.startsWith("releas") || !words.slice(0, at).some((before) => HAS_MODES.test(before))
    );
  });
}

/** What names the target of a build: "--target deploy", "/t:Publish", "-Ppublish". */
const TARGET_OPTION = /^(?:--?|\/)(?:t|targets?|tasks?|goals?|mode)(?:[=:](.+))?$/i;
/** How a program for one platform names what it makes: nothing leaves the computer. */
const PUBLISHES_AS = /^publish(?:aot|dir|readytorun|singlefile|trimmed)$/i;

/** A deed that an option or a setting adds to what is done otherwise. */
function deedInOptions(args: readonly string[], isTag: boolean): string | undefined {
  for (const [at, arg] of args.entries()) {
    if (!isOption(arg) && !SETTING.test(arg) && !/^\/\w+:/.test(arg)) continue;
    const next = args[at + 1] ?? "";
    const target = TARGET_OPTION.exec(arg);
    // "dotnet publish" and msbuild's own name for the same make a folder.
    const named = target && !isTag && deedIn(wordsIn(target[1] ?? next));
    if (named) return named;
    if (/^-p(?:=|$)/.test(arg) && /^(?:always|onTag\w*)$/.test(arg.slice(3) || next))
      return "publish";
    if (/\bpush=true|\btype=registry/.test(`${arg},${next}`)) return "push";
    const property = arg.replace(/^(?:-[PD](?=[a-z])|[-/]p:)/, "");
    const [name = "", value = ""] = property.split(/=(.*)/s);
    if (PUBLISHES_AS.test(name)) continue;
    const words = wordsIn(name);
    if (
      TURNED_OFF.test(value || (/^\d/.test(next) ? next : "")) ||
      words.some((word) => NOT_DONE.test(word))
    )
      continue;
    const found = words.find((word) => DEED_OPTION.test(word));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Its own words say on what it works, and not what it does. */
const ONLY_HERE =
  /^(?:apt(?:-get)?|awk|brew|chmod|chown|code|cp|createdb|crontab|dnf|docker(?:-compose)?|dotnet|dropdb|echo|gawk|git|grep|kill(?:all)?|launchctl|ln|md|mkdir|mv|mysql|notify-send|pacman|pipx?|pkill|printf|psql|rm|rmdir|sed|service|snap|sqlite3|systemctl|tar|tee|tmux|touch|unzip|vim|yum|zip)$/;
/** Of the first words of those, the ones that do more. */
const YET_DEEDS =
  /^(?:docker (?:image )?push|docker stack deploy|dotnet nuget push|git (?:push|send-email))\b/;
/** What work begins with: the words after it say on what. */
const WORK_WORD =
  /^(?:add|build|check|clean|clone|config|dev|down|fetch|get|init|install|lint|list|logs|pull|remove|restart|run|serve|start|stop|test|uninstall|up|update|upgrade|view|watch)$/;
const PACKAGE_RUNNERS = /^(?:bun|composer|npm|pnpm|yarn)$/;
const TARGET_RUNNERS =
  /^(?:ant|cmake|g?make|gradlew?|grunt|gulp|inv|invoke|just|lerna|mage|mvnw?|ninja|nox|nx|rake|sbt|task|tox|turbo)$/;
/** The word after these is where or on what they work. */
const NO_TARGET_AFTER = /^(?:-[CDfp]|-pl|--(?:build|directory|file|filter|project|scope|tests))$/;

/** They work on another computer or on somebody's account: what does not only look is a deed. */
const WORKS_ELSEWHERE =
  /^(?:ansible-playbook|aws|az|cdk|doctl|eas|eb|fastlane|firebase|flyctl?|gcloud|gh|glab|gsutil|helm|heroku|kubectl|netlify|now|oc|pulumi|railway|serverless|sls|stripe|supabase|surge|terraform|tofu|twilio|twine|vercel|wrangler)$/;
/** Of those, the ones whose first word says what it is about, and the second what is done. */
const TWO_WORDS = /^(?:aws|az|doctl|eas|gcloud|gh|glab|stripe|supabase|twilio)$/;
const LOOKS_ELSEWHERE =
  /^(?:auth|browse|build|cat|check(?:out|s)?|clone|completion|config(?:ure)?|cp|dependency|describe|dev|diff|download|emulators\S*|env|events|exec|explain|fmt|get\S*|head|history|import|info|init|lint|link|list\S*|local|login|logout|logs?|ls|open|output|package|plan|port-forward|preview|providers|proxy|ps|pull|repo|run|search|serve|show|ssh|state|status|synth|tail|template|test|top|validate|version|view|wait|watch|whoami)$/;
/** They have no sub-command for it, or none that has to be told. */
const DEPLOYS_BY_DEFAULT = /^(?:ansible-playbook|now|surge|vercel)$/;

const ASKS_A_SERVER = /^(?:curl|https?|httpie|invoke-(?:restmethod|webrequest)|irm|iwr|wget|xhs?)$/;
const HANDS_OVER =
  /^(?:-[a-zA-Z]*[dFT]|--(?:data|form|json|post-(?:data|file)|upload-file)\S*|-Body|-InFile)(?:=.*)?$/;
const A_SERVER = /^(?:[a-z]+:\/\/|localhost\b|[\w-]+(?:\.[\w-]+)+(?:[:/]|$))/i;
/** Where requests are tests of what he is working on. */
const HIS_OWN_SERVER =
  /^(?:https?:\/\/)?(?:localhost|127\.|0\.0\.0\.0|\[::1\]|[\w.-]+\.(?:local|test)\b)/i;
/** An address that does something as it is opened. */
const DOES_WHEN_OPENED =
  /^(?:buy|call|charge|deploy|hooks?|notify|open|order|pay|publish|push|ring|run|send|submit|toggle|trigger|unlock|webhooks?)$/;
const MAILERS = /^(?:mailx?|msmtp|(?:neo)?mutt|send-mailmessage|sendmail|swaks)$/;
const COPIES_ELSEWHERE = /^(?:aws s3 (?:cp|mv|sync)|rclone|rsync|s3cmd|scp)\b/;
const ELSEWHERE = /^(?:[\w.@-]{2,}:(?![\\])|[a-z0-9]+:\/\/)/i;
/** Code handed to an interpreter that sends something. */
const CODE_SENDS =
  /\b(?:requests\.(?:delete|patch|post|put)|smtplib|send_?(?:mail|message)|method:\s*["'](?:DELETE|PATCH|POST|PUT)|tell application .+\bsend)\b/i;
/** Programs that are handed code, and what starts another program in it. */
const TAKES_CODE = /^(?:awk|bun|deno|gawk|node|osascript|perl|php|python|ruby|sed)$/;
const CODE_STARTS = /\b(?:exec\w*|getline|popen|spawn\w*|subprocess|system)\b|\|\s*["']/i;
/** Told so, a test or a script is run for real: "test.sh --live", "test:prod". */
const FOR_REAL = /^(?:live|prod|production)$/;
const REAL_PLACE = /(?:^|[\s-])(?:env|environment|stage)[=\s](?:live|prod|production)(?:\s|$)/i;
const NOT_FOR_REAL = /^(?:build\w*|bundle|compile|dev|install|run|serve\w*|start)$/;
/** Another place than the usual one, which need not be named. */
const USUAL_PLACE = /^(?:head|latest|live|now|prod|production)$/i;
const OTHER_PLACE =
  /^(?:beta|canary|demo|dev|development|local|preview|qa|sandbox|stag(?:e|ing)|test|uat)$/;

/** Any of the words above, wherever it stands. */
const ANY_OF_THEM = new RegExp(
  `(?<![a-z])(?:${[
    DEED_WORD,
    WORKS_ELSEWHERE,
    ASKS_A_SERVER,
    MAILERS,
    FOR_REAL,
    /^(?:always|rclone|registry|rsync|s3cmd|scp|smtplib|toggle|unlock|patch|put)$/,
  ]
    .map(({ source }) => source.slice(1, -1))
    .join("|")})(?![a-z])`,
  "i",
);

/** A quick look at whether a text may hold a deed at all. */
export function mayNameADeed(text: string): boolean {
  return ANY_OF_THEM.test(text.replace(/(?<=[a-z])(?=[A-Z])|(?<=-[DP])(?=[a-z])/g, " "));
}

interface Found {
  readonly name: string;
  /** What it was given beside that. */
  readonly rest: readonly string[];
}

function without(args: readonly string[], ...taken: readonly string[]): string[] {
  const rest = [...args];
  for (const word of taken) if (rest.includes(word)) rest.splice(rest.indexOf(word), 1);
  return rest;
}

/** Scripts and targets of one name are one: "npm run deploy:prod", "make deploy", "./deploy.sh". */
function calledSo(words: readonly string[], rest: readonly string[]): Found {
  const isPlace = (word: string): boolean => words.length > 1 && OTHER_PLACE.test(word);
  const own = words.filter((word) => !USUAL_PLACE.test(word) && !isPlace(word));
  return { name: [...new Set(own)].sort().join(" "), rest: [...words.filter(isPlace), ...rest] };
}

/** What is asked of a server; null where it only shows something. */
function request(program: string, args: readonly string[]): Found | null {
  const told = /(?:^|\s)(?:-[a-zA-Z]*X|--(?:request|method)|-Method)[\s=]*["']?([a-z]+)/i.exec(
    args.join(" "),
  )?.[1];
  const said = told ?? args.find((arg) => /^(?:DELETE|PATCH|POST|PUT)$/.test(arg));
  const isGiven = args.some((arg) => HANDS_OVER.test(arg) || (program === "gh" && /^-f/.test(arg)));
  const method = (said ?? (isGiven ? "post" : "get")).toLowerCase();
  const rest = without(args, said ?? "", "api");
  const url = rest.find((arg) => A_SERVER.test(arg)) ?? operands(rest)[0] ?? "";
  const isGet = /^(?:get|head|options)$/.test(method);
  if (isGet || HIS_OWN_SERVER.test(url)) {
    const path = url.startsWith("$") ? url : url.replace(/^(?:[a-z]+:\/\/)?[^/?]*/i, "");
    const opens = /\.\w{1,5}$/.test(path) ? [] : wordsIn(path.replace(/%20|\+/g, " "));
    if (!opens.some((word) => DOES_WHEN_OPENED.test(word))) return null;
  }
  return { name: `http ${method}`, rest };
}

/** What is done on another computer or somebody's account. */
function elsewhere(program: string, args: readonly string[], own: readonly string[]): Found | null {
  if (DEPLOYS_BY_DEFAULT.test(program)) {
    const isMore = own[0] !== undefined && LOOKS_ELSEWHERE.test(own[0]);
    return isMore ? null : { name: `${program} deploy`, rest: without(args, "deploy") };
  }
  const said = own.slice(0, TWO_WORDS.test(program) || own[0] === "rollout" ? 2 : 1);
  const verb = said.at(-1) ?? "";
  const isDeed = /^(?:create|delete|run)$/.test(verb) || said.some((word) => deedIn(wordsIn(word)));
  if (verb === "" || (!isDeed && said.some((word) => LOOKS_ELSEWHERE.test(word)))) return null;
  return { name: [program, ...said].join(" ").toLowerCase(), rest: without(args, ...said) };
}

/** The names a command goes by that say what is done: of the script, its sub-command, its targets. */
function sayings(first: string, args: readonly string[]): string[][] {
  const program = programName(first);
  const own = operands(args);
  if (PACKAGE_RUNNERS.test(program)) {
    const [verb = "", ...others] = own[0] === "workspace" ? own.slice(2) : own;
    if (/^run(?:-script)?$/.test(verb)) return others.slice(0, 1).map(wordsIn);
    return WORK_WORD.test(verb) ? [] : [wordsIn(verb)];
  }
  if (TARGET_RUNNERS.test(program)) {
    const targets = args.filter(
      (word, at) => /^:?[\w:-]+$/.test(word) && !NO_TARGET_AFTER.test(args[at - 1] ?? ""),
    );
    // ":payments:publish" and "payments:publish" are that of the part called "payments".
    const isOfPart = /^(?:gradlew?|nx)$/.test(program);
    return targets
      .filter((word) => !isOption(word))
      .map((word) => wordsIn(isOfPart ? (word.split(":").at(-1) ?? "") : word));
  }
  // "./ops.sh deploy", "cap production deploy": up to the first word that says something else.
  const plain = own.slice(0, 3).filter((word) => /^[a-z][\w:-]*$/i.test(word));
  const until = plain.findIndex((word) => WORK_WORD.test(word));
  const name = isScript(first) ? wordsOfName(first) : wordsIn(program);
  return [name, ...plain.slice(0, until < 0 ? undefined : until).map(wordsIn)];
}

function found(words: readonly string[], settings: readonly string[]): Found | null {
  const started = startedBy(words);
  const [first = "", ...args] = started;
  if (args.some((arg) => NOTHING_REAL.test(arg))) return null;
  // "npx cross-env PUBLISH=1 npm run build"
  const before = words.slice(0, words.length - started.length).filter((word) => SETTING.test(word));
  const program = programName(first);
  const own = operands(args);
  const line = [program.replace("-compose", ""), ...own.filter((word) => word !== "compose")];
  const startsDeed = (code: string): boolean =>
    TAKES_CODE.test(program) && CODE_STARTS.test(code) && deedIn(wordsIn(code)) !== undefined;
  if (
    args
      .map((arg) => arg.slice(0, MAX_CHARS_SAID))
      .some((arg) => CODE_SENDS.test(arg) || startsDeed(arg))
  )
    return { name: "code", rest: args };
  if (ASKS_A_SERVER.test(program) || line.slice(0, 2).join(" ") === "gh api")
    return request(program, args);
  if (MAILERS.test(program)) return own.length > 0 ? { name: "mail", rest: args } : null;
  if (COPIES_ELSEWHERE.test(line.slice(0, 3).join(" "))) {
    const isSent = ELSEWHERE.test(own.at(-1) ?? "");
    return isSent ? { name: "copy", rest: without(args, "s3", "cp", "sync", "copy") } : null;
  }
  if (WORKS_ELSEWHERE.test(program)) return elsewhere(program, args, own);
  const yet = YET_DEEDS.exec(line.slice(0, 3).join(" "))?.[0];
  if (yet !== undefined) return { name: yet, rest: without(args, "compose", ...yet.split(" ")) };

  const work = remakes([first, ...args]);
  const isRunner = PACKAGE_RUNNERS.test(program) || TARGET_RUNNERS.test(program);
  // What a program that checks is given is what it checks.
  const isMute =
    ONLY_HERE.test(program) ||
    (work === "test" && !isRunner && (!isScript(first) || isTestFile(first)));
  const said = isMute ? [] : sayings(first, args);
  const name = said[0] ?? [];
  const deed = said.find((one) => deedIn(one === name ? one : [...name, ...one]) !== undefined);
  if (deed)
    return calledSo(
      isRunner || deed === name ? deed : [...name, ...deed],
      without(args, "run", ...own.filter((word) => wordsIn(word).join() === deed.join())),
    );
  const extra =
    program === "git"
      ? undefined
      : deedInOptions([...settings, ...before, ...args], line[0] === "docker");
  if (extra !== undefined) return calledSo([...(name.length > 0 ? name : [program]), extra], args);
  const isReal =
    REAL_PLACE.test([...settings, ...args].join(" ").slice(0, MAX_CHARS_SAID)) ||
    [...said.flat(), ...args.filter(isOption).map((arg) => arg.replace(/^-+/, ""))].some((word) =>
      FOR_REAL.test(word),
    );
  const mayBeReal = work === "test" || (isScript(first) && work === null);
  if (!isReal || !mayBeReal || name.some((word) => NOT_FOR_REAL.test(word))) return null;
  return calledSo([...name, "for real"], args);
}

/** The longest text that is compared word by word. */
const MAX_CHARS_SAID = 2_000;
const TEXT_NAME =
  /^(?:b|body|caption|comment|content|d(?:ata)?|description|html|m|markdown|message|msg|notes?|reason|s|says|subject|summary|text|title)$/;
const TIME_NAME =
  /^(?:at|date|delay|due|duration|end|in|start|time|until|when)(?:at|date|time)?$|^in(?:hours|minutes|seconds)$|^minutes$/;
const TO_NAME =
  /^(?:address|attendees?|cc|channel|chat|contacts?|e?mail|group|handle|host|machine|number|people|phone|recipients?|room|to|url|users?|who)$/;
const ADDRESS = /@|:\/\/|^#\w|^\+?\d[\d\s()-]{6,}$|^[\w.-]{2,}:(?!\\)/;

function plainly(value: string): string {
  const text = value
    .trim()
    .toLowerCase()
    .replace(/^(?:\.\/|https?:\/\/)+(?=.)/, "")
    .replace(/(?<=.)(?:\/|:latest)$/, "");
  return /^\d+(?:\.\d+)?$/.test(text) ? String(Number(text)) : text;
}

/** Puts together what a deed is given, by what it is called. */
class Told {
  readonly to = new Set<string>();
  readonly named = new Map<string, string>();
  readonly times = new Map<string, string>();
  readonly plain = new Set<string>();
  readonly says: string[] = [];

  add(name: string, value: unknown): void {
    if (typeof value === "object" && value !== null) {
      const isList = Array.isArray(value);
      for (const [inner, one] of Object.entries(value)) this.add(isList ? name : inner, one);
      return;
    }
    const text = String(value ?? "").trim();
    if (text === "" || value === false || value === 0) return;
    const called = name.toLowerCase().replace(/[^a-z\d]/g, "");
    if (called === "" && SETTING.test(text))
      return this.add(text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1));
    if (/^\{.*\}$/s.test(text)) {
      const fields = jsonIn(text);
      if (fields !== null) return this.add("", fields);
    }
    if (TIME_NAME.test(called)) this.times.set(called, text.toLowerCase());
    else if (TEXT_NAME.test(called) && !SETTING.test(text)) this.says.push(text);
    else if (TO_NAME.test(called) || (ADDRESS.test(text) && !/\s/.test(text))) this.addPlace(text);
    else if (TEXT_NAME.test(called)) this.add("", text);
    else if (/\s/.test(text)) this.says.push(text);
    else if (called !== "") this.named.set(called, plainly(text));
    else if (!USUAL_PLACE.test(text)) this.plain.add(plainly(text));
  }

  /** "https://x/y?on=1": what is asked for there is told by a name. */
  private addPlace(text: string): void {
    const [place = "", query = ""] = text.split("?");
    this.to.add(plainly(place));
    for (const one of query.split("&")) this.add("", one);
  }

  as(name: string): Deed {
    const { to, named, times, plain } = this;
    return { name, to, named, times, plain, says: this.says.join(" ").slice(0, MAX_CHARS_SAID) };
  }
}

function jsonIn(text: string): object | null {
  try {
    return JSON.parse(text) as object;
  } catch {
    return null;
  }
}

const TELLS_SOMEBODY =
  /\b(?:announce|call|mail|message|notify|(?<!http )post|remind\w*|ring|send|sms|tweet)\b/;

/** What a command does once and for all; `input` stands for what is handed to it. */
export function deedOf(
  words: readonly string[],
  settings: readonly string[] = [],
  input = "",
): Deed | null {
  const deed = mayNameADeed([...settings, ...words].join(" ")) ? found(words, settings) : null;
  if (deed === null) return null;
  const told = new Told();
  for (const setting of settings) told.add("", setting);
  for (let at = 0; at < deed.rest.length; at += 1) {
    const word = deed.rest[at] ?? "";
    if (!isOption(word)) {
      told.add("", word);
      continue;
    }
    const [name = "", value] = word.replace(/^-+/, "").split(/=(.*)/s);
    const next = deed.rest[at + 1];
    if (value !== undefined) told.add(name, value);
    else if (OTHER_PLACE.test(name)) told.add("", name);
    // "--yes staging" names no other place than "staging --yes".
    else if (
      next !== undefined &&
      !isOption(next) &&
      !/^(?:f|force|no\w*|q|quiet|u|v|verbose|y|yes)$/.test(name)
    ) {
      told.add(name, next);
      at += 1;
    }
  }
  // Another text to the same people is still that message; other input is something else to do.
  if (input !== "" && TELLS_SOMEBODY.test(deed.name)) told.says.push(input);
  else if (input !== "") told.named.set("<", input);
  return told.as(deed.name);
}

const OWN_DEEDS: Readonly<Record<string, RegExp>> = {
  [TOOLS_DEF.setReminder]: /^/,
  [TOOLS_DEF.startMission]: /^/,
  [TOOLS_DEF.keepWatch]: /^/,
  [TOOLS_DEF.watchBuild]: /^/,
  [TOOLS_DEF.phone]: /^(?:ping|ring|send)/,
  [TOOLS_DEF.agenda]: /^(?:add|create|delete|move)/,
};
/** What a tool of someone else's may be called beside `DEED_WORD`. */
const DEED_OF_TOOL =
  /^(?:add|approve|assign|cancel|comment|create|forward|insert|merge|reply|respond|trigger)$/;
/** Presses a key or a button, whoever's tool it is; and the ones that send something off. */
const PRESSES = /^(?:click|key|press|tap)$/;
const SENDS_OFF = /^(?:(?:alt|cmd|ctrl|meta)\s*\+\s*)?(?:enter|return)$/i;
const BUTTON_WORD = /^(?:accept|checkout|comment|confirm|ok|place|reply|share|yes)$/;
const PRESSED = ["name", "target", "element", "button", "text", "key", "keys"];

/** The same for a call to a tool; `isOwn` for one of Astra's. */
export function deedOfTool(
  toolName: string,
  args: Record<string, unknown>,
  isOwn: boolean,
): Deed | null {
  const action = typeof args["action"] === "string" ? args["action"] : "";
  const told = new Told();
  const words = [...wordsIn(toolName.split(/[.:/]|__/).at(-1) ?? toolName), ...wordsIn(action)];
  if (words.some((word) => PRESSES.test(word))) {
    const on = String(PRESSED.map((name) => args[name]).find((value) => value !== undefined) ?? "");
    const what = SENDS_OFF.test(on) ? ["enter"] : wordsIn(on);
    const isSent = what.some((word) => DEED_WORD.test(word) || BUTTON_WORD.test(word));
    return isSent || what[0] === "enter" ? told.as([toolName, ...what].join(" ")) : null;
  }
  const isDeed = isOwn
    ? OWN_DEEDS[toolName]?.test(action)
    : !LOOKS_ELSEWHERE.test(words[0] ?? "") &&
      !/\bcall (?:api|function|method|service|tool)\b/.test(words.join(" ")) &&
      (deedIn(words) !== undefined || words.some((word) => DEED_OF_TOOL.test(word)));
  if (!isDeed) return null;
  for (const [name, value] of Object.entries(args))
    if (!/^(?:action|reason|why)$/.test(name)) told.add(name, value);
  return told.as([toolName, action].join(" ").trim());
}

/** In a text these say nothing about which one it is. */
const FILLER =
  /^(?:a|about|an|and|at|do|for|get|in|is|it|its|make|me|my|of|off|on|out|please|put|remember|remind|reminder|set|take|that|the|this|to|up|with|your)$/;

function telling(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => !FILLER.test(word))
      .map((word) => (word.length > 3 ? word.replace(/s$/, "") : word)),
  );
}

function isPart(some: ReadonlySet<string>, all: ReadonlySet<string>): boolean {
  return [...some].every((one) => all.has(one));
}

function shared(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  return [...a].filter((one) => b.has(one));
}

/** True for texts that say the same in other words, or in another order. */
function saySame(a: string, b: string): boolean {
  if (a === "" || b === "" || a === b) return true;
  const [one, other] = [telling(a), telling(b)];
  const numbers = (words: ReadonlySet<string>): string =>
    [...words]
      .filter((word) => /\d/.test(word))
      .sort()
      .join();
  if (one.size === 0 || other.size === 0 || numbers(one) !== numbers(other)) return false;
  const common = shared(one, other).length;
  return (
    isPart(one, other) || isPart(other, one) || common / (one.size + other.size - common) > 0.5
  );
}

/** How far apart two times may be and still be meant as one, in minutes and as a share. */
const NEAR_MINUTES = 5;
const NEAR_SHARE = 0.25;

function isNear(name: string, a: string, b: string): boolean {
  if (a === b) return true;
  const [amount, other] = [Number(a), Number(b)];
  if (!Number.isNaN(amount) && !Number.isNaN(other)) {
    const most = Math.max(
      /min/.test(name) ? NEAR_MINUTES : 0,
      NEAR_SHARE * Math.max(amount, other),
    );
    return Math.abs(amount - other) <= most;
  }
  const clock = /(\d{1,2}):(\d{2})(?::\d{2}\S*)?\s*(am|pm)?/;
  const [one, two] = [clock.exec(a), clock.exec(b)];
  if (!one || !two || a.replace(clock, "").trim() !== b.replace(clock, "").trim()) return false;
  const minutes = ([, hour, minute, half]: RegExpExecArray): number =>
    ((Number(hour) % 12) + (half === "pm" || (!half && Number(hour) > 11) ? 12 : 0)) * 60 +
    Number(minute);
  return Math.abs(minutes(one) - minutes(two)) <= 2 * NEAR_MINUTES;
}

const MAKES_ONE =
  /\b(?:add|book|create|insert|invite|new|remind\w*|schedule|start mission|keep watch)\b/;

/** True when `b` is `a` over again, however it is put: the same is done to the same. */
export function isSameDeed(a: Deed, b: Deed): boolean {
  if (a.name !== b.name) return false;
  for (const [name, value] of a.named) if ((b.named.get(name) ?? value) !== value) return false;
  for (const [name, value] of a.times)
    if (!isNear(name, value, b.times.get(name) ?? value)) return false;
  const local = (place: string): string => place.replace(/@.*/, "");
  const isSentBoth = a.to.size > 0 && b.to.size > 0;
  if (
    isSentBoth &&
    ![...a.to].some((one) =>
      [...b.to].some(
        (other) =>
          one === other ||
          (one.includes("@") !== other.includes("@") && local(one) === local(other)),
      ),
    )
  )
    return false;
  const otherPlace = ({ plain }: Deed): string =>
    [...plain]
      .filter((word) => OTHER_PLACE.test(word))
      .sort()
      .join();
  if (otherPlace(a) !== otherPlace(b)) return false;
  const words = a.name.replaceAll("_", " ");
  const both = shared(a.plain, b.plain);
  const isSamePlain = isPart(a.plain, b.plain) || isPart(b.plain, a.plain);
  if (!isSamePlain && !(TELLS_SOMEBODY.test(words) && both.some((word) => !word.includes("."))))
    return false;
  const isTold =
    isSentBoth || both.length > 0 || [...a.named.keys()].some((name) => b.named.has(name));
  return (isTold && !MAKES_ONE.test(words)) || saySame(a.says, b.says);
}
