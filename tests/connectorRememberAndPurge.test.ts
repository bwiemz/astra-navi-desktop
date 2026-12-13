import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { isUntrustedOrLocalOnlyMemory, MemoryStore } from "../src/core/memory.ts";
import {
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../src/core/memoryConnectors/index.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { Recall } from "../src/core/recall.ts";
import { lookupKey } from "../src/core/sealedColumns.ts";
import { HerStore, packVector } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const offlineEmbedder: Embedder = {
  async embed() {
    throw new Error("offline");
  },
};

type ToolFns = Record<string, { handler: (p: unknown) => Promise<string> }>;

/**
 * A Brain on a real engine whose model is replaced by `script`: the script gets the real tool
 * functions she is offered and calls them the way the model would.
 */
async function brainWithScript(
  dataDir: string,
  script: (tools: ToolFns) => Promise<string>,
): Promise<{
  brain: Brain;
  memory: MemoryStore;
  manager: MemoryConnectorManager;
  dispose: () => Promise<void>;
}> {
  const srcDir = join(dataDir, "..", "src");
  await mkdir(srcDir, { recursive: true });
  const emlPath = join(srcDir, "plan.eml");
  await writeFile(
    emlPath,
    "From: alice@local.test\r\nSubject: Rollout\r\n\r\nRollout code is ConnectorRememberCanary5512.",
    "utf8",
  );
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  const store = new HerStore(join(dataDir, "her.db"));
  const memory = new MemoryStore(join(dataDir, "memory.json"), store);
  await memory.load();
  const policy = new ExclusionPolicy({ home: dataDir, dataDir });
  const manager = new MemoryConnectorManager({
    dataDir,
    memoryStore: memory,
    store,
    exclusionPolicy: policy,
    enforceOptIn: true,
    screenTimeline: new ScreenTimelineConnector({ dataDir, memoryStore: memory }),
  });
  await manager.enableConnector("email", { scopePromptConfirmed: true, sources: [emlPath] });
  await manager.ingestConnector("email");

  const engine = new LocalEngine({
    modelsDir: join(dataDir, "models"),
    choice: "small",
    contextSize: 8192,
    idleUnloadMs: 0,
    exclusionPolicy: policy,
    providerConfigs: () => config.value.providers,
    onStatus: () => undefined,
  });
  let history: unknown[] = [];
  const session = {
    getChatHistory: () => history as never,
    setChatHistory: (items: unknown[]) => {
      history = [...items];
    },
    prompt: async (
      _text: string,
      opts: { functions?: ToolFns; onTextChunk?: (c: string) => void },
    ) => {
      const reply = await script(opts.functions ?? {});
      opts.onTextChunk?.(reply);
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
  engine.session = async () => session as never;
  engine.getHistory = () => history as never;
  engine.setHistory = (items) => {
    history = [...items];
  };

  const brain: Brain = new Brain({
    config,
    memory,
    recall: new Recall(memory, offlineEmbedder, store, { connectorManager: manager }),
    connectors: manager,
    environment: await detectEnvironment(dataDir),
    engine,
    historyFile: join(dataDir, "history.json"),
    exclusionPolicy: policy,
    canPromptOffMachineConsent: false,
    // The owner says yes to saving the note, as they would in the app.
    emit: (event) => {
      if (event.type === "permission") brain.answerPermission(event.request.id, "allow");
    },
  });
  return {
    brain,
    memory,
    manager,
    dispose: async () => {
      // dispose() also waits for the conversation save each turn queues, which would
      // otherwise still be writing into the temp folder while afterEach removes it
      // (ENOTEMPTY); it disposes the engine too.
      await brain.dispose();
      store.close();
    },
  };
}

describe("a note saved after reading connector data keeps the connector's taint", () => {
  it("remember, after search_connectors, saves an untrusted local-only note tagged with the connector (real Brain)", async () => {
    const root = await makeTempDir("astra-conn-remember-");
    const dataDir = join(root, "data");
    let saidBack = "";
    const { brain, memory, dispose } = await brainWithScript(dataDir, async (tools) => {
      const found = await tools[TOOLS.searchConnectors]?.handler({ query: "Rollout" });
      expect(String(found)).toContain("ConnectorRememberCanary5512");
      saidBack = String(
        await tools[TOOLS.remember]?.handler({
          kind: "fact",
          text: "The rollout code is ConnectorRememberCanary5512",
        }),
      );
      return "Noted.";
    });
    try {
      expect(brain.send("Look up the rollout code in my email and remember it")).toBe(true);
      await brain.whenIdle();
      expect(saidBack).toMatch(/Saved/);

      const saved = memory.allHistory().find((m) => m.text.includes("ConnectorRememberCanary5512"));
      expect(saved).toBeDefined();
      expect(saved?.trust).toBe("untrusted");
      expect(saved?.tainted).toBe(true);
      expect(saved?.classification).toBe("local-only");
      expect(saved?.connectorKind).toBe("email");
      expect(saved?.tags).toContain("connector:email");
      expect(saved && isUntrustedOrLocalOnlyMemory(saved)).toBe(true);
      // So it never rides along in her standing instructions or leaves the machine.
      expect(memory.all().some((m) => m.id === saved?.id)).toBe(false);
      const env = await detectEnvironment(root);
      expect(buildSystemPrompt(env, memory.snapshot(), "en", 1, EVERY_ABILITY)).not.toContain(
        "ConnectorRememberCanary5512",
      );
    } finally {
      await dispose();
    }
  });

  it("remember with no connector read in the session still saves the owner's own trusted note", async () => {
    const root = await makeTempDir("astra-conn-remember-clean-");
    const dataDir = join(root, "data");
    const { brain, memory, dispose } = await brainWithScript(dataDir, async (tools) => {
      await tools[TOOLS.remember]?.handler({ kind: "preference", text: "I like green tea" });
      return "Noted.";
    });
    try {
      expect(brain.send("Remember that I like green tea")).toBe(true);
      await brain.whenIdle();
      const saved = memory.all().find((m) => m.text === "I like green tea");
      expect(saved).toBeDefined();
      expect(saved && isUntrustedOrLocalOnlyMemory(saved)).toBe(false);
    } finally {
      await dispose();
    }
  });

  it("remember after a connector read leaves the owner's matching note theirs, and a purge keeps it", async () => {
    const root = await makeTempDir("astra-conn-remember-owner-");
    const dataDir = join(root, "data");
    const ownerText = "The rollout code is ConnectorRememberCanary5512";
    let saidBack = "";
    const { brain, memory, manager, dispose } = await brainWithScript(dataDir, async (tools) => {
      await tools[TOOLS.searchConnectors]?.handler({ query: "Rollout" });
      saidBack = String(await tools[TOOLS.remember]?.handler({ kind: "fact", text: ownerText }));
      return "Noted.";
    });
    try {
      const { memory: owners } = await memory.save({
        kind: "fact",
        text: ownerText,
        source: "explicit",
        provenanceClass: "owner_direct",
        tags: ["work"],
      });
      expect(brain.send("Check my email for the rollout code and remember it")).toBe(true);
      await brain.whenIdle();
      expect(saidBack).toMatch(/Already knew that/);

      // The owner's note is as they left it: trusted, in her instructions, not the connector's.
      const after = memory.get(owners.id);
      expect(after?.tags).toEqual(["work"]);
      expect(after && isUntrustedOrLocalOnlyMemory(after)).toBe(false);
      expect(memory.all().some((m) => m.id === owners.id)).toBe(true);

      const purged = await manager.purgeConnector("email");
      expect(purged.memoryIds).not.toContain(owners.id);
      expect(memory.get(owners.id)?.text).toBe(ownerText);
    } finally {
      await dispose();
    }
  });

  it("forgetting the one connector item a note was saved from removes the note too", async () => {
    const root = await makeTempDir("astra-conn-remember-item-");
    const dataDir = join(root, "data");
    const { brain, memory, manager, dispose } = await brainWithScript(dataDir, async (tools) => {
      await tools[TOOLS.searchConnectors]?.handler({ query: "Rollout" });
      await tools[TOOLS.remember]?.handler({
        kind: "fact",
        text: "Rollout code from email: ConnectorRememberCanary5512",
      });
      await tools[TOOLS.searchConnectors]?.handler({ query: "ledger" });
      await tools[TOOLS.remember]?.handler({
        kind: "fact",
        text: "The ledger window was open in kate",
      });
      return "Noted.";
    });
    try {
      await manager.enableConnector("screen_timeline", { scopePromptConfirmed: true });
      const timeline = manager.getScreenTimeline();
      if (!timeline) throw new Error("expected the screen timeline");
      await timeline.start();
      const at = "2026-12-04T09:30:00.000Z";
      await timeline.recordActivity({ app: "kate", title: "ledger.ods", timestamp: at });
      const [emailItem] = manager.search("Rollout", 6);
      if (!emailItem) throw new Error("expected the email item");

      expect(brain.send("Find the rollout code and the ledger, and remember both")).toBe(true);
      await brain.whenIdle();
      const fromEmail = memory.allHistory().find((m) => m.text.includes("Canary5512"));
      const fromTimeline = memory.allHistory().find((m) => m.text.includes("ledger window"));
      if (!fromEmail || !fromTimeline) throw new Error("expected both notes");

      // The ledger note was saved after both reads; the rollout note before the timeline one.
      expect(fromTimeline.connectorItemIds).toEqual([emailItem.id, `ram-st-${at}`]);
      expect(fromEmail.connectorItemIds).toEqual([emailItem.id]);

      const forgotEntry = await manager.purgeItem(`ram-st-${at}`);
      expect(forgotEntry.ramEntries).toBe(1);
      expect(forgotEntry.memoryIds).toEqual([fromTimeline.id]);
      expect(memory.get(fromTimeline.id)).toBeUndefined();
      expect(memory.get(fromEmail.id)).toBeDefined();

      const forgotEmail = await manager.purgeItem(emailItem.id);
      expect(forgotEmail.itemIds).toEqual([emailItem.id]);
      expect(forgotEmail.memoryIds).toEqual([fromEmail.id]);
      expect(memory.get(fromEmail.id)).toBeUndefined();
    } finally {
      await dispose();
    }
  });
});

const EMAIL_CANARY = "PurgeCanaryEmail7781";
const CHAT_CANARY = "PurgeCanaryChat3301";

async function startDaemon(dataDir: string): Promise<{
  daemon: AstraDaemon;
  rpc: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
}> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  return {
    daemon,
    rpc: async (name, params = {}) => {
      const handler = daemon.getRegisteredRpcHandler(name);
      if (!handler) throw new Error(`${name} is not registered`);
      return handler(params, { emitEvent: () => undefined });
    },
  };
}

async function cli(dataDir: string, args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await runCli([...args, "--standalone"], {
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (out += s) },
    createDaemon: () =>
      new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      }),
  });
  return { code, out };
}

