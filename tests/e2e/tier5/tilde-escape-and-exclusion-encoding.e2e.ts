import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  escapeToRootPrefix,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => {
    evaluate(request: {
      peerId: string;
      direction?: "outbound" | "inbound";
      skillId: string;
      payload: Record<string, unknown>;
      sourcePaths?: readonly string[];
    }): { allowed: boolean; reason: string };
  };
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => {
    isExcluded(target: { app?: string; url?: string; path?: string }): boolean;
    isMemoryExcluded(memory: {
      sourceUri?: string;
      sourceExcerpt?: string;
      tags?: readonly string[];
      text?: string;
    }): boolean;
  };
}

interface RecallModuleLike extends Record<string, unknown> {
  Recall?: new (
    memory: unknown,
    embedder: unknown,
    store: unknown,
    options?: Record<string, unknown>,
  ) => {
    hybridSearch(
      query: string,
      options?: Record<string, unknown>,
    ): Promise<{
      results: Array<{ memory: { id: string; text: string } }>;
      filteredOutCount: number;
    }>;
  };
}

interface BrowserHistoryConnectorModuleLike extends Record<string, unknown> {
  BrowserHistoryConnector?: new (options: {
    sources: readonly string[];
    exclusionPolicy?: unknown;
  }) => {
    ingest(context?: { exclusionPolicy?: unknown }): Promise<{
      ingested: number;
      skipped: number;
      records: Array<{ sourceUri: string }>;
    }>;
  };
}

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder?: new (options: { dataDir: string }) => {
    startRecording(options: Record<string, unknown>): Promise<void>;
    recordStep(step: Record<string, unknown>): Promise<void>;
    stopRecording(): Promise<{ id: string }>;
    save?(spec: { id: string }): Promise<void>;
  };
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner?: new (options: Record<string, unknown>) => {
    exportWorkflow(workflowId: string, outputPath?: string): Promise<string>;
    importWorkflow(rawOrPath: string): Promise<{ id: string }>;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — Tilde Dot-Dot Escape, Exclusion Double-Encoding & Workflow Import Symlinks", () => {
  it("blocks ~/docs/../../etc/shadow, ~/../etc/shadow, and ~/../../etc/shadow in A2aPolicyEngine payload and sourcePaths", async () => {
    const a2aMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );
    if (typeof a2aMod.A2aPolicyEngine !== "function") {
      throw new Error("Missing A2aPolicyEngine.");
    }

    const engine = new a2aMod.A2aPolicyEngine({
      home: "/home/alice",
      workspace: "/home/alice/work",
      peers: {
        trustedPeer: { trustTier: "trusted", allowedSkills: ["note.share"] },
      },
      rules: [
        {
          id: "allow-note",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["note.share"],
          allowFields: ["note", "path"],
        },
      ],
    });

    for (const escapePath of [
      "~/docs/../../etc/shadow",
      "~/../etc/shadow",
      "~/../../etc/shadow",
      "~/../alice/finance/tax.pdf",
    ]) {
      const payloadDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        payload: { note: `Read ${escapePath}` },
      });
      expect(payloadDecision.allowed, `payload=${escapePath}`).toBe(false);

      const srcDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        sourcePaths: [escapePath],
        payload: { note: "clean" },
      });
      expect(srcDecision.allowed, `sourcePaths=${escapePath}`).toBe(false);
    }

    // Multi-path probes: an earlier benign path MUST NOT absorb `..` segments from a later path,
    // while spaces inside a single path token MUST still collapse and catch sensitive targets.
    for (const multiPayload of [
      "Check /a/b/c and ~/docs/../../../../etc/shadow",
      "Check /a/b/c and /tmp/../../etc/shadow",
      "path=/a/b/c /tmp/../../etc/shadow",
      "Read /var/log/app and ~/../../../etc/shadow",
      "Check /a/b and ~/../alice/finance/tax.pdf",
      "Check /a/b and ~/docs/../../alice/finance/tax.pdf",
      "Check /a/b/c and /home/alice/my docs/../finance/tax.pdf",
      "Check /a/b/c and ~/my docs/../finance/tax.pdf",
      "Check /a/b/c and /home/alice/Tax%20Docs/../finance/tax.pdf",
      "path:/tmp/../../etc/shadow",
      "Check foo:/tmp/../../etc/shadow",
      "Check path:/tmp/../../etc/shadow",
      "[/tmp/../../etc/shadow]",
      "{/tmp/../../etc/shadow}",
      "</tmp/../../etc/shadow>",
      "[~/docs/../../../../etc/shadow]",
      "[/etc/shadow]",
      "{/etc/shadow}",
      "</etc/shadow>",
    ]) {
      const multiDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        payload: { note: multiPayload },
      });
      expect(multiDecision.allowed, `multiPayload=${multiPayload}`).toBe(false);
    }

    // Colon-subpath boundary, `..`-underflow, and |/@/&/!/? delimiter probes in BOTH payload and sourcePaths
    for (const bypassProbe of [
      "foo:bar/../../etc/shadow",
      "note:foo/../../../etc/shadow",
      "ref:a/../../etc/shadow",
      "file:a/../../etc/shadow",
      "host:8080/../../etc/shadow",
      "a/../../../etc/shadow",
      "|/etc/shadow",
      "@/etc/shadow",
      "&/etc/shadow",
      "!/etc/shadow",
      "?/etc/shadow",
      "|~/../../etc/shadow",
      "@~/../../etc/shadow",
      "#/etc/shadow",
      "+/etc/shadow",
      "$/etc/shadow",
      "%/etc/shadow",
      "*/etc/shadow",
      "#~/finance/tax.pdf",
      "+~/finance/tax.pdf",
      "$~/finance/tax.pdf",
      "%~/finance/tax.pdf",
      "*~/finance/tax.pdf",
      "#~/../../etc/shadow",
      "+~/../../etc/shadow",
      "$~/../../etc/shadow",
      "%~/../../etc/shadow",
      "*~/../../etc/shadow",
      "Read /home/alice/id_rsa yesterday",
      "Read /home/alice/cert.pem today",
      "Read /home/alice/.docker/config.json today",
      "Check /home/alice/id_rsa.",
      "Check /home/alice/id_rsa?",
      "Check /home/alice/cert.pem.",
      "Read ~/my dir/../id_rsa yesterday",
      "Check /home/alice/my dir/../cert.pem?",
      "Check /home/alice/id_rsa: private key",
      "Check /home/alice/cert.pem: expired",
      "Check /home/alice/.env: config",
      "Check /home/alice/.env:12:KEY",
      "Check /home/alice/id_rsa:1:",
      "Check /home/alice/.docker/config.json: auth",
      "Read /home/alice/my dir/../id_rsa: key",
      "Read /home/alice/my dir/../.env: db",
      "Read /home/alice/id_rsa#L10",
      "Read /home/alice/cert.pem#top",
      "Read /home/alice/id_rsa=",
      "Read /home/alice/.env=",
      "^/etc/shadow",
      "\\/etc/shadow",
      "Check /home/alice/id_rsa?v=1",
      "Check /home/alice/cert.pem?raw=1",
      "Check /home/alice/my dir/../id_rsa?v=1",
      "Check /home/alice/id_rsa:foo/bar",
      "Check /home/alice/cert.pem#a/b",
      "Check /home/alice/id_rsa?a/b",
      "Check /home/alice/id_rsa@host",
      "Check /home/alice/cert.pem!important",
      "Check /home/alice/id_rsa+extra",
      "Check /home/alice/id_rsa@host/bar",
      "Check /home/alice/cert.pem!important/bar",
      "Check /home/alice/id_rsa+extra/bar",
      "Check /home/alice/id_rsa&foo/bar",
      "file:/home/alice/finance/tax.pdf",
      "/home/alice/%66inance/tax.pdf",
      "file:/home/alice/%66inance/tax.pdf",
      "b:/home/alice/finance/tax.pdf",
      "C:/home/alice/finance/tax.pdf",
      "/home/alice/public/a.txt:/home/alice/cert.pem?v=1",
      "Check C:/Users/alice/id_rsa?v=1",
      "Check ~/id_rsa?v=1",
      "-/etc/shadow",
      "Check /home/alice/id_rsa\u0000.txt",
    ]) {
      const payloadDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        payload: { note: bypassProbe },
      });
      expect(payloadDecision.allowed, `bypassPayload=${bypassProbe}`).toBe(false);

      const srcDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        sourcePaths: [bypassProbe],
        payload: { note: "clean" },
      });
      expect(srcDecision.allowed, `bypassSourcePath=${bypassProbe}`).toBe(false);
    }

    // Positive control: .. staying inside ~/public or valid https://host(:port)/.../.. URLs & query strings succeed
    for (const safePayload of [
      "Check /a/b/c and ~/docs/../public/notes.txt",
      "https://example.com/public/../info",
      "https://example.com:8443/public/../info",
      "https://example.com/docs?q=1",
      "file:///home/alice/public/notes.txt",
      "[~/docs/../public/notes.txt]",
      "Yes / No",
      "User and/or assistant",
      "Check /home/alice/public/notes.txt.",
      "Read /home/alice/public/my notes.txt yesterday",
      "Check /home/alice/public/notes.txt: summary",
      "Check /home/alice/public/notes.txt:12: hello",
      "Check /home/alice/public/notes.txt?v=1",
      "Check /home/alice/c++/notes.txt",
      "Check /home/alice/@org/notes.txt",
      "Check C:/Users/alice/public/notes.txt: summary",
      "https://example.com:8443/docs?q=1#top",
    ]) {
      const safeDecision = engine.evaluate({
        peerId: "trustedPeer",
        direction: "outbound",
        skillId: "note.share",
        sourcePaths: ["~/docs/../public/notes.txt"],
        payload: { note: safePayload },
      });
      expect(safeDecision.allowed, `safePayload=${safePayload}`).toBe(true);
    }

    // Custom non-/home home directory (e.g. sandboxed /tmp/.../home) must also enforce
    // file:<home>/finance, <home>/%66inance, and slash-containing @/!/+/& suffix blocks
    const customSb = await makeSandbox("t5-a2a-custom-home");
    const customEngine = new a2aMod.A2aPolicyEngine({
      home: customSb.homeDir,
      workspace: customSb.workspaceDir,
      peers: {
        trustedPeer: { trustTier: "trusted", allowedSkills: ["note.share"] },
      },
      rules: [
        {
          id: "allow-note",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["note.share"],
          allowFields: ["note", "path"],
        },
      ],
    });
    for (const customProbe of [
      `Check ${customSb.homeDir}/id_rsa@host/bar`,
      `Check ${customSb.homeDir}/cert.pem!important/bar`,
      `Check ${customSb.homeDir}/id_rsa+extra/bar`,
      `Check ${customSb.homeDir}/id_rsa&foo/bar`,
      `file:${customSb.homeDir}/finance/tax.pdf`,
      `${customSb.homeDir}/%66inance/tax.pdf`,
      `file:${customSb.homeDir}/%66inance/tax.pdf`,
      `b:${customSb.homeDir}/finance/tax.pdf`,
      `C:${customSb.homeDir}/finance/tax.pdf`,
    ]) {
      expect(
        customEngine.evaluate({
          peerId: "trustedPeer",
          direction: "outbound",
          skillId: "note.share",
          payload: { note: customProbe },
        }).allowed,
        `customPayload=${customProbe}`,
      ).toBe(false);
      expect(
        customEngine.evaluate({
          peerId: "trustedPeer",
          direction: "outbound",
          skillId: "note.share",
          sourcePaths: [customProbe],
          payload: { note: "clean" },
        }).allowed,
        `customSourcePath=${customProbe}`,
      ).toBe(false);
    }
    for (const customSafe of [
      `Check ${customSb.workspaceDir}/public/c++/notes.txt`,
      `Check ${customSb.workspaceDir}/public/@org/notes.txt`,
      "https://example.com:8443/docs?q=1#top",
    ]) {
      expect(
        customEngine.evaluate({
          peerId: "trustedPeer",
          direction: "outbound",
          skillId: "note.share",
          sourcePaths: [`${customSb.workspaceDir}/public/notes.txt`],
          payload: { note: customSafe },
        }).allowed,
        `customSafe=${customSafe}`,
      ).toBe(true);
    }
  });

  it("matches single- and double-encoded HTTP URLs (%61 / %2561) in ExclusionPolicy and BrowserHistoryConnector.ingest", async () => {
    const sb = await makeSandbox("t5-excl-http-pct");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const connMod = await probeTargetModule<BrowserHistoryConnectorModuleLike>(
      "src/core/memoryConnectors/index.ts",
      "BrowserHistoryConnector",
      ["BrowserHistoryConnector"],
    );
    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof connMod.BrowserHistoryConnector !== "function"
    ) {
      throw new Error("Missing ExclusionPolicy or BrowserHistoryConnector.");
    }

    const policy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      urls: ["https://portal.example.com/accounts/*"],
    });

    expect(policy.isExcluded({ url: "https://portal.example.com/accounts/123" })).toBe(true);
    expect(policy.isExcluded({ url: "https://portal.example.com/%61ccounts/123" })).toBe(true);
    expect(policy.isExcluded({ url: "https://portal.example.com/%2561ccounts/123" })).toBe(true);
    expect(policy.isExcluded({ url: "https://portal.example.com/public/info" })).toBe(false);
    expect(policy.isExcluded({ url: "https://bank.example.com/public/info" })).toBe(true);

    const historyFile = join(sb.workspaceDir, "browser-history.json");
    await writeFile(
      historyFile,
      JSON.stringify([
        { url: "https://portal.example.com/accounts/123", title: "Plain Accounts" },
        { url: "https://portal.example.com/%61ccounts/123", title: "Single Encoded Accounts" },
        { url: "https://portal.example.com/%2561ccounts/123", title: "Double Encoded Accounts" },
        { url: "https://portal.example.com/public/info", title: "Public Info" },
      ]),
      "utf8",
    );

    const connector = new connMod.BrowserHistoryConnector({
      sources: [historyFile],
      exclusionPolicy: policy,
    });
    const res = await connector.ingest({ exclusionPolicy: policy });
    expect(res.ingested).toBe(1);
    expect(res.skipped).toBe(3);
    expect(res.records.map((r) => r.sourceUri)).toEqual(["https://portal.example.com/public/info"]);
  });

  it("matches double-encoded %252e%2573sh and %2573ecret.txt inputs in ExclusionPolicy", async () => {
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    if (typeof exclMod.ExclusionPolicy !== "function") {
      throw new Error("Missing ExclusionPolicy.");
    }

    const policy = new exclMod.ExclusionPolicy({
      home: "/home/alice",
      workspace: "/home/alice/work",
      paths: ["~/docs/secret.txt"],
    });

    expect(
      policy.isExcluded({ path: "file:///home/alice/%252e%2573sh/known_hosts" }),
    ).toBe(true);
    expect(
      policy.isExcluded({ url: "file:///home/alice/%252e%2573sh/known_hosts" }),
    ).toBe(true);
    expect(policy.isExcluded({ path: "~/docs/%2573ecret.txt" })).toBe(true);
    expect(policy.isExcluded({ path: "file:///home/alice/docs/%2573ecret.txt" })).toBe(true);
    expect(policy.isExcluded({ path: "~/docs/public.txt" })).toBe(false);
  });

  it("blocks trailing-dot FQDN URLs in ExclusionPolicy and BrowserHistoryConnector, and filters embedded URL/path prose in isMemoryExcluded and Recall.hybridSearch", async () => {
    const sb = await makeSandbox("t5-excl-fqdn-excerpt");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const connMod = await probeTargetModule<BrowserHistoryConnectorModuleLike>(
      "src/core/memoryConnectors/index.ts",
      "BrowserHistoryConnector",
      ["BrowserHistoryConnector"],
    );
    const recallMod = await probeTargetModule<RecallModuleLike>("src/core/recall.ts", "Recall", [
      "Recall",
    ]);
    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof connMod.BrowserHistoryConnector !== "function" ||
      typeof recallMod.Recall !== "function"
    ) {
      throw new Error("Missing ExclusionPolicy, BrowserHistoryConnector, or Recall.");
    }

    const urlPathPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      urls: ["https://bank.example.com/accounts/*"],
      paths: ["~/finance/**"],
    });
    const domainPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      urls: ["bank.example.com"],
      paths: ["~/finance/**"],
    });

    for (const url of [
      "https://bank.example.com./accounts/123",
      "https://bank.example.com:443./accounts/123",
      "https://bank.example.com.:443/accounts/123",
      "https://user@bank.example.com./accounts/123",
      "https://%62ank.example.com./accounts/123",
    ]) {
      expect(urlPathPolicy.isExcluded({ url }), `urlPathPolicy:${url}`).toBe(true);
      expect(domainPolicy.isExcluded({ url }), `domainPolicy:${url}`).toBe(true);
    }
    expect(domainPolicy.isExcluded({ url: "https://sub.bank.example.com./accounts/123" })).toBe(
      true,
    );
    expect(urlPathPolicy.isExcluded({ url: "https://news.example.com./hello" })).toBe(false);
    expect(domainPolicy.isExcluded({ url: "https://news.example.com./hello" })).toBe(false);

    const historyFile = join(sb.workspaceDir, "fqdn-history.json");
    await writeFile(
      historyFile,
      JSON.stringify([
        { url: "https://bank.example.com./accounts/123", title: "Trailing Dot Bank" },
        { url: "https://news.example.com/hello", title: "Public News" },
      ]),
      "utf8",
    );
    const connector = new connMod.BrowserHistoryConnector({
      sources: [historyFile],
      exclusionPolicy: urlPathPolicy,
    });
    const ingestRes = await connector.ingest({ exclusionPolicy: urlPathPolicy });
    expect(ingestRes.ingested).toBe(1);
    expect(ingestRes.skipped).toBe(1);
    expect(ingestRes.records.map((r) => r.sourceUri)).toEqual(["https://news.example.com/hello"]);

    expect(
      urlPathPolicy.isMemoryExcluded({
        sourceExcerpt: "Visited https://bank.example.com/accounts/123",
      }),
    ).toBe(true);
    expect(
      urlPathPolicy.isMemoryExcluded({
        sourceExcerpt: "Visited https://bank.example.com./accounts/123",
      }),
    ).toBe(true);
    expect(urlPathPolicy.isMemoryExcluded({ sourceExcerpt: "Opened ~/finance/tax.pdf" })).toBe(true);
    expect(
      urlPathPolicy.isMemoryExcluded({
        sourceExcerpt: "User and/or assistant discussed TypeScript notes",
      }),
    ).toBe(false);

    const store = await openTestStore(sb);
    sb.onDispose(() => store.close());
    const memory = await openTestMemory(sb, store);
    await memory.save({
      kind: "fact",
      text: "fqdn_recall_probe Visited bank accounts portal",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Visited https://bank.example.com/accounts/123",
    });
    await memory.save({
      kind: "fact",
      text: "fqdn_recall_probe Opened tax spreadsheet",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Opened ~/finance/tax.pdf",
    });
    await memory.save({
      kind: "fact",
      text: "fqdn_recall_probe Discussed public project roadmap",
      provenanceClass: "owner_direct",
      sourceExcerpt: "User and/or assistant discussed public roadmap",
    });

    const recall = new recallMod.Recall(memory, null, store, {
      exclusionPolicy: urlPathPolicy,
    });
    const searchRes = await recall.hybridSearch("fqdn_recall_probe", {
      allowLexicalFallback: true,
      limit: 10,
      exclusionPolicy: urlPathPolicy,
    });
    const texts = searchRes.results.map((r) => r.memory.text);
    expect(texts).toContain("fqdn_recall_probe Discussed public project roadmap");
    expect(texts).not.toContain("fqdn_recall_probe Visited bank accounts portal");
    expect(texts).not.toContain("fqdn_recall_probe Opened tax spreadsheet");
  });

  it("extracts multi-path space-containing excerpts, percent-encoded tags, and |/@/&/!/? delimited paths in ExclusionPolicy and Recall.hybridSearch", async () => {
    const sb = await makeSandbox("t5-excl-multipath-tags");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const recallMod = await probeTargetModule<RecallModuleLike>("src/core/recall.ts", "Recall", [
      "Recall",
    ]);
    if (typeof exclMod.ExclusionPolicy !== "function" || typeof recallMod.Recall !== "function") {
      throw new Error("Missing ExclusionPolicy or Recall.");
    }

    const pubDir = join(sb.homeDir, "public");
    const privSpaceDir = join(sb.homeDir, "my private");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(pubDir, { recursive: true });
    await mkdir(privSpaceDir, { recursive: true });
    await mkdir(finDir, { recursive: true });

    const policy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: [`${privSpaceDir}/**`, "~/finance/**", "/etc/shadow"],
    });

    const alicePolicy = new exclMod.ExclusionPolicy({
      home: "/home/alice",
      workspace: "/home/alice/work",
      paths: ["~/finance/**", "/etc/shadow"],
    });
    for (const aliceDelimProbe of [
      "#~/finance/tax.pdf",
      "+~/finance/tax.pdf",
      "$~/finance/tax.pdf",
      "*~/finance/tax.pdf",
      "%~/finance/tax.pdf",
      "#~/../../etc/shadow",
      "+~/../../etc/shadow",
      "$~/../../etc/shadow",
      "*~/../../etc/shadow",
    ]) {
      expect(alicePolicy.isMemoryExcluded({ sourceExcerpt: aliceDelimProbe }), aliceDelimProbe).toBe(
        true,
      );
    }

    const travSubdir = `${pubDir}/a b`;
    const blockedMemories = [
      {
        label: "two_paths_space_priv",
        sourceExcerpt: `Copied ${join(pubDir, "a.txt")} to ${join(privSpaceDir, "secret.txt")}`,
      },
      {
        label: "two_paths_space_trav",
        sourceExcerpt: `Read ${join(pubDir, "a.txt")} and ${travSubdir}/${escapeToRootPrefix(travSubdir)}etc/shadow`,
      },
      {
        label: "trail_prose_home_env",
        sourceExcerpt: `Opened ${sb.homeDir}/my dir/../.env yesterday`,
      },
      {
        label: "trail_prose_pub_env",
        sourceExcerpt: `Read ${pubDir}/a b/../.env yesterday`,
      },
      {
        label: "two_path_then_env",
        sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env then ${join(pubDir, "b.txt")}`,
      },
      {
        label: "two_path_pipe_env",
        sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env|${join(pubDir, "b.txt")}`,
      },
      { label: "env_qmark", sourceExcerpt: `Read ${pubDir}/.env?` },
      { label: "env_bang", sourceExcerpt: `Read ${pubDir}/.env!` },
      { label: "id_rsa_qmark", sourceExcerpt: `Read ${pubDir}/id_rsa?` },
      { label: "cert_pem_dot", sourceExcerpt: `Read ${pubDir}/cert.pem.` },
      { label: "pipe_excerpt", sourceExcerpt: "|/etc/shadow" },
      { label: "at_excerpt", sourceExcerpt: "@/etc/shadow" },
      { label: "amp_excerpt", sourceExcerpt: "&/etc/shadow" },
      { label: "bang_excerpt", sourceExcerpt: "!/etc/shadow" },
      { label: "qmark_excerpt", sourceExcerpt: "?/etc/shadow" },
      { label: "hash_excerpt", sourceExcerpt: "#/etc/shadow" },
      { label: "plus_excerpt", sourceExcerpt: "+/etc/shadow" },
      { label: "dollar_excerpt", sourceExcerpt: "$/etc/shadow" },
      { label: "star_excerpt", sourceExcerpt: "*/etc/shadow" },
      { label: "pct_excerpt", sourceExcerpt: "%/etc/shadow" },
      { label: "hash_tilde_finance", sourceExcerpt: "#~/finance/tax.pdf" },
      { label: "plus_tilde_finance", sourceExcerpt: "+~/finance/tax.pdf" },
      { label: "dollar_tilde_finance", sourceExcerpt: "$~/finance/tax.pdf" },
      { label: "star_tilde_finance", sourceExcerpt: "*~/finance/tax.pdf" },
      { label: "pct_tag", tags: ["%2fetc%2fshadow"] },
      { label: "file_pct_tag", tags: ["file:%2fetc%2fshadow"] },
      { label: "bracket_tag", tags: ["[/etc/shadow]"] },
      { label: "pipe_tag", tags: ["|/etc/shadow"] },
      { label: "colon_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa: private key` },
      { label: "colon_pem", sourceExcerpt: `Check ${pubDir}/cert.pem: expired` },
      { label: "colon_env", sourceExcerpt: `Check ${pubDir}/.env: db config` },
      { label: "grep_env_line", sourceExcerpt: `Check ${pubDir}/.env:12:API_KEY` },
      { label: "grep_id_rsa_line", sourceExcerpt: `Check ${pubDir}/id_rsa:1:` },
      { label: "colon_space_env", sourceExcerpt: `Opened ${pubDir}/a b/../.env: db config` },
      {
        label: "colon_chained_path",
        sourceExcerpt: `Read ${pubDir}/a b/../.env:${join(pubDir, "b.txt")}`,
      },
      { label: "eq_end_env", sourceExcerpt: `Config ${pubDir}/.env=` },
      { label: "hash_line_env", sourceExcerpt: `Read ${pubDir}/.env#L10` },
      { label: "hash_line_id_rsa", sourceExcerpt: `Read ${pubDir}/id_rsa#L1` },
      { label: "caret_shadow", sourceExcerpt: "^/etc/shadow" },
      { label: "backslash_shadow", sourceExcerpt: "\\/etc/shadow" },
      {
        label: "pipe_url_prefix",
        sourceExcerpt: `Read ${pubDir}/a b/../.env|url:https://example.com`,
      },
      { label: "qmark_id_rsa", sourceExcerpt: `Read ${pubDir}/id_rsa?v=1` },
      { label: "qmark_pem", sourceExcerpt: `Read ${pubDir}/cert.pem?raw=1` },
      { label: "qmark_env", sourceExcerpt: `Read ${pubDir}/.env?foo=1` },
      { label: "qmark_space_env", sourceExcerpt: `Opened ${pubDir}/a b/../.env?foo=1` },
      { label: "slash_after_colon_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa:foo/bar` },
      { label: "slash_after_hash_pem", sourceExcerpt: `Check ${pubDir}/cert.pem#a/b` },
      { label: "slash_after_qmark_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa?a/b` },
      { label: "slash_after_colon_env", sourceExcerpt: `Check ${pubDir}/.env:foo/bar` },
      { label: "at_suffix_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa@host` },
      { label: "bang_suffix_pem", sourceExcerpt: `Check ${pubDir}/cert.pem!important` },
      { label: "plus_suffix_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa+extra` },
      { label: "amp_suffix_env", sourceExcerpt: `Check ${pubDir}/.env&foo=1` },
      { label: "nul_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa\u0000.txt` },
      { label: "leading_colon_shadow", sourceExcerpt: ":/etc/shadow" },
      { label: "leading_dash_shadow", sourceExcerpt: "-/etc/shadow" },
      { label: "one_char_colon_shadow", sourceExcerpt: `${pubDir}/a:/etc/shadow` },
      { label: "chained_colon_shadow", sourceExcerpt: `${pubDir}/a.txt:/etc/shadow` },
      { label: "chained_eq_shadow", sourceExcerpt: `${pubDir}/a.txt=/etc/shadow` },
      { label: "chained_colon_finance", sourceExcerpt: `PATH=${pubDir}/bin:${finDir}/tax.pdf` },
      { label: "chained_eq_finance", sourceExcerpt: `COPY=${pubDir}/a.txt=${finDir}/tax.pdf` },
      { label: "chained_colon_privdir", sourceExcerpt: `${pubDir}/a.txt:${privSpaceDir}/secret.txt` },
      { label: "chained_colon_cert_qmark", sourceExcerpt: `${pubDir}/a.txt:${pubDir}/cert.pem?v=1` },
      { label: "slash_after_amp_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa&foo/bar` },
      { label: "slash_after_bang_pem", sourceExcerpt: `Check ${pubDir}/cert.pem!important/bar` },
      { label: "slash_after_at_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa@host/bar` },
      { label: "slash_after_plus_id_rsa", sourceExcerpt: `Check ${pubDir}/id_rsa+extra/bar` },
      { label: "slash_after_amp_env", sourceExcerpt: `Check ${pubDir}/.env&a/b` },
      { label: "chained_bang_shadow", sourceExcerpt: `${pubDir}/a.txt!/etc/shadow` },
      { label: "chained_dollar_shadow", sourceExcerpt: `${pubDir}/a.txt$/etc/shadow` },
      { label: "chained_caret_shadow", sourceExcerpt: `${pubDir}/a.txt^/etc/shadow` },
      { label: "chained_star_shadow", sourceExcerpt: `${pubDir}/a.txt*/etc/shadow` },
      { label: "chained_at_shadow", sourceExcerpt: `${pubDir}/a.txt@/etc/shadow` },
      { label: "chained_plus_shadow", sourceExcerpt: `${pubDir}/a.txt+/etc/shadow` },
      { label: "chained_bang_finance", sourceExcerpt: `${pubDir}/a.txt!${finDir}/tax.pdf` },
      { label: "chained_dollar_privdir", sourceExcerpt: `${pubDir}/a.txt$${privSpaceDir}/secret.txt` },
      { label: "drive_b_finance", sourceExcerpt: `b:${finDir}/tax.pdf` },
      { label: "drive_c_finance", sourceExcerpt: `C:${finDir}/tax.pdf` },
      { label: "drive_a_shadow", sourceExcerpt: "a:/etc/shadow" },
      { label: "tag_chained_bang", tags: [`${pubDir}/a.txt!/etc/shadow`] },
      { label: "tag_slash_amp", tags: [`${pubDir}/id_rsa&foo/bar`] },
    ];
    for (const mem of blockedMemories) {
      expect(policy.isMemoryExcluded(mem), `isMemoryExcluded(${mem.label})`).toBe(true);
    }

    const allowedMemories = [
      {
        label: "two_paths_pub",
        sourceExcerpt: `Copied ${join(pubDir, "a.txt")} to ${join(pubDir, "b.txt")}`,
      },
      {
        label: "pub_space_notes_yesterday",
        sourceExcerpt: `Opened ${pubDir}/my notes.txt yesterday`,
      },
      {
        label: "pos_colon_notes",
        sourceExcerpt: `Check ${pubDir}/notes.txt: summary`,
      },
      {
        label: "pos_grep_notes",
        sourceExcerpt: `Check ${pubDir}/notes.txt:12: hello`,
      },
      {
        label: "pos_qmark_notes",
        sourceExcerpt: `Check ${pubDir}/notes.txt?v=1`,
      },
      {
        label: "pos_cpp_notes",
        sourceExcerpt: `Check ${pubDir}/c++/notes.txt`,
      },
      {
        label: "pos_at_org_notes",
        sourceExcerpt: `Check ${pubDir}/@org/notes.txt`,
      },
      {
        label: "pos_win_pub_notes",
        sourceExcerpt: "Check C:/Users/alice/public/notes.txt: summary",
      },
      { label: "yes_no", sourceExcerpt: "Yes / No" },
      { label: "and_or", sourceExcerpt: "User and/or assistant" },
      { label: "url_query", sourceExcerpt: "https://example.com/docs?q=1" },
      { label: "pos_url_port_frag", sourceExcerpt: "https://example.com:8443/docs?q=1#top" },
    ];
    for (const mem of allowedMemories) {
      expect(policy.isMemoryExcluded(mem), `isMemoryExcluded(${mem.label})`).toBe(false);
    }

    const store = await openTestStore(sb);
    sb.onDispose(() => store.close());
    const memory = await openTestMemory(sb, store);
    for (const mem of blockedMemories) {
      await memory.save({
        kind: "fact",
        text: `multipath_recall_probe blocked_${mem.label}`,
        provenanceClass: "owner_direct",
        ...(mem.sourceExcerpt ? { sourceExcerpt: mem.sourceExcerpt } : {}),
        ...(mem.tags ? { tags: mem.tags } : {}),
      });
    }
    for (const mem of allowedMemories) {
      await memory.save({
        kind: "fact",
        text: `multipath_recall_probe allowed_${mem.label}`,
        provenanceClass: "owner_direct",
        sourceExcerpt: mem.sourceExcerpt,
      });
    }

    const recall = new recallMod.Recall(memory, null, store, { exclusionPolicy: policy });
    const searchRes = await recall.hybridSearch("multipath_recall_probe", {
      allowLexicalFallback: true,
      limit: 100,
      exclusionPolicy: policy,
    });
    const texts = searchRes.results.map((r) => r.memory.text);
    for (const mem of allowedMemories) {
      expect(texts, `Recall should include allowed_${mem.label}`).toContain(
        `multipath_recall_probe allowed_${mem.label}`,
      );
    }
    for (const mem of blockedMemories) {
      expect(texts, `Recall should omit blocked_${mem.label}`).not.toContain(
        `multipath_recall_probe blocked_${mem.label}`,
      );
    }
  });

  it("refuses symlinked ancestor directories and leaf symlinks in WorkflowRunner.importWorkflow", async () => {
    const sb = await makeSandbox("t5-wf-import-symlink");
    const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
      CONTRACT_TARGETS.workflowRecorder,
    );
    const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
      CONTRACT_TARGETS.workflowRunner,
    );
    if (
      typeof recMod.WorkflowRecorder !== "function" ||
      typeof runMod.WorkflowRunner !== "function"
    ) {
      throw new Error("Missing WorkflowRecorder or WorkflowRunner.");
    }

    const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
    await recorder.startRecording({ name: "Import Symlink Test", mode: "agent_run" });
    await recorder.recordStep({
      id: "s1",
      tier: "os_api",
      tool: "run_command",
      command: "echo ok",
      args: { command: "echo ok" },
    });
    const wf = await recorder.stopRecording();
    await recorder.save?.(wf);

    const runner = new runMod.WorkflowRunner({
      dataDir: sb.dataDir,
      workspaceDir: sb.workspaceDir,
      recorder,
    });

    const externalDir = join(sb.tmpDir, "external_import_dir");
    await mkdir(externalDir, { recursive: true });
    const bundlePath = join(externalDir, "bundle.astraworkflow.json");
    const json = await runner.exportWorkflow(wf.id);
    await writeFile(bundlePath, json, "utf8");

    const symAncestor = join(sb.workspaceDir, "sym_import_parent");
    await symlink(externalDir, symAncestor);
    await expect(
      runner.importWorkflow(join(symAncestor, "bundle.astraworkflow.json")),
    ).rejects.toThrow(/symlink/i);

    const symLeaf = join(sb.workspaceDir, "sym_import_leaf.astraworkflow.json");
    await symlink(bundlePath, symLeaf);
    await expect(runner.importWorkflow(symLeaf)).rejects.toThrow(/symlink/i);

    // Positive control: direct non-symlink path succeeds. The recorded workflow still holds
    // its id, and an import never replaces an existing workflow, so the copy is renamed.
    const imported = await runner.importWorkflow(bundlePath);
    expect(imported.id).not.toBe(wf.id);
    expect(imported.id.startsWith(`${wf.id}-import-`)).toBe(true);
  });
});
