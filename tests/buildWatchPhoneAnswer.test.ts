import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WatchSummary } from "../src/core/buildWatchSupervisor.ts";
import type { CommitmentSubject } from "../src/core/commitments.ts";
import type { MissionInboxStore } from "../src/core/missionInbox.ts";
import { writeSelfSignedCertFiles } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * The paired phone answers the watch's decision card through a real loopback Station, wired to the
 * daemon's own Mission Inbox, so the Station's PC-only check runs on the card the watch really made.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-build-watch-phone-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

interface HttpRes {
  status: number;
  json: Record<string, unknown>;
}

function httpsCall(
  port: number,
  method: "GET" | "POST",
  path: string,
  options: { token?: string; session?: string; body?: unknown } = {},
): Promise<HttpRes> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        rejectUnauthorized: false,
        headers: {
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
          ...(payload !== undefined
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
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
            // a non-JSON reply leaves json empty
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeDaemon(root: string): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "build-watch-phone-test-passphrase",
    buildWatchOverrides: {
      graceMs: 50,
      tickMs: 60_000,
      pollIntervalMs: 40,
      ubtLogPaths: [join(root, "ubt", "Log.txt")],
    },
  });
  cleanups.push(() => daemon.stop());
  return daemon;
}

async function makeProject(root: string, name: string): Promise<CommitmentSubject> {
  const projectDir = join(root, "Unreal Projects", name);
  const logsDir = join(projectDir, "Saved", "Logs");
  await mkdir(logsDir, { recursive: true });
  const projectPath = join(projectDir, `${name}.uproject`);
  await writeFile(projectPath, "{}\n");
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  return { projectName: name, projectPath, projectDir, logsDir };
}

/** A failed build whose error is worded so the Station would keep the card to the PC. */
function failedBuild(projectDir: string): string {
  const prefix = "[2026.12.11-09.00.10:000][  0]LogLiveCoding: Display: ";
  return [
    `${prefix}Starting Live Coding compile.`,
    `${prefix}${projectDir}/Source/Orbit/Foo.cpp:12:5: error: signing key missing`,
    `${prefix}Live coding failed`,
    "",
  ].join("\n");
}

function inboxOf(daemon: AstraDaemon): MissionInboxStore {
  const inbox = daemon.getMissionInbox();
  if (!inbox) throw new Error("expected the mission inbox");
  return inbox;
}

async function listWatches(daemon: AstraDaemon): Promise<WatchSummary[]> {
  const res = (await daemon.invokeRpc("watches.list")) as { ok: boolean; watches: WatchSummary[] };
  return res.watches;
}

/** A watch that has failed, with its decision card up, and a signed-in phone ready to answer it. */
async function failedWatchWithPhone() {
  const root = await tempDir();
  const daemon = makeDaemon(root);
  await daemon.start();
  const initiative = daemon.getInitiative();
  if (!initiative) throw new Error("expected the initiative");
  vi.spyOn(initiative, "raise").mockReturnValue(true);
  const subject = await makeProject(root, "Orbit");
  const started = await daemon.getBuildWatch()?.watch({ subject });
  if (!started?.ok) throw new Error("expected the watch to start");
  const id = started.commitment.id;
  const taskId = `watch:${id}`;

  const log = join(subject.logsDir, "Orbit.log");
  await writeFile(log, failedBuild(subject.projectDir));
  const now = new Date();
  await utimes(log, now, now);
  await vi.waitFor(
    async () => {
      await new Promise((r) => setTimeout(r, 120));
      await daemon.getBuildWatch()?.tick();
      const item = inboxOf(daemon)
        .snapshot()
        .items.find((t) => t.taskId === taskId);
      expect(item?.nextDecision).toBeTruthy();
    },
    { timeout: 5_000, interval: 50 },
  );
  const inbox = inboxOf(daemon);
  const decision = inbox.snapshot().items.find((t) => t.taskId === taskId)?.nextDecision;
  if (!decision) throw new Error("expected the decision card");

  const stationDir = await tempDir();
  const station = new Station({
    dir: stationDir,
    port: 0,
    onSay: () => true,
    onStop: () => undefined,
    passwordCost: 1 << 14,
    mdns: false,
    localAddresses: () => ["127.0.0.1"],
    makeCertificate: async (certDir, addrs) => {
      await writeSelfSignedCertFiles(join(certDir, "key.pem"), join(certDir, "cert.pem"), {
        commonName: "Astra Navi station",
        ipAddresses: [...new Set([...addrs, "127.0.0.1"])],
        days: 30,
      });
    },
    missionInbox: {
      snapshot: () => inbox.snapshot(),
      whereWereWe: (t) => inbox.whereWereWe(t),
      act: (req, device) => inbox.act(req, { source: "phone", deviceName: device.name }),
    },
  });
  await station.start();
  cleanups.push(() => station.stop());
  await station.setAccount("captain", "correct horse battery");
  const { code } = station.beginPairing();
  const paired = await httpsCall(station.port, "POST", "/pair", {
    body: { code, name: "Pixel" },
  });
  const token = String(paired.json["token"]);
  const signed = await httpsCall(station.port, "POST", "/sign-in", {
    token,
    body: { username: "captain", password: "correct horse battery" },
  });
  expect(signed.status).toBe(200);
  const session = String(signed.json["session"]);

  const answer = (body: Record<string, unknown>) =>
    httpsCall(station.port, "POST", "/api/mission/inbox/act", {
      token,
      session,
      body: { action: "decide", taskId, decisionId: decision.id, ...body },
    });
  return { daemon, id, taskId, decision, answer };
}

describe("the phone answers the watch's decision card", () => {
  it("shows a card with no PC-only words, though the error names a signing key", async () => {
    const { decision } = await failedWatchWithPhone();
    expect(decision.prompt).toMatch(/is failing/);
    expect(decision.prompt).not.toMatch(/key|signing/i);
  });

  it("Stop on the phone ends the watch", async () => {
    const { daemon, id, taskId, answer } = await failedWatchWithPhone();
    const res = await answer({ allow: false, option: "Stop" });
    expect(res.status).toBe(200);
    const [watch] = await listWatches(daemon);
    expect(watch).toMatchObject({ id, status: "ended" });
    // The item reads "stopped" only for a watch the ledger ended as "cancelled".
    const item = inboxOf(daemon)
      .snapshot()
      .items.find((t) => t.taskId === taskId);
    expect(item).toMatchObject({ status: "stopped", nextDecision: null });
  });

  it("Got it on the phone keeps watching", async () => {
    const { daemon, id, answer } = await failedWatchWithPhone();
    const res = await answer({ allow: true, option: "Got it" });
    expect(res.status).toBe(200);
    const [watch] = await listWatches(daemon);
    expect(watch?.id).toBe(id);
    expect(watch?.status).not.toBe("ended");
  });
});
