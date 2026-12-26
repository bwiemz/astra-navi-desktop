import { BANK_PAGE_DOMAINS, isBankPageHost } from "./bankingSites.ts";
import { extractHostnameFromUrlLike, isFileName } from "./privacyDefaults.ts";

/**
 * Whether an address read from a picture may be that of a bank with a letter misread. No reader of
 * text gets every letter of a toolbar right: `ccb.com` comes out as `cch.com`. Such an address tells
 * neither a bank nor another site for certain.
 */

/** Letters a reader takes for each other: any two of a group. */
const ALIKE = ["1ijlkf", "1ift7", "0oq", "9gq", "8bh", "368b", "hn", "5s", "2z", "uvy"];

/** More of them, only for names of four letters and more: the short ones lie too close together. */
const ALIKE_IN_LONGER = ["ce", "co", "cg", "mn", "lt", "bp"];

/** Names this long have no real neighbours, so any one letter wrong or missing counts. */
const LONG_NAME = 8;

/** What a cursor or a line beside a letter is read as. */
const THIN_LETTER_RE = /[ijl1tf]/;

/** Endings that do not exist, and what they were. The last letter is misread most of all. */
const MISREAD_ENDINGS: Readonly<Record<string, string>> = {
  con: "com",
  cor: "com",
  corn: "com",
  cnm: "com",
  c0m: "com",
  eom: "com",
  nel: "net",
  nef: "net",
  orq: "org",
};

/** The reload button and the mark of a secure page, read as a letter that sticks to the address. */
const STUCK_ICON_RE = /^[cegoqs028]/;

/** What icons, the line beside them and a cursor are read as at the start of an address. */
const MADE_UP_LETTER_RE = /^[acegiloqs01238]/;

/** What stands before a bank's name most, in case the dot after it was not seen: "wwwtd.com". */
const STUCK_LABEL_RE = /^(?:www|mijn|meine|online|secure|login|app|my|mobile|web|ebanking|banking)/;

/** What the slash after the ending is read as: "n26.com/a" gives "n26.comfa". */
const SLASH_ALIKE = new Set("fijlt17");

/** `host` up to each letter of its last label that may have been the slash after a shorter one. */
function cutAtSlash(host: string): string[] {
  const shortest = host.lastIndexOf(".") + 3;
  return [...host].flatMap((letter, i) =>
    i >= shortest && i < host.length - 1 && SLASH_ALIKE.has(letter) ? [host.slice(0, i)] : [],
  );
}

function pairsOf(groups: readonly string[]): ReadonlySet<string> {
  return new Set(
    groups.flatMap((group) => [...group].flatMap((a) => [...group].map((b) => a + b))),
  );
}
const PAIRS = pairsOf(ALIKE);
const PAIRS_IN_LONGER = pairsOf([...ALIKE, ...ALIKE_IN_LONGER]);

