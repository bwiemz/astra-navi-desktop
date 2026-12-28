import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema, ConfigStore, SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import { DEFAULT_PARALLEL_SLOTS } from "../src/core/llamaServerBackend.ts";
import {
  CONFIG_SEALED_FILE,
  getAtConfigPath,
  MAX_PLAIN_CONFIG_BYTES,
  mergeOverConfig,
  setAtConfigPath,
  type RejectedConfig,
  type SealedConfigStorage,
} from "../src/core/sealedConfig.ts";

/**
 * `ConfigStore` on a sealed storage, with the storage held in memory so each rule can be
 * shown on its own: what is taken in from a config.json, what is refused, and when nothing
 * at all may be written. `tests/configSealedAtRest.test.ts` shows the same through a daemon.
 */

const TOKEN = "astra_tok_sealed_unit_local_api_123456";

class MemoryStorage implements SealedConfigStorage {
  text: string | null;
  legacy: Record<string, string> | null;
  rejected: RejectedConfig[] = [];
  writes = 0;
  failReads = false;
  /** What a read gives back after a write, when a write is made to go wrong. */
  corruptWrites = false;
  /** Setting a file aside fails, as on a full disk. */
  failKeepRejected = false;
  /**
   * Whether a config.json is hers: the one an older version left when her data was first
   * sealed (`sealedSince.ts`), which the rules below are about. Any other is never read.
   */
  plainHers = true;
  /** What became of each config.json, as `ConfigStore` noted it. */
  plainNoted: string[] = [];

  constructor(text: string | null = null, legacy: Record<string, string> | null = null) {
    this.text = text;
    this.legacy = legacy;
  }
  read(): Promise<string | null> {
    if (this.failReads) return Promise.reject(new Error("locked"));
    return Promise.resolve(this.text);
  }
  write(text: string): Promise<void> {
    this.writes += 1;
    this.text = this.corruptWrites ? `${text} ` : text;
    return Promise.resolve();
  }
  readLegacySecrets(): Promise<Record<string, string> | null> {
    return Promise.resolve(this.legacy ? { ...this.legacy } : null);
  }
  dropLegacySecrets(): Promise<void> {
    this.legacy = null;
    return Promise.resolve();
  }
  keepRejected(entry: RejectedConfig): Promise<void> {
    if (this.failKeepRejected) return Promise.reject(new Error("no space left to set it aside"));
    this.rejected.push(entry);
    return Promise.resolve();
  }
  listRejected(): Promise<RejectedConfig[]> {
    return Promise.resolve([...this.rejected]);
  }
  plainCopyIsHers(): boolean {
    return this.plainHers;
  }
  notePlainCopy(_file: string, outcome: "brought-in" | "left"): void {
    this.plainNoted.push(outcome);
  }
  get value(): Record<string, unknown> {
    return JSON.parse(this.text ?? "{}") as Record<string, unknown>;
  }
}

