import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StepQuestion } from "../src/core/missionPlan.ts";
import type { Station } from "../src/core/station.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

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
  daemon: AstraDaemon;
  station: Station;
  port: number;
  token: string;
  session: string;
}

/** Boots the daemon, opens the Station its Reach builds, and pairs and signs in one phone. */
async function daemonStation(): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-daemon-station-"));
  tempDirs.push(dir);
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "station-daemon-phone-test",
  });
  daemons.push(daemon);
  await daemon.start();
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
  return { daemon, station, port, token, session };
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

    for (const command of ["status", "ping", "mission_stop", "sync_memory", "wake_node"]) {
      const res = await call(port, "/api/command", {
        method: "POST",
        token,
        session,
        body: { command, args: {} },
      });
      expect(res.status, command).toBe(501);
    }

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

      // Whatever a client sends as an "approvalToken", the gate is the signed-in session.
      const answered = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: {
          id: card.id,
          allow: true,
          approvalToken: { tokenId: "x", signature: "not-checked-by-anything" },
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
      // and an answer sent for it anyway is refused: it stays open for the PC.
      expect(desk.cards()).toHaveLength(0);
      const keyring = desk.allCards()[0];
      if (!keyring) throw new Error("Expected the sensitive step's question to be open");
      const fromPhone = await call(port, "/approve", {
        method: "POST",
        token,
        session,
        body: { id: keyring.id, allow: true },
      });
      expect(fromPhone.status).toBe(409);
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
