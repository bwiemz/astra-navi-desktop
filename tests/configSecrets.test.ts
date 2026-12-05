import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import {
  CONFIG_SECRETS_FILE,
  maskConfigSecrets,
  MASKED_SECRET,
  SealedConfigSecrets,
} from "../src/core/configSecrets.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { CONFIG_SEALED_FILE } from "../src/core/sealedConfig.ts";
import { SealedConfigFile } from "../src/core/sealedConfigFile.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";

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
const PLUGIN_ROOM = "SealedPluginRoom2468";
const SECRETS = [OPENAI, INFERENCE, BRAVE, KEY_PEM, HEADER, ENV, PLUGIN_TOKEN, PLUGIN_ROOM];

function sealedConfig(dir: string, enc: EncryptedStore): ConfigStore {
  const store = new ConfigStore(join(dir, "config.json"));
  store.useSealedStorage(new SealedConfigFile(enc));
  return store;
}

/** The names of the files in `dir` that hold any of `values` in readable form. */
async function filesHolding(dir: string, values: readonly string[]): Promise<string[]> {
  const holding: string[] = [];
  for (const name of readdirSync(dir)) {
    const bytes = await readFile(join(dir, name));
    if (values.some((value) => bytes.includes(Buffer.from(value)))) holding.push(name);
  }
  return holding;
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
          settings: { token: PLUGIN_TOKEN, rooms: [PLUGIN_ROOM], port: 8123, insecure: false },
        },
      },
    },
  });
}

describe("settings secrets sealed at rest (provider keys, MCP servers, plugin connections)", () => {
  it("keeps every secret out of every file and gives each back on load", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    expect(await filesHolding(dir, SECRETS)).toEqual([]);
    // One sealed document holds the settings: no config.json, and no separate tokens file.
    expect(existsSync(join(dir, CONFIG_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);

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
      rooms: [PLUGIN_ROOM],
      port: 8123,
      insecure: false,
    });
  });

  it("hides every secret in the settings as they are shown, and nothing else", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    const store = sealedConfig(dir, enc);
    await store.load();
    await setEverySecret(store);

    const shown = maskConfigSecrets(store.value);
    const text = JSON.stringify(shown);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(shown.providers.openai.apiKey).toBe(MASKED_SECRET);
    expect(shown.search.braveApiKey).toBe(MASKED_SECRET);
    expect(shown.listeners.a2a.keyPem).toBe(MASKED_SECRET);
    expect(shown.mcp.servers.find((s) => s.id === "remote")?.headers).toEqual({
      Authorization: MASKED_SECRET,
      "x.custom": MASKED_SECRET,
    });
    expect(shown.wave2.pluginConnections["home-assistant"]?.settings).toEqual({
      token: MASKED_SECRET,
      rooms: [MASKED_SECRET],
      port: 8123,
      insecure: false,
    });
    // A secret that is not set shows as not set, and the settings themselves are untouched.
    expect(shown.providers.anthropic.apiKey).toBe("");
    expect(shown.mcp.servers.find((s) => s.id === "remote")?.url).toBe("http://127.0.0.1:9/mcp");
    expect(store.value.providers.openai.apiKey).toBe(OPENAI);
  });

  it("hides a password written into a URL, a server's command line, or a plugin's PIN", () => {
    const config = ConfigSchema.parse({
      search: { searxngUrl: "http://me:SealedUrlPass11@127.0.0.1:9/search" },
      inference: { baseUrl: "http://127.0.0.1:9/v1?api_key=SealedQueryKey22&mode=fast" },
      mcp: {
        servers: [
          {
            id: "local",
            transport: "stdio",
            enabled: false,
            command: "/usr/bin/true",
            args: ["--api-key=SealedArgKey33", "--token", "SealedArgToken44", "--port", "8080"],
          },
        ],
      },
      wave2: {
        pluginConnections: {
          "home-assistant": {
            destinations: [],
            settings: { pin: 246813, port: 8123, feed: "https://bot:SealedUrlPass55@127.0.0.1/x" },
          },
        },
      },
    });
    const shown = maskConfigSecrets(config);
    const text = JSON.stringify(shown);
    for (const secret of ["SealedUrlPass11", "SealedQueryKey22", "SealedArgKey33"]) {
      expect(text).not.toContain(secret);
    }
    for (const secret of ["SealedArgToken44", "SealedUrlPass55", "246813"]) {
      expect(text).not.toContain(secret);
    }
    // What is not a secret still reads as it was set.
    expect(shown.search.searxngUrl).toBe(`http://${MASKED_SECRET}@127.0.0.1:9/search`);
    expect(shown.inference.baseUrl).toBe(
      `http://127.0.0.1:9/v1?api_key=${MASKED_SECRET}&mode=fast`,
    );
    expect(shown.mcp.servers[0]?.args).toEqual([
      `--api-key=${MASKED_SECRET}`,
      "--token",
      MASKED_SECRET,
      "--port",
      "8080",
    ]);
    expect(shown.wave2.pluginConnections["home-assistant"]?.settings).toEqual({
      pin: MASKED_SECRET,
      port: 8123,
      feed: MASKED_SECRET,
    });
    // The settings themselves are untouched.
    expect(config.search.searxngUrl).toBe("http://me:SealedUrlPass11@127.0.0.1:9/search");
    expect(config.mcp.servers[0]?.args?.[2]).toBe("SealedArgToken44");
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

    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(await filesHolding(dir, [OPENAI, BRAVE])).toEqual([]);
    const again = await sealedConfig(dir, enc).load();
    expect(again.providers.openai.apiKey).toBe(OPENAI);
    expect(again.search.braveApiKey).toBe(BRAVE);
  });

  it("gives an MCP secret back only to a server config.json still has", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "config-secrets-pass" });
    // The two files as an older version left them: tokens blanked in one, sealed in the other.
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        mcp: {
          servers: [
            {
              id: "local",
              transport: "stdio",
              enabled: false,
              command: "/usr/bin/true",
              env: { TOKEN: "" },
            },
          ],
        },
      }),
    );
    enc.writeEncryptedSync(
      CONFIG_SECRETS_FILE,
      JSON.stringify({
        version: 1,
        values: {
          "mcp.servers.@local.env.TOKEN": ENV,
          "mcp.servers.@remote.headers.Authorization": HEADER,
          "mcp.servers.@remote.headers.x%2Ecustom": HEADER,
          // Not a place a secret is kept: never written into the settings.
          "character.userAddress": "Mallory",
        },
      }),
    );
    expect(new SealedConfigSecrets(enc).read()).toEqual({
      "mcp.servers.@local.env.TOKEN": ENV,
      "mcp.servers.@remote.headers.Authorization": HEADER,
      "mcp.servers.@remote.headers.x%2Ecustom": HEADER,
    });
    // Noted as hers, as the first start after that version notes what it left (`sealedSince.ts`).
    noteRestoredPlainFiles(enc, [
      { name: "config.json", bytes: await readFile(join(dir, "config.json")) },
    ]);

    const loaded = await sealedConfig(dir, enc).load();
    expect(loaded.mcp.servers.map((s) => s.id)).toEqual(["local"]);
    expect(loaded.mcp.servers[0]?.env).toEqual({ TOKEN: ENV });
    expect(loaded.character.userAddress).toBe("Captain");
    // Both older files are gone; the token of the server that is no longer there went with them.
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
    expect(JSON.stringify(await sealedConfig(dir, enc).load())).not.toContain(HEADER);
  });
});
