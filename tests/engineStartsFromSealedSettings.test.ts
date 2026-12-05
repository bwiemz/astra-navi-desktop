import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * Her settings are sealed, so nothing can read them before the daemon has opened her data.
 * The app used to hand the daemon two of them (`leanMemory`, `yieldToGames`) read from a
 * settings store it had not loaded yet: the built-in defaults, whatever the user had chosen.
 * The daemon reads both itself, after it has loaded the settings.
 */

const PASSPHRASE = "engine-settings-passphrase";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface EngineStartOptions {
  lean?: boolean;
  gameOnCard?: () => Promise<string | null>;
}

/** What the engine was started with. It has no getter for these; the test reads the field. */
function engineOptions(daemon: AstraDaemon): EngineStartOptions {
  const engine = daemon.getEngine();
  if (!engine) throw new Error("the daemon has no engine");
  return (engine as unknown as { options: EngineStartOptions }).options;
}

/** A daemon built as the app builds it: handed a settings store that is not loaded yet. */
function appDaemon(dataDir: string): AstraDaemon {
  const config = new ConfigStore(join(dataDir, "config.json"));
  return new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(dataDir, "..", "workspace"),
    config,
    encryptionPassphrase: PASSPHRASE,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
}

describe("the engine starts with what her sealed settings say", () => {
  it("uses less graphics memory and keeps the card during games when the settings say so", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-engine-settings-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");

    const first = appDaemon(dataDir);
    await first.start();
    // The defaults: full memory use, and the card given back to games.
    expect(engineOptions(first).lean).toBe(false);
    expect(typeof engineOptions(first).gameOnCard).toBe("function");
    await first.getConfigStore().update({ leanMemory: true, yieldToGames: false });
    await first.stop();

    const second = appDaemon(dataDir);
    cleanups.push(() => second.stop());
    await second.start();
    expect(second.getConfigStore().value.leanMemory).toBe(true);
    expect(engineOptions(second).lean).toBe(true);
    expect(engineOptions(second).gameOnCard).toBeUndefined();
  }, 60_000);
});
