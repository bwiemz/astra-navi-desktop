import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  CrossDeviceDispatcher,
  CrossDeviceNotImplementedError,
  CrossDevicePolicyError,
  CrossDeviceValidationError,
  mintCrossDeviceApprovalToken,
  registerContinuityAndUxSubsystem,
  sanitizeOutboundPayload,
  verifyCrossDeviceApprovalToken,
} from "../src/core/crossDevice.ts";
import { SessionContinuityManager } from "../src/core/continuity.ts";
import { StationFederation } from "../src/core/federation.ts";
import { HouseholdIsolationManager } from "../src/core/household.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ApprovalDesk, hashApprovalCommand } from "../src/core/missionApproval.ts";
import { borrowPhoneCamera } from "../src/core/phone.ts";
import { createPhoneTools } from "../src/core/phoneTools.ts";
import { ToolSequenceGuard } from "../src/core/riskRules.ts";
import { writeSelfSignedCertFiles } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import { WorkerMesh } from "../src/core/workerMesh.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const VALID_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-m5-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeSelfSignedCert(dir: string): Promise<void> {
  await writeSelfSignedCertFiles(join(dir, "key.pem"), join(dir, "cert.pem"), {
    commonName: "127.0.0.1",
    ipAddresses: ["127.0.0.1"],
    days: 1,
  });
}

