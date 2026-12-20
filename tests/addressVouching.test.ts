import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import type { WebAccess } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import { formatAttachedPrompt, type DroppedAttachment } from "../src/shared/dropPrompt.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";

// Only his own words vouch for a web address. Text that rides along with them (what was under
// his pointer, what she was saying when he cut in, a dropped file's text) is outside text: an
// address in it is read only after he says yes to it, under the read-then-send rule.

const tempDirs: string[] = [];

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

const web: WebAccess = {
  search: async () => [],
  read: async (url) => ({ url, text: "A page.", shortened: false }),
};

/**
 * Sends `text` to a Brain whose model reads `url` with read_web_page, and returns the
 * questions that put to him. He says yes to each, as he would in the app.
 */
async function questionsForReading(text: string, url: string): Promise<PermissionRequest[]> {
  const root = await mkdtemp(join(tmpdir(), "astra-vouch-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  const store = new HerStore(join(dataDir, "her.db"));
  const memory = new MemoryStore(join(dataDir, "memory.json"), store);
  await memory.load();
  const policy = new ExclusionPolicy({ home: dataDir, dataDir });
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
      await opts.functions?.[TOOLS.readWebPage]?.handler({ url });
      const reply = "It is a page.";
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

  const asked: PermissionRequest[] = [];
  const brain: Brain = new Brain({
    config,
    memory,
    recall: new Recall(memory, offlineEmbedder, store, {}),
    web,
    environment: await detectEnvironment(dataDir),
    engine,
    historyFile: join(dataDir, "history.json"),
    exclusionPolicy: policy,
    canPromptOffMachineConsent: false,
    emit: (event) => {
      if (event.type !== "permission") return;
      asked.push(event.request);
      brain.answerPermission(event.request.id, "allow");
    },
  });
  try {
    expect(brain.send(text)).toBe(true);
    await brain.whenIdle();
  } finally {
    await brain.dispose();
    store.close();
  }
  return asked;
}

/** The questions about reading `url`, among those put to him. */
function about(asked: readonly PermissionRequest[], url: string): PermissionRequest[] {
  return asked.filter((request) => `${request.title}\n${request.detail}`.includes(url));
}

const cutIn = (heard: string): string =>
  `[Interrupted mid-sentence at word 9; user heard: "${heard}"]`;
const pointedAt = (body: string): string =>
  `<pointed_element untrusted="true" x="10" y="20">${body}</pointed_element>`;
const page = (body: string): DroppedAttachment => ({
  kind: "document",
  path: "/home/u/notes.txt",
  name: "notes.txt",
  inspectedText: body,
});

describe("only his own words vouch for a web address", () => {
  it("an address he typed is read without asking (the control)", async () => {
    const url = "https://typed.example/docs";
    const asked = await questionsForReading(`what does ${url} say?`, url);
    expect(about(asked, url)).toEqual([]);
  });

  it("a link under his pointer is asked about, even when he says read that", async () => {
    const url = "https://pointed.example/page";
    const asked = await questionsForReading(`read that\n${pointedAt(`Docs ${url}`)}`, url);
    expect(about(asked, url)).toHaveLength(1);
  });

  it("an address in what she was saying when he cut in is asked about", async () => {
    const url = "https://heard.example/next?q=from-a-page";
    const asked = await questionsForReading(
      `${cutIn(`the page says to look at ${url} for the rest`)}\nyes, read it`,
      url,
    );
    expect(about(asked, url)).toHaveLength(1);
  });

  it("an address in a dropped file's text is asked about", async () => {
    const url = "https://file.example/a";
    const asked = await questionsForReading(
      formatAttachedPrompt("read the link in this", [page(`See ${url} for details.`)]),
      url,
    );
    expect(about(asked, url)).toHaveLength(1);
  });

  it("an address he typed beside dropped files is read without asking", async () => {
    const url = "https://typed.example/b";
    const asked = await questionsForReading(
      formatAttachedPrompt(`compare this with ${url}`, [page("Nothing linked here.")]),
      url,
    );
    expect(about(asked, url)).toEqual([]);
  });

  it("an address he typed after cutting in is read without asking", async () => {
    const url = "https://typed.example/c";
    const asked = await questionsForReading(`${cutIn("I was saying")}\nno, read ${url}`, url);
    expect(about(asked, url)).toEqual([]);
  });
});
