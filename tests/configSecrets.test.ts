import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { CONFIG_SECRETS_FILE } from "../src/core/configSecrets.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";

const dirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-config-secrets-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const OPENAI = "sk-SealedOpenAiKey1122";
const BRAVE = "SealedBraveKey3344";
const KEY_PEM = "-----BEGIN PRIVATE KEY-----SealedPem5566";
const HEADER = "Bearer SealedHeader7788";
const ENV = "SealedEnv9900";

function sealedConfig(dir: string, enc: EncryptedStore): ConfigStore {
  const store = new ConfigStore(join(dir, "config.json"));
  store.useEncryptedStore(enc);
  return store;
}

async function setEverySecret(store: ConfigStore): Promise<void> {
  const value = store.value;
  await store.update({
    providers: { ...value.providers, openai: { ...value.providers.openai, apiKey: OPENAI } },
    search: { ...value.search, braveApiKey: BRAVE },
    listeners: { ...value.listeners, a2a: { ...value.listeners.a2a, keyPem: KEY_PEM } },
    mcp: {
      servers: [
        {
          id: "remote",
          transport: "http",
          enabled: false,
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: HEADER },
          requireOAuth: false,
          readOnlyAutoAllow: false,
        },
        {
          id: "local",
          transport: "stdio",
          enabled: false,
          command: "/usr/bin/true",
          env: { TOKEN: ENV },
          readOnlyAutoAllow: false,
        },
      ],
    },
  });
}

describe("settings secrets sealed at rest", () => {
  it("keeps every secret out of config.json and gives each back on load", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    const onDisk = await readFile(join(dir, "config.json"), "utf8");
    for (const secret of [OPENAI, BRAVE, KEY_PEM, HEADER, ENV]) {
      expect(onDisk).not.toContain(secret);
    }
    // The names stay, so the settings keep their shape.
    expect(onDisk).toContain('"Authorization": ""');
    expect(onDisk).toContain('"TOKEN": ""');
    const sealed = await readFile(join(dir, CONFIG_SECRETS_FILE), "utf8");
    expect(sealed).not.toContain(OPENAI);

    const again = sealedConfig(dir, enc);
    const loaded = await again.load();
    expect(loaded.providers.openai.apiKey).toBe(OPENAI);
    expect(loaded.search.braveApiKey).toBe(BRAVE);
    expect(loaded.listeners.a2a.keyPem).toBe(KEY_PEM);
    expect(loaded.mcp.servers.find((s) => s.id === "remote")?.headers).toEqual({
      Authorization: HEADER,
    });
    expect(loaded.mcp.servers.find((s) => s.id === "local")?.env).toEqual({ TOKEN: ENV });
  });

  it("moves keys an older version wrote in the clear into the sealed file, once", async () => {
    const dir = await makeDir();
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ providers: { openai: { apiKey: OPENAI } }, search: { braveApiKey: BRAVE } }),
    );
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    const loaded = await store.load();
    expect(loaded.providers.openai.apiKey).toBe(OPENAI);
    expect(loaded.search.braveApiKey).toBe(BRAVE);
    await store.update({});

    const onDisk = await readFile(join(dir, "config.json"), "utf8");
    expect(onDisk).not.toContain(OPENAI);
    expect(onDisk).not.toContain(BRAVE);
    const again = await sealedConfig(dir, enc).load();
    expect(again.providers.openai.apiKey).toBe(OPENAI);
    expect(again.search.braveApiKey).toBe(BRAVE);
  });

  it("lets a key typed into config.json by hand win over the sealed one", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    const file = join(dir, "config.json");
    const edited = JSON.parse(await readFile(file, "utf8")) as {
      providers: { openai: { apiKey: string } };
    };
    edited.providers.openai.apiKey = "sk-TypedByHand";
    await writeFile(file, JSON.stringify(edited));

    const again = sealedConfig(dir, enc);
    expect((await again.load()).providers.openai.apiKey).toBe("sk-TypedByHand");
    await again.update({});
    expect(await readFile(file, "utf8")).not.toContain("sk-TypedByHand");
    expect((await sealedConfig(dir, enc).load()).providers.openai.apiKey).toBe("sk-TypedByHand");
  });

  it("keeps no sealed file while there is no secret, and drops a cleared one", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await store.update({ firstMetAt: new Date().toISOString() });
    // A new install must not be tied to its key before it holds anything sealed.
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);

    const value = store.value;
    await store.update({
      providers: { ...value.providers, openai: { ...value.providers.openai, apiKey: OPENAI } },
    });
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(true);
    await store.update({
      providers: { ...value.providers, openai: { ...value.providers.openai, apiKey: "" } },
    });
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
    expect((await sealedConfig(dir, enc).load()).providers.openai.apiKey).toBe("");
  });

  it("keeps an unreadable secrets file aside instead of overwriting or deleting it", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);
    const damaged = "{ not a sealed envelope";
    await writeFile(join(dir, CONFIG_SECRETS_FILE), damaged);

    const again = sealedConfig(dir, enc);
    expect((await again.load()).providers.openai.apiKey).toBe("");
    // A settings change (the daemon makes one on every start) must not destroy it.
    await again.update({ firstMetAt: new Date().toISOString() });
    const kept = readdirSync(dir).filter((name) => name.startsWith("config-secrets.unreadable-"));
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, kept[0] ?? ""), "utf8")).toBe(damaged);
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
  });

  it("still writes secrets plainly when no EncryptedStore is given (developer scripts)", async () => {
    const dir = await makeDir();
    const store = new ConfigStore(join(dir, "config.json"));
    await store.load();
    await store.update({
      providers: {
        ...store.value.providers,
        openai: { ...store.value.providers.openai, apiKey: OPENAI },
      },
    });
    expect(await readFile(join(dir, "config.json"), "utf8")).toContain(OPENAI);
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
  });
});
