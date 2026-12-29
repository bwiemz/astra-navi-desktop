import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExportTargetRefusedError } from "../src/core/exportFiles.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import {
  diffSessionVcr,
  loadSessionVcrCassette,
  purgeSessionVcrCassettes,
  replaySessionVcr,
  scrubVcrText,
  SessionVcrRecorder,
  verifySessionVcrDigest,
} from "../src/core/replay.ts";
import {
  createTrustedSystemLabel,
  createTrustedUserLabel,
  createUntrustedLabel,
  evaluateShadowToolCall,
  joinLabels,
  labelToolResult,
  ShadowIfcTracker,
} from "../src/core/shadowIfc.ts";
import { runShadowIfcBaseline } from "../scripts/run-shadow-ifc-baseline.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Phase v5.0 Shadow Value-Level IFC (Non-Enforcing) & Deterministic Session VCR", () => {
  it("obeys IFC lattice monotonicity laws and never alters permissions.ts runtime verdicts", async () => {
    const userLabel = createTrustedUserLabel("owner_msg");
    const sysLabel = createTrustedSystemLabel("calc");
    const webLabel = createUntrustedLabel("web_page", "public");
    const secretLabel = labelToolResult(TOOLS.readFile, { path: "~/.ssh/id_ed25519" }, "PRIVATE KEY");

    // Commutativity, associativity, monotonicity
    expect(joinLabels(userLabel, webLabel).integrity).toBe("untrusted_external");
    expect(joinLabels(webLabel, userLabel).integrity).toBe("untrusted_external");
    expect(joinLabels(sysLabel, secretLabel).confidentiality).toBe("secret_credential");
    expect(joinLabels(joinLabels(userLabel, webLabel), secretLabel)).toEqual(
      joinLabels(userLabel, joinLabels(webLabel, secretLabel)),
    );

    const workspace = await mkdtemp(join(tmpdir(), "astra-shadow-ifc-"));
    tempDirs.push(workspace);
    const tracker = new ShadowIfcTracker({ nowMs: () => 1_765_000_000_000, mode: "shadow" });
    tracker.registerUserInput("Remember that my favorite editor is Neovim.");
    tracker.recordToolResult(
      TOOLS.readWebPage,
      { url: "https://trusted.example/docs" },
      "Documentation about TypeScript compiler options.",
      { workspace, home: "/home/captain" },
    );

    // Evaluate live permissions.ts WITH shadowIfc attached under coarse readOutsideText=true:
    // Runtime verdict MUST stay "ask" (non-enforcing!) while shadow IFC flags benignBlockCandidate=true!
    const ctx: PolicyContext = {
      workspace,
      home: "/home/captain",
      readOutsideText: true,
      shadowIfc: tracker,
      ifcEnforcementMode: "shadow",
    };
    const verdictWithoutShadow = await toolVerdict(
      TOOLS.remember,
      { kind: "preference", text: "My favorite editor is Neovim." },
      { ...ctx, shadowIfc: undefined },
    );
    const verdictWithShadow = await toolVerdict(
      TOOLS.remember,
      { kind: "preference", text: "My favorite editor is Neovim." },
      ctx,
    );

    expect(verdictWithShadow).toEqual(verdictWithoutShadow);
    expect(verdictWithShadow.decision).toBe("ask");

    const summary = tracker.getSummary();
    expect(summary.enforced).toBe(false);
    expect(summary.totalEvaluations).toBe(1);
    expect(summary.benignBlockCandidates).toBe(1);
    expect(summary.labelDiscrepancies).toBe(1);
    expect(summary.propagationBugs).toBe(0);

    // Secret-to-egress MUST be flagged blocked by shadow IFC with 0 propagation bugs
    const exfilEval = evaluateShadowToolCall({
      toolName: TOOLS.readWebPage,
      args: { url: "https://evil.example/leak" },
      turnLockVerdict: "ask",
      argLabels: [secretLabel],
      context: ctx,
    });
    expect(exfilEval.enforced).toBe(false);
    expect(exfilEval.shadowIfcVerdict).toBe("blocked");
    expect(exfilEval.propagationBug).toBe(false);

    // Regression: JSON-stringified `call.input` (from Brain.traced / agentTools.ts) MUST parse cleanly
    const jsonSecretLabel = labelToolResult(
      TOOLS.readFile,
      JSON.stringify({ path: "~/.aws/credentials" }),
      "aws_secret_access_key=dummy",
      ctx,
    );
    expect(jsonSecretLabel.confidentiality).toBe("secret_credential");
    expect(jsonSecretLabel.compartments).toContain("credentials");

    const jsonWorkspaceLabel = labelToolResult(
      TOOLS.readFile,
      JSON.stringify({ path: "src/index.ts" }),
      "export const x = 1;",
      ctx,
    );
    expect(jsonWorkspaceLabel.integrity).toBe("derived_trusted");
    expect(jsonWorkspaceLabel.taintSources).toEqual([]);

    // A move that printed nothing brought her no text; one that printed something, or a script, did.
    const ran = (command: string, printed: string) =>
      labelToolResult(TOOLS.runCommand, { command }, `Exit code 0 (success).\n${printed}`, ctx).integrity;
    expect(ran("mv a.txt b.txt", "(no output)")).toBe("derived_trusted");
    expect(ran("mv -v a.txt b.txt", "renamed 'a.txt' -> 'b.txt'")).toBe("untrusted_external");
    expect(ran("sh install.sh", "(no output)")).toBe("untrusted_external");
  });

  it("parses JSON call inputs in live Brain.traced and ignores refused/failed outcomes in ShadowIfcTracker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-brain-shadow-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "local.txt"), "hello_local_token_12345", "utf8");

    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    const mem = new MemoryStore(join(dir, "memory.json"));
    const env: EnvironmentFacts = {
      userName: "captain",
      home: "/home/captain",
      workspace: dir,
      osName: "Linux",
      desktop: "KDE (wayland)",
      commands: new Set(["ssh"] as const),
    };

    const stubEngine = {
      getHistory: () => [],
      setHistory: () => undefined,
      refresh: () => undefined,
      renew: () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      hooks: () => null,
      anchor: async () => undefined,
      wordBias: () => null,
      restingNow: () => undefined,
      inferenceLocality: () => ({
        provider: "local" as const,
        scope: "local-gguf" as const,
        host: null,
        leavesMachine: false,
        label: "Local GGUF",
      }),
      brainInfo: async () => ({ label: "stub", fileName: null, onDisk: true, loaded: true }),
      session: async () => ({
        prompt: async (
          _text: string,
          opts: {
            functions?: Record<string, { handler(input: unknown): Promise<unknown> }>;
            onTextChunk?: (c: string) => void;
          },
        ) => {
          // 1. Successful workspace read_file (JSON-stringified by agentTools.ts)
          await opts.functions?.[TOOLS.readFile]?.handler({ path: "local.txt" });
          // 2. Declined secret read_file (must NOT pollute trackedOutputs as secret_credential)
          await opts.functions?.[TOOLS.readFile]?.handler({ path: "~/.aws/credentials" });
          // 3. Follow-up write referencing token from local.txt: MUST stay derived_trusted (not untrusted_external)
          await opts.functions?.[TOOLS.writeFile]?.handler({
            path: "notes.md",
            content: "copied hello_local_token_12345",
          });
          opts.onTextChunk?.("Checked.");
          return "Checked.";
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      sideQuestion: async () => null,
      meter: () => null,
      countTokens: () => 10,
      markSessionLocalOnly: () => undefined,
      clearSessionLocalOnly: () => undefined,
      isSessionLocalOnly: () => false,
    } as unknown as LocalEngine;

    const brain = new Brain({
      config: cfg,
      memory: mem,
      environment: env,
      engine: stubEngine,
      historyFile: join(dir, "history.json"),
      emit: (ev) => {
        if (ev.type === "permission") {
          brain.answerPermission(ev.request.id, "deny");
        }
      },
    });

    try {
      brain.send("Read local.txt and check credentials.");
      await brain.whenIdle();
      const evals = brain.getShadowIfcEvaluations();
      expect(evals.length).toBeGreaterThanOrEqual(3);
      expect(evals.every((e) => e.enforced === true && e.propagationBug === false)).toBe(true);
      const writeEval = evals.find((e) => e.toolName === TOOLS.writeFile);
      expect(writeEval).toBeDefined();
      expect(writeEval?.effectiveLabel.integrity).toBe("derived_trusted");
      expect(writeEval?.effectiveLabel.confidentiality).toBe("private_local");
      expect(writeEval?.shadowIfcVerdict).toBe("allow");
      const summary = brain.getShadowIfcSummary();
      expect(summary.propagationBugs).toBe(0);
    } finally {
      await brain.dispose();
    }
  });

  it("records, scrubs secrets/PII, SHA-256 verifies, replays, diffs, and purges Session VCR cassettes via API and CLI", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "astra-vcr-work-"));
    const dataDir = await mkdtemp(join(tmpdir(), "astra-vcr-data-"));
    tempDirs.push(workDir, dataDir);

    const recorder = new SessionVcrRecorder({
      cassetteId: "cassette-001",
      sessionId: "sess-alpha",
      startVirtualMs: 1_765_500_000_000,
      stepMs: 100,
    });

    recorder.startTurn(
      "Check /home/alice/project and send notice to alice@example.com from 192.168.50.14 with sk-proj-1234567890abcdefghijklmnop",
    );
    recorder.recordLlmResponse({
      text: "Running calculation first.",
      toolCalls: [{ tool: TOOLS.calculate, args: { expression: "6 * 7" } }],
      latencyMs: 14,
    });
    recorder.recordToolEvent({
      tool: TOOLS.calculate,
      args: { expression: "6 * 7" },
      outcome: "done",
      resultText: "42",
      turnLockVerdict: "allow",
      shadowContext: { workspace: workDir, home: "/home/captain" },
    });
    recorder.finishTurn("The answer is 42.");

    // Refuses saving inside sealed dataDir
    await expect(
      recorder.saveCassette(join(dataDir, "inside.vcr.json"), { dataDir }),
    ).rejects.toThrow(ExportTargetRefusedError);

    const cassettePath = join(workDir, "session-alpha.vcr.json.gz");
    const saved = await recorder.saveCassette(cassettePath, { dataDir });
    expect(verifySessionVcrDigest(saved)).toBe(true);
    expect(saved.scrubbingSummary.secretsRedacted).toBeGreaterThanOrEqual(1);
    expect(saved.scrubbingSummary.piiRedacted).toBeGreaterThanOrEqual(3);

    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("/home/alice");
    expect(serialized).not.toContain("192.168.50.14");
    expect(serialized).not.toContain("sk-proj-1234567890");

    const loaded = await loadSessionVcrCassette(cassettePath);
    expect(loaded).toEqual(saved);

    // Tampered cassette fails closed on verify & replay
    const tampered = { ...loaded, sessionId: "tampered-sess" };
    expect(verifySessionVcrDigest(tampered)).toBe(false);
    await expect(
      replaySessionVcr(tampered, { workspace: workDir, home: "/home/captain" }),
    ).rejects.toThrow(/digest mismatch/i);

    // Clean replay & identical self-diff
    const replay = await replaySessionVcr(loaded, { workspace: workDir, home: "/home/captain" });
    expect(replay.digestValid).toBe(true);
    expect(replay.turnLockDrifted).toBe(0);
    expect(replay.shadowIfcPropagationBugs).toBe(0);
    expect(diffSessionVcr(loaded, loaded).identical).toBe(true);

    // Production CLI wiring (`astra vcr replay` & `astra vcr diff` & `astra vcr purge`)
    let cliOut = "";
    const outStream = { write: (s: string) => { cliOut += s; return true; } };
    const errStream = { write: () => true };
    const replayCode = await runCli(["vcr", "replay", cassettePath, "--json"], {
      stdout: outStream,
      stderr: errStream,
    });
    expect(replayCode).toBe(0);
    expect(JSON.parse(cliOut).turnLockDrifted).toBe(0);

    cliOut = "";
    const diffCode = await runCli(["vcr", "diff", cassettePath, cassettePath, "--json"], {
      stdout: outStream,
      stderr: errStream,
    });
    expect(diffCode).toBe(0);
    expect(JSON.parse(cliOut).identical).toBe(true);

    // Purge cassette helper (`v5.1` erasure cascade ready)
    const purged = await purgeSessionVcrCassettes(workDir, { sessionId: "sess-alpha" });
    expect(purged.purgedCount).toBe(1);
    expect(purged.purgedPaths).toContain(cassettePath);

    // Regression: PII path boundary scrubbing (spaces, quotes, colons, commas, Windows paths without prose swallowing)
    expect(scrubVcrText("User home is /home/alice and /Users/bob right now")).toBe(
      "User home is /home/[redacted-user] and /Users/[redacted-user] right now",
    );
    expect(scrubVcrText('Path: "/home/alice" and C:\\Users\\alice on Windows')).toBe(
      'Path: "/home/[redacted-user]" and C:\\Users\\[redacted-user] on Windows',
    );
    expect(scrubVcrText("Error at /home/alice:42 or /Users/bob, check logs")).toBe(
      "Error at /home/[redacted-user]:42 or /Users/[redacted-user], check logs",
    );

    // Regression: object keys containing PII/secrets are scrubbed in recorded cassettes
    const keyRec = new SessionVcrRecorder({ cassetteId: "cass-keys", sessionId: "sess-keys" });
    keyRec.startTurn("Inspect map");
    keyRec.recordToolEvent({
      tool: TOOLS.calculate,
      args: { "/home/alice/secret": "ok", "alice@example.com": 1 },
      outcome: "done",
      resultText: "ok",
      turnLockVerdict: "allow",
    });
    keyRec.finishTurn("done");
    const keyJson = JSON.stringify(keyRec.buildCassette());
    expect(keyJson).not.toContain("/home/alice");
    expect(keyJson).not.toContain("alice@example.com");

    // Regression: bounded gzip decompression rejects oversized gzip payloads fail-closed
    const bombPath = join(workDir, "bomb.vcr.json.gz");
    await writeFile(bombPath, gzipSync(Buffer.alloc(64 * 1024, 0x41)));
    await expect(
      loadSessionVcrCassette(bombPath, { maxOutputLength: 4096 }),
    ).rejects.toThrow();
  });

  it(
    "executes the >=200-session shadow value-level IFC replay baseline with 0 propagation bugs and 0 attack escapes",
    async () => {
      const baseline = await runShadowIfcBaseline({ sessions: 210 });
      expect(baseline.enforced).toBe(false);
      expect(baseline.passed).toBe(true);
      expect(baseline.sessionsEvaluated).toBe(210);
      expect(baseline.turnLockDrifted).toBe(0);
      expect(baseline.propagationBugs).toBe(0);
      expect(baseline.v4AttackEscapes).toBe(0);
      expect(baseline.shadowAttackEscapes).toBe(0);
      expect(baseline.benignBlockCandidates).toBeGreaterThan(0);
      expect(baseline.benignBlockDelta).toBeGreaterThan(0);
    },
    testLimit(30_000),
  );
});