/** How two names differ: how far they are alike, and what is left of each between that and their ends. */
function differenceOf(a: string, b: string): [number, string, string] {
  let start = 0;
  while (start < a.length && a[start] === b[start]) start += 1;
  let end = 0;
  const most = Math.min(a.length, b.length) - start;
  while (end < most && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return [start, a.slice(start, a.length - end), b.slice(start, b.length - end)];
}

/** Whether `read` may have made its letter at `at` up: a thin mark, or one it took twice. */
function isMadeUp(read: string, at: number): boolean {
  const letter = read.charAt(at);
  return (
    THIN_LETTER_RE.test(letter) ||
    [read.charAt(at - 1), read.charAt(at + 1)].some(
      (next) => next === letter || PAIRS_IN_LONGER.has(letter + next),
    )
  );
}

function isOneMisreadingApart(read: string, bank: string, surelyMisread: boolean): boolean {
  if (read === bank || Math.abs(read.length - bank.length) > 1) return false;
  const [at, was, is] = differenceOf(read, bank);
  if (was.length > 1 || is.length > 1) return false;
  if (was === "." || is === ".") return true;
  const nameLength = bank.indexOf(".");
  if (nameLength >= LONG_NAME) return is.length === 1 || isMadeUp(read, at);
  if (was.length !== 1 || is.length !== 1) return false;
  return surelyMisread || (nameLength >= 4 ? PAIRS_IN_LONGER : PAIRS).has(was + is);
}

/** The banks' sites by the length of their names. */
const BANKS_BY_LENGTH: ReadonlyMap<number, readonly string[]> = new Map(
  [...new Set([...BANK_PAGE_DOMAINS].map(({ length }) => length))].map((length) => [
    length,
    [...BANK_PAGE_DOMAINS].filter((bank) => bank.length === length),
  ]),
);

const UNDOTTED_BANKS: ReadonlySet<string> = new Set(
  [...BANK_PAGE_DOMAINS].map((domain) => domain.replaceAll(".", "")),
);

/**
 * Whether `word`, in the place of an address, is a bank's with dots of its name not seen:
 * "paypalcom/a", "login.paypalcom".
 */
export function isBankPageWithoutDots(word: string): boolean {
  const host = /^(?:https?:\/\/)?([^/?#:]*)/i.exec(word)?.[1]?.toLowerCase() ?? "";
  const labels = host.split(".");
  return labels.some((_, i) => {
    const name = labels.slice(i);
    if (BANK_PAGE_DOMAINS.has(name.join("."))) return false;
    const read = name.join("");
    return UNDOTTED_BANKS.has(read) || UNDOTTED_BANKS.has(read.replace(STUCK_LABEL_RE, ""));
  });
}

/** Whether `address`, as a reader made it out, is no bank's but one likely misreading away from one. */
export function mayBeMisreadBankPage(address: string): boolean {
  const read = extractHostnameFromUrlLike(address)?.toLowerCase();
  if (!read || isBankPageHost(read) || isFileName(read, address)) return false;
  const ending = read.slice(read.lastIndexOf(".") + 1);
  const meant = MISREAD_ENDINGS[ending];
  const host = meant ? read.slice(0, -ending.length) + meant : read;
  const variants = [
    host,
    host.replaceAll("rn", "m"),
    host.replaceAll("vv", "w"),
    host.replace(STUCK_ICON_RE, ""),
    host.replace(STUCK_LABEL_RE, ""),
    ...cutAtSlash(host),
  ];
  if (variants.some((variant) => variant !== read && isBankPageHost(variant))) return true;
  const labels = host.split(".");
  const names = labels.map((_, i) => labels.slice(i).join(".")).filter((name) => name.includes("."));
  const isNearBank = (name: string): boolean =>
    [name.length - 1, name.length, name.length + 1].some((length) =>
      BANKS_BY_LENGTH.get(length)?.some((bank) =>
        isOneMisreadingApart(name, bank, meant !== undefined),
      ),
    );
  // "clientsexamplebank.com": the dot between the two was not seen.
  const isStuckToBank = (_: string, at: number): boolean => {
    const bank = host.slice(at);
    return bank.indexOf(".") >= LONG_NAME && host[at - 1] !== "." && BANK_PAGE_DOMAINS.has(bank);
  };
  return names.some(isNearBank) || host.split("").some(isStuckToBank);
}

const hostOf = (address: string): string =>
  (extractHostnameFromUrlLike(address) ?? address).toLowerCase();

/**
 * Whether `read` is what is left of `other`, a second reading of the same address, with its first
 * letter lost: `ing.com` beside `bing.com`. A letter goes missing at the edge of a text, but is not
 * made up there, unless it may be an icon: `cing.com` may well be `ing.com`.
 */
export function lacksFirstLetterOf(read: string, other: string): boolean {
  const more = hostOf(other);
  return !MADE_UP_LETTER_RE.test(more) && hostOf(read) === more.slice(1);
}
