/**
 * Personal numbers and spoken secrets taken out of text before it goes to an
 * off-machine model (`scrubTextForCloud`): payment card numbers, US Social Security
 * numbers, IBANs, telephone numbers, and the value in "my password is …", "my PIN is …" and
 * the like. `scrubHomePaths` takes the user's name out of home folders' paths.
 *
 * Card numbers and IBANs carry a checksum, and only numbers that pass it are taken
 * out, so an order number or a reference that merely looks like one is left alone.
 */

/** The Luhn check every payment card number passes. */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** The ISO 13616 mod-97 check every IBAN passes. `compact` has no spaces. */
export function passesIbanChecksum(compact: string): boolean {
  const upper = compact.toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(upper)) return false;
  const rearranged = `${upper.slice(4)}${upper.slice(0, 4)}`;
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    // Letters count as two digits: A is 10, Z is 35.
    const value = code >= 65 ? String(code - 55) : ch;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

/** Area 000, 666 and 900-999, group 00 and serial 0000 are never issued. */
function isIssuableSsn(area: string, group: string, serial: string): boolean {
  return (
    area !== "000" &&
    area !== "666" &&
    area.charAt(0) !== "9" &&
    group !== "00" &&
    serial !== "0000"
  );
}

/**
 * A run of digit groups split by single spaces or dashes, however long: a card number is
 * looked for anywhere in it, so a number written before or after the card, or a hyphen
 * next to it ("ref-4111…", "…1111-exp"), does not hide it.
 */
const DIGIT_RUN_RE = /\d+(?:[ -]\d+)*/g;
/**
 * 123-45-6789, 123 45 6789, 123.45.6789: one separator throughout, and no digit group
 * joined on either side, so part of a longer number (a card, a version) is not taken for one.
 */
