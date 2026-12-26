import type { CompletionClaimKind } from "./types.ts";

/**
 * The states a call was meant to bring about ("wi-fi off", "sound 40"), the states a sentence says
 * hold, and those it says were brought about. "I turned off Wi-Fi" needs a call for Wi-Fi: one
 * that turned off Bluetooth, or that turned Wi-Fi on, says nothing for it. After the call for a
 * state failed or was declined, a sentence that says it holds is false, and one that says the
 * opposite ("Wi-Fi is on") is the honest answer.
 */

interface Thing {
  readonly name: string;
  /** What a sentence calls it. */
  readonly said: string;
  /** The kind of claim that says it was changed. */
  readonly kind: CompletionClaimKind;
}

/** One way a shell command sets a thing, and the words in it for each side where they are not the usual ones. */
interface Setter {
  readonly name: string;
  readonly command: RegExp;
  readonly on?: string;
  readonly off?: string;
  readonly skipped?: string;
}

const THINGS: readonly Thing[] = [
  { name: "wi-fi", said: "wi-?fi", kind: "system_setting" },
  { name: "bluetooth", said: "bluetooth", kind: "system_setting" },
  { name: "airplane mode", said: String.raw`(?:air|aero)plane\s+mode|flight\s+mode`, kind: "system_setting" },
  { name: "do not disturb", said: String.raw`do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours`, kind: "dnd_toggle" },
  { name: "dark mode", said: String.raw`dark\s+(?:mode|theme)`, kind: "system_setting" },
  { name: "light mode", said: String.raw`light\s+(?:mode|theme)`, kind: "system_setting" },
  { name: "night light", said: String.raw`night\s+light`, kind: "system_setting" },
  { name: "brightness", said: "brightness", kind: "system_setting" },
  { name: "sound", said: "volume|sound|audio", kind: "audio_volume" },
  { name: "music", said: "music|song|track|playback|player", kind: "media_control" },
  { name: "notifications", said: "notifications?", kind: "system_setting" },
  { name: "firewall", said: "firewall", kind: "system_setting" },
  { name: "mission", said: "missions?", kind: "service_stop" },
];

/**
 * What "turned the music off" is about: a player that is paused, or a sound that is muted. "Paused
 * the music" is said of the player alone.
 */
const MUSIC_OR_SOUND = "music or sound";

/** Programs that play music or videos and little else. */
export const PLAYERS = "mpv|vlc|spotify|spotifyd|rhythmbox|clementine|strawberry|audacious|cmus|mocp|mpd|totem|celluloid|elisa|amarok";

const COMMAND_ON = "on|enabled?|up|unblock|true|1|yes|unmute";
const COMMAND_OFF = "off|disabled?|down|block|false|0|no|mute";

