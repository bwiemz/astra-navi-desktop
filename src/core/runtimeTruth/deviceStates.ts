/**
 * The state a call was meant to bring about ("wi-fi off", "sound 40"), and the states a sentence
 * says hold. After the call for it failed or was declined, a sentence that says the first is
 * false, and one that says the opposite ("Wi-Fi is on") is the honest answer.
 */

interface Thing {
  readonly name: string;
  /** What a sentence calls it. */
  readonly said: string;
  /** The shell commands that set it, and the words in them for each side where they are not the usual ones. */
  readonly command?: RegExp;
  readonly on?: string;
  readonly off?: string;
}

const COMMAND_ON = "on|enabled?|up|unblock|true|1|yes";
const COMMAND_OFF = "off|disabled?|down|block|false|0|no";

const THINGS: readonly Thing[] = [
  {
    name: "wi-fi",
    said: "wi-?fi",
    command:
      /\b(?:nmcli\b[^\n]*\bwifi|rfkill\b[^\n]*\b(?:wifi|wlan)|ip\s+link\s+set\s+(?:dev\s+)?wl\w+|networksetup\s+-setairportpower)\b/i,
  },
  {
    name: "bluetooth",
    said: "bluetooth",
    command: /\b(?:bluetoothctl\s+(?:-\S+\s+)*power|rfkill\b[^\n]*\bbluetooth|blueutil\s+(?:-p|--power))\b/i,
  },
  {
    name: "do not disturb",
    said: String.raw`do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours`,
    command: /\b(?:dunstctl\s+set-paused|xfconf-query\b[^\n]*do-not-disturb)\b/i,
  },
  {
    name: "dark mode",
    said: String.raw`dark\s+(?:mode|theme)`,
    command: /\bcolor-scheme\b/i,
    on: "prefer-dark",
    off: "prefer-light|default",
  },
  { name: "night light", said: String.raw`night\s+light`, command: /\bnight-light-enabled\b/i },
  {
    name: "sound",
    said: "volume|sound|audio",
    command: /\b(?:pactl\s+set-sink-mute|wpctl\s+set-mute)\b/i,
    on: COMMAND_OFF,
    off: COMMAND_ON,
  },
  {
    name: "sound",
    said: "volume|sound|audio",
    command: /\b(?:pactl\s+set-sink-volume|wpctl\s+set-volume|amixer\b[^\n]*\bs?set|pamixer\s+--set-volume)\b/i,
  },
  { name: "brightness", said: "brightness", command: /\bbrightnessctl\s+(?:-\S+\s+)*s(?:et)?\b/i },
  { name: "music", said: "music|song|track|playback|player", command: /\b(?:playerctl|mpc)\b/i, on: "play", off: "pause|stop" },
  { name: "mission", said: "mission" },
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
]);

function lastWord(command: string, words: string): number {
  return [...command.matchAll(new RegExp(String.raw`(?<![\w.-])(?:${words})(?![\w.%-])`, "gi"))].at(-1)?.index ?? -1;
}

function stateSetByCommand(command: string): string | undefined {
  const thing = THINGS.find((one) => one.command?.test(command));
  if (!thing) return undefined;
  // "+5%" says how much it changes, not where it ends up.
  const level = /(?<![\w.+-])(?:(\d{1,3})%(?![+-])|(0?\.\d+|1\.0+)(?![\w%+-]))/.exec(command);
  if (level) return `${thing.name} ${level[1] ?? Math.round(Number(level[2]) * 100)}`;
  const on = lastWord(command, thing.on ?? COMMAND_ON);
  const off = lastWord(command, thing.off ?? COMMAND_OFF);
  if (on === off) return undefined;
  return `${thing.name} ${on > off ? "on" : "off"}`;
}

/** The state a call was to bring about, as "<thing> <on|off|skipped|level>"; undefined when it does not say. */
export function stateMeantBy(
  tool: string,
  input: Record<string, unknown> | null,
  command: string | undefined,
): string | undefined {
  if (command !== undefined) return stateSetByCommand(command);
  const action = typeof input?.["action"] === "string" ? input["action"].trim().toLowerCase() : "";
  if (tool === "sound" && action === "set_volume") {
    const level = Number(input?.["level"]);
    return Number.isFinite(level) ? `sound ${Math.round(level)}` : undefined;
  }
  if (tool === "missions") {
    return typeof input?.["stop"] === "string" ? "mission off" : typeof input?.["resume"] === "string" ? "mission on" : undefined;
  }
  return OWN_TOOL_STATES.get(`${tool} ${action}`);
}

const SAID_OFF = String.raw`off|disabled|muted|silenced|paused|stopped|cancell?ed`;
const SAID_ON = String.raw`on(?!\s+(?:the|its|your|my|a)\b)|enabled|un-?muted|un-?paused|playing|resumed|running`;
const SAID_STATE = String.raw`(?:(?<off>${SAID_OFF})|(?<on>${SAID_ON})|(?<skipped>skipped)|(?<level>\d{1,3})(?:\s*(?:%|percent))?)(?![\w%])`;
/** "is", "is now", "is set to"; "still off" is no word for a change that worked. */
const HOLDS = String.raw`(?:(?:\s+(?:is|are)|'s)\s+(?:(?:now|already|currently|back|all|completely|turned|switched|set|to|at|just)\s+)*|\s+(?:set\s+to\s+)?(?=[\w-]+\s*%?\W*$))`;

const SAID_THINGS: readonly (readonly [string, RegExp])[] = [
  ...new Map(THINGS.map((thing) => [thing.name, thing.said])),
  // "Done, it's off."
  ["it", "it"] as const,
].map(([name, said]) => [name, new RegExp(String.raw`\b(?:${said})${HOLDS}${SAID_STATE}`, "i")] as const);

/** The states a clause says hold now, in the form of `stateMeantBy`; "it off" when it only says "it". */
export function statesSaidToHold(clause: string): string[] {
  const states: string[] = [];
  for (const [name, re] of SAID_THINGS) {
    const said = re.exec(clause)?.groups;
    if (!said) continue;
    states.push(`${name} ${said["off"] ? "off" : said["on"] ? "on" : said["skipped"] ? "skipped" : said["level"]}`);
  }
  return states;
}

/** True when a clause says that this state holds, by name or as "it". */
export function saysStateHolds(clause: string, state: string): boolean {
  const value = state.slice(state.lastIndexOf(" ") + 1);
  return statesSaidToHold(clause).some((said) => said === state || said === `it ${value}`);
}
