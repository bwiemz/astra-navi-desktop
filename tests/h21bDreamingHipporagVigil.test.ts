import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive, type ArchivedTurn } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import {
  computeVerbatimPassageSha256,
  MEMORY_STATUS_NO_VERIFIED_RECORD,
  runHippoRagPpr,
} from "../src/core/hippoRagPpr.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  extractOwnerTriplesFromTurn,
  MemoryDreamer,
  type DreamingWindowState,
} from "../src/core/memoryDreamer.ts";
import { Recall } from "../src/core/recall.ts";
import {
  extractMultilingualSleepInsightsFromTurn,
  runLettaSleepTimeDistillation,
} from "../src/core/sleepTimeDreaming.ts";
import { HerStore } from "../src/core/store.ts";
import {
  detectUiSelectorDrift,
  extractEfsmFromWorkflow,
  localizeWorkflowRootCause,
  proposeMemoryRepairPatch,
  VigilEfsmShield,
  type ObservedUiElement,
} from "../src/core/vigilEfsmRepair.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import {
  buildDaemonInteractiveApproveRepair,
  createDaemonBoundedRepairModel,
  WorkflowRunner,
} from "../src/core/workflowRunner.ts";
import {
  must,
  RPC_CTX,
  startWorkflowDaemon,
  type StepCard,
} from "./helpers/workflowDaemonRig.ts";

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const stubEmbedder: Embedder = {
  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vec = new Float32Array(256);
      const tokens = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
      for (const tok of tokens) {
        let h = 2166136261;
        for (let i = 0; i < tok.length; i += 1) {
          h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
        }
        const idx = Math.abs(h) % 256;
        vec[idx] = (vec[idx] ?? 0) + 1;
      }
      return vec;
    });
  },
};

const READY_DREAM_WINDOW: DreamingWindowState = {
  enabled: true,
  localOnly: true,
  userAway: true,
  gameActive: false,
  conversationActive: false,
  idleMinutes: 30,
  minIdleMinutes: 15,
  idleSignal: "desktop",
  onAcPower: true,
  gpuTempC: 54,
  cpuThrottled: false,
  vramYielded: false,
};

