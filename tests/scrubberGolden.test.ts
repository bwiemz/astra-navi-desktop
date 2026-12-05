import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sanitizeOutboundPayload } from "../src/core/crossDevice.ts";
import { detectMemoryPoisoning } from "../src/core/memory.ts";
import { sanitizeConnectorFragment } from "../src/core/memoryConnectors/quarantine.ts";
import { scrubSecretsForSync } from "../src/core/peerSync.ts";
import { sanitizeSkillFragment } from "../src/core/skillMdLoader.ts";
import { redactSupportText, scrubCredentialTokens } from "../src/core/supportBundle.ts";

/**
 * What each scrubber gives for ordinary input (complete private keys, addresses, URLs with
 * queries, secrets in assignments and JSON, role tags, prose), recorded before their patterns
 * were made linear (`tests/scrubberSpeed.test.ts`) and kept exactly since. The recording is
 * `tests/fixtures/scrubber-golden.json`.
 */

interface Golden {
  corpus: string[];
  out: Record<string, unknown[]>;
}

const golden = JSON.parse(
  readFileSync(new URL("./fixtures/scrubber-golden.json", import.meta.url), "utf8"),
) as Golden;

const SCRUBBERS: Readonly<Record<string, (text: string) => unknown>> = {
  redactSupportText: (text) => redactSupportText(text),
  redactSupportTextWithLiterals: (text) =>
    redactSupportText(text, ["nas", "Alice", "company.example"], ["k-998877"], ["hunter2"]),
  scrubCredentialTokens,
  scrubSecretsForSync,
  sanitizeOutboundPayload: (text) => sanitizeOutboundPayload({ text }),
  sanitizeConnectorFragment: (text) => sanitizeConnectorFragment(text, 100_000),
  sanitizeSkillFragment: (text) => sanitizeSkillFragment(text, 100_000),
  detectMemoryPoisoning: (text) => detectMemoryPoisoning(text).category,
};

describe("the scrubbers on ordinary input", () => {
  it.each(Object.keys(SCRUBBERS))("%s gives what it gave before", (name) => {
    const scrub = SCRUBBERS[name];
    if (!scrub) throw new Error(`no scrubber ${name}`);
    expect(golden.corpus.map((text) => scrub(text))).toEqual(golden.out[name]);
  });

  it("a peer sync payload loses a private key cut off before its end, with its key lines", () => {
    const cut =
      "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1b2C3d4E5f6\nq1W2e3R4t5Y6\n\nafter";
    expect(scrubSecretsForSync(cut)).toBe("before\n[redacted-key]\n\nafter");
  });
});
