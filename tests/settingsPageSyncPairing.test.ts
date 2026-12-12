import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigStore } from "../src/core/config.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import type {
  PairedDeviceInfo,
  PairingCodeInfo,
  PendingOutgoingPairing,
} from "../src/core/sync/syncPairing.ts";
import {
  openSettingsPage,
  submitButton,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * E2E Sync Pairing UI in Settings (`src/renderer/src/settings/syncPairing.ts`), driven on the real
 * Settings page (`tests/helpers/rendererHarness.ts`) backed by a real `AstraDaemon` and paired
 * against a second real `AstraDaemon` over loopback `/sync`.
 */

let page: SettingsPage | null = null;
const cleanups: (() => Promise<void>)[] = [];

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

interface PeerDaemon {
  daemon: AstraDaemon;
  cfg: ConfigStore;
  dir: string;
}

/**
 * Starts a second independent real `AstraDaemon` in its own temp data directory.
 * Imported dynamically AFTER `openSettingsPage()` so it shares the fresh module graph.
 */
async function startSecondDaemon(name: string): Promise<PeerDaemon> {
  const dir = await mkdtemp(join(tmpdir(), `astra-sync-ui-peer-${name}-`));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { ConfigStore: CfgStore } = await import("../src/core/config.ts");
  const { AstraDaemon: Daemon } = await import("../src/daemon/runtime.ts");
  const cfg = new CfgStore(join(dir, "config.json"));
  const daemon = new Daemon({
    dataDirOverride: dir,
    workspaceDirOverride: dir,
    config: cfg,
    encryptionPassphrase: `sync-ui-peer-${name}`,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { daemon, cfg, dir };
}

async function rpc<T>(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`RPC ${method} is not registered.`);
  return (await handler(params, { emitEvent: () => undefined })) as T;
}

async function startPeerSyncListener(peer: PeerDaemon): Promise<string> {
  await peer.cfg.update({
    listeners: {
      ...peer.cfg.value.listeners,
      sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
    },
  });
  await peer.daemon.syncListenersFromConfig();
  return peer.daemon.getListenersStatus().sync?.baseUrl ?? "";
}

function peerRow(settings: SettingsPage, text: string): HTMLElement {
  const rows = settings
    .queryAll<HTMLElement>("#sync-peers-list > li")
    .filter((row) => (row.textContent ?? "").includes(text));
  if (rows.length !== 1) {
    throw new Error(`${rows.length} rows of #sync-peers-list match "${text}".`);
  }
  return rows[0] as HTMLElement;
}

describe("Settings: Encrypted LAN Sync Pairing UI (real page + real AstraDaemons)", () => {
  it("keeps /sync listener off by default, creates no sync identity on load, and enforces LAN opt-in & bind host rules", async () => {
    const settings = await open({ daemon: true });

    // Default-off state: zero sync identity created just by opening Settings.
    expect(settings.config.value.listeners.sync.enabled).toBe(false);
    expect(settings.config.value.listeners.sync.lanOptIn).toBe(false);
    expect(settings.input("sync-listener-enabled").checked).toBe(false);
    expect(settings.input("sync-listener-lan").checked).toBe(false);
    expect(settings.input("sync-listener-host").value).toBe("127.0.0.1");
    expect(settings.input("sync-listener-port").value).toBe("47825");
    expect(settings.isShown("sync-local-identity-row")).toBe(false);
    expect(settings.isShown("sync-pair-code-banner")).toBe(false);
    expect(settings.isShown("sync-pending-incoming-banner")).toBe(false);
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(false);
    expect(settings.buttonById("sync-run-now-btn").disabled).toBe(true);
    expect(settings.text("sync-peers-list")).toContain("No paired devices yet.");
    expect(existsSync(join(settings.dataDir, "sync-identity.enc"))).toBe(false);

    // Refreshing status still creates no sync identity.
    settings.click("sync-pair-refresh-btn");
    await settings.settle();
    expect(existsSync(join(settings.dataDir, "sync-identity.enc"))).toBe(false);

    // Clicking Generate pairing code while listener is off reports a clear inline error & creates no identity.
    settings.click("sync-pair-begin-btn");
    await settings.settle();
    expect(settings.text("sync-action-status")).toMatch(/Turn on this device's \/sync listener/);
    expect(settings.byId("sync-action-status").classList.contains("failed")).toBe(true);
    expect(existsSync(join(settings.dataDir, "sync-identity.enc"))).toBe(false);

    // Binding to a private LAN IP without explicit LAN opt-in is refused clearly.
    settings.fill("sync-listener-host", "192.168.1.50");
    await settings.settle();
    expect(settings.text("sync-action-status")).toMatch(/lanOptIn/i);
    expect(settings.byId("sync-action-status").classList.contains("failed")).toBe(true);
    expect(settings.input("sync-listener-host").value).toBe("127.0.0.1");
    expect(settings.config.value.listeners.sync.host).toBe("127.0.0.1");

    // Unspecified & public addresses are refused even with LAN opt-in.
    settings.setChecked("sync-listener-lan", true);
    await settings.settle();
    settings.fill("sync-listener-host", "0.0.0.0");
    await settings.settle();
    expect(settings.byId("sync-action-status").classList.contains("failed")).toBe(true);
    expect(settings.config.value.listeners.sync.host).toBe("127.0.0.1");

    // Disable LAN opt-in, pick ephemeral loopback port 0, and enable /sync listener.
    settings.setChecked("sync-listener-lan", false);
    await settings.settle();
    settings.fill("sync-listener-port", "0");
    await settings.settle();
    settings.setChecked("sync-listener-enabled", true);
    await settings.settle();

    expect(settings.config.value.listeners.sync.enabled).toBe(true);
    expect(settings.text("sync-listener-status")).toMatch(/^Running \(http:\/\/127\.0\.0\.1:\d+\)/);
    expect(settings.isShown("sync-local-identity-row")).toBe(true);
    expect(settings.text("sync-local-node-id")).toMatch(/^desktop-[0-9a-f]{32}$/);
    expect(settings.text("sync-local-fingerprint")).toMatch(/^[0-9a-f]{16}$/);
    // Zero private keys or PEM headers exposed anywhere in the rendered page. Read once: working
    // out what a whole section shows is the slowest reading the page has.
    const memorySectionText = settings.section("sec-memory").text();
    expect(memorySectionText).not.toContain("PRIVATE KEY");
    expect(memorySectionText).not.toContain("BEGIN PUBLIC KEY");
  }, 60_000);

  it("generates a pairing code in Settings UI, confirms incoming peer after fingerprint check, syncs memories, and unpairs cleanly", async () => {
    const settings = await open({ daemon: true });
    const daemonA = settings.daemon;
    if (!daemonA) throw new Error("expected daemon A");
    const peerB = await startSecondDaemon("joiner");

    // Enable /sync listener on ephemeral loopback port via Settings UI.
    settings.fill("sync-listener-port", "0");
    await settings.settle();
    settings.setChecked("sync-listener-enabled", true);
    await settings.settle();

    // Generate one-time pairing code in Settings UI.
    settings.click("sync-pair-begin-btn");
    await settings.settle();
    expect(settings.isShown("sync-pair-code-banner")).toBe(true);
    const shownCode = settings.text("sync-pair-code-value");
    const shownUrl = settings.text("sync-pair-code-endpoint");
    const shownFpA = settings.text("sync-pair-code-fingerprint");
    expect(shownCode).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(shownUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(shownFpA).toMatch(/^[0-9a-f]{16}$/);

    // Copy button writes pairing details to clipboard.
    settings.click("sync-pair-code-copy");
    await settings.settle();
    const copied = await settings.window.navigator.clipboard.readText();
    expect(copied).toContain(shownCode);
    expect(copied).toContain(shownUrl);
    expect(copied).toContain(shownFpA);

    // Peer B starts joining (step 1): verifies code & A's fingerprint, pins NOTHING yet.
    const outgoingB = await rpc<PendingOutgoingPairing>(peerB.daemon, "sync.pairJoinStart", {
      endpoint: shownUrl,
      code: shownCode,
      label: "Studio Laptop",
    });
    expect(outgoingB.nodeId).toBe(daemonA.getSyncStatus().nodeId);
    expect(outgoingB.fingerprint).toBe(shownFpA);
    expect(daemonA.getSyncStatus().pairedPeers).toBe(0);
    expect(peerB.daemon.getSyncStatus().pairedPeers).toBe(0);

    // Settings UI A automatically shows the incoming peer's fingerprint for explicit confirmation.
    await settings.until(
      () => settings.isShown("sync-pending-incoming-banner"),
      "incoming pairing confirmation prompt",
    );
    const nodeB = peerB.daemon.getSyncStatus().nodeId ?? "";
    const fpB = peerB.daemon.getSyncStatus().fingerprint ?? "";
    expect(settings.text("sync-incoming-peer")).toContain("Studio Laptop");
    expect(settings.text("sync-incoming-peer")).toContain(nodeB);
    expect(settings.text("sync-incoming-fingerprint")).toBe(fpB);
    // Consumed code message is cleared and replaced with incoming confirmation guidance.
    expect(settings.text("sync-action-status")).not.toContain("Pairing code active");
    expect(settings.text("sync-action-status")).toContain("Incoming device requested pairing");

    // Peer B confirms on its side (step 2): waits cleanly for A's explicit UI confirmation.
    const confirmPromiseB = rpc<PairedDeviceInfo>(peerB.daemon, "sync.pairJoinConfirm", {
      ticket: outgoingB.ticket,
    });
    // Wait until A knows B has confirmed, while A STILL has 0 paired peers before user clicks Confirm.
    await settings.until(
      () => settings.text("sync-incoming-note").includes("other device has confirmed"),
      "peer B confirmation signal",
    );
    expect(daemonA.getSyncStatus().pairedPeers).toBe(0);

    // User clicks Confirm pairing in Settings UI A -> both sides finish pairing!
    settings.click("sync-incoming-confirm-btn");
    const pairedOnB = await confirmPromiseB;
    await settings.settle();
    expect(pairedOnB.nodeId).toBe(daemonA.getSyncStatus().nodeId);
    expect(pairedOnB.fingerprint).toBe(shownFpA);

    expect(settings.isShown("sync-pending-incoming-banner")).toBe(false);
    expect(settings.isShown("sync-pair-code-banner")).toBe(false);
    expect(settings.buttonById("sync-run-now-btn").disabled).toBe(false);
    const row = peerRow(settings, "Studio Laptop");
    expect(settings.text(row)).toContain(nodeB);
    expect(settings.text(row)).toContain(`fp ${fpB}`);
    expect(settings.text(row)).toContain("not synced yet");

    // Both sync-identity.enc files are sealed (no plaintext PEM keys).
    for (const dir of [settings.dataDir, peerB.dir]) {
      expect(existsSync(join(dir, "sync-identity.json"))).toBe(false);
      const sealed = await readFile(join(dir, "sync-identity.enc"), "utf8");
      expect(sealed).not.toContain("PRIVATE KEY");
      expect(sealed).not.toContain("PUBLIC KEY");
    }

    // Save a memory on A and a memory on B, sync via B, verify both directions & last-synced display.
    const savedA = await daemonA.getMemoryStore()?.save({
      kind: "fact",
      text: "Spare house key is under the terracotta pot",
      provenanceClass: "owner_direct",
    });
    const savedB = await peerB.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Laptop dock is Thunderbolt 4",
      provenanceClass: "owner_direct",
    });
    const syncResB = await rpc<{ syncedPeers: number; errors: string[] }>(peerB.daemon, "sync.run");
    expect(syncResB.errors).toEqual([]);
    expect(syncResB.syncedPeers).toBe(1);
    expect(peerB.daemon.getMemoryStore()?.get(savedA?.memory.id ?? "")?.text).toBe(
      "Spare house key is under the terracotta pot",
    );
    expect(daemonA.getMemoryStore()?.get(savedB?.memory.id ?? "")?.text).toBe(
      "Laptop dock is Thunderbolt 4",
    );

    await settings.until(
      () => settings.text(peerRow(settings, "Studio Laptop")).includes("last synced"),
      "last synced timestamp on A",
    );

    // Clicking Sync now on Settings UI A (where peer B is inbound-only) reports clear wording.
    settings.click("sync-run-now-btn");
    await settings.settle();
    expect(settings.byId("sync-action-status").classList.contains("failed")).toBe(false);
    expect(settings.text("sync-action-status")).toContain(
      "Paired devices without a /sync listener sync by dialing this device.",
    );

    // Unpair from Settings UI A removes peer cleanly and blocks future syncs from B.
    settings.click(settings.button("Unpair", peerRow(settings, "Studio Laptop")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Device unpaired");
    expect(settings.text("sync-peers-list")).toContain("No paired devices yet.");
    expect(settings.buttonById("sync-run-now-btn").disabled).toBe(true);
    expect(daemonA.getSyncStatus().pairedPeers).toBe(0);
    expect(settings.config.value.wave2.lanPeers).toEqual([]);

    const afterUnpair = await rpc<{ syncedPeers: number; errors: string[] }>(
      peerB.daemon,
      "sync.run",
    );
    expect(afterUnpair.syncedPeers).toBe(0);
    expect(afterUnpair.errors.join(" ")).toMatch(/revoked|not paired/);
  }, 60_000);

  it("joins another real AstraDaemon from Settings UI with explicit fingerprint confirmation, supports cancel & peer reject, and syncs manually", async () => {
    const settings = await open({ daemon: true });
    const daemonB = settings.daemon;
    if (!daemonB) throw new Error("expected daemon B");
    const peerA = await startSecondDaemon("host");
    const urlA = await startPeerSyncListener(peerA);

    // 1. Connect from Settings UI B, see A's fingerprint, then click Reject / Cancel -> pins nothing.
    const code1 = await rpc<PairingCodeInfo>(peerA.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });
    settings.fill("sync-join-endpoint", urlA);
    settings.fill("sync-join-code", code1.code);
    settings.fill("sync-join-label", "Desk PC");
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();

    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(true);
    expect(settings.input("sync-join-code").value).toBe("");
    expect(settings.text("sync-outgoing-peer")).toContain(code1.nodeId);
    expect(settings.text("sync-outgoing-endpoint")).toBe(urlA);
    expect(settings.text("sync-outgoing-fingerprint")).toBe(code1.fingerprint);
    expect(daemonB.getSyncStatus().pairedPeers).toBe(0);
    expect(peerA.daemon.getSyncStatus().pairedPeers).toBe(0);

    settings.click("sync-outgoing-cancel-btn");
    await settings.settle();
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(false);
    expect(settings.text("sync-join-status")).toContain("nothing was paired");
    expect(daemonB.getSyncStatus().pairedPeers).toBe(0);
    expect(peerA.daemon.getSyncStatus().pairedPeers).toBe(0);

    // 2. Host A rejects incoming peer -> Settings UI B rolls back cleanly and shows refusal inline.
    const code2 = await rpc<PairingCodeInfo>(peerA.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });
    settings.fill("sync-join-endpoint", urlA);
    settings.fill("sync-join-code", code2.code);
    settings.fill("sync-join-label", "Desk PC");
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(true);

    // Host A explicitly rejects before B confirms.
    const rejected = await rpc<{ rejected: boolean }>(peerA.daemon, "sync.pairRejectIncoming", {
      nodeId: daemonB.getSyncStatus().nodeId ?? "",
    });
    expect(rejected.rejected).toBe(true);

    settings.click("sync-outgoing-confirm-btn");
    await settings.settle();
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(false);
    expect(settings.text("sync-join-status")).toMatch(/rejected on the other device/i);
    expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);
    expect(daemonB.getSyncStatus().pairedPeers).toBe(0);
    expect(peerA.daemon.getSyncStatus().pairedPeers).toBe(0);

    // 3. Full mutual confirmation from Settings UI B + manual Sync now from B.
    const code3 = await rpc<PairingCodeInfo>(peerA.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });
    settings.fill("sync-join-endpoint", urlA);
    settings.fill("sync-join-code", code3.code.replace(/-/g, "").toLowerCase());
    settings.fill("sync-join-label", "Desk PC");
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(true);
    expect(settings.text("sync-outgoing-fingerprint")).toBe(code3.fingerprint);

    // Confirm on A first, then click Confirm & pair in Settings UI B.
    const confirmA = await rpc<{ status: string }>(peerA.daemon, "sync.pairConfirmIncoming", {
      nodeId: daemonB.getSyncStatus().nodeId ?? "",
    });
    expect(confirmA.status).toBe("awaiting_peer");

    settings.click("sync-outgoing-confirm-btn");
    await settings.settle();
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(false);
    expect(settings.stamp().text).toBe("Device paired");
    const rowA = peerRow(settings, code3.nodeId);
    expect(settings.text(rowA)).toContain(`fp ${code3.fingerprint}`);

    // Save a note on Host A and pull it using the Sync now button in Settings UI B.
    const noteA = await peerA.daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Backup NAS lives at rack slot 2",
      provenanceClass: "owner_direct",
    });
    settings.click("sync-run-now-btn");
    await settings.settle();
    expect(settings.stamp().text).toBe("Sync complete");
    expect(settings.text("sync-action-status")).toContain("Synced with 1 peer(s)");
    expect(daemonB.getMemoryStore()?.get(noteA?.memory.id ?? "")?.text).toBe(
      "Backup NAS lives at rack slot 2",
    );
    expect(settings.text(peerRow(settings, code3.nodeId))).toContain("last synced");
  }, 60_000);

  it("displays clear inline errors for invalid URL, malformed code, wrong code, and lockout after 5 failed guesses", async () => {
    const settings = await open({ daemon: true });
    const peerA = await startSecondDaemon("lockout-host");
    const urlA = await startPeerSyncListener(peerA);
    const codeInfo = await rpc<PairingCodeInfo>(peerA.daemon, "sync.pairBegin", {
      requireLocalConfirm: true,
    });

    // Empty submit reports inline error without calling IPC.
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.text("sync-join-status")).toMatch(/Enter the other device's \/sync URL/);
    expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);
    expect(settings.calls("settings:sync-pair-join-start")).toEqual([]);

    // Public URL is refused clearly.
    settings.fill("sync-join-endpoint", "https://example.com:47825");
    settings.fill("sync-join-code", codeInfo.code);
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.text("sync-join-status")).toMatch(/loopback, a private LAN, or Tailscale/);
    expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);

    // Malformed short code is refused clearly.
    settings.fill("sync-join-endpoint", urlA);
    settings.fill("sync-join-code", "1234");
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.text("sync-join-status")).toMatch(/12 letters and digits/);
    expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);

    // 5 wrong codes -> each shows wrong-code error; 6th attempt (even with the real code!) is locked out.
    const wrongCode = codeInfo.code === "0000-0000-0000" ? "1111-1111-1111" : "0000-0000-0000";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      settings.fill("sync-join-endpoint", urlA);
      settings.fill("sync-join-code", wrongCode);
      settings.click(submitButton(settings.byId("sync-pair-join-form")));
      await settings.settle();
      expect(settings.text("sync-join-status"), `attempt ${attempt}`).toMatch(
        /Pairing code did not match/,
      );
      expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);
    }

    // Host A status reflects 5 failed attempts and 1 locked-out source.
    expect(peerA.daemon.getSyncStatus().activeCode).toMatchObject({
      failedAttempts: 5,
      lockedOutSources: 1,
    });

    // 6th attempt with the real code from the same address is locked out (HTTP 429).
    settings.fill("sync-join-endpoint", urlA);
    settings.fill("sync-join-code", codeInfo.code);
    settings.click(submitButton(settings.byId("sync-pair-join-form")));
    await settings.settle();
    expect(settings.text("sync-join-status")).toMatch(/Too many wrong pairing codes/);
    expect(settings.byId("sync-join-status").classList.contains("failed")).toBe(true);
    expect(settings.isShown("sync-pending-outgoing-banner")).toBe(false);
    expect(peerA.daemon.getSyncStatus().pairedPeers).toBe(0);
    expect(settings.daemon?.getSyncStatus().pairedPeers).toBe(0);
  }, 60_000);
});
