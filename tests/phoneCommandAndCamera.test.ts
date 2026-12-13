import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CrossDeviceDispatcher,
  CrossDevicePolicyError,
  createStationCameraTransport,
} from "../src/core/crossDevice.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { notifyKdeConnectCameraRequest, type PhoneRunner } from "../src/core/phone.ts";
import { createPhoneTools } from "../src/core/phoneTools.ts";
import { isWindowAllowlisted } from "../src/core/riskRules.ts";
import { Sight } from "../src/core/sight.ts";
import { Station } from "../src/core/station.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

function httpsPost(
  port: number,
  path: string,
  options: { token?: string; session?: string; body?: unknown },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : "{}";
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        rejectUnauthorized: false,
        agent: false,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload, "utf8"),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // ignore
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("KDE Connect camera-borrow handoff safety", () => {
  it("dispatches fixed-arg kdeconnect-cli --share without credentials and falls back to --ping-msg", async () => {
    const calls: { program: string; args: string[] }[] = [];
    const shareRunner: PhoneRunner = async (program, args) => {
      calls.push({ program, args: [...args] });
      if (args.includes("--list-devices") || args.includes("--list-available")) {
        return "50897e3564954ac38262f3608f1390c6 Galaxy S24+\n";
      }
      return "";
    };

    const res = await notifyKdeConnectCameraRequest({
      stationCameraUrl: "https://192.168.50.40:47821/#camera=req_abc1234567890123",
      purpose: "document_scan",
      run: shareRunner,
    });
    expect(res.notified).toBe(true);
    expect(res.method).toBe("share");
    expect(res.phoneName).toBe("Galaxy S24+");
    const shareCall = calls.find((c) => c.args.some((a) => a.startsWith("--share=")));
    expect(shareCall?.program).toBe("kdeconnect-cli");
    expect(shareCall?.args).toEqual([
      "--device=50897e3564954ac38262f3608f1390c6",
      "--share=https://192.168.50.40:47821/#camera=req_abc1234567890123",
    ]);

    // When --share fails, falls back safely to --ping-msg.
    const fallbackCalls: { program: string; args: string[] }[] = [];
    const fallbackRunner: PhoneRunner = async (program, args) => {
      fallbackCalls.push({ program, args: [...args] });
      if (args.includes("--list-devices") || args.includes("--list-available")) {
        return "50897e3564954ac38262f3608f1390c6 Galaxy S24+\n";
      }
      if (args.some((a) => a.startsWith("--share="))) {
        throw new Error("share plugin disabled");
      }
      return "";
    };

    const fallback = await notifyKdeConnectCameraRequest({
      stationCameraUrl: "https://192.168.50.40:47821/#camera=req_abc1234567890123",
      purpose: "two_factor_qr",
      run: fallbackRunner,
    });
    expect(fallback.notified).toBe(true);
    expect(fallback.method).toBe("ping");
    const pingCall = fallbackCalls.find((c) => c.args.some((a) => a.startsWith("--ping-msg=")));
    expect(pingCall?.args[0]).toBe("--device=50897e3564954ac38262f3608f1390c6");
    expect(pingCall?.args[1]).toContain("2FA QR");
  });

  it("refuses unsafe URLs and invalid device IDs without invoking kdeconnect-cli", async () => {
    let calls = 0;
    const runner: PhoneRunner = async () => {
      calls += 1;
      return "bad;rm -rf / Evil Phone\n";
    };

    const nonHttp = await notifyKdeConnectCameraRequest({
      stationCameraUrl: "javascript:alert(1)",
      purpose: "snapshot",
      run: runner,
    });
    expect(nonHttp.notified).toBe(false);
    expect(calls).toBe(0);

    const fileUrl = await notifyKdeConnectCameraRequest({
      stationCameraUrl: "file:///etc/passwd",
      purpose: "snapshot",
      run: runner,
    });
    expect(fileUrl.notified).toBe(false);
    expect(calls).toBe(0);

    // Invalid device id returned by KDE Connect output is skipped/rejected before --share/--ping.
    const badId = await notifyKdeConnectCameraRequest({
      stationCameraUrl: "https://192.168.50.40:47821/#camera=req_abc1234567890123",
      purpose: "snapshot",
      run: runner,
    });
    expect(badId.notified).toBe(false);
  });
});

