import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { SyncRecord } from "../src/core/peerSync.ts";
import { syncNodeIdForKey } from "../src/core/sync/memorySyncBridge.ts";
import {
  buildPairConfirm,
  buildPairRequest,
  pairingGuessSource,
  type PairedDeviceInfo,
  type PairingCodeInfo,
} from "../src/core/sync/syncPairing.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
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
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

interface Device {
  daemon: AstraDaemon;
  cfg: ConfigStore;
  dir: string;
  workspace: string;
  name: string;
}

/** Starts a daemon on a fresh data dir, or (with `dir`) restarts one on an existing data dir. */
async function makeDevice(name: string, workspace: string, existingDir?: string): Promise<Device> {
  const dir = existingDir ?? (await mkdtemp(join(tmpdir(), `astra-pair-${name}-`)));
  if (!existingDir) tempDirs.push(dir);
  // The daemon loads it: her settings are sealed, and only the daemon holds the key.
  const cfg = new ConfigStore(join(dir, "config.json"));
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
  return { daemon, cfg, dir, workspace, name };
}

/** Stops a device's daemon and starts a new one on the same data dir (a restart). */
async function restart(dev: Device): Promise<Device> {
  await dev.daemon.stop();
  running.splice(running.indexOf(dev.daemon), 1);
  return makeDevice(dev.name, dev.workspace, dev.dir);
}

async function listen(dev: Device): Promise<string> {
  await dev.cfg.update({
    listeners: {
      ...dev.cfg.value.listeners,
      sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
    },
  });
  await dev.daemon.syncListenersFromConfig();
  return dev.daemon.getListenersStatus().sync?.baseUrl ?? "";
}

/** POSTs JSON from a chosen loopback source address, as a different host on the LAN would. */
function postFrom(
  localAddress: string,
  url: string,
  body: unknown,
): Promise<{ status: number; reason: string }> {
  const target = new URL(url);
  const payload = JSON.stringify(body);
  return new Promise((resolvePost, rejectPost) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        localAddress,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          let reason: string;
          try {
            reason = String((JSON.parse(text) as { reason?: unknown }).reason ?? "");
          } catch {
            reason = text;
          }
          resolvePost({ status: res.statusCode ?? 0, reason });
        });
      },
    );
    req.on("error", rejectPost);
    req.end(payload);
  });
}

/**
 * A loopback relay in front of A's listener, standing in for the network between the devices.
 * `beforeConfirm` runs just before B's confirmation is passed on; `dropConfirmAnswer` passes the
 * confirmation to A and then cuts B's connection instead of returning A's answer.
 */
