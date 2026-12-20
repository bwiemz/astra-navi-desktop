import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_TOKENS_SEALED_FILE,
  PortalTokenStore,
  probeWaylandPortalCapabilities,
  XdgDesktopPortalAdapter,
  type DbusDict,
  type DbusValue,
  type PortalDbusClient,
  type PortalRequestResponse,
} from "../src/core/platform/xdgPortal.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function unwrapVariant(v: DbusValue | undefined): unknown {
  if (typeof v === "object" && v !== null && "value" in v && "signature" in v) {
    return (v as { value: unknown }).value;
  }
  return v;
}

interface MockPortalTrace {
  consentDialogCount: number;
  issuedTokens: string[];
  selectDevicesOpts: Record<string, unknown>[];
  selectSourcesOpts: Record<string, unknown>[];
  connectToEisCalls: string[];
}

function createMockWaylandPortalBus(options: {
  includeInputCapture?: boolean;
  includeConnectToEis?: boolean;
  remoteDesktopVersion?: number;
  trace?: MockPortalTrace;
  validTokens?: Set<string>;
}): PortalDbusClient {
  const trace: MockPortalTrace = options.trace ?? {
    consentDialogCount: 0,
    issuedTokens: [],
    selectDevicesOpts: [],
    selectSourcesOpts: [],
    connectToEisCalls: [],
  };
  const validTokens = options.validTokens ?? new Set<string>();
  const rdVersion = options.remoteDesktopVersion ?? 2;
  const sessionHadValidToken = new Map<string, boolean>();
  let tokenSeq = validTokens.size;
  let open = true;

  const frontendXml = [
    "<node>",
    `  <interface name="${PORTAL_INTERFACES.ScreenCast}">`,
    '    <method name="CreateSession"/>',
    '    <method name="SelectSources"/>',
    '    <method name="Start"/>',
    "  </interface>",
    `  <interface name="${PORTAL_INTERFACES.GlobalShortcuts}"/>`,
    `  <interface name="${PORTAL_INTERFACES.RemoteDesktop}">`,
    '    <method name="CreateSession"/>',
    '    <method name="SelectDevices"/>',
    '    <method name="Start"/>',
    ...(options.includeConnectToEis !== false ? ['    <method name="ConnectToEIS"/>'] : []),
    "  </interface>",
    ...(options.includeInputCapture !== false
      ? [`  <interface name="${PORTAL_INTERFACES.InputCapture}"/>`]
      : []),
    `  <interface name="${PORTAL_INTERFACES.Background}"/>`,
    "</node>",
  ].join("\n");

  const gnomeImplXml = [
    "<node>",
    '  <interface name="org.freedesktop.impl.portal.ScreenCast"/>',
    '  <interface name="org.freedesktop.impl.portal.GlobalShortcuts"/>',
    '  <interface name="org.freedesktop.impl.portal.RemoteDesktop"/>',
    ...(options.includeInputCapture !== false
      ? ['  <interface name="org.freedesktop.impl.portal.InputCapture"/>']
      : []),
    "</node>",
  ].join("\n");

  return {
    uniqueName: ":1.42",
    get isOpen() {
      return open;
    },
    async call(dest, _path, iface, member, _sig, body) {
      if (iface === "org.freedesktop.DBus" && member === "ListNames") {
        return [["org.freedesktop.impl.portal.desktop.gnome"]];
      }
      if (iface === "org.freedesktop.DBus.Introspectable" && member === "Introspect") {
        return [dest === PORTAL_BUS_NAME ? frontendXml : gnomeImplXml];
      }
      if (iface === "org.freedesktop.DBus.Properties" && member === "Get") {
        const args = body ?? [];
        const targetIface = String(args[0] ?? "");
        const prop = String(args[1] ?? "");
        if (targetIface === PORTAL_INTERFACES.ScreenCast) {
          if (prop === "version") return [4];
          if (prop === "AvailableSourceTypes") return [3];
          if (prop === "AvailableCursorModes") return [3];
        }
        if (targetIface === PORTAL_INTERFACES.GlobalShortcuts && prop === "version") return [1];
        if (targetIface === PORTAL_INTERFACES.RemoteDesktop) {
          if (prop === "version") return [rdVersion];
          if (prop === "AvailableDeviceTypes") return [3];
        }
        if (targetIface === PORTAL_INTERFACES.InputCapture) {
          if (prop === "version") return [1];
          if (prop === "SupportedCapabilities") return [3];
        }
        if (targetIface === PORTAL_INTERFACES.Background && prop === "version") return [1];
        return [0];
      }
      if (iface === PORTAL_INTERFACES.RemoteDesktop && member === "ConnectToEIS") {
        const handle = String((body ?? [])[0] ?? "");
        trace.connectToEisCalls.push(handle);
        return [7];
      }
      return [];
    },
    async callPortalRequest(req): Promise<PortalRequestResponse> {
      const requestPath = `/org/freedesktop/portal/desktop/request/1_42/${req.handleToken}`;
      if (req.member === "CreateSession") {
        const opts = (req.body[0] ?? {}) as DbusDict;
        const sessTok = String(unwrapVariant(opts["session_handle_token"]) ?? "sess");
        const sessionHandle = `/org/freedesktop/portal/desktop/session/1_42/${sessTok}`;
        return { requestPath, responseCode: 0, results: { session_handle: sessionHandle } };
      }
      if (req.iface === PORTAL_INTERFACES.RemoteDesktop && req.member === "SelectDevices") {
        const sessionHandle = String(req.body[0] ?? "");
        const rawOpts = (req.body[1] ?? {}) as DbusDict;
        const plainOpts: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawOpts)) plainOpts[k] = unwrapVariant(v);
        trace.selectDevicesOpts.push(plainOpts);
        const presented =
          typeof plainOpts["restore_token"] === "string" ? plainOpts["restore_token"] : null;
        sessionHadValidToken.set(sessionHandle, Boolean(presented && validTokens.has(presented)));
        return { requestPath, responseCode: 0, results: {} };
      }
      if (req.iface === PORTAL_INTERFACES.ScreenCast && req.member === "SelectSources") {
        const rawOpts = (req.body[1] ?? {}) as DbusDict;
        const plainOpts: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawOpts)) plainOpts[k] = unwrapVariant(v);
        trace.selectSourcesOpts.push(plainOpts);
        return { requestPath, responseCode: 0, results: {} };
      }
      if (req.iface === PORTAL_INTERFACES.RemoteDesktop && req.member === "Start") {
        const sessionHandle = String(req.body[0] ?? "");
        const hasValid = sessionHadValidToken.get(sessionHandle) === true;
        if (!hasValid) {
          trace.consentDialogCount += 1;
        }
        tokenSeq += 1;
        const nextToken = `wayland_restore_tok_v${tokenSeq}_${randomBytes(4).toString("hex")}`;
        validTokens.add(nextToken);
        trace.issuedTokens.push(nextToken);
        return {
          requestPath,
          responseCode: 0,
          results: {
            streams: [[101, {}]],
            restore_token: nextToken,
          },
        };
      }
      return { requestPath, responseCode: 0, results: {} };
    },
    async addMatch() {},
    async removeMatch() {},
    onSignal() {
      return () => undefined;
    },
    close() {
      open = false;
    },
  };
}

