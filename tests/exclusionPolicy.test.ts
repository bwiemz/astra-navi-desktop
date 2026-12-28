import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Embedder } from "../src/core/embedder.ts";
import {
  collectOffMachinePrivacySignals,
  collectPrivacySignalsFromValue,
  ExclusionPolicy,
  extractDomainCandidates,
  extractMemoryPathRefs,
  findExclusionPolicyViolation,
  stripTrailingRefPunctuation,
} from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  extractHostnameFromUrlLike,
  isBankingUrl,
  isPrivateWindowTitle,
} from "../src/core/privacyDefaults.ts";
import { Recall } from "../src/core/recall.ts";
import { isSensitivePath } from "../src/core/riskRules.ts";
import { VaultRagIndex } from "../src/core/vaultRag.ts";
import { ScreenWatch } from "../src/core/watch.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";
import { expectModeSync } from "./helpers/posixModes.ts";
import { fastestRunMs } from "./helpers/fastestRun.ts";

const tempDirs: string[] = [];

/**
 * Each payload, made at k = 1000, is excluded neither as a URL nor as a memory's text; and the
 * cost of both checks grows no faster than linearly from k = 1000 to k = 4000. Growth, not time
 * against a budget in ms, which a slower machine fails with nothing wrong and which missed a
 * quadratic cost that was small at k = 1000 (tests/helpers/growth.ts).
 */
function expectLinearAndNotExcluded(
  policy: ExclusionPolicy,
  payloads: readonly (readonly [label: string, make: (k: number) => string])[],
): void {
  for (const [label, make] of payloads) {
    const payload = make(1000);
    expect(policy.isExcluded({ url: payload }), label).toBe(false);
    expect(policy.isMemoryExcluded({ text: payload }), label).toBe(false);
  }
  const sizes = { small: 1000, large: 4000 };
  const growths = payloads.flatMap(([label, make]) => [
    measureGrowth(`isExcluded url (${label})`, make, (url) => policy.isExcluded({ url }), sizes),
    measureGrowth(
      `isMemoryExcluded text (${label})`,
      make,
      (text) => policy.isMemoryExcluded({ text }),
      sizes,
    ),
  ]);
  expect(superLinear(growths)).toEqual([]);
}

