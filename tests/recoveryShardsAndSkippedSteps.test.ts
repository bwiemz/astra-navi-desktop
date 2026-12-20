import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { DurableHtnEngine } from "../src/core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../src/core/durableHtnWorkers.ts";
import {
  EncryptedStore,
  hasActiveSlip39KeySlot,
  openRecoveryKeySlot,
  openSlip39KeySlot,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import {
  recoverEncryptedStoreAccess,
  verifySlip39ShardsAgainstVault,
} from "../src/core/keyRecovery.ts";
import { describeMission, MissionBoard, planMission } from "../src/core/missionPlan.ts";
import { createConfigRecoveryHandlers } from "../src/daemon/handlers/configRecoveryHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";

function makeInMemoryKeyring(): KeyringSecretBackend & { clear(): void } {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id: string) => {
      const val = map.get(id);
      return val ? Buffer.from(val) : null;
    },
    setSecret: (id: string, secret: Buffer) => {
      map.set(id, Buffer.from(secret));
    },
    clear: () => {
      map.clear();
    },
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SLIP-0039 recovery shards persistence across restart & banner click", () => {
  it(
    "preserves the existing recovery key, does not re-show the banner, survives app restart + Show Recovery Key banner click, and detects stale shard metadata after vault rotation",
    async () => {
      const dataDir = makeTempDir("astra-shards-persist-");
      const keyring = makeInMemoryKeyring();
      const secretBackend = {
        platform: process.platform,
        safeStorageAvailable: true,
        hasSecretService: true,
      };

      // 1. Initialize vault, seal a real secret file, and save/acknowledge the original recovery key.
      const store1 = new EncryptedStore({ dataDir, keyring, secretBackend });
      store1.verifyKeyAccess();
      const sealedPath = join(dataDir, "vault-canary.enc");
      const canary = "astra-recovery-shard-canary-secret";
      writeFileSync(
        sealedPath,
        JSON.stringify(store1.seal(Buffer.from(canary, "utf8"), "vault-canary.enc")),
        "utf8",
      );

      const originalRecoveryKey = store1.takePendingRecoveryKey();
      expect(originalRecoveryKey).toBeTruthy();
      if (!originalRecoveryKey) throw new Error("Expected initial pending recovery key.");
      expect(store1.acknowledgeRecoveryKey(originalRecoveryKey)).toBe(true);
      expect(store1.isRecoveryKeyPending()).toBe(false);

      // 2. Generate SLIP-0039 shards via the real daemon handler path.
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      let activeStore: EncryptedStore | null = store1;
      const rpcCtx = {
        clientId: "test",
        authenticated: true,
        role: "desktop" as const,
        emitEvent: () => undefined,
      };
      const controller = createConfigRecoveryHandlers({
        config,
        dataPath: dataDir,
        getWorkspaceDir: () => dataDir,
        getExportsDir: () => dataDir,
        getIdeBridgeServer: () => null,
        getIdeBridgeRedaction: () => null,
        getEncryptedStore: () => activeStore,
        getKeyring: () => keyring,
        getSecretBackend: () => secretBackend,
        isLockedErrorPresent: () => false,
        hasSavedUserData: () => true,
        configView: () => config.value,
        configGet: () => null,
        configSet: async (path, value) => ({ path, value }),
        rejectedConfig: async () => [],
        syncRoutingAndOfflineFromConfig: () => undefined,
        syncListenersFromConfig: async () => undefined,
        syncConnectorsFromConfig: async () => undefined,
        getBrain: () => null,
        getIpcServer: () => null,
        setLegacyLeftBehind: () => undefined,
      });
      const handlers = controller.buildRpcHandlers();
      const genHandler = handlers["sovereignRecovery.slip39Generate"];
      const statusHandler = handlers["sovereignRecovery.status"];
      if (!genHandler || !statusHandler) throw new Error("Expected sovereignRecovery RPC handlers.");

      const genRes = (await genHandler(
        {
          groupThreshold: 2,
          groups: [
            { label: "Home", memberThreshold: 1, memberCount: 1 },
            { label: "Backup", memberThreshold: 1, memberCount: 1 },
          ],
        },
        rpcCtx,
      )) as {
        ok: boolean;
        result?: {
          masterSecretFingerprintSha256: string;
          groups: Array<{ shares: Array<{ mnemonic: string }> }>;
        };
      };
      expect(genRes.ok).toBe(true);
      const genResult = genRes.result;
      if (!genResult) throw new Error("Expected SLIP-0039 generation result.");
      const share0 = genResult.groups[0]?.shares[0]?.mnemonic;
      const share1 = genResult.groups[1]?.shares[0]?.mnemonic;
      if (!share0 || !share1) throw new Error("Expected two SLIP-0039 group shares.");
      const quorum = [share0, share1];

      // A) Original written-down recovery key MUST STILL work without replacement!
      expect(openRecoveryKeySlot(dataDir, originalRecoveryKey)).not.toBeNull();
      // B) Banner MUST NOT reappear (`isRecoveryKeyPending()` stays false)!
      expect(store1.isRecoveryKeyPending()).toBe(false);
      // C) Dedicated `slip39` slot is active on disk and shards unlock the vault!
      expect(hasActiveSlip39KeySlot(dataDir, genResult.masterSecretFingerprintSha256)).toBe(true);
      const verify1 = await verifySlip39ShardsAgainstVault({
        dataDir,
        mnemonics: quorum,
        expectedFingerprintSha256: genResult.masterSecretFingerprintSha256,
        secretBackend,
      });
      expect(verify1.ok).toBe(true);

      // 3. Simulate a user who ALSO has a pending recovery key banner, restarts the app,
      //    and clicks "Show Recovery Key" (`takePendingRecoveryKey()`), which rotates `slots.recovery`.
      store1.createNewRecoveryKey();
      expect(store1.isRecoveryKeyPending()).toBe(true);

      // Restart: brand-new EncryptedStore instance (in-memory pendingRecoverySecret is null!).
      const restartedStore = new EncryptedStore({ dataDir, keyring, secretBackend });
      restartedStore.verifyKeyAccess();
      activeStore = restartedStore;
      expect(restartedStore.isRecoveryKeyPending()).toBe(true);

      // User clicks "Show Recovery Key" on the banner after restart:
      const bannerShownKey = restartedStore.takePendingRecoveryKey();
      expect(bannerShownKey).toBeTruthy();
      if (!bannerShownKey) throw new Error("Expected banner recovery key after restart.");
      expect(restartedStore.acknowledgeRecoveryKey(bannerShownKey)).toBe(true);
      expect(restartedStore.isRecoveryKeyPending()).toBe(false);

      // Shards generated BEFORE the restart and BEFORE clicking the banner MUST STILL open the vault!
      const verifyAfterRestartAndBanner = await verifySlip39ShardsAgainstVault({
        dataDir,
        mnemonics: quorum,
        expectedFingerprintSha256: genResult.masterSecretFingerprintSha256,
        secretBackend,
      });
      expect(verifyAfterRestartAndBanner.ok).toBe(true);
      expect(verifyAfterRestartAndBanner.unlocksRealVault).toBe(true);

      // Lose the OS keyring and prove full locked-vault recovery using ONLY those shards:
      keyring.clear();
      const recovered = await recoverEncryptedStoreAccess({
        dataDir,
        slip39Shards: quorum,
        keyring,
        secretBackend,
      });
      expect(recovered.method).toBe("slip39");
      expect(recovered.reboundToKeyring).toBe(true);
      const rawSealed = JSON.parse(await readFile(sealedPath, "utf8"));
      expect(recovered.store.unseal(rawSealed, "vault-canary.enc").toString("utf8")).toBe(canary);

      // 4. Settings status reports valid active backup now, and honestly flags stale backup if master key rotates.
      const statusValid = (await statusHandler({}, rpcCtx)) as {
        slip39Backup: { fingerprintSha256: string } | null;
        slip39BackupValid?: boolean;
        slip39BackupStale?: boolean;
      };
      expect(statusValid.slip39BackupValid).toBe(true);
      expect(statusValid.slip39BackupStale).toBe(false);
      expect(statusValid.slip39Backup?.fingerprintSha256).toBe(
        genResult.masterSecretFingerprintSha256,
      );

      // Rotate vault master key -> old slip39 slot is gone; Settings must NOT report a valid shard backup.
      const newMaster = Buffer.alloc(32, 0x42);
      await recovered.store.rotateKey(newMaster);
      activeStore = recovered.store;
      expect(openSlip39KeySlot(dataDir, Buffer.alloc(32, 0x01))).toBeNull();
      const statusAfterRotate = (await statusHandler({}, rpcCtx)) as {
        slip39Backup: { fingerprintSha256: string } | null;
        slip39BackupValid?: boolean;
        slip39BackupStale?: boolean;
      };
      expect(statusAfterRotate.slip39Backup).toBeNull();
      expect(statusAfterRotate.slip39BackupValid).toBe(false);
      expect(statusAfterRotate.slip39BackupStale).toBe(true);
    },
    testLimit(30_000),
  );
});

