import { describe, expect, it } from "vitest";
import {
  passesIbanChecksum,
  passesLuhn,
  scrubPersonalDataForCloud,
} from "../src/core/personalData.ts";
import { scrubTextForCloud } from "../src/core/hybridPipeline.ts";

describe("personal data scrubbed before the cloud", () => {
  it.each([
    ["Visa with spaces", "card 4111 1111 1111 1111 ok", "card [card-number] ok"],
    ["Mastercard with dashes", "card 5500-0000-0000-0004.", "card [card-number]."],
    ["Amex, 15 digits", "amex 378282246310005", "amex [card-number]"],
    ["SSN", "SSN 123-45-6789", "SSN [ssn]"],
    [
      "labelled SSN without dashes",
      "my social security number is 078051120",
      "my social security number is [ssn]",
    ],
    ["IBAN in groups", "IBAN GB82 WEST 1234 5698 7654 32.", "IBAN [iban]."],
    ["compact IBAN", "to DE89370400440532013000 today", "to [iban] today"],
    ["password", "My password is hunter2-Blue.", "My password is [hidden]."],
    ["quoted password", 'password: "a b c"', "password: [hidden]"],
    [
      "passphrase to the end of the sentence",
      "The passphrase is correct horse battery staple. Thanks",
      "The passphrase is [hidden]. Thanks",
    ],
    ["PIN", "my bank PIN is 9921", "my bank PIN is [hidden]"],
    ["PIN without a verb", "card PIN 4821 please", "card PIN [hidden] please"],
    // A short word or number written right after one must not hide it from the check.
    [
      "IBAN followed by a short word",
      "send it to BE68 5390 0754 7034 for the rent",
      "send it to [iban] for the rent",
    ],
    ["IBAN followed by a four-letter word", "BE68 5390 0754 7034 rent", "[iban] rent"],
    ["IBAN followed by a year", "NL91 ABNA 0417 1643 00 2024", "[iban] 2024"],
    ["card followed by its CVV", "card 4111 1111 1111 1111 123", "card [card-number] 123"],
    ["card after another number", "ref 12 4111 1111 1111 1111", "ref 12 [card-number]"],
    ["card followed by its expiry", "4111111111111111 1226", "[card-number] 1226"],
    ["password after 'is:'", "my password is: hunter2", "my password is: [hidden]"],
    ["PIN after 'is:'", "my PIN is: 4821", "my PIN is: [hidden]"],
    [
      "passphrase after 'is:'",
      "the passphrase is: correct horse battery. ok",
      "the passphrase is: [hidden]. ok",
    ],
    // A longer number before the card made the run too long to be looked at.
    ["card after a longer number", "ref 12345 4111 1111 1111 1111", "ref 12345 [card-number]"],
    // Hyphens next to it hid it.
    ["card after a hyphen", "ref-4111111111111111", "ref-[card-number]"],
    ["card before a hyphen", "4111111111111111-exp 12/27", "[card-number]-exp 12/27"],
    [
      "two cards in one run",
      "4111 1111 1111 1111 5500 0000 0000 0004",
      "[card-number] [card-number]",
    ],
    [
      "password of several words, to the end of the clause",
      "my password is correct horse battery staple",
      "my password is [hidden]",
    ],
    [
      "password named with what it is for",
      "the password for the wifi is Tr0ub4dor&3",
      "the password for the wifi is [hidden]",
    ],
    [
      "password, stopping at the end of its clause",
      "my password is hunter2, and my username is bob",
      "my password is [hidden], and my username is bob",
    ],
  ])("takes out a %s", (_what, input, expected) => {
    expect(scrubPersonalDataForCloud(input)).toBe(expected);
  });

  it.each([
    ["a long number that fails Luhn", "Order 1234567812345678 shipped"],
    ["an IBAN-shaped reference that fails the checksum", "ref GB00 WEST 1234 5698 7654 32"],
    ["a never-issued SSN", "id 000-12-3456 and 666-12-3456 and 900-12-3456"],
    ["a date and a time", "on 2026-12-04 at 10:42"],
    ["pin as a verb", "pin the tab and spin 1234 times"],
    ["a short PIN-like number", "pin 12"],
    ["a version number", "node 24.11.1 and build 20261204"],
  ])("leaves %s alone", (_what, input) => {
    expect(scrubPersonalDataForCloud(input)).toBe(input);
  });

  it("stays quick over long runs of spaces and digit groups", () => {
    const started = performance.now();
    scrubPersonalDataForCloud(`pin${" ".repeat(50_000)}x`);
    scrubPersonalDataForCloud(`my password is${" ".repeat(50_000)}`);
    scrubPersonalDataForCloud("1 ".repeat(20_000));
    scrubPersonalDataForCloud("1-".repeat(20_000));
    scrubPersonalDataForCloud("4".repeat(50_000));
    scrubPersonalDataForCloud(`my password is ${"a ".repeat(50_000)}`);
    scrubPersonalDataForCloud(`the password for${" the".repeat(20_000)}`);
    scrubPersonalDataForCloud("GB82 ".repeat(20_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("checks card numbers with Luhn and IBANs with mod 97", () => {
    expect(passesLuhn("4111111111111111")).toBe(true);
    expect(passesLuhn("4111111111111112")).toBe(false);
    expect(passesIbanChecksum("GB82WEST12345698765432")).toBe(true);
    expect(passesIbanChecksum("GB00WEST12345698765432")).toBe(false);
  });

  it("is part of scrubTextForCloud", () => {
    expect(scrubTextForCloud("card 4111 1111 1111 1111, pin is 1234", new Map(), "/home/t")).toBe(
      "card [card-number], pin is [hidden]",
    );
  });
});