describe("Phase v6.0 Track 2: Persistent Encrypted Wayland Portal Tokens & EIS/InputCapture Probing", () => {
  it("obeys CLM-60 zero cold-boot writes until a token is saved and seals tokens in portal-tokens.enc", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-portal-tokens-cold-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const store = new PortalTokenStore({ encryptedStore: enc });

    // Virgin read MUST write zero files
    expect(await store.getToken("gnome:sess-1", "RemoteDesktop")).toBeNull();
    expect(await store.listKeys()).toEqual([]);
    expect(existsSync(join(dataDir, PORTAL_TOKENS_SEALED_FILE))).toBe(false);
    expect(existsSync(join(dataDir, "portal-tokens.json"))).toBe(false);

    // Lazy write on save
    const secretToken = "portal_restore_token_secret_9941";
    await store.setToken("gnome:sess-1", "RemoteDesktop", secretToken);
    expect(existsSync(join(dataDir, PORTAL_TOKENS_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "portal-tokens.json"))).toBe(false);

    // Ciphertext-only on disk (zero plaintext token!)
    const rawOnDisk = await readFile(join(dataDir, PORTAL_TOKENS_SEALED_FILE), "utf8");
    const env = JSON.parse(rawOnDisk) as { alg?: string; context?: string };
    expect(env.alg).toBe("aes-256-gcm");
    expect(env.context).toBe(PORTAL_TOKENS_SEALED_FILE);
    expect(rawOnDisk).not.toContain(secretToken);

    // Fresh store instance reloads cleanly
    const reloaded = new PortalTokenStore({ encryptedStore: enc });
    expect(await reloaded.getToken("gnome:sess-1", "RemoteDesktop")).toBe(secretToken);
  });

  it("enforces RemoteDesktop.SelectDevices as sole restore_token owner and rotates tokens across Wayland restarts with ZERO second consent prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-portal-restart-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const key = randomBytes(32);

    const trace: MockPortalTrace = {
      consentDialogCount: 0,
      issuedTokens: [],
      selectDevicesOpts: [],
      selectSourcesOpts: [],
      connectToEisCalls: [],
    };
    const validTokens = new Set<string>();
    const gnomeEnv: NodeJS.ProcessEnv = {
      XDG_CURRENT_DESKTOP: "ubuntu:GNOME",
      XDG_SESSION_TYPE: "wayland",
      XDG_SESSION_ID: "session-42",
      WAYLAND_DISPLAY: "wayland-0",
    };

    // --- Boot 1: First combined RemoteDesktop+ScreenCast session prompts once & seals token v1 ---
    const adapter1 = new XdgDesktopPortalAdapter({
      env: gnomeEnv,
      exists: () => false,
      portalBus: createMockWaylandPortalBus({ trace, validTokens }),
      encryptedStore: new EncryptedStore({ dataDir, key }),
    });
    expect(adapter1.tokenStorageKey()).toBe("gnome:session-42");

    const run1 = await adapter1.createCombinedRemoteDesktopScreenCastSession();
    expect(run1.ok).toBe(true);
    if (!run1.ok) throw new Error(run1.reason);
    expect(run1.data.nodeIds).toEqual([101]);
    expect(run1.data.restoreToken).toBe(trace.issuedTokens[0]);
    expect(trace.consentDialogCount).toBe(1);

    // Spec check: ScreenCast.SelectSources MUST NOT receive restore_token or persist_mode!
    expect(trace.selectDevicesOpts[0]).toHaveProperty("persist_mode", 2);
    expect(trace.selectSourcesOpts[0]).not.toHaveProperty("restore_token");
    expect(trace.selectSourcesOpts[0]).not.toHaveProperty("persist_mode");

    // ConnectToEIS works cleanly on active session handle
    const eisRes = await adapter1.connectToEis(run1.data.sessionHandle);
    expect(eisRes.ok).toBe(true);
    expect(trace.connectToEisCalls).toEqual([run1.data.sessionHandle]);

    await adapter1.dispose();

    // --- Boot 2: Simulated Wayland/app restart with fresh adapter & EncryptedStore ---
    const adapter2 = new XdgDesktopPortalAdapter({
      env: gnomeEnv,
      exists: () => false,
      portalBus: createMockWaylandPortalBus({ trace, validTokens }),
      encryptedStore: new EncryptedStore({ dataDir, key }),
    });

    const run2 = await adapter2.createCombinedRemoteDesktopScreenCastSession();
    expect(run2.ok).toBe(true);
    if (!run2.ok) throw new Error(run2.reason);

    // Zero second consent dialog! Token v1 passed to SelectDevices and rotated to v2!
    expect(trace.consentDialogCount).toBe(1);
    expect(trace.selectDevicesOpts[1]?.["restore_token"]).toBe(trace.issuedTokens[0]);
    expect(trace.selectSourcesOpts[1]).not.toHaveProperty("restore_token");
    expect(trace.selectSourcesOpts[1]).not.toHaveProperty("persist_mode");
    expect(run2.data.restoreToken).toBe(trace.issuedTokens[1]);
    expect(run2.data.restoreToken).not.toBe(trace.issuedTokens[0]);

    await adapter2.dispose();

    // --- Boot 3: Verify rotated token v2 persisted in portal-tokens.enc ---
    const adapter3 = new XdgDesktopPortalAdapter({
      env: gnomeEnv,
      exists: () => false,
      encryptedStore: new EncryptedStore({ dataDir, key }),
    });
    expect(await adapter3.getPersistedRestoreToken("RemoteDesktop")).toBe(trace.issuedTokens[1]);

    // Session isolation: different XDG_SESSION_ID does NOT leak token across sessions
    const otherSessionAdapter = new XdgDesktopPortalAdapter({
      env: { ...gnomeEnv, XDG_SESSION_ID: "session-99" },
      exists: () => false,
      encryptedStore: new EncryptedStore({ dataDir, key }),
    });
    expect(otherSessionAdapter.tokenStorageKey()).toBe("gnome:session-99");
    expect(await otherSessionAdapter.getPersistedRestoreToken("RemoteDesktop")).toBeNull();
  });

  it("probes ConnectToEIS and org.freedesktop.portal.InputCapture via probeWaylandPortalCapabilities()", async () => {
    const gnomeCaps = await probeWaylandPortalCapabilities({
      env: {
        XDG_CURRENT_DESKTOP: "GNOME",
        XDG_SESSION_TYPE: "wayland",
        XDG_SESSION_ID: "sess-gnome",
      },
      exists: () => false,
      portalBus: createMockWaylandPortalBus({
        includeConnectToEis: true,
        includeInputCapture: true,
        remoteDesktopVersion: 2,
      }),
    });

    expect(gnomeCaps.compositor).toBe("gnome");
    expect(gnomeCaps.tokenStorageKey).toBe("gnome:sess-gnome");
    expect(gnomeCaps.connectToEis.available).toBe(true);
    expect(gnomeCaps.connectToEis.methodDetected).toBe(true);
    expect(gnomeCaps.connectToEis.remoteDesktopVersion).toBe(2);
    expect(gnomeCaps.inputCapture.available).toBe(true);
    expect(gnomeCaps.inputCapture.version).toBe(1);
    expect(gnomeCaps.inputCapture.supportedCapabilities).toBe(3);

    // Older portal without ConnectToEIS or InputCapture degrades cleanly
    const legacyCaps = await probeWaylandPortalCapabilities({
      env: {
        XDG_CURRENT_DESKTOP: "GNOME",
        XDG_SESSION_TYPE: "wayland",
        XDG_SESSION_ID: "sess-old",
      },
      exists: () => false,
      portalBus: createMockWaylandPortalBus({
        includeConnectToEis: false,
        includeInputCapture: false,
        remoteDesktopVersion: 1,
      }),
    });
    expect(legacyCaps.connectToEis.available).toBe(false);
    expect(legacyCaps.inputCapture.available).toBe(false);
  });
});