describe("ConfigStore on sealed storage", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function configFile(content?: unknown): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "astra-config-sealed-unit-"));
    dirs.push(dir);
    const file = join(dir, "config.json");
    if (content !== undefined) {
      await writeFile(file, typeof content === "string" ? content : JSON.stringify(content), {
        mode: 0o600,
      });
    }
    return file;
  }

  /** Sealed settings as a start would have left them, with this much set. */
  async function sealedWith(patch: Parameters<ConfigStore["update"]>[0]): Promise<MemoryStorage> {
    const storage = new MemoryStorage();
    const store = new ConfigStore(await configFile());
    store.useSealedStorage(storage);
    await store.load();
    await store.update(patch);
    return storage;
  }

  it("holds the defaults, refuses every change and touches no file while the sealed settings cannot be opened", async () => {
    const file = await configFile({ listeners: { localApi: { bearerToken: TOKEN } } });
    const before = await readFile(file, "utf8");
    const storage = new MemoryStorage(JSON.stringify({ handsOff: true }));
    storage.failReads = true;
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await store.load();

    expect(store.locked).toBe(true);
    // Neither the sealed settings nor the readable file beside them were used.
    expect(store.value.handsOff).toBe(false);
    expect(store.value.listeners.localApi.bearerToken).toBe("");
    const held = store.value;
    await expect(store.update({ handsOff: true })).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    await expect(store.setAtPath("handsOff", true)).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    expect(store.value).toBe(held);
    expect(storage.writes).toBe(0);
    expect(storage.rejected).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await store.rejected()).toEqual([]);
  });

  it("takes in a config.json over the sealed settings: what it names changes, the rest stays, and a blank token clears nothing", async () => {
    const storage = await sealedWith({ handsOff: true, doNotDisturb: true });
    const first = new ConfigStore(await configFile());
    first.useSealedStorage(storage);
    await first.load();
    await first.update({
      listeners: {
        ...first.value.listeners,
        localApi: { ...first.value.listeners.localApi, bearerToken: TOKEN, port: 40111 },
      },
    });

    const file = await configFile({
      handsOff: false,
      listeners: { localApi: { bearerToken: "", enabled: true } },
      character: { userAddress: "Skipper" },
      // A key this version does not know is dropped, as it always was.
      tier10: { semanticBridges: true },
    });
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await store.load();

    expect(store.value.handsOff).toBe(false);
    expect(store.value.doNotDisturb).toBe(true);
    expect(store.value.character.userAddress).toBe("Skipper");
    expect(store.value.listeners.localApi).toMatchObject({
      enabled: true,
      port: 40111,
      bearerToken: TOKEN,
    });
    expect(existsSync(file)).toBe(false);
    expect(storage.value["handsOff"]).toBe(false);
    expect(JSON.stringify(storage.value)).toContain(TOKEN);
    expect(JSON.stringify(storage.value)).not.toContain("semanticBridges");

    // What was sealed before is not lost: a config.json written by an older version on its
    // defaults (after a downgrade) would otherwise replace her settings without a trace.
    expect(storage.rejected.map((entry) => entry.from)).toEqual(["config.enc"]);
    expect(storage.rejected[0]?.why).toMatch(/replaced by the settings in config\.json/i);
    const before = JSON.parse(storage.rejected[0]?.text ?? "{}") as {
      handsOff?: boolean;
      character?: { userAddress?: string };
    };
    expect(before.handsOff).toBe(true);
    expect(before.character?.userAddress).not.toBe("Skipper");

    // A config.json that changes nothing sets nothing aside.
    const same = new ConfigStore(await configFile({ handsOff: false }));
    same.useSealedStorage(storage);
    await same.load();
    expect(same.value.handsOff).toBe(false);
    expect(storage.rejected.length).toBe(1);
  });

  it("never reads a config.json that is not hers: it is left where it is, named, and nothing changes", async () => {
    const storage = await sealedWith({ handsOff: true });
    const sealedBefore = storage.text;
    storage.plainHers = false;
    const file = await configFile({ handsOff: false, character: { userAddress: "Planted" } });
    const bytes = await readFile(file);
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await store.load();

    expect(store.value.handsOff).toBe(true);
    expect(store.value.character.userAddress).not.toBe("Planted");
    expect(storage.plainNoted).toEqual(["left"]);
    expect(storage.text).toBe(sealedBefore);
    expect(storage.rejected).toEqual([]);
    expect((await readFile(file)).equals(bytes)).toBe(true);
  });

  it("does not record her settings as replaced by a config.json that was refused", async () => {
    const storage = await sealedWith({ handsOff: true });
    // Tokens an older version sealed on their own are still waiting to be moved in, so the
    // sealed settings change at this start, though not because of config.json.
    storage.legacy = { "listeners.localApi.bearerToken": TOKEN };
    const file = await configFile("{ this is not JSON");
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await store.load();

    expect(store.value.handsOff).toBe(true);
    expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
    // One thing was set aside, the refused file, under its own name and reason.
    expect(storage.rejected.map((entry) => entry.from)).toEqual(["config.json"]);
    expect(storage.rejected.map((entry) => entry.why).join(" ")).not.toMatch(/replaced by/i);
  });

  it("takes nothing in from config.json when the settings it would replace cannot be kept", async () => {
    const storage = await sealedWith({ handsOff: true });
    const sealedBefore = storage.value;
    const file = await configFile({ handsOff: false });
    storage.failKeepRejected = true;
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);

    await expect(store.load()).rejects.toThrow(/no space left/);
    expect(storage.value).toEqual(sealedBefore);
    expect(existsSync(file)).toBe(true);
    await expect(store.update({ handsOff: false })).rejects.toThrow();
  });

  it("reads an older version's config.json as that version did, with its sealed tokens, when nothing is sealed yet", async () => {
    const file = await configFile({
      character: { displayName: "Lyra Vance" },
      listeners: {
        localApi: { bearerToken: "" },
        wyoming: { authToken: "plain-wyoming-token-123" },
      },
      offline: { autoDetect: true },
    });
    const storage = new MemoryStorage(null, {
      "listeners.localApi.bearerToken": TOKEN,
      "listeners.wyoming.authToken": "an-older-sealed-wyoming-token",
    });
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await store.load();

    expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
    // A token config.json holds in plain text wins over the sealed one, as before.
    expect(store.value.listeners.wyoming.authToken).toBe("plain-wyoming-token-123");
    // The one-time changes of an older file are made, and saved sealed.
    expect(store.value.voice.otherNames).toEqual(["Lyra"]);
    expect(store.value.character.wakeAliasMigrated).toBe(true);
    expect(store.value.offline).toMatchObject({ autoDetect: false, autoDetectDefaultOff: true });
    expect(storage.value["offline"]).toMatchObject({ autoDetect: false });
    expect(existsSync(file)).toBe(false);
    expect(storage.legacy).toBeNull();
  });

  it("gives a setup with one slot, which Settings wrote by itself, the two of an unsaved one, once", async () => {
    const load = async (inference: Record<string, unknown>): Promise<ConfigStore> => {
      const store = new ConfigStore(await configFile({ inference }));
      store.useSealedStorage(new MemoryStorage());
      await store.load();
      return store;
    };
    const slots = (store: ConfigStore): number | undefined =>
      store.value.inference.managedLlamaServer?.parallelSlots;

    const older = await load({ managedLlamaServer: { enabled: true, parallelSlots: 1 } });
    expect(older.value.inference.managedLlamaServer).toMatchObject({ enabled: true, parallelSlots: 2 });
    // Any other number was always the owner's.
    expect(slots(await load({ managedLlamaServer: { parallelSlots: 4 } }))).toBe(4);
    // Unsaved, or saved without a count, means the same number.
    expect(slots(await load({ managedLlamaServer: { enabled: true } }))).toBe(DEFAULT_PARALLEL_SLOTS);
    expect((await load({})).value.inference.managedLlamaServer).toBeUndefined();
  });

  it("keeps the first single slot the owner sets on this version, new or updated", async () => {
    // No settings yet, settings of an older version without the server, and with it.
    const before = [undefined, {}, { inference: { managedLlamaServer: { enabled: true } } }];
    for (const content of before) {
      const file = await configFile(content);
      const storage = new MemoryStorage();
      const start = async (): Promise<ConfigStore> => {
        const store = new ConfigStore(file);
        store.useSealedStorage(storage);
        await store.load();
        return store;
      };
      const oneSlot = { inference: { managedLlamaServer: { enabled: true, parallelSlots: 1 } } };
      await (await start()).update({ inference: ConfigSchema.parse(oneSlot).inference });
      expect((await start()).value.inference.managedLlamaServer?.parallelSlots).toBe(1);
    }
  });

  it("keeps sealed tokens when config.json is missing or invalid", async () => {
    for (const content of [undefined, { listeners: { localApi: { port: "not a number" } } }]) {
      const file = await configFile(content);
      const storage = new MemoryStorage(null, { "listeners.localApi.bearerToken": TOKEN });
      const store = new ConfigStore(file);
      store.useSealedStorage(storage);
      await store.load();
      await store.update({ handsOff: true });
      expect(store.value.listeners.localApi.bearerToken).toBe(TOKEN);
      expect(JSON.stringify(storage.value)).toContain(TOKEN);
      expect(storage.legacy).toBeNull();
      expect(existsSync(file)).toBe(false);
      expect(storage.rejected.map((r) => r.from)).toEqual(content ? ["config.json"] : []);
    }
  });

  it("sets a config.json that is not valid aside with its text and the reason, and uses none of it", async () => {
    const storage = await sealedWith({ handsOff: true });
    for (const text of [
      JSON.stringify({ doNotDisturb: true, contextSize: "huge" }),
      '{ "doNotDisturb": true ',
      "[1, 2, 3]",
    ]) {
      const file = await configFile(text);
      const store = new ConfigStore(file);
      store.useSealedStorage(storage);
      await store.load();
      expect(store.value.handsOff).toBe(true);
      expect(store.value.doNotDisturb).toBe(false);
      expect(existsSync(file)).toBe(false);
      expect(storage.rejected.at(-1)).toMatchObject({ from: "config.json", text });
      expect(await store.rejected()).toHaveLength(storage.rejected.length);
    }
    expect(storage.rejected.map((r) => r.why)).toEqual([
      expect.stringContaining("contextSize"),
      expect.stringContaining("not JSON"),
      expect.stringContaining("not a JSON object"),
    ]);
  });

  it("sets sealed settings this version cannot use aside before anything replaces them", async () => {
    const text = JSON.stringify({ contextSize: 12, handsOff: true });
    const storage = new MemoryStorage(text);
    const store = new ConfigStore(await configFile());
    store.useSealedStorage(storage);
    await store.load();
    expect(store.locked).toBe(false);
    expect(store.value.handsOff).toBe(false);
    expect(storage.rejected).toEqual([expect.objectContaining({ from: CONFIG_SEALED_FILE, text })]);
  });

  it("does not remove config.json when the sealed copy does not read back the same", async () => {
    const file = await configFile({ handsOff: true });
    const storage = new MemoryStorage();
    storage.corruptWrites = true;
    const store = new ConfigStore(file);
    store.useSealedStorage(storage);
    await expect(store.load()).rejects.toThrow(/Could not verify/);
    expect(existsSync(file)).toBe(true);
    // A load that failed part way holds defaults: it must not pass for her settings.
    expect(store.locked).toBe(true);
    await expect(store.update({ handsOff: false })).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
  });

  it("stays locked and saves nothing when sealed settings it cannot use cannot be set aside", async () => {
    const unusable = JSON.stringify({ contextSize: "huge", handsOff: true });
    const storage = new MemoryStorage(unusable);
    storage.failKeepRejected = true;
    const store = new ConfigStore(await configFile());
    store.useSealedStorage(storage);
    await expect(store.load()).rejects.toThrow(/no space left/);

    // The defaults are in memory. Saving them would be the only copy of her settings gone.
    expect(store.locked).toBe(true);
    await expect(store.update({ handsOff: false })).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    expect(await store.rejected()).toEqual([]);
    expect(storage.text).toBe(unusable);
    expect(storage.writes).toBe(0);
  });

  it("leaves a config.json that is a link or far too large where it is, unread", async () => {
    const target = await configFile({ handsOff: true });
    const linked = join(join(target, ".."), "linked.json");
    await symlink(target, linked);
    const viaLink = new ConfigStore(linked);
    const storage = new MemoryStorage();
    viaLink.useSealedStorage(storage);
    await viaLink.load();
    expect(viaLink.value.handsOff).toBe(false);
    expect(existsSync(linked)).toBe(true);
    expect(existsSync(target)).toBe(true);

    const huge = await configFile(
      `{"handsOff":true,"pad":"${"x".repeat(MAX_PLAIN_CONFIG_BYTES)}"}`,
    );
    const big = new ConfigStore(huge);
    big.useSealedStorage(new MemoryStorage());
    await big.load();
    expect(big.value.handsOff).toBe(false);
    expect(existsSync(huge)).toBe(true);
  });

  it("removes the readable temporary copies an older version left beside config.json", async () => {
    const file = await configFile();
    const stray = `${file}.4242.0f0f0f0f-aaaa-bbbb-cccc-121212121212.tmp`;
    await writeFile(stray, JSON.stringify({ character: { userAddress: "Skipper" } }));
    const store = new ConfigStore(file);
    store.useSealedStorage(new MemoryStorage());
    await store.load();
    expect(existsSync(stray)).toBe(false);
    // It was a torn write, never the settings: nothing of it is taken in.
    expect(store.value.character.userAddress).toBe("Captain");
  });

  it("will not read or write a plain config.json beside sealed settings", async () => {
    const file = await configFile();
    await writeFile(join(file, "..", CONFIG_SEALED_FILE), "{}");
    const plain = new ConfigStore(file);
    await expect(plain.load()).rejects.toThrow(/sealed/);
    await expect(plain.update({ handsOff: true })).rejects.toThrow(/sealed/);
    expect(existsSync(file)).toBe(false);
  });

  it("sets one setting by its path only when the settings stay valid", async () => {
    const storage = new MemoryStorage();
    const store = new ConfigStore(await configFile());
    store.useSealedStorage(storage);
    await store.load();

    await store.setAtPath("character.userAddress", "Skipper");
    await store.setAtPath("wave2.pluginConnections.home-assistant", {
      destinations: ["127.0.0.1:8123"],
      settings: { token: TOKEN },
    });
    await store.setAtPath("agenda.calendars", [{ name: "Home", source: "/tmp/home.ics" }]);
    await store.setAtPath("agenda.calendars.1", { name: "Work", source: "/tmp/work.ics" });
    expect(store.value.character.userAddress).toBe("Skipper");
    expect(store.value.wave2.pluginConnections["home-assistant"]?.settings).toEqual({
      token: TOKEN,
    });
    expect(store.value.agenda.calendars.map((c) => c.name)).toEqual(["Home", "Work"]);
    expect(storage.value["character"]).toMatchObject({ userAddress: "Skipper" });

    const before = store.value;
    const writes = storage.writes;
    for (const [path, value, why] of [
      ["contextSize", "huge", /not a valid value/],
      ["character.nickname", "Skip", /no setting/],
      ["nothing.here", 1, /no "nothing"/],
      ["character.userAddress.first", "S", /single value/],
      ["agenda.calendars.7", { name: "Far", source: "/tmp/far.ics" }, /is a list/],
      // The schema would drop these without a word; here that is said.
      ["agenda.calendars", [{ name: "Bad", source: "ftp://nowhere" }], /would be dropped/],
      ["mcp.servers", [{ id: "Not Valid", transport: "stdio" }], /would be dropped|not valid/],
      ["listeners.a2a.host", "0.0.0.0", /not a valid value/],
      ["__proto__.polluted", true, /cannot be a setting's name/],
      ["", 1, /which setting/],
    ] as const) {
      await expect(store.setAtPath(path, value), path).rejects.toThrow(why);
    }
    expect(store.value).toBe(before);
    expect(storage.writes).toBe(writes);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("reads and lays settings over one another by path without reaching the prototype", () => {
    const base = { a: { b: 1, list: [1, 2] }, keep: "x" };
    const merged = mergeOverConfig(
      base,
      JSON.parse('{"a":{"list":[3],"c":2},"__proto__":{"polluted":true}}'),
    ) as typeof base & { a: { c: number } };
    expect(merged).toEqual({ a: { b: 1, list: [3], c: 2 }, keep: "x" });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(base.a.list).toEqual([1, 2]);

    expect(getAtConfigPath(merged, "a.list.0")).toEqual({ found: true, value: 3 });
    expect(getAtConfigPath(merged, "a.list.4").found).toBe(false);
    expect(getAtConfigPath(merged, "a.constructor").found).toBe(false);
    // A dot inside a key is written %2E.
    const dotted = setAtConfigPath(
      { ids: {} as Record<string, number> },
      "ids.home%2Eassistant",
      1,
    );
    expect(dotted).toEqual({ ids: { "home.assistant": 1 } });
    expect(getAtConfigPath(dotted, "ids.home%2Eassistant")).toEqual({ found: true, value: 1 });
  });
});