async function startRelay(
  target: string,
  hooks: { beforeConfirm?: () => void; dropConfirmAnswer?: boolean },
): Promise<{ url: string; close: () => Promise<void> }> {
  const relay = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const confirming = req.url === "/sync/pair/confirm";
      if (confirming) hooks.beforeConfirm?.();
      const upstream = await fetch(`${target}${req.url ?? ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const text = await upstream.text();
      if (confirming && hooks.dropConfirmAnswer) {
        req.socket.destroy();
        return;
      }
      res.writeHead(upstream.status, { "Content-Type": "application/json" });
      res.end(text);
    })();
  });
  await new Promise<void>((resolveListen) => relay.listen(0, "127.0.0.1", resolveListen));
  const { port } = relay.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        relay.closeAllConnections();
        relay.close(() => resolveClose());
      }),
  };
}

async function twoDevices(): Promise<{ a: Device; b: Device }> {
  const workspace = await mkdtemp(join(tmpdir(), "astra-pair-ws-"));
  tempDirs.push(workspace);
  return { a: await makeDevice("a", workspace), b: await makeDevice("b", workspace) };
}

/** What the user does: turn on A's loopback /sync listener, show a code on A, type it on B. */
async function pair(
  a: Device,
  b: Device,
): Promise<{ begun: PairingCodeInfo; joined: PairedDeviceInfo }> {
  await listen(a);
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
    const fromBId = fromB?.memory.id ?? "";
    expect(a.daemon.getMemoryStore()?.get(fromBId)?.syncOriginNodeId).toBe(nodeB);

    // Forget on A -> gone on B.
    await a.daemon.getMemoryStore()?.forget(savedId);
    const round3 = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round3.errors).toEqual([]);
    expect(b.daemon.getMemoryStore()?.get(savedId)).toBeUndefined();

    // Forget on B -> gone on A (A had not pinned or changed its copy).
    expect(a.daemon.getMemoryStore()?.get(fromBId)?.pinned).not.toBe(true);
    await b.daemon.getMemoryStore()?.forget(fromBId);
    const round4 = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round4.errors).toEqual([]);
    expect(a.daemon.getMemoryStore()?.get(fromBId)).toBeUndefined();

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
  }, 120_000);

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

    // B is compromised. Its engine signs records aimed at A's memory, by key and by body id,
    // straight into an envelope for A: a compromised device skips its own bridge, which would
    // otherwise send a newer forget for engine records it holds no memory for.
    const engB = b.daemon.getSyncEngine();
    if (!engB) throw new Error("B sync engine missing");
    const nodeB = b.daemon.getSyncStatus().nodeId ?? "";
    const hostile = (key: string, text: string): SyncRecord => ({
      key,
      namespace: "memory",
      value: { id: victim.memory.id, kind: "fact", text },
      updatedAtMs: Date.now() + 60_000,
      originNodeId: nodeB,
      deleted: false,
    });
    // ...followed, in the same envelope, by an ordinary record.
    const ok1 = await memB.save({
      kind: "fact",
      text: "Plants need water on Sundays",
      provenanceClass: "owner_direct",
    });
    await rpc(b.daemon, "sync.push");
    const ok1Record = engB.get("memory", ok1.memory.id);
    if (!ok1Record) throw new Error("B did not stage its own memory");
    const hostileEnvelope = engB.exportEncryptedEnvelope(
      [
        hostile(victim.memory.id, "Router admin page moved to http://198.51.100.7"),
        hostile("innocent-key", "Router admin page moved to http://198.51.100.8"),
        ok1Record,
      ],
      { recipientNodeId: nodeA },
    );
    const hostileRes = await rpc<{ ok: boolean; applied: number }>(
      a.daemon,
      "sync.importEnvelope",
      { envelope: hostileEnvelope },
    );
    expect(hostileRes.ok).toBe(true);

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
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);

  it("shows a pairing code from the running daemon over its socket, and another device pairs with it", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "astra-pair-sock-ws-"));
    tempDirs.push(workspace);
    const dir = await mkdtemp(join(tmpdir(), "astra-pair-sock-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "astra.sock");
    const tokenFile = join(dir, "astra.token");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: workspace,
      config: cfg,
      encryptionPassphrase: "pair-test-socket",
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    running.push(daemon);
    const a: Device = { daemon, cfg, dir, workspace, name: "a" };
    const b = await makeDevice("b", workspace);
    const listenerUrl = await listen(a);

    let stdout = "";
    let stderr = "";
    const io = {
      stdout: { write: (s: string) => ((stdout += s), true) },
      stderr: { write: (s: string) => ((stderr += s), true) },
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
    };
    // Shown for a person: the code and the command to type on the other device.
    expect(await runCli(["sync", "pair-code"], io)).toBe(0);
    expect(stderr).toBe("");
    const shown = /^Pairing code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}) \(until /.exec(stdout);
    expect(shown).not.toBeNull();
    expect(stdout).toContain(
      `astra sync pair --endpoint ${listenerUrl} --code ${shown?.[1] ?? ""}`,
    );
    const shownFingerprint = /This device's key fingerprint: (\S+)/.exec(stdout)?.[1];
    expect(shownFingerprint).toBeTruthy();

    // Asked again (as JSON), the running daemon opens a fresh code; the other device types it.
    stdout = "";
    expect(await runCli(["sync", "pair-code", "--json"], io)).toBe(0);
    const info = JSON.parse(stdout) as PairingCodeInfo;
    expect(info.endpoint).toBe(listenerUrl);
    const joined = await rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoin", {
      endpoint: info.endpoint,
      code: info.code,
      label: "Laptop",
    });
    expect(joined.nodeId).toBe(a.daemon.getSyncStatus().nodeId);
    expect(joined.fingerprint).toBe(info.fingerprint);
    expect(info.fingerprint).toBe(shownFingerprint);
    expect(a.cfg.value.wave2.lanPeers).toMatchObject([
      { id: b.daemon.getSyncStatus().nodeId, label: "Laptop" },
    ]);

    // With no daemon answering on the socket, it says what is needed instead.
    stdout = "";
    stderr = "";
    const missing = join(dir, "nobody.sock");
    expect(
      await runCli(["sync", "pair-code"], {
        ...io,
        createClient: () => new DaemonIpcClient({ socketPath: missing, tokenFile }),
      }),
    ).toBe(1);
    expect(stderr).toMatch(/needs the running daemon/);
    expect(stdout).toBe("");
  }, 120_000);

  it("locks out only the address that keeps guessing; the user's device still pairs with the code", async () => {
    const { a, b } = await twoDevices();
    await listen(a);
    const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
    const guesserEd = generateKeyPairSync("ed25519");
    const guesserX = generateKeyPairSync("x25519");
    const edPem = guesserEd.publicKey.export({ type: "spki", format: "pem" }).toString();
    const { request: wrongCode } = await buildPairRequest({
      code: begun.code === "0000-0000-0000" ? "1111-1111-1111" : "0000-0000-0000",
      nodeId: syncNodeIdForKey(edPem),
      label: "Guesser",
      ed25519PublicKeyPem: edPem,
      x25519PublicKeyPem: guesserX.publicKey.export({ type: "spki", format: "pem" }).toString(),
      endpoint: "",
      sign: (payload) => sign(null, payload, guesserEd.privateKey).toString("base64"),
    });
    const url = `${begun.endpoint}/sync/pair`;

    // Junk costs nobody a try.
    for (let i = 0; i < 8; i += 1) {
      expect((await postFrom("127.0.0.2", url, { not: "a pairing request" })).status).toBe(400);
    }
    // Wrong codes from one host: that host is shut out after five, the window stays open.
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1)
      statuses.push((await postFrom("127.0.0.2", url, wrongCode)).status);
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429, 429]);
    expect(a.daemon.getSyncPairing().isOpen()).toBe(true);

    // The user's own device, on another address, still pairs with the code on the screen.
    const joined = await rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoin", {
      endpoint: begun.endpoint,
      code: begun.code,
    });
    expect(joined.nodeId).toBe(begun.nodeId);
  }, 120_000);

  it("pins the joining device only once it confirms it verified this device", async () => {
    const { a, b } = await twoDevices();
    await listen(a);
    const bridgeB = b.daemon.ensureSyncSubsystem().bridge;
    const meB = bridgeB.getIdentity();
    const signB = (payload: Buffer): string => bridgeB.signAsThisDevice(payload);
    const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
    const { request, codeKey } = await buildPairRequest({
      code: begun.code,
      nodeId: meB.nodeId,
      label: "Laptop",
      ed25519PublicKeyPem: meB.ed25519PublicKeyPem,
      x25519PublicKeyPem: meB.x25519PublicKeyPem,
      endpoint: "",
      sign: signB,
    });
    const answer = await postFrom("127.0.0.1", `${begun.endpoint}/sync/pair`, request);
    expect(answer.status).toBe(200);

    // B has not confirmed (say it could not verify A's answer): A has paired nothing yet.
    const bridgeA = a.daemon.getSyncBridge();
    if (!bridgeA) throw new Error("sync not initialized on A");
    expect(bridgeA.listPinnedPeers()).toEqual([]);
    expect(a.cfg.value.wave2.lanPeers).toEqual([]);

    // A confirmation not signed by B's key is refused and changes nothing.
    const intruder = generateKeyPairSync("ed25519");
    const forged = buildPairConfirm({
      codeKey,
      request,
      responderNodeId: begun.nodeId,
      sign: (payload) => sign(null, payload, intruder.privateKey).toString("base64"),
    });
    expect(
      (await postFrom("127.0.0.1", `${begun.endpoint}/sync/pair/confirm`, forged)).status,
    ).toBe(403);
    expect(bridgeA.listPinnedPeers()).toEqual([]);

    // B confirms after checking A's answer: only now does A pin and list B.
    const confirm = buildPairConfirm({
      codeKey,
      request,
      responderNodeId: begun.nodeId,
      sign: signB,
    });
    expect(
      (await postFrom("127.0.0.1", `${begun.endpoint}/sync/pair/confirm`, confirm)).status,
    ).toBe(200);
    expect(bridgeA.listPinnedPeers().map((p) => p.nodeId)).toEqual([meB.nodeId]);
    expect(a.cfg.value.wave2.lanPeers.map((p) => p.id)).toEqual([meB.nodeId]);
    // The confirmation is single-use.
    expect(
      (await postFrom("127.0.0.1", `${begun.endpoint}/sync/pair/confirm`, confirm)).status,
    ).toBe(404);
  }, 120_000);

  it("pairs nothing on either side when the code is cancelled before the joiner confirms", async () => {
    const { a, b } = await twoDevices();
    const realUrl = await listen(a);
    // The user cancels on A just before B's confirmation lands.
    const relay = await startRelay(realUrl, {
      beforeConfirm: () => a.daemon.getSyncPairing().cancel(),
    });
    try {
      const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
      await expect(
        rpc(b.daemon, "sync.pairJoin", { endpoint: relay.url, code: begun.code }),
      ).rejects.toThrow(/did not accept the confirmation, so nothing was paired/);
    } finally {
      await relay.close();
    }
    // B undid its own pin and listing of A; A never made any.
    expect(a.daemon.getSyncBridge()?.listPinnedPeers()).toEqual([]);
    expect(b.daemon.getSyncBridge()?.listPinnedPeers()).toEqual([]);
    expect(a.cfg.value.wave2.lanPeers).toEqual([]);
    expect(b.cfg.value.wave2.lanPeers).toEqual([]);
  }, 120_000);

  it("keeps the joiner's pin when A took the confirmation but its answer was lost", async () => {
    const { a, b } = await twoDevices();
    const realUrl = await listen(a);
    // A receives and accepts B's confirmation, but the connection drops before B hears back.
    const relay = await startRelay(realUrl, { dropConfirmAnswer: true });
    try {
      const begun = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
      await expect(
        rpc(b.daemon, "sync.pairJoin", { endpoint: relay.url, code: begun.code }),
      ).rejects.toThrow(/Could not tell whether .* accepted .* This device kept the pairing/);
    } finally {
      await relay.close();
    }
    // Both sides are paired, not A alone; B is told to check rather than silently undoing.
    const nodeA = a.daemon.getSyncStatus().nodeId ?? "";
    const nodeB = b.daemon.getSyncStatus().nodeId ?? "";
    expect(
      a.daemon
        .getSyncBridge()
        ?.listPinnedPeers()
        .map((p) => p.nodeId),
    ).toEqual([nodeB]);
    expect(
      b.daemon
        .getSyncBridge()
        ?.listPinnedPeers()
        .map((p) => p.nodeId),
    ).toEqual([nodeA]);
    // B's listing points at the relay; point it at A itself, then the pair syncs.
    await b.cfg.update({
      wave2: {
        ...b.cfg.value.wave2,
        lanPeers: b.cfg.value.wave2.lanPeers.map((p) => ({ ...p, endpoint: realUrl })),
      },
    });
    const saved = await a.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Wi-Fi password is on the fridge",
      provenanceClass: "owner_direct",
    });
    const round = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round.errors).toEqual([]);
    expect(b.daemon.getMemoryStore()?.get(saved?.memory.id ?? "")?.text).toBe(
      "Wi-Fi password is on the fridge",
    );
  }, 120_000);

  it("refuses a code once it is cancelled or has expired", async () => {
    const { a, b } = await twoDevices();
    await listen(a);
    const first = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
    expect(await rpc(a.daemon, "sync.pairCancel")).toEqual({ cancelled: true });
    await expect(
      rpc(b.daemon, "sync.pairJoin", { endpoint: first.endpoint, code: first.code }),
    ).rejects.toThrow(/No pairing is in progress/);

    const second = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin");
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 6 * 60_000);
    try {
      await expect(
        rpc(b.daemon, "sync.pairJoin", { endpoint: second.endpoint, code: second.code }),
      ).rejects.toThrow(/No pairing is in progress/);
    } finally {
      clock.mockRestore();
    }
    expect(a.daemon.getSyncBridge()?.listPinnedPeers()).toEqual([]);
    expect(b.daemon.getSyncBridge()?.listPinnedPeers()).toEqual([]);
    expect(a.cfg.value.wave2.lanPeers).toEqual([]);
    expect(b.cfg.value.wave2.lanPeers).toEqual([]);
  }, 120_000);

  it("re-announces a forget after the device that made it restarts", async () => {
    const { a, b } = await twoDevices();
    await pair(a, b);
    const saved = await a.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Spare key is with the neighbour",
      provenanceClass: "owner_direct",
    });
    const id = saved?.memory.id ?? "";
    await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(b.daemon.getMemoryStore()?.get(id)?.text).toBe("Spare key is with the neighbour");

    // A forgets and records the forget, then restarts before B next syncs.
    await a.daemon.getMemoryStore()?.forget(id);
    await rpc(a.daemon, "sync.push");
    const a2 = await restart(a);
    const url = await listen(a2);
    a2.daemon.ensureSyncSubsystem();
    // A's listener came back on a new port; B's Settings entry is pointed at it.
    await b.cfg.update({
      wave2: {
        ...b.cfg.value.wave2,
        lanPeers: b.cfg.value.wave2.lanPeers.map((p) => ({ ...p, endpoint: url })),
      },
    });

    const round = await rpc<SyncPeersResult>(b.daemon, "sync.syncPeers");
    expect(round.errors).toEqual([]);
    expect(b.daemon.getMemoryStore()?.get(id)).toBeUndefined();
  }, 120_000);

  it("supports two-step mutual confirmation over RPC (requireLocalConfirm + startJoin/confirmJoin/confirmIncoming/rejectIncoming)", async () => {
    const { a, b } = await twoDevices();
    await listen(a);

    const waitForJoinerConfirmed = async (expectedNodeId: string, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const pending = a.daemon.getSyncStatus().pendingIncoming;
        if (pending?.nodeId === expectedNodeId && pending.joinerConfirmed) {
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(
        `Timed out waiting for A to receive joiner confirmation from ${expectedNodeId} (last=${JSON.stringify(a.daemon.getSyncStatus().pendingIncoming)})`,
      );
    };

    // 1. Explicit rejection on A aborts pairing and leaves both sides with zero pins.
    const begun1 = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });
    const pending1 = await rpc<{ ticket: string; nodeId: string; fingerprint: string }>(
      b.daemon,
      "sync.pairJoinStart",
      { endpoint: begun1.endpoint, code: begun1.code, label: "Laptop" },
    );
    const bNodeId = b.daemon.getSyncStatus().nodeId ?? "";
    expect(pending1.nodeId).toBe(begun1.nodeId);
    expect(pending1.fingerprint).toBe(begun1.fingerprint);
    expect(a.daemon.getSyncStatus().pendingIncoming?.nodeId).toBe(bNodeId);
    expect(a.daemon.getSyncStatus().pairedPeers).toBe(0);
    expect(b.daemon.getSyncStatus().pairedPeers).toBe(0);

    const confirmPending1 = rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoinConfirm", {
      ticket: pending1.ticket,
    });
    await waitForJoinerConfirmed(bNodeId);
    expect(
      await rpc<{ rejected: boolean }>(a.daemon, "sync.pairRejectIncoming", {
        nodeId: bNodeId,
      }),
    ).toEqual({ rejected: true });
    await expect(confirmPending1).rejects.toThrow(/rejected on the other device/i);
    expect(a.daemon.getSyncStatus().pairedPeers).toBe(0);
    expect(b.daemon.getSyncStatus().pairedPeers).toBe(0);

    // 2. Mutual confirm when B confirms first and A confirms after: both pin cleanly & sync.
    const begun2 = await rpc<PairingCodeInfo>(a.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });
    const pending2 = await rpc<{ ticket: string; nodeId: string; fingerprint: string }>(
      b.daemon,
      "sync.pairJoinStart",
      { endpoint: begun2.endpoint, code: begun2.code, label: "Laptop" },
    );
    const confirmPending2 = rpc<PairedDeviceInfo>(b.daemon, "sync.pairJoinConfirm", {
      ticket: pending2.ticket,
    });
    await waitForJoinerConfirmed(bNodeId);
    expect(a.daemon.getSyncStatus().pairedPeers).toBe(0);
    const confirmedOnA = await rpc<{ status: string; peer?: PairedDeviceInfo }>(
      a.daemon,
      "sync.pairConfirmIncoming",
      { nodeId: bNodeId },
    );
    expect(confirmedOnA.status).toBe("paired");
    const confirmedOnB = await confirmPending2;
    expect(confirmedOnB.nodeId).toBe(begun2.nodeId);
    expect(a.daemon.getSyncStatus().pairedPeers).toBe(1);
    expect(b.daemon.getSyncStatus().pairedPeers).toBe(1);
  }, 120_000);
});

describe("pairingGuessSource", () => {
  it("counts wrong codes per exact address, so a neighbour in the same IPv6 /64 cannot lock out the user's device", () => {
    expect(pairingGuessSource("192.168.1.20")).toBe("192.168.1.20");
    expect(pairingGuessSource("::ffff:192.168.1.20")).toBe("192.168.1.20");
    expect(pairingGuessSource("192.168.1.21")).not.toBe(pairingGuessSource("192.168.1.20"));
    expect(pairingGuessSource("2001:DB8:1:2::5")).toBe("2001:db8:1:2::5");
    expect(pairingGuessSource("2001:db8:1:2::6")).not.toBe(pairingGuessSource("2001:db8:1:2::5"));
    expect(pairingGuessSource("")).toBe("unknown");
  });
});
