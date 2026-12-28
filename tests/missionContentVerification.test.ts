import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDisposableWorkspaceRoot } from "./helpers/disposableMissionWorkspace.ts";
import { DurableHtnEngine } from "../src/core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../src/core/durableHtnWorkers.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  applySurgicalEditToText,
  computeSurgicalDiffSummary,
  decomposeNaturalLanguageGoal,
  isPlaceholderReportContent,
} from "../src/core/goalMissionDecomposer.ts";
import { parseSurgicalEditFromClause } from "../src/core/missionSurgicalEdits.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeWorkspaceHarness(prefix: string) {
  const base = createDisposableWorkspaceRoot(prefix);
  tempDirs.push(base);
  const dataDir = join(base, "data");
  const wsDir = join(base, "ws");
  await mkdir(dataDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });
  const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x42) });
  const executor = createRealHtnLeafExecutor();
  const engine = new DurableHtnEngine({
    dataDir,
    encryptedStore: enc,
    requireApprovalForMutations: true,
  });
  return { base, dataDir, wsDir, enc, engine, step: (id: string) => engine.stepMission(id, executor) };
}

async function approvePendingNode(engine: DurableHtnEngine, missionId: string) {
  const view = await engine.getMission(missionId);
  const nodeId = view.pendingApprovalNodeId;
  if (!nodeId) throw new Error(`Expected pending approval node for ${missionId}`);
  return engine.resolveApproval(missionId, nodeId, "approve");
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("P0 content-aware mission verification, expected-diff validation, and explicit scope preservation", () => {
  it("preserves explicit line/range editing scope across all natural-language phrasings", () => {
    const cases: Array<{ clause: string; expected: Record<string, unknown> }> = [
      {
        clause: "Replace alpha with beta on line 2 of demo.txt",
        expected: { op: "replace_text", relativePath: "demo.txt", find: "alpha", replace: "beta", lineNumber: 2 },
      },
      {
        clause: "In demo.txt, change foo to bar on line 3",
        expected: { op: "replace_text", relativePath: "demo.txt", find: "foo", replace: "bar", lineNumber: 3 },
      },
      {
        clause: "On line 2 of app.cfg, replace enabled with disabled",
        expected: { op: "replace_text", relativePath: "app.cfg", find: "enabled", replace: "disabled", lineNumber: 2 },
      },
      {
        clause: "Replace old with new in lines 2-3 of settings.ini",
        expected: { op: "replace_text", relativePath: "settings.ini", find: "old", replace: "new", lineRange: [2, 3] },
      },
    ];
    for (const tc of cases) {
      const parsed = parseSurgicalEditFromClause(tc.clause, tc.clause, undefined, []);
      expect(parsed?.edit, `Failed to parse: ${tc.clause}`).toMatchObject(tc.expected);
    }

    // Apply strictly to line 2; line 1 and line 3 MUST remain byte-identical (CRLF preserved).
    const original = "alpha\r\nalpha\r\nalpha\r\n";
    const patched = applySurgicalEditToText(original, {
      op: "replace_text",
      relativePath: "demo.txt",
      find: "alpha",
      replace: "beta",
      lineNumber: 2,
    });
    expect(patched.ok).toBe(true);
    if (patched.ok) {
      expect(patched.nextContent).toBe("alpha\r\nbeta\r\nalpha\r\n");
      const diff = computeSurgicalDiffSummary(original, patched.nextContent, "demo.txt");
      expect(diff.changedLineNumbers).toEqual([2]);
      expect(diff.untouchedLinesPreserved).toBe(true);
      expect(diff.unifiedDiff).toContain("-alpha");
      expect(diff.unifiedDiff).toContain("+beta");
    }

    // Out-of-scope pattern must fail closed (NEVER fall back to line 1).
    const wrongLine = applySurgicalEditToText("alpha\nother\nalpha\n", {
      op: "replace_text",
      relativePath: "demo.txt",
      find: "alpha",
      replace: "beta",
      lineNumber: 2,
    });
    expect(wrongLine.ok).toBe(false);
  });

  it("end-to-end: edits ONLY line 2 of demo.txt and verifies content + diff scope via real DurableHtnEngine", async () => {
    const h = await makeWorkspaceHarness("astra-p0-line2-");
    const target = join(h.wsDir, "demo.txt");
    await import("node:fs/promises").then((fs) => fs.mkdir(h.wsDir, { recursive: true }));
    await writeFile(target, "alpha\nalpha\nalpha\n", "utf8");

    const plan = decomposeNaturalLanguageGoal({
      goal: "Replace alpha with beta on line 2 of demo.txt",
      workspaceRoots: [h.wsDir],
    });
    expect(plan.nodes.map((n) => n.capability)).toEqual(["CodeAct", "ui_verify"]);
    expect(plan.nodes[1]?.scopedInputs?.["verificationKind"]).toBe("content_diff_verified");

    const created = await h.engine.createMission({
      title: "Line 2 surgical edit",
      goal: "Replace alpha with beta on line 2 of demo.txt",
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [h.wsDir],
      nodes: plan.nodes,
    });

    const p1 = await h.step(created.missionId);
    expect(p1.state).toBe("AWAITING_USER_APPROVAL");
    expect(await readFile(target, "utf8")).toBe("alpha\nalpha\nalpha\n");

    await approvePendingNode(h.engine, created.missionId);
    const s1 = await h.step(created.missionId);
    expect(s1.outcome).toBe("node_completed");
    expect(await readFile(target, "utf8")).toBe("alpha\nbeta\nalpha\n");

    const s2 = await h.step(created.missionId);
    expect(s2.state).toBe("COMPLETED");
    expect(s2.outcome).toBe("mission_completed");
  });

  it("fails verification when a file is mutated between execution and verification (stale verification)", async () => {
    const h = await makeWorkspaceHarness("astra-p0-stale-");
    await import("node:fs/promises").then((fs) => fs.mkdir(h.wsDir, { recursive: true }));
    const target = join(h.wsDir, "demo.txt");
    await writeFile(target, "alpha\nalpha\nalpha\n", "utf8");

    const plan = decomposeNaturalLanguageGoal({
      goal: "Replace alpha with beta on line 2 of demo.txt",
      workspaceRoots: [h.wsDir],
    });
    const created = await h.engine.createMission({
      title: "Stale verification check",
      goal: "Replace alpha with beta on line 2 of demo.txt",
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 0,
      allowedWriteRoots: [h.wsDir],
      nodes: plan.nodes,
    });

    await h.step(created.missionId); // parks at approval
    await approvePendingNode(h.engine, created.missionId);
    const edited = await h.step(created.missionId);
    expect(edited.outcome).toBe("node_completed");
    expect(await readFile(target, "utf8")).toBe("alpha\nbeta\nalpha\n");

    // Deliberately tamper with the file between execution and verification (wrong line changed!).
    await writeFile(target, "beta\nalpha\nalpha\n", "utf8");

    const verified = await h.step(created.missionId);
    expect(verified.state).not.toBe("COMPLETED");
    const nodeSummary = verified.mission.nodes.find((n) => n.nodeId === "node-2-verify-file")?.lastOutputSummary ?? "";
    expect(`${verified.message} ${nodeSummary}`).toMatch(/stale verification/i);
  });

  it("rejects wrong-line state when verifier runs against an unrecorded expectation", async () => {
    const h = await makeWorkspaceHarness("astra-p0-wrongline-");
    await import("node:fs/promises").then((fs) => fs.mkdir(h.wsDir, { recursive: true }));
    const target = join(h.wsDir, "demo.txt");
    await writeFile(target, "beta\nalpha\nalpha\n", "utf8");

    const created = await h.engine.createMission({
      title: "Direct wrong-line verify check",
      goal: "Verify demo.txt line 2 was changed from alpha to beta",
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 0,
      allowedWriteRoots: [h.wsDir],
      nodes: [
        {
          nodeId: "verify-1",
          title: "Verify line 2",
          capability: "ui_verify",
          estimatedDurationMs: 60_000,
          scopedInputs: {
            phase: "verify_artifact",
            artifactPath: "demo.txt",
            verificationKind: "content_diff_verified",
            edits: [
              {
                op: "replace_text",
                relativePath: "demo.txt",
                find: "alpha",
                replace: "beta",
                lineNumber: 2,
              },
            ],
          },
        },
      ],
    });

    const verified = await h.step(created.missionId);
    expect(verified.state).not.toBe("COMPLETED");
    const nodeSummary = verified.mission.nodes.find((n) => n.nodeId === "verify-1")?.lastOutputSummary ?? "";
    expect(`${verified.message} ${nodeSummary}`).toMatch(/missing on line 2|replaced text/i);
  });

  it("extracts real values from source files into reports instead of writing placeholder boilerplate", async () => {
    const h = await makeWorkspaceHarness("astra-p0-report-");
    await import("node:fs/promises").then((fs) => fs.mkdir(h.wsDir, { recursive: true }));
    const cfgPath = join(h.wsDir, "config.json");
    const cfgRaw = JSON.stringify({ version: "4.2.9", env: "prod" }, null, 2);
    await writeFile(cfgPath, cfgRaw, "utf8");

    const goal = "Create report.md containing the version from config.json";
    const plan = decomposeNaturalLanguageGoal({ goal, workspaceRoots: [h.wsDir] });
    const created = await h.engine.createMission({
      title: "Extract version report",
      goal,
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 0,
      allowedWriteRoots: [h.wsDir],
      nodes: plan.nodes,
    });

    // Step 1: read-only research node
    await h.step(created.missionId);
    // Step 2: parks on report write
    const parked = await h.step(created.missionId);
    expect(parked.state).toBe("AWAITING_USER_APPROVAL");
    expect(existsSync(join(h.wsDir, "report.md"))).toBe(false);

    await approvePendingNode(h.engine, created.missionId);
    const wrote = await h.step(created.missionId);
    expect(wrote.outcome).toBe("node_completed");

    const reportText = await readFile(join(h.wsDir, "report.md"), "utf8");
    expect(reportText).toContain("4.2.9");
    expect(reportText).not.toContain("Objective:");
    expect(reportText).not.toContain("Status: Generated by verified mission plan.");
    expect(isPlaceholderReportContent(reportText)).toBe(false);
    // Source file untouched
    expect(sha256(await readFile(cfgPath, "utf8"))).toBe(sha256(cfgRaw));

    // Verify succeeds on genuine extracted report
    const verified = await h.step(created.missionId);
    expect(verified.state).toBe("COMPLETED");
  });

  it("fails closed when a requested extraction key is missing or report contains placeholder instructions", async () => {
    const h = await makeWorkspaceHarness("astra-p0-missingkey-");
    await import("node:fs/promises").then((fs) => fs.mkdir(h.wsDir, { recursive: true }));
    await writeFile(join(h.wsDir, "config.json"), JSON.stringify({ version: "4.2.9" }), "utf8");

    const goal = "Create report.md containing the nonexistentKey from config.json";
    const plan = decomposeNaturalLanguageGoal({ goal, workspaceRoots: [h.wsDir] });
    const created = await h.engine.createMission({
      title: "Missing key report",
      goal,
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 0,
      allowedWriteRoots: [h.wsDir],
      nodes: plan.nodes,
    });

    await h.step(created.missionId);
    // Nothing was found to write, so there is nothing to approve.
    const failWrite = await h.step(created.missionId);
    expect(failWrite.state).toBe("NEEDS_CLEARER_GOAL");
    expect(failWrite.message).toContain("nonexistentKey");
    expect(failWrite.mission.pendingApprovalNodeId).toBeNull();
    expect(existsSync(join(h.wsDir, "report.md"))).toBe(false);

    // Also verify ui_verify directly rejects a placeholder report written on disk.
    await writeFile(
      join(h.wsDir, "bad-report.md"),
      "# Mission Report\n\nSource: config.json\nObjective: Create bad-report.md\n",
      "utf8",
    );
    const badMission = await h.engine.createMission({
      title: "Placeholder report rejection",
      goal: "Verify bad-report.md",
      approvedByUser: true,
      maxDurationMs: 15 * 60_000,
      maxTokens: 10_000,
      maxLanCalls: 0,
      maxRetriesPerNode: 0,
      allowedWriteRoots: [h.wsDir],
      nodes: [
        {
          nodeId: "verify-bad",
          title: "Verify bad-report.md",
          capability: "ui_verify",
          estimatedDurationMs: 60_000,
          scopedInputs: {
            phase: "verify_artifact",
            artifactPath: "bad-report.md",
            verificationKind: "content_diff_verified",
          },
        },
      ],
    });
    const badVerified = await h.step(badMission.missionId);
    expect(badVerified.state).not.toBe("COMPLETED");
    const badSummary = badVerified.mission.nodes.find((n) => n.nodeId === "verify-bad")?.lastOutputSummary ?? "";
    expect(`${badVerified.message} ${badSummary}`).toMatch(/placeholder/i);
  });
});
