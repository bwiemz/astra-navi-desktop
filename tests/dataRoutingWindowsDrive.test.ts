/**
 * On Windows a path that starts with `\` (or `/`) and names no drive is on whatever drive is
 * current: `/Data/finance` is `D:\Data\finance` to a program started on D:. A routing rule
 * written that way, or `~/...` under a home given without its drive, was compared with
 * drive-qualified paths as text and never matched one, so a local-only lock let
 * `C:\Users\Alice\finance\tax.csv` go to a cloud model. On Windows such a rule now holds on
 * every drive: the safe way to be wrong for a lock. The platform is the policy's own option,
 * so these run the Windows rules on any system. The exclusion list (what she may not read or
 * pass on at all) had the same gap; its test needs Windows itself.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DataRoutingPolicy, type DataRoutingDecision } from "../src/core/dataRoutingPolicy.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";

const workspace = "C:/Users/Alice/workspace";

/** What the policy says of sending something that names `path` to a cloud model. */
function toCloud(policy: DataRoutingPolicy, path: string): DataRoutingDecision {
  return policy.evaluate({ paths: [path], targetLocality: "remote-internet" });
}

describe("a routing lock with no drive in it, on Windows", () => {
  it("holds for `~/finance/**` when the home was given without its drive", () => {
    const policy = new DataRoutingPolicy({ home: "/Users/Alice", workspace, platform: "win32" });
    for (const path of [
      "C:\\Users\\Alice\\finance\\tax.csv",
      "c:/users/alice/FINANCE/tax.csv",
      "D:\\Users\\Alice\\finance\\tax.csv",
      "/Users/Alice/finance/tax.csv",
    ]) {
      const decision = toCloud(policy, path);
      expect(decision.allowed, path).toBe(false);
      expect(decision.mode, path).toBe("local-only");
      expect(decision.matchedRuleId, path).toBe("default-finance-lock");
    }
  });

  it("holds for a rule the user wrote without a drive, on every drive", () => {
    const policy = new DataRoutingPolicy({
      home: "C:/Users/Alice",
      workspace,
      platform: "win32",
      rules: [{ id: "user-ledger", priority: 500, pathGlobs: ["/Ledger/**"], mode: "local-only" }],
    });
    for (const path of ["D:\\Ledger\\2026.xlsx", "C:/Ledger/sub/a.csv", "\\Ledger\\x"]) {
      expect(toCloud(policy, path).matchedRuleId, path).toBe("user-ledger");
    }
    // A folder of the same name elsewhere is not it.
    expect(toCloud(policy, "D:\\Old\\Ledger\\2026.xlsx").matchedRuleId).not.toBe("user-ledger");
  });

  it("still holds only on its own drive when the rule names one", () => {
    const policy = new DataRoutingPolicy({ home: "C:/Users/Alice", workspace, platform: "win32" });
    expect(toCloud(policy, "C:\\Users\\Alice\\finance\\tax.csv").mode).toBe("local-only");
    expect(toCloud(policy, "D:\\Users\\Alice\\finance\\tax.csv").matchedRuleId).not.toBe(
      "default-finance-lock",
    );
  });
});

const madeDirs: string[] = [];

afterEach(() => {
  for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The exclusion list names paths with the system's own path rules (to the POSIX ones a
// drive path is not absolute), so this one can only be run on Windows itself.
describe.runIf(process.platform === "win32")("an exclusion with no drive in it, on Windows", () => {
  it("holds on every drive", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "astranavi-excl-drive-"));
    madeDirs.push(dataDir);
    const policy = new ExclusionPolicy({
      home: "/Users/Alice",
      workspace,
      dataDir,
      rules: [{ id: "user-ledger", paths: ["~/finance/**", "/Ledger/**"] }],
    });
    for (const path of [
      "C:\\Users\\Alice\\finance\\tax.csv",
      "D:\\Ledger\\2026.xlsx",
      "c:/ledger/sub/a.csv",
      "/Users/Alice/finance/tax.csv",
    ]) {
      expect(policy.isExcluded({ path }), path).toBe(true);
    }
    expect(policy.isExcluded({ path: "D:\\Old\\Ledger\\2026.xlsx" })).toBe(false);
  });
});