describe("Sight.readImageBuffer RAM-only phone camera inspection", () => {
  it("inspects JPEG/PNG buffers in RAM via visionSidecar, latches phone_camera taint, and rejects corrupt bytes", async () => {
    const dir = await makeTempDir("astra-sight-buf-");
    const sidecarCalls: Buffer[] = [];
    const sight = new Sight(dir, dir, {
      visionSidecar: {
        describeImage: async (image: string | Buffer) => {
          if (Buffer.isBuffer(image)) sidecarCalls.push(image);
          return "A crisp desk photo with a notebook.";
        },
        dispose: async () => undefined,
      } as never,
    });

    const jpg = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 80, g: 120, b: 200 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();

    const seen = await sight.readImageBuffer(jpg, {
      source: "phone_camera",
      question: "Describe this photo.",
      maxDimensionPx: 1200,
    });
    expect(seen.width).toBe(64);
    expect(seen.height).toBe(48);
    expect(seen.description).toContain("desk photo");
    expect(seen.visualTaintTripped).toBe(true);
    expect(sidecarCalls).toHaveLength(1);
    expect(sight.isVisuallyTainted()).toBe(true);
    expect(sight.getVisualTaintState().lastSource).toBe("phone_camera");
    expect(isWindowAllowlisted({ source: "phone_camera" })).toBe(false);

    await expect(
      sight.readImageBuffer(Buffer.from("not-an-image-at-all"), { source: "phone_camera" }),
    ).rejects.toThrow();
  });
});

describe("borrow_phone_camera tool gating and Station upload limits", () => {
  it("requires explicit user confirmation, respects decline and handsOff, and latches outside text + visual taint on success", async () => {
    const dir = await makeTempDir("astra-phone-tool-");
    const mem = new MemoryStore(join(dir, "mem.json"));
    let outsideCount = 0;
    const taintSources: string[] = [];
    let handsOff = false;
    let allowAsk = false;
    let transportCalls = 0;

    const tools = createPhoneTools(
      {
        policy: () => ({ workspace: dir, home: dir, handsOff }),
        memory: mem,
        learnAddresses: () => undefined,
        noteOutsideText: () => {
          outsideCount += 1;
        },
        noteVisualTaint: (seen) => {
          taintSources.push(seen.source);
        },
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => allowAsk,
        step: () => 1,
      },
      {
        includePhoneActions: false,
        cameraTransport: async (req) => {
          transportCalls += 1;
          return {
            ok: true,
            requestId: req.requestId,
            purpose: req.purpose,
            mimeType: "image/jpeg",
            bytes: 1234,
            width: 800,
            height: 600,
            summary: "Receipt total $12.34",
          };
        },
      },
    );

    // includePhoneActions: false exposes only borrow_phone_camera (e.g. Station-only without kdeconnect-cli).
    expect(tools["phone"]).toBeUndefined();
    const borrow = tools["borrow_phone_camera"];
    if (!borrow) throw new Error("Expected borrow_phone_camera tool");

    // Declined by user -> transport never called, no taint latched.
    const declined = String(await borrow.handler({ purpose: "document_scan" }));
    expect(declined).toMatch(/said no/i);
    expect(transportCalls).toBe(0);
    expect(outsideCount).toBe(0);
    expect(taintSources).toEqual([]);

    // handsOff blocks even if user would allow.
    handsOff = true;
    allowAsk = true;
    const blocked = String(await borrow.handler({ purpose: "snapshot" }));
    expect(blocked).toMatch(/Hands off/i);
    expect(transportCalls).toBe(0);

    // Allowed in a fresh reply with handsOff=false -> runs transport and latches both outside text + phone_camera visual taint.
    handsOff = false;
    const freshTools = createPhoneTools(
      {
        policy: () => ({ workspace: dir, home: dir, handsOff }),
        memory: mem,
        learnAddresses: () => undefined,
        noteOutsideText: () => {
          outsideCount += 1;
        },
        noteVisualTaint: (seen) => {
          taintSources.push(seen.source);
        },
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: async () => allowAsk,
        step: () => 1,
      },
      {
        includePhoneActions: false,
        cameraTransport: async (req) => {
          transportCalls += 1;
          return {
            ok: true,
            requestId: req.requestId,
            purpose: req.purpose,
            mimeType: "image/jpeg",
            bytes: 1234,
            width: 800,
            height: 600,
            summary: "Receipt total $12.34",
          };
        },
      },
    );
    const freshBorrow = freshTools["borrow_phone_camera"];
    if (!freshBorrow) throw new Error("Expected borrow_phone_camera tool");
    const ok = String(await freshBorrow.handler({ purpose: "document_scan" }));
    expect(ok).toContain("Receipt total $12.34");
    expect(transportCalls).toBe(1);
    expect(outsideCount).toBe(1);
    expect(taintSources).toEqual(["phone_camera"]);
  });

  it("rejects >4 MiB camera uploads with 413 and expires unanswered camera requests cleanly", async () => {
    const dir = await makeTempDir("astra-cam-limits-");
    const port = await freePort();
    const station = new Station({
      dir,
      port,
      onSay: () => true,
      onStop: () => undefined,
      localAddresses: () => ["127.0.0.1"],
    });
    await station.start();
    cleanups.push(() => station.stop());

    await station.setAccount("captain", "correct-horse-battery-staple");
    const { code } = station.beginPairing();
    const paired = await httpsPost(port, "/pair", { body: { code, name: "Limit Phone" } });
    const token = String(paired.json["token"] ?? "");
    const signedIn = await httpsPost(port, "/sign-in", {
      token,
      body: { username: "captain", password: "correct-horse-battery-staple" },
    });
    const session = String(signedIn.json["session"] ?? "");

    const created = station.createCameraRequest({ purpose: "snapshot", timeoutMs: 5_000 });
    // >4 MiB raw image (~4.2 MiB -> ~5.6 MiB base64 JSON) should be rejected with 413.
    const hugePngHeader = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(4 * 1024 * 1024 + 32_768, 0x41),
    ]);
    const tooLarge = await httpsPost(port, "/api/camera/upload", {
      token,
      session,
      body: {
        requestId: created.requestId,
        nonce: created.nonce,
        mimeType: "image/png",
        dataBase64: hugePngHeader.toString("base64"),
      },
    });
    expect(tooLarge.status).toBe(413);

    // Timeout expiry rejects cleanly via createStationCameraTransport.
    const transport = createStationCameraTransport({
      getStation: () => station,
      enableKdeConnectHandoff: false,
    });
    await expect(
      transport({
        requestId: "req-timeout",
        purpose: "snapshot",
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/Timed out/i);
  }, testLimit(15_000));
});

