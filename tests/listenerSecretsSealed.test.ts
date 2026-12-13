import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { CONFIG_SECRETS_FILE } from "../src/core/configSecrets.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { CONFIG_SEALED_FILE } from "../src/core/sealedConfig.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { topLevelFilesHolding } from "./helpers/sealedConfig.ts";
import { testLimit } from "./helpers/testLimit.ts";

const API_TOKEN = generateListenerToken();
const MCP_TOKEN = generateListenerToken();
const A2A_TOKEN = "astra_tok_sealed_a2a_listener_12345678";
const WYOMING_TOKEN = generateListenerToken();
const ALL_TOKENS = [API_TOKEN, MCP_TOKEN, A2A_TOKEN, WYOMING_TOKEN];

describe("Listener tokens and the A2A TLS key are sealed, never left in plain text", () => {
  const dirs: string[] = [];
  const running: AstraDaemon[] = [];
  afterEach(async () => {
    while (running.length > 0) await running.pop()?.stop();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function boot(dir: string): Promise<AstraDaemon> {
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    running.push(daemon);
    return daemon;
  }

  async function stop(daemon: AstraDaemon): Promise<void> {
    await daemon.stop();
    running.splice(running.indexOf(daemon), 1);
  }

  async function expectNoPlaintextSecrets(dir: string): Promise<void> {
    // Her settings are sealed whole: the readable file and the older secrets file are gone.
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(existsSync(join(dir, CONFIG_SECRETS_FILE))).toBe(false);
    expect(existsSync(join(dir, CONFIG_SEALED_FILE))).toBe(true);
    for (const token of [...ALL_TOKENS, "PRIVATE KEY"]) {
      expect(topLevelFilesHolding(dir, token)).toEqual([]);
    }
    expect(existsSync(join(dir, "a2a", "key.pem"))).toBe(false);
  }

  it("migrates plain-text tokens and keys from an earlier version, and the listeners still authenticate across a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sealed-listeners-"));
    dirs.push(dir);
    const configTls = generateSelfSignedCertPem({
      commonName: "user-supplied-a2a",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    const legacyTls = generateSelfSignedCertPem({
      commonName: "legacy-a2a",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    // What an earlier version left behind: tokens and a TLS key in config.json, and the
    // generated A2A key as a plain-text file.
    await mkdir(join(dir, "a2a"), { recursive: true });
    await writeFile(join(dir, "a2a", "key.pem"), legacyTls.keyPem, { mode: 0o600 });
    await writeFile(join(dir, "a2a", "cert.pem"), legacyTls.certPem, { mode: 0o600 });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        listeners: {
          localApi: { enabled: true, host: "127.0.0.1", port: 0, bearerToken: API_TOKEN },
          mcpServer: { enabled: false, bearerToken: MCP_TOKEN },
          a2a: {
            enabled: true,
            host: "127.0.0.1",
            port: 0,
            bearerToken: A2A_TOKEN,
            certPem: configTls.certPem,
            keyPem: configTls.keyPem,
          },
          wyoming: { enabled: true, host: "127.0.0.1", port: 0, authToken: WYOMING_TOKEN },
        },
      }),
      { mode: 0o600 },
    );

    const first = await boot(dir);
    await expectNoPlaintextSecrets(dir);
    const listeners = first.getConfigStore().value.listeners;
    expect(listeners.localApi.bearerToken).toBe(API_TOKEN);
    expect(listeners.mcpServer.bearerToken).toBe(MCP_TOKEN);
    expect(listeners.a2a.bearerToken).toBe(A2A_TOKEN);
    expect(listeners.a2a.keyPem).toBeUndefined();
    expect(listeners.wyoming.authToken).toBe(WYOMING_TOKEN);
    // The user's TLS key was adopted into the sealed A2A identity.
    const card = first.getEcosystemHandle()?.a2aWiring?.card();
    expect(card?.tlsCertPem.trim()).toBe(configTls.certPem.trim());
    expect(first.getListenersStatus().a2a.running).toBe(true);

    const apiUrl = first.getListenersStatus().localApi.baseUrl;
    if (!apiUrl) throw new Error("Local API did not start");
    const authed = await fetch(`${apiUrl}/v1/memory`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    expect(authed.status).toBe(200);
    expect((await fetch(`${apiUrl}/v1/memory`)).status).toBe(401);
    await stop(first);

    // After a restart the sealed tokens are back in memory and still work.
    const second = await boot(dir);
    await expectNoPlaintextSecrets(dir);
    expect(second.getConfigStore().value.listeners.localApi.bearerToken).toBe(API_TOKEN);
    const apiUrl2 = second.getListenersStatus().localApi.baseUrl;
    if (!apiUrl2) throw new Error("Local API did not start after restart");
    const authed2 = await fetch(`${apiUrl2}/v1/memory`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    expect(authed2.status).toBe(200);
    const wyAddr = second.getEcosystemHandle()?.wyomingBridge?.address();
    if (!wyAddr) throw new Error("Wyoming did not start after restart");
    const satellite = new WyomingTcpClient(wyAddr.host, wyAddr.port, {
      authToken: WYOMING_TOKEN,
    });
    try {
      await satellite.connect();
      expect((await satellite.describe()).type).toBe("info");
    } finally {
      satellite.close();
    }
    expect(second.getEcosystemHandle()?.a2aWiring?.card().tlsCertPem.trim()).toBe(
      configTls.certPem.trim(),
    );

    // Clearing a token clears its sealed copy: it does not come back on the next start.
    const cfg = second.getConfigStore();
    await cfg.update({
      listeners: {
        ...cfg.value.listeners,
        localApi: { ...cfg.value.listeners.localApi, enabled: false, bearerToken: "" },
      },
    });
    await stop(second);
    const third = await boot(dir);
    expect(third.getConfigStore().value.listeners.localApi.bearerToken).toBe("");
    expect(third.getConfigStore().value.listeners.wyoming.authToken).toBe(WYOMING_TOKEN);
  }, 60_000);

  it("adopts a legacy plain-text A2A key once, seals it, and deletes the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sealed-a2a-legacy-"));
    dirs.push(dir);
    const legacyTls = generateSelfSignedCertPem({
      commonName: "legacy-a2a-only",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    await mkdir(join(dir, "a2a"), { recursive: true });
    await writeFile(join(dir, "a2a", "key.pem"), legacyTls.keyPem, { mode: 0o600 });
    await writeFile(join(dir, "a2a", "cert.pem"), legacyTls.certPem, { mode: 0o600 });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        listeners: {
          a2a: { enabled: true, host: "127.0.0.1", port: 0, bearerToken: A2A_TOKEN },
        },
      }),
      { mode: 0o600 },
    );
    const daemon = await boot(dir);
    expect(daemon.getListenersStatus().a2a.running).toBe(true);
    expect(daemon.getEcosystemHandle()?.a2aWiring?.card().tlsCertPem.trim()).toBe(
      legacyTls.certPem.trim(),
    );
    expect(existsSync(join(dir, "a2a"))).toBe(false);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    expect(topLevelFilesHolding(dir, A2A_TOKEN)).toEqual([]);
  }, testLimit(30_000));
});
