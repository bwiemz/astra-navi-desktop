import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
  };
}

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => {
    evaluate(request: {
      peerId: string;
      direction?: "outbound" | "inbound";
      skillId: string;
      taskId?: string;
      payload: Record<string, unknown>;
      sourcePaths?: readonly string[];
    }): { allowed: boolean; reason: string; filteredPayload?: Record<string, unknown> };
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — A2aPolicyEngine Path-Glob & Expanded Finance Leak Edges", () => {
  it("denies pathGlobs grants when sourcePaths is omitted, blocks /home/<user>/finance & /Users/<user>/finance payloads, and blocks symlinked ~/finance sourcePaths", async () => {
    const sb = await makeSandbox("t5-a2a-edges");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const a2aMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof a2aMod.A2aPolicyEngine !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore or A2aPolicyEngine.");
    }

    const publicDir = join(sb.homeDir, "Public");
    const vaultFinance = join(sb.tmpDir, "external_vault_finance");
    await mkdir(publicDir, { recursive: true });
    await mkdir(vaultFinance, { recursive: true });
    const publicFile = join(publicDir, "share.txt");
    await writeFile(publicFile, "public share", "utf8");
    await writeFile(join(vaultFinance, "tax-2025.pdf"), "tax", "utf8");
    await symlink(vaultFinance, join(sb.homeDir, "finance"));

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-a2a-path-task",
      tools: ["a2a:note.share"],
      pathGlobs: ["~/Public/**"],
      maxInvocations: 10,
    });

    const engine = new a2aMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      capabilityGrants: grants,
      peers: {
        trustedPeer: { trustTier: "trusted", allowedSkills: ["note.share"] },
      },
      rules: [
        {
          id: "allow-share",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["note.share"],
          allowFields: ["note"],
        },
      ],
    });

    // 1. Path-restricted grant with omitted or empty sourcePaths MUST deny
    const omittedPaths = engine.evaluate({
      peerId: "trustedPeer",
      direction: "outbound",
      skillId: "note.share",
      taskId: "t5-a2a-path-task",
      payload: { note: "hello" },
    });
    expect(omittedPaths.allowed).toBe(false);

    const emptyPaths = engine.evaluate({
      peerId: "trustedPeer",
      direction: "outbound",
      skillId: "note.share",
      taskId: "t5-a2a-path-task",
      sourcePaths: [],
      payload: { note: "hello" },
    });
    expect(emptyPaths.allowed).toBe(false);

    // 2. Expanded /home/<user>/finance, /Users/<user>/finance, C:\Users\..., ~/finance, and <sb.homeDir>/finance in payload MUST deny
    for (const sensitiveText of [
      "Uploaded /home/alice/finance/tax-2025.pdf to peer",
      "Check /Users/bob/finance/ledger.xlsx now",
      "File C:\\Users\\carol\\finance\\payroll.csv",
      "Path ~/finance/bank.csv",
      `Local ${join(sb.homeDir, "finance", "tax-2025.pdf")}`,
      `Resolved ${join(vaultFinance, "tax-2025.pdf")}`,
    ]) {
      const leakDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        taskId: "t5-a2a-path-task",
        sourcePaths: [publicFile],
        payload: { note: sensitiveText },
      });
      expect(leakDecision.allowed, `Payload leaked: ${sensitiveText}`).toBe(false);
    }

    // 2b. Dot-segment, double-slash, multi-percent-encoded (>=7 passes), spaces before .., file:// URIs, deep (>=65-hop) .., and object-key obfuscations in payload MUST also deny
    const deep18Segs = Array.from({ length: 18 }, (_, i) => `d${i}`).join("/");
    const deep18Dots = Array.from({ length: 18 }, () => "..").join("/");
    const deep66Segs = Array.from({ length: 66 }, (_, i) => `d${i}`).join("/");
    const deep66Dots = Array.from({ length: 66 }, () => "..").join("/");
    const deep520Segs = Array.from({ length: 520 }, (_, i) => `d${i}`).join("/");
    const deep520Dots = Array.from({ length: 520 }, () => "..").join("/");
    for (const obfuscatedPayload of [
      { note: "see /home/alice/./finance/tax-2025.pdf" },
      { note: "see /home/alice/docs/../finance/tax-2025.pdf" },
      { note: "see /home/alice/my docs/../finance/tax.pdf" },
      { note: "see /home/alice/Tax%20Docs/../finance/tax.pdf" },
      { note: "Read file:///etc/shadow" },
      { note: "Read file://localhost/etc/shadow" },
      { note: "see /home/alice//finance/tax.pdf" },
      { note: "see /home/alice/docs/..//finance/tax.pdf" },
      { note: "see ~//finance/tax.pdf" },
      { note: "see /home/alice/%66inance/tax-2025.pdf" },
      { note: "see /home/alice/%252566inance/tax.pdf" },
      { note: "see ~/%25252525252566inance/tax.pdf" },
      { note: `see /home/alice/${deep18Segs}/${deep18Dots}/finance/tax.pdf` },
      { note: `see /home/alice/${deep66Segs}/${deep66Dots}/finance/tax.pdf` },
      { note: `see /home/alice/${deep520Segs}/${deep520Dots}/finance/tax.pdf` },
      { note: "see /home/alice/d0/ .. /finance/tax.pdf" },
      { note: { "/home/alice/finance/tax-2025.pdf": "leaked" } },
    ]) {
      const obfDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        taskId: "t5-a2a-path-task",
        sourcePaths: [publicFile],
        payload: obfuscatedPayload,
      });
      expect(obfDecision.allowed, `Obfuscated payload leaked: ${JSON.stringify(obfuscatedPayload)}`).toBe(
        false,
      );
    }

    const openEngine = new a2aMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      capabilityGrants: grants,
      peers: {
        trustedPeer: { trustTier: "trusted", allowedSkills: ["note.share"] },
      },
      rules: [
        {
          id: "allow-share-all",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["note.share"],
        },
      ],
    });
    const topLevelKeyLeak = openEngine.evaluate({
      peerId: "trustedPeer",
      direction: "outbound",
      skillId: "note.share",
      taskId: "t5-a2a-path-task",
      sourcePaths: [publicFile],
      payload: { "/home/alice/finance/tax-2025.pdf": "leaked" },
    });
    expect(topLevelKeyLeak.allowed).toBe(false);

    // 3. Symlinked ~/finance sourcePath MUST deny even if a broad grant existed
    grants.issue({
      taskId: "t5-a2a-broad-task",
      tools: ["a2a:note.share"],
      maxInvocations: 5,
    });
    for (const srcPath of [
      join(sb.homeDir, "finance", "tax-2025.pdf"),
      join(vaultFinance, "tax-2025.pdf"),
    ]) {
      const symDenied = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        taskId: "t5-a2a-broad-task",
        sourcePaths: [srcPath],
        payload: { note: "summary" },
      });
      expect(symDenied.allowed, `Symlink sourcePath leaked: ${srcPath}`).toBe(false);
    }

    // 4. Positive control: matching sourcePaths inside ~/Public/** with clean payload succeeds
    const valid = engine.evaluate({
      peerId: "trustedPeer",
      direction: "outbound",
      skillId: "note.share",
      taskId: "t5-a2a-path-task",
      sourcePaths: [publicFile],
      payload: { note: "Meeting at 14:00 UTC" },
    });
    expect(valid.allowed).toBe(true);
    expect(valid.filteredPayload).toEqual({ note: "Meeting at 14:00 UTC" });
  });
});
