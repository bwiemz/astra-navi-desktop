import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { isUntrustedOrLocalOnlyMemory, MemoryStore } from "../src/core/memory.ts";
import { MemoryConnectorManager } from "../src/core/memoryConnectors/index.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";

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
      brain.interrupt();
      await brain.whenIdle();
      engine.dispose();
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
});