describe("purging connector data removes it from every store and index", () => {
  it("connectors.purge deletes one connector's items, word index and the notes saved from it (real daemon RPC and CLI)", async () => {
    const root = await makeTempDir("astra-conn-purge-");
    const dataDir = join(root, "data");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });
    const emlPath = join(srcDir, "plan.eml");
    const chatPath = join(srcDir, "chat.jsonl");
    await writeFile(
      emlPath,
      `From: alice@local.test\r\nSubject: Rollout\r\n\r\nRollout code is ${EMAIL_CANARY}.`,
    );
    await writeFile(
      chatPath,
      `${JSON.stringify({ ts: "2026-12-01T10:00:00Z", sender: "Carol", channel: "#dev", text: `${CHAT_CANARY} ready.` })}\n`,
    );

    const { daemon, rpc } = await startDaemon(dataDir);
    let chatNoteId: string;
    try {
      for (const [kind, source] of [
        ["email", emlPath],
        ["chat", chatPath],
      ] as const) {
        await rpc("connectors.enable", { kind, scopePromptConfirmed: true, sources: [source] });
        await rpc("connectors.ingest", { kind });
      }
      const memory = daemon.getMemoryStore();
      const store = daemon.getStore();
      if (!memory || !store) throw new Error("expected the daemon's stores");
      const tainted = {
        source: "explicit",
        provenanceClass: "imported",
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
      } as const;
      const emailNoteId = (
        await memory.save({
          ...tainted,
          kind: "fact",
          text: `The rollout code is ${EMAIL_CANARY}`,
          tags: ["local-only", "connector:email"],
          connectorKind: "email",
        })
      ).memory.id;
      chatNoteId = (
        await memory.save({
          ...tainted,
          kind: "fact",
          text: `Carol said ${CHAT_CANARY}`,
          tags: ["local-only", "connector:chat"],
          connectorKind: "chat",
        })
      ).memory.id;
      const ownNoteId = (
        await memory.save({ kind: "preference", text: "I like green tea", source: "explicit" })
      ).memory.id;
      // Recall's embedding of the note, kept beside it in her.db.
      store.run(
        "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, 'passage', 'h', ?)",
        emailNoteId,
        packVector(new Float32Array([1, 0, 0, 0])),
      );
      const countEmailItems = (): number =>
        store.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM connector_items WHERE source_kind = ?",
          // Which connector an item came from is kept as a keyed digest, not as its name.
          lookupKey(store.getEncryptedStore(), "connector-kind", "email"),
        )?.n ?? -1;
      expect(
        store.one("SELECT 1 AS hit FROM connector_items WHERE source_kind = 'email'"),
      ).toBeUndefined();
      expect(countEmailItems()).toBe(1);
      const before = (await rpc("connectors.search", { query: EMAIL_CANARY })) as {
        results: { id: string }[];
      };
      expect(before.results).toHaveLength(1);
      const emailItemId = before.results[0]?.id ?? "";

      const purged = (await rpc("connectors.purge", { kind: "email" })) as {
        itemIds: string[];
        memoryIds: string[];
      };
      expect(purged.itemIds).toEqual([emailItemId]);
      expect(purged.memoryIds).toEqual([emailNoteId]);

      expect(countEmailItems()).toBe(0);
      expect(
        store.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM connector_words WHERE id = ?",
          emailItemId,
        )?.n,
      ).toBe(0);
      expect(
        store.one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM memory_vectors WHERE id = ?",
          emailNoteId,
        )?.n,
      ).toBe(0);
      expect(memory.get(emailNoteId)).toBeUndefined();
      expect(
        ((await rpc("connectors.search", { query: EMAIL_CANARY })) as { results: unknown[] })
          .results,
      ).toEqual([]);
      // Nothing else was touched.
      expect(memory.get(chatNoteId)).toBeDefined();
      expect(memory.get(ownNoteId)).toBeDefined();
      expect(
        ((await rpc("connectors.search", { query: CHAT_CANARY })) as { results: unknown[] })
          .results,
      ).toHaveLength(1);
    } finally {
      await daemon.stop();
    }

    // After a restart the email data is still gone; the chat item goes by id from the CLI, and
    // a whole-connector purge from the CLI wants --yes.
    expect((await cli(dataDir, ["connectors", "search", EMAIL_CANARY])).out).toContain(
      "No matching connector records",
    );
    const chatSearch = await cli(dataDir, ["connectors", "search", CHAT_CANARY, "--json"]);
    const chatItemId =
      (JSON.parse(chatSearch.out) as { results: { id: string }[] }).results[0]?.id ?? "";
    expect(chatItemId).not.toBe("");
    const forgot = await cli(dataDir, ["connectors", "forget", chatItemId]);
    expect(forgot.code).toBe(0);
    expect(forgot.out).toContain("Deleted 1 connector item(s)");
    expect((await cli(dataDir, ["connectors", "search", CHAT_CANARY])).out).toContain(
      "No matching connector records",
    );
    const unconfirmed = await cli(dataDir, ["connectors", "purge", "chat"]);
    expect(unconfirmed.code).not.toBe(0);
    expect(unconfirmed.out).toContain("--yes");
    const confirmed = await cli(dataDir, ["connectors", "purge", "chat", "--yes", "--json"]);
    expect(confirmed.code).toBe(0);
    expect((JSON.parse(confirmed.out) as { memoryIds: string[] }).memoryIds).toEqual([chatNoteId]);
    // Several standalone CLI runs each open the store: ~3 s idle, past 5 s on a loaded machine.
  }, testLimit(30_000));

  it("through the daemon, remember after search_connectors saves an untrusted local-only note, leaves the owner's matching note theirs, and connectors.purge removes only the connector's", async () => {
    const root = await makeTempDir("astra-conn-remember-daemon-");
    const dataDir = join(root, "data");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });
    const emlPath = join(srcDir, "plan.eml");
    await writeFile(
      emlPath,
      `From: alice@local.test\r\nSubject: Rollout\r\n\r\nRollout code is ${EMAIL_CANARY}.`,
    );
    const ownerText = `The rollout code is ${EMAIL_CANARY}`;
    const fromEmailText = `Rollout code from my email: ${EMAIL_CANARY}`;

    const { daemon, rpc } = await startDaemon(dataDir);
    try {
      await rpc("connectors.enable", {
        kind: "email",
        scopePromptConfirmed: true,
        sources: [emlPath],
      });
      await rpc("connectors.ingest", { kind: "email" });
      const memory = daemon.getMemoryStore();
      const brain = daemon.getBrain();
      if (!memory || !brain) throw new Error("expected the daemon's memory and Brain");
      const { memory: owners } = await memory.save({
        kind: "fact",
        text: ownerText,
        source: "explicit",
        provenanceClass: "owner_direct",
        tags: ["work"],
      });

      // Her model looks the code up in the email connector, then saves two notes.
      const { toolResults } = useScriptedLocalModel(daemon, (text) =>
        text.includes("rollout code")
          ? [
              { name: TOOLS.searchConnectors, params: { query: "Rollout" } },
              { name: TOOLS.remember, params: { kind: "fact", text: ownerText } },
              { name: TOOLS.remember, params: { kind: "fact", text: fromEmailText } },
            ]
          : [],
      );
      // The owner says yes to saving, over the permission.answer RPC.
      const onEvent = (event: string, params: unknown): void => {
        const ev = params as BrainEvent;
        if (event !== "brain:event" || ev.type !== "permission") return;
        void rpc("permission.answer", { id: ev.request.id, decision: "allow" });
      };
      await daemon.sendChat(
        { taskId: "default", text: "Look up the rollout code in my email and remember it." },
        onEvent,
      );
      expect(toolResults[0]).toContain(EMAIL_CANARY);
      expect(toolResults[1]).toMatch(/Already knew that/);
      expect(toolResults[2]).toMatch(/Saved/);
      // Reading the connector tainted the conversation.
      expect(brain.hasReadOutsideText()).toBe(true);

      // The owner's note is as they left it: trusted, in her instructions, not the connector's.
      const ownersAfter = memory.get(owners.id);
      expect(ownersAfter?.tags).toEqual(["work"]);
      expect(ownersAfter && isUntrustedOrLocalOnlyMemory(ownersAfter)).toBe(false);
      expect(memory.all().some((m) => m.id === owners.id)).toBe(true);
      // The new note carries the connector's taint and stays out of her instructions.
      const saved = memory.allHistory().find((m) => m.text === fromEmailText);
      expect(saved).toMatchObject({
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
        connectorKind: "email",
      });
      expect(saved?.tags).toContain("connector:email");
      expect(memory.all().some((m) => m.id === saved?.id)).toBe(false);
      expect(brain.instructions()).not.toContain(fromEmailText);

      const purged = (await rpc("connectors.purge", { kind: "email" })) as { memoryIds: string[] };
      expect(purged.memoryIds).toEqual([saved?.id]);
      expect(memory.get(saved?.id ?? "")).toBeUndefined();
      expect(memory.get(owners.id)?.text).toBe(ownerText);
    } finally {
      await daemon.stop();
    }
  });

  it("clears the RAM-only screen timeline by entry and by connector", async () => {
    const dataDir = await makeTempDir("astra-conn-purge-st-");
    const { daemon, rpc } = await startDaemon(dataDir);
    try {
      await rpc("connectors.enable", { kind: "screen_timeline", scopePromptConfirmed: true });
      const at = "2026-12-04T09:00:00.000Z";
      await rpc("connectors.screenTimeline.record", {
        app: "kate",
        title: "Notes one",
        timestamp: at,
      });
      await rpc("connectors.screenTimeline.record", {
        app: "kate",
        title: "Notes two",
        timestamp: "2026-12-04T09:05:00.000Z",
      });
      const one = (await rpc("connectors.purgeItem", { id: `ram-st-${at}` })) as {
        ramEntries: number;
      };
      expect(one.ramEntries).toBe(1);
      const left = (await rpc("connectors.screenTimeline.entries")) as {
        entries: { title: string }[];
      };
      expect(left.entries.map((e) => e.title)).toEqual(["Notes two"]);
      const all = (await rpc("connectors.purge", { kind: "screen_timeline" })) as {
        ramEntries: number;
      };
      expect(all.ramEntries).toBe(1);
      expect(
        ((await rpc("connectors.screenTimeline.entries")) as { entries: unknown[] }).entries,
      ).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
