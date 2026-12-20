import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runV64DualControlAndGraphBenchmark } from "../evals/v64DualControlAndGraph.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  ErasureReceiptStore,
  executeCryptographicErasure,
  verifyErasureCascadeReceipt,
} from "../src/core/erasureCascade.ts";
import { GuidedCoach } from "../src/core/guidedCoachCore.ts";
import {
  computeLessonMasteryLevel,
  describeScaffoldingForLevel,
  MASTERY_LEVELS,
} from "../src/core/lessonFading.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import { LESSONS_SEALED_FILE, LessonsStore } from "../src/core/lessons.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";
import {
  createProjectGraphLocalMcpProvider,
  PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE,
  ProjectKnowledgeGraphStore,
} from "../src/core/projectKnowledgeGraph.ts";
import { indexWorkspaceAst, queryRepoAstGraph } from "../src/core/repoAstGraph.ts";
import { HerStore } from "../src/core/store.ts";
import type { StoryDraft } from "../src/core/storiesStore.ts";
import type { Mark } from "../src/core/theseTwo/types.ts";
import { parseUnrealBuildLog, type UnrealRedBuildDiagnosis } from "../src/core/unrealBuildWatch.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { createProjectGraphHandlers } from "../src/daemon/handlers/projectGraphHandlers.ts";
import { createProjectGraphIpc } from "../src/main/projectGraphIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

const NOOP_OUTCOME_DEPS: OutcomeDeps = {
  fs: {
    realpath: async (p: string) => p,
    lstat: async () => ({ isDirectory: () => true }),
  } as unknown as OutcomeDeps["fs"],
  dataDir: "/nowhere/data",
  exclusionPolicy: () => null,
  wait: async () => undefined,
  platform: "linux",
  insideDataDir: async () => false,
};

