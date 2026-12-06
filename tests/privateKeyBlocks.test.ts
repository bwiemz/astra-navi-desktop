import { describe, expect, it } from "vitest";
import { sanitizeOutboundPayload } from "../src/core/crossDevice.ts";
import { scrubTextForCloud } from "../src/core/hybridPipeline.ts";
import { scrubSecretsForSync } from "../src/core/peerSync.ts";
import { hidePrivateKeyBlocks, withoutSecrets } from "../src/core/secrets.ts";
import { redactSupportText, scrubCredentialTokens } from "../src/core/supportBundle.ts";

/**
 * Private keys are found in one pass now (`findPrivateKeyBlocks`), no longer with a pattern
 * that looked for an end line from every header. Whatever the old patterns hid must still be
 * hidden, in every layout a key comes in: each key line below carries its own token, and a
 * token the old patterns covered must be gone from what every scrubber gives. A key with no
 * end line is hidden from its header to the end of the text.
 */

// The patterns as they were, for comparison only.
const OLD_BLOCK_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]*?-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
const OLD_HEADER_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
/** The key-lines pattern of the first version of `hidePrivateKeyBlocks`, after a header with no end. */
const FIRST_KEY_LINES =
  /(?:[ \t]*\r?\n(?:[A-Za-z0-9+/=]{1,256}|[A-Za-z][\w-]{0,40}:[^\n]{0,256})?)*/y;

/** The characters the old patterns hid. */
function oldHidden(text: string): boolean[] {
  const hidden = Array.from({ length: text.length }, () => false);
  const mark = (start: number, end: number): void => {
    for (let at = start; at < end; at += 1) hidden[at] = true;
  };
  for (const found of text.matchAll(OLD_BLOCK_RE)) mark(found.index, found.index + found[0].length);
  for (const found of text.matchAll(OLD_HEADER_RE)) {
    const end = found.index + found[0].length;
    mark(found.index, end);
    // What the first version of `hidePrivateKeyBlocks` took after a header with no end line.
    if (!/-----END [A-Z0-9 -]{0,40}PRIVATE KEY/.test(text.slice(end))) {
      FIRST_KEY_LINES.lastIndex = end;
      FIRST_KEY_LINES.exec(text);
      mark(end, FIRST_KEY_LINES.lastIndex);
    }
  }
  return hidden;
}

const KINDS = [
  "RSA PRIVATE KEY",
  "EC PRIVATE KEY",
  "DSA PRIVATE KEY",
  "OPENSSH PRIVATE KEY",
  "PRIVATE KEY",
  "ENCRYPTED PRIVATE KEY",
  "PGP PRIVATE KEY BLOCK",
] as const;

interface Layout {
  text: string;
  /** The token on each key line, in order. */
  tokens: string[];
  /** Whether the key has an end line. */
  closed: boolean;
}

/** Every combination of the ways a key is written, each with its own tokens. */
function layouts(): Layout[] {
  const out: Layout[] = [];
  let serial = 0;
  for (const kind of KINDS) {
    for (const eol of ["\n", "\r\n"]) {
      for (const headerTrail of ["", "  ", "\t"]) {
        for (const blankAfterHeader of [false, true]) {
          for (const fields of ["none", "fields", "fields+blank"] as const) {
            for (const lineTrail of ["", " "]) {
              for (const ending of ["end", "end+trail", "none", "cut"] as const) {
                serial += 1;
                const tokens = [0, 1, 2].map((line) => `QkVHSU4tok${serial}x${line}AbCdEf0123`);
                const lines = [`-----BEGIN ${kind}-----${headerTrail}`];
                if (blankAfterHeader) lines.push("");
                if (fields !== "none") {
                  lines.push("Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D");
                  if (fields === "fields+blank") lines.push("");
                }
                lines.push(...tokens.map((token) => `${token}${lineTrail}`));
                if (ending === "end") lines.push(`-----END ${kind}-----`);
                if (ending === "end+trail") lines.push(`-----END ${kind}-----  `);
                if (ending === "cut") lines[lines.length - 1] = tokens[2]?.slice(0, 12) ?? "";
                out.push({
                  text: `before the key${eol}${lines.join(eol)}${eol}${eol}after the key, ordinary words`,
                  tokens: ending === "cut" ? [tokens[0] ?? "", tokens[1] ?? ""] : tokens,
                  closed: ending === "end" || ending === "end+trail",
                });
              }
            }
          }
        }
      }
    }
  }
  return out;
}

