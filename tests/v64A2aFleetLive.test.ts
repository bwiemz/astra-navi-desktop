import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AAIF_FLEET_EXECUTE_PATH,
  A2aFleetOrchestrator,
  createPinnedMtlsA2aWorkerServer,
  isAllowedFleetEndpointUrl,
  sanitizeFleetTaskPayload,
  sendPinnedMtlsA2aRequest,
  signAaifAgentCard,
  signFleetExecutionEnvelope,
  verifySignedAaifAgentCard,
} from "../src/core/a2aFleetOrchestrator.ts";
import { ConfigStore } from "../src/core/config.ts";
import { FourDeviceLeaseLedger } from "../src/core/continuity.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import type { CrossDeviceApprovalToken } from "../src/core/missionApproval.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import {
  CONTINUITY_STREAM_PATH,
  CONTINUITY_WS_PROTOCOL,
} from "../src/core/stationContinuityWs.ts";
import { encodeWsFrame, WsFrameDecoder } from "../src/core/stationVoiceStream.ts";
import { createA2aFleetHandlers } from "../src/daemon/handlers/a2aFleetHandlers.ts";
import type { SignedAaifAgentCard } from "../src/shared/v64A2aFleetIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

// Mock Electron strictly for the hardened IPC guard unit test below.
type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
const registeredIpcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredIpcHandlers.set(channel, handler);
    },
  },
}));

vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

import { A2A_FLEET_IPC_CHANNELS, createA2aFleetIpc } from "../src/main/a2aFleetIpc.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const WORKER_SCRIPT = resolve(REPO_ROOT, "scripts/v64-a2a-worker-node.ts");
const PASSWORD = "correct-horse-battery-staple-v64";
const CANARY_SECRET = "CANARY_OWNER_VAULT_A2A_7741";

interface SpawnedWorker {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly port: number;
  readonly url: string;
  readonly certSha256: string;
  readonly workDir: string;
  readonly card: SignedAaifAgentCard;
  readonly stdoutLines: string[];
  readonly stderrChunks: string[];
  executeRequests: number;
  executeBytes: number;
  waitForStepStarted(stepId: string, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

const activeWorkers: SpawnedWorker[] = [];
const activeChildren: ChildProcess[] = [];
const activeStations: Station[] = [];
const activeSockets: TLSSocket[] = [];
const activeOrchestrators: A2aFleetOrchestrator[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  registeredIpcHandlers.clear();
  while (activeOrchestrators.length > 0) {
    await activeOrchestrators.pop()?.dispose().catch(() => undefined);
  }
  while (activeWorkers.length > 0) {
    await activeWorkers.pop()?.stop().catch(() => undefined);
  }
  while (activeChildren.length > 0) {
    const child = activeChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }
  while (activeSockets.length > 0) {
    try {
      activeSockets.pop()?.destroy();
    } catch {
      // ignore
    }
  }
  while (activeStations.length > 0) {
    await activeStations.pop()?.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function stationHttpCall(
  port: number,
  path: string,
  opts: { method?: string; token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolveCall, rejectCall) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload, "utf8"),
              }
            : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.session ? { "X-Session": opts.session } : {}),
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
            // non-json
          }
          resolveCall({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", rejectCall);
    req.end(payload);
  });
}

async function connectWatchWs(opts: {
  port: number;
  token: string;
  session: string;
}): Promise<{
  readonly received: Array<Record<string, unknown>>;
  sendJson(body: Record<string, unknown>): void;
  waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}> {
  const wsKey = randomBytes(16).toString("base64");
  const received: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }> = [];
  const decoder = new WsFrameDecoder({ requireMasked: false });

  const socket = await new Promise<TLSSocket>((resolveSock, rejectSock) => {
    const tlsSock = tlsConnect(
      { host: "127.0.0.1", port: opts.port, rejectUnauthorized: false },
      () => {
        tlsSock.write(
          [
            `GET ${CONTINUITY_STREAM_PATH} HTTP/1.1`,
            `Host: 127.0.0.1:${opts.port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Key: ${wsKey}`,
            "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Protocol: ${CONTINUITY_WS_PROTOCOL}`,
            `Authorization: Bearer ${opts.token}`,
            `X-Session: ${opts.session}`,
            "X-Astra-Endpoint: watch",
            "",
            "",
          ].join("\r\n"),
        );
      },
    );
    activeSockets.push(tlsSock);
    let headBuf = Buffer.alloc(0);
    let upgraded = false;

    const handleFrames = (buf: Buffer): void => {
      const { messages } = decoder.push(buf);
      for (const frame of messages) {
        if (frame.opcode !== 0x1) continue;
        try {
          const parsed = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
          received.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const w = waiters[i];
            if (w && w.pred(parsed)) {
              waiters.splice(i, 1);
              w.resolve(parsed);
            }
          }
        } catch {
          // ignore
        }
      }
    };

    tlsSock.on("data", (chunk: Buffer) => {
      if (upgraded) {
        handleFrames(chunk);
        return;
      }
      headBuf = Buffer.concat([headBuf, chunk]);
      const sep = headBuf.indexOf("\r\n\r\n");
      if (sep === -1) return;
      const head = headBuf.subarray(0, sep).toString("utf8");
      if (!head.startsWith("HTTP/1.1 101")) {
        rejectSock(new Error(`WS upgrade failed: ${head}`));
        return;
      }
      upgraded = true;
      const rem = headBuf.subarray(sep + 4);
      if (rem.length > 0) handleFrames(rem);
      resolveSock(tlsSock);
    });
    tlsSock.once("error", rejectSock);
  });

  const handle = {
    received,
    sendJson(body: Record<string, unknown>): void {
      socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(body), "utf8"), { mask: true }));
    },
    waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 5_000): Promise<Record<string, unknown>> {
      const hit = received.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => rejectWait(new Error("Timed out waiting for Watch WS frame")), timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolveWait(m);
          },
        });
      });
    },
    close(): void {
      socket.destroy();
    },
  };
  await handle.waitFor((m) => m["type"] === "hello");
  return handle;
}

