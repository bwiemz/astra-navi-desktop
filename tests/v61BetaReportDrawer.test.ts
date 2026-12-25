import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildUnifiedBetaReportPreview,
  MAX_GITHUB_ISSUE_URL_CHARS,
  saveUnifiedBetaReport,
} from "../src/core/betaReport.ts";
import { supportBundlesDir } from "../src/core/paths.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const tempDirs: string[] = [];
let openPage: SettingsPage | null = null;

afterEach(async () => {
  if (openPage) {
    const p = openPage;
    openPage = null;
    await p.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "astra-v61-beta-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Phase v6.1 Track 2: Unified 'Review & Share Beta Report' Drawer & Zero-Leak Canary Scrubbing", () => {
  it("unifies AI report, support bundle, Crashpad summaries, and replay diagnostics with 0 leaked secret/PII canaries", async () => {
    const canaries = [
      "sk-proj-BETA9876543210SECRETKEYABCD",
      "ghp_BetaCanaryToken1234567890abcdef",
      "alice.dev@corp-internal.example",
      "secretlinuxuser",
      "SecretWinUser",
      "192.168.42.99",
      "nas-vault.ts.net",
      "WITHHELD_PRIVATE_THOUGHT_CANARY_7741",
      "PRIVATE_KEY_BODY_CANARY_ZZZZ",
    ];

    const preview = buildUnifiedBetaReportPreview({
      appVersion: "1.0.0-beta.3",
      category: "inaccurate",
      note: [
        "Failed calling model with key sk-proj-BETA9876543210SECRETKEYABCD",
        "and GitHub token ghp_BetaCanaryToken1234567890abcdef",
        "for alice.dev@corp-internal.example at /home/secretlinuxuser/notes/diary.txt",
        "on host 192.168.42.99 and nas-vault.ts.net.",
        "-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE_KEY_BODY_CANARY_ZZZZ\n-----END OPENSSH PRIVATE KEY-----",
      ].join(" "),
      includeAiExcerpt: true,
      replyExcerpt: "Loaded C:\\Users\\SecretWinUser\\Documents\\secrets.txt with sk-proj-BETA9876543210SECRETKEYABCD",
      userPromptExcerpt: "Email alice.dev@corp-internal.example",
      brainLabel: "C:\\Users\\SecretWinUser\\models\\Qwen3.5-9B-Q4_K_M.gguf",
      inferenceScope: "local-gguf",
      includeSupportBundle: true,
      supportBundleInput: {
        appVersion: "1.0.0-beta.3",
        edition: "community",
        platform: "linux",
        arch: "x64",
        nodeVersion: process.versions.node,
        recentErrors: [
          "HTTP 401 with token ghp_BetaCanaryToken1234567890abcdef at /home/secretlinuxuser/app",
        ],
      },
      includeCrashpad: true,
      crashpadSummaries: [
        {
          dumpId: "dmp-v61-1",
          crashedModule: "/home/secretlinuxuser/libvulkan.so",
          version: "1.0.0-beta.3",
          exceptionCode: "SIGSEGV (0x0000000b)",
          topFrames: ["/home/secretlinuxuser/libvulkan.so+0x1234"],
          timestampIso: "2026-12-10T12:00:00.000Z",
          scrubbed: true,
        },
      ],
      includeReplay: true,
      replaySnapshots: [
        {
          version: 1,
          id: "snap-1",
          recordedAt: "2026-12-10T11:55:00.000Z",
          prompt: "Check status for alice.dev@corp-internal.example",
          offeredTools: ["read_file"],
          trace: {
            at: "2026-12-10T11:55:00.000Z",
            kind: "user",
            said: "Check status for alice.dev@corp-internal.example",
            spoken: false,
            brain: "standard",
            offered: ["read_file"],
            calls: [],
            reply: "Done",
            checks: [],
            withheld: false,
            ms: { whole: 120, firstWord: 40 },
            tokens: { read: 10, written: 5, held: 15 },
          },
          verdicts: [],
        },
        {
          version: 1,
          id: "snap-withheld",
          recordedAt: "2026-12-10T11:56:00.000Z",
          prompt: "WITHHELD_PRIVATE_THOUGHT_CANARY_7741",
          offeredTools: [],
          trace: {
            at: "2026-12-10T11:56:00.000Z",
            kind: "user",
            said: "WITHHELD_PRIVATE_THOUGHT_CANARY_7741",
            spoken: false,
            brain: "standard",
            offered: [],
            calls: [],
            reply: "WITHHELD_PRIVATE_THOUGHT_CANARY_7741",
            checks: [],
            withheld: true,
            ms: { whole: 50, firstWord: 20 },
            tokens: { read: 5, written: 5, held: 10 },
          },
          verdicts: [],
        },
      ],
      extraUsernames: ["secretlinuxuser", "SecretWinUser"],
      extraHostnames: ["nas-vault.ts.net"],
      forbiddenLiterals: canaries,
    });

    expect(preview.zeroBackgroundTelemetry).toBe(true);
    expect(preview.piiAudit.passed).toBe(true);
    expect(preview.piiAudit.findings).toEqual([]);
    expect(preview.redactionsApplied).toBeGreaterThan(0);
    expect(preview.report.aiReport.brainLabel).toBe("Qwen3.5-9B-Q4_K_M.gguf");
    expect(preview.report.supportBundle).not.toBeNull();
    expect(preview.report.crashSummaries).toHaveLength(1);
    expect(preview.report.replaySummary?.includedSnapshots).toBe(1);
    expect(preview.report.replaySummary?.omittedWithheldSnapshots).toBe(1);
    expect(preview.githubIssueUrl.startsWith("https://github.com/")).toBe(true);
    expect(preview.githubIssueUrl.length).toBeLessThanOrEqual(MAX_GITHUB_ISSUE_URL_CHARS);

    const decodedIssueUrl = decodeURIComponent(preview.githubIssueUrl);
    for (const canary of canaries) {
      expect(preview.serializedJson, `JSON leaked ${canary}`).not.toContain(canary);
      expect(decodedIssueUrl, `GitHub Issue URL leaked ${canary}`).not.toContain(canary);
    }

    // Verify digest-gated save & sealed dataDir boundary enforcement
    const tmp = await makeTempDir();
    const exportDir = join(tmp, "exports");
    const fakeDataDir = join(tmp, "sealed-data");

    await expect(
      saveUnifiedBetaReport(exportDir, preview, {
        expectedDigest: "0".repeat(64),
        dataDir: fakeDataDir,
      }),
    ).rejects.toThrow(/digest mismatch/i);

    await expect(
      saveUnifiedBetaReport(fakeDataDir, preview, {
        expectedDigest: preview.previewDigest,
        dataDir: fakeDataDir,
      }),
    ).rejects.toThrow();

    const saved = await saveUnifiedBetaReport(exportDir, preview, {
      expectedDigest: preview.previewDigest,
      dataDir: fakeDataDir,
    });
    expect(existsSync(saved.path)).toBe(true);
    expect(await readFile(saved.path, "utf8")).toBe(preview.serializedJson);

    // Oversized note truncates GitHub URL safely below ceiling
    const longPreview = buildUnifiedBetaReportPreview({
      appVersion: "1.0.0-beta.3",
      note: "A".repeat(12_000),
      includeAiExcerpt: true,
      replyExcerpt: "B".repeat(5_000),
    });
    expect(longPreview.githubIssueUrl.length).toBeLessThanOrEqual(MAX_GITHUB_ISSUE_URL_CHARS);
  });

  it("mounts Hardware-Fit badge, explicit local-server discovery, and Review & Share Beta Report drawer on the real Settings page with zero cold-boot network calls", async () => {
    openPage = await openSettingsPage({ install: "new" });
    await openPage.settle();

    // 1. How well a brain fits is known at once; ZERO cold-boot local-server probes!
    openPage.query("#wiz-more").setAttribute("open", "");
    expect(openPage.calls("onboarding:discover-local-servers")).toHaveLength(0);
    expect(openPage.calls("onboarding:hardware-fit").length).toBeGreaterThan(0);
    const fitBadgeText = openPage.text("wiz-hw-fit-badge");
    expect(["Fits well", "Works, but slower", "Too big for this PC"]).toContain(fitBadgeText);

    // 2. Only the click on "Look for them" looks for programs with a brain on this PC
    openPage.click("wiz-discover-local-btn");
    await openPage.settle();
    expect(openPage.calls("onboarding:discover-local-servers")).toHaveLength(1);

    // Dismiss onboarding wizard to interact with Updates & Diagnostics Beta Report Drawer
    openPage.click("wiz-skip");
    await openPage.settle();

    // 3. Review & Share Beta Report Drawer: preview MUST precede Save / GitHub actions
    expect(openPage.buttonById("beta-report-save-btn").disabled).toBe(true);
    expect(openPage.buttonById("beta-report-github-btn").disabled).toBe(true);

    openPage.click("beta-report-drawer-open-btn");
    await openPage.settle();
    expect(openPage.isShown("beta-report-drawer")).toBe(true);

    const canaryKey = "sk-proj-RENDERERDRAWERCANARY99999999";
    const canaryPat = "ghp_RendererDrawerCanary1234567890ab";
    openPage.fill(
      "beta-report-note",
      `Settings drawer test with ${canaryKey} and ${canaryPat} for test@corp.example`,
    );
    openPage.click("beta-report-preview-btn");
    await openPage.settle();

    const previewText = openPage.text("beta-report-json-preview");
    expect(previewText).toContain('"kind": "astra-unified-beta-report"');
    expect(previewText).not.toContain(canaryKey);
    expect(previewText).not.toContain(canaryPat);
    expect(previewText).not.toContain("test@corp.example");
    expect(openPage.buttonById("beta-report-save-btn").disabled).toBe(false);
    expect(openPage.buttonById("beta-report-github-btn").disabled).toBe(false);

    // Save locally -> writes scrubbed JSON outside sealed dataDir
    openPage.click("beta-report-save-btn");
    await openPage.settle();
    const statusText = openPage.text("beta-report-drawer-status");
    expect(statusText).toContain("Saved scrubbed Beta Report");
    const savedPath = /to (.+\.json)$/.exec(statusText)?.[1] ?? "";
    expect(savedPath.startsWith(`${openPage.dataDir}${sep}`)).toBe(false);
    expect(savedPath.startsWith(`${supportBundlesDir()}${sep}`)).toBe(true);
    expect(existsSync(savedPath)).toBe(true);
    const savedRaw = await readFile(savedPath, "utf8");
    expect(savedRaw).not.toContain(canaryKey);
    expect(savedRaw).not.toContain(canaryPat);

    // Open GitHub Issue -> verifies https://github.com/ URL without leaked canaries
    openPage.click("beta-report-github-btn");
    await openPage.settle();
    expect(openPage.text("beta-report-drawer-status")).toContain("Opened pre-filled GitHub Issue link");
    expect(openPage.electron.unanswered).toEqual([]);
  }, testLimit(40_000));
});
