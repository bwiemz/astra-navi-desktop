/**
 * The A2A policy check takes the punctuation off the end of a path a peer sends in time that
 * grows with the path. It used `replace(/(?:[.?!|@&#+$*:=^]+|(?:path|uri|url):)+$/i, "")`,
 * whose repetition inside a repetition tries every way of splitting a run of punctuation that
 * does not reach the end: the time doubled with each dot, so a path with forty dots in it from a
 * peer would have held her up for days. The exclusion checks had the same expression and were
 * moved to `stripTrailingRefPunctuation`; this keeps it out of src/ altogether.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { A2aPolicyEngine } from "../src/core/a2aPolicyEngine.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

const SRC = join(import.meta.dirname, "..", "src");
const NESTED = "(?:[.?!|@&#+$*:=^]+|(?:path|uri|url):)+$";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|mts)$/.test(entry.name) ? [path] : [];
  });
}

function engine(): A2aPolicyEngine {
  return new A2aPolicyEngine({
    home: "/home/someone",
    peers: { friend: { trustTier: "trusted", allowedSkills: ["notes.share"], maxSpendUsd: 0 } },
    rules: [
      { id: "share", effect: "allow", trustTiers: ["trusted"], skills: ["notes.share"] },
      { id: "no-finance", effect: "deny", denyPathGlobs: ["~/finance/**"] },
    ],
  });
}

describe("the A2A policy check on a path from a peer", () => {
  it("takes the punctuation off its end in time that grows with the path", () => {
    const policy = engine();
    const growth = measureGrowth(
      "A2A path with a run of dots",
      (n) => `/home/someone/notes${".".repeat(n)}x`,
      (path) =>
        policy.evaluate({
          peerId: "friend",
          skillId: "notes.share",
          sourcePaths: [path],
          payload: { note: path },
        }),
      { small: 8, large: 16 },
    );
    expect(superLinear([growth])).toEqual([]);
  });

  it("still finds a private path behind trailing punctuation", () => {
    const decision = engine().evaluate({
      peerId: "friend",
      skillId: "notes.share",
      sourcePaths: ["~/finance/tax.csv?!.."],
      payload: { note: "hello" },
    });
    expect(decision.allowed).toBe(false);
  });

  it("is never written with that expression anywhere in src/", () => {
    // Code only: a comment may name the expression it replaced.
    const found = sourceFiles(SRC)
      .filter((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .some((line) => line.includes(NESTED) && !/^\s*(?:\*|\/\/)/.test(line)),
      )
      .map((file) => relative(SRC, file));
    expect(found).toEqual([]);
  });
});
