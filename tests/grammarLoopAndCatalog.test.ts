import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import {
  compileJsonSchemaToGbnf,
  compileToolsToGbnf,
  hardenFunctionsForGrammar,
  StreamingJsonParamGuard,
  ToolLoopGuard,
  validateToolArguments,
} from "../src/core/grammarGuard.ts";
import {
  findCatalogEntry,
  getVettedPresets,
  isThinkingCapableModel,
  resolvePresetChoice,
  resolveReasoningHistoryRule,
  ROLLING_MODEL_CATALOG,
  signRollingCatalog,
  verifyRollingCatalog,
} from "../src/core/models.ts";
import { ToolRouter } from "../src/core/toolRouter.ts";

describe("Pillar 3 & 4: Strict Grammar-Constrained Tool Decoding, Loop Guards, and Rolling Catalog", () => {
  it("hardens nested schemas, compiles GBNF grammars, and validates/rejects malformed arguments", async () => {
    const fns = {
      configure_alert: {
        description: "Configure a nested alert rule",
        params: {
          type: "object",
          required: ["name", "target"],
          properties: {
            name: { type: "string", minLength: 2 },
            severity: { enum: ["info", "warn", "critical"] },
            target: {
              type: "object",
              required: ["host", "port"],
              properties: {
                host: { type: "string" },
                port: { type: "integer", minimum: 1, maximum: 65535 },
              },
            },
          },
        },
        handler: async (args: unknown) => `ok:${JSON.stringify(args)}`,
      },
    } as unknown as ChatSessionModelFunctions;

    const router = new ToolRouter(null);
    const routed = await router.routeWithGrammar("configure alert", fns);
    expect(routed.route.offered).toContain("configure_alert");
    expect(routed.gbnfGrammar).toContain("root ::=");
    expect(routed.gbnfGrammar).toContain('\\"configure_alert\\"');

    const schemaGbnf = compileJsonSchemaToGbnf(routed.functions["configure_alert"]?.params);
    expect(schemaGbnf).toContain('\\"critical\\"');

    const loopGuard = new ToolLoopGuard({ maxExactRepeats: 2 });
    const hardened = hardenFunctionsForGrammar(fns, loopGuard);

    // Valid nested call succeeds
    const valid = await hardened["configure_alert"]?.handler({
      name: "disk-full",
      severity: "warn",
      target: { host: "nas.local", port: 9100 },
    } as never);
    expect(String(valid)).toContain("ok:");

    // Unexpected extra field rejected deterministically without executing handler
    const extraKey = await hardened["configure_alert"]?.handler({
      name: "disk-full",
      target: { host: "nas.local", port: 9100, admin: true },
    } as never);
    expect(String(extraKey)).toContain("Schema validation rejected");
    expect(loopGuard.stats().schemaRejections).toBe(1);

    // Float where integer required fails validation directly
    const badInt = validateToolArguments(routed.functions["configure_alert"]?.params, {
      name: "disk",
      target: { host: "nas", port: 80.5 },
    });
    expect(badInt.ok).toBe(false);
    expect(compileToolsToGbnf({})).toContain('"null"');
  });

  it("aborts runaway streaming JSON parameter degeneration and halts oscillating tool loops", () => {
    const streamGuard = new StreamingJsonParamGuard({ maxParamBytes: 512, maxBraceDepth: 4 });
    expect(streamGuard.pushChunk({ callIndex: 0, functionName: "t", paramsChunk: '{"a":{"b":1}}', done: true }).ok).toBe(true);
    expect(streamGuard.pushChunk({ callIndex: 1, functionName: "t", paramsChunk: "{{{{{", done: false }).ok).toBe(false);
    expect(streamGuard.pushChunk({ callIndex: 2, functionName: "t", paramsChunk: "x".repeat(52), done: false }).ok).toBe(false);

    // Deeply indented Flutter/Dart code inside write_file must NOT false-positive as a repetitive loop
    const codeGuard = new StreamingJsonParamGuard();
    const indentedFlutter =
      '{"path":"lib/main.dart","content":"void main() {\\n' +
      "                child: const Text('Crew Board'),\\n" +
      "                  padding: EdgeInsets.all(16),\\n" +
      '                // --------------------------------------------------------\\n}"}';
    expect(
      codeGuard.pushChunk({ callIndex: 0, functionName: "write_file", paramsChunk: indentedFlutter, done: true }).ok,
    ).toBe(true);
    // Genuine degenerate token loop (",",",",...) must still be caught
    expect(
      codeGuard.pushChunk({ callIndex: 1, functionName: "write_file", paramsChunk: '",",'.repeat(16), done: false }).ok,
    ).toBe(false);

    const loop = new ToolLoopGuard({ maxExactRepeats: 3, maxConsecutiveFailures: 2 });
    // A -> B -> A -> B oscillation detected on second return to B
    loop.recordOutcome("read_file", { path: "a" }, { ok: true });
    loop.recordOutcome("find_files", { q: "b" }, { ok: true });
    loop.recordOutcome("read_file", { path: "a" }, { ok: true });
    const oscCheck = loop.checkBeforeCall("find_files", { q: "b" });
    expect(oscCheck.allowed).toBe(false);
    expect(oscCheck.reason).toContain("alternating cycle");
    expect(oscCheck.reason).not.toBe(""); // explicit diagnostic
  });

  it("provides vetted rolling model presets and Ed25519 signed catalog verification", () => {
    expect(ROLLING_MODEL_CATALOG.length).toBeGreaterThanOrEqual(6);
    const vetted = getVettedPresets();
    expect(vetted.map((v) => v.presetId)).toEqual([
      "qwen3.5-4b",
      "qwen3.5-9b",
      "qwen3.8-27b",
      "qwen3-30b-a3b-moe",
      "qwen3.5-35b-a3b-moe",
      "gemma-4-12b",
      "qwen3.6-35b-a3b-moe",
      "qwen4-35b-a3b-moe",
      "muse-glimmer-1.5-30b",
    ]);

    const gemma12b = findCatalogEntry("gemma-4-12b");
    expect(gemma12b?.benchmarkStatus).toBe("verified");
    expect(gemma12b?.recommended).toBe(false);
    expect(gemma12b?.benchmarks?.casesTotal).toBe(212);

    const qwen36Moe = findCatalogEntry("qwen3.6-35b-a3b-moe");
    expect(qwen36Moe?.benchmarkStatus).toBe("verified");
    expect(qwen36Moe?.recommended).toBe(false);
    expect(qwen36Moe?.model.supportsMtp).toBe(true);
    expect(qwen36Moe?.benchmarks?.casesTotal).toBe(230);

    const moe = findCatalogEntry("qwen3-30b-a3b-moe");
    expect(moe?.benchmarkStatus).toBe("verified");
    expect(moe?.recommended).toBe(false);
    expect(moe?.model.architecture).toBe("moe");

    const fastMoe = findCatalogEntry("qwen3.5-35b-a3b-moe");
    expect(fastMoe?.model.fileName).toBe("Qwen3.5-35B-A3B-Q4_K_M.gguf");
    expect(fastMoe?.model.activeParamsB).toBe(3);
    // Measured on the full suite (2026-12-05) and so vetted, but not offered by default.
    expect(fastMoe?.benchmarkStatus).toBe("verified");
    expect(fastMoe?.recommended).toBe(false);

    const xlMoe = findCatalogEntry("qwen3.5-122b-a10b-moe");
    expect(xlMoe?.model.fileName).toBe("Qwen3.5-122B-A10B-UD-IQ3_S.gguf");
    expect(xlMoe?.model.activeParamsB).toBe(10);

    // Pinned Apache-2.0 multimodal presets: Qwen4 35B-A3B MoE and Muse Glimmer 1.5 30B
    const qwen4 = findCatalogEntry("qwen4-35b-a3b-moe");
    expect(qwen4?.spdxLicense).toBe("Apache-2.0");
    expect(qwen4?.benchmarkStatus).toBe("verified");
    expect(qwen4?.recommended).toBe(false);
    expect(qwen4?.benchmarks?.casesTotal).toBe(248);
    expect(qwen4?.model.architecture).toBe("moe");
    expect(qwen4?.model.totalParamsB).toBe(35);
    expect(qwen4?.model.activeParamsB).toBe(3);
    expect(qwen4?.model.supportsMtp).toBe(true);
    expect(qwen4?.model.mmproj?.fileName).toBe("Qwen4-35B-A3B-mmproj-F16.gguf");
    expect(resolvePresetChoice("qwen4-35b-a3b-moe", "/models", null).path.endsWith("Qwen4-35B-A3B-IQ4_XS.gguf")).toBe(true);
    expect(isThinkingCapableModel("qwen4-35b-a3b-moe")).toBe(true);
    expect(resolveReasoningHistoryRule("qwen4-35b-a3b-moe").policy).toBe("preserve-across-tools");

    const museGlimmer = findCatalogEntry("muse-glimmer-1.5-30b");
    expect(museGlimmer?.spdxLicense).toBe("Apache-2.0");
    expect(museGlimmer?.benchmarkStatus).toBe("verified");
    expect(museGlimmer?.recommended).toBe(false);
    expect(museGlimmer?.benchmarks?.casesTotal).toBe(248);
    expect(museGlimmer?.model.architecture).toBe("dense");
    expect(museGlimmer?.model.totalParamsB).toBe(30);
    expect(museGlimmer?.model.mmproj?.fileName).toBe("Muse-Glimmer-1.5-30B-mmproj-Q4_K_M.gguf");
    expect(resolvePresetChoice("muse-glimmer-1.5-30b", "/models", null).path.endsWith("Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf")).toBe(true);
    expect(isThinkingCapableModel("muse-glimmer-1.5-30b")).toBe(true);
    expect(resolveReasoningHistoryRule("muse-glimmer-1.5-30b").policy).toBe("preserve-across-tools");

    // Dead placeholder entries must not remain in the catalog
    expect(findCatalogEntry("qwen3.5-72b")).toBeNull();
    expect(findCatalogEntry("qwen3.5-120b-a16b-moe")).toBeNull();

    const resolvedPreset = resolvePresetChoice("qwen3.5-9b", "/models", null);
    expect(resolvedPreset.path.endsWith("Qwen3.5-9B-Q4_K_M.gguf")).toBe(true);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    const unsigned = {
      catalogVersion: 1 as const,
      updatedAt: "2026-11-23T00:00:00Z",
      entries: [
        {
          presetId: "qwen3.5-9b",
          tier: "standard" as const,
          benchmarkStatus: "verified" as const,
          fileName: "Qwen3.5-9B-Q4_K_M.gguf",
          url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf",
          sizeBytes: 5_680_000_000,
          vramGb: 7,
          architecture: "dense" as const,
          overallScorePercent: 83.3,
        },
      ],
    };
    const signature = signRollingCatalog(unsigned, privateKey);
    expect(verifyRollingCatalog({ ...unsigned, signature }, [publicKey]).ok).toBe(true);
    expect(
      verifyRollingCatalog({ ...unsigned, updatedAt: "2099-01-01", signature }, [publicKey]).ok,
    ).toBe(false);
  });
});

