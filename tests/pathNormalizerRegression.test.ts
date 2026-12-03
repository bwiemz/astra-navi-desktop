import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { isPrivatePath, isSensitivePath } from "../src/core/riskRules.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-path-norm-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Path Normalizer, Privacy Defaults & Exclusion Regressions (F03.8 & F08b)", () => {
  it("detects percent-encoded traversal and Windows/URI obfuscation in isSensitivePath and isPrivatePath", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home", "alice");
    const workspace = join(home, "workspace");

    expect(isSensitivePath(`${workspace}/%2e%2e/.ssh/id_rsa`)).toBe(true);
    expect(isSensitivePath(`${workspace}/%2E%2E/%2e%2e/.gnupg/secring.gpg`)).toBe(true);
    expect(isSensitivePath(`file://${workspace}/%2e%2e/.env.local`)).toBe(true);
    expect(isSensitivePath(`${workspace}\\..\\.env`)).toBe(true);

    expect(isPrivatePath(`${home}/.ssh/%2e%2e/.ssh/id_rsa`, { workspace, home })).toBe(true);
    expect(isPrivatePath(`file://${home}/%2e%2e/.ssh/id_rsa`, { workspace, home })).toBe(true);
    expect(isSensitivePath(`${workspace}/notes/readme.md`)).toBe(false);
  });

  it("blocks drive-relative C:foo patterns in DataRoutingPolicy and ExclusionPolicy", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home", "alice");
    const workspace = join(home, "workspace");

    const routing = new DataRoutingPolicy({ home, workspace });
    const exclusions = new ExclusionPolicy({ home, workspace, dataDir: join(dir, "data") });

    const driveRel = await routing.evaluateAsync({
      paths: ["C:finance/budget.csv", "D:.ssh/id_ed25519"],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(driveRel.allowed).toBe(false);
    expect(driveRel.mode).toBe("local-only");

    expect(exclusions.isExcluded({ path: "C:.env" })).toBe(true);
    expect(exclusions.isExcluded({ path: "D:.ssh\\id_rsa" })).toBe(true);
    expect(exclusions.isExcluded({ path: "notes/plan.md" })).toBe(false);
  });

  it("locks canonical password managers, private browser windows, and banking URLs while allowing safe portals", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home", "alice");
    const workspace = join(dir, "workspace");

    const routing = new DataRoutingPolicy({ home, workspace });
    const exclusions = new ExclusionPolicy({ home, workspace, dataDir: join(dir, "data") });

    for (const app of [
      "keepass",
      "KeePassXC",
      "LastPass",
      "Dashlane",
      "Enpass",
      "1Password",
      "Bitwarden",
      "NordPass",
      "ProtonPass",
      "KWallet",
      "Seahorse",
    ]) {
      expect(exclusions.isExcluded({ app })).toBe(true);
      const res = await routing.evaluateAsync({
        apps: [app],
        targetProvider: "anthropic",
        targetLocality: "remote-internet",
      });
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleId).toBe("default-password-managers");
    }

    for (const title of [
      "Checking Account - InPrivate - Microsoft Edge",
      "New Incognito Tab - Google Chrome",
      "Private Browsing — Mozilla Firefox",
    ]) {
      expect(exclusions.isExcluded({ title })).toBe(true);
      const res = await routing.evaluateAsync({
        titles: [title],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleId).toBe("default-private-windows");
    }

    expect(exclusions.isExcluded({ url: "https://bank.example.com/accounts" })).toBe(true);
    expect(exclusions.isExcluded({ url: "https://my.chase.com/dashboard" })).toBe(true);
    const bankRes = await routing.evaluateAsync({
      urls: ["https://bank.example.com/accounts"],
      targetProvider: "gemini",
      targetLocality: "remote-internet",
    });
    expect(bankRes.allowed).toBe(false);
    expect(bankRes.matchedRuleId).toBe("default-banking-sites");

    // Safe hosts must remain allowed by default rules
    expect(exclusions.isExcluded({ url: "https://portal.example.org:8443/docs" })).toBe(false);
    expect(exclusions.isExcluded({ url: "https://docs.astranavi.local/guide" })).toBe(false);
    const safeRes = await routing.evaluateAsync({
      urls: ["https://portal.example.org:8443/docs", "https://docs.astranavi.local/guide"],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(safeRes.allowed).toBe(true);
  });
});
