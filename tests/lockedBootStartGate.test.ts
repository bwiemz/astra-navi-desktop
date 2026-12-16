import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  generateSkillEvolutionKeyPair,
  SKILL_EVOLUTION_LEDGER_SEALED_FILE,
  SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE,
  SkillEvolutionAdmissionController,
} from "../src/core/skillEvolution.ts";
import {
  DaemonIpcClient,
  DaemonIpcServer,
  type DaemonRpcContext,
} from "../src/daemon/ipcServer.ts";
import { StartGate } from "../src/daemon/startGate.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { CUSTOM_BRAIN_RPC_METHODS } from "../src/shared/customBrainIpc.ts";
import { ipcTokenFile, makeRig, type Rig } from "./helpers/zpDataDir.ts";

/**
 * A daemon that opened its socket locked is unlocked over that socket. While her start runs
 * after the unlock, her other calls must not reach stores that have not been read yet.
 */

const tempDirs: string[] = [];
const openDaemons: AstraDaemon[] = [];
const openClients: DaemonIpcClient[] = [];
const passphrase = "start-gate-test-passphrase";
const secretBackend = {
  platform: "linux",
  safeStorageAvailable: false,
  hasSecretService: false,
} as const;
const unlockParams = { passphraseBase64: Buffer.from(passphrase, "utf8").toString("base64") };

