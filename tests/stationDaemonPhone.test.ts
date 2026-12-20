import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StepQuestion } from "../src/core/missionPlan.ts";
import type { PhoneRunner } from "../src/core/phone.ts";
import { isWindowAllowlisted } from "../src/core/riskRules.ts";
import type { Station } from "../src/core/station.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { pointerOffDesktop } from "./helpers/pointerOffDesktop.ts";

// The Station the daemon builds advertises itself over multicast DNS; a test must not.
vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

const PASSWORD = "correct-horse-battery-staple";
const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const bound = probe.address();
      const port = typeof bound === "object" && bound ? bound.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

interface Reply {
  status: number;
  json: Record<string, unknown>;
  fingerprint: string | null;
}

function call(
  port: number,
  path: string,
  options: { method?: string; token?: string; session?: string; body?: unknown } = {},
): Promise<Reply> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        // The certificate is checked below by its fingerprint, as the phone app pins it.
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
        },
      },
      (res) => {
        const fingerprint =
          (res.socket as TLSSocket).getPeerCertificate(false).fingerprint256 ?? null;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, json, fingerprint });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

interface Rig {
  dir: string;
  daemon: AstraDaemon;
  station: Station;
  port: number;
  token: string;
  session: string;
}

/** Boots the daemon, opens the Station its Reach builds, and pairs and signs in one phone. */
async function daemonStation(options: { phoneRunner?: PhoneRunner } = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-daemon-station-"));
  tempDirs.push(dir);
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "station-daemon-phone-test",
    ...(options.phoneRunner ? { phoneRunner: options.phoneRunner } : {}),
  });
  daemons.push(daemon);
  await daemon.start();
  // The phone's coach_start reads what is under the pointer: a stand-in, not this desktop.
  pointerOffDesktop(daemon);
  const port = await freePort();
  const config = daemon.getConfigStore();
  await config.update({ devices: { ...config.value.devices, stationPort: port } });
  const reach = daemon.getReach();
  if (!reach) throw new Error("The daemon built no Reach.");
  await reach.setStation(true);
  const station = reach.station;
  if (!station) throw new Error("The daemon's Reach opened no Station.");
  await station.setAccount("captain", PASSWORD);
  const { code } = station.beginPairing();
  const paired = await call(port, "/pair", {
    method: "POST",
    body: { code, name: "Test Phone" },
  });
  const token = String(paired.json["token"] ?? "");
  const signedIn = await call(port, "/sign-in", {
    method: "POST",
    token,
    body: { username: "captain", password: PASSWORD },
  });
  const session = String(signedIn.json["session"] ?? "");
  expect(token).not.toBe("");
  expect(session).not.toBe("");
  return { dir, daemon, station, port, token, session };
}

function openSse(
  port: number,
  token: string,
  session: string,
): { events: Record<string, unknown>[]; close: () => void; ready: Promise<void> } {
  const events: Record<string, unknown>[] = [];
  let resolveReady: (() => void) | null = null;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const req = httpsRequest(
    {
      host: "127.0.0.1",
      port,
      path: "/events",
      method: "GET",
      rejectUnauthorized: false,
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Session": session,
      },
    },
    (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) {
              try {
                const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
                events.push(parsed);
                if (parsed["type"] === "hello") {
                  resolveReady?.();
                  resolveReady = null;
                }
              } catch {
                // ignore
              }
            }
          }
          idx = buf.indexOf("\n\n");
        }
      });
    },
  );
  req.on("error", () => undefined);
  req.end();
  return {
    events,
    ready,
    close: () => {
      req.destroy();
    },
  };
}

async function waitForEvent(
  events: Record<string, unknown>[],
  predicate: (ev: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for Station SSE event.");
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(full)));
    else out.push(full);
  }
  return out;
}

const noEvents = { emitEvent: () => undefined };

