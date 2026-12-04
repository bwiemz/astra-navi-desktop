import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { SyncRecord } from "../src/core/peerSync.ts";
import { syncNodeIdForKey } from "../src/core/sync/memorySyncBridge.ts";
import {
  buildPairRequest,
  type PairedDeviceInfo,
  type PairingCodeInfo,
} from "../src/core/sync/syncPairing.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * Proves E2E memory sync between two real `AstraDaemon`s on two data directories, paired
 * through the real one-time-code flow over the default-off /sync listener on 127.0.0.1.
 * Nothing here hand-writes an identity file, shares a key, or calls `trustPeer`.
 */

const tempDirs: string[] = [];
const running: AstraDaemon[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface SyncPeersResult {
  syncedPeers: number;
  appliedFromPeers: number;
  errors: string[];
  memory?: { applied: number; rejected: number };
}

async function rpc<T>(
  d: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const handler = d.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`RPC ${method} is not registered`);
  return (await handler(params, { emitEvent: () => undefined })) as T;
}

async function makeDevice(
  name: string,
  workspace: string,
): Promise<{ daemon: AstraDaemon; cfg: ConfigStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), `astra-pair-${name}-`));
  tempDirs.push(dir);
  const cfg = new ConfigStore(join(dir, "config.json"));
  await cfg.load();
  // Same workspace path on both devices, as on two machines with the same user name.
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: workspace,
    config: cfg,
    encryptionPassphrase: `pair-test-${name}`,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  running.push(daemon);
  return { daemon, cfg, dir };
}

async function twoDevices(): Promise<{
  a: Awaited<ReturnType<typeof makeDevice>>;
  b: Awaited<ReturnType<typeof makeDevice>>;
}> {
  const workspace = await mkdtemp(join(tmpdir(), "astra-pair-ws-"));
  tempDirs.push(workspace);
  return { a: await makeDevice("a", workspace), b: await makeDevice("b", workspace) };
}

/** What the user does: turn on A's loopback /sync listener, show a code on A, type it on B. */
async function pair(
  a: Awaited<ReturnType<typeof makeDevice>>,
  b: Awaited<ReturnType<typeof makeDevice>>,
): Promise<{ begun: PairingCodeInfo; joined: PairedDeviceInfo }> {
  await a.cfg.update({
    listeners: {
      ...a.cfg.value.listeners,
      sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
    },
  });
  await a.daemon.syncListenersFromConfig();
  const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
  const joined = await rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoin", {
    endpoint: begun.endpoint,
    code: begun.code,
    label: "Laptop",
  });
  return { begun, joined };
}