afterEach(async () => {
  vi.restoreAllMocks();
  while (openClients.length > 0) await openClients.pop()?.close();
  while (openDaemons.length > 0)
    await openDaemons
      .pop()
      ?.stop()
      .catch(() => undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface LockedRig {
  rig: Rig;
  seeder: EncryptedStore;
  daemon: AstraDaemon;
  connect(): Promise<DaemonIpcClient>;
}

async function lockedRig(): Promise<LockedRig> {
  const rig = await makeRig("astra-start-gate-", tempDirs);
  const seeder = new EncryptedStore({ dataDir: rig.dataDir, passphrase, secretBackend });
  seeder.verifyKeyAccess();
  const socketPath = join(rig.dataDir, "daemon.sock");
  const tokenFile = ipcTokenFile(rig);
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    runtimeDirOverride: join(rig.root, "runtime"),
    cacheDirOverride: join(rig.root, "cache"),
    socketPath,
    tokenFile,
    secretBackend,
    serveIpcWhileLocked: true,
    skipBackgroundTimers: true,
  });
  openDaemons.push(daemon);
  return {
    rig,
    seeder,
    daemon,
    connect: async () => {
      const client = new DaemonIpcClient({ socketPath, tokenFile });
      await client.connect();
      openClients.push(client);
      return client;
    },
  };
}

describe("calls after an unlock wait for her start", { timeout: 60_000 }, () => {
  it("a call made while her start runs after unlock waits, and her key is kept", async () => {
    const { rig, seeder, daemon, connect } = await lockedRig();
    const pair = generateSkillEvolutionKeyPair("her-real-key");
    await seeder.writeEncrypted(SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE, JSON.stringify(pair));
    await seeder.writeEncrypted(
      SKILL_EVOLUTION_LEDGER_SEALED_FILE,
      JSON.stringify({
        version: 1,
        autoSynthesisPaused: true,
        pauseReason: "his pause",
        generations: [],
        events: [],
      }),
    );
    const keyPath = join(rig.dataDir, SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE);
    const keyBefore = readFileSync(keyPath);

    let entered!: () => void;
    const enteredLoad = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realLoad = SkillEvolutionAdmissionController.prototype.load;
    vi.spyOn(SkillEvolutionAdmissionController.prototype, "load").mockImplementation(
      async function (this: SkillEvolutionAdmissionController) {
        entered();
        await held;
        return realLoad.call(this);
      },
    );

    await daemon.start();
    const a = await connect();
    const b = await connect();
    const unlocking = a.call<{ ok: boolean }>("auth.unlockWithPassphrase", unlockParams);
    await enteredLoad;

    let resumeState: "pending" | "done" | "failed" = "pending";
    const resuming = b.call("skill.evolution.resume");
    resuming.then(
      () => (resumeState = "done"),
      () => (resumeState = "failed"),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(resumeState).toBe("pending");

    // The calls that are exempt, and the unlock's own status, still answer.
    await expect(b.call("ping")).resolves.toBeDefined();
    await expect(b.call("health")).resolves.toBeDefined();
    await expect(b.call("auth.unlockStatus")).resolves.toBeDefined();
    expect(resumeState).toBe("pending");

    release();
    expect((await unlocking).ok).toBe(true);
    await resuming;
    expect(resumeState).toBe("done");

    expect(readFileSync(keyPath).equals(keyBefore)).toBe(true);
    const status = await b.call<{ controller: { keyId: string | null } | null }>(
      "skill.evolution.status",
    );
    expect(status.controller?.keyId).toBe("her-real-key");
  });

  it("after a start that failed, calls are refused with its reason", async () => {
    const { daemon, connect } = await lockedRig();
    await daemon.start();
    // A settings file sealed under another key is caught by the unlock itself, before her
    // start runs, so her start is made to fail where it reads her settings.
    vi.spyOn(ConfigStore.prototype, "load").mockImplementation(async function (this: ConfigStore) {
      throw new Error("her settings could not be read");
    });

    const client = await connect();
    const unlocked = await client.call<{ ok: boolean; error?: string }>(
      "auth.unlockWithPassphrase",
      unlockParams,
    );
    expect(unlocked.ok).toBe(false);
    expect(unlocked.error).toContain("her settings could not be read");

    await expect(client.call(CUSTOM_BRAIN_RPC_METHODS.list)).rejects.toThrow(
      /Her start did not finish \(her settings could not be read\)/,
    );
  });

  /** Holds the real skill-evolution load open until `release()`, so her start stays pending. */
  function holdLoad(): { entered: Promise<void>; release: () => void } {
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => (signalEntered = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realLoad = SkillEvolutionAdmissionController.prototype.load;
    vi.spyOn(SkillEvolutionAdmissionController.prototype, "load").mockImplementation(
      async function (this: SkillEvolutionAdmissionController) {
        signalEntered();
        await held;
        return realLoad.call(this);
      },
    );
    return { entered, release };
  }

  it("a method a subsystem registered waits for her start too", async () => {
    const { daemon, connect } = await lockedRig();
    let touched = false;
    daemon.registerSubsystem("probe", {
      rpcHandlers: {
        touch: () => {
          touched = true;
          return { ok: true };
        },
      },
    });
    const { entered, release } = holdLoad();
    await daemon.start();
    const a = await connect();
    const b = await connect();
    const unlocking = a.call<{ ok: boolean }>("auth.unlockWithPassphrase", unlockParams);
    await entered;

    let touchState: "pending" | "done" = "pending";
    const touching = b.call("probe.touch");
    void touching.then(() => (touchState = "done"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(touchState).toBe("pending");
    expect(touched).toBe(false);

    release();
    expect((await unlocking).ok).toBe(true);
    await touching;
    expect(touched).toBe(true);
  });

  it("a caller that left while held does not have its call run later", async () => {
    const { seeder, daemon, connect } = await lockedRig();
    const pair = generateSkillEvolutionKeyPair("her-real-key");
    await seeder.writeEncrypted(SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE, JSON.stringify(pair));
    await seeder.writeEncrypted(
      SKILL_EVOLUTION_LEDGER_SEALED_FILE,
      JSON.stringify({
        version: 1,
        autoSynthesisPaused: true,
        pauseReason: "his pause",
        generations: [],
        events: [],
      }),
    );
    const { entered, release } = holdLoad();
    const builtCtxs: DaemonRpcContext[] = [];
    const serverProto = DaemonIpcServer.prototype as unknown as {
      buildRpcContext: (...args: unknown[]) => DaemonRpcContext;
    };
    const realBuild = serverProto.buildRpcContext;
    vi.spyOn(serverProto, "buildRpcContext").mockImplementation(function (this: unknown, ...args) {
      const ctx = realBuild.apply(this, args);
      builtCtxs.push(ctx);
      return ctx;
    });
    let resumeReached!: (ctx: DaemonRpcContext) => void;
    const resumeAtGate = new Promise<DaemonRpcContext>((resolve) => (resumeReached = resolve));
    const realPass = StartGate.prototype.pass;
    vi.spyOn(StartGate.prototype, "pass").mockImplementation(async function (
      this: StartGate,
      method: string,
    ) {
      const ctx = builtCtxs[builtCtxs.length - 1];
      if (method === "skill.evolution.resume" && ctx) resumeReached(ctx);
      return realPass.call(this, method);
    });
    await daemon.start();
    const a = await connect();
    const b = await connect();
    const unlocking = a.call<{ ok: boolean }>("auth.unlockWithPassphrase", unlockParams);
    await entered;

    void b.call("skill.evolution.resume").catch(() => undefined);
    // B's call is held once it reaches the gate; its context was built just before.
    const heldCtx = await resumeAtGate;
    // B goes away while its call is held; wait for the daemon to see the close.
    await b.close();
    openClients.splice(openClients.indexOf(b), 1);
    const signal = heldCtx.signal;
    if (!signal) throw new Error("the held call has no connection signal");
    if (!signal.aborted) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }

    release();
    expect((await unlocking).ok).toBe(true);

    const status = await a.call<{ controller: { autoSynthesisPaused: boolean } | null }>(
      "skill.evolution.status",
    );
    expect(status.controller?.autoSynthesisPaused).toBe(true);
  });
});