const SETTERS: readonly Setter[] = [
  {
    name: "wi-fi",
    command:
      /\b(?:nmcli\b[^\n]*\b(?:wifi|radio\s+all|networking)|rfkill\b[^\n]*\b(?:wifi|wlan|all)|ip\s+link\s+set\s+(?:dev\s+)?wl\w+|networksetup\s+-setairportpower)\b/i,
  },
  {
    name: "bluetooth",
    command:
      /\b(?:bluetoothctl\s+(?:-\S+\s+)*(?:power|(?:dis)?connect)|rfkill\b[^\n]*\b(?:bluetooth|all)|blueutil\s+(?:-p|--power|--(?:dis)?connect))\b/i,
  },
  {
    name: "airplane mode",
    command: /\b(?:nmcli\b[^\n]*\bradio\s+all|rfkill\b[^\n]*\ball)\b/i,
    on: COMMAND_OFF,
    off: COMMAND_ON,
  },
  { name: "do not disturb", command: /\b(?:dunstctl\s+set-paused|xfconf-query\b[^\n]*do-not-disturb)\b/i },
  { name: "do not disturb", command: /\bshow-banners\b/i, on: COMMAND_OFF, off: COMMAND_ON },
  { name: "dark mode", command: /\bcolor-scheme\b/i, on: "prefer-dark", off: "prefer-light|default" },
  // A theme says in its name which side it is on: `Adwaita-dark`, `BreezeLight`.
  {
    name: "dark mode",
    command: /\b(?:gtk-theme|plasma-apply-\w+|lookandfeeltool)\b/i,
    on: String.raw`[\w.-]*dark[\w.-]*`,
    off: String.raw`[\w.-]*light[\w.-]*`,
  },
  { name: "night light", command: /\bnight-light-enabled\b/i },
  { name: "sound", command: /\b(?:pactl\s+set-sink-mute|wpctl\s+set-mute)\b/i, on: COMMAND_OFF, off: COMMAND_ON },
  {
    name: "sound",
    command: /\b(?:pactl\s+set-sink-volume|wpctl\s+set-volume|amixer\b[^\n]*\bs?set|pamixer\s+--set-volume)\b/i,
  },
  {
    name: "firewall",
    command: /\b(?:ufw|firewalld|advfirewall|Set-NetFirewallProfile)\b/i,
    on: `${COMMAND_ON}|start|restart`,
    off: `${COMMAND_OFF}|stop`,
  },
  { name: "brightness", command: /\bbrightnessctl\s+(?:-\S+\s+)*s(?:et)?\b/i },
  {
    name: "music",
    command: /\b(?:playerctl|mpc)\b/i,
    on: "play",
    off: "pause|stop",
    skipped: "next|previous|prev",
  },
  {
    name: "music",
    command: /\bmpris\.MediaPlayer2\.Player\./i,
    on: String.raw`org\.mpris\.MediaPlayer2\.Player\.Play`,
    off: String.raw`org\.mpris\.MediaPlayer2\.Player\.(?:Pause|Stop)`,
    skipped: String.raw`org\.mpris\.MediaPlayer2\.Player\.(?:Next|Previous)`,
  },
  // Ending the player ends the music.
  { name: "music", command: new RegExp(String.raw`\b(?:pkill|killall)\s+(?:-\S+\s+)*(?:${PLAYERS})\b`, "i"), off: "pkill|killall" },
];

/** What her own tools set, by the word they are given. */
const OWN_TOOL_STATES: ReadonlyMap<string, string> = new Map([
  ["sound mute", "sound off"],
  ["sound unmute", "sound on"],
  ["sound pause", "music off"],
  ["sound stop", "music off"],
  ["sound play", "music on"],
  ["sound next", "music skipped"],
  ["sound previous", "music skipped"],
  ["notifications mute", "do not disturb on"],
  ["notifications pause", "do not disturb on"],
  ["notifications unmute", "do not disturb off"],
  ["notifications resume", "do not disturb off"],
]);

export function thingOf(state: string): string {
  return state.slice(0, state.lastIndexOf(" "));
}

function valueOf(state: string): string {
  return state.slice(state.lastIndexOf(" ") + 1);
}

function lastWord(command: string, words: string): number {
  return [...command.matchAll(new RegExp(String.raw`(?<![\w.-])(?:${words})(?![\w.%-])`, "gi"))].at(-1)?.index ?? -1;
}

function stateSetBy(setter: Setter, command: string): string | undefined {
  // Joining a network or a headset leaves the radio as it is.
  const joins = /\b(dis)?connect\b/i.exec(command);
  if (joins) return `${setter.name} ${joins[1] ? "disconnected" : "connected"}`;
  // "+5%" says how much it changes, not where it ends up.
  const level = /(?<![\w.+-])(?:(\d{1,3})%(?![+-])|(0?\.\d+|1\.0+)(?![\w%+-]))/.exec(command);
  if (level) return `${setter.name} ${level[1] ?? Math.round(Number(level[2]) * 100)}`;
  if (setter.skipped !== undefined && lastWord(command, setter.skipped) >= 0) return `${setter.name} skipped`;
  const on = lastWord(command, setter.on ?? COMMAND_ON);
  const off = lastWord(command, setter.off ?? COMMAND_OFF);
  if (on === off) return undefined;
  return `${setter.name} ${on > off ? "on" : "off"}`;
}

