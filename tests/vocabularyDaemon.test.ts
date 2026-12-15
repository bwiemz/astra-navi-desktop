import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
import {
  createConfigRecoveryHandlers,
  type ConfigRecoveryHandlerDeps,
} from "../src/daemon/handlers/configRecoveryHandlers.ts";

const FORGED: VocabularyEntry = {
  id: "forged",
  term: "Forged",
  heardAs: ["forged heard"],
  addedBy: "settings",
  addedAt: "2000-01-01T00:00:00.000Z",
};

describe("the daemon calls that change the words she knows", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), "astra-vocab-daemon-"));
    dirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const broadcast = vi.fn();
    const deps = {
      config,
      configView: () => config.value,
      configGet: () => undefined,
      configSet: async (path: string, value: unknown) => {
        await config.setAtPath(path, value);
        return { path, value };
      },
      syncRoutingAndOfflineFromConfig: () => undefined,
      syncListenersFromConfig: () => Promise.resolve(),
      syncConnectorsFromConfig: () => Promise.resolve(),
      getBrain: () => null,
      getIpcServer: () => ({ broadcastEvent: broadcast }),
    } as unknown as ConfigRecoveryHandlerDeps;
    const handlers = createConfigRecoveryHandlers(deps).buildRpcHandlers();
    const call = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const handler = handlers[method];
      if (!handler) throw new Error(`no ${method}`);
      return Promise.resolve(handler(params, {} as DaemonRpcContext));
    };
    return { config, broadcast, call };
  }

  it("refuses config.set on voice.vocabulary", async () => {
    const { call, config } = await setup();
    await expect(call("config.set", { path: "voice.vocabulary", value: [FORGED] })).rejects.toThrow(
      "The words she knows are changed only from Settings.",
    );
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("keeps the stored list when config.patch carries a forged one", async () => {
    const { call, config } = await setup();
    const entry = (await call("vocabulary.add", {
      term: "NSL",
      heardAs: ["en es el"],
    })) as VocabularyEntry;
    await call("config.patch", {
      patch: { voice: { ...config.value.voice, speed: 1.1, vocabulary: [FORGED] } },
    });
    expect(config.value.voice.speed).toBe(1.1);
    expect(config.value.voice.vocabulary).toEqual([entry]);
  });

  it("refuses a stop word with its reason", async () => {
    const { call, config } = await setup();
    await expect(call("vocabulary.add", { term: "Halt", heardAs: ["stop"] })).rejects.toThrow(
      /stop words/,
    );
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("takes her name from the daemon's own config", async () => {
    const { call, config } = await setup();
    await config.update({ character: { ...config.value.character, displayName: "Kira" } });
    await expect(call("vocabulary.add", { term: "Foo", heardAs: ["hey kira"] })).rejects.toThrow(
      "That holds her name. Leave her name out.",
    );
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("with a default character, refuses her name as a heard-as form", async () => {
    const { call, config } = await setup();
    expect(config.value.character.displayName).toBe("");
    await expect(call("vocabulary.add", { term: "Hello", heardAs: ["astra"] })).rejects.toThrow(
      "That holds her name. Leave her name out.",
    );
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("refuses params of the wrong kind", async () => {
    const { call } = await setup();
    await expect(call("vocabulary.add", { term: 3, heardAs: ["a"] })).rejects.toThrow();
    await expect(call("vocabulary.add", { term: "A", heardAs: "a" })).rejects.toThrow();
    await expect(call("vocabulary.add", { term: "A", heardAs: [1] })).rejects.toThrow();
    await expect(call("vocabulary.add", { term: "A", heardAs: ["a"], sayAs: 4 })).rejects.toThrow();
    await expect(call("vocabulary.forget", { id: 4 })).rejects.toThrow();
  });

  it("adds a stamped entry and announces the change, then forgets it", async () => {
    const { call, config, broadcast } = await setup();
    const entry = (await call("vocabulary.add", {
      term: "NSL",
      heardAs: ["en es el"],
      sayAs: "N S L",
    })) as VocabularyEntry;
    expect(entry).toMatchObject({ term: "NSL", addedBy: "settings", sayAs: "N S L" });
    expect(config.value.voice.vocabulary).toEqual([entry]);
    expect(broadcast).toHaveBeenCalledWith("config:changed", { keys: ["voice"] });
    expect(await call("vocabulary.forget", { id: entry.id })).toEqual({ forgotten: true });
    expect(config.value.voice.vocabulary).toEqual([]);
    expect(await call("vocabulary.forget", { id: entry.id })).toEqual({ forgotten: false });
  });
});