const SSN_RE = /(?<![\w.-]|\d[ .-])(\d{3})([ .-])(\d{2})\2(\d{4})(?!\w|[ .-]\d)/g;
/** Written so no two `\s*` meet, which would backtrack without end over a long run of spaces. */
const LABELLED_SSN_RE =
  /\b((?:ssn|social security(?:\s+(?:number|no\.?|#))?)\s*(?:(?:is|:|=|#)\s*)?)(\d{3})[-. ]?(\d{2})[-. ]?(\d{4})(?!\d)/gi;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/gi;
/**
 * "is", "was", "is:", ":", "=": what stands between a secret's name and its value. Written
 * so no two `\s*` meet, which would backtrack without end over a long run of spaces.
 */
const SECRET_SEPARATOR = String.raw`\s*(?:(?:is|was)(?:\s*[:=])?|[:=])\s*`;
/** The same, or nothing at all ("PIN 4821"). */
const OPTIONAL_SECRET_SEPARATOR = String.raw`\s*(?:(?:is|was)(?:\s*[:=])?\s*|[:=]\s*)?`;
/** One word of a secret: it may hold "." or "!" but does not end with them. */
const SECRET_WORD = String.raw`[^\s"',;]*[^\s"',;.!?]`;
/**
 * "my password is X", "passcode: X", "pwd = X", "the password for the wifi is X": a quoted
 * run, or every word to the end of the clause ("correct horse battery staple").
 */
const PASSWORD_VALUE_RE = new RegExp(
  String.raw`\b(pass(?:word|code)s?|pwd)((?:\s+(?:for|of|to|on|at)(?:\s+[\w.'@-]+){1,4}?)?${SECRET_SEPARATOR})("[^"\n]{1,128}"|'[^'\n]{1,128}'|${SECRET_WORD}(?:[ \t]+${SECRET_WORD}){0,15})`,
  "gi",
);
/** "the passphrase is …", "seed phrase: …": the rest of the sentence. */
const PASSPHRASE_VALUE_RE = new RegExp(
  String.raw`\b((?:pass|seed|recovery)\s?phrase)(${SECRET_SEPARATOR})("[^"\n]{1,256}"|'[^'\n]{1,256}'|[^.;!?\n]{1,256})`,
  "gi",
);
/** Neither a letter, digit, dot, plus, hyphen nor slash before it: not inside a longer token. */
const PHONE_START = String.raw`(?<![\w.+/-])`;
/** Nor any of those after it, nor a separator and a digit: it is not cut out of a longer number. */
const PHONE_END = String.raw`(?![\w/]|[ .-]\d)`;
/**
 * Telephone numbers in the forms people write them, each with separators where a bare digit
 * run (an id, a time in epoch seconds) has none:
 * - international: +14155552671, +1 (415) 555-2671, +44 20 7946 0958 (7 to 15 digits);
 * - North American: (415) 555-2671, 415-555-2671, 415.555.2671, 415 555 2671, 1-800-555-0199;
 * - with a trunk 0: 020 7946 0958, 07700 900123, 030 12345678, 01 23 45 67 89;
 * - any number of 7 to 15 digits after a label: "phone: 4155552671", "mobile is 07700900123".
 * Each part takes a fixed or bounded count of digits, so nothing backtracks far.
 */
const PHONE_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<![\w+])\+\d(?:[ .-]?[()]?[ ]?\d){6,14}(?!\d)`, "g"),
  new RegExp(
    String.raw`${PHONE_START}(?:1[ .-])?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}${PHONE_END}`,
    "g",
  ),
  new RegExp(String.raw`${PHONE_START}0\d{2,4}[ -]\d{3,4}[ -]?\d{3,4}${PHONE_END}`, "g"),
  new RegExp(String.raw`${PHONE_START}0\d(?:[ .-]\d{2}){4}${PHONE_END}`, "g"),
];
/** Its separator written so no two `[ \t]*` meet (see `SECRET_SEPARATOR`). */
const LABELLED_PHONE_RE =
  /\b((?:tele)?phone|tel|mobile|cell(?:phone)?|fax|whatsapp)\b([ \t]*(?:(?:number|no\.?|#)[ \t]*)?(?:is[ \t]*)?(?:[:=][ \t]*)?)(\+?\d[\d ().-]{5,20}\d)(?!\d)/gi;

/** How many digits `text` has. */
function digitCount(text: string): number {
  let count = 0;
  for (const ch of text) if (ch >= "0" && ch <= "9") count += 1;
  return count;
}

/** Telephone numbers replaced with `[phone]`. */
function scrubPhoneNumbers(text: string): string {
  let out = text.replace(LABELLED_PHONE_RE, (all, label: string, sep: string, number: string) =>
    digitCount(number) >= 7 && digitCount(number) <= 15 ? `${label}${sep}[phone]` : all,
  );
  for (const re of PHONE_RES) {
    out = out.replace(re, (all) => {
      const digits = digitCount(all);
      return digits >= 7 && digits <= 15 ? "[phone]" : all;
    });
  }
  return out;
}

/** What a user name in a home path may hold: anything but a separator, space or quote. */
const HOME_NAME = String.raw`[^\s/\\"'<>|:;,()[\]{}*?]*[^\s/\\"'<>|:;,()[\]{}*?.]`;
/**
 * Home folders, with the name in them: `~/…`, `~alice/…`, `/home/alice`, `/var/home/alice`,
 * `/Users/alice`, `/mnt/c/Users/Alice`, `C:\Users\Alice` (also with `/` or JSON's `\\`).
 * Each becomes `[HOME]`, and the path after it is kept.
 */
const HOME_PATH_RES: readonly RegExp[] = [
  /(?<![\w~/\\.-])~(?:[A-Za-z_][\w.-]{0,31})?(?=[/\\])/g,
  new RegExp(String.raw`(?<![\w.~-])(?:/var)?/home/${HOME_NAME}`, "g"),
  new RegExp(String.raw`(?<![\w.~-])(?:/mnt)?(?:/[A-Za-z])?/Users/${HOME_NAME}`, "g"),
  new RegExp(String.raw`\b[A-Za-z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/)${HOME_NAME}`, "gi"),
];

/** Home folders, the user's name with them, replaced with `[HOME]`; the rest of each path is kept. */
export function scrubHomePaths(text: string): string {
  let out = text;
  for (const re of HOME_PATH_RES) out = out.replace(re, "[HOME]");
  return out;
}

/** "my PIN is 4821", "PIN: 4821", "pin code 4821": digits only, so "pin the tab" stays. */
const PIN_VALUE_RE = new RegExp(
  String.raw`\b(pin(?:\s*(?:code|number))?)(${OPTIONAL_SECRET_SEPARATOR})(\d{3,12})(?!\d)`,
  "gi",
);

/**
 * The IBAN in what `IBAN_RE` matched. The pattern can run on into a short word or number
 * written after it ("BE68 5390 0754 7034 for"), so a match that fails the checksum is cut
 * back a group at a time until a prefix passes.
 */
function scrubIbanMatch(match: string): string {
  for (let end = match.length; end >= 15; end -= 1) {
    if (end < match.length && match.charAt(end) !== " ") continue;
    if (passesIbanChecksum(match.slice(0, end).replace(/ /g, ""))) {
      return `[iban]${match.slice(end)}`;
    }
  }
  return match;
}

/**
 * Every card number in a run of digit groups. Any stretch of whole groups 13 to 19 digits
 * long that passes Luhn is taken out, and stretches that overlap are taken out together:
 * a CVV, an expiry or another number beside the card cannot then leave part of it showing.
 * About one stretch in ten passes Luhn by chance, so a long id (an epoch in milliseconds)
 * is sometimes taken out too; for text bound off this machine that is the better mistake.
 * Linear: a stretch spans at most 19 groups.
 */
function scrubCardRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)];
  const covered: { start: number; end: number }[] = [];
  for (let first = 0; first < groups.length; first += 1) {
    let joined = "";
    for (let last = first; last < groups.length; last += 1) {
      joined += groups[last]?.[0] ?? "";
      if (joined.length > 19) break;
      if (joined.length < 13 || !passesLuhn(joined)) continue;
      const startGroup = groups[first];
      const endGroup = groups[last];
      if (startGroup?.index === undefined || endGroup?.index === undefined) continue;
      const start = startGroup.index;
      const end = endGroup.index + endGroup[0].length;
      const previous = covered.at(-1);
      // Stretches are found in order of where they start, so one can only overlap the last.
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
      else covered.push({ start, end });
    }
  }
  if (covered.length === 0) return run;
  let out = "";
  let at = 0;
  for (const { start, end } of covered) {
    out += `${run.slice(at, start)}[card-number]`;
    at = end;
  }
  return `${out}${run.slice(at)}`;
}

export function scrubPersonalDataForCloud(text: string): string {
  const withoutNumbers = text
    .replace(PASSPHRASE_VALUE_RE, (_all, key: string, sep: string) => `${key}${sep}[hidden]`)
    .replace(PASSWORD_VALUE_RE, (all, key: string, sep: string, value: string) =>
      // `PWD=/home/…` is the shell's working folder, not a password.
      /^pwd$/i.test(key) && /^["']?[/~]/.test(value) ? all : `${key}${sep}[hidden]`,
    )
    .replace(PIN_VALUE_RE, (_all, key: string, sep: string) => `${key}${sep}[hidden]`)
    .replace(LABELLED_SSN_RE, (all, label: string, area: string, group: string, serial: string) =>
      isIssuableSsn(area, group, serial) ? `${label}[ssn]` : all,
    )
    .replace(SSN_RE, (all, area: string, _sep: string, group: string, serial: string) =>
      isIssuableSsn(area, group, serial) ? "[ssn]" : all,
    )
    .replace(IBAN_RE, scrubIbanMatch)
    .replace(DIGIT_RUN_RE, scrubCardRun);
  // Last: a card number or an IBAN is taken out as one before any part of it looks like a phone.
  return scrubPhoneNumbers(withoutNumbers);
}