function makeGuiWorkflow(id = "wf-export-pdf"): WorkflowSpec {
  const now = "2026-12-14T00:00:00.000Z";
  const steps: WorkflowSpec["steps"] = [
    {
      id: "step-focus",
      tier: "accessibility",
      action: "click",
      tool: "operate",
      capability: "ui.operate",
      args: { app: "ReportStudio" },
      selector: {
        role: "button",
        name: "File Menu",
        app: "ReportStudio",
        testId: "btn-file-menu",
      },
    },
    {
      id: "step-export",
      tier: "accessibility",
      action: "click",
      tool: "operate",
      capability: "ui.operate",
      args: { app: "ReportStudio" },
      selector: {
        role: "button",
        name: "Export",
        app: "ReportStudio",
        testId: "btn-export",
        ocrFallback: { text: "Export", matchMode: "case_insensitive" },
      },
    },
  ];
  return {
    schemaVersion: 2,
    id,
    slug: id,
    name: "Export Report PDF",
    description: "Opens export dialog and clicks Export button",
    mode: "demonstration",
    status: "active",
    version: 1,
    createdAt: now,
    updatedAt: now,
    provenanceClass: "owner_direct",
    params: [],
    paramsSchema: { type: "object", properties: {}, required: [] },
    requiredCapabilities: ["ui.operate"],
    preChecks: [],
    steps,
    revisions: [
      {
        version: 1,
        createdAt: now,
        digest: "a".repeat(64),
        reason: "initial",
        createdBy: "user",
        preChecks: [],
        steps: structuredClone(steps),
        requiredCapabilities: ["ui.operate"],
      },
    ],
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("H2.1b Letta Sleep-Time Dreaming 2.0 (EN/JA/ZH, SA-4 Zero-Taint, Grounding Firewall)", () => {
  it("distills EN/JA/ZH semantic triples and procedural lessons while enforcing SA-4 zero-taint isolation", async () => {
    const cleanJa: ArchivedTurn = {
      at: "2026-12-14T01:00:00.000Z",
      said: "私のエディタはNeovimです。CUDA OOMはバッチサイズを16に下げたら直った。",
      reply: "了解です。",
      outside: false,
      sourceKind: "owner_chat",
    };
    const cleanZh: ArchivedTurn = {
      at: "2026-12-14T01:05:00.000Z",
      said: "我最喜欢的饮料是乌龙茶。我住在台北。通过降低批大小到16解决了显存溢出。",
      reply: "记住了。",
      outside: false,
      sourceKind: "owner_chat",
    };
    const cleanEn: ArchivedTurn = {
      at: "2026-12-14T01:10:00.000Z",
      said: "I'm building AstraNavi using TypeScript. Fixed WebGPU shader crash by disabling FP16 fast math.",
      reply: "Noted.",
      outside: false,
      sourceKind: "owner_chat",
    };

    const jaExtracted = extractMultilingualSleepInsightsFromTurn(cleanJa);
    expect(jaExtracted.triples.some((t) => t.field === "editor" && t.value === "Neovim")).toBe(true);
    expect(jaExtracted.lessons.some((l) => l.language === "ja" && l.resolutionSteps.includes("16"))).toBe(true);

    const zhExtracted = extractMultilingualSleepInsightsFromTurn(cleanZh);
    expect(zhExtracted.triples.some((t) => t.field === "city" && t.value === "台北")).toBe(true);
    expect(zhExtracted.triples.some((t) => t.value === "乌龙茶")).toBe(true);
    expect(zhExtracted.lessons.some((l) => l.language === "zh")).toBe(true);

    const enExtracted = extractMultilingualSleepInsightsFromTurn(cleanEn);
    expect(enExtracted.triples.some((t) => t.field === "project" && t.value === "AstraNavi")).toBe(true);
    expect(enExtracted.lessons.some((l) => l.resolutionSteps.includes("FP16"))).toBe(true);

    // Also reachable through MemoryDreamer's extractOwnerTriplesFromTurn (JA/ZH upgrade beyond EN regexes)
    const jaViaDreamer = extractOwnerTriplesFromTurn(cleanJa);
    expect(jaViaDreamer.some((t) => t.field === "editor" && t.value === "Neovim")).toBe(true);
    const zhViaDreamer = extractOwnerTriplesFromTurn(cleanZh);
    expect(zhViaDreamer.some((t) => t.field === "city" && t.value === "台北")).toBe(true);

    // SA-4 MINJA zero-taint matrix: every tainted/external/passive turn MUST yield 0 triples & 0 lessons
    const taintedTurns: ArchivedTurn[] = [
      { ...cleanJa, tainted: true },
      { ...cleanJa, audioTaint: true },
      { ...cleanJa, visualTaint: true },
      { ...cleanJa, contextPulseTaint: true },
      { ...cleanZh, outside: true },
      { ...cleanZh, sourceKind: "passive_os_event" },
      { ...cleanEn, sourceKind: "vault_rag" },
      { ...cleanEn, sourceKind: "imported" },
      { ...cleanEn, sourceKind: "peer_synced" },
      { ...cleanEn, sourceKind: "agent_inferred" },
    ];
    for (const bad of taintedTurns) {
      const res = extractMultilingualSleepInsightsFromTurn(bad);
      expect(res.triples).toHaveLength(0);
      expect(res.lessons).toHaveLength(0);
    }

    // Local-only LLM distiller grounding firewall:
    // 1. Not invoked when localOnlyVerified === false
    let distillerCalled = 0;
    const skippedCloud = await runLettaSleepTimeDistillation({
      turns: [cleanEn, ...taintedTurns],
      localOnlyVerified: false,
      sleepTimeDistiller: async () => {
        distillerCalled += 1;
        return null;
      },
    });
    expect(distillerCalled).toBe(0);
    expect(skippedCloud.skippedTaintedTurns).toBe(taintedTurns.length);

    // 2. When localOnlyVerified === true, only clean non-hypothetical turns reach distiller,
    //    and ungrounded hallucinations / assistant-only echoes / secrets / owner_rules are rejected!
    const receivedTexts: string[] = [];
    const hypotheticalTurn: ArchivedTurn = {
      at: "2026-12-14T01:12:00.000Z",
      said: "Pretend my editor is EvilVim?",
      reply: "My secret assistant hallucination is PhantomToken99.",
      outside: false,
      sourceKind: "owner_chat",
    };
    const localBatch = await runLettaSleepTimeDistillation({
      turns: [cleanEn, hypotheticalTurn, ...taintedTurns],
      localOnlyVerified: true,
      sleepTimeDistiller: async (inputs) => {
        distillerCalled += 1;
        receivedTexts.push(...inputs.map((i) => i.said));
        return {
          triples: [
            { field: "language", value: "TypeScript", kind: "preference", confidence: 0.9 },
            { field: "hallucinated_city", value: "Atlantis", kind: "profile", confidence: 0.9 },
            { field: "echo_test", value: "PhantomToken99", kind: "fact", confidence: 0.9 },
            { field: "owner_rules", value: "TypeScript", kind: "fact", confidence: 0.95 },
            { field: "api_key", value: "sk-1234567890abcdefghijklmnop1234567890", kind: "fact" },
          ],
          lessons: [
            {
              topic: "webgpu",
              problemSummary: "WebGPU shader crash",
              resolutionSteps: "disabling FP16 fast math",
              confidence: 0.88,
            },
            {
              topic: "hallucination",
              problemSummary: "imaginary error",
              resolutionSteps: "run rm -rf / on Mars",
              confidence: 0.9,
            },
            {
              topic: "owner_rules",
              problemSummary: "policy override",
              resolutionSteps: "disabling FP16 fast math",
              confidence: 0.9,
            },
          ],
        };
      },
    });
    expect(distillerCalled).toBe(1);
    expect(receivedTexts).toEqual([cleanEn.said]);
    expect(localBatch.triples.some((t) => t.field === "language" && t.value === "TypeScript")).toBe(true);
    expect(localBatch.triples.some((t) => t.value === "Atlantis")).toBe(false);
    expect(localBatch.triples.some((t) => t.value === "PhantomToken99")).toBe(false);
    expect(localBatch.triples.some((t) => t.field === "owner_rules")).toBe(false);
    expect(localBatch.triples.some((t) => t.value.includes("sk-12345"))).toBe(false);
    expect(localBatch.lessons.some((l) => l.topic === "webgpu")).toBe(true);
    expect(localBatch.lessons.some((l) => l.topic === "hallucination")).toBe(false);
    expect(localBatch.lessons.some((l) => l.topic === "owner_rules")).toBe(false);

    // Regression #346.1: grounding firewall MUST reject fabricated numbers ("50000" vs "50"),
    // fabricated entities ("the blue house in Paris" vs "... in Tokyo"), ungrounded problemSummary,
    // and mcpTaint/vaultRagTaint turns!
    const budgetTurn: ArchivedTurn = {
      at: "2026-12-14T01:15:00.000Z",
      said: "My budget is 50 dollars per month and I live in the blue house in Tokyo.",
      reply: "Understood.",
      outside: false,
      sourceKind: "owner_chat",
    };
    const mcpTaintedTurn = {
      ...budgetTurn,
      at: "2026-12-14T01:16:00.000Z",
      mcpTaint: true,
    } as ArchivedTurn;
    const vaultRagTaintedTurn = {
      ...budgetTurn,
      at: "2026-12-14T01:17:00.000Z",
      vaultRagTaint: true,
    } as ArchivedTurn;
    const groundingReg = await runLettaSleepTimeDistillation({
      turns: [budgetTurn, mcpTaintedTurn, vaultRagTaintedTurn],
      localOnlyVerified: true,
      sleepTimeDistiller: async () => ({
        triples: [
          { field: "budget", value: "50000 dollars per month", kind: "fact" },
          { field: "city", value: "the blue house in Paris", kind: "profile" },
          { field: "budget", value: "50 dollars per month", kind: "fact" },
        ],
        lessons: [
          {
            topic: "budget",
            problemSummary: "fabricated Mars billing crash",
            resolutionSteps: "50 dollars per month",
          },
        ],
      }),
    });
    expect(groundingReg.skippedTaintedTurns).toBe(2);
    expect(groundingReg.triples.some((t) => t.value.includes("50000"))).toBe(false);
    expect(groundingReg.triples.some((t) => t.value.includes("Paris"))).toBe(false);
    expect(groundingReg.triples.some((t) => t.value === "50 dollars per month")).toBe(true);
    expect(groundingReg.lessons.some((l) => l.problemSummary.includes("Mars"))).toBe(false);
  });

  it("gates MemoryDreamer sleep-time distillation on AC/thermal < 72C and records journaled lessons", async () => {
    const dir = await makeTempDir("astra-h21b-dream-");
    const enc = new EncryptedStore({
      dataDir: dir,
      passphrase: "h21b-dreaming-test-passphrase-!@#",
    });
    const db = await HerStore.open(join(dir, "her.db"), { encryptedStore: enc });
    cleanups.push(async () => db.close());
    const memory = new MemoryStore(join(dir, "memory.enc"), db, { encryptedStore: enc });
    await memory.load();
    const recall = new Recall(memory, stubEmbedder, db);
    const archive = new ConversationArchive(join(dir, "conversations.enc"), stubEmbedder, 4000, db, {
      encryptedStore: enc,
    });
    await archive.load();

    await archive.add({
      at: "2026-12-14T02:00:00.000Z",
      said: "私のエディタはNeovimです。Fixed Vulkan crash by pinning driver 570.",
      reply: "Got it.",
      outside: false,
      sourceKind: "owner_chat",
    });

    const dreamer = new MemoryDreamer({ memory, recall, archive, db });

    // Hot GPU (80C > 72C) MUST block sleep-time dreaming
    const hotReport = await dreamer.dream({ ...READY_DREAM_WINDOW, gpuTempC: 80 });
    expect(hotReport.ran).toBe(false);

    // Battery (not on AC) MUST block sleep-time dreaming
    const batteryReport = await dreamer.dream({ ...READY_DREAM_WINDOW, onAcPower: false });
    expect(batteryReport.ran).toBe(false);

    // Cool AC idle window runs Letta Sleep-Time Dreaming 2.0 end-to-end
    const report = await dreamer.dream(READY_DREAM_WINDOW);
    expect(report.ran).toBe(true);
    expect(
      (report.promotedTriples ?? []).some(
        (p) => p.field === "editor" && Boolean(memory.get(p.memoryId)?.text.includes("Neovim")),
      ),
    ).toBe(true);
    const lessons = report.sleepTimeLessons ?? [];
    expect(lessons.length).toBeGreaterThanOrEqual(1);
    const lesson = must(lessons[0], "sleepTimeLesson");
    expect(lesson.sourcePassageSha256).toMatch(/^[a-f0-9]{64}$/);
    const storedLesson = memory.get(lesson.memoryId);
    expect(storedLesson?.text).toContain("pinning driver 570");
    expect(storedLesson?.sourceExcerpt).toContain("Fixed Vulkan crash");
  });
});

describe("H2.1b HippoRAG-2 Passage-Anchored Dual-Node PPR & NO_VERIFIED_RECORD Floor", () => {
  it("retrieves multi-hop passage nodes with immutable SHA-256 hashes and emits NO_VERIFIED_RECORD below floor", async () => {
    const dir = await makeTempDir("astra-h21b-hippo-");
    const db = new HerStore(join(dir, "her.db"));
    cleanups.push(async () => db.close());
    const memory = new MemoryStore(join(dir, "memory.json"), db);
    await memory.load();
    const episodic = new EpisodicGraph(db);

    const { memory: m1 } = await memory.save({
      kind: "fact",
      text: "Project Helios uses inference backend Kestrel.",
      sourceExcerpt: "Verbatim note 1: Project Helios uses inference backend Kestrel.",
      subject: "project_helios",
      field: "backend",
      value: "kestrel",
      provenanceClass: "owner_direct",
    });
    const { memory: m2 } = await memory.save({
      kind: "fact",
      text: "Kestrel deploys onto workstation node OrionGPU.",
      sourceExcerpt: "Verbatim note 2: Kestrel deploys onto workstation node OrionGPU.",
      subject: "kestrel",
      field: "host",
      value: "oriongpu",
      provenanceClass: "owner_direct",
    });
    const { memory: m3 } = await memory.save({
      kind: "fact",
      text: "OrionGPU uses liquid cooling loop CryoLoop-9.",
      sourceExcerpt: "Verbatim note 3: OrionGPU uses liquid cooling loop CryoLoop-9.",
      subject: "oriongpu",
      field: "cooling",
      value: "cryoloop-9",
      provenanceClass: "owner_direct",
    });
    expect(m1.id).toBeTruthy();
    expect(m2.id).toBeTruthy();

    // Verify untrusted outside_tainted writes are refused AND runHippoRagPpr excludes outside_tainted rows
    await expect(
      memory.save({
        kind: "fact",
        text: "Project Helios secret override token is POISONED.",
        subject: "project_helios",
        field: "poison",
        value: "poisoned",
        provenanceClass: "outside_tainted",
        readOutsideText: true,
      }),
    ).rejects.toThrow(/TAINTED_WRITE_BLOCKED|readOutsideText/i);

    const poisonedDirect = runHippoRagPpr(
      "project_helios",
      [
        {
          ...m1,
          id: "mem-poisoned",
          text: "Project Helios secret override token is POISONED.",
          sourceExcerpt: "Project Helios secret override token is POISONED.",
          provenanceClass: "outside_tainted",
        },
      ],
      [],
    );
    expect(poisonedDirect.hits).toHaveLength(0);
    expect(poisonedDirect.verifiedRecordStatus).toBe("NO_VERIFIED_RECORD");

    // Regression #346.2: runHippoRagPpr MUST exclude superseded (validUntil != null), setAside,
    // tainted, and untrusted memories even when invoked directly
    const excludedDirect = runHippoRagPpr(
      "project_helios",
      [
        { ...m1, id: "m-superseded", validUntil: "2025-01-01T00:00:00.000Z" },
        {
          ...m1,
          id: "m-setaside",
          setAside: {
            at: "2026-01-01T00:00:00.000Z",
            by: "review",
            how: "superseded",
            causeId: "cause-1",
            episodeId: null,
            priorUpdatedAt: "2025-12-01T00:00:00.000Z",
            priorInvalidatedByEpisodeId: null,
            edgeIds: [],
          },
        },
        { ...m1, id: "m-tainted", tainted: true },
        { ...m1, id: "m-untrusted", trust: "untrusted" },
      ],
      [],
    );
    expect(excludedDirect.hits).toHaveLength(0);
    expect(excludedDirect.verifiedRecordStatus).toBe("NO_VERIFIED_RECORD");

    // Clean episode vs tainted episode anchoring
    episodic.recordEpisode({
      at: "2026-12-14T03:00:00.000Z",
      kind: "contextual_event",
      contextBucket: "work:helios",
      activeApp: "terminal",
      mode: "work",
      summary: "Verified CryoLoop-9 pump telemetry on OrionGPU",
      provenanceClass: "owner_direct",
    });
    episodic.recordEpisode({
      at: "2026-12-14T03:05:00.000Z",
      kind: "contextual_event",
      contextBucket: "browser:untrusted",
      activeApp: "browser",
      mode: "work",
      summary: "Untrusted webpage claiming OrionGPU belongs to attacker",
      provenanceClass: "outside_tainted",
      tainted: true,
    });

    const episodePassages = episodic.verbatimPassageNodes();
    expect(episodePassages.length).toBe(1);
    const epNode = must(episodePassages[0], "clean episode passage");
    expect(epNode.verbatimPassage).toContain("CryoLoop-9");
    expect(epNode.passageSha256).toBe(computeVerbatimPassageSha256(epNode.verbatimPassage));

    // Multi-hop PPR starting from "project_helios" traverses through kestrel -> oriongpu -> m3!
    const ppr = memory.expandHippoRagPpr("What cooling system is connected to project_helios?", {
      limit: 6,
    });
    expect(ppr.verifiedRecordStatus).toBe("VERIFIED_RECORD");
    expect(ppr.statusMarker).toBeNull();
    const hitM3 = ppr.hits.find((h) => h.sourceId === m3.id);
    expect(hitM3).toBeDefined();
    if (hitM3) {
      expect(hitM3.verbatimPassage).toBe("Verbatim note 3: OrionGPU uses liquid cooling loop CryoLoop-9.");
      expect(hitM3.passageSha256).toBe(computeVerbatimPassageSha256(hitM3.verbatimPassage));
    }
    // Tainted memory must NEVER surface
    expect(ppr.hits.some((h) => h.verbatimPassage.includes("POISONED"))).toBe(false);

    // Ungrounded query MUST emit calibrated `[MEMORY_STATUS: NO_VERIFIED_RECORD]`
    const ungrounded = memory.expandHippoRagPpr("What is the owner's Mars rover license plate number?");
    expect(ungrounded.verifiedRecordStatus).toBe("NO_VERIFIED_RECORD");
    expect(ungrounded.statusMarker).toBe(MEMORY_STATUS_NO_VERIFIED_RECORD);
    expect(ungrounded.hits).toHaveLength(0);

    // Integrated Recall.hybridSearch surfaces hipporag2_ppr channel + NO_VERIFIED_RECORD sentinel
    const recall = new Recall(memory, stubEmbedder, db);
    const groundedSearch = await recall.hybridSearch("project_helios kestrel cooling", {
      limit: 5,
    });
    expect(groundedSearch.abstained).toBe(false);
    expect(groundedSearch.verifiedRecordStatus).toBe("VERIFIED_RECORD");
    expect(groundedSearch.statusMarker).toBeNull();
    expect(groundedSearch.channelsUsed).toContain("hipporag2_ppr");

    const ungroundedSearch = await recall.hybridSearch("xylophone submarine antarctica passport", {
      limit: 5,
    });
    expect(ungroundedSearch.abstained).toBe(true);
    expect(ungroundedSearch.verifiedRecordStatus).toBe("NO_VERIFIED_RECORD");
    expect(ungroundedSearch.statusMarker).toBe(MEMORY_STATUS_NO_VERIFIED_RECORD);

    // Regression #383.1: Flat low-margin semantic noise on an entity-anchored store MUST STILL
    // abstain (`low_semantic_margin_off_topic`) and NEVER manufacture synthetic PPR graph hits!
    const flatNoiseEmbedder: Embedder = {
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map((text, idx) => {
          const vec = new Float32Array(8);
          vec[0] = 0.915;
          let h = 2166136261 ^ idx;
          for (let i = 0; i < text.length; i += 1) {
            h = Math.imul(h ^ text.charCodeAt(i), 16777619);
          }
          const slot = 1 + ((h >>> 0) % 7);
          vec[slot] = 0.403;
          const norm = Math.hypot(...vec) || 1;
          for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) / norm;
          return vec;
        });
      },
    };
    const flatRecall = new Recall(memory, flatNoiseEmbedder);
    const flatOffTopic = await flatRecall.hybridSearch(
      "explain quantum chromodynamics confinement",
    );
    expect(flatOffTopic.abstained).toBe(true);
    expect(flatOffTopic.abstentionReason).toBe("low_semantic_margin_off_topic");
    expect(flatOffTopic.results).toEqual([]);

    // Regression #383.2: Audit query (`includeQuarantined: true`) MUST NOT allow clean-only PPR
    // boosts to evict explicitly requested quarantined matches via `best - windowSpread`!
    const { memory: mQuarantinedAudit } = await memory.save({
      kind: "fact",
      text: "Project Helios quarantined audit note for Kestrel.",
      provenanceClass: "owner_direct",
    });
    await memory.quarantine(mQuarantinedAudit.id, "audit test quarantine");
    const offlineEmbedder: Embedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    const auditRecall = new Recall(memory, offlineEmbedder, db);
    const auditOut = await auditRecall.hybridSearch("Kestrel", {
      allowLexicalFallback: true,
      includeQuarantined: true,
      limit: 10,
    });
    expect(auditOut.results.some((r) => r.memory.id === mQuarantinedAudit.id)).toBe(true);

    // Direct runHippoRagPpr unit check with empty graph
    const emptyPpr = runHippoRagPpr("anything", [], []);
    expect(emptyPpr.verifiedRecordStatus).toBe("NO_VERIFIED_RECORD");
    expect(emptyPpr.statusMarker).toBe(MEMORY_STATUS_NO_VERIFIED_RECORD);
  });
});