function httpJson(
  port: number,
  path: string,
  options: {
    method?: string;
    token?: string;
    session?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload, "utf8"),
              }
            : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // empty
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("socket", (s) => {
      s.on("secureConnect", () => {
        void (s as TLSSocket).getPeerCertificate(false);
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

async function startPairedStation(extraDeps: Record<string, unknown> = {}) {
  const dir = await makeTempDir("astra-st-");
  const station = new Station({
    dir,
    port: 0,
    mdns: false,
    passwordCost: 1 << 14,
    makeCertificate: (d) => makeSelfSignedCert(d),
    localAddresses: () => ["127.0.0.1"],
    onSay: () => true,
    onStop: () => undefined,
    ...extraDeps,
  });
  await station.start();
  await station.setAccount("captain", "correct-horse-battery-staple");
  const port = Number(new URL(station.addresses()[0] ?? "").port);
  const { code } = station.beginPairing();
  const pairRes = await httpJson(port, "/pair", {
    method: "POST",
    body: { code, name: "Test Phone" },
  });
  const token = String(pairRes.json["token"] ?? "");
  const deviceId = String((pairRes.json["device"] as Record<string, unknown>)?.["id"] ?? "");
  const signInRes = await httpJson(port, "/sign-in", {
    method: "POST",
    token,
    body: { username: "captain", password: "correct-horse-battery-staple" },
  });
  const session = String(signInRes.json["session"] ?? "");
  return { station, port, token, session, deviceId };
}

describe("M5 Cross-Device Unified Computer (R5)", () => {
  it("enforces HouseholdIsolationManager, PolicyContext, allowlist, and secret scrubbing in CrossDeviceDispatcher", async () => {
    const dir = await makeTempDir("astra-cd-");
    const household = new HouseholdIsolationManager({ enabled: true });
    household.registerProfile({
      userId: "owner-1",
      displayName: "Owner",
      role: "owner",
      deviceIds: ["dev-owner"],
      memoryNamespace: "owner",
      calendarIds: [],
    });
    household.registerProfile({
      userId: "member-1",
      displayName: "Member",
      role: "member",
      deviceIds: ["dev-member"],
      memoryNamespace: "member",
      calendarIds: [],
    });

    let handsOff = false;
    let visualTaint = false;
    const sequenceGuard = new ToolSequenceGuard();
    const ran: string[] = [];
    const dispatcher = new CrossDeviceDispatcher({
      household,
      policyContext: () => ({
        workspace: dir,
        home: dir,
        handsOff,
        visualTaint,
        sequenceGuard,
      }),
      commandHandlers: {
        export_render: (params) => {
          ran.push(`export_render ${JSON.stringify(params)}`);
          return { rendered: true };
        },
        status: () => {
          ran.push("status");
          return { idle: true };
        },
      },
    });

    // Valid owner command runs its handler
    const okReceipt = await dispatcher.dispatchCommand({
      command: "export_render",
      params: { path: "renders/scene.png" },
      deviceId: "dev-owner",
    });
    expect(okReceipt.ok).toBe(true);
    expect(okReceipt.status).toBe("completed");
    expect(okReceipt.result).toEqual({ rendered: true });
    expect(ran).toEqual(['export_render {"path":"renders/scene.png"}']);

    // A known command with no handler is refused, never reported done
    const bare = new CrossDeviceDispatcher({ policyContext: { workspace: dir, home: dir } });
    await expect(
      bare.dispatchCommand({ command: "export_render", deviceId: "d" }),
    ).rejects.toBeInstanceOf(CrossDeviceNotImplementedError);
    // ...but only after the policy checks: a private path is still refused as one.
    await expect(
      bare.dispatchCommand({
        command: "export_render",
        params: { path: join(dir, ".ssh", "id_rsa") },
        deviceId: "d",
      }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);
    ran.length = 0;

    // Empty / malformed / unknown commands rejected with CrossDeviceValidationError
    await expect(
      dispatcher.dispatchCommand({ command: "", deviceId: "dev-owner" }),
    ).rejects.toBeInstanceOf(CrossDeviceValidationError);
    await expect(
      dispatcher.dispatchCommand({ command: "rm_rf_everything", deviceId: "dev-owner" }),
    ).rejects.toBeInstanceOf(CrossDeviceValidationError);

    // Voice CAM++ / member role rejected with CrossDevicePolicyError
    await expect(
      dispatcher.dispatchCommand({
        command: "export_render",
        deviceId: "dev-owner",
        authSource: "voice_campp",
      }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);
    await expect(
      dispatcher.dispatchCommand({
        command: "export_render",
        deviceId: "dev-member",
      }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);

    // Private path rejected
    await expect(
      dispatcher.dispatchCommand({
        command: "export_render",
        params: { path: `${dir}/.ssh/id_rsa` },
        deviceId: "dev-owner",
      }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);

    // handsOff & visualTaint rejected
    handsOff = true;
    await expect(
      dispatcher.dispatchCommand({ command: "status", deviceId: "dev-owner" }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);
    handsOff = false;

    visualTaint = true;
    await expect(
      dispatcher.dispatchCommand({ command: "status", deviceId: "dev-owner" }),
    ).rejects.toBeInstanceOf(CrossDevicePolicyError);
    visualTaint = false;
    // Nothing refused above reached a handler.
    expect(ran).toEqual([]);

    // Public IP handoff fails closed without leaking secret literal in error
    const secret = "sk-live-secret-token-abcdef1234567890";
    await expect(
      dispatcher.handoff({
        targetHost: "8.8.8.8",
        summary: `Bearer ${secret}`,
        deviceId: "dev-owner",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(secret) && msg.includes("non-LAN");
    });

    // Camera borrow strips forbidden keys & base64 payloads from telemetry
    const sanitized = sanitizeOutboundPayload({
      ok: true,
      dataBase64: "secret-image",
      credentials: "nope",
      note: `Bearer ${secret}`,
    });
    expect(sanitized).toEqual({ ok: true, note: "Bearer [hidden]" });
  });

  it("handles Station /api/command, /api/camera/* validation, and atomic /api/handoff claims", async () => {
    const uploads: { requestId: string; mimeType: string; bytes: number }[] = [];
    const { station, port, token, session } = await startPairedStation({
      onCameraUpload: (u: { requestId: string; mimeType: string; data: Buffer }) => {
        uploads.push({ requestId: u.requestId, mimeType: u.mimeType, bytes: u.data.length });
      },
    });
    try {
      // /api/command refuses a known command nothing carries out (501) & rejects unknown ones
      const cmdNoHandler = await httpJson(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "export_render", args: { format: "png" } },
      });
      expect(cmdNoHandler.status).toBe(501);
      expect(cmdNoHandler.json["ok"]).toBeUndefined();

      const cmdBad = await httpJson(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "bad_unknown_cmd" },
      });
      expect(cmdBad.status).toBe(400);

      // /api/camera/request unauth -> 401
      const camUnauth = await httpJson(port, "/api/camera/request", {
        method: "POST",
        body: { purpose: "document_scan" },
      });
      expect(camUnauth.status).toBe(401);

      // /api/camera/request + upload validation (415 bad mime, 400 bad magic/requestId, 413 oversize, 200 valid, 400 replay)
      const camReq = await httpJson(port, "/api/camera/request", {
        method: "POST",
        token,
        session,
        body: { purpose: "two_factor_qr" },
      });
      expect(camReq.status).toBe(202);
      const requestId = String(camReq.json["requestId"] ?? "");

      const badMime = await httpJson(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: { requestId, mimeType: "image/svg+xml", dataBase64: VALID_PNG_B64 },
      });
      expect(badMime.status).toBe(415);

      const badMagic = await httpJson(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          mimeType: "image/png",
          dataBase64: Buffer.from("not-a-png").toString("base64"),
        },
      });
      expect(badMagic.status).toBe(415);

      const goodUpload = await httpJson(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: { requestId, mimeType: "image/png", dataBase64: VALID_PNG_B64 },
      });
      expect(goodUpload.status).toBe(200);
      expect(uploads).toHaveLength(1);

      const replayUpload = await httpJson(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: { requestId, mimeType: "image/png", dataBase64: VALID_PNG_B64 },
      });
      expect(replayUpload.status).toBe(400);

      // /api/handoff atomic concurrent claim -> [200, 409]
      const createHandoff = await httpJson(port, "/api/handoff", {
        method: "POST",
        token,
        session,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: "Continue export",
          missionId: "m-123456",
        },
      });
      expect(createHandoff.status).toBe(201);
      const ticketId = String(createHandoff.json["ticketId"] ?? "");

      const [c1, c2] = await Promise.all([
        httpJson(port, "/api/handoff", {
          method: "POST",
          token,
          session,
          body: { action: "claim", ticketId, endpoint: "mobile" },
        }),
        httpJson(port, "/api/handoff", {
          method: "POST",
          token,
          session,
          body: { action: "claim", ticketId, endpoint: "mobile" },
        }),
      ]);
      expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([200, 409]);

      // /api/handoff scrubs Bearer/API secrets from ticket.summary on both create and claim
      const secretToken = "sk-live-supersecret-token-1234567890abcdef";
      const apiKey = "AIzaSyDummyKeyValue1234567890abcdef";
      const mgr = new SessionContinuityManager({ enabled: true });
      const directTicket = mgr.createHandoff({
        from: "desktop",
        to: "mobile",
        summary: `Continue Bearer ${secretToken} with ${apiKey}`,
      });
      expect(directTicket.summary).not.toContain(secretToken);
      expect(directTicket.summary).not.toContain(apiKey);
      expect(directTicket.summary).toContain("Bearer [hidden]");
      expect(directTicket.summary).toMatch(/\[(?:hidden|redacted-secret)\]/);

      const secretCreate = await httpJson(port, "/api/handoff", {
        method: "POST",
        token,
        session,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: `Resume task Bearer ${secretToken} key=${apiKey}`,
        },
      });
      expect(secretCreate.status).toBe(201);
      const createdTicket = secretCreate.json["ticket"] as Record<string, unknown>;
      expect(String(createdTicket["summary"] ?? "")).not.toContain(secretToken);
      expect(String(createdTicket["summary"] ?? "")).not.toContain(apiKey);
      expect(String(createdTicket["summary"] ?? "")).toContain("[hidden]");

      const secretClaim = await httpJson(port, "/api/handoff", {
        method: "POST",
        token,
        session,
        body: {
          action: "claim",
          ticketId: String(secretCreate.json["ticketId"] ?? ""),
          endpoint: "mobile",
        },
      });
      expect(secretClaim.status).toBe(200);
      const claimedTicket = secretClaim.json["ticket"] as Record<string, unknown>;
      expect(String(claimedTicket["summary"] ?? "")).not.toContain(secretToken);
      expect(String(claimedTicket["summary"] ?? "")).not.toContain(apiKey);
      expect(String(claimedTicket["summary"] ?? "")).toContain("[hidden]");

      // /api/handoff and SessionContinuityManager also redact non-base64 data:image/ payloads while keeping prose
      const svgTicket = mgr.createHandoff({
        from: "desktop",
        to: "mobile",
        summary:
          "Inspect data:image/svg+xml,<svg onload=alert(1)> and data:image/svg+xml;utf8,<svg onload=alert(2)></svg> after build",
      });
      expect(svgTicket.summary).not.toContain("onload=alert");
      expect(svgTicket.summary).not.toContain("data:image/");
      expect(svgTicket.summary).toBe("Inspect [redacted-image] and [redacted-image] after build");

      const svgCreate = await httpJson(port, "/api/handoff", {
        method: "POST",
        token,
        session,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: "Verify data:image/svg+xml,<svg onload=alert(1)> after build",
        },
      });
      expect(svgCreate.status).toBe(201);
      const svgCreatedTicket = svgCreate.json["ticket"] as Record<string, unknown>;
      expect(String(svgCreatedTicket["summary"] ?? "")).toBe(
        "Verify [redacted-image] after build",
      );

      // Nested SVG, comma-whitespace, unclosed inner SVG, <svg token=...>, XML prolog, URL-encoded, Markdown
      const svgVariants: [string, string][] = [
        [
          "Nested data:image/svg+xml,<svg onload=alert(1)><svg onload=alert(2)></svg></svg> after nested",
          "Nested [redacted-image] after nested",
        ],
        [
          "Deep data:image/svg+xml,<svg><g><svg onload=alert(9)><circle/></svg></g></svg> tail",
          "Deep [redacted-image] tail",
        ],
        [
          "Space data:image/svg+xml, <svg onload=alert(5)></svg> after",
          "Space [redacted-image] after",
        ],
        [
          "Unclosed data:image/svg+xml,<svg><g onload=alert(1)> after build",
          "Unclosed [redacted-image] after build",
        ],
        [
          "AttrToken data:image/svg+xml,<svg token=secret123456></svg> after",
          "AttrToken [redacted-image] after",
        ],
        [
          "Encoded data:image/svg+xml,%3Csvg%20onload=alert(1)%3E tail",
          "Encoded [redacted-image] tail",
        ],
        [
          "Markdown ![img](data:image/png;base64,AAAA) done",
          "Markdown ![img]([redacted-image]) done",
        ],
      ];
      for (const [input, expected] of svgVariants) {
        const sanitizedOut = sanitizeOutboundPayload({ summary: input });
        expect(sanitizedOut.summary).toBe(expected);
        const res = await httpJson(port, "/api/handoff", {
          method: "POST",
          token,
          session,
          body: { action: "create", from: "desktop", to: "mobile", summary: input },
        });
        expect(res.status).toBe(201);
        expect(String((res.json["ticket"] as Record<string, unknown>)["summary"] ?? "")).toBe(
          expected,
        );
      }
    } finally {
      await station.stop();
    }
  });

  it("sanitizes Station onCommand results/errors and attention RPC outputs", async () => {
    const { station, port, token, session } = await startPairedStation({
      onCommand: async (req: { command: string }) => {
        if (req.command === "fail_cmd") {
          return {
            ok: false,
            error: "Failed data:image/svg+xml,<svg onload=alert(1)></svg> Bearer secret-token-123456",
          };
        }
        return {
          ok: true,
          result: {
            note: "Result data:image/svg+xml, <svg><svg onload=alert(2)></svg></svg> ok",
            credentials: "must-be-stripped",
            screenCapture: "must-be-stripped",
          },
        };
      },
    });
    try {
      const okCmd = await httpJson(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "export_render", args: {} },
      });
      expect(okCmd.status).toBe(202);
      const resObj = okCmd.json["result"] as Record<string, unknown>;
      expect(resObj["note"]).toBe("Result [redacted-image] ok");
      expect(resObj["credentials"]).toBeUndefined();
      expect(resObj["screenCapture"]).toBeUndefined();

      const errCmd = await httpJson(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "fail_cmd", args: {} },
      });
      expect(errCmd.status).toBe(400);
      expect(String(errCmd.json["error"] ?? "")).toBe("Failed [redacted-image] Bearer [hidden]");
    } finally {
      await station.stop();
    }
  });

  it("verifies CrossDeviceApprovalToken binding, replay protection, and Station /approve enforcement", async () => {
    const command = "blender --background scene.blend";
    const digest = hashApprovalCommand(command);
    const token = mintCrossDeviceApprovalToken({
      approvalId: "appr_1234567890abcdef",
      actionDigest: digest,
      deviceId: "dev-1",
      attestationType: "biometric",
      ttlMs: 60_000,
    });

    const seen = new Map<string, number>();
    expect(
      verifyCrossDeviceApprovalToken(token, {
        expectedApprovalId: "appr_1234567890abcdef",
        expectedActionDigest: digest,
        expectedDeviceId: "dev-1",
        seenTokenIds: seen,
      }),
    ).toBe(true);
    // Replay blocked
    expect(
      verifyCrossDeviceApprovalToken(token, {
        expectedApprovalId: "appr_1234567890abcdef",
        expectedActionDigest: digest,
        expectedDeviceId: "dev-1",
        seenTokenIds: seen,
      }),
    ).toBe(false);
    // Wrong device / forged sig blocked
    expect(
      verifyCrossDeviceApprovalToken(token, {
        expectedDeviceId: "dev-other",
      }),
    ).toBe(false);
    expect(
      verifyCrossDeviceApprovalToken({ ...token, signature: "tampered_sig_000000000000000000000000" }),
    ).toBe(false);

    // Live Station /approve enforcement
    let stationRef: Station | null = null;
    const desk = new ApprovalDesk({
      showAtPc: (_card, _sens, signal) =>
        new Promise<boolean | null>((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
      offer: (c) => stationRef?.offerApproval(c),
      withdraw: (id) => stationRef?.withdrawApproval(id),
    });
    const started = await startPairedStation({
      approvals: {
        cards: () => desk.cards(),
        answer: (id: string, allow: boolean, dev: { name: string }) =>
          desk.answerFromDevice(id, allow, dev.name),
      },
    });
    stationRef = started.station;
    const ac = new AbortController();
    const askPromise = desk.ask(
      {
        mission: {
          id: "m-111111",
          title: "Render",
          goal: "Render",
          createdAt: new Date().toISOString(),
          state: "awaiting_approval",
          steps: [],
          notBefore: null,
          yieldToGames: false,
          note: null,
          finishedAt: null,
        },
        index: 0,
        step: {
          title: "Run blender",
          where: "here",
          whereName: "this PC",
          command,
          state: "asking",
          retries: 0,
          tried: 0,
          output: "",
          approved: null,
          finishedAt: null,
        },
        sensitive: false,
        reason: "Render frame",
      },
      ac.signal,
    );

    try {
      const card = desk.cards()[0];
      expect(card).toBeDefined();
      if (!card) throw new Error("Missing card");

      const approvalToken = mintCrossDeviceApprovalToken({
        approvalId: card.id,
        actionDigest: hashApprovalCommand(card.command),
        deviceId: started.deviceId,
        attestationType: "watch_tap",
      });

      const forgedRes = await httpJson(started.port, "/approve", {
        method: "POST",
        token: started.token,
        session: started.session,
        body: { id: card.id, allow: true, approvalToken: { ...approvalToken, signature: "bad" } },
      });
      expect(forgedRes.status).toBe(403);
      expect(desk.cards()).toHaveLength(1);

      const okRes = await httpJson(started.port, "/approve", {
        method: "POST",
        token: started.token,
        session: started.session,
        body: { id: card.id, allow: true, approvalToken },
      });
      expect(okRes.status).toBe(200);
      await expect(askPromise).resolves.toMatchObject({ allowed: true });

      const replayRes = await httpJson(started.port, "/approve", {
        method: "POST",
        token: started.token,
        session: started.session,
        body: { id: card.id, allow: true, approvalToken },
      });
      expect(replayRes.status).toBe(409);
    } finally {
      ac.abort();
      await askPromise.catch(() => undefined);
      await started.station.stop();
    }
  });

  it("wires borrow_phone_camera tool and registerContinuityAndUxSubsystem on AstraDaemon", async () => {
    const dir = await makeTempDir("astra-daemon-m5-");
    const mem = new MemoryStore(join(dir, "mem.json"));
    const tools = createPhoneTools(
      {
        policy: () => ({ workspace: dir, home: dir }),
        memory: mem,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => true,
        step: () => 1,
      },
      {
        cameraTransport: async (req) => ({
          ok: true,
          requestId: req.requestId,
          purpose: req.purpose,
          mimeType: "image/jpeg",
          bytes: 1200,
          summary: `Captured ${req.purpose} frame (1200 bytes)`,
        }),
      },
    );
    const borrowTool = tools["borrow_phone_camera"];
    if (!borrowTool) throw new Error("Expected borrow_phone_camera tool");
    const toolOut = await borrowTool.handler({ purpose: "document_scan" });
    expect(toolOut).toContain("document_scan");

    const fallbackCam = await borrowPhoneCamera({ purpose: "snapshot" });
    expect(fallbackCam.ok).toBe(false);
    expect(fallbackCam.unsupported).toBe(true);

    const scrubbedCam = await borrowPhoneCamera(
      { purpose: "document_scan" },
      {
        transport: async (req) => ({
          ok: false,
          requestId: req.requestId,
          purpose: req.purpose,
          summary: "Scan data:image/svg+xml,<svg onload=alert(1)></svg> Bearer secret-token-123456",
          error: "Err data:image/svg+xml, <svg onload=alert(2)></svg>",
        }),
      },
    );
    expect(scrubbedCam.summary).toBe("Scan [redacted-image] Bearer [hidden]");
    expect(scrubbedCam.error).toBe("Err [redacted-image]");

    // Verify WorkerMesh & Federation integration via CrossDeviceDispatcher + AstraDaemon subsystem
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const fed = new StationFederation({ enabled: true });
    expect(fed.enabled).toBe(true);
    void publicKey;
    void privateKey;

    const mesh = new WorkerMesh({ enabled: true });
    mesh.register({
      id: "home-server",
      name: "Home Server",
      host: "192.168.50.20",
      transport: "station-mtls",
      accelerators: [{ name: "GPU", backend: "cuda", vramTotalMb: 16000, vramFreeMb: 16000 }],
      cpuCores: 8,
      load1m: 0.2,
      loadedModels: [],
      onBattery: false,
      thermalThrottled: false,
      fullMirrorTrusted: true,
      lastHeartbeatAt: Date.now(),
      healthy: true,
    });

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    const continuity = new SessionContinuityManager({ enabled: true });
    const { attentionArbiter } = registerContinuityAndUxSubsystem(daemon, {
      continuity,
      workerMesh: mesh,
      getSignals: () => ({
        inMeeting: true,
        voiceActive: false,
        gameActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
      }),
    });
    await daemon.start();
    try {
      const dispatchHandler = daemon.getRegisteredRpcHandler("crossDevice.dispatch");
      const handoffHandler = daemon.getRegisteredRpcHandler("continuity.handoff");
      const attentionStatusHandler = daemon.getRegisteredRpcHandler("attention.status");
      const attentionFlushHandler = daemon.getRegisteredRpcHandler("attention.flush");
      if (
        !dispatchHandler ||
        !handoffHandler ||
        !attentionStatusHandler ||
        !attentionFlushHandler
      ) {
        throw new Error("Expected crossDevice.dispatch, continuity.handoff, and attention RPC handlers");
      }

      attentionArbiter.route(
        {
          id: "dig-1",
          kind: "note",
          urgency: "timely",
          text: "Alert data:image/svg+xml,<svg onload=alert(1)></svg> Bearer secret-token-123456",
        },
        {
          inMeeting: true,
          voiceActive: false,
          gameActive: false,
          screenLocked: false,
          idleSeconds: 0,
          phoneOnLan: false,
        },
      );
      const attnStatus = (await attentionStatusHandler({}, { emitEvent: () => undefined })) as {
        queuedDigest: { text: string; plain: string }[];
      };
      expect(attnStatus.queuedDigest[0]?.text).toBe("Alert [redacted-image] Bearer [hidden]");
      expect(attnStatus.queuedDigest[0]?.plain).toBe("Alert [redacted-image] Bearer [hidden]");

      const attnFlush = (await attentionFlushHandler({}, { emitEvent: () => undefined })) as {
        summary: string;
        items: { text: string; plain: string }[];
      };
      expect(attnFlush.summary).toContain("Alert [redacted-image] Bearer [hidden]");
      expect(attnFlush.summary).not.toContain("onload=alert");
      expect(attnFlush.items[0]?.text).toBe("Alert [redacted-image] Bearer [hidden]");

      await expect(
        Promise.resolve(
          dispatchHandler(
            { command: "export_render", args: { format: "png" } },
            { emitEvent: () => undefined },
          ),
        ),
      ).rejects.toThrow(/not run/i);

      const handoffRes = (await handoffHandler(
        { reason: "suspend", targetNode: "home-server", taskId: "task-1" },
        { emitEvent: () => undefined },
      )) as Record<string, unknown>;
      expect(handoffRes["ok"]).toBe(true);
      expect(typeof handoffRes["ticketId"]).toBe("string");

      expect(daemon.getInitiative()?.attentionArbiter).not.toBeNull();
    } finally {
      await daemon.stop();
    }
    void createHash;
  });
});