describe("the Station the daemon builds, as a paired phone uses it", () => {
  it("refuses a phone command nothing on this PC carries out with 501, and never reports it completed", async () => {
    const { daemon, port, token, session } = await daemonStation();

    const asked = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "export_render", args: { format: "png" } },
    });
    expect(asked.status).toBe(501);
    expect(asked.json["ok"]).not.toBe(true);
    expect(asked.json["status"]).toBeUndefined();
    expect(asked.json["result"]).toBeUndefined();
    expect(String(asked.json["error"] ?? "")).toMatch(/not run/i);

    // A name that is not a command at all is still a bad request.
    const unknown = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "bad_unknown_cmd" },
    });
    expect(unknown.status).toBe(400);

    // Without a session nothing is even looked at.
    const signedOut = await call(port, "/api/command", {
      method: "POST",
      token,
      body: { command: "export_render" },
    });
    expect(signedOut.status).toBe(401);

    // The daemon's own dispatch RPC says the same instead of `{ dispatched: true }`.
    const dispatch = daemon.getRegisteredRpcHandler("crossDevice.dispatch");
    if (!dispatch) throw new Error("Expected the crossDevice.dispatch RPC");
    await expect(
      Promise.resolve(dispatch({ command: "export_render", args: {} }, noEvents)),
    ).rejects.toThrow(/not run/i);
  }, 60_000);

  it("executes live owner commands on POST /api/command and requires 2-step confirmation for destructive ones", async () => {
    const { port, token, session } = await daemonStation();

    // Read-only / safe commands run immediately and return typed payloads.
    const ping = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "ping", args: {}, nonce: "nonce-ping-0001" },
    });
    expect(ping.status).toBe(202);
    expect(ping.json["ok"]).toBe(true);
    expect(ping.json["status"]).toBe("completed");
    expect((ping.json["result"] as Record<string, unknown>)["pong"]).toBe(true);

    // Reusing the same nonce is rejected as a replay.
    const replayNonce = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "ping", args: {}, nonce: "nonce-ping-0001" },
    });
    expect(replayNonce.status).toBe(409);

    const status = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "status", args: {} },
    });
    expect(status.status).toBe(202);
    expect((status.json["result"] as Record<string, unknown>)["handsOff"]).toBe(false);
    expect((status.json["result"] as Record<string, unknown>)["station"]).toMatchObject({
      running: true,
    });

    for (const cmd of ["mission_list", "workflow_list", "queue_list", "wake_node"]) {
      const res = await call(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: cmd, args: {} },
      });
      expect(res.status, cmd).toBe(202);
      expect(res.json["ok"], cmd).toBe(true);
    }

    // Guided coach lifecycle works end-to-end.
    const coachStart = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "coach_start", args: { task: "Export settings" } },
    });
    expect(coachStart.status).toBe(202);
    const coachSession = (coachStart.json["result"] as { session?: { sessionId: string } })?.session;
    expect(coachSession?.sessionId).toBeTruthy();
    const coachStop = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "coach_stop", args: { sessionId: coachSession?.sessionId } },
    });
    expect(coachStop.status).toBe(202);

    // Destructive commands return 409 challenge first, then execute with single-use approvalToken.
    const firstExport = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "export_memory", args: { format: "jsonld" } },
    });
    expect(firstExport.status).toBe(409);
    expect(firstExport.json["confirmationRequired"]).toBe(true);
    const approvalToken = firstExport.json["approvalToken"] as Record<string, unknown>;
    expect(approvalToken).toBeTruthy();

    // Tampered token signature is refused.
    const forged = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: {
        command: "export_memory",
        args: { format: "jsonld" },
        approvalToken: { ...approvalToken, signature: "00".repeat(32) },
      },
    });
    expect(forged.status).toBe(403);

    // Valid token executes the command.
    const confirmedExport = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "export_memory", args: { format: "jsonld" }, approvalToken },
    });
    expect(confirmedExport.status).toBe(202);
    expect(confirmedExport.json["ok"]).toBe(true);
    expect((confirmedExport.json["result"] as Record<string, unknown>)["format"]).toBe("jsonld");
  }, 60_000);

  it("enforces approvalToken replay, depth limit, sensitive paths, member-role block, CapabilityGrantStore, and handsOff on POST /api/command", async () => {
    const { daemon, station, port, token, session } = await daemonStation();

    // Single-use approvalToken replay check.
    const challenge = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "sync_memory", args: {} },
    });
    expect(challenge.status).toBe(409);
    const approvalToken = challenge.json["approvalToken"] as Record<string, unknown>;
    const once = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "sync_memory", args: {}, approvalToken },
    });
    expect(once.status).toBe(202);
    const replayedToken = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "sync_memory", args: {}, approvalToken },
    });
    expect(replayedToken.status).toBe(403);

    // Deeply nested JSON is rejected.
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { nested: deep };
    const tooDeep = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "status", args: deep },
    });
    expect(tooDeep.status).toBe(400);

    // Sensitive path arguments are blocked by policy/DataRoutingPolicy.
    const sensitivePath = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "status", args: { path: "~/.ssh/id_rsa" } },
    });
    expect(sensitivePath.status).toBe(403);

    // Paired member-role devices are blocked from /api/command even when household mode is off.
    const { code: memberCode } = station.beginPairing();
    const memberPaired = await call(port, "/pair", {
      method: "POST",
      body: { code: memberCode, name: "Guest Phone" },
    });
    const memberDeviceId = String(
      (memberPaired.json["device"] as Record<string, unknown> | undefined)?.["id"] ?? "",
    );
    await station.setDeviceIdentity(memberDeviceId, { role: "member", userId: "guest-1" });
    const memberToken = String(memberPaired.json["token"] ?? "");
    const memberSignedIn = await call(port, "/sign-in", {
      method: "POST",
      token: memberToken,
      body: { username: "captain", password: PASSWORD },
    });
    const memberSession = String(memberSignedIn.json["session"] ?? "");
    const memberCmd = await call(port, "/api/command", {
      method: "POST",
      token: memberToken,
      session: memberSession,
      body: { command: "status", args: {} },
    });
    expect(memberCmd.status).toBe(403);

    // Owner command-progress SSE events must reach owner streams only and never leak to member streams.
    const ownerSse = openSse(port, token, session);
    const memberSse = openSse(port, memberToken, memberSession);
    await Promise.all([ownerSse.ready, memberSse.ready]);
    try {
      // CapabilityGrantStore: valid grant consumed, then exhausted grant rejected.
      const ownerDeviceId = station.devices().find((d) => d.name === "Test Phone")?.id ?? "";
      const grantStore = daemon.getSafetyHandle()?.grantStore;
      if (!grantStore) throw new Error("Expected daemon CapabilityGrantStore");
      const grant = grantStore.issue({
        taskId: "task-remote-1",
        principal: ownerDeviceId,
        tools: ["ping"],
        maxInvocations: 1,
        ttlMs: 60_000,
      });
      const withGrant = await call(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "ping", args: {}, grantId: grant.grantId, taskId: "task-remote-1" },
      });
      expect(withGrant.status).toBe(202);
      const progress = await waitForEvent(
        ownerSse.events,
        (e) => e["type"] === "command-progress" && e["command"] === "ping",
      );
      expect(progress["status"]).toBe("completed");
      await new Promise((r) => setTimeout(r, 50));
      expect(memberSse.events.some((e) => e["type"] === "command-progress")).toBe(false);

      const exhaustedGrant = await call(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command: "ping", args: {}, grantId: grant.grantId, taskId: "task-remote-1" },
      });
      expect(exhaustedGrant.status).toBe(403);
    } finally {
      ownerSse.close();
      memberSse.close();
    }

    // handsOff blocks all remote commands.
    await daemon.getConfigStore().update({ handsOff: true });
    const underHandsOff = await call(port, "/api/command", {
      method: "POST",
      token,
      session,
      body: { command: "ping", args: {} },
    });
    expect(underHandsOff.status).toBe(403);
  }, 60_000);

  it("borrows the paired phone camera over Station TLS in RAM only, latches visual taint, validates uploads, and dispatches safe KDE Connect handoff", async () => {
    const kdeCalls: { program: string; args: string[] }[] = [];
    const mockPhoneRunner: PhoneRunner = async (program, args) => {
      kdeCalls.push({ program, args: [...args] });
      if (args.includes("--list-devices") || args.includes("--list-available")) {
        return "50897e3564954ac38262f3608f1390c6 Galaxy S24+\n";
      }
      return "";
    };
    const { dir, daemon, station, port, token, session } = await daemonStation({
      phoneRunner: mockPhoneRunner,
    });

    // Pair a second member-role phone to prove it never sees camera requests or uploads.
    const { code: memberCode } = station.beginPairing();
    const memberPaired = await call(port, "/pair", {
      method: "POST",
      body: { code: memberCode, name: "Member Phone" },
    });
    const memberDeviceId = String(
      (memberPaired.json["device"] as Record<string, unknown> | undefined)?.["id"] ?? "",
    );
    await station.setDeviceIdentity(memberDeviceId, { role: "member", userId: "guest-cam" });
    const memberToken = String(memberPaired.json["token"] ?? "");
    const memberSignedIn = await call(port, "/sign-in", {
      method: "POST",
      token: memberToken,
      body: { username: "captain", password: PASSWORD },
    });
    const memberSession = String(memberSignedIn.json["session"] ?? "");

    const ownerSse = openSse(port, token, session);
    const memberSse = openSse(port, memberToken, memberSession);
    await Promise.all([ownerSse.ready, memberSse.ready]);

    try {
      const filesBefore = new Set(await listFilesRecursive(dir));
      const borrowRpc = daemon.getRegisteredRpcHandler("crossDevice.camera.borrow");
      if (!borrowRpc) throw new Error("Expected crossDevice.camera.borrow RPC");

      const borrowPromise = borrowRpc(
        { purpose: "document_scan", facing: "back", timeoutMs: 15_000 },
        noEvents,
      ) as Promise<Record<string, unknown>>;

      const camEvent = await waitForEvent(ownerSse.events, (e) => e["type"] === "camera-request");
      const requestId = String(camEvent["requestId"] ?? "");
      const nonce = String(camEvent["nonce"] ?? "");
      expect(requestId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
      expect(camEvent["purpose"]).toBe("document_scan");

      // Member SSE never received the camera request, and GET /api/camera/pending refuses members.
      expect(memberSse.events.some((e) => e["type"] === "camera-request")).toBe(false);
      const memberPending = await call(port, "/api/camera/pending", {
        token: memberToken,
        session: memberSession,
      });
      expect(memberPending.status).toBe(403);

      // Owner GET /api/camera/pending returns the active request.
      const pending = await call(port, "/api/camera/pending", { token, session });
      expect(pending.status).toBe(200);
      expect((pending.json["requests"] as { requestId: string }[]).map((r) => r.requestId)).toContain(
        requestId,
      );

      // Verify KDE Connect safe-arg handoff ran with no credentials/tokens in the shared URL.
      const shareDeadline = Date.now() + 2_000;
      let shareCall: { program: string; args: string[] } | undefined;
      while (!shareCall && Date.now() < shareDeadline) {
        shareCall = kdeCalls.find((c) => c.args.some((arg) => arg.startsWith("--share=")));
        if (!shareCall) await new Promise((r) => setTimeout(r, 15));
      }
      expect(shareCall).toBeTruthy();
      expect(shareCall?.program).toBe("kdeconnect-cli");
      expect(shareCall?.args).toContain("--device=50897e3564954ac38262f3608f1390c6");
      const sharedUrl = shareCall?.args.find((arg) => arg.startsWith("--share=")) ?? "";
      expect(sharedUrl).toContain(`#camera=${encodeURIComponent(requestId)}`);
      expect(sharedUrl).not.toContain(token);
      expect(sharedUrl).not.toContain(session);
      expect(sharedUrl).not.toContain(nonce);

      // Bad MIME, spoofed magic bytes, wrong nonce, oversized payload, and member upload are all rejected.
      const validPng = await sharp({
        create: { width: 32, height: 24, channels: 3, background: { r: 220, g: 230, b: 240 } },
      })
        .png()
        .toBuffer();

      const badMime = await call(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          nonce,
          mimeType: "image/svg+xml",
          dataBase64: Buffer.from("<svg/>").toString("base64"),
        },
      });
      expect(badMime.status).toBe(415);

      const spoofed = await call(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          nonce,
          mimeType: "image/png",
          dataBase64: Buffer.from("not-a-real-png-header").toString("base64"),
        },
      });
      expect(spoofed.status).toBe(415);

      const wrongNonce = await call(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          nonce: "wrong_nonce_0000000000000",
          mimeType: "image/png",
          dataBase64: validPng.toString("base64"),
        },
      });
      expect(wrongNonce.status).toBe(400);

      const memberUpload = await call(port, "/api/camera/upload", {
        method: "POST",
        token: memberToken,
        session: memberSession,
        body: {
          requestId,
          nonce,
          mimeType: "image/png",
          dataBase64: validPng.toString("base64"),
        },
      });
      expect(memberUpload.status).toBe(403);

      // Valid owner upload succeeds and resolves the waiting RPC in RAM.
      const uploaded = await call(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          nonce,
          mimeType: "image/png",
          dataBase64: validPng.toString("base64"),
        },
      });
      expect(uploaded.status).toBe(200);
      expect(uploaded.json["ok"]).toBe(true);

      // Replaying the consumed requestId is rejected.
      const replayUpload = await call(port, "/api/camera/upload", {
        method: "POST",
        token,
        session,
        body: {
          requestId,
          nonce,
          mimeType: "image/png",
          dataBase64: validPng.toString("base64"),
        },
      });
      expect(replayUpload.status).toBe(400);

      const borrowed = await borrowPromise;
      expect(borrowed["ok"]).toBe(true);
      expect(borrowed["mimeType"]).toBe("image/png");
      expect(borrowed["width"]).toBe(32);
      expect(borrowed["height"]).toBe(24);
      expect(String(borrowed["summary"] ?? "")).toContain("32x24");

      // Visual taint latched with source "phone_camera" (never allowlisted), and zero new image files persisted in dataDir.
      expect(daemon.getSight()?.isVisuallyTainted()).toBe(true);
      expect(daemon.getSight()?.getVisualTaintState().lastSource).toBe("phone_camera");
      expect(isWindowAllowlisted({ source: "phone_camera" })).toBe(false);
      const filesAfter = await listFilesRecursive(dir);
      const newImageFiles = filesAfter.filter(
        (f) => !filesBefore.has(f) && /\.(png|jpe?g|webp)$/i.test(f),
      );
      expect(newImageFiles).toEqual([]);

      // Clear taint, then prove phone-side cancellation via POST /api/camera/cancel settles cleanly.
      daemon.getSight()?.resetVisualTaint();
      const cancelBorrow = borrowRpc(
        { purpose: "snapshot", facing: "front", timeoutMs: 15_000 },
        noEvents,
      ) as Promise<Record<string, unknown>>;
      const cancelEv = await waitForEvent(
        ownerSse.events,
        (e) => e["type"] === "camera-request" && e["requestId"] !== requestId,
      );
      const cancelId = String(cancelEv["requestId"] ?? "");
      const cancelled = await call(port, "/api/camera/cancel", {
        method: "POST",
        token,
        session,
        body: { requestId: cancelId, reason: "Declined on phone." },
      });
      expect(cancelled.status).toBe(200);
      const cancelOutcome = await cancelBorrow;
      expect(cancelOutcome["ok"]).toBe(false);
      expect(cancelOutcome["cancelled"]).toBe(true);

      // handsOff blocks camera borrow outright.
      await daemon.getConfigStore().update({ handsOff: true });
      await expect(
        Promise.resolve(borrowRpc({ purpose: "snapshot" }, noEvents)),
      ).rejects.toThrow(/Hands off/i);
    } finally {
      ownerSse.close();
      memberSse.close();
    }
  }, 60_000);

  it("lets a phone claim the hand-off ticket the desktop left, and the desktop claim one the phone left", async () => {
    const { daemon, port, token, session } = await daemonStation();
    const handoff = daemon.getRegisteredRpcHandler("continuity.handoff");
    const claim = daemon.getRegisteredRpcHandler("continuity.claim");
    if (!handoff || !claim) throw new Error("Expected the continuity RPCs");

    // What the desktop does when the PC goes to sleep or the screen locks.
    const left = (await handoff(
      { from: "desktop", to: "mobile", reason: "screen-locked", summary: "Finish the report" },
      noEvents,
    )) as Record<string, unknown>;
    const ticketId = String(left["ticketId"] ?? "");
    expect(ticketId).not.toBe("");

    const claimed = await call(port, "/api/handoff", {
      method: "POST",
      token,
      session,
      body: { action: "claim", ticketId, endpoint: "mobile" },
    });
    expect(claimed.status).toBe(200);
    expect((claimed.json["ticket"] as Record<string, unknown>)["summary"]).toBe(
      "Finish the report",
    );
    // Single use: a second claim finds nothing.
    const again = await call(port, "/api/handoff", {
      method: "POST",
      token,
      session,
      body: { action: "claim", ticketId, endpoint: "mobile" },
    });
    expect(again.status).toBe(409);

    // The other way: a ticket the phone leaves is the desktop's to claim.
    const fromPhone = await call(port, "/api/handoff", {
      method: "POST",
      token,
      session,
      body: { action: "create", from: "mobile", to: "desktop", summary: "Pick up the draft" },
    });
    expect(fromPhone.status).toBe(201);
    const phoneTicket = String(fromPhone.json["ticketId"] ?? "");
    const atDesk = (await claim({ ticketId: phoneTicket, endpoint: "desktop" }, noEvents)) as {
      ok: boolean;
      ticket: { summary: string } | null;
    };
    expect(atDesk.ok).toBe(true);
    expect(atDesk.ticket?.summary).toBe("Pick up the draft");
  }, 60_000);

  it("takes a signed-in phone's answer to a mission step on its session alone, refuses one without a session, and leaves a sensitive step to the PC", async () => {
    const { daemon, port, token, session } = await daemonStation();
    const desk = daemon.getApprovalDesk();
    if (!desk) throw new Error("Expected the daemon's ApprovalDesk");
    const stop = new AbortController();
    const question = (sensitive: boolean, reason: string): StepQuestion => ({
      mission: {
        id: "m-1a2b3c",
        title: "Render",
        goal: "Render the scene",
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
        command: "blender --background scene.blend",
        state: "asking",
        retries: 0,
        tried: 0,
        output: "",
        approved: null,
        finishedAt: null,
      },
      sensitive,
      reason,
    });
    const asked = desk.ask(question(false, "Render frame"), stop.signal);
    const askedSensitive = desk.ask(question(true, "Read the keyring"), stop.signal);
    try {
      const card = desk.cards()[0];
      if (!card) throw new Error("Expected the step's question to be open");

      const noSession = await call(port, "/approve", {
        method: "POST",
        token,
        body: { id: card.id, allow: true },
      });
      expect(noSession.status).toBe(401);
      expect(desk.cards()).toHaveLength(1);

      const notPaired = await call(port, "/approve", {
        method: "POST",
        session,
        body: { id: card.id, allow: true },
      });
      expect(notPaired.status).toBe(401);
      expect(desk.cards()).toHaveLength(1);

      // Supplying a forged approvalToken MUST fail closed with 403 and keep the question open.
      const forgedToken = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: {
          id: card.id,
          allow: true,
          approvalToken: { tokenId: "x", signature: "not-checked-by-anything" },
        },
      });
      expect(forgedToken.status).toBe(403);
      expect(desk.cards()).toHaveLength(1);

      // Omitting approvalToken still lets a signed-in phone answer on its session alone.
      const answered = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: {
          id: card.id,
          allow: true,
        },
      });
      expect(answered.status).toBe(200);
      await expect(asked).resolves.toMatchObject({
        allowed: true,
        by: { from: "device", name: "Test Phone" },
      });

      const twice = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: card.id, allow: true },
      });
      expect(twice.status).toBe(409);

      // A step that touches where passwords or keys are kept is never offered to a phone,
      // and an answer sent for it anyway is refused with 403 pc-only-approval: it stays open for the PC.
      expect(desk.cards()).toHaveLength(0);
      const keyring = desk.allCards()[0];
      if (!keyring) throw new Error("Expected the sensitive step's question to be open");
      const fromPhone = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: keyring.id, allow: true },
      });
      expect(fromPhone.status).toBe(403);
      expect(desk.allCards().map((card) => card.id)).toEqual([keyring.id]);
    } finally {
      stop.abort();
      await asked.catch(() => undefined);
      await askedSensitive.catch(() => undefined);
    }
  }, 60_000);

  it("serves over TLS the certificate whose fingerprint it shows for the phone to pin", async () => {
    const { station, port, token, session } = await daemonStation();
    const shown = station.fingerprint();
    expect(shown).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    const res = await call(port, "/mission", { token, session });
    expect(res.status).toBe(200);
    expect(res.fingerprint).toBe(shown);
  }, 60_000);
});
