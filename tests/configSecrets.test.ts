import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { CONFIG_SECRETS_FILE, SealedConfigSecrets } from "../src/core/configSecrets.ts";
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
const INFERENCE = "SealedInferenceKey2233";
const BRAVE = "SealedBraveKey3344";
const KEY_PEM = "-----BEGIN PRIVATE KEY-----SealedPem5566";
const HEADER = "Bearer SealedHeader7788";
const ENV = "SealedEnv9900";
const PLUGIN_TOKEN = "SealedPluginToken1357";

function sealedConfig(dir: string, enc: EncryptedStore): ConfigStore {
  const store = new ConfigStore(join(dir, "config.json"));
  store.useSecretVault(new SealedConfigSecrets(enc));
  return store;
}

async function setEverySecret(store: ConfigStore): Promise<void> {
  const value = store.value;
  await store.update({
    providers: { ...value.providers, openai: { ...value.providers.openai, apiKey: OPENAI } },
    inference: { ...value.inference, apiKey: INFERENCE },
    search: { ...value.search, braveApiKey: BRAVE },
    listeners: { ...value.listeners, a2a: { ...value.listeners.a2a, keyPem: KEY_PEM } },
    mcp: {
      servers: [
        {
          id: "remote",
          transport: "http",
          enabled: false,
          url: "http://127.0.0.1:9/mcp",
          // A header name with a dot in it is still one name.
          headers: { Authorization: HEADER, "x.custom": HEADER },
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
    wave2: {
      ...value.wave2,
      pluginConnections: {
        "home-assistant": {
          destinations: ["127.0.0.1:8123"],
          settings: { token: PLUGIN_TOKEN, port: 8123, insecure: false },
        },
      },
    },
  });
}

describe("settings secrets sealed at rest (provider keys, MCP servers, plugin connections)", () => {
  it("keeps every secret out of config.json and gives each back on load", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    const onDisk = await readFile(join(dir, "config.json"), "utf8");
    for (const secret of [OPENAI, INFERENCE, BRAVE, KEY_PEM, HEADER, ENV, PLUGIN_TOKEN]) {
      expect(onDisk).not.toContain(secret);
    }
    // The names stay, so the settings keep their shape; a cleared Brave key reads as unset.
    expect(onDisk).toContain('"Authorization": ""');
    expect(onDisk).toContain('"TOKEN": ""');
    expect(onDisk).toContain('"braveApiKey": null');
    expect(onDisk).toContain('"port": 8123');
    expect(await readFile(join(dir, CONFIG_SECRETS_FILE), "utf8")).not.toContain(OPENAI);

    const loaded = await sealedConfig(dir, enc).load();
    expect(loaded.providers.openai.apiKey).toBe(OPENAI);
    expect(loaded.inference.apiKey).toBe(INFERENCE);
    expect(loaded.search.braveApiKey).toBe(BRAVE);
    expect(loaded.listeners.a2a.keyPem).toBe(KEY_PEM);
    expect(loaded.mcp.servers.find((s) => s.id === "remote")?.headers).toEqual({
      Authorization: HEADER,
      "x.custom": HEADER,
    });
    expect(loaded.mcp.servers.find((s) => s.id === "local")?.env).toEqual({ TOKEN: ENV });
    expect(loaded.wave2.pluginConnections["home-assistant"]?.settings).toEqual({
      token: PLUGIN_TOKEN,
      port: 8123,
      insecure: false,
    });
  });

  it("moves provider keys an older version wrote in the clear into the sealed file", async () => {
    const dir = await makeDir();
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ providers: { openai: { apiKey: OPENAI } }, search: { braveApiKey: BRAVE } }),
    );
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const loaded = await sealedConfig(dir, enc).load();
    expect(loaded.providers.openai.apiKey).toBe(OPENAI);
    expect(loaded.search.braveApiKey).toBe(BRAVE);

    const onDisk = await readFile(join(dir, "config.json"), "utf8");
    expect(onDisk).not.toContain(OPENAI);
    expect(onDisk).not.toContain(BRAVE);
    const again = await sealedConfig(dir, enc).load();
    expect(again.providers.openai.apiKey).toBe(OPENAI);
    expect(again.search.braveApiKey).toBe(BRAVE);
  });

  it("gives an MCP secret back only to a server config.json still has", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    const file = join(dir, "config.json");
    const edited = JSON.parse(await readFile(file, "utf8")) as { mcp: { servers: unknown[] } };
    edited.mcp.servers = edited.mcp.servers.filter(
      (server) => (server as { id: string }).id !== "remote",
    );
    await writeFile(file, JSON.stringify(edited));
    const loaded = await sealedConfig(dir, enc).load();
    expect(loaded.mcp.servers.map((s) => s.id)).toEqual(["local"]);
    expect(loaded.mcp.servers[0]?.env).toEqual({ TOKEN: ENV });
  });

  it("keeps no sealed file on a new install with no secret", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await store.update({ firstMetAt: new Date().toISOString() });
    // A new install must not be tied to its key before it holds anything sealed.
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
  });
});
