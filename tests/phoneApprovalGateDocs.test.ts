import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A phone's answer to a mission step is authorized by the paired device's token and a
 * signed-in Station session; no approval token is read (tests/stationDaemonPhone.test.ts).
 * The iOS signer that minted one is gone, and nothing still describes it. Source and docs
 * are read here; the Swift is not compiled (there is no Swift toolchain on this machine).
 */

const read = (...parts: string[]): Promise<string> =>
  readFile(join(process.cwd(), ...parts), "utf8");

describe("phone approvals are described as the signed-in session they are", () => {
  it("has no iOS approval-token signer, and no iOS source names an approval token", async () => {
    // The Swift sources lie in one folder a target: the core, and the app itself.
    let seen = 0;
    for (const target of await readdir(join(process.cwd(), "ios-app", "Sources"))) {
      const sources = await readdir(join(process.cwd(), "ios-app", "Sources", target));
      expect(sources, target).not.toContain("ApprovalTokenSigner.swift");
      for (const file of sources) {
        seen += 1;
        expect(await read("ios-app", "Sources", target, file), file).not.toMatch(/ApprovalToken/);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(12);
  });

  it("names the signed-in session as the gate in the iOS README and the architecture plan, and the signer nowhere", async () => {
    const iosReadme = await read("ios-app", "README.md");
    expect(iosReadme).toMatch(/paired device's token and a signed-in Station session/);
    const plan = await read("docs", "ARCHITECTURE_UPGRADE_PLAN.md");
    const approval = /- \*\*Cross-Device Action Approval[^\n]*/.exec(plan)?.[0] ?? "";
    expect(approval).toMatch(/signed-in Station session/);
    expect(approval).toMatch(/No approval token is asked for or read/);
    for (const doc of [iosReadme, plan, await read("README.md"), await read("CONTRIBUTING.md")]) {
      expect(doc).not.toMatch(/ApprovalTokenSigner/);
    }
  });
});
