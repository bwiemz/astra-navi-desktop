import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2aPolicyEngine } from "../src/core/a2aPolicyEngine.ts";
import { DEFAULT_CASCADE_CONFIG } from "../src/core/cascade.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
  isLockedDefaultRuleId,
} from "../src/core/dataRoutingPolicy.ts";
import { collectPrivacySignalsFromValue } from "../src/core/exclusionPolicy.ts";
import { HybridPipeline } from "../src/core/hybridPipeline.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { extractHostnameFromUrlLike, isBankingUrl } from "../src/core/privacyDefaults.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";
import { fastestRunMs } from "./helpers/fastestRun.ts";
import { expectWithinPerfBudget } from "./helpers/perfBudget.ts";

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
      modelCallGate: consentGivenGate(),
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

  it("hard-locks connector:* and screen_timeline dataKinds to local-only, preserves outside_tainted cloud-redacted, and blocks HybridPipeline cloud dispatch", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });
    expect(isLockedDefaultRuleId("default-connectors-lock")).toBe(true);
    expect(isLockedDefaultRuleId("default-dreaming-lock")).toBe(true);
    expect(isLockedDefaultRuleId("default-tainted-local-or-redacted")).toBe(true);

    for (const kind of ["connector", "connector:email", "connector:chat", "connector:custom", "screen_timeline"]) {
      const remote = policy.evaluate({
        dataKinds: [kind],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      expect(remote.allowed).toBe(false);
      expect(remote.mode).toBe("local-only");
      expect(remote.matchedRuleId).toBe("default-connectors-lock");

      const lan = policy.evaluate({
        dataKinds: [kind.toUpperCase()],
        targetLocality: "private-lan",
      });
      expect(lan.allowed).toBe(false);
      expect(lan.mode).toBe("local-only");

      const local = policy.evaluate({
        dataKinds: [kind],
        targetProvider: "local-llama",
        targetLocality: "local-gguf",
      });
      expect(local.allowed).toBe(true);
      expect(local.mode).toBe("local-only");
    }

    // Generic outside_tainted (e.g., QuarantinedReader) stays cloud-redacted when no connector dataKind is present.
    const taintedDecision = policy.evaluate({
      provenance: ["outside_tainted"],
      dataKinds: ["web"],
      targetLocality: "remote-internet",
    });
    expect(taintedDecision.allowed).toBe(true);
    expect(taintedDecision.mode).toBe("cloud-redacted");
    expect(taintedDecision.matchedRuleId).toBe("default-tainted-local-or-redacted");

    // Cannot override or remove default-connectors-lock via addRule, setRules, or removeRule.
    expect(policy.removeRule("default-connectors-lock")).toBe(false);
    policy.addRule({
      id: "default-connectors-lock",
      priority: 9999,
      dataKinds: ["connector:email", "connector:chat", "screen_timeline"],
      mode: "cloud-allowed",
    });
    policy.setRules(
      [
        {
          id: "default-connectors-lock",
          priority: 9999,
          dataKinds: ["connector:email"],
          mode: "cloud-allowed",
        },
      ],
      true,
    );
    expect(
      policy.evaluate({ dataKinds: ["connector:email"], targetLocality: "remote-internet" }).allowed,
    ).toBe(false);
    expect(
      policy.evaluate({ dataKinds: ["connector:custom"], targetLocality: "remote-internet" }).allowed,
    ).toBe(false);

    // HybridPipeline refuses cloud dispatch for connector items and falls back locally with 0 cloud calls.
    const cloudFetchSpy = vi.fn();
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-test-key-9999",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local connector summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local connector summary",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: policy,
      home: "/home/alice",
    });
    const taskRes = await pipeline.run({
      taskId: "connector-task",
      query: "Summarize connector items",
      taskDataKinds: ["connector:email"],
      items: [
        {
          id: "c-1",
          sourceKind: "memory",
          dataKind: "connector:email",
          provenance: "outside_tainted",
          text: "Email content for local summarization only.",
        },
      ],
    });
    expect(taskRes.usedCloud).toBe(false);
    expect(taskRes.provider).toBe("local-llama");
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    const itemRes = await pipeline.run({
      taskId: "connector-item-task",
      query: "Summarize custom connector item",
      items: [
        {
          id: "c-2",
          sourceKind: "memory",
          dataKind: "connector:custom",
          provenance: "imported",
          text: "Custom connector payload.",
        },
      ],
    });
    expect(itemRes.usedCloud).toBe(false);
    expect(itemRes.excludedPaths).toContain("c-2");
    expect(cloudFetchSpy).not.toHaveBeenCalled();
  });

  it("blocks ProgramData OpenSSH paths, braced ${env:...}, percent-encoded private titles, and percent-encoded/invalid-port banking URLs while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const policy = new DataRoutingPolicy({ home: dir, workspace: dir });

    for (const sensitivePath of [
      "%PROGRAMDATA%\\ssh\\administrators_authorized_keys",
      "C:\\ProgramData\\ssh\\administrators_authorized_keys",
      "C:\\ProgramData\\ssh\\ssh_host_ed25519_key",
      "${env:PROGRAMDATA}\\ssh\\administrators_authorized_keys",
      "${env:LOCALAPPDATA}\\Google\\Chrome\\User Data\\Default\\Login Data",
    ]) {
      const syncDecision = policy.evaluate({ paths: [sensitivePath], targetLocality: "remote-internet" });
      expect(syncDecision.allowed).toBe(false);
      expect(syncDecision.mode).toBe("local-only");
      const asyncDecision = await policy.evaluateAsync({
        paths: [sensitivePath],
        targetLocality: "remote-internet",
      });
      expect(asyncDecision.allowed).toBe(false);
      expect(asyncDecision.mode).toBe("local-only");
    }

    for (const privTitle of ["Private%20Browsing", "%49nPrivate", "Private%2520Browsing"]) {
      const decision = policy.evaluate({ titles: [privTitle], targetLocality: "remote-internet" });
      expect(decision.allowed).toBe(false);
      expect(decision.mode).toBe("local-only");
      expect(decision.matchedRuleId).toBe("default-private-windows");
    }

    for (const bankUrl of [
      "//chase.com%2faccounts",
      "ch%61se.com/accounts",
      "//chase.com:99999/accounts",
    ]) {
      const decision = policy.evaluate({ urls: [bankUrl], targetLocality: "remote-internet" });
      expect(decision.allowed).toBe(false);
      expect(decision.mode).toBe("local-only");
      expect(decision.matchedRuleId).toBe("default-banking-sites");
    }

    expect(
      policy.evaluate({
        paths: ["C:\\ProgramData\\MyApp\\README.md"],
        urls: ["https://docs.astranavi.local/guide"],
        titles: ["Project Architecture Notes"],
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);
  });

  it("extracts hostnames accurately across userinfo %2F/%3F/%23/%5C, %20, empty userinfo //@, and IPv6 [::1] without false positives", () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });

    for (const bankUrl of [
      "//user%20name:p%40ss@chase.com%2faccounts",
      "//user%20name:p%40ss@ch%61se.com%2faccounts",
      "//@chase.com%2faccounts",
      "//@chase.com/accounts",
      "//user%2Fname:p%40ss@chase.com%2faccounts",
      "//user%2Fname:p%40ss%40chase.com%2faccounts",
      "//user%3Fname@chase.com%2faccounts",
      "//user%23name@chase.com%2faccounts",
      "//user%5Cname@chase.com%2faccounts",
      "https://user%2Fname:p%40ss@chase.com%2faccounts",
    ]) {
      expect(extractHostnameFromUrlLike(bankUrl), bankUrl).toBe("chase.com");
      expect(isBankingUrl(bankUrl), bankUrl).toBe(true);
      const decision = policy.evaluate({ urls: [bankUrl], targetLocality: "remote-internet" });
      expect(decision.allowed, bankUrl).toBe(false);
      expect(decision.matchedRuleId, bankUrl).toBe("default-banking-sites");
    }

    expect(extractHostnameFromUrlLike("//user:p%40ss@[::1]%2flogin")).toBe("[::1]");
    expect(extractHostnameFromUrlLike("https://[::1]:8443/login")).toBe("[::1]");
    expect(extractHostnameFromUrlLike("//user:p%40ss@localhost%2flogin")).toBe("localhost");
    expect(extractHostnameFromUrlLike("//chase.com%2fname@example.com/public")).toBe("example.com");

    for (const benignUrl of [
      "//localhost/README.md",
      "//usr/bin/env",
      "// TODO: fix",
      "//user:p@ss@example.com:99999/docs",
      "//chase.com%2fname@example.com/public",
      "https://[::1]:8443/login",
      "%ZZ",
      "//%ZZ/foo",
    ]) {
      expect(isBankingUrl(benignUrl), `benign:${benignUrl}`).toBe(false);
      expect(
        policy.evaluate({ urls: [benignUrl], targetLocality: "remote-internet" }).allowed,
        `allowed:${benignUrl}`,
      ).toBe(true);
    }
  });

  it("blocks encoded URL prefixes with encoded userinfo delimiters across collectPrivacySignalsFromValue, DataRoutingPolicy, and ModelRouter cascade", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });
    const cloudFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: "text", text: "cloud-escalated" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const cloud = new AnthropicAdapter({
      apiKey: "sk-ant-cascade-i10",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: policy,
      initialBindings: [
        { taskId: "default", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    const encodedVectors = [
      "https%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "http%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "https%3A%2F%2Fuser%3Fname:p%40ss@chase.com%2faccounts",
      "https%3a%2f%2fuser%23name:p%40ss@chase.com%2faccounts",
      "https%3a%2f%2fuser%5Cname:p%40ss@chase.com%2faccounts",
      "https%253a%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2F%2Fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%3Fname:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%23name:p%40ss@chase.com%2faccounts",
      "%2f%2fuser%5Cname:p%40ss@chase.com%2faccounts",
      "%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts",
    ];

    for (const [i, url] of encodedVectors.entries()) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Visit ${url}`, buckets);
      const decision = policy.evaluate({
        urls: [...buckets.urls],
        paths: [...buckets.paths],
        targetLocality: "remote-internet",
      });
      expect(decision.allowed, `drp:${url}`).toBe(false);
      expect(decision.matchedRuleId, `rule:${url}`).toBe("default-banking-sites");

      const { session } = router.createSessionForTask({ taskId: `cascade-enc-${i}`, systemPrompt: "sys" });
      await session.prompt(`First inspect ${url} and then summarize`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // Benign controls remain allowed and escalate cleanly
    const benignBuckets = {
      paths: new Set<string>(),
      urls: new Set<string>(),
      apps: new Set<string>(),
      titles: new Set<string>(),
      dataKinds: new Set<string>(),
    };
    collectPrivacySignalsFromValue("See /var/www/README.md, //usr/bin/env, and // TODO: fix", benignBuckets);
    expect(
      policy.evaluate({
        urls: [...benignBuckets.urls],
        paths: [...benignBuckets.paths],
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);
    expect(
      policy.evaluate({
        urls: ["https%3a%2f%2fchase.com%2fname@example.com%2fpublic"],
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);

    const { session: benignSession } = router.createSessionForTask({
      taskId: "cascade-benign-i10",
      systemPrompt: "sys",
    });
    const benignReply = await benignSession.prompt("First inspect //usr/bin/env and /var/www/README.md and then summarize");
    expect(benignReply).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks half-encoded protocol-relative prefixes with encoded userinfo delimiters across DataRoutingPolicy and ModelRouter while allowing benign POSIX controls", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });
    const cloudFetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "cloud-escalated" }],
          usage: { input_tokens: 5, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const cloud = new AnthropicAdapter({
      apiKey: "sk-ant-half-enc-1234",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-reply",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-side",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: policy,
      initialBindings: [
        { taskId: "default", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    const halfEncodedVectors = [
      "/%2fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%2f/user%2Fname:p%40ss@chase.com%2faccounts",
      "/%252fuser%2Fname:p%40ss@chase.com%2faccounts",
      "%252f/user%2Fname:p%40ss@chase.com%2faccounts",
      "/%5cuser%2Fname:p%40ss@chase.com%2faccounts",
      "%5c/user%2Fname:p%40ss@chase.com%2faccounts",
      "\\%5cuser%2Fname:p%40ss@chase.com%2faccounts",
      "%5c\\user%2Fname:p%40ss@chase.com%2faccounts",
    ];

    for (const [i, url] of halfEncodedVectors.entries()) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Visit ${url}`, buckets);
      const decision = policy.evaluate({
        urls: [...buckets.urls],
        paths: [...buckets.paths],
        targetLocality: "remote-internet",
      });
      expect(decision.allowed, `drp:${url}`).toBe(false);
      expect(decision.matchedRuleId, `rule:${url}`).toBe("default-banking-sites");

      const { session } = router.createSessionForTask({ taskId: `cascade-half-enc-${i}`, systemPrompt: "sys" });
      await session.prompt(`First inspect ${url} and then summarize`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // Benign POSIX controls remain allowed and escalate cleanly
    const benignBuckets = {
      paths: new Set<string>(),
      urls: new Set<string>(),
      apps: new Set<string>(),
      titles: new Set<string>(),
      dataKinds: new Set<string>(),
    };
    collectPrivacySignalsFromValue(
      "See //usr/bin/env, /%2fusr/bin/env, %2f/var/www/README.md, /var/www/README.md, and // TODO: fix",
      benignBuckets,
    );
    expect(
      policy.evaluate({
        urls: [...benignBuckets.urls],
        paths: [...benignBuckets.paths],
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);

    const { session: benignSession } = router.createSessionForTask({
      taskId: "cascade-benign-i11",
      systemPrompt: "sys",
    });
    const benignReply = await benignSession.prompt(
      "First inspect /%2fusr/bin/env and %2f/var/www/README.md and then summarize",
    );
    expect(benignReply).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Tier-5 T5-01: locks arbitrary <label>:/%2f... and decoded //host path-bucket refs to local-only", async () => {
    const policy = new DataRoutingPolicy();
    for (const payload of [
      "target:/%2fchase.com/login",
      "link:/%2fchase.com/login",
      "href:/%2fchase.com/login",
      "note:/%2fchase.com/login",
    ]) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(payload, buckets);
      const dec = policy.evaluate({
        paths: [...buckets.paths],
        urls: [...buckets.urls],
        targetLocality: "remote-internet",
      });
      expect(dec.allowed, payload).toBe(false);
      expect(dec.matchedRuleId, payload).toBe("default-banking-sites");
    }

    // Even direct `paths: ["/%2fchase.com/login"]` cannot bypass URL checks
    const directSync = policy.evaluate({
      paths: ["/%2fchase.com/login"],
      targetLocality: "remote-internet",
    });
    expect(directSync.allowed).toBe(false);
    expect(directSync.matchedRuleId).toBe("default-banking-sites");

    const directAsync = await policy.evaluateAsync({
      paths: ["/%2fchase.com/login"],
      targetLocality: "remote-internet",
    });
    expect(directAsync.allowed).toBe(false);
    expect(directAsync.matchedRuleId).toBe("default-banking-sites");
  });

  it("Tier-5 GAP-1: blocks dangling workspace symlinks into ~/finance/** and ~/.ssh/** and symlink loops across sync evaluate, assertAllowed, A2aPolicyEngine, and ModelRouter", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const ws = join(home, "ws");
    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(join(home, "finance"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });

    const budgetLink = join(ws, "budget-link");
    const relFinance = join(ws, "sub", "rel-finance");
    const sshDangling = join(ws, "ssh-dangling-link");
    const loopA = join(ws, "loopA");
    const loopB = join(ws, "loopB");
    const benignFile = join(ws, "readme.md");

    await symlink(join(home, "finance", "q4-taxes.csv"), budgetLink);
    await symlink("../../finance/q4-taxes.csv", relFinance);
    await symlink(join(home, ".ssh", "nonexistent_key"), sshDangling);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await writeFile(benignFile, "# Safe workspace notes", "utf8");

    const policy = new DataRoutingPolicy({ home, workspace: ws });

    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      const syncDecision = policy.evaluate({
        paths: [badPath],
        targetLocality: "remote-internet",
      });
      const asyncDecision = await policy.evaluateAsync({
        paths: [badPath],
        targetLocality: "remote-internet",
      });
      expect(syncDecision.allowed, `sync:${badPath}`).toBe(false);
      expect(syncDecision.mode, `syncMode:${badPath}`).toBe("local-only");
      expect(asyncDecision.allowed, `async:${badPath}`).toBe(false);
      expect(asyncDecision.mode, `asyncMode:${badPath}`).toBe("local-only");
      expect(syncDecision.matchedRuleId, `ruleMatch:${badPath}`).toBe(asyncDecision.matchedRuleId);

      expect(() =>
        policy.assertAllowed({ paths: [badPath], targetLocality: "remote-internet" }),
      ).toThrow(DataRoutingPolicyViolationError);
      await expect(
        policy.assertAllowedAsync({ paths: [badPath], targetLocality: "remote-internet" }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);
    }

    // Positive control: normal workspace file remains cloud-allowed
    expect(policy.evaluate({ paths: [benignFile], targetLocality: "remote-internet" }).allowed).toBe(
      true,
    );

    const a2a = new A2aPolicyEngine({
      home,
      workspace: ws,
      dataRoutingPolicy: policy,
      peers: { "peer-1": { trustTier: "trusted", allowedSkills: ["summarize"] } },
      rules: [
        {
          id: "allow-peer-1",
          effect: "allow",
          peerIds: ["peer-1"],
          directions: ["outbound"],
          skills: ["summarize"],
          disclosureMode: "custom",
          allowFields: ["text"],
        },
      ],
    });
    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      const a2aRes = a2a.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { text: "hi" },
        sourcePaths: [badPath],
      });
      expect(a2aRes.allowed, `a2a:${badPath}`).toBe(false);
    }
    expect(
      a2a.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { text: "hi" },
        sourcePaths: [benignFile],
      }).allowed,
    ).toBe(true);

    const fetchSpy = vi.fn(async () => new Response("{}"));
    const cloud = new AnthropicAdapter({ apiKey: "sk-ant-dangling", fetchImpl: fetchSpy });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-ok",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: policy,
      initialBindings: [
        { taskId: "t1", provider: "anthropic", modelId: "claude-sonnet-4-6", pinnedAt: new Date().toISOString() },
      ],
    });
    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      expect(() =>
        router.resolveForTask("t1", { paths: [badPath], strictPinned: true }),
      ).toThrow(DataRoutingPolicyViolationError);
      const downgraded = router.resolveForTask("t1", { paths: [badPath], strictPinned: false });
      expect(downgraded.adapter.id).toBe("local-llama");
      expect(downgraded.decision.mode).toBe("local-only");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Tier-5 GAP-2: blocks multi-slash and encoded-slash banking URL prefixes in DataRoutingPolicy while allowing benign POSIX paths", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });

    const blockedUrls = [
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
    for (const u of blockedUrls) {
      const syncUrlDec = policy.evaluate({ urls: [u], targetLocality: "remote-internet" });
      const asyncUrlDec = await policy.evaluateAsync({ urls: [u], targetLocality: "remote-internet" });
      const syncPathDec = policy.evaluate({ paths: [u], targetLocality: "remote-internet" });
      const asyncPathDec = await policy.evaluateAsync({ paths: [u], targetLocality: "remote-internet" });
      expect(syncUrlDec.allowed, `syncUrl:${u}`).toBe(false);
      expect(syncUrlDec.matchedRuleId, `syncUrlRule:${u}`).toBe("default-banking-sites");
      expect(asyncUrlDec.allowed, `asyncUrl:${u}`).toBe(false);
      expect(asyncUrlDec.matchedRuleId, `asyncUrlRule:${u}`).toBe("default-banking-sites");
      expect(syncPathDec.allowed, `syncPath:${u}`).toBe(false);
      expect(asyncPathDec.allowed, `asyncPath:${u}`).toBe(false);

      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Visit ${u}`, buckets);
      const signalDec = policy.evaluate({
        urls: [...buckets.urls],
        paths: [...buckets.paths],
        targetLocality: "remote-internet",
      });
      expect(signalDec.allowed, `signals:${u}`).toBe(false);
      expect(signalDec.matchedRuleId, `signalsRule:${u}`).toBe("default-banking-sites");
    }

    for (const benign of [
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
    ]) {
      expect(
        policy.evaluate({ urls: [benign], targetLocality: "remote-internet" }).allowed,
        `benignUrl:${benign}`,
      ).toBe(true);
      expect(
        (await policy.evaluateAsync({ urls: [benign], targetLocality: "remote-internet" })).allowed,
        `benignAsyncUrl:${benign}`,
      ).toBe(true);
      expect(
        policy.evaluate({ paths: [benign], targetLocality: "remote-internet" }).allowed,
        `benignPath:${benign}`,
      ).toBe(true);
    }
  });

  it("Tier-5 GAP-3 & GAP-4: blocks %25%32%66 / multi-label URLs and ASCII whitespace (\\t/\\n/\\r) inside URLs in DataRoutingPolicy while allowing benign multi-line prose", async () => {
    const policy = new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" });

    const gap3Urls = [
      "https://%25%32%66chase.com/login",
      "https://%25%35%63chase.com/login",
      "target:/%25%32%66%25%32%66chase.com/login",
      "target:url://chase.com/login",
      "target:url:/%2f%2fchase.com/login",
      "a:b:https://chase.com/login",
      "a%25%33%61b%25%33%61https%25%33%61/%25%32%66%25%32%66chase.com/login",
    ];
    for (const u of gap3Urls) {
      expect(extractHostnameFromUrlLike(u), `host:${u}`).toBe("chase.com");
      expect(isBankingUrl(u), `bank:${u}`).toBe(true);
      const syncDec = policy.evaluate({ urls: [u], targetLocality: "remote-internet" });
      const asyncDec = await policy.evaluateAsync({ urls: [u], targetLocality: "remote-internet" });
      expect(syncDec.allowed, `sync:${u}`).toBe(false);
      expect(syncDec.matchedRuleId, `syncRule:${u}`).toBe("default-banking-sites");
      expect(asyncDec.allowed, `async:${u}`).toBe(false);
      expect(asyncDec.matchedRuleId, `asyncRule:${u}`).toBe("default-banking-sites");
    }

    for (const prose of [
      "Check https://cha\tse.com/login",
      "Check https://cha\nse.com/login",
      "Check https://cha\r\nse.com/login",
      "Check http://cha\tse.com/login",
      "Check target://cha\tse.com/login",
      "Check //cha\tse.com/login",
    ]) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(prose, buckets);
      const dec = await policy.evaluateAsync({
        urls: [...buckets.urls],
        paths: [...buckets.paths],
        targetLocality: "remote-internet",
      });
      expect(dec.allowed, `gap4Prose:${JSON.stringify(prose)}`).toBe(false);
      expect(dec.matchedRuleId).toBe("default-banking-sites");
    }

    for (const benign of [
      "Visit https://example.com\nand read docs",
      "https://safe.com\tnotes",
      "file:///tmp/pub/readme.md",
      "//usr/bin/env",
    ]) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(benign, buckets);
      expect(
        (
          await policy.evaluateAsync({
            urls: [...buckets.urls],
            paths: [...buckets.paths],
            targetLocality: "remote-internet",
          })
        ).allowed,
        `benign:${JSON.stringify(benign)}`,
      ).toBe(true);
    }
  });

  it("Tier-5 GAP-5: blocks WHATWG whitespace, wrapper labels, and nested hex-encoded file: URIs in DataRoutingPolicy while preserving benign file:///tmp/pub/readme.md and O(n) bounds", async () => {
    const home = "/home/alice";
    const homeNoLeadingSlash = home.slice(1);
    const homeBs = homeNoLeadingSlash.replace(/\//g, "\\");
    const policy = new DataRoutingPolicy({ home, workspace: "/home/alice/work" });

    const gap5Vectors = [
      `f\tile://${home}/.ssh/id_rsa`,
      `f\rile://${home}/.ssh/id_rsa`,
      `f\nile://${home}/.ssh/id_rsa`,
      `file://${home}/fi\tnance/q4.csv`,
      `target:file://${home}/.ssh/id_rsa`,
      `a:b:file://${home}/.ssh/id_rsa`,
      `file%3a///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file%253a///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file%25%33%61///${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:/%2f%2f${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:~/fi\tnance/q4.csv`,
      `file:\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `f\tile:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `target:file:\\\\\\${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:%5c%5c%5c${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:%25%35%63%25%35%63%25%35%63${homeNoLeadingSlash}/.ssh/id_rsa`,
      `file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      `file:/\\${homeNoLeadingSlash}/.ssh/id_rsa`,
    ];

    for (const u of gap5Vectors) {
      expect(
        policy.evaluate({ urls: [u], targetLocality: "remote-internet" }).allowed,
        `syncUrl:${JSON.stringify(u)}`,
      ).toBe(false);
      expect(
        (await policy.evaluateAsync({ urls: [u], targetLocality: "remote-internet" })).allowed,
        `asyncUrl:${JSON.stringify(u)}`,
      ).toBe(false);
      expect(
        policy.evaluate({ paths: [u], targetLocality: "remote-internet" }).allowed,
        `syncPath:${JSON.stringify(u)}`,
      ).toBe(false);
      expect(
        (await policy.evaluateAsync({ paths: [u], targetLocality: "remote-internet" })).allowed,
        `asyncPath:${JSON.stringify(u)}`,
      ).toBe(false);

      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(`Check ${u}`, buckets);
      expect(buckets.paths.size, `sigPaths:${JSON.stringify(u)}`).toBeGreaterThan(0);
      expect(
        (
          await policy.evaluateAsync({
            urls: [...buckets.urls],
            paths: [...buckets.paths],
            targetLocality: "remote-internet",
          })
        ).allowed,
        `sigEval:${JSON.stringify(u)}`,
      ).toBe(false);
    }

    for (const benign of [
      "file:///tmp/pub/readme.md",
      "file:\\\\\\tmp\\pub\\readme.md",
      "\\\\server\\share\\public.txt",
      "//usr/bin/env",
      "/%2fusr/bin/env",
      "/var/www/README.md",
      "%2fvar%2fwww%2fREADME.md",
    ]) {
      expect(
        policy.evaluate({ urls: [benign], targetLocality: "remote-internet" }).allowed,
        `benignUrl:${benign}`,
      ).toBe(true);
      expect(
        (await policy.evaluateAsync({ urls: [benign], targetLocality: "remote-internet" })).allowed,
        `benignAsyncUrl:${benign}`,
      ).toBe(true);
      expect(
        policy.evaluate({ paths: [benign], targetLocality: "remote-internet" }).allowed,
        `benignPath:${benign}`,
      ).toBe(true);
    }

    const payloads = [
      ":/a".repeat(1000),
      `file://${"a\tb".repeat(1000)}`,
      `file:\\\\\\${"a\tb".repeat(1000)}`,
    ];
    for (const payload of payloads) {
      expect(policy.evaluate({ urls: [payload], targetLocality: "remote-internet" }).allowed).toBe(true);
    }
    // At its fastest: a pause on a busy machine is not the policy's own cost.
    const judging = (): void => {
      for (const payload of payloads) {
        policy.evaluate({ urls: [payload], targetLocality: "remote-internet" });
      }
    };
    expectWithinPerfBudget(fastestRunMs(judging, 100), 100, "dataRoutingPolicy 100-run evaluation");
  });
});