const SCRUBBERS: Readonly<Record<string, (text: string) => string>> = {
  hidePrivateKeyBlocks: (text) => hidePrivateKeyBlocks(text),
  withoutSecrets,
  scrubTextForCloud: (text) => scrubTextForCloud(text, new Map(), "/home/scrub-test-owner"),
  scrubCredentialTokens,
  scrubSecretsForSync,
  sanitizeOutboundPayload: (text) => sanitizeOutboundPayload({ text }).text,
  redactSupportText: (text) => redactSupportText(text).text,
};

describe("private key blocks", () => {
  const all = layouts();

  it.each(Object.keys(SCRUBBERS))(
    "%s hides every key line the old patterns hid, in every layout",
    (name) => {
      const scrub = SCRUBBERS[name];
      if (!scrub) throw new Error(`no scrubber ${name}`);
      const missed: string[] = [];
      for (const { text, tokens } of all) {
        const hidden = oldHidden(text);
        const scrubbed = scrub(text);
        for (const token of tokens) {
          const at = text.indexOf(token);
          const wasHidden = hidden.slice(at, at + token.length).every(Boolean);
          if (wasHidden && scrubbed.includes(token)) missed.push(JSON.stringify(text));
        }
      }
      expect(missed.slice(0, 3), `${missed.length} key lines left`).toEqual([]);
    },
  );

  it.each(Object.keys(SCRUBBERS))(
    "%s hides a key with no end line from its header to the end of the text",
    (name) => {
      const scrub = SCRUBBERS[name];
      if (!scrub) throw new Error(`no scrubber ${name}`);
      for (const { text, tokens, closed } of all) {
        if (closed) continue;
        const scrubbed = scrub(text);
        for (const token of tokens) expect(scrubbed, JSON.stringify(text)).not.toContain(token);
        expect(scrubbed).not.toContain("after the key");
        expect(scrubbed).toMatch(/^before the key/);
      }
    },
  );

  it("keeps the words after a key that has an end line", () => {
    for (const { text, tokens, closed } of all) {
      if (!closed) continue;
      const scrubbed = withoutSecrets(text);
      for (const token of tokens) expect(scrubbed, JSON.stringify(text)).not.toContain(token);
      expect(scrubbed).toContain("after the key, ordinary words");
    }
  });

  it("ends a key written on one line at its own end line", () => {
    // Upper-case letters and digits: the header pattern can run on into the end line.
    const text = "-----BEGIN PRIVATE KEY-----MIIESECRETAAA1-----END PRIVATE KEY-----\nthe rest";
    for (const scrub of Object.values(SCRUBBERS)) {
      const scrubbed = scrub(text);
      expect(scrubbed).not.toContain("MIIESECRETAAA1");
      expect(scrubbed).toContain("the rest");
    }
  });

  it.each([
    [
      "trailing spaces on the header line",
      "-----BEGIN RSA PRIVATE KEY-----   \nMIIEsecretAAA1\nMIIEsecretBBB2",
    ],
    [
      "fields with no blank line after them",
      "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\nMIIEsecretAAA1\nMIIEsecretBBB2",
    ],
    [
      "a blank line right after the header",
      "-----BEGIN RSA PRIVATE KEY-----\n\nMIIEsecretAAA1\nMIIEsecretBBB2",
    ],
  ])("hides a key cut off before its end with %s", (_what, text) => {
    for (const scrub of Object.values(SCRUBBERS)) {
      const scrubbed = scrub(text);
      expect(scrubbed).not.toContain("MIIEsecretAAA1");
      expect(scrubbed).not.toContain("MIIEsecretBBB2");
    }
  });
});