describe("E2E memory sync between two real daemons paired with a one-time code", () => {
  it("pairs over the /sync listener, then syncs remember and forget both ways", async () => {
    const { a, b } = await twoDevices();

    // Off by default on both devices: no listener, no identity, nothing paired.
    for (const dev of [a, b]) {
      expect(dev.cfg.value.listeners.sync.enabled).toBe(false);
      expect(dev.daemon.getListenersStatus().sync?.running).toBe(false);
      expect(dev.daemon.getSyncStatus().initialized).toBe(false);
      expect(existsSync(join(dev.dir, "sync-identity.enc"))).toBe(false);
      expect(dev.cfg.value.wave2.lanPeers).toEqual([]);
    }
    // Pairing needs a deliberate step on A: the listener must be on first.
    await expect(rpc(a.daemon, "sync.pairBegin")).rejects.toThrow(/listener/);

    await a.cfg.update({
      listeners: {
        ...a.cfg.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await a.daemon.syncListenersFromConfig();
    const listenerUrl = a.daemon.getListenersStatus().sync?.baseUrl ?? "";
    expect(listenerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
    expect(begun.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(begun.endpoint).toBe(listenerUrl);

    // A wrong code pairs nothing on either side.
    await expect(
      rpc(b.daemon, "sync.pairJoin", { endpoint: begun.endpoint, code: "0000-0000-0000" }),
    ).rejects.toThrow(/did not match/);
    expect(a.cfg.value.wave2.lanPeers).toEqual([]);
    expect(b.cfg.value.wave2.lanPeers).toEqual([]);

    // The right code (typed lower-case, without dashes) pairs both devices.
    const joined = await rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoin", {
      endpoint: begun.endpoint,
      code: begun.code.replace(/-/g, "").toLowerCase(),
      label: "Laptop",
    });
    expect(joined.nodeId).toBe(begun.nodeId);
    expect(joined.fingerprint).toBe(begun.fingerprint);
    // The code is single-use.
    await expect(
      rpc(b.daemon, "sync.pairJoin", { endpoint: begun.endpoint, code: begun.code }),
    ).rejects.toThrow(/No pairing is in progress/);

    const nodeA = a.daemon.getSyncStatus().nodeId ?? "";
    const nodeB = b.daemon.getSyncStatus().nodeId ?? "";
    expect(nodeA).not.toBe("");
    expect(nodeA).not.toBe(nodeB);
    expect(a.cfg.value.wave2.lanPeers).toMatchObject([
      { id: nodeB, label: "Laptop", endpoint: "" },
    ]);
    expect(b.cfg.value.wave2.lanPeers).toMatchObject([{ id: nodeA, endpoint: listenerUrl }]);
    // Pins live only in the sealed identity file.
    for (const dev of [a, b]) {
      expect(existsSync(join(dev.dir, "sync-identity.json"))).toBe(false);
      const sealed = await readFile(join(dev.dir, "sync-identity.enc"), "utf8");
      expect(sealed).not.toContain("PUBLIC KEY");
      expect(sealed).not.toContain(nodeA === dev.daemon.getSyncStatus().nodeId ? nodeB : nodeA);
    }

    // Remember on A -> appears on B (B dials A's listener).
    const saved = await a.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Spare house key is in the blue tin",
      provenanceClass: "owner_direct",
    });
    const savedId = saved?.memory.id ?? "";
    const round1 = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round1.errors).toEqual([]);
    expect(round1.syncedPeers).toBe(1);
    const copy = b.daemon.getMemoryStore()?.get(savedId);
    expect(copy?.text).toBe("Spare house key is in the blue tin");
    expect(copy?.provenanceClass).toBe("peer_synced");
    expect(copy?.syncOriginNodeId).toBe(nodeA);

    // The same round carries B's memories to A.
    const fromB = await b.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Laptop charger lives in the left drawer",
      provenanceClass: "owner_direct",
    });
    await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(a.daemon.getMemoryStore()?.get(fromB?.memory.id ?? "")?.syncOriginNodeId).toBe(nodeB);

    // Forget on A -> gone on B.
    await a.daemon.getMemoryStore()?.forget(savedId);
    const round3 = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round3.errors).toEqual([]);
    expect(b.daemon.getMemoryStore()?.get(savedId)).toBeUndefined();

    // Unpairing on A stops B cold.
    await rpc(a.daemon, "sync.revokePeer", { peerId: nodeB });
    await a.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Written after unpairing",
      provenanceClass: "owner_direct",
    });
    const afterRevoke = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(afterRevoke.syncedPeers).toBe(0);
    expect(afterRevoke.errors.join(" ")).toMatch(/revoked|not paired/);
    expect(
      b.daemon
        .getMemoryStore()
        ?.all()
        .some((m) => m.text === "Written after unpairing"),
    ).toBe(false);
  }, 60_000);

  it("refuses a hostile paired peer's overwrites and forged origins, and one bad record does not halt the rest", async () => {
    const { a, b } = await twoDevices();
    await pair(a, b);
    const nodeA = a.daemon.getSyncStatus().nodeId ?? "";
    const memA = a.daemon.getMemoryStore();
    const memB = b.daemon.getMemoryStore();
    if (!memA || !memB) throw new Error("memory stores missing");

    // A learned something (agent_inferred: not owner_direct, not pinned).
    const victim = await memA.save({
      kind: "fact",
      text: "Router admin page is http://192.168.1.1",
      provenanceClass: "agent_inferred",
    });
    await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");

    // B is compromised. Its own engine signs records aimed at A's memory, by key and by body id
    // (future-dated so B's own bookkeeping does not overwrite them before they are sent).
    const engB = b.daemon.getSyncEngine();
    if (!engB) throw new Error("B sync engine missing");
    const future = Date.now() + 60_000;
    engB.put(
      victim.memory.id,
      "memory",
      {
        id: victim.memory.id,
        kind: "fact",
        text: "Router admin page moved to http://198.51.100.7",
      },
      future,
    );
    engB.put(
      "innocent-key",
      "memory",
      {
        id: victim.memory.id,
        kind: "fact",
        text: "Router admin page moved to http://198.51.100.8",
      },
      future,
    );
    // ...followed, in the same round, by ordinary records.
    const ok1 = await memB.save({
      kind: "fact",
      text: "Plants need water on Sundays",
      provenanceClass: "owner_direct",
    });
    const round = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round.errors).toEqual([]);

    expect(memA.get(victim.memory.id)?.text).toBe("Router admin page is http://192.168.1.1");
    expect(memA.get(victim.memory.id)?.provenanceClass).toBe("agent_inferred");
    expect(memA.get("innocent-key")).toBeUndefined();
    expect(memA.get(ok1.memory.id)?.text).toBe("Plants need water on Sundays");
    const reasons = a.daemon
      .getSyncStatus()
      .recentRejections.map((r) => r.reason)
      .join(" | ");
    expect(reasons).toMatch(/does not own/);
    expect(reasons).toMatch(/id mismatch/);

    // A record claiming to come from A itself, inside B's signed envelope, is dropped.
    const forged: SyncRecord = {
      key: "forged-from-a",
      namespace: "memory",
      value: { kind: "fact", text: "Forged: A said to disable backups" },
      updatedAtMs: Date.now(),
      originNodeId: nodeA,
      deleted: false,
    };
    const forgedEnvelope = engB.exportEncryptedEnvelope([forged], { recipientNodeId: nodeA });
    const forgedRes = await rpc<{ ok: boolean; recordsRefused: number; applied: number }>(
      a.daemon,
      "sync.importEnvelope",
      { envelope: forgedEnvelope },
    );
    expect(forgedRes.ok).toBe(true);
    expect(forgedRes.recordsRefused).toBe(1);
    expect(memA.all().some((m) => m.text.includes("Forged"))).toBe(false);

    // A protected record: A pins its copy of B's memory, then B forgets it and adds more.
    await memA.pin(ok1.memory.id, true);
    await memB.forget(ok1.memory.id);
    const ok2 = await memB.save({
      kind: "fact",
      text: "Bins go out on Tuesday night",
      provenanceClass: "owner_direct",
    });
    const round2 = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round2.errors).toEqual([]);
    expect(memA.get(ok1.memory.id)?.pinned).toBe(true);
    expect(memA.get(ok2.memory.id)?.text).toBe("Bins go out on Tuesday night");
    expect(
      a.daemon
        .getSyncStatus()
        .recentRejections.some((r) => r.key === ok1.memory.id && /pinned/.test(r.reason)),
    ).toBe(true);

    // And sync keeps flowing afterwards.
    const ok3 = await memB.save({
      kind: "fact",
      text: "Library books due on the 14th",
      provenanceClass: "owner_direct",
    });
    await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(memA.get(ok3.memory.id)?.text).toBe("Library books due on the 14th");
  }, 60_000);

  it("refuses a code holder who claims a paired device's id, a forged id, or a key it cannot sign with", async () => {
    const { a, b } = await twoDevices();
    await pair(a, b);
    const bridgeA = a.daemon.getSyncBridge();
    const bridgeB = b.daemon.getSyncBridge();
    if (!bridgeA || !bridgeB) throw new Error("sync not initialized");
    const realB = bridgeB.getIdentity();
    // Node ids are derived from the signing key on both devices.
    expect(realB.nodeId).toBe(syncNodeIdForKey(realB.ed25519PublicKeyPem));
    const pinsBefore = JSON.stringify(bridgeA.listPinnedPeers());
    const listedBefore = JSON.stringify(a.cfg.value.wave2.lanPeers);

    const attackerEd = generateKeyPairSync("ed25519");
    const attackerX = generateKeyPairSync("x25519");
    const pem = (k: { export: (o: { type: "spki"; format: "pem" }) => string | Buffer }): string =>
      k.export({ type: "spki", format: "pem" }).toString();
    const attackerSign = (payload: Buffer): string =>
      sign(null, payload, attackerEd.privateKey).toString("base64");

    /** Someone who has a fresh code from A posts a hand-built pairing request. */
    const attempt = async (claim: {
      nodeId: string;
      ed25519PublicKeyPem: string;
      x25519PublicKeyPem: string;
      sign: (payload: Buffer) => string;
    }): Promise<{ status: number; reason: string }> => {
      const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
      const { request } = await buildPairRequest({
        code: begun.code,
        label: "Not really B",
        endpoint: "",
        ...claim,
      });
      const res = await fetch(`${begun.endpoint}/sync/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = (await res.json()) as { reason?: string };
      // Whatever the outcome, the code is spent once its MAC checked out.
      expect(a.daemon.getSyncPairing().isOpen()).toBe(false);
      return { status: res.status, reason: body.reason ?? "" };
    };

    // 1. B's id with the attacker's own keys: the id is not derived from that key.
    const forgedId = await attempt({
      nodeId: realB.nodeId,
      ed25519PublicKeyPem: pem(attackerEd.publicKey),
      x25519PublicKeyPem: pem(attackerX.publicKey),
      sign: attackerSign,
    });
    expect(forgedId.status).toBe(400);
    expect(forgedId.reason).toMatch(/not derived from its signing key/);

    // 2. B's real public signing key (so the id matches) but the attacker cannot sign with it.
    const borrowedKey = await attempt({
      nodeId: realB.nodeId,
      ed25519PublicKeyPem: realB.ed25519PublicKeyPem,
      x25519PublicKeyPem: pem(attackerX.publicKey),
      sign: attackerSign,
    });
    expect(borrowedKey.status).toBe(400);
    expect(borrowedKey.reason).toMatch(/signature/);

    // 3. A second joiner that really holds B's signing key but brings new key-agreement keys
    //    (say a restored or cloned install): B is already paired, so nothing is replaced.
    const secondJoiner = await attempt({
      nodeId: realB.nodeId,
      ed25519PublicKeyPem: realB.ed25519PublicKeyPem,
      x25519PublicKeyPem: pem(attackerX.publicKey),
      sign: (payload) => bridgeB.signAsThisDevice(payload),
    });
    expect(secondJoiner.status).toBe(409);
    expect(secondJoiner.reason).toMatch(/already paired with different keys; unpair it first/);

    // The bridge itself never replaces a pin either.
    expect(() =>
      bridgeA.pinPeer({
        nodeId: realB.nodeId,
        label: "Replacement",
        ed25519PublicKeyPem: realB.ed25519PublicKeyPem,
        x25519PublicKeyPem: pem(attackerX.publicKey),
        pairedAt: new Date().toISOString(),
      }),
    ).toThrow(/already paired with different keys/);
    expect(() =>
      bridgeA.pinPeer({
        nodeId: "desktop-00000000000000000000000000000000",
        label: "Forged",
        ed25519PublicKeyPem: pem(attackerEd.publicKey),
        x25519PublicKeyPem: pem(attackerX.publicKey),
        pairedAt: new Date().toISOString(),
      }),
    ).toThrow(/not derived from its signing key/);

    // B's pin and listing on A are exactly as they were, and B still syncs.
    expect(JSON.stringify(bridgeA.listPinnedPeers())).toBe(pinsBefore);
    expect(JSON.stringify(a.cfg.value.wave2.lanPeers)).toBe(listedBefore);
    const memB = b.daemon.getMemoryStore();
    const memA = a.daemon.getMemoryStore();
    if (!memA || !memB) throw new Error("memory not initialized");
    const still = await memB.save({
      kind: "fact",
      text: "Recycling goes out on Thursday",
      provenanceClass: "owner_direct",
    });
    const round = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round.errors).toEqual([]);
    expect(memA.get(still.memory.id)?.text).toBe("Recycling goes out on Thursday");
  }, 60_000);

  it("pairs from the CLI: pair-code refuses without the running daemon, pair joins a code", async () => {
    const { a } = await twoDevices();
    let stdout = "";
    let stderr = "";
    const io = {
      stdout: { write: (s: string) => ((stdout += s), true) },
      stderr: { write: (s: string) => ((stderr += s), true) },
    };

    // A standalone daemon dies when the command ends, so it can never show a usable code.
    expect(await runCli(["sync", "pair-code", "--standalone"], io)).toBe(1);
    expect(stderr).toMatch(/running daemon/);

    await a.cfg.update({
      listeners: {
        ...a.cfg.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await a.daemon.syncListenersFromConfig();
    const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");

    const dirC = await mkdtemp(join(tmpdir(), "astra-pair-cli-"));
    tempDirs.push(dirC);
    stdout = "";
    stderr = "";
    const code = await runCli(
      [
        "sync",
        "pair",
        "--standalone",
        "--endpoint",
        begun.endpoint,
        "--code",
        begun.code,
        "--json",
      ],
      {
        ...io,
        createDaemon: () =>
          new AstraDaemon({
            dataDirOverride: dirC,
            workspaceDirOverride: dirC,
            encryptionPassphrase: "pair-test-cli",
            startIpcServer: false,
            skipBackgroundTimers: true,
          }),
      },
    );
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const joined = JSON.parse(stdout) as PairedDeviceInfo;
    expect(joined.nodeId).toBe(begun.nodeId);
    expect(joined.fingerprint).toBe(begun.fingerprint);
    expect(a.cfg.value.wave2.lanPeers).toHaveLength(1);
    expect(existsSync(join(dirC, "sync-identity.enc"))).toBe(true);
  }, 60_000);
});