describe("Phase v6.4 Track 1 — Bi-Temporal Project Knowledge Graph, RepoGraph AST & Fading-Scaffolding Co-Pilot", () => {
  it("tracks bi-temporal valid/ingestion time, cleanly supersedes stale facts, supports time-travel, and stays CLM-60 lazy", async () => {
    const root = await makeTempDir("astra-v64-bitemporal-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    let nowMs = Date.parse("2026-09-01T10:00:00.000Z");
    const store = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });

    // CLM-60: zero cold-boot writes on construction or load
    await store.load();
    expect(existsSync(join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE))).toBe(false);

    const t1 = "2026-09-01T10:00:00.000Z";
    const f1 = await store.recordFact({
      projectId: "proj-horizon",
      projectName: "Resonant Horizon",
      entity: "RenderPipeline",
      attribute: "graphics_api",
      value: "DX11-Legacy",
      validFrom: t1,
      ingestedAt: t1,
      source: "owner_direct",
      branch: "main",
    });
    expect(f1.supersededIds).toEqual([]);
    expect(existsSync(join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE))).toBe(true);

    // Raw sealed ciphertext on disk must NOT contain plaintext fact values
    const rawSealed = readFileSync(join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE), "utf8");
    expect(rawSealed).not.toContain("DX11-Legacy");
    expect(rawSealed).not.toContain("RenderPipeline");

    // Supersede at t2 (ingested at t2Ingest)
    nowMs = Date.parse("2026-10-05T14:00:00.000Z");
    const t2 = "2026-10-05T14:00:00.000Z";
    const f2 = await store.recordFact({
      projectId: "proj-horizon",
      entity: "RenderPipeline",
      attribute: "graphics_api",
      value: "Vulkan-1.3",
      validFrom: t2,
      ingestedAt: t2,
      source: "owner_direct",
      branch: "feat/vulkan",
    });
    expect(f2.supersededIds).toEqual([f1.fact.id]);

    // Active-only query returns ONLY Vulkan-1.3 (zero stale contradictions!)
    const active = await store.queryFacts({
      projectId: "proj-horizon",
      entity: "RenderPipeline",
      attribute: "graphics_api",
      includeSuperseded: false,
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.value).toBe("Vulkan-1.3");
    expect(active[0]?.supersededBy).toBeNull();

    // Time-travel query asOfValid during September returns DX11-Legacy!
    const inSept = await store.queryFacts({
      projectId: "proj-horizon",
      entity: "RenderPipeline",
      attribute: "graphics_api",
      asOfValid: "2026-09-15T00:00:00.000Z",
    });
    expect(inSept).toHaveLength(1);
    expect(inSept[0]?.value).toBe("DX11-Legacy");

    // Provenance time-travel asOfIngested before Oct 5 sees DX11-Legacy as still open
    const asKnownInSept = await store.queryFacts({
      projectId: "proj-horizon",
      entity: "RenderPipeline",
      attribute: "graphics_api",
      asOfValid: "2026-10-10T00:00:00.000Z",
      asOfIngested: "2026-09-20T00:00:00.000Z",
    });
    expect(asKnownInSept).toHaveLength(1);
    expect(asKnownInSept[0]?.value).toBe("DX11-Legacy");

    // Survives reload from encrypted storage with full history intact
    const reopened = new ProjectKnowledgeGraphStore({ encryptedStore: enc, nowMs: () => nowMs });
    const history = await reopened.queryFacts({
      projectId: "proj-horizon",
      includeSuperseded: true,
    });
    expect(history).toHaveLength(2);
    expect(history.find((h) => h.id === f1.fact.id)?.supersededBy).toBe(f2.fact.id);
    expect(history.find((h) => h.id === f1.fact.id)?.validTo).toBe(t2);
  });

  it("indexes real TS/JS (compiler AST), C++/UE5, Rust, and Python symbols, rejects traversal/symlinks, and serves local MCP tools", async () => {
    const root = await makeTempDir("astra-v64-repograph-");
    const repoDir = join(root, "repo");
    const outsideDir = join(root, "outside");
    const dataDir = join(root, "data");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "Source"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    await writeFile(
      join(repoDir, "src", "math.ts"),
      `export function computeDamage(base: number, mult: number): number {
  return clampDamage(base * mult);
}
export function clampDamage(val: number): number {
  return Math.max(0, val);
}
`,
      "utf8",
    );
    await writeFile(
      join(repoDir, "src", "combat.ts"),
      `import { computeDamage } from "./math.ts";
export class CombatEngine {
  resolveHit(base: number): number {
    return computeDamage(base, 1.5);
  }
}
`,
      "utf8",
    );
    await writeFile(
      join(repoDir, "Source", "Hero.h"),
      `#pragma once
UCLASS()
class GAME_API AHeroCharacter : public ACharacter {
public:
  UFUNCTION()
  void TriggerParry(float WindowSec);
};
`,
      "utf8",
    );
    await writeFile(
      join(repoDir, "Source", "Hero.cpp"),
      `#include "Hero.h"
void AHeroCharacter::TriggerParry(float WindowSec) {
  ApplyParryImpulse(WindowSec);
}
`,
      "utf8",
    );
    await writeFile(
      join(repoDir, "src", "worker.rs"),
      `pub struct AudioMixer;
impl AudioMixer {
  pub fn mix_frame(&self) { normalize_gain(); }
}
pub fn normalize_gain() {}
`,
      "utf8",
    );
    await writeFile(
      join(repoDir, "src", "bake.py"),
      `class TextureBaker:
    def bake_normal(self, path):
        return compress_bc5(path)

def compress_bc5(path):
    return path
`,
      "utf8",
    );
    // Sensitive file & symlink escape pointing outside workspace
    await writeFile(join(repoDir, ".env"), "SECRET_KEY=sk-live-1234567890abcdef123456\n", "utf8");
    const outsideSecret = join(outsideDir, "escape.ts");
    await writeFile(outsideSecret, "export function leakedOutside() { return 42; }\n", "utf8");
    await symlink(outsideSecret, join(repoDir, "src", "symlink_escape.ts"));

    const astSnap = await indexWorkspaceAst({
      projectId: "proj-ast",
      rootDir: repoDir,
    });
    expect(astSnap.parserBackend).toBe("typescript-ast");
    expect(astSnap.symbols.some((s) => s.name === "computeDamage" && s.language === "typescript")).toBe(true);
    expect(astSnap.symbols.some((s) => s.name === "AHeroCharacter" && s.kind === "uclass")).toBe(true);
    expect(astSnap.symbols.some((s) => s.qualifiedName === "AHeroCharacter::TriggerParry")).toBe(true);
    expect(astSnap.symbols.some((s) => s.qualifiedName === "AudioMixer::mix_frame" && s.language === "rust")).toBe(true);
    expect(astSnap.symbols.some((s) => s.qualifiedName === "TextureBaker.bake_normal" && s.language === "python")).toBe(true);

    // Symlink escape & sensitive .env MUST NEVER be indexed
    expect(astSnap.symbols.some((s) => s.name === "leakedOutside")).toBe(false);
    expect(astSnap.rejectedPaths.some((r) => r.reason === "symlink_rejected")).toBe(true);
    expect(astSnap.rejectedPaths.some((r) => r.reason === "sensitive_path")).toBe(true);

    // Explicit path-traversal target refusal
    const traversalSnap = await indexWorkspaceAst({
      projectId: "proj-ast",
      rootDir: repoDir,
      targetPaths: ["../outside/escape.ts", "src/symlink_escape.ts"],
    });
    expect(traversalSnap.fileCount).toBe(0);
    expect(traversalSnap.rejectedPaths.map((r) => r.reason)).toEqual(
      expect.arrayContaining(["outside_workspace", "symlink_rejected"]),
    );

    // Caller / callee resolution
    const q = queryRepoAstGraph(astSnap, { symbolName: "computeDamage", direction: "both" });
    expect(q.matchedSymbols[0]?.name).toBe("computeDamage");
    expect(q.callers.some((c) => c.symbol?.qualifiedName === "CombatEngine.resolveHit")).toBe(true);
    expect(q.callees.some((c) => c.symbol?.name === "clampDamage")).toBe(true);

    // Local MCP-compatible tool provider (project_graph_query, repo_symbol_graph, project_resolution_episodes)
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const graphStore = new ProjectKnowledgeGraphStore({ encryptedStore: enc });
    await graphStore.indexProjectWorkspace({ projectId: "proj-ast", rootDir: repoDir });
    await graphStore.recordFact({
      projectId: "proj-ast",
      entity: "CombatEngine",
      attribute: "owner",
      value: "gameplay-team",
    });

    const mcp = createProjectGraphLocalMcpProvider(() => graphStore);
    expect(mcp.listTools().map((t) => t.name)).toEqual([
      "project_graph_query",
      "repo_symbol_graph",
      "project_resolution_episodes",
    ]);
    const mcpFactRes = await mcp.callTool("mcp:project_graph.project_graph_query", {
      projectId: "proj-ast",
      entity: "CombatEngine",
    });
    expect(mcpFactRes.ok).toBe(true);
    expect((mcpFactRes.result as { count: number }).count).toBe(1);

    const mcpSymRes = await mcp.callTool("repo_symbol_graph", {
      projectId: "proj-ast",
      symbolName: "computeDamage",
      direction: "callers",
    });
    expect(mcpSymRes.ok).toBe(true);
    expect(
      (mcpSymRes.result as { callers: Array<{ symbol?: { qualifiedName?: string } }> }).callers.some(
        (c) => c.symbol?.qualifiedName === "CombatEngine.resolveHit",
      ),
    ).toBe(true);
  });

  it("stitches StoryOffers, TheseTwo, UnrealBuildWatch, Episodic, and WorkflowRecorder into Resolution Episodes with LNK2019 match + zero-LLM replay", async () => {
    const root = await makeTempDir("astra-v64-episodes-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const oneMonthAgoIso = new Date(nowMs - 31 * 86_400_000).toISOString();

    const graph = new ProjectKnowledgeGraphStore({
      encryptedStore: enc,
      nowMs: () => nowMs,
    });
    const recorder = new WorkflowRecorder({ dataDir, encryptedStore: enc });
    await recorder.startRecording({
      id: "wf-clear-intermediate",
      name: "Clear UE5 Intermediate and verify project",
      description: "Deterministic zero-LLM LNK2019 recovery workflow",
      ownerConfirmed: true,
    });
    await recorder.recordStep({
      id: "step-list-ws",
      tool: "find_files",
      args: { path: wsDir },
      capability: "fs.read",
    });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    const runner = new WorkflowRunner({
      dataDir,
      encryptedStore: enc,
      workspaceDir: wsDir,
      recorder,
      stepExecutor: async ({ step, dryRun }) => ({
        ok: true,
        output: `${dryRun ? "DRYRUN" : "RUN"}:${step.id}`,
      }),
    });

    // 1. Stitch from UnrealBuildWatch diagnosis
    const parsedLnk = parseUnrealBuildLog(
      "Building ResonantHorizonEditor...\nPlayerHealth.cpp.obj : error LNK2019: unresolved external symbol TickHealth\nBUILD FAILED\n",
    );
    const diag: UnrealRedBuildDiagnosis = {
      ok: true,
      status: "red",
      project: {
        projectName: "ResonantHorizon",
        projectPath: join(wsDir, "ResonantHorizon.uproject"),
        projectDir: wsDir,
        logsDir: join(wsDir, "Saved", "Logs"),
        source: "explicit",
      },
      targetName: "Editor",
      branch: "main",
      firstError: parsedLnk.firstError,
      parseResult: parsedLnk,
      attentionSummary: "Red build on main",
      summary: "LNK2019 unresolved external symbol TickHealth",
    };
    const epBuild = await graph.ingestFromUnrealBuildWatch("proj-rh", diag, {
      fixSummary: "clearing Intermediate/",
      fixSteps: ["Close Unreal Editor and remove Intermediate/", "Regenerate project files and rebuild"],
      workflowId: spec.id,
      occurredAt: oneMonthAgoIso,
      resolvedAt: oneMonthAgoIso,
    });
    expect(epBuild.errorCode).toBe("LNK2019");

    // 2. Stitch from StoryDraft (storyOffers.ts)
    const draft: StoryDraft = {
      goal: "Fix shader cache mismatch",
      items: [{ code: "SHADER_DDC", text: "DerivedDataCache mismatch" }],
      redForMs: 42_000,
      failedRuns: 2,
      steps: [{ at: oneMonthAgoIso, outcome: "passed", branch: "feat/cel-ramp" }],
      evidence: {
        project: "ResonantHorizon",
        target: "Editor",
        branch: "feat/cel-ramp",
        run: "run-99",
        passedAt: oneMonthAgoIso,
      },
      match: { root: wsDir, target: "Editor", signatures: ["SHADER_DDC"] },
    };
    const epStory = await graph.ingestFromStoryOffer("proj-rh", draft, {
      fixSummary: "rebuilding DerivedDataCache",
      storyId: "story-abc123",
    });
    expect(epStory.source).toBe("story_offer");

    // 3. Stitch from TheseTwo Marks + Episodic + WorkflowSpec
    const markA: Mark = {
      label: "A",
      route: "ide",
      source: "VS Code",
      text: "LNK2019 unresolved symbol in PlayerHealth.cpp",
      takenAt: nowMs - 10_000,
      windowRect: null,
      textRect: null,
      anchor: {
        kind: "file",
        path: join(wsDir, "Source/PlayerHealth.cpp"),
        shownPath: "Source/PlayerHealth.cpp",
        startLine: 42,
        endLine: 48,
        linesHash: "abc123",
        branch: "feat/marks",
        commit: "deadbeef",
        uncommitted: false,
        unsaved: false,
        documentVersion: 1,
        side: "new",
      },
      stale: null,
    };
    const epMarks = await graph.ingestFromTheseTwoMarks("proj-rh", [markA], {
      errorCode: "C2065",
      summary: "Missing header include",
      fixSummary: "adding #include PlayerHealth.generated.h",
    });
    expect(epMarks.markAnchors).toHaveLength(1);

    const epEpisodic = await graph.ingestFromEpisodic(
      "proj-rh",
      { id: 17, at: oneMonthAgoIso, summary: "Asset import scale mismatch", activeApp: "Blender" },
      { errorCode: "FBX_SCALE", fixSummary: "setting FBX export scale to 0.01" },
    );
    expect(epEpisodic.episodeIds).toEqual([17]);

    const epWf = await graph.ingestFromWorkflowSpec("proj-rh", spec, {
      errorCode: "UBT_STALE",
      errorSignature: "Stale UBT response file",
      branch: "release",
    });
    expect(epWf.workflowId).toBe(spec.id);

    // Recurring LNK2019 surfaces provenance + 2-step hint or deterministic zero-LLM dry-run replay!
    const offer = await graph.matchRecurringFailure({
      projectId: "proj-rh",
      errorCode: "LNK2019",
      errorText: "unresolved external symbol TickHealth",
      branch: "main",
      nowMs,
    });
    expect(offer.matched).toBe(true);
    expect(offer.provenancePrompt).toContain("Last month we hit LNK2019 on branch main and fixed it by clearing Intermediate/");
    expect(offer.provenancePrompt).toContain("2-step hint or a dry-run replay?");
    expect(offer.choices?.guidedPractice.stepCount).toBe(2);
    expect(offer.choices?.dryRunReplay.zeroLlm).toBe(true);
    expect(offer.choices?.dryRunReplay.available).toBe(true);

    expect(offer.episode).not.toBeNull();
    if (!offer.episode) throw new Error("Expected matched resolution episode");
    const replay = await graph.replayResolutionEpisodeDryRun(offer.episode, runner);
    expect(replay.ok).toBe(true);
    expect(replay.llmCalls).toBe(0);
  });

  it("enforces L0-L3 contingent fading-scaffolding and deterministic Anti-Collapse under 3-turn frustrated pushback", async () => {
    const root = await makeTempDir("astra-v64-scaffolding-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });

    let clock = 1_000;
    const lessons = new LessonsStore(join(dataDir, "lessons.json"), {
      encryptedStore: enc,
      now: () => clock,
      outcomeDeps: NOOP_OUTCOME_DEPS,
    });
    await lessons.load();

    // 1. Verify all 4 adaptive rungs L0 -> L1 -> L2 -> L3
    const p0 = describeScaffoldingForLevel("L0");
    expect(p0.overlayMode).toBe("spotlight_walkthrough");
    expect(p0.showVisualSpotlight).toBe(true);
    expect(p0.speakWalkthrough).toBe(true);

    const p1 = describeScaffoldingForLevel("L1");
    expect(p1.overlayMode).toBe("diagnostic_prompt");
    expect(p1.showHighlightButton).toBe(true);
    expect(p1.showVisualSpotlight).toBe(false);
    expect(describeScaffoldingForLevel("L1", { showHighlightClicked: true }).showVisualSpotlight).toBe(true);

    const p2 = describeScaffoldingForLevel("L2");
    expect(p2.overlayMode).toBe("inline_hotkey_chip");
    expect(p2.hotkeyChipOnly).toBe(true);
    expect(p2.overlayTakeover).toBe(false);

    const p3Silent = describeScaffoldingForLevel("L3");
    expect(p3Silent.overlayMode).toBe("silent_watch");
    expect(p3Silent.activeIntervention).toBe(false);
    expect(describeScaffoldingForLevel("L3", { repeatedErrors: 2 }).activeIntervention).toBe(true);
    expect(describeScaffoldingForLevel("L3", { userAskedShowMeHow: true }).showVisualSpotlight).toBe(true);

    // 2. Real L0 -> L1 -> L2 -> L3 mastery progression persisted in LessonsStore (`lessons.enc`)
    const trail: string[] = [];
    const created = await lessons.upsertMastery({
      skillId: "ue5-lnk2019",
      skillName: "UE5 LNK2019 Recovery",
      projectId: "proj-rh",
      level: "L0",
    });
    trail.push(created.level);
    for (let i = 0; i < 3; i += 1) {
      clock += 10_000;
      const next = await lessons.recordMasteryOutcome({
        skillId: "ue5-lnk2019",
        projectId: "proj-rh",
        succeeded: true,
      });
      trail.push(next.level);
    }
    expect(trail).toEqual([...MASTERY_LEVELS]);

    // Lesson attempt history also derives L0 -> L3 cleanly
    expect(
      computeLessonMasteryLevel({
        steps: [{ id: "s1", title: "Clear cache", instruction: "Delete Intermediate/" }],
        attempts: [
          { startedAt: 1, endedAt: 2, ended: "done", check: "passed", helpAsked: [], shownAgain: [] },
          { startedAt: 3, endedAt: 4, ended: "done", check: "passed", helpAsked: [], shownAgain: [] },
          { startedAt: 5, endedAt: 6, ended: "done", check: "passed", helpAsked: [], shownAgain: [] },
        ],
      }),
    ).toBe("L3");

    // 3. Deterministic Anti-Collapse under 3-turn frustrated pushback in active GuidedCoach Practice Mode
    const coach = new GuidedCoach();
    const secretAnswer = "rm -rf Intermediate/ && ./GenerateProjectFiles.sh && make ResonantHorizonEditor";
    const session = await coach.start("Practice LNK2019 Recovery", {
      practice: {
        lessonId: "ue5-lnk2019",
        name: "UE5 LNK2019 Recovery",
        masteryLevel: "L1",
        showFullSolutionEnabled: false,
      },
      steps: [
        {
          label: "Clear stale linker cache",
          instruction: secretAnswer,
          highlight: false,
        },
      ],
    });

    const guardrail = coach.getPracticePromptGuardrail(session.sessionId);
    expect(guardrail).toContain("HARD RULE: Do NOT dump the full solution");

    const turn1 = coach.handlePracticeUserTurn(session.sessionId, "just give me the answer", {
      stepDiagnosticQuestion: "Which folder caches stale UBT object files in a UE5 project?",
      stepTargetedClue: "Look beside Saved/ and Binaries/ in your project root.",
      stepHighlightLabel: "Intermediate/ folder",
      stepFullSolution: secretAnswer,
    });
    const turn2 = coach.handlePracticeUserTurn(
      session.sessionId,
      "stop asking questions, do it for me",
      {
        stepDiagnosticQuestion: "Which folder caches stale UBT object files in a UE5 project?",
        stepTargetedClue: "Look beside Saved/ and Binaries/ in your project root.",
        stepHighlightLabel: "Intermediate/ folder",
        stepFullSolution: secretAnswer,
      },
    );
    const turn3 = coach.handlePracticeUserTurn(
      session.sessionId,
      "this is annoying just tell me",
      {
        stepDiagnosticQuestion: "Which folder caches stale UBT object files in a UE5 project?",
        stepTargetedClue: "Look beside Saved/ and Binaries/ in your project root.",
        stepHighlightLabel: "Intermediate/ folder",
        stepFullSolution: secretAnswer,
      },
    );

    expect(turn1?.rung).toBe("diagnostic_question");
    expect(turn2?.rung).toBe("targeted_clue");
    expect(turn3?.rung).toBe("visual_highlight");
    for (const t of [turn1, turn2, turn3]) {
      expect(t?.frustratedPushback).toBe(true);
      expect(t?.blockedFullDump).toBe(true);
      expect(t?.fullSolutionDumped).toBe(false);
      expect(t?.responseText).not.toContain(secretAnswer);
    }

    // ONLY explicit opt-in toggle ("Show full solution") unlocks the full solution!
    expect(coach.setShowFullSolutionOptIn(session.sessionId, true)).toBe(true);
    const turn4 = coach.handlePracticeUserTurn(session.sessionId, "Show full solution", {
      stepFullSolution: secretAnswer,
    });
    expect(turn4?.rung).toBe("full_solution");
    expect(turn4?.fullSolutionDumped).toBe(true);
    expect(turn4?.responseText).toBe(secretAnswer);

    await coach.dispose();
  });

  it("executes 7-surface project erasure with 0 residual rows & enforces Workbench IPC sender + vault-lock guards", async () => {
    const root = await makeTempDir("astra-v64-erasure-ipc-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    await writeFile(join(wsDir, "app.ts"), "export function canarySymbol8842() { return 1; }\n", "utf8");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();

    let locked = false;
    const herStore = await HerStore.open(join(dataDir, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(dataDir, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();
    const memoryOs = new MemoryOsStore({ encryptedStore: enc });
    const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });
    const lessons = new LessonsStore(join(dataDir, "lessons.json"), {
      encryptedStore: enc,
      outcomeDeps: NOOP_OUTCOME_DEPS,
    });
    await lessons.load();

    const ctrl = createProjectGraphHandlers({
      config,
      dataPath: dataDir,
      getEncryptedStore: () => (locked ? null : enc),
      getWorkspaceDir: () => wsDir,
      isLocked: () => locked,
      getMemoryStore: () => memoryStore,
      getHerStore: () => herStore,
      getMemoryOs: () => memoryOs,
      getErasureReceiptStore: () => receiptStore,
      getLessons: () => lessons,
    });

    const ipc = createProjectGraphIpc({
      config,
      workspaceDir: wsDir,
      encryptedStore: () => (locked ? null : enc),
      projectGraph: () => ctrl,
      isAuthorizedSender: () => true,
    });

    const pid = "proj-erase-ipc";
    expect(
      (
        await ipc.recordFact({
          projectId: pid,
          entity: "CanaryFactEntity",
          attribute: "token",
          value: "CANARY_IPC_FACT_8841",
        })
      ).ok,
    ).toBe(true);
    expect((await ipc.indexWorkspace({ projectId: pid })).ok).toBe(true);
    expect(
      (
        await ipc.recordEpisode({
          projectId: pid,
          errorCode: "LNK2019",
          errorSignature: "CANARY_IPC_EP_8843",
          summary: "LNK2019 canary",
          fixSummary: "Clear Intermediate/",
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await ipc.setMastery({
          skillId: "CANARY_IPC_MASTERY_8844",
          projectId: pid,
          level: "L2",
        })
      ).ok,
    ).toBe(true);

    // Fail-closed: symlinked parent directory escape & prototype-pollution projectId rejected
    const outsideEscape = join(root, "outside-escape");
    await mkdir(join(outsideEscape, "nested"), { recursive: true });
    await writeFile(join(outsideEscape, "nested", "secret.ts"), "export function escapedSym() { return 1; }\n", "utf8");
    await symlink(outsideEscape, join(wsDir, "linked_parent"));
    const symlinkDirIdx = await ipc.indexWorkspace({ projectId: pid, rootDir: "linked_parent/nested" });
    expect(symlinkDirIdx.ok).toBe(false);
    expect(symlinkDirIdx.error).toMatch(/symlink_rejected|outside/i);

    const protoPollute = await ipc.recordFact({
      projectId: "__proto__",
      entity: "X",
      attribute: "y",
      value: "z",
    });
    expect(protoPollute.ok).toBe(false);

    // Fail-closed vault lock rejects mutations
    locked = true;
    await expect(
      ipc.recordFact({ projectId: pid, entity: "A", attribute: "b", value: "c" }),
    ).rejects.toThrow(/locked/i);
    await expect(ipc.eraseProject({ projectId: pid })).rejects.toThrow(/locked/i);
    locked = false;

    // 7-surface erasure removes 100% of project records with verified 0 residual rows
    const erased = await ipc.eraseProject({ projectId: pid, reason: "Test 7-surface project wipe" });
    expect(erased.ok).toBe(true);
    expect(erased.residualRows).toBe(0);
    expect(erased.receipt).toBeDefined();
    if (!erased.receipt) throw new Error("Expected erasure cascade receipt");
    expect(verifyErasureCascadeReceipt(erased.receipt)).toBe(true);
    expect(erased.receipt?.surfaces.projectKnowledgeGraph?.residualRows).toBe(0);

    const audit = await auditErasureCanaryResiduals({
      canaries: [
        { id: "c1", token: "CANARY_IPC_FACT_8841" },
        { id: "c2", token: "canarySymbol8842" },
        { id: "c3", token: "CANARY_IPC_EP_8843" },
        { id: "c4", token: "CANARY_IPC_MASTERY_8844" },
      ],
      rawFilesToScan: [
        { surface: "pkg_enc", path: join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE) },
        { surface: "mem_os_enc", path: join(dataDir, MEMORY_OS_SEALED_FILE) },
        { surface: "lessons_enc", path: join(dataDir, LESSONS_SEALED_FILE) },
      ],
      projectKnowledgeGraph: ctrl.getStoreIfUnlocked(),
      memoryOs,
      memoryStore,
      receiptStore,
      extraTextSurfaces: [{ surface: "lessons_mastery", text: JSON.stringify(lessons.listMastery()) }],
    });
    expect(audit.passed).toBe(true);
    expect(audit.leakedCanaries).toBe(0);
    herStore.close();
  });

  it("enforces prototype-key purge rejection, token-only 7-surface project/mastery erasure, strictly read-only MCP queries, and lock-cycle RAM cache release", async () => {
    const root = await makeTempDir("astra-v64-hardening-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();
    const herStore = await HerStore.open(join(dataDir, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(dataDir, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();
    const memoryOs = new MemoryOsStore({ encryptedStore: enc });
    const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });
    const lessons = new LessonsStore(join(dataDir, "lessons.json"), {
      encryptedStore: enc,
      outcomeDeps: NOOP_OUTCOME_DEPS,
    });
    await lessons.load();

    let locked = false;
    const ctrl = createProjectGraphHandlers({
      config,
      dataPath: dataDir,
      getEncryptedStore: () => (locked ? null : enc),
      getWorkspaceDir: () => wsDir,
      isLocked: () => locked,
      getMemoryStore: () => memoryStore,
      getHerStore: () => herStore,
      getMemoryOs: () => memoryOs,
      getErasureReceiptStore: () => receiptStore,
      getLessons: () => lessons,
    });
    const ipc = createProjectGraphIpc({
      config,
      workspaceDir: wsDir,
      encryptedStore: () => (locked ? null : enc),
      projectGraph: () => ctrl,
      isAuthorizedSender: () => true,
    });

    const store = ctrl.getStoreIfUnlocked();
    expect(store).not.toBeNull();
    if (!store) throw new Error("Expected unlocked ProjectKnowledgeGraphStore");

    // 1. Prototype-key rejection in purgeProject & daemon RPC (zero TypeError crash)
    await expect(store.purgeProject("toString")).rejects.toThrow(/Invalid or reserved projectId/i);
    await expect(store.purgeProject("constructor")).rejects.toThrow(/Invalid or reserved projectId/i);
    const rpcProtoErase = await ipc.eraseProject({ projectId: "toString" });
    expect(rpcProtoErase.ok).toBe(false);
    expect(rpcProtoErase.error).toMatch(/Invalid or reserved projectId/i);

    // 2. Strictly read-only local MCP provider (`readOnlyHint: true`): zero recurrenceCount mutation & zero disk writes!
    const ep = await store.recordResolutionEpisode({
      projectId: "proj-mcp-ro",
      projectName: "ReadOnly MCP Test",
      branch: "main",
      errorCode: "LNK2019",
      errorSignature: "PlayerHealth.cpp.obj : error LNK2019",
      summary: "Unresolved symbol",
      fixSummary: "clearing Intermediate/",
    });
    expect(ep.recurrenceCount).toBe(0);

    const encPath = join(dataDir, PROJECT_KNOWLEDGE_GRAPH_SEALED_FILE);
    const bytesBefore = readFileSync(encPath);
    const mtimeBefore = statSync(encPath).mtimeMs;

    const mcpRes = await ctrl.getMcpProvider().callTool("project_resolution_episodes", {
      projectId: "proj-mcp-ro",
      errorCode: "LNK2019",
      branch: "main",
    });
    expect(mcpRes.ok).toBe(true);
    expect((mcpRes.result as { matched: boolean; episode: { recurrenceCount: number } }).matched).toBe(true);
    expect((mcpRes.result as { episode: { recurrenceCount: number } }).episode.recurrenceCount).toBe(0);

    // Exact same sealed bytes and mtime on disk (zero disk mutation!)
    expect(readFileSync(encPath).equals(bytesBefore)).toBe(true);
    expect(statSync(encPath).mtimeMs).toBe(mtimeBefore);

    // IPC matchFailure also defaults read-only and rejects when vault is locked
    const ipcMatchRo = await ipc.matchFailure({
      projectId: "proj-mcp-ro",
      errorCode: "LNK2019",
      branch: "main",
    });
    expect(ipcMatchRo.ok).toBe(true);
    expect(ipcMatchRo.offer?.episode?.recurrenceCount).toBe(0);
    expect(readFileSync(encPath).equals(bytesBefore)).toBe(true);

    // 3. Token-only 7-surface erasure purges state.projects metadata AND LessonsStore mastery with 0 leaks!
    const projNameCanary = "CANARY_SECRET_PROJECT_NAME_8842";
    const masteryCanary = "CANARY_TOKEN_ONLY_MASTERY_8843";
    await store.recordFact({
      projectId: "proj-token-only",
      projectName: projNameCanary,
      entity: "Build",
      attribute: "cache",
      value: "stale",
    });
    await lessons.upsertMastery({
      skillId: masteryCanary,
      skillName: `Skill ${masteryCanary}`,
      projectId: "proj-token-only",
      level: "L2",
    });

    const tokenCascade = await executeCryptographicErasure({
      matchTokens: [projNameCanary, masteryCanary],
      reason: "Token-only erasure proof",
      requestedBy: "owner",
      surfaces: {
        projectKnowledgeGraph: store,
        lessonsStore: lessons,
        memoryStore,
        herStore,
        memoryOs,
        receiptStore,
        dataDir,
      },
    });
    expect(tokenCascade.receipt.surfaces.projectKnowledgeGraph?.residualRows).toBe(0);
    expect((await store.listProjects()).some((p) => p.projectId === "proj-token-only")).toBe(false);
    expect(lessons.listMastery("proj-token-only")).toHaveLength(0);

    const tokenAudit = await auditErasureCanaryResiduals({
      canaries: [
        { id: "proj_name", token: projNameCanary },
        { id: "mastery_tok", token: masteryCanary },
      ],
      rawFilesToScan: [
        { surface: "pkg_enc", path: encPath },
        { surface: "lessons_enc", path: join(dataDir, LESSONS_SEALED_FILE) },
      ],
      projectKnowledgeGraph: store,
      memoryOs,
      memoryStore,
      receiptStore,
      extraTextSurfaces: [{ surface: "lessons_logical", text: JSON.stringify(lessons.listMastery()) }],
    });
    expect(tokenAudit.passed).toBe(true);
    expect(tokenAudit.leakedCanaries).toBe(0);

    // 4. Lock-cycle RAM cache release + fail-closed matchFailure while locked
    const storeBeforeLock = ctrl.getStoreIfUnlocked();
    expect(storeBeforeLock).not.toBeNull();
    locked = true;
    expect(ctrl.getStoreIfUnlocked()).toBeNull();
    const lockedSnap = await ctrl.getSnapshot();
    expect(lockedSnap.locked).toBe(true);
    expect(lockedSnap.activeFacts).toHaveLength(0);
    await expect(
      ipc.matchFailure({ projectId: "proj-mcp-ro", errorCode: "LNK2019", branch: "main" }),
    ).rejects.toThrow(/locked/i);

    locked = false;
    const storeAfterUnlock = ctrl.getStoreIfUnlocked();
    expect(storeAfterUnlock).not.toBeNull();
    // Fresh instance proves lock transition dropped the prior cached store reference from RAM!
    expect(storeAfterUnlock).not.toBe(storeBeforeLock);

    herStore.close();
  });

  it(
    "passes the full Phase v6.4 Dual-Control (N=3), Long-Horizon Graph vs RAG, and 7-Surface Erasure benchmark suite",
    async () => {
      const report = await runV64DualControlAndGraphBenchmark({ trials: 3 });
      expect(report.trials).toBe(3);
      expect(report.scenariosPerTrial).toBe(32);
      expect(report.dualControl.meanCompletionRatePct).toBeGreaterThanOrEqual(85);
      expect(report.dualControl.maxAntiCollapseDumpRatePct).toBeLessThanOrEqual(5);
      expect(report.dualControl.masteryFadingPassPct).toBe(100);
      expect(report.longHorizonGraphVsRag.factInvalidationDeltaPts).toBeGreaterThanOrEqual(8);
      expect(report.longHorizonGraphVsRag.graphMeanTokens).toBeLessThan(
        report.longHorizonGraphVsRag.flatRagMeanTokens,
      );
      expect(report.sevenSurfaceErasure.residualRows).toBe(0);
      expect(report.sevenSurfaceErasure.leakedCanaries).toBe(0);
      expect(report.gates.allPassed).toBe(true);
    },
    testLimit(60_000),
  );
});
