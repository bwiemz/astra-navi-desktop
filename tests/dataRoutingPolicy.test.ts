import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
} from "../src/core/dataRoutingPolicy.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astranavi-routing-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("DataRoutingPolicy fail-closed local-only enforcement", () => {
  it("hard-locks ~/finance/** even across .. traversal and symlinks, failing closed at dispatch", async () => {
    const dir = await makeTempDir();
    const financeDir = join(dir, "finance");
    const docsDir = join(dir, "docs");
    await mkdir(financeDir, { recursive: true });
    await mkdir(docsDir, { recursive: true });
    const taxFile = join(financeDir, "tax-2026.csv");
    await writeFile(taxFile, "income,100000\n", "utf8");
    const aliasLink = join(docsDir, "alias-tax.csv");
    await symlink(taxFile, aliasLink);

    const policy = new DataRoutingPolicy({ home: dir, workspace: docsDir });

    // 1. Direct ~/finance/** path blocked for remote-internet
    const d1 = policy.evaluate({
      paths: ["~/finance/tax-2026.csv"],
      targetProvider: "anthropic",
      targetLocality: "remote-internet",
    });
    expect(d1.allowed).toBe(false);
    expect(d1.mode).toBe("local-only");

    // 2. Relative .. traversal into ~/finance blocked
    const d2 = policy.evaluate({
      paths: ["../finance/tax-2026.csv"],
      targetProvider: "openai",
      targetLocality: "private-lan",
    });
    expect(d2.allowed).toBe(false);
    expect(d2.mode).toBe("local-only");

    // 3. Symlink inside ~/docs pointing to ~/finance/tax-2026.csv blocked!
    const d3 = await policy.evaluateAsync({
      paths: [aliasLink],
      targetProvider: "gemini",
      targetLocality: "remote-internet",
    });
    expect(d3.allowed).toBe(false);
    expect(d3.mode).toBe("local-only");

    // 4. Local-gguf / local-loopback IS allowed for ~/finance/**
    const dLocal = policy.evaluate({
      paths: [aliasLink],
      targetProvider: "local-llama",
      targetLocality: "local-gguf",
    });
    expect(dLocal.allowed).toBe(true);
    expect(dLocal.mode).toBe("local-only");
  });

  it("blocks cloud fetch calls at ModelRouter.dispatch and ProviderAdapter.complete when local-only", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "finance"), { recursive: true });
    const fetchSpy = vi.fn();

    const cloud = new AnthropicAdapter({
      apiKey: "sk-ant-test-key-9999",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local response",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local finance summary",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const policy = new DataRoutingPolicy({ home: dir, workspace: dir });
    const router = new ModelRouter({
      providers: [local, cloud],
      dataRoutingPolicy: policy,
    });
    router.bindTask({ taskId: "finance-task", provider: "anthropic", modelId: "claude-sonnet-4-5" });

    // Strict dispatch to cloud must throw DataRoutingPolicyViolationError with ZERO network calls!
    await expect(
      router.dispatch({
        taskId: "finance-task",
        providerOverride: "anthropic",
        paths: ["~/finance/ledger.xlsx"],
        messages: [{ role: "user", content: "Summarize ledger" }],
        dataClassification: "workspace",
      }),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Even direct ProviderAdapter.complete with dataClassification: "local-only" fails closed!
    await expect(
      cloud.complete({
        taskId: "direct",
        messages: [{ role: "user", content: "Secret" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(/Fail-closed routing violation/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-strict ModelRouter.dispatch gracefully downgrades to local-llama when ~/finance/** is present.
    const downgraded = await router.dispatch({
      taskId: "finance-task",
      paths: ["~/finance/ledger.xlsx"],
      messages: [{ role: "user", content: "Summarize ledger" }],
      dataClassification: "workspace",
    });
    expect(downgraded.provider).toBe("local-llama");
    expect(downgraded.text).toBe("local finance summary");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces local-only for password manager apps and ensures local-only overrides weaker rules", () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });
    policy.addRule({
      id: "allow-everything",
      priority: 9999,
      pathGlobs: ["**/*"],
      mode: "cloud-allowed",
    });
    const evalFinance = policy.evaluate({
      paths: ["/home/alice/finance/bank.csv"],
      targetLocality: "remote-internet",
    });
    expect(evalFinance.allowed).toBe(false);
    expect(evalFinance.mode).toBe("local-only");

    const evalApp = policy.evaluate({
      apps: ["Bitwarden"],
      targetLocality: "remote-internet",
    });
    expect(evalApp.allowed).toBe(false);
    expect(evalApp.mode).toBe("local-only");
  });

  it("protects DEFAULT_LOCKED_ROUTING_RULES from same-ID overwrite or deletion via setRules, addRule, and removeRule", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });

    // Attempt to overwrite default-finance-lock and default-credentials-lock via setRules(..., true)
    policy.setRules(
      [
        {
          id: "default-finance-lock",
          priority: 1000,
          pathGlobs: ["~/finance/**"],
          mode: "cloud-allowed",
        },
        {
          id: "default-credentials-lock",
          priority: 1000,
          pathGlobs: ["**/.env"],
          mode: "cloud-allowed",
        },
        {
          id: "custom-allow-notes",
          priority: 200,
          pathGlobs: ["~/work/notes/**"],
          mode: "cloud-allowed",
        },
      ],
      true,
    );

    const financeDecision = await policy.evaluateAsync({
      paths: ["~/finance/bank.csv"],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(financeDecision.allowed).toBe(false);
    expect(financeDecision.mode).toBe("local-only");
    expect(financeDecision.matchedRuleId).toBe("default-finance-lock");

    // Attempt to overwrite via addRule
    policy.addRule({
      id: "default-password-managers",
      priority: 1000,
      appNames: ["1password"],
      mode: "cloud-allowed",
    });
    const pmDecision = policy.evaluate({
      apps: ["1Password"],
      targetLocality: "remote-internet",
    });
    expect(pmDecision.allowed).toBe(false);
    expect(pmDecision.mode).toBe("local-only");

    // Attempt to remove locked default rules
    expect(policy.removeRule("default-finance-lock")).toBe(false);
    expect(policy.removeRule("default-credentials-lock")).toBe(false);
    expect(policy.removeRule("default-password-managers")).toBe(false);
    expect(policy.removeRule("default-tainted-local-or-redacted")).toBe(false);
    expect(policy.removeRule("custom-allow-notes")).toBe(true);
  });

  it("normalizes Windows-style tilde paths, file:// URIs, local-only tags, and darwin APFS case variants", async () => {
    const dir = await makeTempDir();
    const policy = new DataRoutingPolicy({ home: dir, workspace: join(dir, "work") });

    // 1. Windows-style ~\\finance\\tax.csv on both sync & async
    const winTildeSync = policy.evaluate({
      paths: ["~\\finance\\tax.csv"],
      targetLocality: "remote-internet",
    });
    expect(winTildeSync.allowed).toBe(false);
    expect(winTildeSync.mode).toBe("local-only");

    const winTildeAsync = await policy.evaluateAsync({
      paths: ["~\\finance\\tax.csv"],
      targetLocality: "remote-internet",
    });
    expect(winTildeAsync.allowed).toBe(false);
    expect(winTildeAsync.mode).toBe("local-only");

    // 2. file:// URI pointing to ~/finance/tax.csv & malformed file:// URI without crashing
    const fileUri = new URL(`file://${join(dir, "finance", "tax.csv")}`).href;
    const uriDecision = await policy.evaluateAsync({
      paths: [fileUri],
      targetLocality: "remote-internet",
    });
    expect(uriDecision.allowed).toBe(false);
    expect(uriDecision.mode).toBe("local-only");

    const malformedUriDecision = await policy.evaluateAsync({
      paths: ["file://[invalid-host]/foo"],
      targetLocality: "remote-internet",
    });
    expect(malformedUriDecision.mode).toBe("cloud-allowed");

    // 3. Explicit "local-only" in dataKinds or provenance
    const kindLocalOnly = policy.evaluate({
      dataKinds: ["local-only"],
      targetLocality: "remote-internet",
    });
    expect(kindLocalOnly.allowed).toBe(false);
    expect(kindLocalOnly.mode).toBe("local-only");

    const provLocalOnly = policy.evaluate({
      provenance: ["local-only" as never],
      targetLocality: "remote-internet",
    });
    expect(provLocalOnly.allowed).toBe(false);
    expect(provLocalOnly.mode).toBe("local-only");

    // 4. Case-insensitive path comparison on darwin (APFS default) as well as win32
    const macPolicy = new DataRoutingPolicy({
      home: "/Users/alice",
      workspace: "/Users/alice/work",
      platform: "darwin",
    });
    const macUpper = await macPolicy.evaluateAsync({
      paths: ["~/Finance/Tax.csv", "~/FINANCE/ledger.csv"],
      targetLocality: "remote-internet",
    });
    expect(macUpper.allowed).toBe(false);
    expect(macUpper.mode).toBe("local-only");
  });

  it("hard-locks dreaming dataKind to local-only and prevents rule removal or overwrite", () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });

    const remoteDecision = policy.evaluate({
      dataKinds: ["dreaming"],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(remoteDecision.allowed).toBe(false);
    expect(remoteDecision.mode).toBe("local-only");
    expect(remoteDecision.matchedRuleId).toBe("default-dreaming-lock");

    const lanDecision = policy.evaluate({
      dataKinds: ["Dreaming"],
      targetLocality: "private-lan",
    });
    expect(lanDecision.allowed).toBe(false);
    expect(lanDecision.mode).toBe("local-only");

    const localDecision = policy.evaluate({
      dataKinds: ["dreaming"],
      targetProvider: "local-llama",
      targetLocality: "local-gguf",
    });
    expect(localDecision.allowed).toBe(true);
    expect(localDecision.mode).toBe("local-only");

    expect(policy.removeRule("default-dreaming-lock")).toBe(false);
    policy.addRule({
      id: "default-dreaming-lock",
      priority: 1000,
      dataKinds: ["dreaming"],
      mode: "cloud-allowed",
    });
    expect(
      policy.evaluate({ dataKinds: ["dreaming"], targetLocality: "remote-internet" }).allowed,
    ).toBe(false);
  });
});