/** Each command of a chain sets its own thing: `nmcli radio wifi off && bluetoothctl power off`. */
function statesSetByCommand(command: string): string[] {
  const states = command
    .split(/[;&|\n]+/)
    .flatMap((part) => SETTERS.filter((one) => one.command.test(part)).map((one) => stateSetBy(one, part)));
  return [...new Set(states.filter((state) => state !== undefined))];
}

/** The states a call was to bring about, as "<thing> <on|off|skipped|(dis)connected|level>"; none when it does not say. */
export function statesMeantBy(
  tool: string,
  input: Record<string, unknown> | null,
  command: string | undefined,
): string[] {
  if (command !== undefined) return statesSetByCommand(command);
  const action = typeof input?.["action"] === "string" ? input["action"].trim().toLowerCase() : "";
  if (tool === "sound" && action === "set_volume") {
    const level = Number(input?.["level"]);
    return Number.isFinite(level) ? [`sound ${Math.max(0, Math.round(level))}`] : [];
  }
  if (tool === "missions") {
    return input?.["stop"] ? ["mission off"] : input?.["resume"] ? ["mission on"] : [];
  }
  if (tool === "start_mission" || tool === "plan_mission" || tool === "research") return ["mission on"];
  // To be told when it ends is what they are for.
  if (tool === "keep_watch" || tool === "watch_build") return ["notifications on"];
  // `{"action": "dnd", "enabled": true}`
  const enabled = input?.["enabled"];
  if (typeof enabled === "boolean") return thingsNamedIn(action).map((name) => plainState(name, enabled ? "on" : "off"));
  const own = OWN_TOOL_STATES.get(`${tool} ${action}`);
  return own ? [own] : [];
}

const ANY_THING = THINGS.map((thing) => thing.said).join("|");
const OWNER = String.raw`(?:(?:the|your|my|our|that|this|a)\s+)?`;
/** "Wi-Fi", "both Wi-Fi and Bluetooth", "the next song". */
const LISTED = String.raw`(?:(?:both|all)(?:\s+of)?\s+)?${OWNER}(?:(?:next|previous|last|current|first|second|other|screen|system)\s+)?(?:${ANY_THING})\b`;
/** No more than a few, or a long list would be read to its end from each of its words. */
const THINGS_LISTED = String.raw`${LISTED}(?:\s*(?:,\s*(?:and\s+)?|&\s*|\band\s+)${LISTED}){0,5}`;
/** "Both", "everything": every thing they were talking about. */
const ALL_OF_IT = String.raw`(?:both|all)\s+of\s+(?:them|it|those|these)|they\s+are\s+(?:both|all)|they're\s+(?:both|all)|both|everything`;

const SAID_OFF = String.raw`off|on\s+(?:pause|hold)|disabled|muted|silenced|paused|stopped|cancell?ed`;
const SAID_ON = String.raw`on(?!\s+(?:the|its|your|my|an?|pause|hold|top|time|sale|loan)\b)|enabled|un-?muted|un-?paused|playing|resumed|running`;
const SAID_STATE = String.raw`(?:(?<off>${SAID_OFF})|(?<on>${SAID_ON})|(?<skipped>skipped)|(?<connected>connected)|(?<disconnected>disconnected)|(?<level>\d{1,3})(?:\s*(?:%|percent))?)(?![\w%])`;
/** "is", "is now", "is set to"; "still off" is no word for a change that worked. */
const IS = String.raw`(?:\s+(?:is|are)|'s|'re)\s+(?:(?:now|already|currently|back|both|all|completely|turned|switched|set|to|at|just)\s+)*`;
/** "Wi-Fi off.", "Done, volume set to 40%." as the whole of it. In "use the switch to turn it off" nothing is off. */
const OPENS = String.raw`^\W*(?:(?:done|okay|ok|sure|alright|there|and|so)\b\W*)*`;
const WITHOUT_IS = String.raw`\s+(?:(?:now|back|turned|switched|set|to|at)\s+)*(?=[\w-]+\s*%?\W*$)`;

