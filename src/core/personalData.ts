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
/** "my password is X", "passcode: X", "pwd = X": one word, or a quoted run. */
const PASSWORD_VALUE_RE =
  /\b(pass(?:word|code)s?|pwd)(\s*(?:is|was|=|:)\s*)("[^"\n]{1,128}"|'[^'\n]{1,128}'|[^\s"',;]*[^\s"',;.!?])/gi;
/** "the passphrase is …", "seed phrase: …": the rest of the sentence. */
const PASSPHRASE_VALUE_RE =
  /\b((?:pass|seed|recovery)\s?phrase)(\s*(?:is|was|=|:)\s*)("[^"\n]{1,256}"|'[^'\n]{1,256}'|[^.;!?\n]{1,256})/gi;
/** "my PIN is 4821", "PIN: 4821", "pin code 4821": digits only, so "pin the tab" stays. */
const PIN_VALUE_RE = /\b(pin(?:\s*(?:code|number))?)(\s*(?:is|was|=|:)?\s*)(\d{3,12})(?!\d)/gi;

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
    .replace(IBAN_RE, (all) => (passesIbanChecksum(all.replace(/ /g, "")) ? "[iban]" : all))
    .replace(CARD_NUMBER_RE, (all) => {
      const digits = all.replace(/[ -]/g, "");
      return digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)
        ? "[card-number]"
        : all;
    });
}