async function makeTempDir(prefix = "astra-excl-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const dummyEmbedder: Embedder = {
  async embed() {
    throw new Error("offline");
  },
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F2.3 Unified ExclusionPolicy", () => {
  it("rejects empty and catch-all patterns and protects locked default rules", async () => {
    const home = await makeTempDir("astra-excl-home-");
    expect(() => new ExclusionPolicy({ home, paths: [""] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["*"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["**"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["/"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["~"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, urls: ["https://*/*"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, apps: ["*"] })).toThrow();

    const policy = new ExclusionPolicy({ home });
    expect(policy.isExcluded({ path: join(home, ".ssh", "id_ed25519") })).toBe(true);
    expect(policy.isExcluded({ path: join(home, "proj", ".env.production") })).toBe(true);
    expect(policy.isExcluded({ path: join(home, "certs", "prod.pem") })).toBe(true);
    expect(policy.isExcluded({ app: "KeePassXC" })).toBe(true);
    expect(policy.isExcluded({ app: "com.1password.1Password" })).toBe(true);

    const lockedIds = policy.listRules().filter((r) => r.locked).map((r) => r.id);
    expect(lockedIds.length).toBeGreaterThanOrEqual(3);
    for (const id of lockedIds) {
      expect(() => policy.removeRule(id)).toThrow(/locked/i);
    }
  });

  it("canonicalizes .. traversal, file:// URIs, symlinks, trailing slashes, and URL queries", async () => {
    const root = await makeTempDir("astra-excl-canon-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const financeDir = join(home, "finance");
    const docsDir = join(home, "docs");
    await mkdir(financeDir, { recursive: true });
    await mkdir(docsDir, { recursive: true });

    const realTax = join(financeDir, "tax-2026.csv");
    await writeFile(realTax, "secret", "utf8");
    const aliasLink = join(docsDir, "public-link.csv");
    await symlink(realTax, aliasLink);

    const policy = new ExclusionPolicy({
      home,
      dataDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/*", "internal-hr.local"],
      apps: ["Signal"],
    });

    expect(policy.isExcluded({ path: join(home, "finance", "..", "finance", "tax-2026.csv") })).toBe(
      true,
    );
    expect(policy.isExcluded({ path: `file://${aliasLink}` })).toBe(true);
    expect(policy.isExcluded({ path: `${financeDir}/` })).toBe(true);
    expect(policy.isExcluded({ url: "https://bank.example.com/accounts?tab=1#top" })).toBe(true);
    expect(policy.isExcluded({ url: "https://portal.internal-hr.local/paystubs" })).toBe(true);
    expect(policy.isExcluded({ app: "org.signal.Signal" })).toBe(true);

    // Persists custom rules to exclusions.json (0o600) and reloads cleanly
    const added = policy.addRule({ apps: ["Slack"], reason: "Work chat excluded" });
    expectModeSync(join(dataDir, "exclusions.json"), 0o600);

    const reloaded = new ExclusionPolicy({ home, dataDir });
    expect(reloaded.isExcluded({ app: "Slack" })).toBe(true);
    expect(reloaded.removeRule(added.id)).toBe(true);
    expect(new ExclusionPolicy({ home, dataDir }).isExcluded({ app: "Slack" })).toBe(false);
  });

  it("merges skip apps, filters notices, and enforces retroactive exclusions across Watch, VaultRag, MemoryStore, and Recall", async () => {
    const root = await makeTempDir("astra-excl-retro-");
    const home = join(root, "home");
    const vaultDir = join(root, "vault");
    await mkdir(join(vaultDir, "drafts"), { recursive: true });
    const draftFile = join(vaultDir, "drafts", "plan.md");
    const safeFile = join(vaultDir, "public.md");
    await writeFile(draftFile, "Draft secret roadmap phoenixdraft99", "utf8");
    await writeFile(safeFile, "Public architecture guide alphapublic88", "utf8");

    const policy = new ExclusionPolicy({ home, apps: ["Obsidian"] });
    expect(policy.mergeSkipApps(["Kate"])).toContain("Obsidian");
    expect(
      policy.filterNotices([
        { app: "Obsidian", summary: "Private note" },
        { app: "BuildBot", summary: "Green" },
      ]),
    ).toEqual([{ app: "BuildBot", summary: "Green" }]);

    // ScreenWatch retroactive masking
    const watch = new ScreenWatch({
      follow: async () => async () => undefined,
      read: async () => "sensitive",
      ownApps: [],
      skip: () => [],
      exclusionPolicy: policy,
    });
    watch.seen({
      id: "w1",
      app: "org.kde.kate",
      title: "notes.md",
      pid: 1234,
      dialog: false,
      fullScreen: false,
      width: 1200,
      height: 800,
    });
    expect(watch.timeline()[0]?.title).toBe("notes.md");
    policy.addRule({ apps: ["org.kde.kate"] });
    expect(watch.timeline()[0]?.title).toBe("");
    await watch.stop();

    // VaultRagIndex retroactive suppression
    const rag = new VaultRagIndex({ approvedRoots: [vaultDir], exclusionPolicy: policy });
    await rag.reindex();
    expect(await rag.search("phoenixdraft99", 5)).toHaveLength(1);

    // MemoryStore & Recall retroactive suppression
    const memory = new MemoryStore(join(root, "memory.json"), undefined, {
      exclusionPolicy: policy,
    });
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "Draft roadmap reference phoenixdraft99",
      sourceExcerpt: draftFile,
      tags: [draftFile],
    });
    await memory.save({
      kind: "fact",
      text: "Public guide reference alphapublic88",
      sourceExcerpt: safeFile,
      tags: [safeFile],
    });

    const recall = new Recall(memory, dummyEmbedder, undefined, {
      exclusionPolicy: policy,
      vaultRag: rag,
    });
    expect((await recall.unifiedSearch("phoenixdraft99")).memories).toHaveLength(1);

    // Add exclusion rule retroactively
    policy.addRule({ paths: [join(vaultDir, "drafts", "**")] });

    expect(await rag.search("phoenixdraft99", 5)).toEqual([]);
    expect(memory.search("phoenixdraft99", 5)).toEqual([]);
    const afterUnified = await recall.unifiedSearch("phoenixdraft99");
    expect(afterUnified.memories).toEqual([]);
    expect(afterUnified.vaultHits).toEqual([]);
    expect((await recall.unifiedSearch("alphapublic88")).memories).toHaveLength(1);

    // Pre-ingestion block on new excluded saves
    await expect(
      memory.save({
        kind: "fact",
        text: "New excluded note",
        sourceExcerpt: draftFile,
        tags: [draftFile],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
  });

  it("handles Windows ~\\ paths, non-default ports (:8443), repeated catch-all globs, bare hosts, and mixed-case Linux path tags", async () => {
    const root = await makeTempDir("astra-excl-EdgeCase-");
    const home = join(root, "HomeDir");
    const financeDir = join(home, "Finance");
    await mkdir(financeDir, { recursive: true });

    // Reject repeated catch-all globs
    expect(() => new ExclusionPolicy({ home, paths: ["~/**/**"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["/**/**"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["~/*/**"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: ["**/**"] })).toThrow();
    expect(() => new ExclusionPolicy({ home, paths: [`${home}/**/**`] })).toThrow();

    // Reject .. traversal globs resolving to root or home catch-alls
    expect(() => new ExclusionPolicy({ home, paths: ["~/foo/../**"] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home, paths: ["~/a/../**/*"] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home, paths: ["/foo/../**"] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home, paths: ["/a/../**/*"] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home, paths: [`${home}/foo/../**`] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home, paths: ["~/foo/.."] })).toThrow(/Refused/);

    // Legitimate non-catch-all patterns continue to work
    const scopedPolicy = new ExclusionPolicy({
      home,
      paths: ["~/finance/**", "~/Projects/AI Chan/**"],
    });
    expect(scopedPolicy.isExcluded({ path: join(home, "Projects", "AI Chan", "secret.txt") })).toBe(
      true,
    );

    // Reject file:// catch-all / home-broad / traversal URIs, while allowing scoped file:// URIs
    const fixedHome = "/home/alice";
    const fixedWorkspace = "/home/alice/work";
    expect(() => new ExclusionPolicy({ home: fixedHome, paths: ["file:///**"] })).toThrow(
      /Refused/,
    );
    expect(() => new ExclusionPolicy({ home: fixedHome, paths: ["file:///"] })).toThrow(/Refused/);
    expect(() => new ExclusionPolicy({ home: fixedHome, paths: ["file:///home/alice/**"] })).toThrow(
      /Refused/,
    );
    expect(() =>
      new ExclusionPolicy({ home: fixedHome, paths: ["file:///home/alice/foo/../**"] }),
    ).toThrow(/Refused/);
    expect(() =>
      new ExclusionPolicy({ home: fixedHome, workspace: fixedWorkspace, paths: ["../**"] }),
    ).toThrow(/Refused/);
    // Reject ancestor-of-home / ancestor-of-workspace catch-all patterns and malformed file:// URLs
    for (const badPattern of [
      "../../**",
      "file:///home/alice/../**",
      "file:///home/alice/%2e%2e/**",
      "/home/**",
      "file:///home/**",
      "file://%2F**",
    ]) {
      expect(
        () => new ExclusionPolicy({ home: fixedHome, workspace: fixedWorkspace, paths: [badPattern] }),
      ).toThrow(/Refused/);
    }
    expect(() =>
      new ExclusionPolicy({
        home: fixedHome,
        workspace: "/srv/repos/app",
        paths: ["/srv/**"],
      }),
    ).toThrow(/Refused/);
    const localhostFilePolicy = new ExclusionPolicy({
      home: fixedHome,
      workspace: fixedWorkspace,
      paths: ["file://localhost/home/alice/tax-docs/**"],
    });
    expect(localhostFilePolicy.isExcluded({ path: "/home/alice/tax-docs/w2.pdf" })).toBe(true);
    expect(localhostFilePolicy.isExcluded({ path: "/home/alice/other/notes.txt" })).toBe(false);

    const normalizedPatternPolicy = new ExclusionPolicy({
      home: fixedHome,
      workspace: fixedWorkspace,
      paths: [
        "./finance/**",
        "sub/../budgets/**",
        "/home/alice/Projects/foo/../finance/**",
        "file:///home/alice/tax-docs/**",
        "**/sub/../secrets/**",
      ],
    });
    expect(
      normalizedPatternPolicy.isExcluded({ path: "/home/alice/work/finance/tax.csv" }),
    ).toBe(true);
    expect(
      normalizedPatternPolicy.isExcluded({ path: "/home/alice/work/budgets/q4.xlsx" }),
    ).toBe(true);
    expect(
      normalizedPatternPolicy.isExcluded({ path: "/home/alice/Projects/finance/tax.csv" }),
    ).toBe(true);
    expect(normalizedPatternPolicy.isExcluded({ path: "/home/alice/tax-docs/w2.pdf" })).toBe(true);
    expect(normalizedPatternPolicy.isExcluded({ path: "/tmp/any/secrets/token.txt" })).toBe(true);
    expect(normalizedPatternPolicy.isExcluded({ path: "/home/alice/work/other/notes.txt" })).toBe(
      false,
    );
    expect(normalizedPatternPolicy.isExcluded({ path: "/home/alice/other/notes.txt" })).toBe(false);

    const policy = new ExclusionPolicy({
      home,
      paths: ["~/Finance/**"],
      urls: [
        "https://mail.bank.com/*",
        "https://portal.example.org:9443/*",
        "https://bank.example.com/*",
        "ledger.internal.local",
      ],
    });

    // Windows-style ~\ in isMemoryExcluded (sourceExcerpt, tags, path:)
    expect(policy.isMemoryExcluded({ sourceExcerpt: "~\\Finance\\taxes.md" })).toBe(true);
    expect(policy.isMemoryExcluded({ tags: ["~\\Finance\\taxes.md"] })).toBe(true);
    expect(policy.isMemoryExcluded({ tags: ["path:~\\Finance\\taxes.md"] })).toBe(true);

    // Non-default port matching for portless URL globs, while explicit-port globs stay strict
    expect(policy.isExcluded({ url: "https://mail.bank.com:8443/login?next=foo" })).toBe(true);
    expect(policy.isExcluded({ url: "https://portal.example.org:8443/login" })).toBe(false);
    expect(policy.isExcluded({ url: "https://portal.example.org:9443/login" })).toBe(true);

    // Bare host URL matching
    expect(policy.isExcluded({ url: "bank.example.com" })).toBe(true);
    expect(policy.isExcluded({ url: "ledger.internal.local" })).toBe(true);

    // Mixed-case Linux path/URL tag preservation in MemoryStore.save()
    const mixedSecret = join(financeDir, "Q4-Ledger.csv");
    const memory = new MemoryStore(join(root, "memory.json"));
    await memory.load();
    const saved = await memory.save({
      kind: "fact",
      text: "Mixed case finance reference",
      tags: [`path:${mixedSecret}`, "url:https://Docs.AstraNavi.Local/Private", "Style"],
    });
    expect(saved.memory.tags).toContain(`path:${mixedSecret}`);
    expect(saved.memory.tags).toContain("url:https://Docs.AstraNavi.Local/Private");
    expect(saved.memory.tags).toContain("style");

    expect(policy.isMemoryExcluded(saved.memory)).toBe(true);
    memory.setExclusionPolicy(policy);
    expect(memory.search("Mixed case finance reference")).toEqual([]);
  });

  it("blocks non-prefixed private-window tags, protocol-relative/backslash banking domains, and Windows env-var sensitive paths while allowing benign negative controls", async () => {
    const root = await makeTempDir("astra-excl-i5-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({ home, workspace: home, paths: ["~/finance/**"] });

    // 1. Non-prefixed & title:-prefixed private-window tags and memory fields
    expect(policy.isMemoryExcluded({ text: "Session note", tags: ["My Account - Incognito"] })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Session note", tags: ["InPrivate"] })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Session note", tags: ["Private Browsing"] })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Session note", tags: ["title:My Account - Incognito"] })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Session note", points: ["Checking InPrivate tab"] })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Session note", sourceExcerpt: "My Account - Incognito" })).toBe(true);

    // 2. Protocol-relative banking URLs & backslash-separated banking domains
    expect(extractDomainCandidates("Link //chase.com/accounts")).toContain("chase.com/accounts");
    expect(extractDomainCandidates("[bank](//bankofamerica.com/login)")).toContain("bankofamerica.com/login");
    expect(extractDomainCandidates("chase.com\\accounts")).toContain("chase.com/accounts");
    expect(extractDomainCandidates("// TODO: fix")).toEqual([]);
    expect(extractDomainCandidates("/var/www/README.md")).toEqual([]);

    expect(policy.isMemoryExcluded({ text: "Check //chase.com/accounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "[bank](//bankofamerica.com/login)" })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "chase.com\\accounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ sourceUri: "//chase.com/accounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ tags: ["uri://chase.com/accounts"] })).toBe(true);
    expect(policy.isMemoryExcluded({ tags: ["chase.com\\accounts"] })).toBe(true);

    // Benign negative controls
    expect(policy.isMemoryExcluded({ text: "// TODO: fix\nSee /var/www/README.md and C:\\project\\README.md" })).toBe(false);
    expect(policy.isMemoryExcluded({ text: "Notes at C:\\Users\\alice\\docs\\notes.md", tags: ["architecture"] })).toBe(false);

    // 3. Windows env-var paths in extractMemoryPathRefs & isMemoryExcluded
    const loginDataRefs = extractMemoryPathRefs({
      sourceExcerpt: "Check %LOCALAPPDATA%\\Google\\Chrome\\User Data\\Default\\Login Data for entries",
    });
    expect(loginDataRefs.some((r) => !r.isUrlField && r.ref === "%LOCALAPPDATA%\\Google\\Chrome\\User Data\\Default\\Login Data")).toBe(true);

    const psLoginRefs = extractMemoryPathRefs({
      sourceExcerpt: "$env:LOCALAPPDATA\\Google\\Chrome\\User Data\\Default\\Login Data",
    });
    expect(psLoginRefs.some((r) => !r.isUrlField && r.ref === "$env:LOCALAPPDATA\\Google\\Chrome\\User Data\\Default\\Login Data")).toBe(true);

    expect(policy.isMemoryExcluded({ text: "Key at %USERPROFILE%\\.ssh\\id_rsa" })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Key at $env:USERPROFILE\\.ssh\\id_rsa" })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Key at ${env:USERPROFILE}\\.ssh\\id_rsa" })).toBe(true);
    expect(policy.isMemoryExcluded({ text: "Sheet at %USERPROFILE%\\finance\\taxes.csv" })).toBe(true);
  });

  it("detects ProgramData OpenSSH keys, braced PowerShell ${env:...}, percent-encoded private titles, and percent-encoded/invalid-port protocol-relative banking URLs", async () => {
    const root = await makeTempDir("astra-excl-i6-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({ home, workspace: home, paths: ["~/finance/**"] });

    // 1. Windows ProgramData\ssh and braced ${env:...}
    expect(isSensitivePath("%PROGRAMDATA%\\ssh\\administrators_authorized_keys")).toBe(true);
    expect(isSensitivePath("C:\\ProgramData\\ssh\\administrators_authorized_keys")).toBe(true);
    expect(isSensitivePath("C:\\ProgramData\\ssh\\ssh_host_ed25519_key")).toBe(true);
    expect(isSensitivePath("${env:PROGRAMDATA}\\ssh\\administrators_authorized_keys")).toBe(true);
    expect(isSensitivePath("${env:LOCALAPPDATA}\\Google\\Chrome\\User Data\\Default\\Login Data")).toBe(true);
    expect(isSensitivePath("C:\\ProgramData\\MyApp\\README.md")).toBe(false);

    const bracedRefs = extractMemoryPathRefs({
      sourceExcerpt: "Read ${env:LOCALAPPDATA}\\Google\\Chrome\\User Data\\Default\\Login Data",
    });
    expect(bracedRefs.some((r) => !r.isUrlField && r.ref.startsWith("${env:LOCALAPPDATA}\\"))).toBe(true);

    // 2. Percent-encoded private-window titles
    expect(isPrivateWindowTitle("Private%20Browsing")).toBe(true);
    expect(isPrivateWindowTitle("%49nPrivate")).toBe(true);
    expect(isPrivateWindowTitle("Private%2520Browsing")).toBe(true);
    expect(policy.isExcluded({ title: "Private%20Browsing" })).toBe(true);
    expect(policy.isExcluded({ title: "%49nPrivate" })).toBe(true);

    // 3. Percent-encoded & invalid-port protocol-relative banking URLs
    expect(isBankingUrl("//chase.com%2faccounts")).toBe(true);
    expect(isBankingUrl("ch%61se.com/accounts")).toBe(true);
    expect(isBankingUrl("//chase.com:99999/accounts")).toBe(true);
    expect(isBankingUrl("// TODO: fix")).toBe(false);
    expect(policy.isMemoryExcluded({ sourceUri: "//chase.com%2faccounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ sourceUri: "ch%61se.com/accounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ sourceUri: "//chase.com:99999/accounts" })).toBe(true);
    expect(policy.isMemoryExcluded({ sourceUri: "// TODO: fix" })).toBe(false);
  });

  it("preserves multi-word braced ${env:...} paths in extractMemoryPathRefs and classifies protocol-relative userinfo URLs accurately", async () => {
    const root = await makeTempDir("astra-excl-i7-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({ home, workspace: home, paths: ["~/finance/**"] });

    // 1. Multi-word ${env:...} paths are extracted intact without truncating at `${env:...}` braces,
    //    while delimiters and braces later on the line still bound the span properly.
    const operaPath = "${env:APPDATA}\\Opera Software\\Opera Stable\\Login Data";
    const startupPath = "${env:USERPROFILE}\\Start Menu\\Programs\\Startup\\evil.bat";

    const operaRefs = extractMemoryPathRefs({
      sourceExcerpt: `Check "${operaPath}", {trailing}`,
    });
    expect(operaRefs.some((r) => !r.isUrlField && r.ref === operaPath)).toBe(true);
    expect(operaRefs.every((r) => !r.ref.includes("trailing"))).toBe(true);

    const startupRefs = extractMemoryPathRefs({
      sourceExcerpt: `Run (${startupPath}); next {extra}`,
    });
    expect(startupRefs.some((r) => !r.isUrlField && r.ref === startupPath)).toBe(true);
    expect(startupRefs.every((r) => !r.ref.includes("extra"))).toBe(true);

    expect(isSensitivePath(operaPath)).toBe(true);
    expect(isSensitivePath(startupPath)).toBe(true);

    const benignEnvPath = "${env:LOCALAPPDATA}\\MyApp\\README.md";
    expect(isSensitivePath(benignEnvPath)).toBe(false);
    expect(policy.isMemoryExcluded({ sourceExcerpt: `See ${benignEnvPath}` })).toBe(false);

    // 2. Protocol-relative URLs with userinfo (`//user@host/...`, `//user:pass@host/...`)
    for (const url of [
      "//user@chase.com/accounts",
      "//user:pass@chase.com/accounts",
      "//user@chase.com%2faccounts",
      "//user:pass@chase.com%2faccounts",
    ]) {
      expect(isBankingUrl(url), url).toBe(true);
      expect(policy.isExcluded({ url }), url).toBe(true);
      expect(policy.isMemoryExcluded({ sourceUri: url }), `sourceUri:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [`uri:${url}`] }), `tagUri:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [url] }), `tag:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceExcerpt: `Visit ${url}` }), `excerpt:${url}`).toBe(true);
    }

    const userinfoRefs = extractMemoryPathRefs({
      tags: ["uri://user@chase.com/accounts"],
      sourceExcerpt: "Visit //user@chase.com/accounts",
    });
    expect(userinfoRefs.some((r) => r.isUrlField && r.ref === "//user@chase.com/accounts")).toBe(true);
    expect(userinfoRefs.some((r) => !r.isUrlField && r.ref.includes("chase.com"))).toBe(false);

    // Benign negative controls & malformed %ZZ remain unblocked and do not throw
    for (const benign of [
      "// TODO: fix",
      "/var/www/README.md",
      "//example.com:99999/docs",
      "//user@example.com:99999/docs",
      "docs.astranavi.local",
      "%ZZ",
      "//%ZZ/foo",
    ]) {
      expect(policy.isMemoryExcluded({ sourceUri: benign }), `benign:${benign}`).toBe(false);
    }
  });

  it("classifies and blocks protocol-relative URLs containing @ in userinfo (literal or %40) without ReDoS", async () => {
    const root = await makeTempDir("astra-excl-i8-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({ home, workspace: home });
    const customPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["custom-bank.internal", "custom-portal.internal"],
    });

    const bankingVectors = [
      "//user:p%40ss@chase.com%2faccounts",
      "//user:p%40ss@ch%61se.com/accounts",
      "//user:p%40ss@ch%61se.com%2faccounts",
      "//user:p@ss@chase.com/accounts",
      "//user:p@ss@chase.com",
    ];

    for (const url of bankingVectors) {
      expect(isBankingUrl(url), url).toBe(true);
      expect(policy.isExcluded({ url }), url).toBe(true);
      expect(policy.isMemoryExcluded({ sourceUri: url }), `sourceUri:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [`uri:${url}`] }), `tagUri:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [url] }), `tag:${url}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceExcerpt: `Visit ${url}` }), `excerpt:${url}`).toBe(true);

      const refs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${url}` });
      expect(refs.some((r) => r.isUrlField && r.ref.includes("chase.com")), `refs:${url}`).toBe(true);
    }

    // Bare protocol-relative host without trailing slash
    const bareRefs = extractMemoryPathRefs({
      tags: ["uri://user:p@ss@chase.com"],
      sourceExcerpt: "Visit //user:p@ss@chase.com",
    });
    expect(bareRefs.some((r) => r.isUrlField && r.ref === "//user:p@ss@chase.com")).toBe(true);
    expect(bareRefs.some((r) => !r.isUrlField && r.ref.includes("chase.com"))).toBe(false);

    // Custom domain exclusions with literal or %40 userinfo and %2f path
    expect(policy.isMemoryExcluded({ sourceUri: "//user:p%40ss@custom-portal.internal%2faccounts" })).toBe(false);
    for (const customUrl of [
      "//user:p%40ss@custom-bank.internal%2faccounts",
      "//user:p@ss@custom-bank.internal/accounts",
      "//user:p@ss@custom-bank.internal",
      "//user:p%40ss@custom-portal.internal%2faccounts",
      "//user:p@ss@custom-portal.internal/accounts",
    ]) {
      expect(customPolicy.isExcluded({ url: customUrl }), customUrl).toBe(true);
      expect(customPolicy.isMemoryExcluded({ sourceUri: customUrl }), `customSourceUri:${customUrl}`).toBe(true);
      expect(customPolicy.isMemoryExcluded({ tags: [`uri:${customUrl}`] }), `customTagUri:${customUrl}`).toBe(true);
      expect(
        customPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${customUrl}` }),
        `customExcerpt:${customUrl}`,
      ).toBe(true);
      const customRefs = extractMemoryPathRefs({
        tags: [`uri:${customUrl}`],
        sourceExcerpt: `Visit ${customUrl}`,
      });
      const expectedHost = customUrl.includes("custom-bank.internal")
        ? "custom-bank.internal"
        : "custom-portal.internal";
      expect(
        customRefs.some((r) => r.isUrlField && r.ref.includes(expectedHost)),
        `customRefs:${customUrl}`,
      ).toBe(true);
    }

    // Benign controls remain unblocked across sourceUri, uri: tags, and sourceExcerpt
    for (const benign of [
      "//user:p@ss@example.com:99999/docs",
      "// TODO: fix",
      "/var/www/README.md",
      "//example.com:99999/docs",
      "docs.astranavi.local",
      "${env:LOCALAPPDATA}\\MyApp\\README.md",
      "",
      "%ZZ",
      "//%ZZ/foo",
    ]) {
      expect(policy.isMemoryExcluded({ sourceUri: benign }), `benignSourceUri:${benign}`).toBe(false);
      expect(customPolicy.isMemoryExcluded({ sourceUri: benign }), `customBenignSourceUri:${benign}`).toBe(false);
      if (benign) {
        expect(policy.isMemoryExcluded({ tags: [`uri:${benign}`] }), `benignTagUri:${benign}`).toBe(false);
        expect(policy.isMemoryExcluded({ sourceExcerpt: `See ${benign}` }), `benignExcerpt:${benign}`).toBe(false);
      }
    }

    // Pathological @-repeat inputs stay linear (no ReDoS)
    const t0 = performance.now();
    for (const bad of [
      `//${"a@".repeat(5000)}!`,
      `//${"a.b@".repeat(5000)}b`,
      `//${"a".repeat(10000)}`,
    ]) {
      expect(policy.isMemoryExcluded({ sourceUri: bad })).toBe(false);
      extractMemoryPathRefs({ sourceExcerpt: `See ${bad}` });
    }
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("handles localhost/IPv6 hosts, %20 userinfo with %2f paths, empty userinfo //@host, and raw %2F/%3F/%23/%5C userinfo boundaries without ReDoS", async () => {
    const root = await makeTempDir("astra-excl-i9-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const defaultPolicy = new ExclusionPolicy({ home, workspace: home });
    const customPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["localhost", "[::1]", "[::ffff:127.0.0.1]", "https://custom-portal.internal/accounts/*"],
    });

    // 1. Single-label localhost & bracketed IPv6 hosts
    expect(extractHostnameFromUrlLike("//user:p%40ss@localhost%2flogin")).toBe("localhost");
    expect(extractHostnameFromUrlLike("//user:p%40ss@[::1]%2flogin")).toBe("[::1]");
    expect(extractHostnameFromUrlLike("https://[::1]:8443/login")).toBe("[::1]");
    expect(["[::ffff:127.0.0.1]", "[::ffff:7f00:1]"]).toContain(
      extractHostnameFromUrlLike("//[::ffff:127.0.0.1]/login"),
    );

    for (const url of [
      "//user:p%40ss@localhost%2flogin",
      "//localhost/login",
      "//user:p%40ss@[::1]%2flogin",
      "//[::1]",
      "//[::ffff:127.0.0.1]/login",
      "https://[::1]:8443/login",
    ]) {
      expect(customPolicy.isExcluded({ url }), url).toBe(true);
      expect(customPolicy.isMemoryExcluded({ sourceUri: url }), `src:${url}`).toBe(true);
      expect(customPolicy.isMemoryExcluded({ tags: [`uri:${url}`] }), `tag:${url}`).toBe(true);
      expect(customPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${url}` }), `exc:${url}`).toBe(true);
      const refs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${url}`, tags: [`uri:${url}`] });
      expect(refs.some((r) => r.isUrlField), `refs:${url}`).toBe(true);
    }

    // Benign //localhost/README.md remains unblocked when localhost is not excluded
    expect(defaultPolicy.isExcluded({ url: "//localhost/README.md" })).toBe(false);
    expect(defaultPolicy.isMemoryExcluded({ sourceUri: "//localhost/README.md" })).toBe(false);
    expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: "Visit //localhost/README.md" })).toBe(false);

    // 2. Percent-encoded whitespace (%20) in userinfo + %2f path preservation
    expect(isBankingUrl("//user%20name:p%40ss@chase.com%2faccounts")).toBe(true);
    expect(isBankingUrl("//user%20name:p%40ss@ch%61se.com%2faccounts")).toBe(true);
    expect(defaultPolicy.isExcluded({ url: "//user%20name:p%40ss@chase.com%2faccounts" })).toBe(true);
    expect(defaultPolicy.isMemoryExcluded({ sourceUri: "//user%20name:p%40ss@chase.com%2faccounts" })).toBe(true);
    expect(
      defaultPolicy.isMemoryExcluded({ tags: ["uri://user%20name:p%40ss@ch%61se.com%2faccounts"] }),
    ).toBe(true);

    const spaceCustom = "//user%20name:p%40ss@custom-portal.internal%2faccounts";
    expect(customPolicy.isExcluded({ url: spaceCustom })).toBe(true);
    expect(customPolicy.isMemoryExcluded({ sourceUri: spaceCustom })).toBe(true);
    expect(customPolicy.isMemoryExcluded({ tags: [`uri:${spaceCustom}`] })).toBe(true);
    expect(customPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${spaceCustom}` })).toBe(true);
    const spaceRefs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${spaceCustom}` });
    expect(spaceRefs.some((r) => r.isUrlField && r.ref === spaceCustom)).toBe(true);
    // Non-matching path under same custom host stays unblocked by /accounts/*
    expect(
      customPolicy.isMemoryExcluded({ sourceUri: "//user%20name:p%40ss@custom-portal.internal%2fpublic" }),
    ).toBe(false);

    // 3. Empty userinfo //@host
    for (const emptyUserUrl of ["//@chase.com%2faccounts", "//@chase.com/accounts"]) {
      expect(isBankingUrl(emptyUserUrl), emptyUserUrl).toBe(true);
      expect(defaultPolicy.isExcluded({ url: emptyUserUrl }), emptyUserUrl).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: emptyUserUrl }), `src:${emptyUserUrl}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ tags: [`uri:${emptyUserUrl}`] }), `tag:${emptyUserUrl}`).toBe(
        true,
      );
      const emptyRefs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${emptyUserUrl}` });
      expect(emptyRefs.some((r) => r.isUrlField && r.ref === emptyUserUrl), `refs:${emptyUserUrl}`).toBe(
        true,
      );
    }

    // 4. Raw %2F / %3F / %23 / %5C inside userinfo preserved before authority/host extraction
    for (const slashUserUrl of [
      "//user%2Fname:p%40ss@chase.com%2faccounts",
      "//user%2Fname:p%40ss%40chase.com%2faccounts",
      "//user%3Fname@chase.com%2faccounts",
      "//user%23name@chase.com%2faccounts",
      "//user%5Cname@chase.com%2faccounts",
      "https://user%2Fname:p%40ss@chase.com%2faccounts",
    ]) {
      expect(extractHostnameFromUrlLike(slashUserUrl), `host:${slashUserUrl}`).toBe("chase.com");
      expect(isBankingUrl(slashUserUrl), `bank:${slashUserUrl}`).toBe(true);
      expect(defaultPolicy.isExcluded({ url: slashUserUrl }), `excl:${slashUserUrl}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: slashUserUrl }), `src:${slashUserUrl}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ tags: [`uri:${slashUserUrl}`] }), `tag:${slashUserUrl}`).toBe(
        true,
      );
    }
    // Userinfo containing a banking domain before @ must not produce a false-positive on benign host
    expect(extractHostnameFromUrlLike("//chase.com%2fname@example.com/public")).toBe("example.com");
    expect(isBankingUrl("//chase.com%2fname@example.com/public")).toBe(false);
    expect(defaultPolicy.isExcluded({ url: "//chase.com%2fname@example.com/public" })).toBe(false);

    // 5. Benign POSIX/comment/malformed negative controls
    for (const benign of [
      "// TODO: fix",
      "/var/www/README.md",
      "//usr/bin/env",
      "//localhost-dev/login",
      "//user:p@ss@example.com:99999/docs",
      "//example.com:99999/docs",
      "docs.astranavi.local",
      "",
      "%ZZ",
      "//%ZZ/foo",
      "%E0%A4%A",
    ]) {
      expect(isBankingUrl(benign), `benignBank:${benign}`).toBe(false);
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: benign }), `benignSrc:${benign}`).toBe(false);
      if (benign) {
        expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `See ${benign}` }), `benignExc:${benign}`).toBe(
          false,
        );
      }
    }
    expect(
      extractMemoryPathRefs({ sourceExcerpt: "Run //usr/bin/env and // TODO: fix and /var/www/README.md" }).filter(
        (r) => r.isUrlField,
      ),
    ).toEqual([]);

    // 6. MemoryStore.save rejection + retroactive Recall suppression
    const mem = new MemoryStore(join(root, "i9-mem.json"), undefined, { exclusionPolicy: customPolicy });
    await mem.load();
    await expect(
      mem.save({
        kind: "fact",
        text: "Localhost secret",
        tags: ["uri://user:p%40ss@localhost%2flogin"],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await expect(
      mem.save({
        kind: "fact",
        text: "Portal secret",
        tags: [`uri:${spaceCustom}`],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });

    // Retroactive suppression after saving before rule existed
    const retroPolicy = new ExclusionPolicy({ home, workspace: home });
    const retroMem = new MemoryStore(join(root, "i9-retro.json"), undefined, { exclusionPolicy: retroPolicy });
    await retroMem.load();
    await retroMem.save({
      kind: "fact",
      text: "RETRO_IPV6 secret",
      tags: ["uri://user:p%40ss@[::1]%2flogin"],
    });
    await retroMem.save({
      kind: "fact",
      text: "RETRO_SPACE_PORTAL secret",
      tags: [`uri:${spaceCustom}`],
    });
    retroPolicy.addRule({ urls: ["[::1]", "https://custom-portal.internal/accounts/*"] });
    const retroRecall = new Recall(retroMem, dummyEmbedder, undefined, { exclusionPolicy: retroPolicy });
    expect((await retroRecall.unifiedSearch("RETRO_IPV6")).memories).toEqual([]);
    expect((await retroRecall.unifiedSearch("RETRO_SPACE_PORTAL")).memories).toEqual([]);

    // 7. ReDoS linear timing check with *@ up to n=20000
    const redosStart = performance.now();
    for (const bad of [
      `//${"a".repeat(20000)}`,
      `//${"a@".repeat(20000)}!`,
      `//${"a.b@".repeat(20000)}b`,
      `//${"@".repeat(20000)}!`,
    ]) {
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: bad })).toBe(false);
      expect(extractMemoryPathRefs({ sourceExcerpt: `Visit ${bad}` }).filter((r) => r.isUrlField)).toEqual([]);
    }
    expect(performance.now() - redosStart).toBeLessThan(1500);
  });

  it("extracts and blocks encoded URL prefixes with encoded userinfo delimiters and path-scoped IPv4-mapped IPv6 rules symmetrically", async () => {
    const root = await makeTempDir("astra-excl-i10-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const defaultPolicy = new ExclusionPolicy({ home, workspace: home });

    // 1. Encoded URL prefixes + encoded authority delimiters in userinfo (%2F/%3F/%23/%5C)
    const encPrefixUrls = [
      "https%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "http%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "https%3A%2F%2Fuser%3Fname:p%40ss@chase.com%2faccounts",
      "https%3a%2f%2fuser%23name:p%40ss@chase.com%2faccounts",
      "https%3a%2f%2fuser%5Cname:p%40ss@chase.com%2faccounts",
      "https%253a%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts",
      "https:%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2F%2Fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%3Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%23name:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%5Cname:p%40ss@chase.com%2faccounts",
      "%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts",
    ];
    for (const url of encPrefixUrls) {
      expect(isBankingUrl(url), `bank:${url}`).toBe(true);
      expect(defaultPolicy.isExcluded({ url }), `excl:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: url }), `src:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ tags: [`uri:${url}`] }), `tag:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${url}` }), `exc:${url}`).toBe(true);

      const refs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${url}`, tags: [`uri:${url}`] });
      expect(
        refs.some(
          (r) =>
            r.isUrlField &&
            r.ref.includes("chase.com%2faccounts") &&
            (r.ref.startsWith("https://") || r.ref.startsWith("http://") || r.ref.startsWith("//")),
        ),
        `intactRef:${url}`,
      ).toBe(true);

      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Visit ${url}`, buckets);
      expect(
        [...buckets.urls].some((u) => extractHostnameFromUrlLike(u) === "chase.com"),
        `collectHost:${url}`,
      ).toBe(true);
    }

    // Benign controls remain unblocked & non-URL
    for (const benign of [
      "/var/www/README.md",
      "//usr/bin/env",
      "// TODO: fix",
      "%2fvar%2fwww%2fREADME.md",
    ]) {
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `See ${benign}` }), `benign:${benign}`).toBe(false);
      expect(
        extractMemoryPathRefs({ sourceExcerpt: `See ${benign}` }).filter((r) => r.isUrlField),
        `benignUrlRefs:${benign}`,
      ).toEqual([]);
    }

    // 2. Path-scoped IPv4-mapped IPv6 & canonicalized IPv6 rules (symmetric)
    const mappedToHex = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["https://[::ffff:127.0.0.1]/login*"],
    });
    const hexToMapped = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["https://[::ffff:7f00:1]/login*"],
    });
    const canonical2001 = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["https://[2001:db8:0:0::1]/login*"],
    });
    const portScoped = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["https://[::ffff:127.0.0.1]:8443/login*"],
    });

    for (const v6Url of [
      "https://[::ffff:7f00:1]/login",
      "https://[::ffff:127.0.0.1]/login",
      "https://[0:0:0:0:0:ffff:7f00:1]/login",
      "//user:p%40ss@[::ffff:7f00:1]%2flogin",
      "//user:p%40ss@[::ffff:127.0.0.1]%2flogin",
      "https%3a%2f%2fuser%2Fname:p%40ss@[::ffff:7f00:1]%2flogin",
      "%2f%2fuser%2Fname:p%40ss@[::ffff:7f00:1]%2flogin",
      "https://[::ffff:7f00:1]:8443/login",
    ]) {
      expect(mappedToHex.isExcluded({ url: v6Url }), `mappedToHex:${v6Url}`).toBe(true);
      expect(hexToMapped.isExcluded({ url: v6Url }), `hexToMapped:${v6Url}`).toBe(true);
      expect(mappedToHex.isMemoryExcluded({ sourceExcerpt: `Visit ${v6Url}` }), `exc:${v6Url}`).toBe(true);
    }

    for (const benignV6 of [
      "https://[::ffff:7f00:1]/public",
      "https://[::ffff:127.0.0.1]/public",
      "https://[::1]/login",
      "https://[::ffff:0:7f00:1]/login",
    ]) {
      expect(mappedToHex.isExcluded({ url: benignV6 }), `benignMapped:${benignV6}`).toBe(false);
      expect(hexToMapped.isExcluded({ url: benignV6 }), `benignHex:${benignV6}`).toBe(false);
    }

    expect(canonical2001.isExcluded({ url: "https://[2001:db8::1]/login" })).toBe(true);
    expect(canonical2001.isExcluded({ url: "//user:p%40ss@[2001:db8::1]%2flogin" })).toBe(true);
    expect(canonical2001.isExcluded({ url: "https://[2001:db8::1]/public" })).toBe(false);
    expect(portScoped.isExcluded({ url: "https://[::ffff:7f00:1]:8443/login" })).toBe(true);
    expect(portScoped.isExcluded({ url: "https://[::ffff:7f00:1]/login" })).toBe(false);

    // MemoryStore.save rejection + retroactive Recall suppression on path-scoped IPv4-mapped IPv6
    const mem = new MemoryStore(join(root, "i10-v6.json"), undefined, { exclusionPolicy: mappedToHex });
    await mem.load();
    await expect(
      mem.save({
        kind: "fact",
        text: "Mapped IPv6 secret",
        tags: ["uri:https://[::ffff:7f00:1]/login"],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await expect(
      mem.save({
        kind: "fact",
        text: "Mapped IPv6 proto secret",
        tags: ["uri://user:p%40ss@[::ffff:7f00:1]%2flogin"],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });

    const retroPolicy = new ExclusionPolicy({ home, workspace: home });
    const retroMem = new MemoryStore(join(root, "i10-retro.json"), undefined, { exclusionPolicy: retroPolicy });
    await retroMem.load();
    await retroMem.save({
      kind: "fact",
      text: "RETRO_V6_MAPPED secret",
      tags: ["uri:https://[::ffff:7f00:1]/login"],
    });
    retroPolicy.addRule({ urls: ["https://[::ffff:127.0.0.1]/login*"] });
    const retroRecall = new Recall(retroMem, dummyEmbedder, undefined, { exclusionPolicy: retroPolicy });
    expect((await retroRecall.unifiedSearch("RETRO_V6_MAPPED")).memories).toEqual([]);

    // ReDoS linear timing check for encoded prefix patterns up to n=20000
    const encRedosStart = performance.now();
    for (const bad of [
      `https${"%25".repeat(20000)}2f`,
      `%2f%2f${"a@".repeat(20000)}!`,
      `https%3a%2f%2f${"a@".repeat(20000)}!`,
    ]) {
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${bad}` })).toBe(false);
    }
    expect(performance.now() - encRedosStart).toBeLessThan(1500);
  });

  it("blocks half-encoded protocol-relative prefixes and schemeless path-scoped / host:port IPv6 and domain rules without ReDoS", async () => {
    const root = await makeTempDir("astra-excl-i11-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const defaultPolicy = new ExclusionPolicy({ home, workspace: home });

    // 1. Half-encoded protocol-relative prefixes (/%2f, %2f/, /%252f, %252f/, /%5c, %5c/, \%5c, %5c\)
    const halfEncUrls = [
      "/%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f/user%2Fname:p%40ss@chase.com%2faccounts",
      "/%252fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%252f/user%2Fname:p%40ss@chase.com%2faccounts",
      "/%5cuser%2Fname:p%40ss@chase.com%2faccounts",
      "%5c/user%2Fname:p%40ss@chase.com%2faccounts",
      "\\%5cuser%2Fname:p%40ss@chase.com%2faccounts",
      "%5c\\user%2Fname:p%40ss@chase.com%2faccounts",
    ];
    for (const url of halfEncUrls) {
      expect(isBankingUrl(url), `bank:${url}`).toBe(true);
      expect(defaultPolicy.isExcluded({ url }), `excl:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceUri: url }), `src:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ tags: [`uri:${url}`] }), `tag:${url}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `Visit ${url}` }), `exc:${url}`).toBe(true);

      const refs = extractMemoryPathRefs({ sourceExcerpt: `Visit ${url}`, tags: [`uri:${url}`] });
      expect(
        refs.some(
          (r) =>
            r.isUrlField &&
            r.ref.includes("chase.com%2faccounts") &&
            r.ref.startsWith("//"),
        ),
        `intactRef:${url}`,
      ).toBe(true);

      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Visit ${url}`, buckets);
      expect(
        [...buckets.urls].some((u) => extractHostnameFromUrlLike(u) === "chase.com"),
        `collectHost:${url}`,
      ).toBe(true);
    }

    // Benign POSIX controls remain unblocked & non-URL
    for (const benign of [
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "%2f/usr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
      "/%2fvar/www/README.md",
      "// TODO: fix",
    ]) {
      expect(isBankingUrl(benign), `benignBank:${benign}`).toBe(false);
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: `See ${benign}` }), `benignExc:${benign}`).toBe(false);
      expect(
        extractMemoryPathRefs({ sourceExcerpt: `See ${benign}` }).filter((r) => r.isUrlField),
        `benignUrlRefs:${benign}`,
      ).toEqual([]);
    }

    // 2. Schemeless path-scoped & host:port IPv6/domain rules
    const v6NoScheme = new ExclusionPolicy({ home, workspace: home, urls: ["[::ffff:127.0.0.1]/login*"] });
    const v6NoSchemeHex = new ExclusionPolicy({ home, workspace: home, urls: ["[::ffff:7f00:1]/login*"] });
    const v62001 = new ExclusionPolicy({ home, workspace: home, urls: ["[2001:db8:0:0::1]/login*"] });
    const v6PortPath = new ExclusionPolicy({ home, workspace: home, urls: ["[::ffff:127.0.0.1]:8443/login*"] });
    const v6HostPort = new ExclusionPolicy({ home, workspace: home, urls: ["[::ffff:127.0.0.1]:8443"] });
    const domPath = new ExclusionPolicy({ home, workspace: home, urls: ["example.com/login*"] });
    const domHostPort = new ExclusionPolicy({ home, workspace: home, urls: ["example.com:8443"] });
    const wildDomPath = new ExclusionPolicy({ home, workspace: home, urls: ["*.example.com/login*"] });

    for (const target of [
      "https://[::ffff:7f00:1]/login",
      "http://[::ffff:7f00:1]/login",
      "https://[::ffff:127.0.0.1]/login",
      "//[::ffff:7f00:1]/login",
      "/%2fuser%2Fname:p%40ss@[::ffff:7f00:1]%2flogin",
    ]) {
      expect(v6NoScheme.isExcluded({ url: target }), `v6NoScheme:${target}`).toBe(true);
      expect(v6NoSchemeHex.isExcluded({ url: target }), `v6NoSchemeHex:${target}`).toBe(true);
    }
    expect(v6NoScheme.isExcluded({ url: "https://[::ffff:7f00:1]/public" })).toBe(false);
    expect(v6NoScheme.isExcluded({ url: "https://[::1]/login" })).toBe(false);

    expect(v62001.isExcluded({ url: "https://[2001:db8::1]/login" })).toBe(true);
    expect(v62001.isExcluded({ url: "https://[2001:db8::1]/public" })).toBe(false);

    expect(v6PortPath.isExcluded({ url: "https://[::ffff:7f00:1]:8443/login" })).toBe(true);
    expect(v6PortPath.isExcluded({ url: "https://[::ffff:7f00:1]:9443/login" })).toBe(false);
    expect(v6PortPath.isExcluded({ url: "https://[::ffff:7f00:1]/login" })).toBe(false);

    expect(v6HostPort.isExcluded({ url: "https://[::ffff:7f00:1]:8443/login" })).toBe(true);
    expect(v6HostPort.isExcluded({ url: "//[::ffff:7f00:1]:8443/login" })).toBe(true);
    expect(v6HostPort.isExcluded({ url: "https://[::ffff:127.0.0.1]:8443" })).toBe(true);
    expect(v6HostPort.isExcluded({ url: "https://[::ffff:7f00:1]:9443/login" })).toBe(false);
    expect(v6HostPort.isExcluded({ url: "https://[::ffff:7f00:1]/login" })).toBe(false);
    expect(v6HostPort.isExcluded({ url: "https://[::1]:8443/login" })).toBe(false);

    expect(domPath.isExcluded({ url: "https://example.com/login" })).toBe(true);
    expect(domPath.isExcluded({ url: "http://example.com/login" })).toBe(true);
    expect(domPath.isExcluded({ url: "https://example.com/public" })).toBe(false);
    expect(domPath.isExcluded({ url: "https://evil-example.com/login" })).toBe(false);

    expect(domHostPort.isExcluded({ url: "https://example.com:8443/login" })).toBe(true);
    expect(domHostPort.isExcluded({ url: "https://sub.example.com:8443/login" })).toBe(true);
    expect(domHostPort.isExcluded({ url: "https://example.com:9443/login" })).toBe(false);
    expect(domHostPort.isExcluded({ url: "https://example.com/login" })).toBe(false);
    expect(domHostPort.isExcluded({ url: "https://evil-example.com:8443/login" })).toBe(false);

    expect(wildDomPath.isExcluded({ url: "https://sub.example.com/login" })).toBe(true);
    expect(wildDomPath.isExcluded({ url: "https://evil.com/a.example.com/login" })).toBe(false);

    // MemoryStore.save & retroactive Recall suppression with schemeless IPv6 path/host:port rules
    const mem = new MemoryStore(join(root, "i11-v6.json"), undefined, { exclusionPolicy: v6NoScheme });
    await mem.load();
    await expect(
      mem.save({
        kind: "fact",
        text: "Schemeless IPv6 secret",
        tags: ["uri:https://[::ffff:7f00:1]/login"],
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });

    const retroPolicy = new ExclusionPolicy({ home, workspace: home });
    const retroMem = new MemoryStore(join(root, "i11-retro.json"), undefined, { exclusionPolicy: retroPolicy });
    await retroMem.load();
    await retroMem.save({
      kind: "fact",
      text: "RETRO_I11_NOSCHEME_V6 secret",
      tags: ["uri:https://[::ffff:7f00:1]/login"],
    });
    await retroMem.save({
      kind: "fact",
      text: "RETRO_I11_HOSTPORT_V6 secret",
      tags: ["uri:https://[::ffff:7f00:1]:8443/api"],
    });
    retroPolicy.addRule({ urls: ["[::ffff:127.0.0.1]/login*", "[::ffff:127.0.0.1]:8443"] });
    const retroRecall = new Recall(retroMem, dummyEmbedder, undefined, { exclusionPolicy: retroPolicy });
    expect((await retroRecall.unifiedSearch("RETRO_I11_NOSCHEME_V6")).memories).toEqual([]);
    expect((await retroRecall.unifiedSearch("RETRO_I11_HOSTPORT_V6")).memories).toEqual([]);

    // 3. O(n) linear timing for TEXT_REF_PATTERNS[6] on long uninterrupted [A-Za-z0-9_.-] runs after https://
    const t6Payloads = [
      `https%3a%2f%2f${"a".repeat(20000)}@chase.com`,
      `https://${"a".repeat(20000)}@chase.com`,
      `/%2f${"a".repeat(20000)}@chase.com`,
    ];
    for (const payload of t6Payloads) {
      expect(extractMemoryPathRefs({ sourceExcerpt: payload }).some((r) => r.isUrlField)).toBe(true);
    }
    // At its fastest: a pause on a busy machine is not the scan's own cost.
    const scanning = (): void => {
      for (const payload of t6Payloads) extractMemoryPathRefs({ sourceExcerpt: payload });
    };
    expect(fastestRunMs(scanning, 250)).toBeLessThan(250);
  });

  it("Tier-5 T5-01..T5-04: normalizes arbitrary label:/%2f prefixes, avoids O(n^3) delimiter DoS, scopes urlGlobToRegExp authority wildcards, and avoids hyphen-split domain false positives", async () => {
    const root = await makeTempDir("astra-excl-t5-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const defaultPolicy = new ExclusionPolicy({ home, workspace: home });

    // T5-01: Arbitrary <label>:/%2f... emits isUrlField: true (`//...`) and triggers URL exclusions
    for (const label of ["target", "link", "href", "note", "custom-x", "a1"]) {
      const payload = `${label}:/%2fchase.com/login`;
      const refs = extractMemoryPathRefs({ sourceExcerpt: payload });
      expect(
        refs.some((r) => r.isUrlField && r.ref === "//chase.com/login"),
        `refs:${payload}`,
      ).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ sourceExcerpt: payload }), `exc:${payload}`).toBe(true);
      expect(defaultPolicy.isMemoryExcluded({ tags: [payload] }), `tag:${payload}`).toBe(true);

      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(payload, buckets);
      expect([...buckets.urls]).toContain("//chase.com/login");
    }
    // Encoded colon label (`target%3a/%2f...`) also normalizes to URL ref
    expect(
      extractMemoryPathRefs({ sourceExcerpt: "target%3a/%2fchase.com/login" }).some(
        (r) => r.isUrlField && r.ref.includes("chase.com"),
      ),
    ).toBe(true);
    // `file:/%2f...` remains a path (never misclassified as an HTTP/protocol-relative URL)
    expect(
      extractMemoryPathRefs({ sourceExcerpt: "file:/%2fetc/passwd" }).filter((r) => r.isUrlField),
    ).toEqual([]);

    // T5-02: O(n^3) CPU DoS fixed — a long run of `:/a` costs time that grows with it, not
    // faster (measured as growth, not against a budget in ms: a busy Windows PC took 153 ms
    // over a 150 ms one), while a secret path inside such a run is still found. Measured where
    // a square shows: below some 2,000 repeats the counting of a dense token's inner matches,
    // one by one for each of them, still looked linear, and a peer's 96 KB took half a second.
    const sizes = { small: 2000, large: 8000 };
    const growths = [
      measureGrowth(
        "run of `:/a`",
        (n) => ({ sourceExcerpt: ":/a".repeat(n) }),
        (memory) => extractMemoryPathRefs(memory),
        sizes,
      ),
      measureGrowth(
        "run of `:/a` around a secret path",
        (n) => ({ sourceExcerpt: `${":/a".repeat(n)}:~/.ssh/id_rsa${":/b".repeat(n)}` }),
        (memory) => extractMemoryPathRefs(memory),
        sizes,
      ),
    ];
    expect(superLinear(growths)).toEqual([]);
    const dosRefs = extractMemoryPathRefs({ sourceExcerpt: ":/a".repeat(1000) });
    expect(dosRefs.length).toBeGreaterThan(0);
    const hiddenSshRefs = extractMemoryPathRefs({
      sourceExcerpt: `${":/a".repeat(1000)}:~/.ssh/id_rsa${":/b".repeat(1000)}`,
    });
    expect(hiddenSshRefs.some((r) => !r.isUrlField && r.ref === "~/.ssh/id_rsa")).toBe(true);
    expect(
      defaultPolicy.isMemoryExcluded({
        sourceExcerpt: `${":/a".repeat(500)}:target:/%2fchase.com/login${":/b".repeat(500)}`,
      }),
    ).toBe(true);

    // T5-03: urlGlobToRegExp authority wildcard `*` stops at `/`, `?`, and `#`
    const globPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["*.example.com?secret=1", "*.example.com#frag", "https://*.example.com"],
    });
    expect(globPolicy.isExcluded({ url: "https://evil.com/x?a=b.example.com?secret=1" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://evil.com/foo.example.com?secret=1" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://evil.com/x#a.example.com#frag" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://evil.com/foo.example.com#frag" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://evil.com/redirect?to=https://a.example.com" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://evil.com/a.example.com" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://sub.example.com/secret=1" })).toBe(false);
    expect(globPolicy.isExcluded({ url: "https://sub.example.com?secret=1" })).toBe(true);
    expect(globPolicy.isExcluded({ url: "https://sub.example.com#frag" })).toBe(true);
    expect(globPolicy.isExcluded({ url: "https://sub.example.com" })).toBe(true);

    // T5-04: DOMAIN_CANDIDATE_RE does not split hyphenated lookalike hosts; collectUrlForms handles :443\login
    expect(extractDomainCandidates("foo/evil-chase.com")).toEqual([]);
    expect(extractDomainCandidates("https://evil-chase.com/a")).toEqual([]);
    expect(extractDomainCandidates("evil-chase.com")).toEqual(["evil-chase.com"]);
    expect(defaultPolicy.isMemoryExcluded({ text: "visit foo/evil-chase.com" })).toBe(false);
    expect(defaultPolicy.isMemoryExcluded({ text: "visit https://evil-chase.com/a" })).toBe(false);

    const port443Policy = new ExclusionPolicy({ home, workspace: home, urls: ["example.com:443"] });
    expect(port443Policy.isExcluded({ url: "https://example.com:443\\login" })).toBe(true);
    expect(port443Policy.isExcluded({ url: "https://example.com:8443\\login" })).toBe(false);
  });

  it("Tier-5 GAP-2: blocks encoded multi-slash and scheme-label banking URL prefixes across isExcluded, isMemoryExcluded, MemoryStore.save, and PrivacyDefaults without benign false positives or ReDoS", async () => {
    const root = await makeTempDir("astra-excl-gap2-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({ home, workspace: home });
    const mem = new MemoryStore(join(root, "mem.json"), undefined, { exclusionPolicy: policy });
    await mem.load();

    const vectors = [
      "target:/%2f%2fchase.com/login",
      "url:/%2f%2fchase.com/login",
      "href:/%2f%2fchase.com/login",
      "target:/%2f%5cchase.com/login",
      "target:%2f%2f%2fchase.com/login",
      "target:/%252f%252fchase.com/login",
      "https:/%2f%2fchase.com/login",
      "https://%2fchase.com/login",
      "target:https:/%2f%2fchase.com/login",
      "https:/%2fchase.com/login",
      "http:/%2f%2fchase.com/login",
      "https://%5cchase.com/login",
    ];

    for (const u of vectors) {
      expect(isBankingUrl(u), `isBankingUrl:${u}`).toBe(true);
      expect(extractHostnameFromUrlLike(u), `host:${u}`).toBe("chase.com");
      expect(policy.isExcluded({ url: u }), `isExcluded(url):${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ text: `chase secret ${u}` }), `memText:${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceExcerpt: u }), `memExcerpt:${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceUri: u }), `memUri:${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [u] }), `memTag:${u}`).toBe(true);

      await expect(
        mem.save({
          kind: "fact",
          text: `chase secret token ${u}`,
          source: "explicit",
          ownerConfirmed: true,
        }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    for (const benign of [
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
    ]) {
      expect(isBankingUrl(benign), `benignBank:${benign}`).toBe(false);
      expect(policy.isExcluded({ url: benign }), `benignExcl:${benign}`).toBe(false);
      expect(policy.isMemoryExcluded({ text: `See ${benign}` }), `benignMem:${benign}`).toBe(false);
    }
    expect(
      extractMemoryPathRefs({ sourceExcerpt: "file:///tmp/pub/readme.md" }).some(
        (r) => r.ref === "file://tmp/pub/readme.md",
      ),
    ).toBe(false);

    // Not excluded, and linear: growth from k = 1000 to 4000, not a budget in ms (a Windows PC
    // took 129 ms of a 100 ms budget with nothing wrong).
    expectLinearAndNotExcluded(policy, [
      [":/a run", (k) => ":/a".repeat(k)],
      ["backslash run", (k) => "\\".repeat(2 * k)],
    ]);
  });

  it("Tier-5 GAP-3 & GAP-4: blocks hex-encoded %25%32%66 / multi-label URLs and WHATWG ASCII whitespace (\\t/\\n/\\r) inside URLs without breaking benign multi-line prose or O(n) bounds", async () => {
    const root = await makeTempDir("astra-excl-gap3-gap4-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["https://secret.example.org/vault/*"],
    });
    const mem = new MemoryStore(join(root, "mem.json"), undefined, { exclusionPolicy: policy });
    await mem.load();

    // GAP-3: hex-encoded slashes/colons & multi-label prefixes
    const gap3Vectors = [
      "https://%25%32%66chase.com/login",
      "https://%25%35%63chase.com/login",
      "https://%25%32%66%63hase.com/login",
      "https%25%33%61%25%32%66%25%32%66chase.com/login",
      "target:/%25%32%66%25%32%66chase.com/login",
      "target%25%33%61/%25%32%66%25%32%66chase.com/login",
      "target:url://chase.com/login",
      "target:url:/%2f%2fchase.com/login",
      "target:url:/%25%32%66%25%32%66chase.com/login",
      "a:b:https://chase.com/login",
      "a%3ab%3ahttps%3a%2f%2fchase.com/login",
      "a%25%33%61b%25%33%61https%25%33%61/%25%32%66%25%32%66chase.com/login",
      "https://evil.com%25%34%30chase.com/login",
    ];
    for (const u of gap3Vectors) {
      expect(extractHostnameFromUrlLike(u), `host:${u}`).toBe("chase.com");
      expect(isBankingUrl(u), `bank:${u}`).toBe(true);
      expect(policy.isExcluded({ url: u }), `excl:${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ text: `Visit ${u}` }), `mem:${u}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceUri: u }), `uri:${u}`).toBe(true);
      await expect(
        mem.save({ kind: "fact", text: `Saved ${u}`, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }
    expect(extractHostnameFromUrlLike("//chase.com%2fname@example.com/public")).toBe("example.com");
    expect(isBankingUrl("//chase.com%2fname@example.com/public")).toBe(false);

    // GAP-4: WHATWG ASCII whitespace (\t, \n, \r) inside schemed & protocol-relative URLs
    const gap4Texts = [
      "Login at https://cha\tse.com/login",
      "Login at https://cha\nse.com/login",
      "Login at https://cha\r\nse.com/login",
      "Login at http://cha\tse.com/login",
      "Login at target://cha\tse.com/login",
      "Login at target:url://cha\tse.com/login",
      "Login at //cha\tse.com/login",
      "Login at h\tttps://cha\tse.com/login",
      "Login at https:/\t/cha\tse.com/login",
      "Check\thttps://cha\tse.com/login",
      "Visit https://example.com\nhttps://cha\tse.com/login",
      "Login at https://secret.example.org/vau\tlt/keys",
    ];
    for (const txt of gap4Texts) {
      expect(policy.isMemoryExcluded({ text: txt }), `gap4Text:${JSON.stringify(txt)}`).toBe(true);
      expect(
        policy.isMemoryExcluded({ sourceExcerpt: txt }),
        `gap4Excerpt:${JSON.stringify(txt)}`,
      ).toBe(true);
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(txt, buckets);
      expect(
        [...buckets.urls].some((u) => policy.isExcluded({ url: u })),
        `gap4Signals:${JSON.stringify(txt)}`,
      ).toBe(true);
      await expect(
        mem.save({ kind: "fact", text: txt, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    // Positive controls: benign multi-line/tabbed prose, POSIX paths, and file:// URIs stay unblocked
    for (const benign of [
      "Visit https://example.com\nand read docs",
      "https://safe.com\tnotes",
      "Visit https://secret.example.org/docs\nand read notes",
      "// TODO: fix\nSee /var/www/README.md",
      "See //usr/bin/env and /%2fusr/bin/env",
      "file:///tmp/pub/readme.md",
    ]) {
      expect(policy.isMemoryExcluded({ text: benign }), `benign:${JSON.stringify(benign)}`).toBe(
        false,
      );
    }
    const savedBenign = await mem.save({
      kind: "fact",
      text: "Visit https://example.com\nand read docs",
      provenanceClass: "owner_direct",
    });
    expect(savedBenign.memory.id).toBeTruthy();

    // Preserves O(n) linear runtime on dense delimiter & tab-in-URL ReDoS payloads
    expectLinearAndNotExcluded(policy, [
      ["k x ':/a'", (k) => ":/a".repeat(k)],
      ["k x 'a:' then '//example.com'", (k) => "a:".repeat(k) + "//example.com"],
      ["'https:', 5k x '%25', 'x'", (k) => `https:${"%25".repeat(5 * k)}x`],
      ["'target:', 2k x '/%2f', 'x'", (k) => `target:${"/%2f".repeat(2 * k)}x`],
      ["k x 'https://a<tab>b'", (k) => "https://a\tb".repeat(k)],
    ]);
  });

  it("keeps the cost of its checks linear in a long run of one character: dots in a host, slashes in a URL's path, punctuation after a path", async () => {
    const root = await makeTempDir("astra-excl-runs-");
    const home = join(root, "home");
    await mkdir(join(home, ".ssh"), { recursive: true });
    const policy = new ExclusionPolicy({
      home,
      workspace: home,
      paths: ["~/finance/**"],
      urls: ["https://secret.example.org/vault/*"],
    });
    const url = (input: string): void => {
      policy.isExcluded({ url: input });
    };
    const text = (input: string): void => {
      policy.isMemoryExcluded({ text: input });
    };
    // Trimming a run at the end with `replace(/\.+$/)` or `replace(/\/+$/)` costs the square of a
    // run that is not at the end: 4000 dots in a host took 16 times as long as 1000.
    const sizes = { small: 1000, large: 4000 };
    const dots = (k: number): string => ".".repeat(k);
    const slashes = (k: number): string => "/".repeat(k);
    const growths = [
      measureGrowth("dots in a URL's host", (k) => `https://a${dots(k)}b/`, url, sizes),
      measureGrowth("...and a port", (k) => `https://a${dots(k)}b:8080/`, url, sizes),
      measureGrowth("...in a text", (k) => `see https://a${dots(k)}b/ now`, text, sizes),
      measureGrowth("slashes in a URL's path", (k) => `https://e.com/a${slashes(k)}x`, url, sizes),
      measureGrowth("...in a text", (k) => `see https://e.com/a${slashes(k)}x now`, text, sizes),
    ];
    // Stripping the punctuation after a path with a nested repetition doubled its cost with each
    // dot (20 dots took 130 ms, 40 would take days): small sizes, so that coming back it fails
    // rather than stops the run.
    const few = { small: 10, large: 20 };
    growths.push(measureGrowth("dots after a path", (k) => `see /tmp/a${dots(k)}x now`, text, few));
    expect(superLinear(growths)).toEqual([]);
  });

  it("strips the punctuation and labels after a path exactly as the expression it replaces did", () => {
    // The expression it replaced, safe on these: none is longer than 12 characters.
    const old = (ref: string): string =>
      ref.replace(/(?:[.?!|@&#+$*:=^]+|(?:path|uri|url):)+$/i, "");
    const alphabet = [..."./:?!=^*$|@&#+x aPAThHuUrRiIlL\\-"];
    let seed = 20261205;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const cases = [
      "",
      "/tmp/a",
      "/tmp/a.",
      "/tmp/a...",
      "/tmp/a?!",
      "/tmp/apath:",
      "/tmp/a.PATH:url:.",
      "/tmp/a.Uri:",
      "/tmp/apat:",
      "path:",
      "...",
      "a.b",
      "/tmp/a.x",
    ];
    for (let i = 0; i < 20_000; i += 1) {
      cases.push(Array.from({ length: next(13) }, () => alphabet[next(alphabet.length)]).join(""));
    }
    for (const ref of cases) {
      expect(stripTrailingRefPunctuation(ref), JSON.stringify(ref)).toBe(old(ref));
    }
  });

  it("Tier-5 GAP-5: blocks WHATWG whitespace (\\t/\\r/\\n), wrapper labels, and nested hex-encoded file: URIs while preserving file:///tmp/pub/readme.md, benign POSIX paths, and O(n) runtime", async () => {
    const root = await makeTempDir("astra-excl-gap5-");
    const home = join(root, "home");
    await mkdir(join(home, ".ssh"), { recursive: true });
    await mkdir(join(home, "finance"), { recursive: true });

    const policy = new ExclusionPolicy({
      home,
      workspace: home,
      paths: ["~/finance/**"],
    });
    const mem = new MemoryStore(join(root, "mem.json"), undefined, { exclusionPolicy: policy });
    await mem.load();

    const homeNoLeadingSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoLeadingSlash.replace(/\//g, "\\");
    const gap5Vectors = [
      `f\tile://${home}/.ssh/id_rsa`,
      `f\rile://${home}/.ssh/id_rsa`,
      `f\nile://${home}/.ssh/id_rsa`,
      `f\r\nile://${home}/.ssh/id_rsa`,
      `file://${home}/fi\tnance/q4.csv`,
      `file://${home}/fi\nnance/q4.csv`,
      `target:file://${home}/.ssh/id_rsa`,
      `a:b:file://${home}/.ssh/id_rsa`,
      `target:file://${home}/fi\tnance/q4.csv`,
      `file%3a///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file%253a///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file%25%33%61///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `target:file%25%33%61///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:/%2f%2f${homeNoLeadingSlash}/.ssh/id_rsa`,
      `f\tile%25%33%61///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:~/fi\tnance/q4.csv`,
      `file:\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `f\tile:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `target:file:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:%5c%5c%5c${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:%25%35%63%25%35%63%25%35%63${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      `file:/\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file%253a\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeBs}\\fi\tnance\\q4.csv`,
    ];

    for (const v of gap5Vectors) {
      expect(policy.isExcluded({ url: v }), `isExcluded(url):${JSON.stringify(v)}`).toBe(true);
      expect(policy.isExcluded({ path: v }), `isExcluded(path):${JSON.stringify(v)}`).toBe(true);
      expect(policy.isMemoryExcluded({ text: `Check ${v}` }), `memText:${JSON.stringify(v)}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceExcerpt: v }), `memExcerpt:${JSON.stringify(v)}`).toBe(true);
      expect(policy.isMemoryExcluded({ sourceUri: v }), `memUri:${JSON.stringify(v)}`).toBe(true);
      expect(policy.isMemoryExcluded({ tags: [v] }), `memTag:${JSON.stringify(v)}`).toBe(true);

      const strBuckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(v, strBuckets);
      expect(strBuckets.paths.size, `strPaths:${JSON.stringify(v)}`).toBeGreaterThan(0);
      expect(strBuckets.urls.size, `strUrls:${JSON.stringify(v)}`).toBe(0);

      const objBuckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue({ url: v }, objBuckets);
      expect(objBuckets.paths.size, `objPaths:${JSON.stringify(v)}`).toBeGreaterThan(0);
      expect(objBuckets.urls.size, `objUrls:${JSON.stringify(v)}`).toBe(0);

      await expect(
        mem.save({ kind: "fact", text: `Save ${v}`, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    for (const prose of [
      `See!\nf\tile://${home}/.ssh/id_rsa`,
      `See\nf\tile://${home}/.ssh/id_rsa`,
      `See\nf\tile:/${home}/.ssh/id_rsa`,
      `See\nf\tile%25%33%61///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `See\nf\tile:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `See\nf\tile:\\\\\\${homeBs}\\.ssh\\id_rsa`,
    ]) {
      expect(policy.isMemoryExcluded({ text: prose }), `prose:${JSON.stringify(prose)}`).toBe(true);
      await expect(
        mem.save({ kind: "fact", text: prose, provenanceClass: "owner_direct" }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    // Critical preservation invariants
    expect(policy.isExcluded({ url: "file:///tmp/pub/readme.md" })).toBe(false);
    expect(policy.isExcluded({ path: "file:///tmp/pub/readme.md" })).toBe(false);
    expect(policy.isExcluded({ url: "file:\\\\\\tmp\\pub\\readme.md" })).toBe(false);
    expect(policy.isExcluded({ path: "file:\\\\\\tmp\\pub\\readme.md" })).toBe(false);
    expect(policy.isExcluded({ url: "\\\\server\\share\\public.txt" })).toBe(false);
    expect(policy.isExcluded({ path: "\\\\server\\share\\public.txt" })).toBe(false);
    expect(
      extractMemoryPathRefs({ sourceExcerpt: "file:///tmp/pub/readme.md" }).some(
        (r) => r.ref === "file://tmp/pub/readme.md",
      ),
    ).toBe(false);
    for (const benign of [
      "file:///tmp/pub/readme.md",
      "file:\\\\\\tmp\\pub\\readme.md",
      "\\\\server\\share\\public.txt",
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
      "Visit https://example.com\nand read docs",
      "https://safe.com\tnotes",
      "See\nfile:///tmp/pub/readme.md",
      "See\nfile:\\\\\\tmp\\pub\\readme.md",
    ]) {
      expect(policy.isMemoryExcluded({ text: benign }), `benign:${JSON.stringify(benign)}`).toBe(false);
    }

    // O(n) performance guard on dense file:// and file:\\\ + tab payloads
    expectLinearAndNotExcluded(policy, [
      ["k x ':/a'", (k) => ":/a".repeat(k)],
      ["'file://', k x 'a<tab>b'", (k) => `file://${"a\tb".repeat(k)}`],
      ["'file:\\\\\\', k x 'a<tab>b'", (k) => `file:\\\\\\${"a\tb".repeat(k)}`],
    ]);
  });

  it("Tier-5 GAP-8A: screens percent-decoded domains even when @ or %40 appears in text while avoiding false positives on email domains and URL userinfo", async () => {
    const root = await makeTempDir("astra-excl-gap8a-");
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const policy = new ExclusionPolicy({
      home,
      workspace: home,
      urls: ["secret-corp.internal"],
    });

    const blockedVectors = [
      "Email alice@example.com about ch%61se.com/login",
      "Contact alice@example.com re secret-corp%2einternal/admin",
      "User%40host check ch%61se.com/account",
      "From: alice%40example.com;ch%61se.com",
      "Notify alice@example.com?ch%61se.com/portal",
      "Email alice@example.com about %63hase.com",
      "Email alice@chase.com/login",
      "Visit //user:p%40ss@chase.com%2faccounts",
      "Visit //@chase.com/accounts",
    ];
    for (const vec of blockedVectors) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectOffMachinePrivacySignals([vec], buckets, policy);
      const violation = findExclusionPolicyViolation(buckets, policy);
      expect(violation, `blocked:${vec}`).not.toBeNull();
    }

    const benignVectors = [
      "Email alice@example.com about example.com/docs",
      "Email alice@chase.com",
      "Send mailto:alice@secret-corp.internal about docs.example.org/guide",
      "//user:p%40ss@example.com/public",
      "https://user:p%40ss@example.com/public",
      "User%40host check example.com/account",
    ];
    for (const vec of benignVectors) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectOffMachinePrivacySignals([vec], buckets, policy);
      const violation = findExclusionPolicyViolation(buckets, policy);
      expect(violation, `benign:${vec}`).toBeNull();
    }
  });
});

describe("private windows and sign-in pages in the languages browsers come in", () => {
  const policy = new ExclusionPolicy();

  it.each([
    "Rezept – Mozilla Firefox Privater Modus",
    "Neuer Inkognito-Tab – Google Chrome (Inkognito)",
    "Recette — Mozilla Firefox (Navigation privée)",
    "Receta — Mozilla Firefox (Navegación privada)",
    "Nueva pestaña de Incógnito",
    "Ricetta — Mozilla Firefox (Navigazione anonima)",
    "Nova guia anônima - Google Chrome (Navegação anônima)",
    "Recept — Mozilla Firefox (Privénavigatie)",
    "Przepis — Mozilla Firefox (tryb prywatny)",
    "Рецепт — Приватный просмотр",
    "Новая вкладка (Инкогнито)",
    "새 시크릿 모드 탭",
  ])("%s is private", (title) => {
    expect(policy.isExcluded({ app: "Browser", title })).toBe(true);
    expect(isPrivateWindowTitle(title)).toBe(true);
  });

  it.each([
    "Anmelden – Google Konten",
    "Iniciar sesión: Cuentas de Google",
    "Connexion - Comptes Google",
    "Accedi - Account Google",
    "ing.nl - Inloggen",
    "Вход – Google Аккаунты",
    "로그인 - Google 계정",
    "Neues Passwort und Mot de passe",
  ])("%s is where a password is typed", (title) => {
    expect(CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)).toBe(true);
  });

  it.each([
    "Auto anmelden: diese Papiere brauchen Sie",
    "Kurs anmelden oder abmelden | VHS",
    "ing.nl inloggen - Search",
    "Problème de connexion au bureau",
    "Der private Modus der Reichen",
    "Navigation im Auto",
    "Вход в парк бесплатный",
  ])("%s is an ordinary page", (title) => {
    expect(CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title)).toBe(false);
    expect(policy.isExcluded({ app: "Browser", title })).toBe(false);
  });
});
