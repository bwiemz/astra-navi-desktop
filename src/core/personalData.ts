/**
 * Personal numbers and spoken secrets taken out of text before it goes to an
 * off-machine model (`scrubTextForCloud`): payment card numbers, US Social Security
 * numbers, IBANs, and the value in "my password is …", "my PIN is …" and the like.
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

/** 13 to 19 digits, optionally in groups split by single spaces or dashes. */
const CARD_NUMBER_RE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
const SSN_RE = /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/g;
const LABELLED_SSN_RE =
  /\b((?:ssn|social security(?:\s+(?:number|no\.?|#))?)\s*(?:is|:|=|#)?\s*)(\d{3})[- ]?(\d{2})[- ]?(\d{4})(?!\d)/gi;
const IBAN_RE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/gi;
/**
 * "is", "was", "is:", ":", "=": what stands between a secret's name and its value. Written
 * so no two `\s*` meet, which would backtrack without end over a long run of spaces.
 */
const SECRET_SEPARATOR = String.raw`\s*(?:(?:is|was)(?:\s*[:=])?|[:=])\s*`;
/** The same, or nothing at all ("PIN 4821"). */
const OPTIONAL_SECRET_SEPARATOR = String.raw`\s*(?:(?:is|was)(?:\s*[:=])?\s*|[:=]\s*)?`;
/** "my password is X", "passcode: X", "pwd = X": one word, or a quoted run. */
const PASSWORD_VALUE_RE = new RegExp(
  String.raw`\b(pass(?:word|code)s?|pwd)(${SECRET_SEPARATOR})("[^"\n]{1,128}"|'[^'\n]{1,128}'|[^\s"',;]*[^\s"',;.!?])`,
  "gi",
);
/** "the passphrase is …", "seed phrase: …": the rest of the sentence. */
const PASSPHRASE_VALUE_RE = new RegExp(
  String.raw`\b((?:pass|seed|recovery)\s?phrase)(${SECRET_SEPARATOR})("[^"\n]{1,256}"|'[^'\n]{1,256}'|[^.;!?\n]{1,256})`,
  "gi",
);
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
 * The card number in a run of digit groups. A CVV, an expiry or a reference written
 * next to the card joins the run, so when the whole run fails Luhn every stretch of whole
 * groups 13 to 19 digits long is tried, the longest first.
 */
function scrubCardRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)];
  const digits = run.replace(/[ -]/g, "");
  if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return "[card-number]";
  let best: { start: number; end: number; length: number } | null = null;
  for (let first = 0; first < groups.length; first += 1) {
    let joined = "";
    for (let last = first; last < groups.length; last += 1) {
      joined += groups[last]?.[0] ?? "";
      if (joined.length > 19) break;
      if (joined.length < 13 || !passesLuhn(joined)) continue;
      if (best && best.length >= joined.length) continue;
      const startGroup = groups[first];
      const endGroup = groups[last];
      if (startGroup?.index === undefined || endGroup?.index === undefined) continue;
      best = {
        start: startGroup.index,
        end: endGroup.index + endGroup[0].length,
        length: joined.length,
      };
    }
  }
  if (!best || (best.start === 0 && best.end === run.length)) return run;
  return `${run.slice(0, best.start)}[card-number]${run.slice(best.end)}`;
}

export function scrubPersonalDataForCloud(text: string): string {
  return text
    .replace(PASSPHRASE_VALUE_RE, (_all, key: string, sep: string) => `${key}${sep}[hidden]`)
    .replace(PASSWORD_VALUE_RE, (_all, key: string, sep: string) => `${key}${sep}[hidden]`)
    .replace(PIN_VALUE_RE, (_all, key: string, sep: string) => `${key}${sep}[hidden]`)
    .replace(LABELLED_SSN_RE, (all, label: string, area: string, group: string, serial: string) =>
      isIssuableSsn(area, group, serial) ? `${label}[ssn]` : all,
    )
    .replace(SSN_RE, (all, area: string, group: string, serial: string) =>
      isIssuableSsn(area, group, serial) ? "[ssn]" : all,
    )
    .replace(IBAN_RE, scrubIbanMatch)
    .replace(CARD_NUMBER_RE, scrubCardRun);
}