async function spawnWorkerNode(opts: {
  nodeId: string;
  displayName?: string;
  orchestrator: A2aFleetOrchestrator;
  flags?: readonly string[];
}): Promise<SpawnedWorker> {
  const workDir = await mkdtemp(join(tmpdir(), `astra-v64-worker-${opts.nodeId}-`));
  tempDirs.push(workDir);
  const localId = opts.orchestrator.getLocalIdentity();
  const child = spawn(
    process.execPath,
    [
      WORKER_SCRIPT,
      "--node-id",
      opts.nodeId,
      "--display-name",
      opts.displayName ?? `Worker ${opts.nodeId}`,
      "--work-dir",
      workDir,
      "--allowed-client-pin",
      localId.certSha256,
      "--client-node-id",
      localId.nodeId,
      ...(opts.flags ?? []),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        A2A_WORKER_CLIENT_PUBKEY_PEM: localId.signingPublicKeyPem,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const stdoutLines: string[] = [];
  const stderrChunks: string[] = [];
  let lineBuf = "";
  let executeRequests = 0;
  let executeBytes = 0;
  const stepStartedWaiters = new Map<string, () => void>();
  const startedSteps = new Set<string>();

  const readyInfo = await new Promise<{
    pid: number;
    port: number;
    url: string;
    certSha256: string;
    card: SignedAaifAgentCard;
  }>((resolveReady, rejectReady) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectReady(new Error(`Worker ${opts.nodeId} failed to emit ready JSON. stderr=${stderrChunks.join("")}`));
      }
    }, 15_000);

    child.stderr?.on("data", (buf: Buffer) => {
      stderrChunks.push(buf.toString("utf8"));
    });

    child.stdout?.on("data", (buf: Buffer) => {
      lineBuf += buf.toString("utf8");
      const parts = lineBuf.split("\n");
      lineBuf = parts.pop() ?? "";
      for (const rawLine of parts) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        stdoutLines.push(trimmed);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (parsed["event"] === "ready" && !settled) {
          settled = true;
          clearTimeout(timeout);
          resolveReady({
            pid: Number(parsed["pid"]),
            port: Number(parsed["port"]),
            url: String(parsed["url"]),
            certSha256: String(parsed["certSha256"]),
            card: parsed["card"] as SignedAaifAgentCard,
          });
        } else if (parsed["event"] === "metrics") {
          executeRequests = Number(parsed["executeRequests"] ?? executeRequests);
          executeBytes = Number(parsed["executeBytes"] ?? executeBytes);
        } else if (parsed["event"] === "step_started") {
          const sid = String(parsed["stepId"] ?? "");
          startedSteps.add(sid);
          const cb = stepStartedWaiters.get(sid);
          if (cb) {
            stepStartedWaiters.delete(sid);
            cb();
          }
        }
      }
    });

    child.once("exit", (code, sig) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `Worker ${opts.nodeId} exited prematurely (code=${String(code)}, sig=${String(sig)}): ${stderrChunks.join("")}`,
          ),
        );
      }
    });
  });

  const handle: SpawnedWorker = {
    child,
    pid: readyInfo.pid,
    port: readyInfo.port,
    url: readyInfo.url,
    certSha256: readyInfo.certSha256,
    workDir,
    card: readyInfo.card,
    stdoutLines,
    stderrChunks,
    get executeRequests() {
      return executeRequests;
    },
    set executeRequests(v: number) {
      executeRequests = v;
    },
    get executeBytes() {
      return executeBytes;
    },
    set executeBytes(v: number) {
      executeBytes = v;
    },
    waitForStepStarted(stepId: string, timeoutMs = 10_000): Promise<void> {
      if (startedSteps.has(stepId)) return Promise.resolve();
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Timed out waiting for worker step "${stepId}" to start`)), timeoutMs);
        stepStartedWaiters.set(stepId, () => {
          clearTimeout(timer);
          res();
        });
      });
    },
    async stop(): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          res();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          res();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          res();
        }
      });
    },
  };
  activeWorkers.push(handle);
  return handle;
}

describe("Phase v6.4 Track 2: Real Multi-Process Pinned-mTLS AAIF A2A Personal Fleet Orchestrator", () => {
  it(
    "verifies signed Ed25519 AAIF Agent Cards across OS processes and rejects forged, expired, mismatched-pin, and public/WAN/metadata endpoints with 0 task payload bytes sent",
    async () => {
      const orchestrator = new A2aFleetOrchestrator();
      activeOrchestrators.push(orchestrator);

      // Endpoint policy rejects WAN, cloud metadata, and plain HTTP before opening any socket.
      expect(isAllowedFleetEndpointUrl("https://8.8.8.8:8443").ok).toBe(false);
      expect(isAllowedFleetEndpointUrl("https://169.254.169.254:443").ok).toBe(false);
      expect(isAllowedFleetEndpointUrl("https://metadata.google.internal:443").ok).toBe(false);
      expect(isAllowedFleetEndpointUrl("http://127.0.0.1:8443").ok).toBe(false);
      expect(isAllowedFleetEndpointUrl("https://127.0.0.1:8443").ok).toBe(true);
      expect(isAllowedFleetEndpointUrl("https://100.64.12.34:8443").ok).toBe(true);
      expect(isAllowedFleetEndpointUrl("https://workstation.tail12345.ts.net:8443").ok).toBe(true);
      expect(isAllowedFleetEndpointUrl("https://192.168.50.14:8443").ok).toBe(true);

      // Spawn 4 independent OS worker processes: valid, forged signature, expired card, wrong cert pin.
      const [validWorker, forgedWorker, expiredWorker, wrongPinWorker] = await Promise.all([
        spawnWorkerNode({ nodeId: "worker-valid", orchestrator }),
        spawnWorkerNode({ nodeId: "worker-forged", orchestrator, flags: ["--tamper-signature"] }),
        spawnWorkerNode({ nodeId: "worker-expired", orchestrator, flags: ["--expired-card"] }),
        spawnWorkerNode({ nodeId: "worker-wrong-pin", orchestrator, flags: ["--wrong-cert-pin"] }),
      ]);

      expect(validWorker.pid).not.toBe(process.pid);
      expect(forgedWorker.pid).not.toBe(process.pid);

      // Valid card enrolls and passes live pinned-mTLS Agent Card handshake!
      const enrollValid = orchestrator.enrollNode({
        card: validWorker.card,
        expectedCertSha256: validWorker.certSha256,
      });
      expect(enrollValid.ok).toBe(true);
      const liveValid = await orchestrator.verifyLivePeerCardHandshake("worker-valid");
      expect(liveValid.ok).toBe(true);
      expect(liveValid.status).toBe("verified");
      expect(liveValid.peerCertSha256).toBe(validWorker.certSha256);

      // Forged signature fails closed at enrollment AND never receives a single task byte.
      const enrollForged = orchestrator.enrollNode({ card: forgedWorker.card });
      expect(enrollForged.ok).toBe(false);
      expect(enrollForged.code).toBe("FORGED");
      expect(forgedWorker.executeRequests).toBe(0);
      expect(forgedWorker.executeBytes).toBe(0);

      // Expired card fails closed at enrollment AND never receives a single task byte.
      const enrollExpired = orchestrator.enrollNode({ card: expiredWorker.card });
      expect(enrollExpired.ok).toBe(false);
      expect(enrollExpired.code).toBe("EXPIRED");
      expect(expiredWorker.executeRequests).toBe(0);
      expect(expiredWorker.executeBytes).toBe(0);

      // Wrong TLS DER SHA-256 pin fails closed at card verification AND pre-transmit TLS pin check.
      const enrollWrongPin = orchestrator.enrollNode({
        card: wrongPinWorker.card,
        expectedCertSha256: wrongPinWorker.certSha256,
      });
      expect(enrollWrongPin.ok).toBe(false);
      expect(enrollWrongPin.code).toBe("PIN_MISMATCH");

      // Even if a rogue node somehow had a card advertising a mismatched pin enrolled without
      // out-of-band expectedCertSha256, live pre-transmit pinned-mTLS handshake rejects it with 0 task bytes!
      const enrollRoguePin = orchestrator.enrollNode({ card: wrongPinWorker.card });
      expect(enrollRoguePin.ok).toBe(true);
      const rogueHandshake = await orchestrator.verifyLivePeerCardHandshake("worker-wrong-pin");
      expect(rogueHandshake.ok).toBe(false);
      expect(rogueHandshake.status).toBe("pin_mismatch");
      expect(wrongPinWorker.executeRequests).toBe(0);
      expect(wrongPinWorker.executeBytes).toBe(0);

      // Direct card verifier refuses expired/tampered cards cleanly too.
      expect(verifySignedAaifAgentCard(forgedWorker.card).status).toBe("forged");
      expect(verifySignedAaifAgentCard(expiredWorker.card).status).toBe("expired");
    },
    testLimit(45_000),
  );

  it(
    "executes a real 2-step cross-process Mission DAG, halts write_or_destructive edge until paired Phone CrossDeviceApprovalToken arrives over live Station TLS, verifies SHA-256 artifacts, and leaks 0 secret canaries",
    async () => {
      // 1. Start live TLS Station + paired Owner Phone + Watch WS listener
      const stationDir = await mkdtemp(join(tmpdir(), "astra-v64-station-"));
      tempDirs.push(stationDir);
      const stationPort = await pickFreePort();
      const station = new Station({
        dir: stationDir,
        port: stationPort,
        mdns: false,
        onSay: () => true,
        onStop: () => undefined,
      });
      activeStations.push(station);
      await station.start();
      await station.setAccount("captain", PASSWORD);
      const { code } = station.beginPairing();
      const paired = await stationHttpCall(stationPort, "/pair", {
        method: "POST",
        body: { code, name: "Captain Pixel Phone" },
      });
      expect(paired.status).toBe(200);
      const phoneBearer = String(paired.json["token"] ?? "");
      const phoneDevice = paired.json["device"] as { id: string; name: string };
      const signedIn = await stationHttpCall(stationPort, "/sign-in", {
        method: "POST",
        token: phoneBearer,
        body: { username: "captain", password: PASSWORD },
      });
      expect(signedIn.status).toBe(200);
      const phoneSession = String(signedIn.json["session"] ?? "");

      // Make Watch the active endpoint so approval notification exercises Watch non-prose redaction!
      const watchWs = await connectWatchWs({
        port: stationPort,
        token: phoneBearer,
        session: phoneSession,
      });
      station.leaseLedger.recordPresence({
        endpoint: "desktop",
        active: false,
        screenLocked: true,
        idleSeconds: 600,
      });
      watchWs.sendJson({ type: "presence", endpoint: "watch", active: true, wristOn: true });
      await watchWs.waitFor((m) => m["type"] === "presence_ack");

      // 2. Start Orchestrator wired to live StationContinuityHub + planted secret canary
      const orchestrator = new A2aFleetOrchestrator({
        getStationContinuityHub: () => station.continuityHub,
      });
      activeOrchestrators.push(orchestrator);
      orchestrator.registerSecretCanary(CANARY_SECRET);

      // 3. Spawn real independent Worker OS process over pinned mTLS
      const worker = await spawnWorkerNode({
        nodeId: "worker-dag-1",
        displayName: "Render Rig Worker",
        orchestrator,
      });
      expect(worker.pid).not.toBe(process.pid);
      const enrollRes = orchestrator.enrollNode({
        card: worker.card,
        expectedCertSha256: worker.certSha256,
      });
      expect(enrollRes.ok).toBe(true);

      // 4. Prove fail-closed cross-node isolation blocks owner_vault, raw conversation, & secret canary!
      const canaryBlocked = orchestrator.dispatchMission({
        title: "Attempted secret leak",
        nodes: [
          {
            id: "leak-step",
            title: "Should be blocked",
            targetNodeId: "worker-dag-1",
            skill: "fleet.build_probe",
            accessClass: "read_only",
            taskScopedPayload: { target: `leak-${CANARY_SECRET}` },
          },
        ],
      });
      expect(canaryBlocked.ok).toBe(false);
      expect(canaryBlocked.code).toBe("SECRET_CANARY_BLOCKED");

      const vaultTaintBlocked = sanitizeFleetTaskPayload(
        { note: "clean text" },
        { taintLabel: "owner_vault" },
      );
      expect(vaultTaintBlocked.ok).toBe(false);
      expect(vaultTaintBlocked.code).toBe("TAINTED_PAYLOAD_BLOCKED");

      const forbiddenKeyBlocked = sanitizeFleetTaskPayload({
        owner_vault: { pin: "1234" },
      });
      expect(forbiddenKeyBlocked.ok).toBe(false);
      expect(forbiddenKeyBlocked.code).toBe("FORBIDDEN_KEY_BLOCKED");
      expect(worker.executeRequests).toBe(0);

      // 5. Dispatch real 2-step cross-process Mission DAG (step-1 read_only -> step-2 write_or_destructive)
      const artifactFileName = "v64-verified-output.txt";
      const artifactContent = "Astra v6.4 cross-process pinned-mTLS verified build artifact";
      const dispatch = orchestrator.dispatchMission({
        missionId: "mission_v64_live_01",
        title: "Cross-Process Build Probe & Verified Artifact Write",
        nodes: [
          {
            id: "step-1",
            title: "Run remote build probe",
            targetNodeId: "worker-dag-1",
            skill: "fleet.build_probe",
            accessClass: "read_only",
            taskScopedPayload: { target: "linux-x64-release" },
          },
          {
            id: "step-2",
            title: "Write release artifact",
            targetNodeId: "worker-dag-1",
            skill: "fleet.write_artifact",
            dependsOn: ["step-1"],
            accessClass: "write_or_destructive",
            touchesSecretsOrFs: true,
            taskScopedPayload: {
              fileName: artifactFileName,
              content: artifactContent,
            },
          },
        ],
      });
      expect(dispatch.ok).toBe(true);

      // Wait for step-1 to complete and step-2 to halt fail-closed in awaiting_owner_approval!
      const paused = await orchestrator.waitForMissionSettledOrAwaitingApproval("mission_v64_live_01");
      expect(paused).not.toBeNull();
      expect(paused?.status).toBe("awaiting_owner_approval");
      const s1 = paused?.steps.find((s) => s.id === "step-1");
      const s2 = paused?.steps.find((s) => s.id === "step-2");
      expect(s1?.status).toBe("completed");
      expect(s1?.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(s1?.vramUsedMb).toBe(128);
      expect(s2?.status).toBe("awaiting_owner_approval");
      expect(s2?.approvalId).toBeTruthy();

      // Verify Watch received strictly NON-PROSE approval card (`proseOmitted: true`, zero secrets/prose!)
      const watchNotif = await watchWs.waitFor(
        (m) =>
          m["type"] === "lease_notification" &&
          (m["lease"] as { notificationId?: string } | undefined)?.notificationId === s2?.approvalId,
      );
      const watchPayload = watchNotif["payload"] as Record<string, unknown>;
      expect(watchPayload["proseOmitted"]).toBe(true);
      expect(watchPayload["title"]).toBe("Approval needed");
      expect(JSON.stringify(watchPayload)).not.toContain(CANARY_SECRET);
      expect(JSON.stringify(watchPayload)).not.toContain(artifactContent);

      // 6. Prove remote peer / forged token / non-owner device CANNOT bypass Owner gate!
      const remoteSelfApprove = orchestrator.approveStep({
        missionId: "mission_v64_live_01",
        stepId: "step-2",
        allow: true,
        ownerConfirmed: true,
      });
      expect(remoteSelfApprove.ok).toBe(false);
      expect(remoteSelfApprove.code).toBe("OWNER_CRYPTO_APPROVAL_REQUIRED");

      const step2ApprovalId = s2?.approvalId ?? "";
      expect(step2ApprovalId).toBeTruthy();
      const forgedTokenApprove = orchestrator.approveStep(
        {
          missionId: "mission_v64_live_01",
          stepId: "step-2",
          allow: true,
          approvalToken: {
            tokenId: "forged_tok_1",
            approvalId: step2ApprovalId,
            actionId: step2ApprovalId,
            actionDigest: "0".repeat(64),
            deviceId: phoneDevice.id,
            attestationType: "biometric",
            expiresAt: Date.now() + 60_000,
            algorithm: "hmac-sha256",
            signature: "forged-bad-sig",
          },
          deviceId: phoneDevice.id,
          byEndpoint: "phone",
        },
        { pairedDevice: station.devices()[0], isOwnerDevice: true },
      );
      expect(forgedTokenApprove.ok).toBe(false);

      // 7. Paired Owner Phone requests real CrossDeviceApprovalToken challenge over live Station TLS!
      const challengeResp = await stationHttpCall(stationPort, "/api/continuity/approve/challenge", {
        method: "POST",
        token: phoneBearer,
        session: phoneSession,
        body: { actionId: step2ApprovalId, attestationType: "biometric" },
      });
      expect(challengeResp.status).toBe(200);
      const liveToken = challengeResp.json["approvalToken"] as CrossDeviceApprovalToken;
      expect(liveToken?.tokenId).toBeTruthy();

      const pairedDeviceObj = station.devices().find((d) => d.id === phoneDevice.id);
      expect(pairedDeviceObj).toBeDefined();

      // Non-owner device flag fails closed even with token!
      const nonOwnerAttempt = orchestrator.approveStep(
        {
          missionId: "mission_v64_live_01",
          stepId: "step-2",
          allow: true,
          approvalToken: liveToken,
          deviceId: phoneDevice.id,
          byEndpoint: "phone",
        },
        { pairedDevice: pairedDeviceObj, isOwnerDevice: false },
      );
      expect(nonOwnerAttempt.ok).toBe(false);
      expect(nonOwnerAttempt.code).toBe("OWNER_REQUIRED");

      // Verified Owner Phone approval unblocks step-2!
      const approved = orchestrator.approveStep(
        {
          missionId: "mission_v64_live_01",
          stepId: "step-2",
          allow: true,
          approvalToken: liveToken,
          deviceId: phoneDevice.id,
          byEndpoint: "phone",
        },
        { pairedDevice: pairedDeviceObj, isOwnerDevice: true },
      );
      expect(approved.ok).toBe(true);

      // Replaying the exact same CrossDeviceApprovalToken MUST fail closed!
      const replayed = orchestrator.approveStep(
        {
          missionId: "mission_v64_live_01",
          stepId: "step-2",
          allow: true,
          approvalToken: liveToken,
          deviceId: phoneDevice.id,
          byEndpoint: "phone",
        },
        { pairedDevice: pairedDeviceObj, isOwnerDevice: true },
      );
      expect(replayed.ok).toBe(false);

      // Wait for step-2 to execute across OS processes and complete!
      const completed = await orchestrator.waitForMissionSettledOrAwaitingApproval("mission_v64_live_01");
      expect(completed?.status).toBe("completed");
      expect(completed?.completedSteps).toBe(2);
      const s2Done = completed?.steps.find((s) => s.id === "step-2");
      expect(s2Done?.status).toBe("completed");
      expect(s2Done?.approvedBy).toBe("phone_token");
      expect(s2Done?.approvalTokenId).toBe(liveToken.tokenId);

      // Verify exact SHA-256 artifact digest against the real file written by Worker OS process!
      const diskBytes = await readFile(join(worker.workDir, artifactFileName));
      const expectedSha256 = createHash("sha256").update(diskBytes).digest("hex");
      expect(s2Done?.artifactSha256).toBe(expectedSha256);
      expect(diskBytes.toString("utf8")).toBe(artifactContent);

      // Verify Watch received dismissal broadcast cleanly
      const watchDismissed = await watchWs.waitFor(
        (m) => m["type"] === "notification_dismissed" && m["notificationId"] === s2?.approvalId,
      );
      expect(watchDismissed["notificationId"]).toBe(s2?.approvalId);

      // Verify ZERO secret canary leaks across worker stdout, stderr, artifacts, and orchestrator snapshot!
      const combinedAudit = [
        worker.stdoutLines.join("\n"),
        worker.stderrChunks.join("\n"),
        diskBytes.toString("utf8"),
        JSON.stringify(orchestrator.snapshot()),
      ].join("\n");
      expect(combinedAudit).not.toContain(CANARY_SECRET);
    },
    testLimit(45_000),
  );

  it(
    "lets a longer step on another computer run to its end, and keeps one cancelled as its answer comes",
    async () => {
      let asTheAnswerComes: (() => unknown) | null = null;
      const orchestrator = new A2aFleetOrchestrator({
        now: () => {
          const act = asTheAnswerComes;
          asTheAnswerComes = null;
          act?.();
          return Date.now();
        },
      });
      activeOrchestrators.push(orchestrator);
      const worker = await spawnWorkerNode({ nodeId: "worker-long", orchestrator });
      const { card, certSha256 } = worker;
      expect(orchestrator.enrollNode({ card, expectedCertSha256: certSha256 }).ok).toBe(true);
      const start = async (missionId: string): Promise<void> => {
        const { ok } = orchestrator.dispatchMission({
          missionId,
          title: "A longer step",
          nodes: [
            {
              id: `${missionId}-step`,
              title: "Compute",
              targetNodeId: "worker-long",
              skill: "fleet.long_running_job",
              accessClass: "read_only",
              taskScopedPayload: { durationMs: 1_000 },
            },
          ],
        });
        expect(ok).toBe(true);
        await worker.waitForStepStarted(`${missionId}-step`);
      };
      await start("runs");
      const done = await orchestrator.waitForMissionSettledOrAwaitingApproval("runs");
      expect(done?.steps[0]).toMatchObject({
        status: "completed",
        outputSummary: "Long running job finished.",
      });

      await start("cancelled");
      asTheAnswerComes = () => orchestrator.abortMission("cancelled");
      await vi.waitFor(() => expect(asTheAnswerComes).toBeNull(), 10_000);
      await new Promise((later) => setTimeout(later, 100));
      const cancelled = await orchestrator.waitForMissionSettledOrAwaitingApproval("cancelled");
      expect(cancelled).toMatchObject({ status: "cancelled", steps: [{ status: "cancelled" }] });
    },
    testLimit(45_000),
  );

  it(
    "recovers cleanly from mid-flight SIGKILL of a remote Worker OS process, cancels downstream DAG edges, and leaves 0 orphan child processes (ESRCH)",
    async () => {
      const orchestrator = new A2aFleetOrchestrator();
      activeOrchestrators.push(orchestrator);

      const worker = await spawnWorkerNode({
        nodeId: "worker-sigkill-target",
        displayName: "Crash-Test Worker",
        orchestrator,
      });
      expect(orchestrator.enrollNode({ card: worker.card, expectedCertSha256: worker.certSha256 }).ok).toBe(
        true,
      );

      // Dispatch a 2-step DAG where step-slow runs on the remote Worker OS process and step-down depends on it.
      const dispatch = orchestrator.dispatchMission({
        missionId: "mission_sigkill_01",
        title: "Mid-Flight SIGKILL Crash Recovery Proof",
        nodes: [
          {
            id: "step-slow",
            title: "Long-running remote compute",
            targetNodeId: "worker-sigkill-target",
            skill: "fleet.long_running_job",
            accessClass: "read_only",
            timeoutMs: 10_000,
            taskScopedPayload: { durationMs: 20_000 },
          },
          {
            id: "step-down",
            title: "Downstream artifact write",
            targetNodeId: "worker-sigkill-target",
            skill: "fleet.write_artifact",
            dependsOn: ["step-slow"],
            accessClass: "write_or_destructive",
            taskScopedPayload: { fileName: "never-written.txt", content: "should-cancel" },
          },
        ],
      });
      expect(dispatch.ok).toBe(true);

      // Attach a real tracked local helper OS subprocess to this mission to prove 0-orphan reaping!
      const helperProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      activeChildren.push(helperProc);
      const helperPid = helperProc.pid ?? 0;
      expect(helperPid).toBeGreaterThan(0);
      orchestrator.trackMissionSubprocess("mission_sigkill_01", helperProc);

      // Wait until the remote Worker OS process confirms step-slow is actively running mid-flight!
      await worker.waitForStepStarted("step-slow", 10_000);

      // Send REAL SIGKILL to the independent remote Worker OS process mid-flight!
      const workerPid = worker.pid;
      const workerExit = new Promise<void>((res) => worker.child.once("exit", () => res()));
      process.kill(workerPid, "SIGKILL");
      await workerExit;

      // Orchestrator must detect disconnect cleanly, mark step-slow failed, cancel step-down, and reap helper!
      const settled = await orchestrator.waitForMissionSettledOrAwaitingApproval("mission_sigkill_01", 10_000);
      expect(settled).not.toBeNull();
      expect(settled?.status).toBe("failed");
      expect(settled?.activeSubprocessPids).toBe(0);
      const slowView = settled?.steps.find((s) => s.id === "step-slow");
      const downView = settled?.steps.find((s) => s.id === "step-down");
      expect(slowView?.status).toBe("failed");
      expect(downView?.status).toBe("cancelled");

      // Verify ZERO orphan processes left running: BOTH workerPid AND helperPid throw ESRCH!
      let workerAlive = true;
      try {
        process.kill(workerPid, 0);
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe("ESRCH");
        workerAlive = false;
      }
      expect(workerAlive).toBe(false);

      let helperAlive = true;
      try {
        process.kill(helperPid, 0);
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe("ESRCH");
        helperAlive = false;
      }
      expect(helperAlive).toBe(false);
    },
    testLimit(30_000),
  );

  it("enforces Workbench sender validation, vault-lock gates on mutating IPC, and safe read-only/abort access", async () => {
    const cfgDir = await mkdtemp(join(tmpdir(), "astra-v64-ipc-"));
    tempDirs.push(cfgDir);
    const config = new ConfigStore(cfgDir);
    let vaultLocked = true;
    const daemonCtrl = createA2aFleetHandlers({
      config,
      isLocked: () => vaultLocked,
    });
    const trustedSender = { id: 101 } as unknown as Electron.WebContents;
    const rogueSender = { id: 999 } as unknown as Electron.WebContents;

    const ipc = createA2aFleetIpc({
      config,
      a2aFleet: () => daemonCtrl,
      assertDataUnlocked: (label) => {
        if (vaultLocked) throw new Error(`Vault locked before ${label}.`);
      },
      isAuthorizedSender: (ev) => ev.sender === trustedSender,
    });
    ipc.registerIpc();

    const statusHandler = registeredIpcHandlers.get(A2A_FLEET_IPC_CHANNELS.status);
    const enrollHandler = registeredIpcHandlers.get(A2A_FLEET_IPC_CHANNELS.enrollNode);
    const dispatchHandler = registeredIpcHandlers.get(A2A_FLEET_IPC_CHANNELS.dispatchMission);
    const approveHandler = registeredIpcHandlers.get(A2A_FLEET_IPC_CHANNELS.approveStep);
    const abortHandler = registeredIpcHandlers.get(A2A_FLEET_IPC_CHANNELS.abortMission);
    if (!statusHandler || !enrollHandler || !dispatchHandler || !approveHandler || !abortHandler) {
      throw new Error("Expected all A2A Fleet IPC handlers to be registered.");
    }

    // Rogue untrusted sender rejected on every IPC channel!
    await expect(
      Promise.resolve().then(() =>
        statusHandler({ sender: rogueSender } as Electron.IpcMainInvokeEvent),
      ),
    ).rejects.toThrow(/Not allowed/);

    // Read-only status & fail-safe abort work even while vault is locked!
    const lockedSnap = await statusHandler({ sender: trustedSender } as Electron.IpcMainInvokeEvent);
    expect((lockedSnap as { vaultLocked: boolean }).vaultLocked).toBe(true);
    const abortWhileLocked = await abortHandler(
      { sender: trustedSender } as Electron.IpcMainInvokeEvent,
      "nonexistent",
    );
    expect((abortWhileLocked as { ok: boolean }).ok).toBe(false);

    // Mutating channels MUST fail closed when vault is locked!
    await expect(
      Promise.resolve().then(() =>
        enrollHandler({ sender: trustedSender } as Electron.IpcMainInvokeEvent, {}),
      ),
    ).rejects.toThrow(/Vault locked/);
    await expect(
      Promise.resolve().then(() =>
        dispatchHandler({ sender: trustedSender } as Electron.IpcMainInvokeEvent, {}),
      ),
    ).rejects.toThrow(/Vault locked/);
    await expect(
      Promise.resolve().then(() =>
        approveHandler({ sender: trustedSender } as Electron.IpcMainInvokeEvent, {}),
      ),
    ).rejects.toThrow(/Vault locked/);

    // Unlocking allows normal validation flow.
    vaultLocked = false;
    const unlockedSnap = await statusHandler({ sender: trustedSender } as Electron.IpcMainInvokeEvent);
    expect((unlockedSnap as { vaultLocked: boolean }).vaultLocked).toBe(false);
    await daemonCtrl.dispose();
  });

  it(
    "blocks cross-node envelope replay, write-downgrade without Owner approval, unadvertised/OWNER_ONLY_TOOLS skills, sticky-revoked key reuse, non-clean taint labels, and worker path traversal",
    async () => {
      // 1. Adversarial Worker Server probes (targetNodeId replay, write-downgrade, OWNER_ONLY_TOOLS)
      const orch = new A2aFleetOrchestrator();
      activeOrchestrators.push(orch);
      const localId = orch.getLocalIdentity();

      const workerSign = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const workerTls = generateSelfSignedCertPem({
        commonName: "worker-B",
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
      const workerPin = certDerSha256(new X509Certificate(workerTls.certPem).raw).toLowerCase();

      let workerExecutedCount = 0;
      let workerCard: SignedAaifAgentCard | null = null;
      const server = await createPinnedMtlsA2aWorkerServer({
        host: "127.0.0.1",
        port: 0,
        tlsKeyPem: workerTls.keyPem,
        tlsCertPem: workerTls.certPem,
        getAgentCard: () => {
          if (!workerCard) throw new Error("uninitialized");
          return workerCard;
        },
        allowedClientCertSha256: [localId.certSha256],
        trustedClientPublicKeys: { [localId.nodeId]: localId.signingPublicKeyPem },
        onExecute: async () => {
          workerExecutedCount += 1;
          return { ok: true, outputSummary: "executed" };
        },
      });
      try {
        const now = Date.now();
        workerCard = signAaifAgentCard(
          {
            protocolVersion: "1.0",
            nodeId: "worker-B",
            displayName: "Worker B",
            endpoint: server.url,
            pinnedCertSha256: workerPin,
            signingPublicKeyPem: workerSign.publicKey,
            capabilities: [
              {
                id: "fleet.build_probe",
                name: "Build Probe",
                description: "Read-only probe",
                accessClass: "read_only",
              },
              {
                id: "fleet.write_artifact",
                name: "Write Artifact",
                description: "Write step requiring Owner approval",
                accessClass: "write_or_destructive",
              },
            ],
            mcpTools: [],
            vramTotalMb: 16384,
            vramFreeMb: 12000,
            issuedAt: new Date(now - 1_000).toISOString(),
            expiresAt: new Date(now + 3_600_000).toISOString(),
          },
          workerSign.privateKey,
        );

        const sendAdversarial = (
          fields: Omit<Parameters<typeof signFleetExecutionEnvelope>[0], "senderNodeId" | "issuedAtMs" | "nonce">,
        ) => {
          const env = signFleetExecutionEnvelope(
            {
              senderNodeId: localId.nodeId,
              issuedAtMs: Date.now(),
              nonce: randomBytes(16).toString("hex"),
              ...fields,
            },
            localId.signingPrivateKeyPem,
          );
          return sendPinnedMtlsA2aRequest({
            endpointUrl: server.url,
            path: AAIF_FLEET_EXECUTE_PATH,
            method: "POST",
            expectedServerCertSha256: workerPin,
            clientIdentity: {
              clientCertPem: localId.tlsCertPem,
              clientKeyPem: localId.tlsKeyPem,
            },
            body: env as unknown as Record<string, unknown>,
          });
        };

        // 1a. Cross-node replay: envelope signed for worker-A sent to worker-B -> HTTP 403!
        const crossNode = await sendAdversarial({
          targetNodeId: "worker-A",
          missionId: "m1",
          stepId: "s1",
          skill: "fleet.build_probe",
          accessClass: "read_only",
          payload: { target: "replay" },
        });
        expect(crossNode.status).toBe(403);

        // 1b. Write-downgrade: fleet.write_artifact invoked with forged accessClass="read_only" and NO ownerApprovalDigest -> HTTP 403!
        const writeDowngrade = await sendAdversarial({
          targetNodeId: "worker-B",
          missionId: "m1",
          stepId: "s2",
          skill: "fleet.write_artifact",
          accessClass: "read_only",
          payload: { fileName: "pwn.txt" },
        });
        expect(writeDowngrade.status).toBe(403);

        // 1c. Wrong / non-step-bound ownerApprovalDigest -> HTTP 403!
        const badDigest = await sendAdversarial({
          targetNodeId: "worker-B",
          missionId: "m1",
          stepId: "s2",
          skill: "fleet.write_artifact",
          accessClass: "write_or_destructive",
          ownerApprovalDigest: "a".repeat(64),
          payload: { fileName: "pwn.txt" },
        });
        expect(badDigest.status).toBe(403);

        // 1d. Unadvertised OWNER_ONLY_TOOLS skill ("run_command") -> HTTP 403!
        const ownerOnly = await sendAdversarial({
          targetNodeId: "worker-B",
          missionId: "m1",
          stepId: "s3",
          skill: "run_command",
          accessClass: "read_only",
          payload: { cmd: "id" },
        });
        expect(ownerOnly.status).toBe(403);

        // 1e. Arbitrary unadvertised skill -> HTTP 403!
        const unadvertised = await sendAdversarial({
          targetNodeId: "worker-B",
          missionId: "m1",
          stepId: "s4",
          skill: "fleet.secret_backdoor",
          accessClass: "read_only",
          payload: {},
        });
        expect(unadvertised.status).toBe(403);

        // Zero adversarial requests ever reached onExecute!
        expect(workerExecutedCount).toBe(0);
      } finally {
        await server.close();
      }

      // 2. Sticky Revocation: blocks re-enrollment of revoked Ed25519 key or TLS pin & halts active/waiting missions
      const ledger = new FourDeviceLeaseLedger();
      const stickyOrch = new A2aFleetOrchestrator({ getLeaseLedger: () => ledger });
      activeOrchestrators.push(stickyOrch);

      const liveWorker = await spawnWorkerNode({
        nodeId: "worker-sticky-rev",
        displayName: "Sticky Revoke Target",
        orchestrator: stickyOrch,
      });
      expect(
        stickyOrch.enrollNode({ card: liveWorker.card, expectedCertSha256: liveWorker.certSha256 }).ok,
      ).toBe(true);

      // Dispatch a waiting write step + a running long step with a tracked helper subprocess
      const waitingMission = stickyOrch.dispatchMission({
        missionId: "m_revoke_wait",
        title: "Waiting Write Step Revoke Test",
        nodes: [
          {
            id: "w1",
            title: "Gated write",
            targetNodeId: "worker-sticky-rev",
            skill: "fleet.write_artifact",
            accessClass: "write_or_destructive",
            taskScopedPayload: { fileName: "revoked.txt", content: "x" },
          },
        ],
      });
      expect(waitingMission.ok).toBe(true);
      const waitApprovalId = waitingMission.mission?.steps[0]?.approvalId ?? "";
      expect(waitApprovalId).toBeTruthy();

      const runningMission = stickyOrch.dispatchMission({
        missionId: "m_revoke_run",
        title: "Running Step Revoke Test",
        nodes: [
          {
            id: "r1",
            title: "Running compute",
            targetNodeId: "worker-sticky-rev",
            skill: "fleet.long_running_job",
            accessClass: "read_only",
            taskScopedPayload: { durationMs: 15_000 },
          },
          {
            id: "r2",
            title: "Downstream write",
            targetNodeId: "worker-sticky-rev",
            skill: "fleet.write_artifact",
            dependsOn: ["r1"],
            accessClass: "write_or_destructive",
            taskScopedPayload: { fileName: "never.txt", content: "y" },
          },
        ],
      });
      expect(runningMission.ok).toBe(true);
      const helperProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      activeChildren.push(helperProc);
      const helperPid = helperProc.pid ?? 0;
      stickyOrch.trackMissionSubprocess("m_revoke_run", helperProc);
      await liveWorker.waitForStepStarted("r1", 10_000);

      // Revoke the peer! Must cancel BOTH waiting & running missions, dismiss lease, and reap helper!
      const revRes = stickyOrch.revokeNode("worker-sticky-rev");
      expect(revRes.ok).toBe(true);
      expect(ledger.isDismissed(waitApprovalId)).toBe(true);

      const settledWait = await stickyOrch.waitForMissionSettledOrAwaitingApproval("m_revoke_wait", 5_000);
      expect(settledWait?.status).toBe("cancelled");
      const settledRun = await stickyOrch.waitForMissionSettledOrAwaitingApproval("m_revoke_run", 5_000);
      expect(settledRun?.status).toBe("cancelled");
      expect(settledRun?.steps.find((s) => s.id === "r2")?.status).toBe("cancelled");

      // Wait briefly for helper exit and confirm 0 orphans (ESRCH)
      await new Promise((r) => setTimeout(r, 350));
      let helperStillAlive = true;
      try {
        process.kill(helperPid, 0);
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe("ESRCH");
        helperStillAlive = false;
      }
      expect(helperStillAlive).toBe(false);

      // Re-enrolling the EXACT same revoked card MUST fail closed (`REVOKED_KEY_REJECTED`)!
      const reEnrollSame = stickyOrch.enrollNode({ card: liveWorker.card });
      expect(reEnrollSame.ok).toBe(false);
      expect(reEnrollSame.code).toBe("REVOKED_KEY_REJECTED");

      // Re-enrolling AFTER rotating BOTH Ed25519 key & TLS cert pin (fresh worker) succeeds!
      const freshWorker = await spawnWorkerNode({
        nodeId: "worker-sticky-rev",
        displayName: "Rotated Credentials Worker",
        orchestrator: stickyOrch,
      });
      const reEnrollRotated = stickyOrch.enrollNode({
        card: freshWorker.card,
        expectedCertSha256: freshWorker.certSha256,
      });
      expect(reEnrollRotated.ok).toBe(true);

      // 3. sanitizeFleetTaskPayload fails closed on ANY unknown/non-clean taintLabel!
      const unknownTaint = sanitizeFleetTaskPayload(
        { msg: "ok" },
        { taintLabel: "owner_work" as never },
      );
      expect(unknownTaint.ok).toBe(false);
      expect(unknownTaint.code).toBe("TAINTED_PAYLOAD_BLOCKED");

      const emptyTaint = sanitizeFleetTaskPayload({ msg: "ok" }, { taintLabel: "" as never });
      expect(emptyTaint.ok).toBe(false);
      expect(emptyTaint.code).toBe("TAINTED_PAYLOAD_BLOCKED");

      expect(sanitizeFleetTaskPayload({ msg: "ok" }, { taintLabel: "task_scoped_clean" }).ok).toBe(true);
      expect(sanitizeFleetTaskPayload({ msg: "ok" }).ok).toBe(true);

      // 4. Standalone worker rejects ".." and "." artifact filenames fail-closed!
      const traversalMission = stickyOrch.dispatchMission({
        missionId: "m_path_trav",
        title: "Path Traversal Hardening Check",
        nodes: [
          {
            id: "trav-1",
            title: "Dot-dot artifact name",
            targetNodeId: "worker-sticky-rev",
            skill: "fleet.write_artifact",
            accessClass: "write_or_destructive",
            taskScopedPayload: { fileName: "..", content: "escape" },
          },
        ],
      });
      expect(traversalMission.ok).toBe(true);
      expect(
        stickyOrch.approveStep(
          {
            missionId: "m_path_trav",
            stepId: "trav-1",
            allow: true,
            ownerConfirmed: true,
            byEndpoint: "desktop",
          },
          { trustedLocalOwner: true },
        ).ok,
      ).toBe(true);
      const travResult = await stickyOrch.waitForMissionSettledOrAwaitingApproval("m_path_trav", 10_000);
      expect(travResult?.status).toBe("failed");
      expect(travResult?.steps[0]?.error).toMatch(/Refused invalid or parent-traversal/i);
    },
    testLimit(45_000),
  );
});
