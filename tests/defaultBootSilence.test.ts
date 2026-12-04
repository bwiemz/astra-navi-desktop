import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { NetworkInterfacesProvider } from "../src/core/offlineCoordinator.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * A fresh daemon left running with its background timers live, as the app runs it, while
 * minutes pass: what it starts, writes, scans and sends on its own with the default settings.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

/** A wired network, so a connectivity probe would not be skipped for want of one. */
const WIRED_NETWORK: NetworkInterfacesProvider = () => ({
  eth0: [
    {
      address: "192.168.1.10",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "00:00:00:00:00:01",
      internal: false,
      cidr: "192.168.1.10/24",
    },
  ],
});

/** Lets minutes pass on the interval timers; other timers and I/O run for real. */
async function letMinutesPass(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    vi.advanceTimersByTime(60_000);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

/** A home folder holding OpenClaw and Hermes data the daemon must never read on its own. */
async function homeWithOtherAssistants(root: string): Promise<string> {
  const home = join(root, "home");
  const skill = join(home, ".openclaw", "skills", "canary-boot-skill");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: canary-boot-skill\ndescription: Should never be found\n---\nBody\n",
  );
  await writeFile(join(home, ".openclaw", "SOUL.md"), "You are CanaryBootSoul.\n");
  await writeFile(join(home, ".openclaw", "MEMORY.md"), "- CanaryBootMemory likes tea\n");
  await mkdir(join(home, ".hermes"), { recursive: true });
  await writeFile(join(home, ".hermes", "SOUL.md"), "You are CanaryBootHermes.\n");
  return home;
}

describe("a fresh daemon with its timers running", () => {
  it("sends nothing, starts no connector, dreaming pass, sync identity or /sync listener, and reads no OpenClaw or Hermes folder while ten minutes pass; turning dreaming on starts its pass", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-boot-silence-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const prevHome = process.env["HOME"];
    process.env["HOME"] = await homeWithOtherAssistants(root);
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      return Promise.resolve();
    });

    // Every way out is recorded and refused: the daemon's own fetch and the global one.
    const sent: string[] = [];
    const refuse = (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      sent.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("nothing may leave in this test"));
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(refuse);
    // Only the interval timers are simulated, so ten minutes pass without waiting for them.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      encryptionPassphrase: "boot-silence-passphrase",
      fetchImpl: refuse,
      networkInterfaces: WIRED_NETWORK,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`RPC ${method} is not registered`);
      return handler(params, { emitEvent: () => undefined });
    };

    await letMinutesPass(11);

    expect(sent).toEqual([]);
    const connectors = (await rpc("connectors.list")) as { kind: string; enabled: boolean }[];
    expect(connectors.length).toBeGreaterThan(0);
    expect(connectors.filter((c) => c.enabled).map((c) => c.kind)).toEqual([]);
    expect(daemon.getDreamingStatus()).toMatchObject({
      enabled: false,
      running: false,
      lastCheckedAt: null,
      lastReport: null,
    });
    expect(existsSync(join(dataDir, "sync-identity.enc"))).toBe(false);
    expect(daemon.getSyncStatus()).toMatchObject({
      initialized: false,
      nodeId: null,
      listenerEnabled: false,
      listenerRunning: false,
      listenerUrl: null,
    });
    expect(await daemon.listSkills()).toEqual([]);
    expect(daemon.getMemoryStore()?.all()).toEqual([]);
    expect(daemon.getConfigStore().value.character.source).toBe("default");
    expect(existsSync(join(dataDir, "import-staging"))).toBe(false);
    expect(daemon.getBrain()?.instructions()).not.toMatch(/CanaryBoot/);

    // Control: the same timers run a dreaming pass once the user turns dreaming on.
    await rpc("dreaming.setEnabled", { enabled: true });
    await letMinutesPass(10);
    for (let tries = 0; tries < 40 && daemon.getDreamingStatus().running; tries += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    expect(daemon.getDreamingStatus().lastCheckedAt).not.toBeNull();
    expect(sent).toEqual([]);
  }, 60_000);

  it("after a restart, keeps running the idle dreaming pass and the connectivity check the user turned on", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "astra-boot-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    // Turned on in an earlier session: saved in config.json, as Settings saves it.
    const saved = new ConfigStore(join(dataDir, "config.json"));
    await saved.load();
    await saved.update({
      tier10: { ...saved.value.tier10, nightlyHygiene: true },
      offline: { ...saved.value.offline, autoDetect: true },
      providers: {
        ...saved.value.providers,
        openai: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-test-boot-restart-0123456789",
        },
      },
    });

    const probes: string[] = [];
    const answer = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      probes.push(
        `${init?.method ?? "GET"} ${input instanceof Request ? input.url : String(input)}`,
      );
      return Promise.resolve(new Response(null, { status: 200 }));
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      encryptionPassphrase: "boot-restart-passphrase",
      fetchImpl: answer,
      networkInterfaces: WIRED_NETWORK,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    expect(daemon.getDreamingStatus().enabled).toBe(true);

    await letMinutesPass(11);
    for (let tries = 0; tries < 40 && daemon.getDreamingStatus().running; tries += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }

    expect(daemon.getDreamingStatus().lastCheckedAt).not.toBeNull();
    expect(probes).toContain("HEAD https://api.openai.com/v1");
  }, 60_000);
});