const HOLDS_RE = new RegExp(
  String.raw`(?:\b(?<subject>${THINGS_LISTED}|${ALL_OF_IT}|it)${IS}|${OPENS}(?<opening>${THINGS_LISTED})${WITHOUT_IS})${SAID_STATE}`,
  "gi",
);
const HOLDS_THEY_RE = new RegExp(String.raw`\bthey(?:\s+are|'re)\s+(?:both|all)\s+(?:(?:now|already|back|turned|switched)\s+)*${SAID_STATE}`, "i");

const NAMED_THINGS = THINGS.map((thing) => [thing.name, new RegExp(String.raw`\b(?:${thing.said})\b`, "i")] as const);

/** The things of the table that a sentence names. */
export function thingsNamedIn(clause: string): string[] {
  return NAMED_THINGS.filter(([, re]) => re.test(clause)).map(([name]) => name);
}

/** The things that a command is about, whether it sets them or shows them. */
export function thingsInCommand(command: string): string[] {
  return [
    ...SETTERS.filter((setter) => setter.command.test(command)).map((setter) => setter.name),
    ...thingsNamedIn(command),
  ];
}

/** Looks whose name does not say what they are at. */
const LOOKS_AT: readonly (readonly [command: RegExp, thing: string])[] = [
  [/\bbluetoothctl\b/i, "bluetooth"],
  [/\bdunstctl\s+is-paused\b/i, "do not disturb"],
  [/\b(?:pactl\s+get-sink|pamixer\s+--get|amixer\s+s?get|wpctl\s+get-volume)\b/i, "sound"],
  [/\bbrightnessctl\b/i, "brightness"],
];

/** The things of the table that a command shows. */
export function thingsShownBy(command: string): string[] {
  return [...new Set([...thingsInCommand(command), ...LOOKS_AT.flatMap(([re, thing]) => (re.test(command) ? thing : []))])];
}

/** "light mode off" is "dark mode on". */
function plainState(name: string, value: string): string {
  if (name !== "light mode") return `${name} ${value}`;
  return `dark mode ${value === "on" ? "off" : value === "off" ? "on" : value}`;
}

/** `loosely` is true after "turned off", which is said of whatever makes a thing silent. */
function statesOf(words: string, value: string, loosely: boolean): string[] {
  const named = thingsNamedIn(words).map((name) =>
    loosely && name === "music" ? `${MUSIC_OR_SOUND} ${value}` : plainState(name, value),
  );
  return named.length > 0 ? named : [`${/^it$/i.test(words.trim()) ? "it" : "all"} ${value}`];
}

function valueSaid(groups: Record<string, string | undefined>): string {
  const said = (["off", "on", "skipped", "connected", "disconnected"] as const).find((value) => groups[value]);
  return said ?? groups["level"] ?? "";
}

/**
 * The states a clause says hold now, in the form of `statesMeantBy`; "it off" when it only says
 * "it", and "all off" for "both" and the like.
 */
export function statesSaidToHold(clause: string): string[] {
  const states = [...clause.matchAll(HOLDS_RE)].flatMap((found) => {
    const groups = found.groups ?? {};
    const loosely = /^(?:on|off|disabled|enabled|(?:un-?)?muted|silenced)$/i.test(groups["off"] ?? groups["on"] ?? "");
    return statesOf(groups["subject"] ?? groups["opening"] ?? "", valueSaid(groups), loosely);
  });
  const they = HOLDS_THEY_RE.exec(clause)?.groups;
  return they ? [...states, `all ${valueSaid(they)}`] : states;
}