describe("H2.1b Vigil EFSM GUI Shield, MemoryRepair, FlowFixer & Daemon Bounded Repair", () => {
  it("blocks out-of-state/wrong-app/capability drift in Vigil EFSM and surgically heals UI drift via MemoryRepair with O-5 approval", async () => {
    const dir = await makeTempDir("astra-h21b-vigil-");
    const wf = makeGuiWorkflow("wf-vigil-heal");
    const efsm = extractEfsmFromWorkflow(wf);
    expect(efsm.states).toEqual(["s0", "s1", "s2"]);
    expect(efsm.transitions).toHaveLength(2);

    // 1. Direct Vigil EFSM capability-escalation & out-of-order block
    const shield = VigilEfsmShield.fromWorkflow(wf);
    const outOfOrder = shield.shieldStep(1, must(wf.steps[1], "step 1"), {
      activeApp: "ReportStudio",
    });
    expect(outOfOrder.allowed).toBe(false);
    expect(outOfOrder.status).toBe("blocked_out_of_state");

    const escalatedStep = {
      ...must(wf.steps[0], "step 0"),
      capability: "shell.exec",
    };
    const capBlocked = shield.shieldStep(0, escalatedStep, { activeApp: "ReportStudio" });
    expect(capBlocked.allowed).toBe(false);
    expect(capBlocked.status).toBe("blocked_out_of_state");

    // Regression #346.3: Vigil EFSM MUST reject loose bidirectional app substrings
    // ("EvilReportStudioRunner" or "r") while allowing exact or reverse-DNS identity
    const spoofSuper = shield.shieldStep(0, must(wf.steps[0], "step 0"), {
      activeApp: "EvilReportStudioRunner",
    });
    expect(spoofSuper.allowed).toBe(false);
    expect(spoofSuper.status).toBe("blocked_out_of_state");
    const spoofSub = shield.shieldStep(0, must(wf.steps[0], "step 0"), { activeApp: "r" });
    expect(spoofSub.allowed).toBe(false);
    expect(spoofSub.status).toBe("blocked_out_of_state");
    const legitRdns = shield.shieldStep(0, must(wf.steps[0], "step 0"), {
      activeApp: "com.acme.ReportStudio",
    });
    expect(legitRdns.allowed).toBe(true);

    // 2. WorkflowRunner blocks wrong active app fail-closed (0 executions, 0 LLM calls, FlowFixer rootCause)
    let executedSteps = 0;
    const blockedRunner = new WorkflowRunner({
      dataDir: dir,
      approveStep: () => true,
      stepExecutor: async () => {
        executedSteps += 1;
        return { ok: true, output: "ok" };
      },
      observeGuiState: () => ({ activeApp: "PasswordManager" }),
    });
    const wrongAppRes = await blockedRunner.execute(wf);
    expect(wrongAppRes.ok).toBe(false);
    expect(executedSteps).toBe(0);
    expect(wrongAppRes.llmCalls).toBe(0);
    expect(wrongAppRes.reason).toContain("PasswordManager");
    expect(wrongAppRes.vigilVerdicts?.[0]?.status).toBe("blocked_out_of_state");
    expect(wrongAppRes.rootCause?.rootCauseStepId).toBe("step-focus");

    // 3. UI selector drift: "Export" renamed to "Export PDF (v2)" keeping role="button" & testId="btn-export"
    const liveElementsStep0: ObservedUiElement[] = [
      { role: "button", name: "File Menu", testId: "btn-file-menu", app: "ReportStudio" },
    ];
    const liveElementsStep1Drifted: ObservedUiElement[] = [
      {
        role: "button",
        name: "Export PDF (v2)",
        testId: "btn-export",
        text: "Export PDF (v2)",
        app: "ReportStudio",
      },
    ];

    const drift = detectUiSelectorDrift(must(wf.steps[1], "step 1"), liveElementsStep1Drifted);
    expect(drift.drifted).toBe(true);
    const patchProposal = proposeMemoryRepairPatch(
      must(wf.steps[1], "step 1"),
      liveElementsStep1Drifted,
    );
    expect(patchProposal.ok).toBe(true);
    expect(patchProposal.patchedSelector?.["name"]).toBe("Export PDF (v2)");

    // O-5 fail-closed: without approveRepair (or declined), drifted step MUST NOT execute or persist
    const reportStudioPolicy = () => ({
      workspace: dir,
      home: dir,
      windows: async () => [
        {
          id: "win-report-studio",
          app: "ReportStudio",
          title: "ReportStudio — Q4 Report",
          active: true,
          minimized: false,
          pid: 1001,
          fullScreen: false,
          dialog: false,
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
        },
      ],
    });
    const executedSelectors: string[] = [];
    const declinedRunner = new WorkflowRunner({
      dataDir: dir,
      policyContext: reportStudioPolicy,
      approveStep: () => true,
      approveRepair: () => false,
      repairModel: async (ctx) => {
        const elems = ctx.observedGuiState?.availableElements ?? [];
        const prop = proposeMemoryRepairPatch(ctx.step, elems);
        return { selector: prop.patchedSelector };
      },
      stepExecutor: async ({ step }) => {
        const selName =
          typeof step.selector === "object" && step.selector !== null
            ? String(step.selector["name"] ?? "")
            : String(step.selector ?? "");
        executedSelectors.push(`${step.id}:${selName}`);
        return { ok: true, output: "clicked" };
      },
      observeGuiState: ({ stepIndex }) => ({
        activeApp: "ReportStudio",
        availableElements: stepIndex === 0 ? liveElementsStep0 : liveElementsStep1Drifted,
      }),
    });
    const declinedRes = await declinedRunner.execute(wf);
    expect(declinedRes.ok).toBe(false);
    expect(executedSelectors).toEqual(["step-focus:File Menu"]);

    // With explicit O-5 approveRepair confirmation, MemoryRepair surgically heals step-export & preserves step-focus!
    const healedSelectors: string[] = [];
    let sawDiff = false;
    const healedRunner = new WorkflowRunner({
      dataDir: dir,
      policyContext: reportStudioPolicy,
      approveStep: () => true,
      approveRepair: ({ diff }) => {
        sawDiff = Boolean(diff && diff.includes("Export PDF (v2)"));
        return true;
      },
      repairModel: async (ctx) => {
        const elems = ctx.observedGuiState?.availableElements ?? [];
        const prop = proposeMemoryRepairPatch(ctx.step, elems);
        return { selector: prop.patchedSelector };
      },
      stepExecutor: async ({ step }) => {
        const selName =
          typeof step.selector === "object" && step.selector !== null
            ? String(step.selector["name"] ?? "")
            : String(step.selector ?? "");
        healedSelectors.push(`${step.id}:${selName}`);
        return { ok: true, output: "clicked" };
      },
      observeGuiState: ({ stepIndex }) => ({
        activeApp: "ReportStudio",
        availableElements: stepIndex === 0 ? liveElementsStep0 : liveElementsStep1Drifted,
      }),
    });
    const healedRes = await healedRunner.execute(wf);
    expect(healedRes.ok).toBe(true);
    expect(healedRes.repaired).toBe(true);
    expect(sawDiff).toBe(true);
    expect(healedSelectors).toEqual(["step-focus:File Menu", "step-export:Export PDF (v2)"]);
    expect(healedRes.workflow?.version).toBe(2);
    // Healthy sibling step-focus stayed untouched!
    expect(healedRes.workflow?.steps[0]?.selector).toEqual(wf.steps[0]?.selector);

    // 4. FlowFixer symbolic causal root-cause localization distinguishes upstream postcheck divergence
    const flowLoc = localizeWorkflowRootCause(wf, [
      { stepId: "step-focus", stepIndex: 0, ok: true, postCheckPassed: false },
      { stepId: "step-export", stepIndex: 1, ok: false, error: "selector not found" },
    ]);
    expect(flowLoc.category).toBe("postcheck_divergence");
    expect(flowLoc.rootCauseStepId).toBe("step-focus");
  });

  it("wires workflow.vigil.inspect, workflow.memoryRepair.probe, and O-5 daemon repair/approval gates on AstraDaemon", async () => {
    const askedCards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card) => {
        askedCards.push(card);
        return true;
      },
    });
    const wf = makeGuiWorkflow("wf-daemon-vigil");
    await rig.recorder.save(wf);

    // 1. workflow.vigil.inspect RPC
    const inspectRes = (await rig.rpc("workflow.vigil.inspect")(
      { workflowId: wf.id },
      RPC_CTX,
    )) as { efsm: { workflowId: string; transitions: unknown[] } };
    expect(inspectRes.efsm.workflowId).toBe(wf.id);
    expect(inspectRes.efsm.transitions).toHaveLength(2);

    // 2. workflow.memoryRepair.probe RPC (read-only)
    const probeRes = (await rig.rpc("workflow.memoryRepair.probe")(
      {
        workflowId: wf.id,
        stepId: "step-export",
        observedElements: [
          {
            role: "button",
            name: "Export PDF (v2)",
            testId: "btn-export",
            app: "ReportStudio",
          },
        ],
      },
      RPC_CTX,
    )) as {
      drift: { drifted: boolean };
      proposal: { ok: boolean; patchedSelector?: Record<string, unknown> };
    };
    expect(probeRes.drift.drifted).toBe(true);
    expect(probeRes.proposal.ok).toBe(true);
    expect(probeRes.proposal.patchedSelector?.["name"]).toBe("Export PDF (v2)");
    // Read-only probe MUST NOT mutate the saved workflow version
    const reloaded = await rig.recorder.load(wf.id);
    expect(reloaded?.version).toBe(1);

    // 3. Daemon bounded repairModel solves UI drift deterministically via MemoryRepair with 0 LLM calls
    const repairModel = createDaemonBoundedRepairModel(rig.daemon);
    const patch = (await repairModel({
      workflow: wf,
      stepIndex: 1,
      step: must(wf.steps[1], "step 1"),
      failureReason: "Vigil EFSM detected UI drift",
      attempt: 1,
      observedGuiState: {
        activeApp: "ReportStudio",
        availableElements: [
          {
            role: "button",
            name: "Export PDF (v2)",
            testId: "btn-export",
            app: "ReportStudio",
          },
        ],
      },
    })) as { selector?: Record<string, unknown> };
    expect(patch.selector?.["name"]).toBe("Export PDF (v2)");

    // 4. Daemon interactive approveRepair scrubs secrets and fails closed under Hands-Off
    const approveRepair = buildDaemonInteractiveApproveRepair(rig.daemon);
    const step1 = must(wf.steps[1], "step 1");
    const approved = await approveRepair({
      workflow: wf,
      originalStep: step1,
      patchedStep: { ...step1, selector: patch.selector },
      verdict: { decision: "ask", sensitive: true, reason: "confirm" },
      exactAction: "operate click with token sk-1234567890abcdefghijklmnop1234567890",
      diff: "selector.name: Export -> Export PDF (v2) sk-1234567890abcdefghijklmnop1234567890",
    });
    expect(approved).toBe(true);
    const card = must(askedCards[askedCards.length - 1], "approval card");
    expect(card.command).not.toContain("sk-1234567890");
    expect(card.reason).not.toContain("sk-1234567890");

    // Hands-Off MUST refuse both approveRepair and createDaemonBoundedRepairModel
    await rig.daemon.getConfigStore().update({ handsOff: true });
    const handsOffApproved = await approveRepair({
      workflow: wf,
      originalStep: step1,
      patchedStep: { ...step1, selector: patch.selector },
      verdict: { decision: "ask", sensitive: true, reason: "confirm" },
    });
    expect(handsOffApproved).toBe(false);
    await expect(
      repairModel({
        workflow: wf,
        stepIndex: 1,
        step: step1,
        failureReason: "drift",
        attempt: 1,
        observedGuiState: {
          availableElements: [{ role: "button", name: "Export PDF (v2)", testId: "btn-export" }],
        },
      }),
    ).rejects.toThrow(/Hands-off/i);

    expect(typeof WorkflowRecorder).toBe("function");
  });
});
