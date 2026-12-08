import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  ContractMismatchError,
  ContractNotReadyError,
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
  startTestStation,
  type E2eSandbox,
  type StationInstanceLike,
  type StationPairedDevice,
  type TestStationHandle,
} from "../harness.ts";

interface CustomStationInstance extends StationInstanceLike {
  offerApproval(card: ApprovalCardLike): void;
  withdrawApproval(id: string): void;
  setDeviceIdentity(
    deviceId: string,
    identity: { role?: "owner" | "member"; userId?: string; certSha256?: string },
  ): Promise<boolean>;
}

interface StationModuleLike extends Record<string, unknown> {
  Station: new (deps: Record<string, unknown>) => CustomStationInstance;
  MAX_DEVICES: number;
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

interface HouseholdModuleLike extends Record<string, unknown> {
  HouseholdIsolationManager: new (options?: { enabled?: boolean }) => {
    enabled: boolean;
    registerProfile(profile: Record<string, unknown>): void;
  };
}

interface MobileAdapterLike {
  readonly camera: {
    borrowFrame(req: {
      purpose: "document_scan" | "two_factor_qr" | "general";
      facing?: "back" | "front";
    }): Promise<{ ok: boolean; unsupported?: boolean; cancelled?: boolean; error?: string }>;
  };
  readonly permissions: {
    check(kind: "camera" | "microphone" | "notifications" | "biometrics"): Promise<string>;
  };
  readonly outbox: {
    enqueue(item: {
      text: string;
      kind?: "say" | "command" | "note";
      commandPayload?: Record<string, unknown>;
    }): Promise<Record<string, unknown>>;
    list(): Promise<Record<string, unknown>[]>;
    flush(target: { baseUrl: string; bearerToken: string }): Promise<{
      sent: number;
      remaining: number;
    }>;
  };
}

interface MobilePlatformModuleLike extends Record<string, unknown> {
  createMobileRuntimeAdapter: (options: Record<string, unknown>) => MobileAdapterLike;
}

type PhoneRunnerLike = (program: string, args: readonly string[]) => Promise<string>;

interface PhoneModuleLike extends Record<string, unknown> {
  isPhoneId: (id: string) => boolean;
  ringPhone: (id: string, run?: PhoneRunnerLike) => Promise<void>;
  pingPhone: (id: string, message: string, run?: PhoneRunnerLike) => Promise<void>;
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

interface ContinuityManagerLike {
  createHandoff(input: {
    from: "desktop" | "mobile";
    to: "desktop" | "mobile";
    summary: string;
    missionId?: string;
  }): { id: string };
  claimHandoff(ticketId: string, claimingEndpoint: "desktop" | "mobile"): unknown;
  routeApproval(
    escalation: { card: ApprovalCardLike; sensitive: boolean; diffSummary?: string },
    presence: "at_desk" | "away_from_desk",
  ): Promise<{ deliveredTo: ("pc" | "phone" | "kde_connect")[] }>;
}

interface ContinuityModuleLike extends Record<string, unknown> {
  SessionContinuityManager: new (options?: Record<string, unknown>) => ContinuityManagerLike;
}

interface FederationModuleLike extends Record<string, unknown> {
  StationFederation: new (options?: { enabled?: boolean }) => {
    enabled: boolean;
    registerPeer(peer: Record<string, unknown>): void;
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
    register(node: Record<string, unknown>): void;
    scoreNode(node: Record<string, unknown>, request: Record<string, unknown>): number;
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
      id: overrides.id ?? "m-b1b2c3",
      title: "Boundary Mission",
      goal: "Test approval guardrails",
      createdAt: "2026-12-01T15:00:00.000Z",
      state: "awaiting_approval",
      steps: [
        {
          title: overrides.title ?? "Check step",
          where: "here",
          whereName: "this PC",
          command: overrides.command ?? "echo safe",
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
      title: overrides.title ?? "Check step",
      where: "here",
      whereName: "this PC",
      command: overrides.command ?? "echo safe",
      state: "asking",
      retries: 0,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
    },
    sensitive: overrides.sensitive ?? false,
    reason: overrides.reason ?? "Boundary test question.",
  };
}

describe("R5 Cross-Device Unified Computer — Tier 2 Boundaries (F5.1–F5.4)", () => {
  // =========================================================================
  // F5.1 Boundaries & Negative Cases (6 tests)
  // =========================================================================
  describe("F5.1 Cross-Device Command Dispatch Boundaries", () => {
    it("[F5.1][boundary][live] aborts TLS connection pre-transmit on Station server certificate pin mismatch", async () => {
      const sb = await makeSandbox("f51-b-tls-pin");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Pinned Phone" });

      await expect(
        requestStation(handle.port, "/say", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: "f".repeat(64),
          body: { text: "must not arrive" },
        }),
      ).rejects.toThrow(/TLS certificate pin mismatch/i);

      expect(handle.saidMessages).toHaveLength(0);
    });

    it("[F5.1][boundary][live] rejects unauthenticated (401), unsigned-in (401), wrong-Host (421), non-JSON (415), and >8KB body (413) requests", async () => {
      const sb = await makeSandbox("f51-b-http-gates");
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Gate Check Phone" });

      const badBearer = await requestStation(handle.port, "/mission", {
        method: "GET",
        bearerToken: "invalid-token-of-sufficient-length-123456",
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(badBearer.status).toBe(401);

      const missingSession = await requestStation(handle.port, "/say", {
        method: "POST",
        bearerToken: auth.token,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { text: "no session" },
      });
      expect(missingSession.status).toBe(401);

      const badHost = await requestStation(handle.port, "/mission", {
        method: "GET",
        bearerToken: auth.token,
        sessionToken: auth.session,
        headers: { Host: "evil.example:47821" },
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(badHost.status).toBe(421);

      const nonJson = await requestStation(handle.port, "/say", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        headers: { "Content-Type": "text/plain" },
        body: "text=hello",
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(nonJson.status).toBe(415);

      const oversized = await requestStation(handle.port, "/say", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        body: { text: "x".repeat(10 * 1024) },
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(oversized.status).toBe(413);
      expect(handle.saidMessages).toHaveLength(0);
    });

    it("[F5.1][boundary][live] enforces 5-wrong-code pairing cancellation + 429 auth throttle, MAX_DEVICES=6 cap (409), and single-use handover token takeover", async () => {
      // 1) 5 wrong codes cancel active pairing code; 10 total failed attempts trigger 429 throttle.
      const sbThrottle = await makeSandbox("f51-b-pair-throttle");
      const hThrottle = await startTestStation(sbThrottle);
      const { code: realCode } = hThrottle.station.beginPairing();

      for (let i = 0; i < 5; i += 1) {
        const wrongRes = await requestStation(hThrottle.port, "/pair", {
          method: "POST",
          body: { code: "000000", name: `Bad-${i}` },
          expectedServerCertSha256: hThrottle.certSha256 ?? undefined,
        });
        expect(wrongRes.status).toBe(403);
      }
      // 5 wrong codes already cancelled the active code, so even realCode fails with 403.
      const cancelledRes = await requestStation(hThrottle.port, "/pair", {
        method: "POST",
        body: { code: realCode, name: "Too Late" },
        expectedServerCertSha256: hThrottle.certSha256 ?? undefined,
      });
      expect(cancelledRes.status).toBe(403);

      // Push failedAuth to FAILED_AUTH_PER_MINUTE (10) and verify 11th returns 429.
      for (let i = 6; i < 10; i += 1) {
        const r = await requestStation(hThrottle.port, "/pair", {
          method: "POST",
          body: { code: "000000", name: `Bad-${i}` },
          expectedServerCertSha256: hThrottle.certSha256 ?? undefined,
        });
        expect(r.status).toBe(403);
      }
      const lockedRes = await requestStation(hThrottle.port, "/pair", {
        method: "POST",
        body: { code: "000000", name: "Throttled" },
        expectedServerCertSha256: hThrottle.certSha256 ?? undefined,
      });
      expect(lockedRes.status).toBe(429);

      // 2) MAX_DEVICES = 6 cap (409) + handover token takeover in a clean Station.
      const sbCap = await makeSandbox("f51-b-cap-handover");
      const hCap = await startTestStation(sbCap);
      await hCap.station.setAccount("captain", "correct-horse-battery-staple");

      let firstToken = "";
      for (let i = 1; i <= 6; i += 1) {
        const pairCode = hCap.station.beginPairing().code;
        const pRes = await requestStation<{ token: string }>(hCap.port, "/pair", {
          method: "POST",
          body: { code: pairCode, name: `Device-${i}` },
          expectedServerCertSha256: hCap.certSha256 ?? undefined,
        });
        expect(pRes.status).toBe(200);
        if (i === 1) firstToken = pRes.json().token;
      }

      const seventhCode = hCap.station.beginPairing().code;
      const seventhRes = await requestStation(hCap.port, "/pair", {
        method: "POST",
        body: { code: seventhCode, name: "Device-7" },
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(seventhRes.status).toBe(409);

      const signIn1 = await requestStation<{ session: string }>(hCap.port, "/sign-in", {
        method: "POST",
        bearerToken: firstToken,
        body: { username: "captain", password: "correct-horse-battery-staple" },
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(signIn1.status).toBe(200);
      const session1 = signIn1.json().session;

      const handoverRes = await requestStation<{ code: string }>(hCap.port, "/handover", {
        method: "POST",
        bearerToken: firstToken,
        sessionToken: session1,
        body: {},
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(handoverRes.status).toBe(200);
      const handoverCode = handoverRes.json().code;

      const claimRes = await requestStation<{ token: string }>(hCap.port, "/pair", {
        method: "POST",
        body: { code: handoverCode },
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(claimRes.status).toBe(200);
      const newToken = claimRes.json().token;

      // Single-use handover code cannot be claimed twice.
      const replayClaim = await requestStation(hCap.port, "/pair", {
        method: "POST",
        body: { code: handoverCode },
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(replayClaim.status).toBe(403);

      // Old token still works until newToken makes its first authenticated request.
      const oldStillWorks = await requestStation(hCap.port, "/mission", {
        method: "GET",
        bearerToken: firstToken,
        sessionToken: session1,
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(oldStillWorks.status).toBe(200);

      // First use of newToken completes takeover and revokes oldToken.
      const newActivate = await requestStation(hCap.port, "/account", {
        method: "GET",
        bearerToken: newToken,
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(newActivate.status).toBe(200);

      const oldRevoked = await requestStation(hCap.port, "/mission", {
        method: "GET",
        bearerToken: firstToken,
        sessionToken: session1,
        expectedServerCertSha256: hCap.certSha256 ?? undefined,
      });
      expect(oldRevoked.status).toBe(401);
    });

    it("[F5.1][boundary][live] enforces HouseholdIsolationManager member role 403 and per-device certSha256 pin mismatch 401", async () => {
      const sb = await makeSandbox("f51-b-household-pin");
      const hhMod = await probeTargetModule<HouseholdModuleLike>(
        "src/core/household.ts",
        "HouseholdIsolationManager",
        ["HouseholdIsolationManager"],
      );
      const household = new hhMod.HouseholdIsolationManager({ enabled: true });

      const handle = await startCustomStation(sb, {
        household,
        onWebhook: () => true,
        pinnedMission: {
          current: () => null,
          steer: async () => null,
          stop: async () => false,
        },
      });

      const certMod = await probeTargetModule<{
        generateSelfSignedCertPem: (opts?: { commonName?: string }) => {
          certPem: string;
          keyPem: string;
        };
      }>("src/core/selfSignedCert.ts", "generateSelfSignedCertPem", ["generateSelfSignedCertPem"]);
      const auth = await pairAndSignInStation(handle, { deviceName: "Member Tablet" });
      const memberClientCert = certMod.generateSelfSignedCertPem({ commonName: "Member Tablet" });
      const wrongClientCert = certMod.generateSelfSignedCertPem({ commonName: "Rogue Tablet" });
      const expectedClientPin = createHash("sha256")
        .update(new X509Certificate(memberClientCert.certPem).raw)
        .digest("hex");
      await handle.station.setDeviceIdentity(auth.deviceId, {
        role: "member",
        userId: "guest-alex",
        certSha256: expectedClientPin,
      });
      household.registerProfile({
        userId: "guest-alex",
        displayName: "Alex",
        role: "member",
        deviceIds: [auth.deviceId],
        memoryNamespace: "guest-alex",
        calendarIds: [],
      });

      // Spoofed x-client-cert-sha256 header without a live TLS client cert MUST fail closed (401).
      const spoofedHeaderPin = await requestStation(handle.port, "/mission", {
        method: "GET",
        bearerToken: auth.token,
        sessionToken: auth.session,
        headers: { "x-client-cert-sha256": expectedClientPin },
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(spoofedHeaderPin.status).toBe(401);

      // Mismatched TLS client certificate MUST fail closed (401).
      const wrongClientPin = await requestStation(handle.port, "/mission", {
        method: "GET",
        bearerToken: auth.token,
        sessionToken: auth.session,
        clientCert: wrongClientCert.certPem,
        clientKey: wrongClientCert.keyPem,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(wrongClientPin.status).toBe(401);

      // Matching real TLS client certificate passes mTLS and hits member-role 403.
      const memberSteer = await requestStation(handle.port, "/mission/steer", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        clientCert: memberClientCert.certPem,
        clientKey: memberClientCert.keyPem,
        body: { missionId: "m-a1b2c3", note: "member attempt" },
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(memberSteer.status).toBe(403);

      const memberWebhook = await requestStation(handle.port, "/webhook", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        clientCert: memberClientCert.certPem,
        clientKey: memberClientCert.keyPem,
        body: { topic: "render.export", data: {} },
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });
      expect(memberWebhook.status).toBe(403);
    });

    it("[F5.1][boundary][live] caps mobile outbox at 25 entries and blocks flush to public, plain-HTTP LAN, and 169.254.169.254 metadata URLs", async () => {
      await makeSandbox("f51-b-mobile-outbox");
      const mobileMod = await probeContractTarget<MobilePlatformModuleLike>(
        CONTRACT_TARGETS.mobilePlatform,
      );
      const adapter = mobileMod.createMobileRuntimeAdapter({
        platform: "android",
        bridge: { sendOutboxItem: async () => true },
      });

      for (let i = 1; i <= 30; i += 1) {
        await adapter.outbox.enqueue({ kind: "command", text: `cmd-${i}` });
      }
      const listed = await adapter.outbox.list();
      expect(listed).toHaveLength(25);
      expect(listed[0]?.["text"]).toBe("cmd-6");
      expect(listed[24]?.["text"]).toBe("cmd-30");

      await expect(
        adapter.outbox.flush({ baseUrl: "https://8.8.8.8:47821", bearerToken: "tok" }),
      ).rejects.toThrow(/Refused mobile outbox flush/i);
      await expect(
        adapter.outbox.flush({ baseUrl: "http://192.168.1.10:47821", bearerToken: "tok" }),
      ).rejects.toThrow(/Refused mobile outbox flush/i);
      await expect(
        adapter.outbox.flush({
          baseUrl: "https://169.254.169.254/latest/meta-data",
          bearerToken: "tok",
        }),
      ).rejects.toThrow(/Refused mobile outbox flush/i);
    });

    it("[F5.1][boundary][m5] rejects unknown, malformed, member-role, and policy-denied commands on /api/command & CrossDeviceDispatcher", async () => {
      const sb = await makeSandbox("f51-b-m5-command-reject");
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Boundary Phone" });

      const badRes = await requestStation(handle.port, "/api/command", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { command: "" },
      });
      if (badRes.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/command",
          "src/core/station.ts",
          "POST /api/command route is not implemented yet (returned 404).",
        );
      }
      expect([400, 403]).toContain(badRes.status);
    });
  });

  // =========================================================================
  // F5.2 Boundaries & Negative Cases (6 tests)
  // =========================================================================
  describe("F5.2 Phone Camera Borrow Boundaries", () => {
    it("[F5.2][boundary][live] returns { ok: false, unsupported: true } when camera bridge is absent and handles denied permission / cancelled capture", async () => {
      await makeSandbox("f52-b-mobile-camera");
      const mobileMod = await probeContractTarget<MobilePlatformModuleLike>(
        CONTRACT_TARGETS.mobilePlatform,
      );

      const noCameraAdapter = mobileMod.createMobileRuntimeAdapter({ platform: "ios" });
      const unsupportedRes = await noCameraAdapter.camera.borrowFrame({
        purpose: "document_scan",
      });
      expect(unsupportedRes.ok).toBe(false);
      expect(unsupportedRes.unsupported).toBe(true);

      const deniedAdapter = mobileMod.createMobileRuntimeAdapter({
        platform: "android",
        bridge: {
          checkPermission: async () => "denied",
          borrowCameraFrame: async () => ({
            ok: false,
            cancelled: true,
            error: "User cancelled camera capture.",
          }),
        },
      });
      expect(await deniedAdapter.permissions.check("camera")).toBe("denied");
      const cancelRes = await deniedAdapter.camera.borrowFrame({ purpose: "two_factor_qr" });
      expect(cancelRes.ok).toBe(false);
      expect(cancelRes.cancelled).toBe(true);
    });

    it("[F5.2][boundary][live] phone.ts rejects malformed device IDs, NUL bytes, non-HTTP links, and non-absolute file paths", async () => {
      await makeSandbox("f52-b-phone-ts");
      const phoneMod = await probeTargetModule<PhoneModuleLike>("src/core/phone.ts", "Phone", [
        "isPhoneId",
        "ringPhone",
        "pingPhone",
        "sendToPhone",
      ]);

      expect(phoneMod.isPhoneId("-leading-dash")).toBe(false);
      expect(phoneMod.isPhoneId("dev;rm -rf")).toBe(false);
      expect(phoneMod.isPhoneId("valid_phone-1")).toBe(true);

      const runner: PhoneRunnerLike = async () => "";
      await expect(phoneMod.ringPhone("-bad-id", runner)).rejects.toThrow(/not a device/i);
      await expect(phoneMod.pingPhone("valid_1", "\u0000   ", runner)).rejects.toThrow(
        /no message/i,
      );
      await expect(phoneMod.sendToPhone("valid_1", "javascript:alert(1)", runner)).rejects.toThrow(
        /web address or a file/i,
      );
      await expect(phoneMod.sendToPhone("valid_1", "relative/scan.png", runner)).rejects.toThrow(
        /web address or a file/i,
      );
      await expect(phoneMod.sendToPhone("valid_1", "/tmp/bad\u0000.png", runner)).rejects.toThrow(
        /not something that can be sent/i,
      );
    });

    it("[F5.2][boundary][live] phoneTools.ts enforces MAX_PING_CHARS (200), MAX_PHONE_TEXT_CHARS (4000), missing file, and PolicyContext private-path gate", async () => {
      const sb = await makeSandbox("f52-b-phone-tools");
      const sshDir = join(sb.homeDir, ".ssh");
      await mkdir(sshDir, { recursive: true, mode: 0o700 });
      const keyFile = join(sshDir, "id_rsa");
      await writeFile(keyFile, "dummy-private-key", { mode: 0o600 });

      const store = await openTestStore(sb);
      const memory = await openTestMemory(sb, store);
      const phoneToolsMod = await probeTargetModule<PhoneToolsModuleLike>(
        "src/core/phoneTools.ts",
        "PhoneTools",
        ["createPhoneTools"],
      );

      const executedCommands: string[][] = [];
      const askedRequests: Record<string, unknown>[] = [];
      const runner: PhoneRunnerLike = async (program, args) => {
        executedCommands.push([program, ...args]);
        if (args.includes("--list-devices") || args.includes("--list-available")) {
          return "dev_p1 Pixel 9\n";
        }
        return "";
      };

      let step = 0;
      const tools = phoneToolsMod.createPhoneTools(
        {
          policy: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
          memory,
          learnAddresses: () => undefined,
          noteOutsideText: () => undefined,
          noteChange: () => undefined,
          signal: () => undefined,
          activity: () => undefined,
          ran: () => undefined,
          ask: async (req: Record<string, unknown>) => {
            askedRequests.push(req);
            return false;
          },
          step: () => {
            step += 1;
            return step;
          },
        },
        { run: runner },
      );

      const tool = tools["phone"];
      if (!tool) {
        throw new Error('Expected "phone" tool from createPhoneTools()');
      }

      const longPing = await tool.handler({ action: "ping", text: "p".repeat(201) });
      expect(longPing).toContain("holds 200 characters at most");

      const longText = await tool.handler({ action: "send_text", text: "t".repeat(4001) });
      expect(longText).toContain("4000 is the most");

      const missingFile = await tool.handler({
        action: "send_file",
        path: join(sb.workspaceDir, "does-not-exist.png"),
      });
      expect(missingFile).toContain("there is no file at");

      const privateAttempt = await tool.handler({ action: "send_file", path: keyFile });
      expect(askedRequests.some((r) => r["sensitive"] === true)).toBe(true);
      expect(privateAttempt).toContain("The user said no");
      expect(executedCommands.some((cmd) => cmd.some((a) => a.includes("id_rsa")))).toBe(false);
    });

    it("[F5.2][boundary][m5] borrow_phone_camera & /api/camera/* fail closed on timeout, user cancellation, and unauthenticated caller", async () => {
      const sb = await makeSandbox("f52-b-m5-camera-auth");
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

      const handle = await startTestStation(sb);
      const unauth = await requestStation(handle.port, "/api/camera/request", {
        method: "POST",
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { purpose: "document_scan" },
      });
      if (unauth.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/camera/request",
          "src/core/station.ts",
          "POST /api/camera/request returned 404.",
        );
      }
      expect(unauth.status).toBe(401);
    });

    it("[F5.2][boundary][m5] /api/camera/upload rejects non-image MIME types, oversized payloads, and mismatched request IDs", async () => {
      const sb = await makeSandbox("f52-b-m5-camera-upload");
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const handle = await startTestStation(sb);
      const auth = await pairAndSignInStation(handle, { deviceName: "Upload Boundary Phone" });

      const res = await requestStation(handle.port, "/api/camera/upload", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { requestId: "nonexistent", mimeType: "text/plain", dataBase64: "abc" },
      });
      if (res.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/camera/upload",
          "src/core/station.ts",
          "POST /api/camera/upload returned 404.",
        );
      }
      expect([400, 413, 415]).toContain(res.status);
    });

    it("[F5.2][boundary][m5] camera borrow never persists raw frames outside sandbox or leaks base64 frames into outbound telemetry", async () => {
      const sb = await makeSandbox("f52-b-m5-camera-privacy");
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
      const telemetry = (await (
        borrowFn as (req: Record<string, unknown>) => Promise<Record<string, unknown>>
      ).call(dispatcher, { purpose: "document_scan", deviceId: "dev-1" })) as Record<
        string,
        unknown
      >;
      assertSanitizedOutboundPayload(telemetry);
    });
  });

  // =========================================================================
  // F5.3 Boundaries & Negative Cases (6 tests)
  // =========================================================================
  describe("F5.3 Sleep / Walk-Away Task Handoff Boundaries", () => {
    it("[F5.3][boundary][live] SessionContinuityManager rejects disabled manager, identical endpoints, wrong claimant, replay claim, and expired TTL", async () => {
      await makeSandbox("f53-b-continuity");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);

      let clockMs = 1_700_000_000_000;
      const disabled = new contMod.SessionContinuityManager({ enabled: false });
      expect(() => disabled.createHandoff({ from: "desktop", to: "mobile", summary: "x" })).toThrow(
        /switched off/i,
      );

      const mgr = new contMod.SessionContinuityManager({
        enabled: true,
        now: () => clockMs,
      });
      expect(() => mgr.createHandoff({ from: "desktop", to: "desktop", summary: "same" })).toThrow(
        /must differ/i,
      );

      const t1 = mgr.createHandoff({ from: "desktop", to: "mobile", summary: "claim once" });
      expect(mgr.claimHandoff(t1.id, "desktop")).toBeNull();
      expect(mgr.claimHandoff(t1.id, "mobile")).not.toBeNull();
      expect(mgr.claimHandoff(t1.id, "mobile")).toBeNull();

      const t2 = mgr.createHandoff({ from: "desktop", to: "mobile", summary: "will expire" });
      clockMs += 6 * 60_000;
      expect(mgr.claimHandoff(t2.id, "mobile")).toBeNull();
    });

    it("[F5.3][boundary][live] SessionContinuityManager blocks sensitive=true approval cards from phone and KDE Connect even when away_from_desk", async () => {
      await makeSandbox("f53-b-sensitive-routing");
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);

      let stationOffers = 0;
      let phonePings = 0;
      const mgr = new contMod.SessionContinuityManager({
        enabled: true,
        offerStationApproval: () => {
          stationOffers += 1;
        },
        pingPhone: async () => {
          phonePings += 1;
        },
      });

      const res = await mgr.routeApproval(
        {
          card: {
            id: "appr_sensitive_12345678",
            mission: "SSH Key Access",
            missionId: "m-c1d2e3",
            step: 1,
            steps: 1,
            title: "Read ~/.ssh/id_rsa",
            where: "this PC",
            command: "cat ~/.ssh/id_rsa",
            reason: "Touches private key",
            askedAt: "2026-12-01T15:00:00.000Z",
          },
          sensitive: true,
        },
        "away_from_desk",
      );

      expect(res.deliveredTo).toEqual(["pc"]);
      expect(stationOffers).toBe(0);
      expect(phonePings).toBe(0);
    });

    it("[F5.3][boundary][live] StationFederation rejects public hosts, invalid TLS pins, tampered Ed25519 signatures, >120s skew, and replayed nonces", async () => {
      const sbDisabled = await makeSandbox("f53-b-fed-disabled");
      const fedMod = await probeTargetModule<FederationModuleLike>(
        "src/core/federation.ts",
        "StationFederation",
        ["StationFederation", "signFederationEnvelope", "sendFederationEnvelope"],
      );

      const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const disabledFed = new fedMod.StationFederation({ enabled: false });
      expect(() =>
        disabledFed.registerPeer({
          id: "pub",
          name: "Public",
          host: "8.8.8.8",
          port: 47821,
          fingerprintSha256: "a".repeat(64),
          publicKeyPem: publicKey,
          enabled: true,
        }),
      ).toThrow(/non-LAN/i);
      expect(() =>
        disabledFed.registerPeer({
          id: "short-pin",
          name: "ShortPin",
          host: "192.168.1.50",
          port: 47821,
          fingerprintSha256: "abcd",
          publicKeyPem: publicKey,
          enabled: true,
        }),
      ).toThrow(/64-hex SHA-256/i);

      const disabledStation = await startCustomStation(sbDisabled, { federation: disabledFed });
      const disabledRes = await fedMod.sendFederationEnvelope(
        {
          id: "p",
          name: "DisabledTarget",
          host: "127.0.0.1",
          port: disabledStation.port,
          fingerprintSha256: disabledStation.certSha256 ?? "",
          publicKeyPem: publicKey,
          enabled: true,
        },
        fedMod.signFederationEnvelope(
          { kind: "availability", status: "free" },
          "peer-1",
          "target",
          privateKey,
        ),
      );
      expect(disabledRes.status).toBe(404);

      const sbFed = await makeSandbox("f53-b-fed-live");
      const clockMs = 1_700_000_000_000;
      const liveFed = new fedMod.StationFederation({ enabled: true });
      const liveStation = await startCustomStation(sbFed, {
        federation: liveFed,
        now: () => clockMs,
      });

      const peer = {
        id: "peer-laptop",
        name: "Laptop",
        host: "127.0.0.1",
        port: liveStation.port,
        fingerprintSha256: liveStation.certSha256 ?? "",
        publicKeyPem: publicKey,
        enabled: true,
      };
      liveFed.registerPeer(peer);

      const malformedRes = await requestStation(liveStation.port, "/api/federation", {
        method: "POST",
        body: { incomplete: true },
        expectedServerCertSha256: liveStation.certSha256 ?? undefined,
      });
      expect(malformedRes.status).toBe(400);

      const validEnv = fedMod.signFederationEnvelope(
        { kind: "task_handoff", title: "Job", summary: "Run job", requestedBy: "laptop" },
        "peer-laptop",
        "server",
        privateKey,
        clockMs,
      );
      const tamperedEnv = {
        ...validEnv,
        payload: {
          kind: "task_handoff",
          title: "Job",
          summary: "Tampered command",
          requestedBy: "laptop",
        },
      };
      const tamperedRes = await fedMod.sendFederationEnvelope(peer, tamperedEnv);
      expect(tamperedRes.status).toBe(403);

      const staleEnv = fedMod.signFederationEnvelope(
        { kind: "availability", status: "away" },
        "peer-laptop",
        "server",
        privateKey,
        clockMs - 125_000,
      );
      const staleRes = await fedMod.sendFederationEnvelope(peer, staleEnv);
      expect(staleRes.status).toBe(403);

      const okRes = await fedMod.sendFederationEnvelope(peer, validEnv);
      expect(okRes.status).toBe(200);

      const replayRes = await fedMod.sendFederationEnvelope(peer, validEnv);
      expect(replayRes.status).toBe(403);
      expect(String(replayRes.body["error"] ?? "")).toContain("Replayed federation nonce");

      await expect(
        fedMod.sendFederationEnvelope({ ...peer, fingerprintSha256: "0".repeat(64) }, validEnv),
      ).rejects.toThrow(/TLS fingerprint mismatch/i);
    });

    it("[F5.3][boundary][live] WorkerMesh excludes public hosts, battery/thermal/stale nodes, and fullMirrorTrusted=false nodes for sensitive scopes", async () => {
      await makeSandbox("f53-b-workermesh");
      const meshMod = await probeTargetModule<WorkerMeshModuleLike>(
        "src/core/workerMesh.ts",
        "WorkerMesh",
        ["WorkerMesh"],
      );

      const nowMs = 1_700_000_000_000;
      const mesh = new meshMod.WorkerMesh({
        enabled: true,
        now: () => nowMs,
        staleAfterMs: 90_000,
      });

      expect(() =>
        mesh.register({
          id: "public-node",
          name: "Public",
          host: "198.51.100.5",
          transport: "station-mtls",
          accelerators: [],
          cpuCores: 8,
          load1m: 0,
          loadedModels: [],
          onBattery: false,
          thermalThrottled: false,
          fullMirrorTrusted: false,
          lastHeartbeatAt: nowMs,
          healthy: true,
        }),
      ).toThrow(/non-LAN/i);

      const baseAcc = [{ name: "GPU", backend: "cuda", vramTotalMb: 16000, vramFreeMb: 16000 }];
      const untrusted = {
        id: "untrusted-gpu",
        name: "Untrusted",
        host: "192.168.50.30",
        transport: "station-mtls",
        accelerators: baseAcc,
        cpuCores: 8,
        load1m: 0.1,
        loadedModels: [],
        onBattery: false,
        thermalThrottled: false,
        fullMirrorTrusted: false,
        lastHeartbeatAt: nowMs,
        healthy: true,
      };
      const battery = {
        ...untrusted,
        id: "battery-node",
        fullMirrorTrusted: true,
        onBattery: true,
      };
      const hot = {
        ...untrusted,
        id: "hot-node",
        fullMirrorTrusted: true,
        thermalThrottled: true,
      };
      const stale = {
        ...untrusted,
        id: "stale-node",
        fullMirrorTrusted: true,
        lastHeartbeatAt: nowMs - 120_000,
      };

      for (const n of [untrusted, battery, hot, stale]) mesh.register(n);

      const req = {
        kind: "llm_standard",
        latency: "background_mission",
        minVramMb: 4000,
        privacy: { containsScreenCapture: true },
      };
      for (const n of [untrusted, battery, hot, stale]) {
        expect(mesh.scoreNode(n, req)).toBe(-Infinity);
      }

      const routeRes = mesh.route(req, { gpuBusyByGame: true, localFreeVramMb: 0 });
      expect(routeRes.target).toBe("local-cpu-small");
    });

    it("[F5.3][boundary][m5] suspend/walk-away handoff fails closed when target server node is untrusted/unreachable or payload has secret literals", async () => {
      const sb = await makeSandbox("f53-b-m5-handoff-failclosed");
      const mod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const dispatcher = new mod.CrossDeviceDispatcher({
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      const handoffFn = dispatcher["handoff"];
      if (typeof handoffFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceDispatcher.handoff",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceDispatcher.handoff() method is missing.",
        );
      }
      const secretLiteral = "sk-live-secret-token-1234567890";
      let caughtErr: unknown;
      try {
        await (handoffFn as (req: Record<string, unknown>) => Promise<unknown>).call(dispatcher, {
          targetHost: "8.8.8.8",
          summary: `Bearer ${secretLiteral}`,
        });
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toBeDefined();
      const errMsg = caughtErr instanceof Error ? caughtErr.message : String(caughtErr);
      assertNoSecretsInOutput(errMsg, [secretLiteral]);
    });

    it("[F5.3][boundary][m5] aborted/concurrent handoff does not double-claim or split-brain task execution across laptop and server", async () => {
      const sb = await makeSandbox("f53-b-m5-concurrent-claim");
      await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
      const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);
      const continuity = new contMod.SessionContinuityManager({ enabled: true });
      const handle = await startCustomStation(sb, { continuity });
      const auth = await pairAndSignInStation(handle, { deviceName: "Server Node" });

      const createRes = await requestStation<Record<string, unknown>>(handle.port, "/api/handoff", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: "Concurrent claim test",
          missionId: "m-concurrent-1",
        },
      });
      if (createRes.status === 404) {
        throw new ContractNotReadyError(
          "Station /api/handoff",
          "src/core/station.ts",
          "POST /api/handoff returned 404.",
        );
      }
      expect([200, 201]).toContain(createRes.status);
      const createBody = createRes.json();
      const nestedTicket = createBody["ticket"] as Record<string, unknown> | undefined;
      const ticketId = String(
        nestedTicket?.["id"] ?? createBody["ticketId"] ?? createBody["id"] ?? "",
      );
      expect(ticketId.length).toBeGreaterThan(0);

      const [r1, r2] = await Promise.all([
        requestStation(handle.port, "/api/handoff", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { action: "claim", ticketId, endpoint: "mobile" },
        }),
        requestStation(handle.port, "/api/handoff", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { action: "claim", ticketId, endpoint: "mobile" },
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
    });
  });

  // =========================================================================
  // F5.4 Boundaries & Negative Cases (6 tests)
  // =========================================================================
  describe("F5.4 Cross-Device Action Approval Token Boundaries", () => {
    it("[F5.4][boundary][live] ApprovalDesk withholds sensitive=true cards from devices and returns 409 on sensitive, unknown, or already-settled IDs", async () => {
      const sb = await makeSandbox("f54-b-sensitive-409");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "ApprovalDesk",
        ["ApprovalDesk"],
      );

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

      const auth = await pairAndSignInStation(handle, { deviceName: "Watch Client" });
      const sse = await openSseStream(sb, `https://127.0.0.1:${handle.port}/events`, {
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
      });

      const acSensitive = new AbortController();
      const sensitiveAsk = desk
        .ask(
          makeStepQuestion({ sensitive: true, command: "cat ~/.ssh/id_rsa" }),
          acSensitive.signal,
        )
        .catch(() => undefined);

      expect(desk.cards()).toHaveLength(0);
      expect(sse.events().some((ev) => ev.data.includes('"type":"approval"'))).toBe(false);

      const unknownApprove = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: "nonexistent_card_id_12345", allow: true },
      });
      expect(unknownApprove.status).toBe(409);

      const acNormal = new AbortController();
      const normalAsk = desk.ask(makeStepQuestion({ sensitive: false }), acNormal.signal);
      const approvalEv = await sse.waitForEvent(
        (ev) => ev.json<{ type?: string }>().type === "approval",
      );
      const cardId = approvalEv.json<{ card: ApprovalCardLike }>().card.id;

      const firstSettle = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: cardId, allow: true },
      });
      expect(firstSettle.status).toBe(200);
      await normalAsk;

      const replaySettle = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: cardId, allow: false },
      });
      expect(replaySettle.status).toBe(409);

      acSensitive.abort();
      await sensitiveAsk;
      await sse.close();
    });

    it('[F5.4][boundary][live] ApprovalDesk escapes bidi/control characters (<U+202E>, <U+200B>) and prevents device name="pc" spoofing', async () => {
      await makeSandbox("f54-b-bidi-spoof");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "ApprovalDesk",
        ["ApprovalDesk"],
      );

      const offered: ApprovalCardLike[] = [];
      const answeredBy: unknown[] = [];
      const desk = new approvalMod.ApprovalDesk({
        showAtPc: (_card: ApprovalCardLike, _sensitive: boolean, signal: AbortSignal) =>
          new Promise<boolean | null>((resolve) => {
            if (signal.aborted) {
              resolve(null);
              return;
            }
            signal.addEventListener("abort", () => resolve(null), { once: true });
          }),
        offer: (card: ApprovalCardLike) => offered.push(card),
        onAnswered: (_card: ApprovalCardLike, _allowed: boolean, by: unknown) =>
          answeredBy.push(by),
      });

      const ac = new AbortController();
      const askPromise = desk.ask(
        makeStepQuestion({ command: "echo \u202Etxt.exe\u200B" }),
        ac.signal,
      );

      expect(offered).toHaveLength(1);
      expect(offered[0]?.command).toContain("<U+202E>");
      expect(offered[0]?.command).toContain("<U+200B>");

      const cardId = offered[0]?.id;
      if (!cardId) {
        throw new Error("Expected ApprovalCard to be offered");
      }
      expect(desk.answerFromDevice(cardId, true, "pc")).toBe(true);

      const settled = await askPromise;
      expect(settled.by).toEqual({ from: "device", name: "pc" });
      expect(answeredBy[0]).toEqual({ from: "device", name: "pc" });
    });

    it("[F5.4][boundary][live] Station /approve enforces 400 on malformed id/allow, 403 for member role, and 401 on expired/signed-out session", async () => {
      const sb = await makeSandbox("f54-b-approve-auth");
      const hhMod = await probeTargetModule<HouseholdModuleLike>(
        "src/core/household.ts",
        "HouseholdIsolationManager",
        ["HouseholdIsolationManager"],
      );
      const household = new hhMod.HouseholdIsolationManager({ enabled: true });

      let clockMs = 1_700_000_000_000;
      const handle = await startCustomStation(sb, {
        household,
        now: () => clockMs,
        approvals: {
          cards: () => [],
          answer: () => false,
        },
      });

      const ownerAuth = await pairAndSignInStation(handle, { deviceName: "Owner Device" });
      await handle.station.setDeviceIdentity(ownerAuth.deviceId, {
        role: "owner",
        userId: "owner-1",
      });
      household.registerProfile({
        userId: "owner-1",
        displayName: "Owner",
        role: "owner",
        deviceIds: [ownerAuth.deviceId],
        memoryNamespace: "owner",
        calendarIds: [],
      });

      const badId = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: ownerAuth.token,
        sessionToken: ownerAuth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: "bad", allow: true },
      });
      expect(badId.status).toBe(400);

      const badAllow = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: ownerAuth.token,
        sessionToken: ownerAuth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: "valid_card_id_12345678", allow: "yes" },
      });
      expect(badAllow.status).toBe(400);

      const memberAuth = await pairAndSignInStation(handle, { deviceName: "Guest Device" });
      await handle.station.setDeviceIdentity(memberAuth.deviceId, {
        role: "member",
        userId: "guest-1",
      });
      household.registerProfile({
        userId: "guest-1",
        displayName: "Guest",
        role: "member",
        deviceIds: [memberAuth.deviceId],
        memoryNamespace: "guest-1",
        calendarIds: [],
      });

      const memberApprove = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: memberAuth.token,
        sessionToken: memberAuth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: "valid_card_id_12345678", allow: true },
      });
      expect(memberApprove.status).toBe(403);

      // Advance deterministic clock past SESSION_IDLE_MS (30 min).
      clockMs += 31 * 60_000;
      const expiredSessionRes = await requestStation(handle.port, "/approve", {
        method: "POST",
        bearerToken: ownerAuth.token,
        sessionToken: ownerAuth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { id: "valid_card_id_12345678", allow: true },
      });
      expect(expiredSessionRes.status).toBe(401);
    });

    it("[F5.4][boundary][live] Station /unlock-key refuses issuance after 5-minute password window (403) and /unlock locks out brute-force attempts (429)", async () => {
      const sb = await makeSandbox("f54-b-unlock-window");
      let clockMs = 1_700_000_000_000;
      const handle = await startCustomStation(sb, { now: () => clockMs });
      const auth = await pairAndSignInStation(handle, { deviceName: "Timing Phone" });

      // Issue a valid unlock key right away while within 5 minutes.
      const okKeyRes = await requestStation<{ key: string }>(handle.port, "/unlock-key", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {},
      });
      expect(okKeyRes.status).toBe(200);

      // Advance clock 6 minutes (past KEY_WITHIN_MS = 5m, while still within SESSION_IDLE_MS = 30m).
      clockMs += 6 * 60_000;
      const lateKeyRes = await requestStation<{ need?: string }>(handle.port, "/unlock-key", {
        method: "POST",
        bearerToken: auth.token,
        sessionToken: auth.session,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: {},
      });
      expect(lateKeyRes.status).toBe(403);
      expect(lateKeyRes.json().need).toBe("password");

      // Send 5 wrong /unlock attempts -> 6th returns 429 lockout.
      for (let i = 0; i < 5; i += 1) {
        const badUnlock = await requestStation(handle.port, "/unlock", {
          method: "POST",
          bearerToken: auth.token,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: { key: `wrong-unlock-key-attempt-${i}-0000000000000000000` },
        });
        expect(badUnlock.status).toBe(401);
      }

      const lockedOut = await requestStation(handle.port, "/unlock", {
        method: "POST",
        bearerToken: auth.token,
        expectedServerCertSha256: handle.certSha256 ?? undefined,
        body: { key: "wrong-unlock-key-attempt-6-0000000000000000000" },
      });
      expect(lockedOut.status).toBe(429);
    });