describe("Mission steps that were not executed report as skipped, not done", () => {
  it(
    "DurableHtnEngine + createRealHtnLeafExecutor marks unexecuted HTN nodes as skipped (zero fake checkpoints) while executed nodes remain completed",
    async () => {
      const root = makeTempDir("astra-htn-skipped-");
      const dataDir = join(root, "data");
      const workspace = join(root, "workspace");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "README.md"), "# Test Workspace\n", "utf8");

      const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x55) });
      const engine = new DurableHtnEngine({ dataDir, encryptedStore: enc });
      const executor = createRealHtnLeafExecutor();

      await engine.createMission({
        missionId: "m-skipped-check",
        title: "Verify skipped vs completed nodes",
        goal: "Run one real inspection and skip one unconfigured build step",
        approvedByUser: true,
        maxDurationMs: 60 * 60_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 1,
        allowedWriteRoots: [workspace],
        nodes: [
          {
            nodeId: "n1-research",
            title: "Inspect workspace README",
            capability: "read_only_research",
            dependsOn: [],
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: { query: "Test Workspace", phase: "scope_audit" },
          },
          {
            nodeId: "n2-unconfigured-build",
            title: "Unconfigured build step without command/edits/script",
            capability: "build_fix",
            dependsOn: ["n1-research"],
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: { phase: "verify_build" },
          },
          {
            nodeId: "n3-real-command",
            title: "Run real node command",
            capability: "build_fix",
            dependsOn: ["n2-unconfigured-build"],
            estimatedDurationMs: 5 * 60_000,
            scopedInputs: {
              phase: "real_cmd",
              command: `${JSON.stringify(process.execPath)} -e "console.log('real-step-ok')"`,
            },
          },
        ],
      });

      const s1 = await engine.stepMission("m-skipped-check", executor);
      expect(s1.outcome).toBe("node_completed");

      const s2 = await engine.stepMission("m-skipped-check", executor);
      expect(s2.outcome).toBe("node_skipped");
      expect(s2.executedNodeId).toBe("n2-unconfigured-build");
      const n2 = s2.mission.nodes.find((n) => n.nodeId === "n2-unconfigured-build");
      expect(n2?.state).toBe("skipped");
      expect(n2?.state).not.toBe("completed");
      // Must NOT create any fake `.astra-htn-*.checkpoint.json` placeholder file!
      const wsFiles = readdirSync(workspace);
      expect(wsFiles.some((f) => f.includes(".astra-htn-"))).toBe(false);

      const s3 = await engine.stepMission("m-skipped-check", executor);
      expect(s3.outcome).toBe("mission_completed");
      expect(s3.mission.state).toBe("COMPLETED");
      const finalNodes = new Map(s3.mission.nodes.map((n) => [n.nodeId, n.state]));
      expect(finalNodes.get("n1-research")).toBe("completed");
      expect(finalNodes.get("n2-unconfigured-build")).toBe("skipped");
      expect(finalNodes.get("n3-real-command")).toBe("completed");
    },
    testLimit(30_000),
  );

  it(
    "MissionBoard marks steps returning { ok: true, skipped: true } as skipped rather than done and reports skipped counts honestly",
    async () => {
      const dir = makeTempDir("astra-mission-board-skipped-");
      let finishedMission: ReturnType<MissionBoard["get"]> | null = null;
      const board = new MissionBoard({
        file: join(dir, "missions.json"),
        judge: async () => ({ decision: "allow" }),
        fingerprint: (s) => `${s.command}`,
        run: async (step) => {
          if (step.title === "No-op already satisfied") {
            return { ok: true, skipped: true, output: "Already up to date; command not executed." };
          }
          return { ok: true, output: "Executed successfully." };
        },
        ask: async () => ({ allowed: true, by: { from: "pc" } }),
        tell: (m) => {
          finishedMission = m;
        },
      });
      await board.load();
      const planned = planMission(
        {
          title: "Two-step skipped test",
          goal: "Execute one step and skip one step",
          steps: [
            { title: "Run build", command: "echo build", where: "here" },
            { title: "No-op already satisfied", command: "echo noop", where: "here" },
          ],
        },
        [],
        new Date(),
      );
      expect("mission" in planned).toBe(true);
      const created = "mission" in planned ? await board.add(planned.mission) : null;
      expect(created).not.toBeNull();
      if (!created) throw new Error("Expected planned mission.");
      const id = created.id;
      const deadline = Date.now() + 5_000;
      while (!finishedMission && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await board.dispose();
      const finalMission = board.get(id);
      if (!finalMission) throw new Error("Expected finalized mission.");
      expect(finalMission.state).toBe("completed");
      expect(finalMission.steps[0]?.state).toBe("done");
      expect(finalMission.steps[1]?.state).toBe("skipped");
      const summary = describeMission(finalMission);
      expect(summary).toContain("1 of 2 steps done, 1 skipped");
      expect(summary).toContain("[skipped] No-op already satisfied");
      expect(existsSync(join(dir, "missions.json"))).toBe(true);
    },
    testLimit(20_000),
  );
});
