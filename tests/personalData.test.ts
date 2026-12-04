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
