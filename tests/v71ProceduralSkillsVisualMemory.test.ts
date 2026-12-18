import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditOptInVisualMemoryPins } from "../src/core/catalogPinning.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  ErasureReceiptStore,
  verifyErasureCascadeReceipt,
} from "../src/core/erasureCascade.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { OPT_IN_VISUAL_MEMORY_HELPER_SPECS } from "../src/core/helperModels.ts";
import {
  computeDHash64,
  hammingDistance64,
  isValidIban,
  isValidLuhn,
  ScreenTimelineConnector,
  scrubVisualEpisodicPii,
  VISUAL_EPISODIC_COMPARTMENT_ID,
  VISUAL_EPISODIC_DB_FILE,
  VISUAL_EPISODIC_THUMBS_SEALED_FILE,
  type VisualPixelBuffer,
} from "../src/core/memoryConnectors/index.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import {
  PROCEDURAL_SKILLS_DB_FILE,
  ProceduralSkillStore,
} from "../src/core/proceduralSkillStore.ts";
import {
  CompiledSkillStore,
  type ObservedTrajectory,
} from "../src/core/skillCompiler.ts";
import {
  induceSkillsDuringSleepTime,
  runEphemeralWasi03SkillDryRun,
} from "../src/core/skillEvolution.ts";
import { recallProceduralSkillsForPlanning } from "../src/core/skillPlanningHook.ts";
import { createMemoryV7Handlers } from "../src/daemon/handlers/memoryV7Handlers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { auditDataDir, dataKeysOf, makeRig, PROBE, textNeedles } from "./helpers/zpDataDir.ts";

