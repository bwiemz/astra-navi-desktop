import { cmdSegments } from "../shellSnapshotTargets.ts";
import type { ShellWord } from "../shellWords.ts";
import { hasUnseen } from "../unseen.ts";
import { readPart, splitLine } from "./commandReading.ts";

/**
 * Where a command line sends to, as far as its words settle it. A name beside "Yes, to the
 * internet" is a reason to trust the command, so an address counts only as the place that
 * `curl` or `wget` is told to go to, with options that are all known, and not wherever else
 * one can be written: in a header, behind `#`, or as the page asked of a proxy.
 */

export interface Destinations {
  /** The computers it certainly contacts, in the order of the line. */
  hosts: string[];
  /** Whether it contacts no other. */
  only: boolean;
}

/** The computer a web address leads to, when every program reads the address alike. */
export function hostOf(address: string): string | null {
  const [, host] =
    /^(?:https?:\/\/)?([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::\d{1,5})?(?:\/.*)?$/is.exec(
      address,
    ) ?? [];
  return host === undefined || hasUnseen(address) ? null : host.toLowerCase();
}

/** One command, with nothing behind it that takes what it prints. */
const ONE_COMMAND = /^[^|;&<>`$\n]*$/;

/** Whether all it does is ask a server on this PC, and show what that says. */
export function isOnlyAskedHere(command: string, { hosts, only }: Destinations): boolean {
  if (!only || hosts.length === 0 || !ONE_COMMAND.test(command)) return false;
  if (/\s(?:-[a-zA-Z]*[oOJ]|--(?:output|remote-\w+))/.test(command)) return false;
  return hosts.every((host) => host === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(host));
}

const PROXY_VARIABLE = /^(?:https?|all)_proxy$/i;

/** Whether the surroundings tell `curl` and `wget` to ask another computer for these hosts. */
export function asksThroughAnother(
  hosts: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (!Object.entries(env).some(([name, value]) => PROXY_VARIABLE.test(name) && value)) return false;
  const spared = (env["no_proxy"] ?? env["NO_PROXY"] ?? "").split(/[\s,]+/);
  return !spared.includes("*") && !hosts.every((host) => spared.includes(host));
}

/** Whether it is a program that may work with another computer and is told of none. */
export function namesNoOtherPc(command: string): boolean {
  if (!ONE_COMMAND.test(command)) return false;
  return (
    /^\s*ssh-(?:add|agent|keygen)\s/.test(`${command} `) ||
    (/^\s*rsync\s/.test(command) && !/:|\s-\w*e|\s--rsh/.test(command))
  );
}

interface Fetcher {
  flags: string;
  /** Letters whose value follows, in the same word or the next. */
  valued: string;
  longFlags: ReadonlySet<string>;
  longValued: ReadonlySet<string>;
  /** Whether it may be sent on to another address by the one it asked. */
  isSentOn: (option: string) => boolean;
}

/** Options that change nothing about where it goes. Any other makes the target uncertain. */
const FETCHERS: Readonly<Record<string, Fetcher>> = {
  curl: {
    flags: "qsSfviIOJgk46NGL#",
    valued: "oXHdFTAumebcw",
    longFlags: new Set([
      "silent", "show-error", "fail", "fail-with-body", "verbose", "include", "head", "get",
      "remote-name", "remote-header-name", "globoff", "insecure", "compressed", "http1.1", "http2",
      "progress-bar", "no-progress-meter", "create-dirs", "location",
    ]), // prettier-ignore
    longValued: new Set([
      "output", "request", "header", "data", "data-raw", "data-binary", "data-urlencode",
      "data-ascii", "json", "form", "form-string", "upload-file", "user-agent", "user", "max-time",
      "connect-timeout", "retry", "referer", "cookie", "cookie-jar", "write-out",
    ]), // prettier-ignore
    isSentOn: (option) => option === "L" || option === "location",
  },
  wget: {
    flags: "qcNS",
    valued: "OPUTt",
    longFlags: new Set([
      "quiet", "no-verbose", "continue", "timestamping", "server-response", "show-progress",
    ]), // prettier-ignore
    longValued: new Set([
      "output-document", "directory-prefix", "user-agent", "header", "post-data", "post-file",
      "body-data", "body-file", "method", "timeout", "tries",
    ]), // prettier-ignore
    isSentOn: () => true,
  },
};

export function destinationsOf(command: string): Destinations {
  const parts = hasUnseen(command.replace(/[\n\t]/g, " ")) ? null : splitLine(command)?.parts;
  if (!parts) return { hosts: [], only: false };
  let found: Destinations = { hosts: [], only: true };
  // What ran before may have changed the settings that `curl` and `wget` go by.
  let untouched = true;
  for (const { words, writes } of parts) {
    const fetched = untouched ? fetchedBy(words) : null;
    if (fetched !== null) {
      found = fetched;
      untouched = false;
      continue;
    }
    const { kind } = readPart(words, "/", "/");
    if (kind === "unknown") found = { ...found, only: false };
    if (kind !== "look" || writes.length > 0) untouched = false;
  }
  return found;
}

/**
 * The same for a line that cmd.exe may be the one to read: there `'` does not quote, `\"` ends
 * a quote, and `&` starts another command. Only one single command whose addresses are the same
 * by both readings settles where it goes.
 */
export function destinationsInCmd(command: string): Destinations {
  const nowhere: Destinations = { hosts: [], only: false };
  const segments = cmdSegments(command);
  const parts = hasUnseen(command) ? null : splitLine(command)?.parts;
  const [segment] = segments ?? [];
  const [part] = parts ?? [];
  if (segments?.length !== 1 || parts?.length !== 1 || !segment || !part) return nowhere;
  const there = fetchedBy(segment.words.map((text) => ({ text, dynamic: false })));
  const here = fetchedBy(part.words);
  return there !== null && here !== null && there.hosts.join() === here.hosts.join()
    ? { hosts: here.hosts, only: here.only && there.only }
    : nowhere;
}

/** Null when it is another program, or when any word of it is not understood. */
function fetchedBy(words: readonly ShellWord[]): Destinations | null {
  if (words.some((word) => word.dynamic)) return null;
  const [program = "", ...args] = words.map((word) => word.text);
  const name = program.replace(/^\/usr\/bin\//, "");
  const fetcher = Object.hasOwn(FETCHERS, name) ? FETCHERS[name] : undefined;
  if (fetcher === undefined) return null;
  const hosts = new Set<string>();
  let only = !fetcher.isSentOn("");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    let value: string | undefined;
    let isHeader: boolean;
    if (arg.startsWith("--")) {
      const [, long = "", , attached] = /^--([a-z0-9.-]+)(=(.*))?$/s.exec(arg) ?? [];
      if (fetcher.isSentOn(long)) only = false;
      isHeader = long === "header";
      if (fetcher.longValued.has(long)) value = attached ?? args[(i += 1)];
      else if (!fetcher.longFlags.has(long) || attached !== undefined) return null;
    } else if (/^-./s.test(arg)) {
      const letters = Array.from(name === "wget" && arg === "-nv" ? "-q" : arg).slice(1);
      const at = letters.findIndex((letter) => !fetcher.flags.includes(letter));
      if (letters.slice(0, at < 0 ? undefined : at).some(fetcher.isSentOn)) only = false;
      if (at < 0) continue;
      if (!fetcher.valued.includes(letters[at] ?? " ")) return null;
      isHeader = letters[at] === "H";
      value = letters.slice(at + 1).join("") || args[(i += 1)];
    } else {
      const host = hostOf(arg);
      if (host === null) return null;
      hosts.add(host);
      continue;
    }
    // Behind the address, `Host:` chooses who gets it. `@` takes the headers from a file.
    if (isHeader && /^\s*(?:@|host\s*:)/im.test(value ?? "")) return null;
  }
  return hosts.size > 0 ? { hosts: [...hosts], only } : null;
}
