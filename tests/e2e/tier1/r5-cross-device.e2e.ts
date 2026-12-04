import { createHash, generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  ContractNotReadyError,
  assertFileMode,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
  createE2eSandbox,
  openSseStream,
  openTestMemory,
  openTestStore,
  pairAndSignInStation,
  probeContractTarget,
  probeTargetModule,
  requestStation,
  startDaemonClient,
  startTestStation,
  type E2eSandbox,
  type StationInstanceLike,
  type StationPairedDevice,
  type TestStationHandle,
} from "../harness.ts";

interface CustomStationInstance extends StationInstanceLike {
  offerApproval(card: ApprovalCardLike): void;
  withdrawApproval(id: string): void;
  updatePinnedMission(mission: PinnedMissionViewLike | null): void;
  pushAlert(alert: Record<string, unknown>): void;
  setDeviceIdentity(
    deviceId: string,
    identity: { role?: "owner" | "member"; userId?: string; certSha256?: string },
  ): Promise<boolean>;
}

interface StationModuleLike extends Record<string, unknown> {
  Station: new (deps: Record<string, unknown>) => CustomStationInstance;
}

interface ApprovalCardLike extends Record<string, unknown> {
  id: string;
  mission: string;
  missionId: string;
  step: number;
  steps: number;
  title: string;
  where: string;
  command: string;
  reason: string;
  askedAt: string;
}

interface PinnedMissionViewLike extends Record<string, unknown> {
  id: string;
  title: string;
  goal: string;
  state: string;
  wake: string | null;
  notBefore: string | null;
  note: string | null;
  runs: number;
  createdAt: string;
  finishedAt: string | null;
  steps: Record<string, unknown>[];
  thread: Record<string, unknown>[];
}

interface MobileCameraResultLike {
  ok: boolean;
  mimeType?: "image/jpeg" | "image/png";
  dataBase64?: string;
  width?: number;
  height?: number;
  capturedAt?: string;
  unsupported?: boolean;
  cancelled?: boolean;
  error?: string;
}

interface MobileOutboxEntryLike {
  id: string;
  kind: "say" | "command" | "note";
  text: string;
  commandPayload?: Record<string, unknown>;
  createdAt: string;
}

interface MobileAdapterLike {
  readonly platform: "android" | "ios";
  readonly camera: {
    isAvailable(): Promise<boolean>;
    borrowFrame(req: {
      purpose: "document_scan" | "two_factor_qr" | "general";
      facing?: "back" | "front";
      maxDimensionPx?: number;
      timeoutMs?: number;
    }): Promise<MobileCameraResultLike>;
  };
  readonly biometrics: {
    isAvailable(): Promise<boolean>;
    hasSealedKey(): Promise<boolean>;
    sealKey(key: string): Promise<void>;
    unlock(reason: string): Promise<{ ok: boolean; key?: string; error?: string }>;
    signApprovalChallenge?(
      digestHex: string,
      reason: string,
    ): Promise<{
      ok: boolean;
      signatureBase64?: string;
      attestationType: "biometric" | "pin";
      error?: string;
    }>;
  };
  readonly outbox: {
    enqueue(item: {
      text: string;
      kind?: "say" | "command" | "note";
      commandPayload?: Record<string, unknown>;
    }): Promise<MobileOutboxEntryLike>;
    list(): Promise<MobileOutboxEntryLike[]>;
    flush(target: { baseUrl: string; bearerToken: string }): Promise<{
      sent: number;
      remaining: number;
    }>;
  };
}

interface MobilePlatformModuleLike extends Record<string, unknown> {
  createMobileRuntimeAdapter: (options: Record<string, unknown>) => MobileAdapterLike;
}

interface PhoneLike {
  id: string;
  name: string;
  reachable: boolean;
  battery: number | null;
  charging: boolean | null;
}

type PhoneRunnerLike = (program: string, args: readonly string[]) => Promise<string>;

interface PhoneModuleLike extends Record<string, unknown> {
  listPhones: (run?: PhoneRunnerLike) => Promise<PhoneLike[]>;
  pickPhone: (
    phones: readonly PhoneLike[],
    wanted: string | undefined,
    userAddress?: string,
  ) => { phone: PhoneLike } | { problem: string };
  pingPhone: (id: string, message: string, run?: PhoneRunnerLike) => Promise<void>;
  sendTextToPhone: (id: string, text: string, run?: PhoneRunnerLike) => Promise<void>;
  sendToPhone: (id: string, target: string, run?: PhoneRunnerLike) => Promise<void>;
}

interface PhoneToolDefLike {
  handler: (params: Record<string, unknown>) => Promise<string>;
}

interface PhoneToolsModuleLike extends Record<string, unknown> {
  createPhoneTools: (
    host: Record<string, unknown>,
    options?: { run?: PhoneRunnerLike },
  ) => Record<string, PhoneToolDefLike>;
}

interface PermissionsModuleLike extends Record<string, unknown> {
  TOOLS: Record<string, string>;
}

interface HandoffTicketLike {
  id: string;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  summary: string;
  missionId?: string;
  createdAt: number;
  expiresAt: number;
}

interface ContinuityManagerLike {
  enabled: boolean;
  createHandoff(input: {
    from: "desktop" | "mobile";
    to: "desktop" | "mobile";
    summary: string;
    missionId?: string;
    [extra: string]: unknown;
  }): HandoffTicketLike;
  claimHandoff(ticketId: string, claimingEndpoint: "desktop" | "mobile"): HandoffTicketLike | null;
  activeTickets(): HandoffTicketLike[];
  routeApproval(
    escalation: { card: ApprovalCardLike; sensitive: boolean; diffSummary?: string },
    presence: "at_desk" | "away_from_desk",
  ): Promise<{ deliveredTo: ("pc" | "phone" | "kde_connect")[] }>;
}

interface ContinuityModuleLike extends Record<string, unknown> {
  SessionContinuityManager: new (options?: Record<string, unknown>) => ContinuityManagerLike;
  derivePresence: (signals: {
    screenLocked: boolean;
    idleSeconds: number;
    phoneOnLan: boolean;
  }) => "at_desk" | "away_from_desk";
  sanitizeHandoff: (input: Record<string, unknown>) => { summary: string; missionId?: string };
}

