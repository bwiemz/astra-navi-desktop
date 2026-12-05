/**
 * A link whose name holds a space, leading into a private or excluded folder, is followed
 * wherever its path turns up: given as a path, or written in text. Only a network path is
 * never looked up (see tests/networkPathNotLookedUp.test.ts); every local name is, spaces or
 * not, so a link in it cannot carry a private place past the checks. A text guess that may
 * be several paths (each run of words) is refused when any one of them leads somewhere
 * private.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  extractMemoryPathRefs,
  findExclusionPolicyViolation,
} from "../src/core/exclusionPolicy.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { LocalApiServer } from "../src/core/localApiServer.ts";

let root = "";
let home = "";
let workspace = "";
let excludedFile = "";
let lockedFile = "";

/** A folder link: a junction on Windows, which needs no special right there. */
function linkFolder(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "astra-link-space-"));
  home = join(root, "home");
  workspace = join(root, "ws");
  mkdirSync(join(home, "private"), { recursive: true });
  mkdirSync(join(home, "finance"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(home, "private", "plan.txt"), "plan");
  writeFileSync(join(home, "finance", "2026.csv"), "income");
  linkFolder(join(home, "private"), join(workspace, "My Link"));
  linkFolder(join(home, "finance"), join(workspace, "Tax Link"));
  excludedFile = join(workspace, "My Link", "plan.txt");
  lockedFile = join(workspace, "Tax Link", "2026.csv");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const buckets = () => ({
  paths: new Set<string>(),
  urls: new Set<string>(),
  apps: new Set<string>(),
  titles: new Set<string>(),
  dataKinds: new Set<string>(),
});

describe("a link with a space in its name, into an excluded folder", () => {
  const policy = (): ExclusionPolicy =>
    new ExclusionPolicy({ home, workspace, paths: [join(home, "private", "**")] });

  it("is excluded when given as a path", () => {
    expect(policy().isExcluded({ path: excludedFile })).toBe(true);
    expect(policy().isMemoryExcluded({ tags: [`path:${excludedFile}`] })).toBe(true);
    expect(policy().isEpisodeExcluded({ context: { fileUri: excludedFile } })).toBe(true);
    const fromFields = buckets();
    collectOffMachinePrivacySignals([{ path: excludedFile }], fromFields, policy());
    expect(findExclusionPolicyViolation(fromFields, policy())).not.toBeNull();
  });

  it("is excluded when written in text", () => {
    const text = `See ${excludedFile} before the meeting`;
    expect(policy().isMemoryExcluded({ text, sourceExcerpt: text })).toBe(true);
    expect(policy().isEpisodeExcluded({ summary: text })).toBe(true);
    const fromText = buckets();
    collectOffMachinePrivacySignals([text], fromText, policy());
    expect(findExclusionPolicyViolation(fromText, policy())).not.toBeNull();
  });
});

describe("a link with a space in its name, into a folder locked to this computer", () => {
  it("keeps what names it here, given as a path or written in text", async () => {
    const routing = new DataRoutingPolicy({ home, workspace });
    const asked = { targetProvider: "openai", targetLocality: "remote-internet" } as const;
    expect((await routing.evaluateAsync({ paths: [lockedFile], ...asked })).allowed).toBe(false);
    const fromText = buckets();
    collectOffMachinePrivacySignals([`Read ${lockedFile} and sum it up`], fromText, null);
    const decision = await routing.evaluateAsync({ paths: [...fromText.paths], ...asked });
    expect(decision.allowed).toBe(false);
    expect(routing.evaluate({ paths: [...fromText.paths], ...asked }).allowed).toBe(false);
  });
});

describe("a link with a space in its name, into one of her private folders", () => {
  it("keeps a memory naming it out of what the local API hands out", () => {
    const api = new LocalApiServer({ bearerToken: "link-space-test-token" });
    const refAllowed = (
      api as unknown as {
        isEpisodeRefAllowed(ref: string, isUrlField: boolean, ctx: unknown): boolean;
      }
    ).isEpisodeRefAllowed.bind(api);
    const ctx = { workspace, home, privateDirs: [join(home, "private")] };
    expect(refAllowed(excludedFile, false, ctx)).toBe(false);
    const refs = extractMemoryPathRefs({ sourceExcerpt: `Notes in ${excludedFile} for later` });
    expect(refs.length).toBeGreaterThan(0);
    // Each run of words is a guess at the name; the one that leads somewhere private decides.
    expect(refs.every(({ ref, isUrlField }) => refAllowed(ref, isUrlField, ctx))).toBe(false);
  });
});
