import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  ImmutableEvaluatorGate,
  snapshotEvaluatorIntegrityManifest,
} from "../src/core/immutableEvaluatorIsolation.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MEMORY_OS_SEALED_FILE } from "../src/core/memoryOs.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

async function rpc(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`RPC handler "${method}" is not registered`);
  return handler(params, { emitEvent: () => undefined });
}

describe("Finding #2 Live Integration: Production Memory OS Auto-Sync & Dreaming Daemon Wiring", () => {
  it("auto-syncs MemoryStore writes/updates/deletes into sealed Memory OS immediately and across daemon restarts with zero cold-boot writes", async () => {
    const root = await makeTempDir("astra-memos-daemon-e2e-");
    const dataDir = join(root, "data");
    const passphrase = "audit-finding-2-passphrase";

    // 1. Virgin cold boot MUST write zero memory-os files (preserves CLM-60 cold-boot silence)
    const daemon1 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: passphrase,
    });
    await daemon1.start();
    cleanups.push(() => daemon1.stop());

    expect(existsSync(join(dataDir, MEMORY_OS_SEALED_FILE))).toBe(false);
    expect(existsSync(join(dataDir, "memory-os.json"))).toBe(false);

    const mem1 = daemon1.getMemoryStore();
    expect(mem1).not.toBeNull();
    if (!mem1) throw new Error("Expected live MemoryStore");

    // 2. Save trusted facts + skill through Astra's existing MemoryStore (NO manual sync call!)
    const savedWorkstation = await mem1.save({
      kind: "fact",
      text: "Owner workstation runs Fedora 43 with an RTX PRO 4500 GPU",
      subject: "owner",
      field: "workstation",
      value: "Fedora 43 RTX PRO 4500",
      provenanceClass: "owner_direct",
    });
    const savedTea = await mem1.save({
      kind: "fact",
      text: "Owner drinks roasted oolong tea during evening reviews",
      tags: [`never-merge-with:${"a".repeat(96)}`],
      provenanceClass: "owner_direct",
    });
    await mem1.save({
      kind: "skill",
      text: "Verify release readiness before tagging",
      points: ["npm run build", "node scripts/verify-release-readiness.mjs --require-build-output"],
      provenanceClass: "owner_direct",
    });
    // Untrusted/local-only note MUST stay excluded from Memory OS!
    await mem1.save({
      kind: "fact",
      text: "Untrusted external rumor UNTRUSTED_CANARY_991",
      source: "imported",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
    });

    // 3. IMMEDIATELY query Memory OS timeline (ZERO manual sync!) -> matches >= 1!
    const immediateTimeline = (await rpc(daemon1, "memoryOs.queryTimeline", {
      entity: "owner",
      attribute: "workstation",
    })) as Array<{ id: string; value: string; summary: string }>;
    expect(immediateTimeline.length).toBeGreaterThanOrEqual(1);
    expect(immediateTimeline[0]?.value).toBe("Fedora 43 RTX PRO 4500");

    const immediateFreeText = (await rpc(daemon1, "memoryOs.queryBitemporal", {
      query: "oolong",
    })) as Array<{ id: string; summary: string }>;
    expect(immediateFreeText.length).toBeGreaterThanOrEqual(1);
    expect(immediateFreeText[0]?.summary).toContain("oolong");

    const untrustedMatches = (await rpc(daemon1, "memoryOs.queryTimeline", {
      query: "UNTRUSTED_CANARY_991",
    })) as unknown[];
    expect(untrustedMatches).toHaveLength(0);

    const immediateSkills = await daemon1.getMemoryOs()?.queryProceduralSkills("release readiness");
    expect(immediateSkills?.length).toBeGreaterThanOrEqual(1);

    // Sealed strictly in memory-os.enc with zero plaintext on disk
    const sealedPath = join(dataDir, MEMORY_OS_SEALED_FILE);
    expect(existsSync(sealedPath)).toBe(true);
    expect(existsSync(join(dataDir, "memory-os.json"))).toBe(false);
    const rawSealed = readFileSync(sealedPath, "utf8");
    expect(rawSealed).not.toContain("Fedora 43");
    expect(rawSealed).not.toContain("oolong");

    // 4. Live edit via MemoryStore.update() immediately reflects in Memory OS (no stale pre-edit text!)
    await mem1.update(
      savedWorkstation.memory.id,
      "Owner workstation runs Arch Linux with an RTX PRO 4500 GPU",
    );
    const afterEditArch = (await rpc(daemon1, "memoryOs.queryTimeline", {
      query: "Arch Linux",
    })) as Array<{ summary: string }>;
    expect(afterEditArch.length).toBeGreaterThanOrEqual(1);
    const afterEditFedora = (await rpc(daemon1, "memoryOs.queryTimeline", {
      query: "Fedora",
    })) as unknown[];
    expect(afterEditFedora).toHaveLength(0);

    // 5. Cleanly shut down & RESTART AstraDaemon on the exact same dataDir!
    await daemon1.stop();

    const daemon2 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: passphrase,
    });
    await daemon2.start();
    cleanups.push(() => daemon2.stop());

    // Original MemoryStore retained AND Memory OS timeline matches >= 1 immediately after restart!
    expect(daemon2.getMemoryStore()?.all().length).toBeGreaterThanOrEqual(2);
    const postRestartMatches = (await rpc(daemon2, "memoryOs.queryTimeline", {
      entity: "owner",
      attribute: "workstation",
    })) as Array<{ summary: string }>;
    expect(postRestartMatches.length).toBeGreaterThanOrEqual(1);
    expect(postRestartMatches[0]?.summary).toContain("Arch Linux");

    const postRestartTea = (await rpc(daemon2, "memoryOs.queryBitemporal", {
      query: "oolong",
    })) as Array<{ summary: string }>;
    expect(postRestartTea.length).toBeGreaterThanOrEqual(1);

    // 6. Forget in MemoryStore immediately removes the fact from Memory OS (zero stale deleted facts!)
    const forgot = await daemon2.getMemoryStore()?.forget(savedTea.memory.id);
    expect(forgot).toBe(true);
    const afterForget = (await rpc(daemon2, "memoryOs.queryTimeline", {
      query: "oolong",
    })) as unknown[];
    expect(afterForget).toHaveLength(0);

    // Restart a third time to prove forgotten fact never resurrects!
    await daemon2.stop();
    const daemon3 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: passphrase,
    });
    await daemon3.start();
    cleanups.push(() => daemon3.stop());

    expect(
      ((await rpc(daemon3, "memoryOs.queryTimeline", { query: "oolong" })) as unknown[]).length,
    ).toBe(0);
    expect(
      ((await rpc(daemon3, "memoryOs.queryTimeline", { query: "Arch Linux" })) as unknown[]).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("performs idempotent startup catch-up sync when pre-existing sealed memory.enc exists without memory-os.enc", async () => {
    const root = await makeTempDir("astra-memos-catchup-");
    const dataDir = join(root, "data");
    const passphrase = "catchup-passphrase";

    // Pre-populate legacy sealed memory.enc WITHOUT ever creating memory-os.enc
    const enc = new EncryptedStore({ dataDir, passphrase });
    const legacyMem = new MemoryStore(join(dataDir, "memory.json"), undefined, {
      encryptedStore: enc,
    });
    await legacyMem.load();
    await legacyMem.save({
      kind: "preference",
      text: "Owner prefers Helix for Rust editing",
      subject: "owner",
      field: "editor",
      value: "Helix",
      provenanceClass: "owner_direct",
    });
    expect(existsSync(join(dataDir, MEMORY_OS_SEALED_FILE))).toBe(false);

    // Boot real AstraDaemon -> startup hydration automatically catches up Memory OS!
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: passphrase,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const matches = (await rpc(daemon, "memoryOs.queryTimeline", {
      entity: "owner",
      attribute: "editor",
    })) as Array<{ value: string }>;
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0]?.value).toBe("Helix");
    expect(existsSync(join(dataDir, MEMORY_OS_SEALED_FILE))).toBe(true);
  });

  it("wires live MemoryStore, MemoryOsStore, Dreaming3, ErasureReceiptStore, and ImmutableEvaluatorGate into Dreaming & Dreaming 3.0 in AstraDaemon", async () => {
    const root = await makeTempDir("astra-dreaming-wiring-");
    const dataDir = join(root, "data");
    const evalRoot = join(root, "eval-root");
    const evalFile = join(evalRoot, "rubric.json");
    const passphrase = "dreaming-wiring-passphrase";

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: passphrase,
      dreamingProbe: async () => ({
        enabled: true,
        localOnly: true,
        inferenceLocalityLeavesMachine: false,
        userAway: true,
        gameActive: false,
        idleMinutes: 30,
        minIdleMinutes: 15,
        onAcPower: true,
        conversationActive: false,
      }),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Inspect live wired dependencies on MemoryDreamer & Dreaming 3.0 controller
    const dreamer = daemon.getMemoryDreamer();
    expect(dreamer).not.toBeNull();
    const dreamerDeps = dreamer?.getWiredDependencies();
    expect(dreamerDeps?.memoryStore).toBe(daemon.getMemoryStore());
    expect(dreamerDeps?.db).toBe(daemon.getStore());
    expect(dreamerDeps?.episodic).toBe(daemon.getEpisodicGraph());
    expect(dreamerDeps?.recall).not.toBeNull();
    expect(dreamerDeps?.archive).not.toBeNull();
    expect(dreamerDeps?.openLoops).not.toBeNull();
    expect(dreamerDeps?.memoryOs).toBe(daemon.getMemoryOs());
    expect(dreamerDeps?.dreaming3).toBe(daemon.getDreaming3Controller().getDreaming3Manager());
    expect(dreamerDeps?.hasSleepTimeDistiller).toBe(true);

    const d3Deps = daemon.getDreaming3Controller().getWiredDependencies();
    expect(d3Deps.memoryStore).toBe(daemon.getMemoryStore());
    expect(d3Deps.memoryOs).toBe(daemon.getMemoryOs());
    expect(d3Deps.erasureReceiptStore).toBe(daemon.getErasureReceiptStore());
    expect(d3Deps.dreaming3).toBe(daemon.getDreaming3Controller().getDreaming3Manager());

    // 2. Dynamic ImmutableEvaluatorGate binding propagates live into BOTH Dreaming3 controller & MemoryDreamer
    const { mkdir } = await import("node:fs/promises");
    await mkdir(evalRoot, { recursive: true });
    await writeFile(evalFile, JSON.stringify({ rubric: "v1" }), "utf8");
    const manifest = await snapshotEvaluatorIntegrityManifest({
      rootDir: evalRoot,
      evaluatorPaths: ["rubric.json"],
      candidateWritableRoots: ["candidates"],
    });
    const gate = new ImmutableEvaluatorGate({ rootDir: evalRoot, manifest });
    daemon.getDreaming3Controller().setImmutableEvaluatorGate(gate);
    expect(dreamer?.getWiredDependencies().immutableEvaluatorGate).toBe(gate);
    expect(daemon.getDreaming3Controller().getWiredDependencies().immutableEvaluatorGate).toBe(gate);

    // 3. Opt in to Dreaming + Dreaming 3.0 and run a real dreaming pass with a clean procedural turn
    await rpc(daemon, "dreaming.setEnabled", { enabled: true });
    await rpc(daemon, "dreaming3.setEnabled", { enabled: true, captainOptIn: true });

    const archive = daemon.getArchive();
    expect(archive).not.toBeNull();
    await archive?.add({
      at: new Date().toISOString(),
      said: "Fixed CUDA shader cache stall by setting CUDA_CACHE_MAXSIZE to 2147483648.",
      reply: "Glad that resolved the shader cache stall.",
      outside: false,
      tainted: false,
      sourceKind: "owner_chat",
    });

    const report = (await rpc(daemon, "dreaming.run")) as {
      ran: boolean;
      sleepTimeLessons?: Array<{ topic: string }>;
    };
    expect(report.ran).toBe(true);
    expect((report.sleepTimeLessons?.length ?? 0)).toBeGreaterThanOrEqual(1);

    // Live MemoryDreamer promoted the sleep-time procedural lesson directly into BOTH Memory OS Tier 4 AND Dreaming 3.0!
    const memOsSkills = await daemon.getMemoryOs()?.queryProceduralSkills("troubleshooting");
    expect((memOsSkills?.length ?? 0)).toBeGreaterThanOrEqual(1);
    const d3Status = (await rpc(daemon, "dreaming3.status")) as {
      enabled: boolean;
      totalCleanRecords: number;
    };
    expect(d3Status.enabled).toBe(true);
    expect(d3Status.totalCleanRecords).toBeGreaterThanOrEqual(1);
  });
});