function failDifferent(guard: ToolLoopGuard, tool: string, n: number): void {
  for (let i = 0; i < n; i += 1) {
    guard.recordOutcome(tool, { draft: i }, { ok: false });
  }
}

describe("loop guard: save_task has its own consecutive-failure limit", () => {
  it("lets a 5th differing save_task draft through after 4 refusals", () => {
    const guard = new ToolLoopGuard();
    failDifferent(guard, "save_task", 4);
    expect(guard.checkBeforeCall("save_task", { draft: 99 }).allowed).toBe(true);
  });

  it("halts after 6 differing refusals", () => {
    const guard = new ToolLoopGuard();
    failDifferent(guard, "save_task", 6);
    const d = guard.checkBeforeCall("save_task", { draft: 99 });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("failed 6 consecutive times");
  });

  it("keeps the default of 3 for another tool", () => {
    const guard = new ToolLoopGuard();
    failDifferent(guard, "find_files", 3);
    expect(guard.checkBeforeCall("find_files", { draft: 99 }).allowed).toBe(false);
  });

  it("still halts save_task on two identical failures in a row", () => {
    const guard = new ToolLoopGuard();
    guard.recordOutcome("save_task", { a: 1 }, { ok: false });
    guard.recordOutcome("save_task", { a: 1 }, { ok: false });
    expect(guard.checkBeforeCall("save_task", { a: 1 }).allowed).toBe(false);
  });
});