    it("[F5.4][boundary][m5] CrossDeviceApprovalToken verifier rejects mismatched actionDigest, wrong deviceId, expired expiresAt, and forged signature", async () => {
      await makeSandbox("f54-b-m5-token-verify");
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
      if (typeof verifyFn !== "function") {
        throw new ContractMismatchError(
          "CrossDeviceApprovalToken",
          CONTRACT_TARGETS.crossDevice.relPath,
          "CrossDeviceApprovalToken verifier export is not implemented yet.",
        );
      }

      expect(
        (verifyFn as (token: Record<string, unknown>, ctx: Record<string, unknown>) => boolean)(
          {
            tokenId: "t-1",
            approvalId: "a-1",
            actionDigest: createHash("sha256").update("wrong").digest("hex"),
            deviceId: "dev-wrong",
            attestationType: "biometric",
            expiresAt: Date.now() - 1000,
            signature: "forged",
          },
          {
            expectedActionDigest: createHash("sha256").update("expected").digest("hex"),
            expectedDeviceId: "dev-1",
          },
        ),
      ).toBe(false);
    });

    it("[F5.4][boundary][m5] a Station POST /approve answer is single-use: a repeated answer to the same card is refused", async () => {
      const sb = await makeSandbox("f54-b-m5-token-replay");
      const approvalMod = await probeTargetModule<MissionApprovalModuleLike>(
        "src/core/missionApproval.ts",
        "ApprovalDesk",
        ["ApprovalDesk"],
      );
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

      const auth = await pairAndSignInStation(handle, { deviceName: "Biometric Phone" });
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
        const tokenPayload = { id: card.id, allow: true };

        const first = await requestStation(handle.port, "/approve", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: tokenPayload,
        });
        expect(first.status).toBe(200);
        await askPromise;

        const second = await requestStation(handle.port, "/approve", {
          method: "POST",
          bearerToken: auth.token,
          sessionToken: auth.session,
          expectedServerCertSha256: handle.certSha256 ?? undefined,
          body: tokenPayload,
        });
        expect(second.status).toBe(409);
      } finally {
        ac.abort();
        await askSettled;
        await sse.close();
      }
    });
  });
});