interface FederationModuleLike extends Record<string, unknown> {
  StationFederation: new (options?: { enabled?: boolean }) => {
    enabled: boolean;
    registerPeer(peer: Record<string, unknown>): void;
    listPeers(): Record<string, unknown>[];
  };
  signFederationEnvelope: (
    payload: Record<string, unknown>,
    senderId: string,
    peerId: string,
    privateKeyPem: string,
    nowMs?: number,
  ) => Record<string, unknown>;
  sendFederationEnvelope: (
    peer: Record<string, unknown>,
    envelope: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
}

interface WorkerMeshModuleLike extends Record<string, unknown> {
  WorkerMesh: new (options?: { enabled?: boolean; now?: () => number; staleAfterMs?: number }) => {
    enabled: boolean;
    register(node: Record<string, unknown>): void;
    route(
      request: Record<string, unknown>,
      local: { gpuBusyByGame: boolean; localFreeVramMb: number },
    ): { target: string; node?: Record<string, unknown>; reason: string };
  };
}

interface ApprovalDeskLike {
  cards(): ApprovalCardLike[];
  answerFromDevice(id: string, allowed: boolean, device: string): boolean;
  ask(
    question: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; by: { from: "pc" } | { from: "device"; name: string } }>;
}

interface MissionApprovalModuleLike extends Record<string, unknown> {
  ApprovalDesk: new (deps: Record<string, unknown>) => ApprovalDeskLike;
}

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher: new (deps?: Record<string, unknown>) => Record<string, unknown>;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

async function startCustomStation(
  sb: E2eSandbox,
  extraDeps: Record<string, unknown> = {},
): Promise<TestStationHandle & { station: CustomStationInstance }> {
  const mod = await probeContractTarget<StationModuleLike>(CONTRACT_TARGETS.station);
  const saidMessages: { text: string; device: StationPairedDevice }[] = [];
  const stopCalls: StationPairedDevice[] = [];

  const station = new mod.Station({
    dir: sb.stationDir,
    port: 0,
    mdns: false,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    onSay: (text: string, device: StationPairedDevice): boolean => {
      saidMessages.push({ text, device });
      return true;
    },
    onStop: (device: StationPairedDevice): void => {
      stopCalls.push(device);
    },
    ...extraDeps,
  });

  sb.onDispose(async () => {
    if (station.running) {
      await station.stop();
    }
  });

  await station.start();
  const baseUrl = station.addresses()[0] ?? "";
  const port = Number(new URL(baseUrl).port);
  const rawFp = station.fingerprint();
  const certSha256 = rawFp ? rawFp.replaceAll(":", "").trim().toLowerCase() : null;

  return {
    station,
    port,
    baseUrl,
    certSha256,
    saidMessages,
    stopCalls,
    stop: async () => {
      if (station.running) {
        await station.stop();
      }
    },
  };
}

function makeStepQuestion(overrides: {
  id?: string;
  title?: string;
  command?: string;
  sensitive?: boolean;
  reason?: string;
}): Record<string, unknown> {
  return {
    mission: {
      id: overrides.id ?? "m-a1b2c3",
      title: "Render Export Mission",
      goal: "Export final render and notify",
      createdAt: "2026-12-01T15:00:00.000Z",
      state: "awaiting_approval",
      steps: [
        {
          title: overrides.title ?? "Export frame",
          where: "here",
          whereName: "this PC",
          command: overrides.command ?? "blender --background scene.blend --render-frame 1",
          state: "asking",
          retries: 0,
          tried: 0,
          output: "",
          approved: null,
          finishedAt: null,
        },
      ],
      notBefore: null,
      yieldToGames: true,
      note: null,
      finishedAt: null,
    },
    index: 0,
    step: {
      title: overrides.title ?? "Export frame",
      where: "here",
      whereName: "this PC",
      command: overrides.command ?? "blender --background scene.blend --render-frame 1",
      state: "asking",
      retries: 0,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
    },
    sensitive: overrides.sensitive ?? false,
    reason: overrides.reason ?? "Runs render command on this PC.",
  };
}

describe("R5 Cross-Device Unified Computer — Tier 1 (F5.1–F5.4)", () => {
  // =========================================================================
  // F5.1: Cross-Device Command Dispatch (6 tests)
  // =========================================================================
  describe("F5.1 Cross-Device Command Dispatch", () => {
    it("[F5.1][live] pairs via 6-digit code, signs in over TLS-pinned HTTPS, enforces 0o600 files, and streams SSE hello/recent/status/said on POST /say and POST /stop", async () => {
      const sb = await makeSandbox("f51-station-sse");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Pixel 9" });

      await assertFileMode(join(sb.stationDir, "key.pem"), 0o600);
      await assertFileMode(join(sb.stationDir, "devices.json"), 0o600);
      await assertFileMode(join(sb.stationDir, "account.json"), 0o600);

      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const helloEv = await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "hello");
      expect(helloEv.json<{ type: string; device: string; app: boolean }>()).toEqual({
        type: "hello",
        device: "Pixel 9",
        app: false,
      });
      await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "recent");
      await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "status");

      const sayRes = await requestStation<{ ok: boolean }>(handle.port, "/say", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { text: "export render" },
      });
      expect(sayRes.status).toBe(202);
      expect(sayRes.json()).toEqual({ ok: true });

      const saidEv = await sse.waitForEvent((ev) => ev.json<{ type?: string }>().type === "said");
      expect(saidEv.json<{ type: string; text: string; from: string }>()).toEqual({
        type: "said",
        text: "export render",
        from: "Pixel 9",
      });
      expect(handle.saidMessages).toHaveLength(1);
      expect(handle.saidMessages[0]?.text).toBe("export render");

      const stopRes = await requestStation<{ ok: boolean }>(handle.port, "/stop", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {},
      });
      expect(stopRes.status).toBe(202);
      expect(stopRes.json()).toEqual({ ok: true });
      expect(handle.stopCalls).toHaveLength(1);
      expect(handle.stopCalls[0]?.id).toBe(auth.deviceId);

      await sse.close();
    });

    it("[F5.1][live] inspects, steers, and stops pinned mission and dispatches local webhook events from paired owner device", async () => {
      const sb = await makeSandbox("f51-mission-webhook");
      let currentMission: PinnedMissionViewLike | null = {
        id: "m-a1b2c3",
        title: "Nightly Render",
        goal: "Export render and upload",
        state: "running",
        wake: null,
        notBefore: null,
        note: null,
        runs: 1,
        createdAt: "2026-12-01T15:00:00.000Z",
        finishedAt: null,
        steps: [],
        thread: [],
      };
      const webhooksReceived: {
        topic: string;
        data: Record<string, unknown>;
        deviceName: string;
      }[] = [];

      const handle = await startCustomStation(sb, {
        pinnedMission: {
          current: () => currentMission,
          steer: async (missionId: string, note: string) => {
            if (!currentMission || currentMission.id !== missionId) return null;
            currentMission = { ...currentMission, note };
            return currentMission;
          },
          stop: async (missionId: string) => {
            if (!currentMission || currentMission.id !== missionId) return false;
            currentMission = { ...currentMission, state: "cancelled" };
            return true;
          },
        },
        onWebhook: (event: {
          topic: string;
          data: Record<string, unknown>;
          device: StationPairedDevice;
        }) => {
          webhooksReceived.push({
            topic: event.topic,
            data: event.data,
            deviceName: event.device.name,
          });
          return true;
        },
      });

      const auth = await pairAndSignInStation(handle, { deviceName: "Owner Phone" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const pinnedEv = await sse.waitForEvent(
        (ev) => ev.json<{ type?: string }>().type === "pinned-mission",
      );
      expect(pinnedEv.json<{ mission: PinnedMissionViewLike }>().mission.id).toBe("m-a1b2c3");

      const getRes = await requestStation<{ mission: PinnedMissionViewLike }>(
        handle.port,
        "/mission",
        {
          method: "GET",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
        },
      );
      expect(getRes.status).toBe(200);
      expect(getRes.json().mission.title).toBe("Nightly Render");

      const steerRes = await requestStation<{ mission: PinnedMissionViewLike }>(
        handle.port,
        "/mission/steer",
        {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { missionId: "m-a1b2c3", note: "compress output" },
        },
      );
      expect(steerRes.status).toBe(200);
      expect(steerRes.json().mission.note).toBe("compress output");

      const webhookRes = await requestStation<{ ok: boolean }>(handle.port, "/webhook", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { topic: "render.export", data: { format: "mp4" } },
      });
      expect(webhookRes.status).toBe(202);
      expect(webhookRes.json()).toEqual({ ok: true });
      expect(webhooksReceived).toEqual([
        { topic: "render.export", data: { format: "mp4" }, deviceName: "Owner Phone" },
      ]);

      const stopRes = await requestStation<{ ok: boolean }>(handle.port, "/mission/stop", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { missionId: "m-a1b2c3" },
      });
      expect(stopRes.status).toBe(200);
      expect(stopRes.json()).toEqual({ ok: true });
      expect(currentMission?.state).toBe("cancelled");

      await sse.close();
    });

    it("[F5.1][live] queues typed command entries in BridgeMobileRuntimeAdapter outbox and flushes over private-LAN Station", async () => {
      const sb = await makeSandbox("f51-mobile-outbox");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Android Companion" });
      const mobileMod = await probeContractTarget<MobilePlatformModuleLike>(
        CONTRACT_TARGETS.mobilePlatform,
      );

      const adapter = mobileMod.createMobileRuntimeAdapter({
        platform: "android",
        pairedStationId: auth.deviceId,
        bridge: {
          sendOutboxItem: async (
            target: { baseUrl: string; bearerToken: string },
            entry: MobileOutboxEntryLike,
          ) => {
            const targetPort = Number(new URL(target.baseUrl).port);
            const res = await requestStation<{ ok: boolean }>(targetPort, "/say", {
              method: "POST",
              bearerToken: target.bearerToken,
              sessionToken: auth.session,
              expectedServerCertSha256: handle.certSha256 ?? undefined,
              body: { text: entry.text },
            });
            return res.status === 202;
          },
        },
      });

      const queued = await adapter.outbox.enqueue({
        kind: "command",
        text: "Export Blender render",
        commandPayload: { action: "export_render", target: "desktop" },
      });
      expect(queued.kind).toBe("command");
      expect(queued.commandPayload).toEqual({ action: "export_render", target: "desktop" });
      expect(await adapter.outbox.list()).toHaveLength(1);

      const flushed = await adapter.outbox.flush({
        baseUrl: handle.baseUrl,
        bearerToken: auth.token,
      });
      expect(flushed).toEqual({ sent: 1, remaining: 0 });
      expect(await adapter.outbox.list()).toHaveLength(0);
      expect(handle.saidMessages).toHaveLength(1);
      expect(handle.saidMessages[0]?.text).toBe("Export Blender render");
    });

    it("[F5.1][m5] probes CrossDeviceDispatcher and runs a typed PolicyContext-gated command through its handler", async () => {
      const sb = await makeSandbox("f51-m5-dispatcher");
      const mod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const ran: Record<string, unknown>[] = [];
      const dispatcher = new mod.CrossDeviceDispatcher({
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
        commandHandlers: {
          export_render: (params: Record<string, unknown>) => {
            ran.push(params);
            return { rendered: true };
          },
        },
      });
      const dispatchFn = dispatcher["dispatchCommand"];
      if (typeof dispatchFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceDispatcher",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceDispatcher.dispatchCommand() method is missing.",
        );
      }
      const receipt = (await (
        dispatchFn as (req: Record<string, unknown>) => Promise<unknown>
      ).call(dispatcher, {
        command: "export_render",
        params: { path: "renders/out.png" },
        deviceId: "dev-1",
      })) as Record<string, unknown>;
      expect(receipt["ok"]).toBe(true);
      expect(typeof receipt["commandId"]).toBe("string");
      expect(receipt["result"]).toEqual({ rendered: true });
      expect(ran).toEqual([{ path: "renders/out.png" }]);

      // With no handler behind it, the same command is refused, not reported done.
      const bare = new mod.CrossDeviceDispatcher({
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      await expect(
        (bare["dispatchCommand"] as (req: Record<string, unknown>) => Promise<unknown>).call(bare, {
          command: "export_render",
          params: { path: "renders/out.png" },
          deviceId: "dev-1",
        }),
      ).rejects.toThrow(/not run/);
    });

    it("[F5.1][m5] refuses Station POST /api/command over TLS-pinned HTTPS with 501 when no handler carries the command out", async () => {
      const sb = await makeSandbox("f51-m5-station-command");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Phone RPC" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const res = await requestStation<Record<string, unknown>>(handle.port, "/api/command", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { command: "export_render", args: { format: "png" } },
      });
      if (res.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/command",
          "src/core/station.ts",
          "POST /api/command route is not implemented yet (returned 404).",
        );
      }
      expect(res.status).toBe(501);
      const payload = res.json();
      expect(String(payload["error"] ?? "")).toMatch(/not run/);
      expect(payload["commandId"]).toBeUndefined();
      expect(payload["status"]).not.toBe("completed");
      await sse.close();
    });

    it("[F5.1][m5] bridges AstraDaemon IPC command dispatch to CrossDeviceDispatcher, which refuses a command no handler carries out", async () => {
      const sb = await makeSandbox("f51-m5-daemon-command");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);

      let refusal: unknown = null;
      try {
        await daemon.rpc<Record<string, unknown>>("crossDevice.dispatch", {
          command: "export_render",
          args: { format: "png" },
        });
      } catch (err) {
        if (
          typeof err === "object" &&
          err !== null &&
          (err as { code?: unknown }).code === -32601
        ) {
          throw new ContractNotReadyError(
            "AstraDaemon crossDevice.dispatch RPC",
            "src/daemon/runtime.ts",
            `Daemon cross-device RPC is not implemented: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        refusal = err;
      }
      // Nothing on the PC carries out "export_render", so the daemon says so instead of "ok".
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toMatch(/not run/);
      assertNoSecretsInOutput((refusal as Error).message);
    });
  });

  // =========================================================================
  // F5.2: Phone Camera Borrow (6 tests)
  // =========================================================================
  describe("F5.2 Phone Camera Borrow", () => {
    it("[F5.2][live] borrows document_scan and two_factor_qr frames via BridgeMobileRuntimeAdapter across Android and iOS parity contracts", async () => {
      await makeSandbox("f52-mobile-camera");
      const mobileMod = await probeContractTarget<MobilePlatformModuleLike>(
        CONTRACT_TARGETS.mobilePlatform,
      );

      const sampleBase64 = Buffer.from("fake-jpeg-scan-bytes").toString("base64");
      for (const platform of ["android", "ios"] as const) {
        const requests: Record<string, unknown>[] = [];
        const adapter = mobileMod.createMobileRuntimeAdapter({
          platform,
          bridge: {
            cameraAvailable: async () => true,
            borrowCameraFrame: async (req: Record<string, unknown>) => {
              requests.push(req);
              return {
                ok: true,
                mimeType: "image/jpeg",
                dataBase64: sampleBase64,
                width: 1280,
                height: 720,
                capturedAt: "2026-12-01T15:00:00.000Z",
              };
            },
          },
        });

        expect(adapter.platform).toBe(platform);
        expect(await adapter.camera.isAvailable()).toBe(true);

        const docScan = await adapter.camera.borrowFrame({
          purpose: "document_scan",
          facing: "back",
          maxDimensionPx: 1280,
        });
        expect(docScan.ok).toBe(true);
        expect(docScan.mimeType).toBe("image/jpeg");
        expect(docScan.dataBase64).toBe(sampleBase64);

        const qrScan = await adapter.camera.borrowFrame({
          purpose: "two_factor_qr",
          facing: "back",
          timeoutMs: 5_000,
        });
        expect(qrScan.ok).toBe(true);
        expect(qrScan.width).toBe(1280);
        expect(requests).toHaveLength(2);
      }
    });

    it("[F5.2][live] discovers paired reachable phones, picks unambiguous target, and formats safe KDE Connect CLI args via phone.ts", async () => {
      await makeSandbox("f52-phone-ts");
      const phoneMod = await probeTargetModule<PhoneModuleLike>("src/core/phone.ts", "Phone", [
        "listPhones",
        "pickPhone",
        "pingPhone",
        "sendTextToPhone",
        "sendToPhone",
      ]);

      const recordedCalls: { program: string; args: readonly string[] }[] = [];
      const runner: PhoneRunnerLike = async (program, args) => {
        recordedCalls.push({ program, args });
        if (program === "kdeconnect-cli" && args.includes("--list-devices")) {
          return "dev_offline Tablet\ndev_pixel9 Pixel 9\n";
        }
        if (program === "kdeconnect-cli" && args.includes("--list-available")) {
          return "dev_pixel9 Pixel 9\n";
        }
        if (program === "busctl" && args.includes("charge")) {
          return JSON.stringify({ data: 87 });
        }
        if (program === "busctl" && args.includes("isCharging")) {
          return JSON.stringify({ data: true });
        }
        return "";
      };

      const phones = await phoneMod.listPhones(runner);
      expect(phones).toHaveLength(2);
      expect(phones[0]).toEqual({
        id: "dev_pixel9",
        name: "Pixel 9",
        reachable: true,
        battery: 87,
        charging: true,
      });
      expect(phones[1]?.reachable).toBe(false);

      const picked = phoneMod.pickPhone(phones, undefined);
      expect("phone" in picked).toBe(true);
      if ("phone" in picked) {
        expect(picked.phone.id).toBe("dev_pixel9");
      }

      await phoneMod.pingPhone("dev_pixel9", "-urgent 2FA check", runner);
      await phoneMod.sendTextToPhone("dev_pixel9", "Scan code ready", runner);
      await phoneMod.sendToPhone("dev_pixel9", "https://localhost/scan", runner);

      const cliCalls = recordedCalls.filter((c) => c.program === "kdeconnect-cli");
      expect(cliCalls.some((c) => c.args.includes("--ping-msg=-urgent 2FA check"))).toBe(true);
      expect(cliCalls.some((c) => c.args.includes("--share-text=Scan code ready"))).toBe(true);
      expect(cliCalls.some((c) => c.args.includes("--share=https://localhost/scan"))).toBe(true);
    });

    it("[F5.2][live] executes guarded TOOLS.phone actions (list, ping, send_text, send_link, send_file) inside sandbox workspace", async () => {
      const sb = await makeSandbox("f52-phone-tools");
      const scanPath = join(sb.workspaceDir, "scan-note.txt");
      await writeFile(scanPath, "2FA backup note", "utf8");

      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);
      const phoneToolsMod = await probeTargetModule<PhoneToolsModuleLike>(
        "src/core/phoneTools.ts",
        "PhoneTools",
        ["createPhoneTools"],
      );

      const recordedRuns: { program: string; args: readonly string[] }[] = [];
      const runner: PhoneRunnerLike = async (program, args) => {
        recordedRuns.push({ program, args });
        if (args.includes("--list-devices") || args.includes("--list-available")) {
          return "dev_phone1 Pixel 9\n";
        }
        if (program === "busctl" && args.includes("charge")) {
          return JSON.stringify({ data: 92 });
        }
        if (program === "busctl" && args.includes("isCharging")) {
          return JSON.stringify({ data: false });
        }
        return "";
      };

      let stepCount = 0;
      const host: Record<string, unknown> = {
        policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        memory,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => true,
        step: () => {
          stepCount += 1;
          return stepCount;
        },
      };

      const tools = phoneToolsMod.createPhoneTools(host, { run: runner });
      const phoneTool = tools["phone"];
      if (!phoneTool) {
        throw new Error('Expected "phone" tool from createPhoneTools()');
      }

      const listRes = await phoneTool.handler({ action: "list" });
      expect(listRes).toContain("Pixel 9: in reach, battery 92%");

      const pingRes = await phoneTool.handler({ action: "ping", text: "Open camera" });
      expect(pingRes).toContain('Shown on Pixel 9: "Open camera"');

      const textRes = await phoneTool.handler({ action: "send_text", text: "Document scan" });
      expect(textRes).toContain("Sent 13 characters to Pixel 9.");

      const linkRes = await phoneTool.handler({
        action: "send_link",
        link: "https://example.com/2fa",
      });
      expect(linkRes).toContain("Sent the link to Pixel 9: https://example.com/2fa");

      const fileRes = await phoneTool.handler({ action: "send_file", path: scanPath });
      expect(fileRes).toContain("Sent scan-note.txt to Pixel 9.");
      expect(
        recordedRuns.some(
          (c) => c.program === "kdeconnect-cli" && c.args.includes(`--share=${scanPath}`),
        ),
      ).toBe(true);
    });

    it("[F5.2][m5] exposes borrow_phone_camera tool gated by PolicyContext and CrossDeviceDispatcher", async () => {
      const sb = await makeSandbox("f52-m5-borrow-tool");
      const permsMod = await probeContractTarget<PermissionsModuleLike>(
        CONTRACT_TARGETS.permissions,
      );
      if (permsMod.TOOLS["borrowPhoneCamera"] !== "borrow_phone_camera") {
        throw new ContractMismatchError(
          "BorrowPhoneCameraTool",
          "src/core/permissions.ts",
          'TOOLS.borrowPhoneCamera ("borrow_phone_camera") is not implemented yet.',
        );
      }

      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);
      const phoneToolsMod = await probeTargetModule<PhoneToolsModuleLike>(
        "src/core/phoneTools.ts",
        "PhoneTools",
        ["createPhoneTools"],
      );
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);

      const tools = phoneToolsMod.createPhoneTools({
        policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        memory,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => true,
        step: () => 1,
      });
      const borrowTool = tools["borrow_phone_camera"];
      if (!borrowTool) {
        throw new ContractMismatchError(
          "BorrowPhoneCameraTool",
          "src/core/phoneTools.ts",
          "createPhoneTools() did not export borrow_phone_camera.",
        );
      }
      const res = await borrowTool.handler({ purpose: "document_scan" });
      expect(res).toContain("document_scan");
    });

    it("[F5.2][m5] completes Station /api/camera/request and /api/camera/upload capture round-trip over pinned HTTPS", async () => {
      const sb = await makeSandbox("f52-m5-station-camera");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Camera Phone" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const reqRes = await requestStation<Record<string, unknown>>(
        handle.port,
        "/api/camera/request",
        {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { purpose: "two_factor_qr" },
        },
      );
      if (reqRes.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/camera/*",
          "src/core/station.ts",
          "POST /api/camera/request is not implemented yet (returned 404).",
        );
      }
      expect([200, 202]).toContain(reqRes.status);
      const requestId = String(reqRes.json()["requestId"] ?? "");
      expect(requestId.length).toBeGreaterThan(0);

      await sse.waitForEvent((ev) => ev.data.includes(requestId));

      const uploadRes = await requestStation<Record<string, unknown>>(
        handle.port,
        "/api/camera/upload",
        {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: {
            requestId,
            mimeType: "image/png",
            dataBase64:
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          },
        },
      );
      expect(uploadRes.status).toBe(200);
      await sse.close();
    });

    it("[F5.2][m5] delivers sanitized document-scan / 2FA QR borrow result without leaking credentials or unrelated device data", async () => {
      const sb = await makeSandbox("f52-m5-sanitized-scan");
      const mod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const dispatcher = new mod.CrossDeviceDispatcher({
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      const borrowFn = dispatcher["borrowCamera"];
      if (typeof borrowFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceDispatcher.borrowCamera",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceDispatcher.borrowCamera() method is missing.",
        );
      }
      const result = (await (
        borrowFn as (req: Record<string, unknown>) => Promise<Record<string, unknown>>
      ).call(dispatcher, { purpose: "two_factor_qr", deviceId: "dev-phone" })) as Record<
        string,
        unknown
      >;
      assertSanitizedOutboundPayload(result);
      assertNoSecretsInOutput(JSON.stringify(result));
    });
  });

  // =========================================================================
  // F5.3: Sleep / Walk-Away Task Handoff (6 tests)
  // =========================================================================
  describe("F5.3 Sleep / Walk-Away Task Handoff", () => {
    it("[F5.3][live] derives away_from_desk presence, creates single-use TTL handoff tickets, and claims them once", async () => {
      await makeSandbox("f53-continuity-tickets");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);

      expect(
        contMod.derivePresence({ screenLocked: false, idleSeconds: 10, phoneOnLan: true }),
      ).toBe("at_desk");
      expect(contMod.derivePresence({ screenLocked: true, idleSeconds: 5, phoneOnLan: true })).toBe(
        "away_from_desk",
      );
      expect(
        contMod.derivePresence({ screenLocked: false, idleSeconds: 300, phoneOnLan: false }),
      ).toBe("away_from_desk");

      let clockMs = 1_700_000_000_000;
      const mgr = new contMod.SessionContinuityManager({
        enabled: true,
        now: () => clockMs,
      });

      const ticket = mgr.createHandoff({
        from: "desktop",
        to: "mobile",
        summary: "Continue render export",
        missionId: "m-112233",
      });
      expect(ticket.from).toBe("desktop");
      expect(ticket.to).toBe("mobile");
      expect(ticket.expiresAt).toBe(clockMs + 5 * 60_000);
      expect(mgr.activeTickets()).toHaveLength(1);

      clockMs += 60_000;
      const claimed = mgr.claimHandoff(ticket.id, "mobile");
      expect(claimed).not.toBeNull();
      expect(claimed?.summary).toBe("Continue render export");
      expect(claimed?.missionId).toBe("m-112233");
      expect(mgr.activeTickets()).toHaveLength(0);
    });

    it("[F5.3][live] sanitizeHandoff removes forbidden desktop keys and redacts inline base64 images before cross-device handoff", async () => {
      await makeSandbox("f53-sanitize-handoff");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);

      const sanitized = contMod.sanitizeHandoff({
        summary: "Check data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB ok",
        missionId: "m-123456",
        screenCapture: "raw-screen-frame",
        screenshot: "raw-screenshot",
        desktopChat: "private-local-chat",
        notifications: ["secret-notif"],
        rawNotice: "raw-notice-body",
      });

      expect(Object.keys(sanitized).sort()).toEqual(["missionId", "summary"]);
      expect(sanitized.summary).toBe("Check [redacted-image] ok");
      expect(sanitized.missionId).toBe("m-123456");
      assertSanitizedOutboundPayload(sanitized);
    });

    it("[F5.3][live] transfers signed Ed25519 task_handoff over live TLS-pinned Station POST /api/federation", async () => {
      const sb = await makeSandbox("f53-federation-handoff");
      const fedMod = await probeTargetModule<FederationModuleLike>(
        "src/core/federation.ts",
        "StationFederation",
        ["StationFederation", "signFederationEnvelope", "sendFederationEnvelope"],
      );

      const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const federation = new fedMod.StationFederation({ enabled: true });
      const received: { senderId: string; payload: Record<string, unknown> }[] = [];

      const handle = await startCustomStation(sb, {
        federation,
        onFederationPayload: (payload: Record<string, unknown>, senderId: string) => {
          received.push({ senderId, payload });
          return {
            kind: "availability",
            status: "free",
            note: "Home server accepted handoff",
          };
        },
      });

      const peer = {
        id: "peer-laptop",
        name: "Laptop",
        host: "127.0.0.1",
        port: handle.port,
        fingerprintSha256: handle.certSha256 ?? "",
        publicKeyPem: publicKey,
        enabled: true,
      };
      federation.registerPeer(peer);

      const envelope = fedMod.signFederationEnvelope(
        {
          kind: "task_handoff",
          title: "Resume export",
          summary: "Transfer render pipeline to always-on home server",
          requestedBy: "laptop",
        },
        "peer-laptop",
        "home-server",
        privateKey,
      );

      const response = await fedMod.sendFederationEnvelope(peer, envelope);
      expect(response.status).toBe(200);
      expect(response.body["ok"]).toBe(true);
      expect(response.body["accepted"]).toBe("task_handoff");
      expect(received).toHaveLength(1);
      expect(received[0]?.senderId).toBe("peer-laptop");
      assertSanitizedOutboundPayload(received[0]?.payload);
    });

    it("[F5.3][live] registers private-LAN workers in WorkerMesh and routes background workload according to VRAM and trust", async () => {
      await makeSandbox("f53-worker-mesh");
      const meshMod = await probeTargetModule<WorkerMeshModuleLike>(
        "src/core/workerMesh.ts",
        "WorkerMesh",
        ["WorkerMesh"],
      );

      const nowMs = 1_700_000_000_000;
      const mesh = new meshMod.WorkerMesh({ enabled: true, now: () => nowMs });
      mesh.register({
        id: "home-server",
        name: "Home Server",
        host: "192.168.50.20",
        transport: "station-mtls",
        accelerators: [
          { name: "RTX 4090", backend: "cuda", vramTotalMb: 24576, vramFreeMb: 24000, tempC: 58 },
        ],
        cpuCores: 16,
        load1m: 0.4,
        loadedModels: ["qwen3-27b"],
        onBattery: false,
        thermalThrottled: false,
        fullMirrorTrusted: true,
        lastHeartbeatAt: nowMs,
        healthy: true,
      });

      const decision = mesh.route(
        {
          kind: "llm_standard",
          latency: "background_mission",
          minVramMb: 8000,
          preferredModel: "qwen3-27b",
          privacy: { containsPrivateFiles: true },
        },
        { gpuBusyByGame: true, localFreeVramMb: 0 },
      );

      expect(decision.target).toBe("lan-worker");
      expect(decision.node?.["id"]).toBe("home-server");
    });

    it("[F5.3][m5] checkpoints and hands off active task state when AstraDaemon handles sleep/walk-away transition", async () => {
      const sb = await makeSandbox("f53-m5-daemon-handoff");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);

      let res: Record<string, unknown>;
      try {
        res = await daemon.rpc<Record<string, unknown>>("continuity.handoff", {
          reason: "suspend",
          targetNode: "home-server",
          taskId: "task-r5-1",
        });
      } catch (err) {
        if (
          typeof err === "object" &&
          err !== null &&
          (err as { code?: unknown }).code === -32601
        ) {
          throw new ContractNotReadyError(
            "AstraDaemon continuity.handoff RPC",
            "src/daemon/runtime.ts",
            `Daemon suspend/walk-away handoff is not implemented: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        throw err;
      }
      expect(res["ok"]).toBe(true);
      expect(typeof res["ticketId"]).toBe("string");
      assertSanitizedOutboundPayload(res);
    });

    it("[F5.3][m5] claims handed-off execution state on an always-on server Station node via /api/handoff", async () => {
      const sb = await makeSandbox("f53-m5-station-handoff");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);
      const continuity = new contMod.SessionContinuityManager({ enabled: true });
      const handle = await startCustomStation(sb, { continuity });
      const auth = await pairAndSignInStation(handle, { deviceName: "Laptop Node" });

      const createRes = await requestStation<Record<string, unknown>>(handle.port, "/api/handoff", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: "Continue render export on server node",
          missionId: "m-handoff-1",
        },
      });
      if (createRes.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/handoff",
          "src/core/station.ts",
          "POST /api/handoff route is not implemented yet (returned 404).",
        );
      }
      expect([200, 201]).toContain(createRes.status);
      const createBody = createRes.json();
      const nestedTicket = createBody["ticket"] as Record<string, unknown> | undefined;
      const ticketId = String(
        nestedTicket?.["id"] ?? createBody["ticketId"] ?? createBody["id"] ?? "",
      );
      expect(ticketId.length).toBeGreaterThan(0);

      const res = await requestStation<Record<string, unknown>>(handle.port, "/api/handoff", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { action: "claim", ticketId, endpoint: "mobile" },
      });
      expect(res.status).toBe(200);
      expect(res.json()["ok"]).toBe(true);
    });
  });

  // =========================================================================
  // F5.4: Cross-Device Action Approval Tokens (6 tests)
  // =========================================================================
  describe("F5.4 Cross-Device Action Approval Tokens", () => {
    it("[F5.4][live] streams ApprovalCard over SSE, settles via POST /approve from signed-in owner device, and broadcasts approval-gone", async () => {
      const sb = await makeSandbox("f54-station-approval");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "ApprovalDesk",
        ["ApprovalDesk"],
      );

      let stationRef: CustomStationInstance | null = null;
      const answeredLog: { id: string; allowed: boolean; by: unknown }[] = [];
      const desk = new approvalMod.ApprovalDesk({
        showAtPc: (_card: ApprovalCardLike, _sensitive: boolean, signal: AbortSignal) =>
          new Promise<boolean | null>((resolve) => {
            if (signal.aborted) {
              resolve(null);
              return;
            }
            signal.addEventListener("abort", () => resolve(null), { once: true });
          }),
        offer: (card: ApprovalCardLike) => stationRef?.offerApproval(card),
        withdraw: (id: string) => stationRef?.withdrawApproval(id),
        onAnswered: (card: ApprovalCardLike, allowed: boolean, by: unknown) => {
          answeredLog.push({ id: card.id, allowed, by });
        },
      });

      const handle = await startCustomStation(sb, {
        approvals: {
          cards: () => desk.cards(),
          answer: (id: string, allowed: boolean, device: StationPairedDevice) =>
            desk.answerFromDevice(id, allowed, device.name),
        },
      });
      stationRef = handle.station;

      const auth = await pairAndSignInStation(handle, { deviceName: "Owner Watch" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const ac = new AbortController();
      const askPromise = desk.ask(makeStepQuestion({ sensitive: false }), ac.signal);

      const approvalEv = await sse.waitForEvent(
        (ev) => ev.json<{ type?: string }>().type === "approval",
      );
      const card = approvalEv.json<{ type: string; card: ApprovalCardLike }>().card;
      expect(card.title).toBe("Export frame");

      const approveRes = await requestStation<{ ok: boolean }>(handle.port, "/approve", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: card.id, allow: true },
      });
      expect(approveRes.status).toBe(200);
      expect(approveRes.json()).toEqual({ ok: true });

      const settled = await askPromise;
      expect(settled).toEqual({
        allowed: true,
        by: { from: "device", name: "Owner Watch" },
      });
      expect(answeredLog).toHaveLength(1);

      const goneEv = await sse.waitForEvent(
        (ev) => ev.json<{ type?: string }>().type === "approval-gone",
      );
      expect(goneEv.json<{ type: string; id: string }>().id).toBe(card.id);
      await sse.close();
    });

    it("[F5.4][live] issues device biometric /unlock-key within 5 minutes of password sign-in and re-authenticates via POST /unlock", async () => {
      const sb = await makeSandbox("f54-unlock-key");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "FaceID iPhone" });

      const keyRes = await requestStation<{ key: string }>(handle.port, "/unlock-key", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {},
      });
      expect(keyRes.status).toBe(200);
      const unlockKey = keyRes.json().key;
      expect(typeof unlockKey).toBe("string");
      expect(unlockKey.length).toBeGreaterThanOrEqual(40);

      const signOutRes = await requestStation<{ ok: boolean }>(handle.port, "/sign-out", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {},
      });
      expect(signOutRes.status).toBe(200);

      const unlockRes = await requestStation<{ session: string; unlock: boolean }>(
        handle.port,
        "/unlock",
        {
          method: "POST",
          bearerToken: auth.token,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { key: unlockKey },
        },
      );
      expect(unlockRes.status).toBe(200);
      expect(unlockRes.json().unlock).toBe(true);
      const newSession = unlockRes.json().session;

      const missionRes = await requestStation<{ mission: unknown }>(handle.port, "/mission", {
        method: "GET",
        bearerToken: auth.token,
        sessionToken: newSession,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(missionRes.status).toBe(200);
    });

    it("[F5.4][live] signs approval challenge digest via BridgeMobileRuntimeAdapter biometrics with attestationType", async () => {
      await makeSandbox("f54-mobile-biometric-sign");
      const mobileMod = await probeContractTarget<MobilePlatformModuleLike>(
        CONTRACT_TARGETS.mobilePlatform,
      );

      const actionDigest = createHash("sha256").update("export_render:m-a1b2c3").digest("hex");
      const adapter = mobileMod.createMobileRuntimeAdapter({
        platform: "ios",
        bridge: {
          biometricsAvailable: async () => true,
          signApprovalChallenge: async (digestHex: string) => ({
            ok: true,
            signatureBase64: Buffer.from(`sig:${digestHex}`).toString("base64"),
            attestationType: "biometric",
          }),
        },
      });

      await adapter.biometrics.sealKey("unlock-secret-key-123");
      expect(await adapter.biometrics.hasSealedKey()).toBe(true);
      expect(await adapter.biometrics.unlock("Sign in to Station")).toEqual({
        ok: true,
        key: "unlock-secret-key-123",
      });

      if (!adapter.biometrics.signApprovalChallenge) {
        throw new Error("Expected signApprovalChallenge on biometrics adapter");
      }
      const signed = await adapter.biometrics.signApprovalChallenge(
        actionDigest,
        "Approve render export",
      );
      expect(signed.ok).toBe(true);
      expect(signed.attestationType).toBe("biometric");
      expect(typeof signed.signatureBase64).toBe("string");
    });

    it("[F5.4][live] routes non-sensitive escalation approval with diffSummary to phone + KDE Connect when away_from_desk", async () => {
      await makeSandbox("f54-continuity-escalate");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);

      const offeredCards: ApprovalCardLike[] = [];
      const pingedMessages: string[] = [];
      const mgr = new contMod.SessionContinuityManager({
        enabled: true,
        offerStationApproval: (card: ApprovalCardLike) => {
          offeredCards.push(card);
        },
        pingPhone: async (text: string) => {
          pingedMessages.push(text);
        },
      });

      const res = await mgr.routeApproval(
        {
          card: {
            id: "appr_1234567890abcdef",
            mission: "Deploy config",
            missionId: "m-a1b2c3",
            step: 1,
            steps: 2,
            title: "Update render config",
            where: "this PC",
            command: "cp new.json render.json",
            reason: "Apply updated quality preset",
            askedAt: "2026-12-01T15:00:00.000Z",
          },
          sensitive: false,
          diffSummary: "+quality=high",
        },
        "away_from_desk",
      );

      expect(res.deliveredTo).toEqual(["pc", "phone", "kde_connect"]);
      expect(offeredCards).toHaveLength(1);
      expect(offeredCards[0]?.reason).toContain("+quality=high");
      expect(pingedMessages).toEqual(["Approval needed: Update render config"]);
    });

    it("[F5.4][m5] mints and cryptographically verifies CrossDeviceApprovalToken bound to actionDigest, deviceId, attestationType, and expiry", async () => {
      await makeSandbox("f54-m5-approval-token");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "MissionApproval",
        ["ApprovalDesk"],
      );
      const crossMod = await probeContractTarget<CrossDeviceModuleLike>(
        CONTRACT_TARGETS.crossDevice,
      );

      const verifyFn =
        approvalMod["verifyCrossDeviceApprovalToken"] ?? crossMod["verifyCrossDeviceApprovalToken"];
      const mintFn =
        approvalMod["mintCrossDeviceApprovalToken"] ?? crossMod["mintCrossDeviceApprovalToken"];
      if (typeof verifyFn !== "function" || typeof mintFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceApprovalToken",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceApprovalToken mint/verify exports are not implemented yet.",
        );
      }

      for (const attestationType of ["watch_tap", "biometric"] as const) {
        const actionDigest = createHash("sha256")
          .update(`export_render:${attestationType}`)
          .digest("hex");
        const expiresAt = Date.now() + 60_000;
        const approvalId = `appr_${attestationType}_1`;
        const deviceId = "dev-watch-1";
        const token = (await Promise.resolve(
          (mintFn as (input: Record<string, unknown>) => unknown)({
            approvalId,
            actionDigest,
            deviceId,
            attestationType,
            expiresAt,
          }),
        )) as Record<string, unknown>;

        expect(typeof token["tokenId"]).toBe("string");
        expect(String(token["tokenId"]).length).toBeGreaterThan(0);
        expect(token["approvalId"]).toBe(approvalId);
        expect(token["actionDigest"]).toBe(actionDigest);
        expect(token["deviceId"]).toBe(deviceId);
        expect(token["attestationType"]).toBe(attestationType);
        expect(typeof token["expiresAt"]).toBe("number");
        expect(token["expiresAt"] as number).toBeGreaterThan(Date.now());
        expect(typeof token["signature"]).toBe("string");
        expect(String(token["signature"]).length).toBeGreaterThan(0);

        const verified = await Promise.resolve(
          (verifyFn as (tok: Record<string, unknown>, ctx: Record<string, unknown>) => unknown)(
            token,
            {
              expectedActionDigest: actionDigest,
              expectedDeviceId: deviceId,
            },
          ),
        );
        const isValid =
          verified === true ||
          (typeof verified === "object" &&
            verified !== null &&
            (verified as Record<string, unknown>)["valid"] === true);
        expect(isValid).toBe(true);
      }
    });

    it("[F5.4][m5] verifies CrossDeviceApprovalToken on Station POST /approve before settling action", async () => {
      const sb = await makeSandbox("f54-m5-station-token-approve");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "ApprovalDesk",
        ["ApprovalDesk"],
      );
      const crossMod = await probeContractTarget<CrossDeviceModuleLike>(
        CONTRACT_TARGETS.crossDevice,
      );
      const mintFn =
        approvalMod["mintCrossDeviceApprovalToken"] ?? crossMod["mintCrossDeviceApprovalToken"];
      if (typeof mintFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceApprovalToken",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceApprovalToken mintCrossDeviceApprovalToken export is not implemented yet.",
        );
      }

      let stationRef: CustomStationInstance | null = null;
      const desk = new approvalMod.ApprovalDesk({
        showAtPc: (_card: ApprovalCardLike, _sensitive: boolean, signal: AbortSignal) =>
          new Promise<boolean | null>((resolve) => {
            if (signal.aborted) {
              resolve(null);
              return;
            }
            signal.addEventListener("abort", () => resolve(null), { once: true });
          }),
        offer: (card: ApprovalCardLike) => stationRef?.offerApproval(card),
        withdraw: (id: string) => stationRef?.withdrawApproval(id),
      });

      const handle = await startCustomStation(sb, {
        approvals: {
          cards: () => desk.cards(),
          answer: (id: string, allowed: boolean, device: StationPairedDevice) =>
            desk.answerFromDevice(id, allowed, device.name),
        },
      });
      stationRef = handle.station;

      const auth = await pairAndSignInStation(handle, { deviceName: "Biometric Watch" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const ac = new AbortController();
      const askPromise = desk.ask(makeStepQuestion({ sensitive: false }), ac.signal);
      const askSettled = askPromise.catch(() => null);
      try {
        const approvalEv = await sse.waitForEvent(
          (ev) => ev.json<{ type?: string }>().type === "approval",
        );
        const card = approvalEv.json<{ type: string; card: ApprovalCardLike }>().card;
        const actionDigest = createHash("sha256").update(String(card.command)).digest("hex");
        const validToken = (await Promise.resolve(
          (mintFn as (input: Record<string, unknown>) => unknown)({
            approvalId: card.id,
            actionDigest,
            deviceId: auth.deviceId,
            attestationType: "watch_tap",
            expiresAt: Date.now() + 60_000,
          }),
        )) as Record<string, unknown>;

        const forgedRes = await requestStation<Record<string, unknown>>(handle.port, "/approve", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: {
            id: card.id,
            allow: true,
            approvalToken: { ...validToken, signature: "invalid" },
          },
        });
        expect([401, 403]).toContain(forgedRes.status);
        expect(desk.cards()).toHaveLength(1);

        const approveRes = await requestStation<Record<string, unknown>>(handle.port, "/approve", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: {
            id: card.id,
            allow: true,
            approvalToken: validToken,
          },
        });
        expect(approveRes.status).toBe(200);
        expect(approveRes.json()["ok"]).toBe(true);

        const settled = await askPromise;
        expect(settled).toEqual({
          allowed: true,
          by: { from: "device", name: "Biometric Watch" },
        });
      } finally {
        ac.abort();
        await askSettled;
        await sse.close();
      }
    });
  });
});