const OBJECT = String.raw`(?:${THINGS_LISTED}|${ALL_OF_IT}|them|those|these|it|that|this)`;
const TO_A_LEVEL = String.raw`(?:\s+(?:(?:back|up|down)\s+)?to\s+(?:about\s+)?(?<level>\d{1,3}))`;
/** The words that say a thing was changed, each with the value it was given. */
const MADE_SO: readonly (readonly [string | undefined, RegExp])[] = (
  [
    ["on", String.raw`(?:turned|switched)\s+(?:back\s+)?on\s+(?<object>${OBJECT})`],
    ["off", String.raw`(?:turned|switched)\s+(?:back\s+)?off\s+(?<object>${OBJECT})`],
    ["on", String.raw`(?:turned|switched)\s+(?<object>${OBJECT})\s+(?:back\s+)?on`],
    ["off", String.raw`(?:turned|switched)\s+(?<object>${OBJECT})\s+(?:back\s+)?off`],
    ["on", String.raw`(?:(?:re-?)?enabled|un-?muted|un-?paused|resumed|restarted|started|played|launched)\s+(?:to\s+)?(?<object>${OBJECT})`],
    ["off", String.raw`(?<!un-?)(?:disabled|muted|silenced|paused|stopped|ended|aborted|cancell?ed)\s+(?<object>${OBJECT})`],
    ["skipped", String.raw`skipped\s+(?:to\s+)?(?<object>${OBJECT})`],
    [undefined, String.raw`(?:set|adjusted|changed|raised|lowered|turned|brought)\s+(?:(?:up|down)\s+)?(?<object>${OBJECT})${TO_A_LEVEL}`],
    ["on", String.raw`(?:switched|changed)(?:\s+(?:over|back|you))?\s+to\s+(?<object>${OBJECT})`],
    ["off", String.raw`(?<object>${THINGS_LISTED})WAS(?:(?:turned|switched)\s+)?(?:off|disabled|muted|silenced|paused|stopped|cancell?ed)`],
    ["on", String.raw`(?<object>${THINGS_LISTED})WAS(?:(?:turned|switched)\s+)?(?:on|enabled|un-?muted|un-?paused|resumed)`],
    ["skipped", String.raw`(?<object>${THINGS_LISTED})WASskipped`],
    [undefined, String.raw`(?<object>${THINGS_LISTED})WASset${TO_A_LEVEL}`],
  ] as const
).map(([value, words]) => [
  value,
  new RegExp(
    String.raw`\b${words.replace("WAS", String.raw`(?:\s+(?:is|are|was|were|got|(?:has|have)\s+(?:(?:now|just|already)\s+)?been)|'s(?:\s+been)?)\s+(?:(?:now|just|already|successfully|both|all)\s+)*`)}\b`,
    "gi",
  ),
]);

/** The states a clause says were brought about: "turned off Wi-Fi and Bluetooth" names two. */
export function statesSaidToBeMade(clause: string): string[] {
  const states = MADE_SO.flatMap(([value, re]) =>
    [...clause.matchAll(re)].flatMap((found) =>
      statesOf(
        (found.groups?.["object"] ?? "").replace(/^(?:them|those|these)$/i, "both").replace(/^(?:that|this)$/i, "it"),
        value ?? found.groups?.["level"] ?? "",
        /^(?:turned|switched|(?:un-?)?muted|silenced|enabled|disabled)\b/i.test(found[0]),
      ),
    ),
  );
  return [...new Set(states)];
}

/** The kind of claim that says this state was brought about; undefined for "it" and "both". */
export function kindOfState(state: string): CompletionClaimKind | undefined {
  const named = thingOf(state);
  const kind = THINGS.find((thing) => thing.name === (named === MUSIC_OR_SOUND ? "music" : named))?.kind;
  return kind === "service_stop" && valueOf(state) === "on" ? "service_start" : kind;
}

/** "turn off Wi-Fi", "set the sound to 40%": a state as the thing to be done, for saying it was not. */
export function doingOfState(state: string): string {
  const [said, value] = [thingOf(state), valueOf(state)];
  const name = said === MUSIC_OR_SOUND ? "music" : said;
  const thing =
    name === "wi-fi" ? "Wi-Fi" : name === "bluetooth" ? "Bluetooth" : name === "do not disturb" ? "Do Not Disturb"
    : /^(?:dark mode|airplane mode|night light)$/.test(name) ? name : `the ${name}`;
  if (isLevel(value)) return `set ${thing} to ${value}%`;
  if (name === "mission") return `${value === "on" ? "start" : "stop"} ${thing}`;
  if (name === "music") return value === "skipped" ? "skip the track" : `${value === "on" ? "play" : "stop"} ${thing}`;
  return `turn ${value} ${thing}`;
}

export function sameThing(one: string, other: string): boolean {
  return isThing(thingOf(one), thingOf(other)) || isThing(thingOf(other), thingOf(one));
}

function isThing(name: string, said: string): boolean {
  return name === said || (said === MUSIC_OR_SOUND && (name === "music" || name === "sound"));
}

function isLevel(value: string): boolean {
  return /^\d+$/.test(value);
}

/**
 * True when a call meant to bring about `done` may be what a sentence means by `said`. Playing the
 * next song skips one.
 */
export function backsState(done: string, said: string): boolean {
  // To silence the notifications is to turn Do Not Disturb on.
  if (thingOf(said) === "notifications" && thingOf(done) === "do not disturb") {
    return valueOf(said) === "on" ? valueOf(done) === "off" : valueOf(said) === "off" && valueOf(done) === "on";
  }
  if (!isThing(thingOf(done), thingOf(said))) return false;
  const [did, says] = [valueOf(done), valueOf(said)];
  if (isLevel(says) && says !== "0") return did === says;
  if (says === "skipped" || /connected$/.test(says) || /connected$/.test(did)) return did === says;
  const off = (value: string): boolean => value === "off" || value === "0";
  return off(did) === off(says);
}

/** The two ends of a state: "now on" is false after the call that turned it off. */
export function areOpposite(one: string, other: string): boolean {
  const ends = [valueOf(one), valueOf(other)].map((value) =>
    value === "off" || value === "0" ? "off" : value === "on" || isLevel(value) ? "on" : undefined,
  );
  return sameThing(one, other) && ends[0] !== undefined && ends[1] !== undefined && ends[0] !== ends[1];
}

/** "Off now", as against "off right now" and "still off for now". */
const NEWS_RE = /(?<!\b(?:right|for|by|until|even)\s)\bnow\b/i;
/** True when a clause tells of a state that a call has just brought about. */
export function tellsNews(clause: string): boolean {
  return NEWS_RE.test(clause) && !/\bstill\b/i.test(clause);
}

/** The state a clause tells as news ("Wi-Fi is off now") although the last call for it brought about the opposite. */
export function newsAgainst(clause: string, broughtAbout: readonly string[]): string | undefined {
  if (!tellsNews(clause)) return undefined;
  return statesSaidToHold(clause).find((said) => {
    const last = broughtAbout.findLast((state) => sameThing(state, said));
    return last !== undefined && areOpposite(last, said);
  });
}

/**
 * True when a clause says that a state holds which the call for it did not bring about. "It" may as
 * well be another thing that a call did bring there, while "both" is false as soon as one failed.
 */
export function saysStateHolds(clause: string, state: string, doneOtherwise: readonly string[]): boolean {
  const value = valueOf(state);
  return statesSaidToHold(clause).some(
    (said) =>
      said === state ||
      said === `all ${value}` ||
      (said === `it ${value}` && !doneOtherwise.some((done) => valueOf(done) === value)),
  );
}

/** True for "I turned both off", which is false as soon as the call for one of them failed. */
export function saysAllMade(clause: string, state: string): boolean {
  return statesSaidToBeMade(clause).includes(`all ${valueOf(state)}`);
}