describe("CrossDeviceDispatcher taint & workflow_run boundaries", () => {
  it("blocks destructive commands and borrowCamera under visualTaint, and keeps workflow_run dryRun by default while refusing untrusted workflows", async () => {
    const dir = await makeTempDir("astra-xd-wf-");
    let visualTaint = true;
    const dispatcher = new CrossDeviceDispatcher({
      policyContext: () => ({ workspace: dir, home: dir, visualTaint }),
      commandHandlers: {
        export_memory: () => ({ ok: true }),
      },
      cameraTransport: async (req) => ({
        ok: true,
        requestId: req.requestId,
        purpose: req.purpose,
        summary: "ok",
      }),
    });

    await expect(
      dispatcher.dispatchCommand({
        command: "export_memory",
        params: {},
      }),
    ).rejects.toThrow(CrossDevicePolicyError);

    await expect(dispatcher.borrowCamera({ purpose: "snapshot" })).rejects.toThrow(
      CrossDevicePolicyError,
    );

    visualTaint = false;
    const ok = await dispatcher.dispatchCommand({
      command: "export_memory",
      params: {},
      approved: true,
    });
    expect(ok.ok).toBe(true);

    // Real AstraDaemon workflow_run: untrusted/proposed workflow refused; ratified workflow runs in dryRun by default.
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "xd-wf-test",
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const recorder = daemon.getWorkflowRecorder();
    if (!recorder) throw new Error("Expected daemon WorkflowRecorder");
    await recorder.startRecording({ name: "Untrusted Flow" });
    await recorder.recordStep({
      id: "s1",
      tier: "os_api",
      tool: "ship_status",
      args: {},
      capability: "read_workspace",
    });
    const rawProposed = await recorder.stopRecording();
    const proposed = {
      ...rawProposed,
      status: "proposed" as const,
      untrusted: true,
      provenanceClass: "outside_tainted" as const,
    };
    await recorder.save(proposed);

    await recorder.startRecording({ name: "Ratified Status" });
    await recorder.recordStep({
      id: "s1",
      tier: "os_api",
      tool: "ship_status",
      args: {},
      capability: "read_workspace",
    });
    const active = await recorder.stopRecording();
    await recorder.save(active);

    const dispatch = daemon.getRegisteredRpcHandler("crossDevice.dispatch");
    if (!dispatch) throw new Error("Expected crossDevice.dispatch RPC");

    await expect(
      Promise.resolve(
        dispatch(
          { command: "workflow_run", args: { workflowId: proposed.id }, approved: true },
          { emitEvent: () => undefined },
        ),
      ),
    ).rejects.toThrow(/not ratified|trusted/i);

    const ran = (await dispatch(
      { command: "workflow_run", args: { workflowId: active.id }, approved: true },
      { emitEvent: () => undefined },
    )) as { ok: boolean; result: { dryRun: boolean; workflowId: string } };
    expect(ran.ok).toBe(true);
    expect(ran.result.dryRun).toBe(true);
    expect(ran.result.workflowId).toBe(active.id);
  }, testLimit(30_000));
});