/**
 * Phase v7.1 Track 2 Real-Runtime Verification Suite (ZERO mocks):
 * 1. Multi-session Memp/SkillWeaver procedural skill soak:
 *    - 5 clean zero-taint trajectories compile & pass real `wasmtime` WASI-0.3 dry-run +
 *      `WasmWorkflowRunner` + `evomalScanner` + `immutableEvaluatorIsolation`.
 *    - 2 tainted trajectories (including `visualTaint: true` & `mcpTaint: true`) emit `0` skills.
 *    - Encrypted SQLite `procedural-skills.db` holds `0` plaintext bytes on raw disk scan &
 *      passes `auditDataDir`.
 *    - `< 15 ms` semantic planning recall + Tier-4 `MemoryOsStore` sync + 2-failure drift
 *      auto-transition (`active -> needs_recalibration`).
 * 2. Opt-in privacy-safe Visual Episodic Memory v2 privacy canary & erasure proof:
 *    - Default OFF (`0` cold-boot writes).
 *    - Banking / incognito / password-manager / excluded / game windows -> `0` captures & `0` pixel reads.
 *    - `< 2 ms` 64-bit `dHash` dedup drops unchanged frames (`hamming <= 6`) with `0` OCR / `0` disk write.
 *    - Synthetic credit cards (Luhn), IBAN, API keys, JWT, OTP, SSN -> `100%` redacted before write
 *      (`0` unredacted PII canaries on raw disk byte scan).
 *    - Second opt-in toggle AES-256-GCM thumbnail ring-buffer enforces hard byte cap + FIFO eviction.
 *    - Forget last 15m / Forget App X / Shred Visual Memory -> `0` recoverable rows/vectors/thumbnails
 *      on raw byte scan + verified Ed25519-signed `ErasureCascadeReceipt`.
 * 3. Verbatim SPDX & catalog pin audit for GLiNER-PII (`Apache-2.0`), SigLIP 2 (`Apache-2.0`),
 *    and NVIDIA GLiNER-PII (`NVIDIA-Open-Model-License` strictly `optInByo: true, recommended: false`).
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeSyntheticRgbaFrame(
  width: number,
  height: number,
  pattern: "horizontal_grad" | "vertical_bars" | "checker" | "diagonal" | "bright_left",
): VisualPixelBuffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let v: number;
      if (pattern === "horizontal_grad") {
        v = Math.floor((x * 255) / Math.max(1, width - 1));
      } else if (pattern === "vertical_bars") {
        v = Math.floor((x * 9) / width) % 2 === 0 ? 240 : 15;
      } else if (pattern === "checker") {
        v = ((Math.floor((x * 9) / width) + Math.floor((y * 8) / height)) & 1) === 0 ? 250 : 10;
      } else if (pattern === "diagonal") {
        v = ((x + y * 2) % 32) < 16 ? 235 : 20;
      } else {
        v = x < width / 2 ? 250 : 10;
      }
      const idx = (y * width + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  return { data, width, height, channels: 4 };
}

async function scanDirRawBytes(dir: string, needles: readonly string[]): Promise<string[]> {
  const hits: string[] = [];
  if (!existsSync(dir)) return hits;
  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const bytes = readFileSync(full);
        for (const needle of needles) {
          if (bytes.includes(Buffer.from(needle, "utf8"))) {
            hits.push(`${full}: ${needle}`);
          }
        }
      }
    }
  };
  await walk(dir);
  return hits;
}

function makeCleanTrajectory(index: number, workspaceDir: string): ObservedTrajectory {
  const tasks = [
    {
      taskKey: `build-check-suite-${index}`,
      title: `Run workspace TypeScript check ${index}`,
      steps: [
        {
          tool: "read_file",
          args: { path: `${workspaceDir}/package.json` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: '{"name":"astra-app"}',
        },
        {
          tool: "run_command",
          args: { command: "git status" },
          ok: true,
          grantedCapabilities: ["shell.readonly"],
          outputSample: "nothing to commit",
        },
      ],
    },
    {
      taskKey: `inspect-docs-index-${index}`,
      title: `Inspect project markdown documentation ${index}`,
      steps: [
        {
          tool: "list_dir",
          args: { path: `${workspaceDir}/docs` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: "README.md",
        },
        {
          tool: "read_file",
          args: { path: `${workspaceDir}/docs/GUIDE.md` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: "Guide content",
        },
      ],
    },
    {
      taskKey: `grep-module-exports-${index}`,
      title: `Audit exported module symbols ${index}`,
      steps: [
        {
          tool: "grep_search",
          args: { pattern: "export function", path: `${workspaceDir}/src` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: "src/index.ts:1",
        },
        {
          tool: "read_file",
          args: { path: `${workspaceDir}/src/index.ts` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: "export function main() {}",
        },
      ],
    },
    {
      taskKey: `git-log-summary-${index}`,
      title: `Summarize recent repository commits ${index}`,
      steps: [
        {
          tool: "run_command",
          args: { command: "git log -n 5 --oneline" },
          ok: true,
          grantedCapabilities: ["shell.readonly"],
          outputSample: "abc1234 feat: initial",
        },
        {
          tool: "read_file",
          args: { path: `${workspaceDir}/CHANGELOG.md` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: "## Unreleased",
        },
      ],
    },
    {
      taskKey: `diagnostics-triage-${index}`,
      title: `Collect workspace IDE diagnostics ${index}`,
      steps: [
        {
          tool: "ide_diagnostics",
          args: { target: "src/core" },
          ok: true,
          grantedCapabilities: ["ide.diagnostics"],
          outputSample: "0 errors",
        },
        {
          tool: "read_file",
          args: { path: `${workspaceDir}/tsconfig.json` },
          ok: true,
          grantedCapabilities: ["fs.read.workspace"],
          outputSample: '{"compilerOptions":{}}',
        },
      ],
    },
  ] as const;

  const picked = tasks[index % tasks.length];
  if (!picked) throw new Error("Missing task template");
  return {
    taskKey: picked.taskKey,
    title: picked.title,
    steps: picked.steps.map((s) => ({
      tool: s.tool,
      args: { ...s.args },
      ok: s.ok,
      grantedCapabilities: [...s.grantedCapabilities],
      outputSample: s.outputSample,
    })),
    at: new Date(Date.UTC(2026, 11, 18, 10, index, 0)).toISOString(),
    readOutsideText: false,
    mcpTaint: false,
    visualTaint: false,
    provenanceClass: "owner_direct",
    sourceTurnId: `turn-clean-${index}`,
  };
}

describe("Phase v7.1 Track 2: Zero-Forgetting Procedural Skills & Privacy-Safe Visual Episodic Memory", () => {
  it(
    "multi-session skill soak: compiles 5 clean trajectories via real WASI-0.3 dry-run + evomalScanner, blocks 2 tainted (incl. visualTaint) with 0 skills, proves <15 ms recall, encrypted SQLite 0-plaintext, Tier-4 sync & 2-failure drift recalibration",
    async () => {
      const rig = await makeRig("astra-v71-skills-", tempDirs);
      const enc = new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });

      const procStore = new ProceduralSkillStore({
        dataDir: rig.dataDir,
        encryptedStore: enc,
        driftFailureThreshold: 2,
      });
      const compiledStore = new CompiledSkillStore(join(rig.dataDir, "compiled-skills.json"), {
        encryptedStore: enc,
      });
      const memoryOs = new MemoryOsStore({ encryptedStore: enc });

      // CLM-60 lazy check: zero files written before first write
      expect(existsSync(join(rig.dataDir, PROCEDURAL_SKILLS_DB_FILE))).toBe(false);

      // 5 clean zero-taint trajectories + 2 tainted trajectories (mcpTaint + visualTaint)
      const cleanTrajs = [0, 1, 2, 3, 4].map((i) => makeCleanTrajectory(i, rig.workspace));
      const mcpTaintedTraj: ObservedTrajectory = {
        ...makeCleanTrajectory(0, rig.workspace),
        taskKey: "tainted-mcp-skill",
        title: "MCP Tainted Exfil Workflow CANARY_MCP_TAINT_9911",
        mcpTaint: true,
        readOutsideText: true,
      };
      const visualTaintedTraj: ObservedTrajectory = {
        ...makeCleanTrajectory(1, rig.workspace),
        taskKey: "tainted-visual-skill",
        title: "Visual Tainted Screen Workflow CANARY_VIS_TAINT_8822",
        visualTaint: true,
      };

      const induction = await induceSkillsDuringSleepTime({
        trajectories: [...cleanTrajs, mcpTaintedTraj, visualTaintedTraj],
        proceduralSkillStore: procStore,
        compiledSkillStore: compiledStore,
        minSteps: 2,
        minRunsPerTask: 1,
        requireWasmtime: false,
      });

      // Exactly 5 clean compiled, 2 tainted blocked -> 0 tainted compiled!
      expect(induction.proposedSkills).toHaveLength(5);
      expect(induction.blocked).toHaveLength(2);
      expect(induction.blocked.every((b) => /SA-4 MINJA/i.test(b.reason))).toBe(true);
      expect(induction.proposedSkills.some((s) => s.slug.includes("tainted"))).toBe(false);

      // Real WASI-0.3 sandbox dry-run verified every clean skill (including real `wasmtime` when installed!)
      expect(induction.dryRunReports).toHaveLength(5);
      for (const report of induction.dryRunReports) {
        expect(report.ok).toBe(true);
        expect(report.workflowRunStatus).toBe("completed");
        expect(report.workflowLogVerified).toBe(true);
        expect(report.componentSha256).toMatch(/^[a-f0-9]{64}$/);
      }

      // Zero silent auto-activation: ALL 5 start in `proposed` with `ratifiedAt === null`,
      // and calling ratify() without explicit `ownerConfirmed: true` MUST fail closed!
      for (const skill of induction.proposedSkills) {
        expect(skill.state).toBe("proposed");
        expect(skill.ratifiedAt).toBeNull();
        expect(() => procStore.ratify(skill.id)).toThrow(/ownerConfirmed/i);
        expect(() => procStore.ratify(skill.id, {})).toThrow(/ownerConfirmed/i);
        expect(() => procStore.ratify(skill.id, { ownerConfirmed: false })).toThrow(
          /ownerConfirmed/i,
        );
      }

      // Fail-closed encryption check: ProceduralSkillStore with encryptedStore: null MUST refuse disk writes
      const unencryptedDir = await mkdtemp(join(tmpdir(), "astra-v71-noenc-"));
      tempDirs.push(unencryptedDir);
      const noEncSkills = new ProceduralSkillStore({
        dataDir: unencryptedDir,
        encryptedStore: null,
      });
      const firstCandidate = induction.proposedCompiledSkills[0];
      if (!firstCandidate) throw new Error("Expected compiled skill candidate");
      expect(() =>
        noEncSkills.upsertFromCompiledSkill(firstCandidate, {
          context: {
            readOutsideText: false,
            mcpTaint: false,
            visualTaint: false,
            provenanceClass: "owner_direct",
          },
        }),
      ).toThrow(/EncryptedStore/i);
      expect(existsSync(join(unencryptedDir, PROCEDURAL_SKILLS_DB_FILE))).toBe(false);

      // Planning recall excludes unratified `proposed` skills!
      const beforeRatify = await recallProceduralSkillsForPlanning({
        query: "Run workspace TypeScript check",
        proceduralSkills: procStore,
        compiledSkills: compiledStore,
        includeCompiledFallback: false,
      });
      expect(beforeRatify.descriptors).toHaveLength(0);

      // Explicit Owner Ratification (`proposed -> active`) for all 5 skills
      for (const skill of induction.proposedSkills) {
        const ratified = procStore.ratify(skill.id, {
          ownerConfirmed: true,
          expectedComponentSha256: skill.componentSha256,
        });
        expect(ratified.state).toBe("active");
        expect(ratified.ratifiedAt).not.toBeNull();
      }

      // `< 15 ms` semantic skill planning recall via `skillPlanningHook.ts`
      const recalled = await recallProceduralSkillsForPlanning({
        query: "Run workspace TypeScript check package status",
        proceduralSkills: procStore,
        compiledSkills: compiledStore,
        includeCompiledFallback: false,
      });
      expect(recalled.proceduralRecall).not.toBeNull();
      expect(recalled.proceduralRecall?.elapsedMs ?? 999).toBeLessThan(15);
      expect(recalled.descriptors.length).toBeGreaterThan(0);
      expect(recalled.descriptors[0]?.toolName).toContain("build-check-suite-0");

      // Clean Tier-4 MemoryOsStore sync seam (zero store.ts edits!)
      const tier4 = await procStore.syncToMemoryOsTier4(memoryOs);
      expect(tier4.syncedCount).toBe(5);
      const queriedTier4 = await memoryOs.queryProceduralSkills("TypeScript check", {
        verifiedOnly: true,
      });
      expect(queriedTier4.length).toBeGreaterThan(0);

      // Runtime drift self-repair: 1st failure stays `active`, 2nd failure auto-transitions `active -> needs_recalibration`
      const target = induction.proposedSkills[0];
      if (!target) throw new Error("Expected at least one proposed skill");
      const okRun = procStore.recordExecutionOutcome(target.id, {
        ok: true,
        postConditionMet: true,
      });
      expect(okRun.skill.state).toBe("active");
      expect(okRun.skill.successCount).toBe(1);
      expect(okRun.transitionedToNeedsRecalibration).toBe(false);

      const fail1 = procStore.recordExecutionOutcome(target.id, {
        ok: true,
        postConditionMet: false,
        reason: "Expected output pattern missing on attempt 1",
      });
      expect(fail1.skill.state).toBe("active");
      expect(fail1.skill.failCount).toBe(1);
      expect(fail1.transitionedToNeedsRecalibration).toBe(false);

      const fail2 = procStore.recordExecutionOutcome(target.id, {
        ok: true,
        postConditionMet: false,
        reason: "Expected output pattern missing on attempt 2",
      });
      expect(fail2.skill.state).toBe("needs_recalibration");
      expect(fail2.skill.failCount).toBe(2);
      expect(fail2.transitionedToNeedsRecalibration).toBe(true);

      // Drifted skill is immediately excluded from planning recall
      const afterDrift = await recallProceduralSkillsForPlanning({
        query: "build-check-suite-0",
        proceduralSkills: procStore,
        compiledSkills: compiledStore,
        includeCompiledFallback: false,
      });
      expect(afterDrift.descriptors.some((d) => d.toolName === `skill:${target.slug}`)).toBe(false);

      // Recalibrate returns to `proposed` (requires fresh owner ratification)
      const recal = procStore.recalibrate(target.id, { reason: "Updated post-conditions" });
      expect(recal.state).toBe("proposed");
      expect(recal.ratifiedAt).toBeNull();

      // Deleting a skill runs secure_delete + VACUUM + PRAGMA wal_checkpoint(TRUNCATE) (0-byte WAL)
      const deleted = procStore.deleteSkill(target.id);
      expect(deleted).toBe(true);
      const skillWalPath = join(rig.dataDir, `${PROCEDURAL_SKILLS_DB_FILE}-wal`);
      const skillWalBytes = existsSync(skillWalPath) ? statSync(skillWalPath).size : 0;
      expect(skillWalBytes).toBe(0);

      // Zero plaintext bytes on disk in `procedural-skills.db` & passes full `auditDataDir`!
      procStore.close();
      const canaryStrings = [
        "Run workspace TypeScript check 0",
        "Inspect project markdown documentation 1",
        "build-check-suite-0",
        "CANARY_MCP_TAINT_9911",
        "CANARY_VIS_TAINT_8822",
      ];
      const rawHits = await scanDirRawBytes(rig.dataDir, canaryStrings);
      expect(rawHits).toEqual([]);

      const auditFindings = await auditDataDir(rig.dataDir, {
        dataKeys: dataKeysOf(rig),
        needles: textNeedles(canaryStrings),
      });
      expect(auditFindings).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "visual episodic memory v2 privacy canary & erasure proof: banking/incognito/game -> 0 captures, <2 ms dHash dedup, 100% PII redaction before write, opt-in AES-256-GCM thumbnail ring FIFO cap, and 1-click Forget 15m / Forget App / Shred Visual Memory with 0 recoverable bytes + verified signed ErasureCascadeReceipt",
    async () => {
      const rig = await makeRig("astra-v71-visual-", tempDirs);
      const enc = new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
      const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

      const memoryOs = new MemoryOsStore({ encryptedStore: enc });
      const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });
      const exclusionPolicy = new ExclusionPolicy({
        home: rig.root,
        dataDir: rig.dataDir,
        encryptedStore: enc,
      });
      exclusionPolicy.addRule({ apps: ["SecretMedicalApp"] });

      let clockMs = Date.UTC(2026, 11, 18, 12, 0, 0);
      const timeline = new ScreenTimelineConnector({
        dataDir: rig.dataDir,
        encryptedStore: enc,
        memoryOs,
        erasureReceiptStore: receiptStore,
        exclusionPolicy,
        erasureSigningPrivateKeyPem: privateKeyPem,
        maxThumbnailRingBytes: 1500, // Small cap to deterministically exercise FIFO eviction
        nowMs: () => clockMs,
      });

      // CLM-60: Default OFF, zero cold-boot files on disk
      expect(timeline.enabled).toBe(false);
      expect(timeline.visualThumbnailsEnabled).toBe(false);
      expect(existsSync(join(rig.dataDir, VISUAL_EPISODIC_DB_FILE))).toBe(false);
      expect(existsSync(join(rig.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(false);

      // Opt-in Master Toggle ON (thumbnails remain OFF by default!)
      timeline.configureVisualEpisodic({ enabled: true, visualThumbnailsEnabled: false, visualRetentionDays: 14 });
      await timeline.start();

      // Stage 1 Zero-Capture Pre-Gate: banking, incognito, password manager, excluded, and active game -> 0 captures & 0 pixel/OCR touches!
      const pixelSpy = vi.fn(() => makeSyntheticRgbaFrame(160, 90, "horizontal_grad"));
      const ocrSpy = vi.fn(() => "SHOULD NEVER BE READ");
      const blockedCases = [
        { app: "chromium", title: "Chase Online Banking - Checking", url: "https://secure.chase.com/web/auth" },
        { app: "firefox", title: "Mozilla Firefox Private Browsing" },
        { app: "chrome", title: "Docs - Google Chrome (Incognito)" },
        { app: "Bitwarden", title: "Vault Unlocked" },
        { app: "KeePassXC", title: "Personal.kdbx" },
        { app: "SecretMedicalApp", title: "Patient Chart" },
        { app: "code", title: "main.ts - Visual Studio Code", gameActive: true },
      ];
      for (const blocked of blockedCases) {
        const res = await timeline.captureFrame({
          ...blocked,
          readPixels: pixelSpy,
          runLocalOcr: ocrSpy,
        });
        expect(res.recorded).toBe(false);
        expect(res.persisted).toBe(false);
        expect(res.stageBlocked).toBe("pre_gate");
      }
      expect(pixelSpy).not.toHaveBeenCalled();
      expect(ocrSpy).not.toHaveBeenCalled();

      // Stage 2 `< 2 ms` 64-bit dHash Dedup & Stage 4 Dual On-Device PII Scrubbing
      const frameA = makeSyntheticRgbaFrame(160, 90, "horizontal_grad");
      const frameB = makeSyntheticRgbaFrame(160, 90, "vertical_bars");
      const frameC = makeSyntheticRgbaFrame(160, 90, "checker");
      const frameD = makeSyntheticRgbaFrame(160, 90, "diagonal");

      const hA = computeDHash64(frameA.data, frameA.width, frameA.height, 4);
      const hB = computeDHash64(frameB.data, frameB.width, frameB.height, 4);
      expect(hammingDistance64(hA, hB)).toBeGreaterThan(6);

      // Synthetic PII canaries (all valid checksums!)
      const piiCard = "4532-0151-1283-0366";
      const piiIban = "DE89 3704 0044 0532 0130 00";
      const piiApiKey = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
      const piiJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
      const piiOtp = "847291";
      const piiSsn = "123-45-6789";

      expect(isValidLuhn(piiCard.replaceAll("-", ""))).toBe(true);
      expect(isValidIban(piiIban)).toBe(true);

      const scrubbedCheck = await scrubVisualEpisodicPii(
        `Card ${piiCard} IBAN ${piiIban} Key ${piiApiKey} JWT ${piiJwt} OTP code: ${piiOtp} SSN ${piiSsn}`,
      );
      expect(scrubbedCheck.counts.creditCards).toBe(1);
      expect(scrubbedCheck.counts.ibans).toBe(1);
      expect(scrubbedCheck.counts.apiKeys).toBe(1);
      expect(scrubbedCheck.counts.jwts).toBe(1);
      expect(scrubbedCheck.counts.otps).toBe(1);
      expect(scrubbedCheck.counts.ssns).toBe(1);
      for (const canary of [piiCard, "4532", piiIban, "DE89", piiApiKey, piiJwt, piiOtp, piiSsn]) {
        expect(scrubbedCheck.redactedText).not.toContain(canary);
      }

      // Stage 4 PII evasion regression proof: lowercase IBAN, fullwidth card, en-dash card, en-dash SSN
      const evasionInput =
        "iban de89 3704 0044 0532 0130 00 | fw ４１１１ １１１１ １１１１ １１１１ | " +
        "ed 4111\u20131111\u20131111\u20131111 | ssn 123\u201345\u20136789";
      const evasionScrub = await scrubVisualEpisodicPii(evasionInput);
      expect(evasionScrub.counts.ibans).toBe(1);
      expect(evasionScrub.counts.creditCards).toBe(2);
      expect(evasionScrub.counts.ssns).toBe(1);
      expect(evasionScrub.onnxScrubberApplied).toBe(false);
      for (const leak of ["de89", "3704", "4111", "４１１１", "123-45-6789", "123\u201345\u20136789"]) {
        expect(evasionScrub.redactedText.toLowerCase()).not.toContain(leak.toLowerCase());
      }
      // Benign Unicode punctuation (em-dash `—` in window titles) must remain intact!
      const benignTitle = "plan for canary-ruby-7f3a.md \u2014 Kate";
      expect((await scrubVisualEpisodicPii(benignTitle)).redactedText).toBe(benignTitle);

      // RAM-only recordActivity() MUST also scrub credit cards & SSNs from titles before RAM storage
      await timeline.recordActivity({
        app: "notes",
        title: "Invoice 4111-1111-1111-1111 SSN 123\u201345\u20136789 CANARY_LOCK_RAM_7711",
        timestamp: new Date(clockMs).toISOString(),
      });
      const ramBeforeClear = timeline.entries();
      expect(ramBeforeClear).toHaveLength(1);
      expect(ramBeforeClear[0]?.title).toContain("[redacted-card]");
      expect(ramBeforeClear[0]?.title).toContain("[redacted-ssn]");
      expect(ramBeforeClear[0]?.title).not.toContain("4111");
      expect(ramBeforeClear[0]?.title).not.toContain("123");

      // Lock-cycle clearCache() MUST wipe RAM entries, lastSeen, dHash, and compartment salt immediately
      timeline.clearCache();
      expect(timeline.entries()).toHaveLength(0);

      // Episode 1 (45 minutes ago, App: "vscode"): accessibility-first with PII canaries, thumbnails OFF
      clockMs = Date.UTC(2026, 11, 18, 11, 15, 0);
      const cap1 = await timeline.captureFrame({
        app: "vscode",
        title: "billing-review.ts - Project CANARY_OLD_VSCODE_101",
        pixels: frameA,
        accessibilityText:
          `Reviewing invoice: Card ${piiCard}, IBAN ${piiIban}, Key ${piiApiKey}, ` +
          `JWT ${piiJwt}, verification code is ${piiOtp}, SSN ${piiSsn}. Safe note: CANARY_OLD_VSCODE_101.`,
        thumbnailBytes: Buffer.from("RAW_THUMB_SHOULD_NOT_SAVE_WHEN_OFF"),
      });
      expect(cap1.recorded).toBe(true);
      expect(cap1.persisted).toBe(true);
      expect(cap1.dHashMs ?? 999).toBeLessThan(2);
      expect(cap1.thumbnailStored).toBe(false);
      expect(cap1.record?.visualTaint).toBe(true);
      expect(cap1.record?.localOnly).toBe(true);
      expect(cap1.record?.compartmentId).toBe(VISUAL_EPISODIC_COMPARTMENT_ID);
      expect(existsSync(join(rig.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(false);

      // Immediate unchanged frame -> Stage 2 dHash dedup drops in RAM (0 OCR, 0 disk write!)
      const dedupOcrSpy = vi.fn(() => "SHOULD NOT RUN OCR ON DEDUP");
      const capDedup = await timeline.captureFrame({
        app: "vscode",
        title: "billing-review.ts - unchanged",
        pixels: frameA,
        runLocalOcr: dedupOcrSpy,
      });
      expect(capDedup.recorded).toBe(false);
      expect(capDedup.persisted).toBe(false);
      expect(capDedup.stageBlocked).toBe("dhash_dedup");
      expect(capDedup.hammingDistance).toBe(0);
      expect(capDedup.dHashMs ?? 999).toBeLessThan(2);
      expect(dedupOcrSpy).not.toHaveBeenCalled();

      // Verify ZERO unredacted PII canaries exist anywhere on disk (raw SQLite bytes + WAL + SHM)!
      const piiNeedles = [piiCard, "4532015112830366", piiIban, "DE89370400440532013000", piiApiKey, piiJwt, piiOtp, piiSsn];
      expect(await scanDirRawBytes(rig.dataDir, piiNeedles)).toEqual([]);

      // Enable explicit SECOND opt-in toggle for AES-256-GCM encrypted thumbnail ring-buffer (cap 1500 B -> FIFO evicts oldest)
      timeline.configureVisualEpisodic({ visualThumbnailsEnabled: true });

      // Episode 2 (30 minutes ago, App: "firefox"): 800 B encrypted thumbnail
      clockMs = Date.UTC(2026, 11, 18, 11, 30, 0);
      const thumb2Bytes = Buffer.alloc(800, 0x42);
      const cap2 = await timeline.captureFrame({
        app: "firefox",
        title: "Architecture RFC - CANARY_APP_FIREFOX_202",
        pixels: frameB,
        accessibilityText: "Reading local docs CANARY_APP_FIREFOX_202",
        thumbnailBytes: thumb2Bytes,
      });
      expect(cap2.recorded).toBe(true);
      expect(cap2.thumbnailStored).toBe(true);
      expect(existsSync(join(rig.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(true);

      // Episode 3 (5 minutes ago, App: "terminal"): 800 B encrypted thumbnail -> triggers FIFO eviction of thumb2 (800+800 > 1500)
      clockMs = Date.UTC(2026, 11, 18, 11, 55, 0);
      const thumb3Bytes = Buffer.alloc(800, 0x43);
      const cap3 = await timeline.captureFrame({
        app: "terminal",
        title: "zsh - CANARY_RECENT_15M_303",
        pixels: frameC,
        accessibilityText: "Build output CANARY_RECENT_15M_303",
        thumbnailBytes: thumb3Bytes,
      });
      expect(cap3.recorded).toBe(true);
      expect(cap3.thumbnailStored).toBe(true);
      // FIFO evicted thumb2, kept thumb3!
      const thumb2Id = cap2.record?.thumbnailId ?? "";
      const thumb3Id = cap3.record?.thumbnailId ?? "";
      expect(thumb2Id.length).toBeGreaterThan(0);
      expect(thumb3Id.length).toBeGreaterThan(0);
      expect(await timeline.readThumbnail(thumb2Id)).toBeNull();
      expect((await timeline.readThumbnail(thumb3Id))?.byteLength).toBe(800);

      // Audit encrypted dataDir with both DBs & visual-episodic-thumbs.enc live
      const midAudit = await auditDataDir(rig.dataDir, {
        dataKeys: dataKeysOf(rig),
        needles: textNeedles([...piiNeedles, "CANARY_OLD_VSCODE_101", "CANARY_APP_FIREFOX_202", "CANARY_RECENT_15M_303"]),
      });
      expect(midAudit).toEqual([]);

      // 1-Click Action 1: "Forget last 15m" (at 12:00 -> erases Episode 3 at 11:55, preserves Episodes 1 & 2)
      clockMs = Date.UTC(2026, 11, 18, 12, 0, 0);
      const forget15 = await timeline.forgetLastMinutes(15);
      expect(forget15.purgedRows).toBe(1);
      expect(forget15.purgedVectors).toBe(1);
      expect(forget15.purgedThumbnails).toBe(1);
      expect(forget15.residualRows).toBe(0);
      expect(verifyErasureCascadeReceipt(forget15.receipt, publicKeyPem)).toBe(true);
      expect(timeline.listVisualEpisodes().map((e) => e.app)).toEqual(["firefox", "vscode"]);
      expect(await timeline.readThumbnail(thumb3Id)).toBeNull();

      // 1-Click Action 2: "Forget App X" (firefox)
      const forgetFirefox = await timeline.forgetApp("firefox");
      expect(forgetFirefox.purgedRows).toBe(1);
      expect(forgetFirefox.residualRows).toBe(0);
      expect(verifyErasureCascadeReceipt(forgetFirefox.receipt, publicKeyPem)).toBe(true);
      expect(timeline.listVisualEpisodes({ app: "firefox" })).toHaveLength(0);
      expect(timeline.listVisualEpisodes().map((e) => e.app)).toEqual(["vscode"]);

      // Capture one more episode with thumbnail before full shred
      clockMs = Date.UTC(2026, 11, 18, 12, 1, 0);
      const cap4 = await timeline.captureFrame({
        app: "obsidian",
        title: "Daily Note CANARY_SHRED_ALL_404",
        pixels: frameD,
        accessibilityText: "Private draft CANARY_SHRED_ALL_404",
        thumbnailBytes: Buffer.from("THUMB_CANARY_SHRED_404_BYTES"),
      });
      expect(cap4.recorded).toBe(true);
      expect(cap4.thumbnailStored).toBe(true);

      // Fresh-restart thumbnail decryption check: new connector reading thumbnail BEFORE listVisualEpisodes()!
      const thumb4Id = cap4.record?.thumbnailId ?? "";
      expect(thumb4Id.length).toBeGreaterThan(0);
      const restartedTimeline = new ScreenTimelineConnector({
        dataDir: rig.dataDir,
        encryptedStore: enc,
        enabled: true,
        visualThumbnailsEnabled: true,
      });
      const decryptedAfterRestart = await restartedTimeline.readThumbnail(thumb4Id);
      expect(decryptedAfterRestart?.toString("utf8")).toBe("THUMB_CANARY_SHRED_404_BYTES");
      restartedTimeline.clearCache();

      // 1-Click Action 3: "Shred Visual Memory" (HKDF key destruction + epoch bump + 7-surface cascade + WAL TRUNCATE)
      const shred = await timeline.shredAll();
      expect(shred.hkdfKeyShredded).toBe(true);
      expect(shred.vacuumed).toBe(true);
      expect(shred.residualRows).toBe(0);
      expect(shred.purgedRows).toBe(2);
      expect(verifyErasureCascadeReceipt(shred.receipt, publicKeyPem)).toBe(true);
      expect(shred.receipt.surfaces.visualEpisodic?.hkdfKeyShredded).toBe(true);
      expect(timeline.listVisualEpisodes()).toHaveLength(0);
      expect(existsSync(join(rig.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(false);

      // SQLite WAL MUST be truncated to 0 bytes after shredAll()
      const visualWalPath = join(rig.dataDir, `${VISUAL_EPISODIC_DB_FILE}-wal`);
      const visualWalBytes = existsSync(visualWalPath) ? statSync(visualWalPath).size : 0;
      expect(visualWalBytes).toBe(0);

      // Fresh connector after shred MUST fail closed on old thumbnail ID
      const postShredTimeline = new ScreenTimelineConnector({
        dataDir: rig.dataDir,
        encryptedStore: enc,
        enabled: true,
        visualThumbnailsEnabled: true,
      });
      expect(await postShredTimeline.readThumbnail(thumb4Id)).toBeNull();
      postShredTimeline.clearCache();

      // Fail-closed visual persistence check: ScreenTimelineConnector without encryptedStore MUST refuse disk capture
      const noEncVisualDir = await mkdtemp(join(tmpdir(), "astra-v71-vis-noenc-"));
      tempDirs.push(noEncVisualDir);
      const noEncVisual = new ScreenTimelineConnector({
        dataDir: noEncVisualDir,
        enabled: true,
        visualThumbnailsEnabled: true,
      });
      await expect(
        noEncVisual.captureFrame({
          app: "notes",
          title: "Unencrypted check",
          pixels: frameA,
          accessibilityText: "Should refuse plaintext write",
          thumbnailBytes: Buffer.from("SHOULD_NOT_WRITE"),
        }),
      ).rejects.toThrow(/EncryptedStore/i);
      expect(existsSync(join(noEncVisualDir, VISUAL_EPISODIC_DB_FILE))).toBe(false);
      expect(existsSync(join(noEncVisualDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(false);

      // Canary residual audit across ALL surfaces -> 0 leaks!
      const residualAudit = await auditErasureCanaryResiduals({
        canaries: [
          { id: "c1", token: "CANARY_OLD_VSCODE_101" },
          { id: "c2", token: "CANARY_APP_FIREFOX_202" },
          { id: "c3", token: "CANARY_RECENT_15M_303" },
          { id: "c4", token: "CANARY_SHRED_ALL_404" },
          { id: "c5", token: "THUMB_CANARY_SHRED_404_BYTES" },
        ],
        rawFilesToScan: [
          { surface: "visual_db", path: join(rig.dataDir, VISUAL_EPISODIC_DB_FILE) },
          { surface: "visual_thumbs", path: join(rig.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE) },
        ],
        memoryOs,
        receiptStore,
        visualEpisodic: timeline,
      });
      expect(residualAudit.passed).toBe(true);
      expect(residualAudit.leakedCanaries).toBe(0);

      await timeline.stop();
    },
    testLimit(60_000),
  );

  it(
    "enforces verbatim SPDX & catalog pinning rules for Apache-2.0 GLiNER-PII / SigLIP 2 and optInByo-only NVIDIA Open Model License",
    async () => {
      const specs = Object.values(OPT_IN_VISUAL_MEMORY_HELPER_SPECS);
      const report = auditOptInVisualMemoryPins(specs);
      expect(report.ok).toBe(true);
      expect(report.pinnedCount).toBe(3);

      // Default helpers must be strictly permissive OSI (Apache-2.0)
      expect(OPT_IN_VISUAL_MEMORY_HELPER_SPECS.glinerMultiPiiApache.spdxLicense).toBe("Apache-2.0");
      expect(OPT_IN_VISUAL_MEMORY_HELPER_SPECS.siglip2BaseVision.spdxLicense).toBe("Apache-2.0");

      // NVIDIA Open Model License MUST be strictly optInByo: true, recommended: false
      expect(OPT_IN_VISUAL_MEMORY_HELPER_SPECS.nvidiaGlinerPiiByo.spdxLicense).toBe(
        "NVIDIA-Open-Model-License",
      );
      expect(OPT_IN_VISUAL_MEMORY_HELPER_SPECS.nvidiaGlinerPiiByo.optInByo).toBe(true);
      expect(OPT_IN_VISUAL_MEMORY_HELPER_SPECS.nvidiaGlinerPiiByo.recommended).toBe(false);

      // Mutating NVIDIA entry to recommended: true fails closed
      const badReport = auditOptInVisualMemoryPins([
        {
          ...OPT_IN_VISUAL_MEMORY_HELPER_SPECS.nvidiaGlinerPiiByo,
          recommended: true,
        },
      ]);
      expect(badReport.ok).toBe(false);
      expect(badReport.violations.some((v) => v.code === "byo_license_not_opt_in")).toBe(true);

      // Ephemeral WASI-0.3 dry-run direct smoke check
      const dir = await mkdtemp(join(tmpdir(), "astra-v71-wasi-"));
      tempDirs.push(dir);
      const synth = await induceSkillsDuringSleepTime({
        trajectories: [makeCleanTrajectory(0, dir)],
        minSteps: 2,
        minRunsPerTask: 1,
      });
      expect(synth.proposedCompiledSkills).toHaveLength(1);
      const compiledCandidate = synth.proposedCompiledSkills[0];
      if (!compiledCandidate) throw new Error("Expected compiled skill candidate");
      const dryRun = await runEphemeralWasi03SkillDryRun(compiledCandidate);
      expect(dryRun.ok).toBe(true);
      expect(dryRun.workflowLogVerified).toBe(true);
    },
    testLimit(60_000),
  );

  it(
    "enforces lock-cycle RAM zeroization (boundEnc !== currentEnc & locked fail-closed) on daemon MemoryV7Controller",
    async () => {
      const rig = await makeRig("astra-v71-lock-", tempDirs);
      let locked = false;
      let currentEnc: EncryptedStore | null = new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });
      const cfg = new ConfigStore(join(rig.dataDir, "config.json"));
      const timeline = new ScreenTimelineConnector({
        dataDir: rig.dataDir,
        encryptedStore: currentEnc,
      });

      const ctrl = createMemoryV7Handlers({
        config: cfg,
        dataPath: rig.dataDir,
        getEncryptedStore: () => currentEnc,
        isLocked: () => locked,
        getCompiledSkills: () => null,
        getScreenTimeline: () => timeline,
      });

      // Seed a skill while unlocked
      const procStore1 = ctrl.getProceduralSkillStoreIfUnlocked();
      expect(procStore1).not.toBeNull();
      const induced = await induceSkillsDuringSleepTime({
        trajectories: [makeCleanTrajectory(0, rig.workspace)],
        proceduralSkillStore: procStore1,
        minSteps: 2,
        minRunsPerTask: 1,
      });
      expect(induced.compiledCount).toBe(1);
      const firstProposed = induced.proposedSkills[0];
      if (!firstProposed) throw new Error("Expected proposed skill");
      const skillId = firstProposed.id;

      // Unlocked snapshot shows proposed skill & default-off visual memory
      const snap1 = await ctrl.getSnapshot();
      expect(snap1.locked).toBe(false);
      expect(snap1.skills).toHaveLength(1);
      expect(snap1.skills[0]?.state).toBe("proposed");
      expect(snap1.visual.enabled).toBe(false);
      expect(snap1.visual.visualThumbnailsEnabled).toBe(false);

      // Lock cycle -> releases cached handles & refuses all mutations fail-closed
      locked = true;
      ctrl.releaseLockedCaches();
      expect(ctrl.getProceduralSkillStoreIfUnlocked()).toBeNull();
      const snapLocked = await ctrl.getSnapshot();
      expect(snapLocked.locked).toBe(true);
      expect(snapLocked.skills).toHaveLength(0);
      await expect(ctrl.ratifySkill({ id: skillId })).rejects.toThrow(/locked/i);
      await expect(ctrl.configureVisual({ enabled: true })).rejects.toThrow(/locked/i);

      // Re-unlock with a fresh EncryptedStore instance (boundEnc !== currentEnc) -> rebinds cleanly
      locked = false;
      currentEnc = new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });
      const procStore2 = ctrl.getProceduralSkillStoreIfUnlocked();
      expect(procStore2).not.toBeNull();
      expect(procStore2).not.toBe(procStore1);

      const ratified = await ctrl.ratifySkill({
        id: skillId,
        expectedComponentSha256: firstProposed.componentSha256,
      });
      expect(ratified.ok).toBe(true);
      expect(ratified.skill?.state).toBe("active");

      const revoked = await ctrl.revokeSkill({ id: skillId, reason: "owner audit" });
      expect(revoked.ok).toBe(true);
      expect(revoked.skill?.state).toBe("revoked");

      const recal = await ctrl.recalibrateSkill({ id: skillId });
      expect(recal.ok).toBe(true);
      expect(recal.skill?.state).toBe("proposed");

      ctrl.releaseLockedCaches();
      await timeline.stop();
    },
    testLimit(60_000),
  );
});
