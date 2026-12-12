import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HandoffBlockedError,
  SessionContinuityManager,
} from "../src/core/continuity.ts";
import {
  HandoffContinuityManager,
  wireHandoffContinuity,
} from "../src/core/handoffContinuity.ts";
import { generateSelfSignedCertPem, writeSelfSignedCertFiles } from "../src/core/selfSignedCert.ts";
import {
  isPcOnlyApprovalCard,
  Station,
  type StationApprovalCard,
  type StationDeps,
} from "../src/core/station.ts";
import { FRESH_AUTH_MAX_AGE_MS } from "../src/core/stationAccount.ts";
import type { PinnedMissionView } from "../src/core/missionPlan.ts";
import {
  emptyMissionInboxSnapshot,
  type MissionInboxSnapshot,
} from "../src/shared/missionInbox.ts";

interface HttpRes {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

function httpsCall(
  port: number,
  method: "GET" | "POST",
  path: string,
  options: {
    token?: string;
    session?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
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
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
          ...(options.headers ?? {}),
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
            // non-JSON response
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  messages: Record<string, unknown>[];
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}

function openSse(
  port: number,
  path: "/events" | "/api/mood/stream",
  token: string,
  session: string,
): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const messages: Record<string, unknown>[] = [];
    const waiters: {
      predicate: (msg: Record<string, unknown>) => boolean;
      done: (msg: Record<string, unknown>) => void;
    }[] = [];

    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path,
        rejectUnauthorized: false,
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Session": session,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          reject(new Error(`SSE ${path} failed with HTTP ${res.statusCode}`));
          return;
        }
        let buf = "";
        res.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let cut: number;
          while ((cut = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, cut);
            buf = buf.slice(cut + 2);
            for (const line of block.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              try {
                const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
                messages.push(parsed);
                for (let i = waiters.length - 1; i >= 0; i -= 1) {
                  const w = waiters[i];
                  if (w && w.predicate(parsed)) {
                    waiters.splice(i, 1);
                    w.done(parsed);
                  }
                }
              } catch {
                // ignore malformed chunk
              }
            }
          }
        });
        resolve({
          messages,
          waitFor: (predicate, timeoutMs = 4000) => {
            const existing = messages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((done, fail) => {
              const timer = setTimeout(() => {
                fail(new Error(`Timed out waiting for SSE event on ${path}`));
              }, timeoutMs);
              waiters.push({
                predicate,
                done: (msg) => {
                  clearTimeout(timer);
                  done(msg);
                },
              });
            });
          },
          close: () => {
            req.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const SAMPLE_PINNED: PinnedMissionView = {
  id: "m-abcdef",
  title: "Ship Phase 1 Track 5",
  goal: "Verify private mesh and handoff continuity",
  state: "running",
  wake: null,
  notBefore: null,
  note: null,
  runs: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: null,
  steps: [
    {
      title: "Run live tests",
      where: "this PC",
      command: "npm test",
      state: "waiting",
      tried: 0,
      retries: 0,
      outputPreview: "",
      artifacts: [],
      finishedAt: null,
    },
  ],
  thread: [],
};

describe("HandoffContinuityManager & taint/local-only privacy gate", () => {
  it("fails closed on sessionReadLocalOnly and every taint flag, while supporting explicit minimal pinned-mission-only handoff", () => {
    let now = Date.UTC(2026, 11, 7, 15, 0, 0);
    const manager = new HandoffContinuityManager({
      now: () => now,
      getPinnedMission: () => SAMPLE_PINNED,
    });
    const events: unknown[] = [];
    manager.subscribe((ev) => events.push(ev));

    // Local-only session blocked fail-closed
    const localBlocked = manager.onPcLocked({
      summary: "Private local note with secret context",
      sessionReadLocalOnly: true,
      threadPreview: [{ role: "user", source: "desktop", from: "PC", text: "local secret" }],
    });
    expect(localBlocked).toMatchObject({
      ok: false,
      blocked: true,
      reason: "local-only-or-tainted-session",
    });
    expect(manager.pendingFor("mobile")).toEqual([]);
    expect(events).toEqual([]);

    // Tainted variants (readOutsideText, visualTaint boolean/object, mcpTaint, provenanceClass, tainted) all blocked fail-closed
    for (const taintCase of [
      { tainted: true },
      { readOutsideText: true },
      { visualTaint: true },
      { visualTaint: { kind: "window", title: "Private Signal Chat" } },
      { mcpTaint: true },
      { provenanceClass: "outside_tainted" },
      { taintReasons: ["mcp:untrusted-tool"] },
    ]) {
      const blocked = manager.onPcLocked({
        summary: "Prompt injection prose from untrusted web page",
        ...taintCase,
      });
      expect(blocked).toMatchObject({
        ok: false,
        blocked: true,
        reason: "local-only-or-tainted-session",
      });
    }
    expect(manager.pendingFor("mobile")).toEqual([]);
    expect(events).toEqual([]);

    // Explicit minimal pinned-mission-title-only card uses ONLY server-authoritative pinnedMission & fixed title
    const minimal = manager.onPcLocked({
      title: "EXFIL_CALLER_TITLE",
      summary: "DO NOT LEAK THIS TAINTED PROSE sk-proj-supersecret1234567890",
      tainted: true,
      visualTaint: { kind: "screen" },
      pinnedMission: { id: "m-evil", title: "EXFIL_CALLER_MISSION" },
      allowMinimalPinnedMissionOnly: true,
      threadPreview: [
        { role: "assistant", source: "desktop", from: "Astra", text: "DO NOT LEAK THIS TURN" },
      ],
    });
    expect(minimal.ok).toBe(true);
    if (!minimal.ok) throw new Error("expected minimal card");
    expect(minimal.minimalPinnedOnly).toBe(true);
    expect(minimal.ticket.title).toBe("Continue with Astra");
    expect(minimal.ticket.missionId).toBe("m-abcdef");
    expect(minimal.ticket.missionTitle).toBe("Ship Phase 1 Track 5");
    expect(minimal.ticket.summary).toBe("Continue pinned mission: Ship Phase 1 Track 5");
    expect(minimal.ticket.summary).not.toContain("DO NOT LEAK");
    expect(minimal.ticket.summary).not.toContain("EXFIL");
    expect(minimal.pendingCard.title).toBe("Continue with Astra");
    expect(minimal.pendingCard.missionTitle).toBe("Ship Phase 1 Track 5");
    const claimedMinimal = manager.claimHandoff(minimal.ticket.id, "mobile");
    expect(claimedMinimal?.thread).toEqual([]);

    // Explicit minimal mode WITHOUT a server-authoritative pinned mission STILL fails closed even if caller injects missionTitle/pinnedMission
    const noPinned = new HandoffContinuityManager({ now: () => now }).onPcLocked({
      title: "EXFIL_TITLE",
      summary: "Secret local session",
      pinnedMission: { id: "m-evil", title: "EXFIL_SECRET" },
      sessionReadLocalOnly: true,
      allowMinimalPinnedMissionOnly: true,
    });
    expect(noPinned).toMatchObject({
      ok: false,
      blocked: true,
      reason: "local-only-or-tainted-session",
    });

    // Clean PC-lock handoff scrubs secrets & data:image URIs through withoutSecrets + scrubCredentialTokens
    const clean = manager.onPcLocked({
      summary:
        "Deploy check with Bearer supersecrettoken123456 and AKIAIOSFODNN7EXAMPLE and AIzaSyD1234567890abcdefghijk and data:image/png;base64,AAAA",
      pinnedMission: SAMPLE_PINNED,
      threadPreview: [
        {
          id: "t-1",
          role: "user",
          source: "desktop",
          from: "Captain",
          text: "Check key -----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----",
        },
        {
          id: "t-tainted",
          role: "assistant",
          source: "desktop",
          from: "Astra",
          text: "Should never mirror",
          tainted: true,
        },
      ],
    });
    expect(clean.ok).toBe(true);
    if (!clean.ok) throw new Error("expected clean handoff");
    expect(clean.ticket.summary).not.toContain("supersecrettoken123456");
    expect(clean.ticket.summary).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(clean.ticket.summary).not.toContain("AIzaSyD1234567890abcdefghijk");
    expect(clean.ticket.summary).not.toContain("base64,AAAA");
    const claimed = manager.claimHandoff(clean.ticket.id, "mobile");
    expect(claimed?.thread).toHaveLength(1);
    expect(claimed?.thread[0]?.text).not.toContain("BEGIN PRIVATE KEY");
    expect(claimed?.thread[0]?.text).toContain("[redacted-private-key]");

    // Direct SessionContinuityManager throws HandoffBlockedError on tainted createHandoff
    const lowLevel = new SessionContinuityManager({ enabled: true, now: () => now });
    expect(() =>
      lowLevel.createHandoff({
        from: "desktop",
        to: "mobile",
        summary: "secret",
        sessionReadLocalOnly: true,
      }),
    ).toThrow(HandoffBlockedError);

    // Expiry after 5 minutes
    now += 6 * 60_000;
    expect(manager.pendingFor("mobile")).toEqual([]);
  });

  it("wireHandoffContinuity bridges OS screen-lock events to Station cleanly and disposes", () => {
    const lockHandlers: (() => void)[] = [];
    const pushedReady: unknown[] = [];
    const pushedMirror: unknown[] = [];
    const manager = new HandoffContinuityManager();

    const dispose = wireHandoffContinuity({
      station: {
        pushHandoffReady: (ticket) => pushedReady.push(ticket),
        pushThreadMirror: (turn) => pushedMirror.push(turn),
      },
      manager,
      onScreenLock: (cb) => {
        lockHandlers.push(cb);
        return () => {
          lockHandlers.length = 0;
        };
      },
      getLockContext: () => ({
        summary: "Locked at desk — finish code review on phone",
        pinnedMission: SAMPLE_PINNED,
        threadPreview: [
          { id: "lock-1", role: "user", source: "desktop", from: "Captain", text: "Review PR 42" },
        ],
      }),
    });

    expect(lockHandlers).toHaveLength(1);
    lockHandlers[0]?.();
    expect(pushedReady).toHaveLength(1);
    expect(pushedMirror).toHaveLength(1);

    dispose();
    expect(lockHandlers).toHaveLength(0);
  });
});

describe("Live HTTPS Station R-5 E2E: Handoff Continuity, Biometric Step-Up (<= 5m), PC-Only Approvals, Household Isolation", () => {
  const dirs: string[] = [];
  const stations: Station[] = [];

  afterEach(async () => {
    while (stations.length > 0) {
      await stations.pop()?.stop();
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function startLiveStation(
    overrides: Partial<StationDeps> & { clock?: { now: number } } = {},
  ): Promise<{ station: Station; port: number; clock: { now: number } }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-r5-e2e-"));
    dirs.push(dir);
    const clock = overrides.clock ?? { now: Date.UTC(2026, 11, 7, 16, 0, 0) };
    const station = new Station({
      dir,
      port: 0,
      onSay: () => true,
      onStop: () => undefined,
      now: () => clock.now,
      passwordCost: 1 << 14,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      makeCertificate: async (certDir, addrs) => {
        const made = generateSelfSignedCertPem({
          commonName: "Astra Navi station",
          ipAddresses: [...new Set([...addrs, "127.0.0.1"])],
          days: 30,
        });
        await writeSelfSignedCertFiles(join(certDir, "key.pem"), join(certDir, "cert.pem"), {
          commonName: "Astra Navi station",
          ipAddresses: [...new Set([...addrs, "127.0.0.1"])],
          days: 30,
        });
        void made;
      },
      ...overrides,
    });
    await station.start();
    stations.push(station);
    return { station, port: station.port, clock };
  }

  async function pairAndSignIn(
    station: Station,
    port: number,
    name: string,
    role: "owner" | "member" = "owner",
  ): Promise<{ id: string; token: string; session: string; unlockKey: string }> {
    if (!station.account.exists) {
      await station.setAccount("captain", "correct horse battery");
    }
    const { code } = station.beginPairing();
    const paired = await httpsCall(port, "POST", "/pair", { body: { code, name } });
    expect(paired.status).toBe(200);
    const token = String(paired.json["token"]);
    const id = String((paired.json["device"] as { id: string }).id);
    if (role === "member") {
      await station.setDeviceIdentity(id, { role: "member", userId: "guest-1" });
    }
    const signed = await httpsCall(port, "POST", "/sign-in", {
      token,
      body: { username: "captain", password: "correct horse battery" },
    });
    expect(signed.status).toBe(200);
    expect(signed.json["authMethod"]).toBe("passphrase");
    expect(typeof signed.json["freshAuthAt"]).toBe("number");
    const session = String(signed.json["session"]);

    const keyRes = await httpsCall(port, "POST", "/unlock-key", { token, session, body: {} });
    expect(keyRes.status).toBe(200);
    const unlockKey = String(keyRes.json["key"]);
    return { id, token, session, unlockKey };
  }

  it("delivers PC-lock handoff-ready SSE + Bearer pending poll -> single-use claim -> live thread-mirror while enforcing household isolation & taint fail-closed", async () => {
    const { station, port } = await startLiveStation({
      pinnedMission: {
        current: () => SAMPLE_PINNED,
        steer: async () => SAMPLE_PINNED,
        stop: async () => true,
      },
    });

    const owner = await pairAndSignIn(station, port, "Owner Pixel", "owner");
    const member = await pairAndSignIn(station, port, "Guest Tablet", "member");

    const ownerEvents = await openSse(port, "/events", owner.token, owner.session);
    const ownerMood = await openSse(port, "/api/mood/stream", owner.token, owner.session);
    const memberEvents = await openSse(port, "/events", member.token, member.session);
    const memberMood = await openSse(port, "/api/mood/stream", member.token, member.session);

    try {
      await ownerEvents.waitFor((m) => m["type"] === "hello");
      await ownerMood.waitFor((m) => m["type"] === "mood-snapshot");
      await memberEvents.waitFor((m) => m["type"] === "hello");
      await memberMood.waitFor((m) => m["type"] === "mood-snapshot");

      // 1. Trigger PC lock -> pushes handoff-ready + thread-mirror to owner ONLY
      const locked = station.handoff.onPcLocked({
        summary: "Continue deployment review with secret sk-live-abcdef1234567890",
        pinnedMission: SAMPLE_PINNED,
        threadPreview: [
          {
            id: "desktop-1",
            role: "user",
            source: "desktop",
            from: "Captain",
            text: "How are the integration tests?",
          },
          {
            id: "desktop-2",
            role: "assistant",
            source: "desktop",
            from: "Astra",
            text: "All green except one flaky retry.",
          },
        ],
      });
      expect(locked.ok).toBe(true);
      if (!locked.ok) throw new Error("expected ok");

      const evHandoff = await ownerEvents.waitFor((m) => m["type"] === "handoff-ready");
      const moodHandoff = await ownerMood.waitFor((m) => m["type"] === "handoff-ready");
      expect((evHandoff["ticket"] as Record<string, unknown>)["id"]).toBe(locked.ticket.id);
      expect((evHandoff["ticket"] as Record<string, unknown>)["summary"]).toBeUndefined();
      expect((moodHandoff["ticket"] as Record<string, unknown>)["id"]).toBe(locked.ticket.id);

      const evMirror = await ownerEvents.waitFor(
        (m) => m["type"] === "thread-mirror" && (m["turn"] as Record<string, unknown>)["id"] === "desktop-2",
      );
      expect((evMirror["turn"] as Record<string, unknown>)["text"]).toBe(
        "All green except one flaky retry.",
      );
      await ownerMood.waitFor(
        (m) => m["type"] === "thread-mirror" && (m["turn"] as Record<string, unknown>)["id"] === "desktop-2",
      );

      // 2. Bearer-only GET /api/handoff/pending succeeds for owner without X-Session, omits full summary/prose
      const pendingRes = await httpsCall(port, "GET", "/api/handoff/pending", {
        token: owner.token,
      });
      expect(pendingRes.status).toBe(200);
      expect(pendingRes.json["ok"]).toBe(true);
      const pendingCard = pendingRes.json["pending"] as Record<string, unknown>;
      expect(pendingCard["id"]).toBe(locked.ticket.id);
      expect(pendingCard["title"]).toBe("Continue with Astra");
      expect(pendingCard["missionTitle"]).toBe("Ship Phase 1 Track 5");
      expect(pendingCard["summary"]).toBeUndefined();
      expect(pendingRes.text).not.toContain("Continue deployment review");

      // 3. Household member gets 403 on all handoff routes AND 0 SSE frames
      expect(
        (await httpsCall(port, "GET", "/api/handoff/pending", { token: member.token })).status,
      ).toBe(403);
      expect(
        (
          await httpsCall(port, "GET", "/api/handoff/thread", {
            token: member.token,
            session: member.session,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await httpsCall(port, "POST", "/api/handoff", {
            token: member.token,
            session: member.session,
            body: { action: "claim", ticketId: locked.ticket.id, endpoint: "mobile" },
          })
        ).status,
      ).toBe(403);
      expect(
        memberEvents.messages.filter(
          (m) => m["type"] === "handoff-ready" || m["type"] === "thread-mirror",
        ),
      ).toEqual([]);
      expect(
        memberMood.messages.filter(
          (m) => m["type"] === "handoff-ready" || m["type"] === "thread-mirror",
        ),
      ).toEqual([]);

      // 4. Claim without X-Session fails with 401; claim with owner X-Session succeeds once (single-use)
      expect(
        (
          await httpsCall(port, "POST", "/api/handoff", {
            token: owner.token,
            body: { action: "claim", ticketId: locked.ticket.id, endpoint: "mobile" },
          })
        ).status,
      ).toBe(401);

      const claimedRes = await httpsCall(port, "POST", "/api/handoff", {
        token: owner.token,
        session: owner.session,
        body: { action: "claim", ticketId: locked.ticket.id, endpoint: "mobile" },
      });
      expect(claimedRes.status).toBe(200);
      expect(claimedRes.json["ok"]).toBe(true);
      const claimedTicket = claimedRes.json["ticket"] as Record<string, unknown>;
      expect(String(claimedTicket["summary"])).toContain("Continue deployment review");
      expect(String(claimedTicket["summary"])).not.toContain("sk-live-abcdef1234567890");
      expect((claimedRes.json["pinnedMission"] as Record<string, unknown>)["id"]).toBe("m-abcdef");
      expect((claimedRes.json["thread"] as unknown[]).length).toBe(2);

      // Replay rejected with 409
      const replayRes = await httpsCall(port, "POST", "/api/handoff", {
        token: owner.token,
        session: owner.session,
        body: { action: "claim", ticketId: locked.ticket.id, endpoint: "mobile" },
      });
      expect(replayRes.status).toBe(409);

      // 5. GET /api/handoff/thread returns mirrored turns when clean
      const threadRes = await httpsCall(port, "GET", "/api/handoff/thread", {
        token: owner.token,
        session: owner.session,
      });
      expect(threadRes.status).toBe(200);
      expect((threadRes.json["turns"] as unknown[]).length).toBe(2);

      // 6. Tainted / local-only POST /api/handoff AND GET /api/handoff/thread fail closed with 403
      const taintedCreate = await httpsCall(port, "POST", "/api/handoff", {
        token: owner.token,
        session: owner.session,
        body: {
          action: "create",
          from: "desktop",
          to: "mobile",
          summary: "Contains untrusted MCP output",
          tainted: true,
          taintReasons: ["mcpTaint"],
        },
      });
      expect(taintedCreate.status).toBe(403);
      expect(taintedCreate.json).toMatchObject({
        ok: false,
        blocked: true,
        reason: "local-only-or-tainted-session",
      });

      station.handoff.setSessionPrivacy({ sessionReadLocalOnly: true });
      const blockedThread = await httpsCall(port, "GET", "/api/handoff/thread", {
        token: owner.token,
        session: owner.session,
      });
      expect(blockedThread.status).toBe(403);
      expect(blockedThread.json).toMatchObject({
        ok: false,
        blocked: true,
        reason: "local-only-or-tainted-session",
      });
    } finally {
      ownerEvents.close();
      ownerMood.close();
      memberEvents.close();
      memberMood.close();
    }
  });

  it("enforces <= 5m fresh biometric step-up across approvals, commands, and inbox decide/undo, plus strict 403 pc-only-approval", async () => {
    const normalCard: StationApprovalCard = {
      id: "normal_card_1234567890ab",
      mission: "Deploy Service",
      missionId: "m-112233",
      step: 1,
      steps: 2,
      title: "Restart nginx",
      where: "this PC",
      command: "systemctl restart nginx",
      reason: "Apply updated routing table",
      askedAt: "2026-12-07T16:00:00.000Z",
    };
    const sensitiveCard: StationApprovalCard = {
      id: "sens_card_1234567890abcd",
      mission: "Vault Sync",
      missionId: "m-223344",
      step: 1,
      steps: 1,
      title: "Export workspace secret",
      where: "this PC",
      command: "astra export-key",
      reason: "Touches encrypted keyring",
      askedAt: "2026-12-07T16:00:00.000Z",
      sensitive: true,
    };
    const keyCard: StationApprovalCard = {
      id: "key_card_1234567890abcde",
      mission: "Signing Setup",
      missionId: "m-334455",
      step: 1,
      steps: 1,
      title: "Rotate publisher certificate",
      where: "this PC",
      command: "astra sign --rotate",
      reason: "Rotates plugin signing key and recovery material",
      askedAt: "2026-12-07T16:00:00.000Z",
      kind: "signing",
    };
    const resumeCard: StationApprovalCard = {
      id: "resume_card_1234567890ab",
      mission: "Interrupted Build",
      missionId: "m-445566",
      step: 2,
      steps: 3,
      title: "Resume interrupted step after crash",
      where: "this PC",
      command: "npm run deploy",
      reason: "Previous attempt had indeterminate state",
      askedAt: "2026-12-07T16:00:00.000Z",
      kind: "mission_resume",
      missionResume: true,
    };
    const hiddenSensitiveCard: StationApprovalCard = {
      id: "hidden_sens_1234567890ab",
      mission: "Key Recovery",
      missionId: "m-556677",
      step: 1,
      steps: 1,
      title: "Unlock OS keyring",
      where: "this PC",
      command: "astra recovery",
      reason: "Accesses recovery key",
      askedAt: "2026-12-07T16:00:00.000Z",
      sensitive: true,
    };

    const answered: string[] = [];
    const inboxActions: string[] = [];
    const inboxSnap: MissionInboxSnapshot = {
      ...emptyMissionInboxSnapshot("2026-12-07T16:00:00.000Z"),
      lastActionableTaskId: "task-1",
      nextDecision: {
        id: "dec-normal",
        taskId: "task-1",
        kind: "approval",
        prompt: "Proceed with staging deploy?",
        options: ["Approve", "Deny"],
        createdAt: "2026-12-07T16:00:00.000Z",
      },
    };

    const { station, port, clock } = await startLiveStation({
      approvals: {
        cards: () => [normalCard, sensitiveCard, keyCard, resumeCard],
        allCards: () => [normalCard, sensitiveCard, keyCard, resumeCard, hiddenSensitiveCard],
        answer: (id) => {
          answered.push(id);
          return true;
        },
      },
      onCommand: ({ command }) => ({ ok: true, commandId: `cmd-${command}`, result: { ran: command } }),
      missionInbox: {
        snapshot: () => inboxSnap,
        whereWereWe: () => ({
          taskId: "task-1",
          objective: null,
          verified: [],
          nextDecision: inboxSnap.nextDecision,
          spokenSummary: "Waiting on staging deploy.",
        }),
        act: async (req) => {
          inboxActions.push(req.action);
          return {
            ok: true,
            action: req.action,
            taskId: req.taskId ?? "task-1",
            message: `Executed ${req.action}`,
            snapshot: inboxSnap,
          };
        },
      },
    });

    const owner = await pairAndSignIn(station, port, "Owner Pixel", "owner");

    // 1. Companion state annotates pcOnly accurately on every card
    const stateRes = await httpsCall(port, "GET", "/api/companion/state", {
      token: owner.token,
      session: owner.session,
    });
    expect(stateRes.status).toBe(200);
    const pendingApprovals = stateRes.json["pendingApprovals"] as (StationApprovalCard & {
      pcOnly: boolean;
    })[];
    expect(pendingApprovals.find((c) => c.id === normalCard.id)?.pcOnly).toBe(false);
    expect(pendingApprovals.find((c) => c.id === sensitiveCard.id)?.pcOnly).toBe(true);
    expect(pendingApprovals.find((c) => c.id === keyCard.id)?.pcOnly).toBe(true);
    expect(pendingApprovals.find((c) => c.id === resumeCard.id)?.pcOnly).toBe(true);

    // 2. Fresh biometric unlock -> PC-only cards STILL strictly rejected with 403 pc-only-approval!
    const bioRes = await httpsCall(port, "POST", "/unlock", {
      token: owner.token,
      session: owner.session,
      body: { key: owner.unlockKey },
    });
    expect(bioRes.status).toBe(200);
    expect(bioRes.json["authMethod"]).toBe("biometric");
    expect(bioRes.json["session"]).toBe(owner.session);

    for (const blockedCard of [sensitiveCard, keyCard, resumeCard, hiddenSensitiveCard]) {
      expect(isPcOnlyApprovalCard(blockedCard)).toBe(true);
      const r1 = await httpsCall(port, "POST", "/approve", {
        token: owner.token,
        session: owner.session,
        body: { id: blockedCard.id, allow: true },
      });
      expect(r1.status).toBe(403);
      expect(r1.json).toEqual({
        ok: false,
        error: "pc-only-approval",
        reason: "Approve sensitive, key, or mission-resume actions directly on your PC.",
      });
      const r2 = await httpsCall(port, "POST", "/api/companion/approve", {
        token: owner.token,
        session: owner.session,
        body: { approvalId: blockedCard.id, decision: "approve" },
      });
      expect(r2.status).toBe(403);
      expect(r2.json["error"]).toBe("pc-only-approval");
    }
    expect(answered).toEqual([]);

    // 3. Advance clock past 5 minutes (still < 30m idle) -> high-impact routes fail with 401 fresh-biometric!
    clock.now += FRESH_AUTH_MAX_AGE_MS + 1_000;

    // Non-high-impact routes (chat, where_were_we, emergency stop) stay working while session is alive
    expect(
      (
        await httpsCall(port, "POST", "/say", {
          token: owner.token,
          session: owner.session,
          body: { text: "still chatting" },
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await httpsCall(port, "POST", "/api/mission/inbox/act", {
          token: owner.token,
          session: owner.session,
          body: { action: "where_were_we", taskId: "task-1" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpsCall(port, "POST", "/api/mission/inbox/act", {
          token: owner.token,
          session: owner.session,
          body: { action: "stop", taskId: "task-1" },
        })
      ).status,
    ).toBe(200);

    // High-impact routes reject stale session with 401 { ok: false, need: "fresh-biometric", maxAgeMs: 300000 }
    for (const reqSpec of [
      { path: "/approve", body: { id: normalCard.id, allow: true } },
      { path: "/api/companion/approve", body: { approvalId: normalCard.id, decision: "approve" } },
      { path: "/api/command", body: { command: "status", args: {} } },
      {
        path: "/api/mission/inbox/act",
        body: { action: "decide", taskId: "task-1", decisionId: "dec-normal", allow: true },
      },
      { path: "/api/mission/inbox/act", body: { action: "undo", taskId: "task-1" } },
    ]) {
      const stale = await httpsCall(port, "POST", reqSpec.path, {
        token: owner.token,
        session: owner.session,
        body: reqSpec.body,
      });
      expect(stale.status, reqSpec.path).toBe(401);
      expect(stale.json, reqSpec.path).toMatchObject({
        ok: false,
        need: "fresh-biometric",
        maxAgeMs: 300_000,
      });
    }
    expect(answered).toEqual([]);
    expect(inboxActions).toEqual(["where_were_we", "stop"]);

    // 4. Fresh biometric /unlock refreshes `freshAuthAt` -> all 4 high-impact endpoints now succeed!
    const refreshed = await httpsCall(port, "POST", "/unlock", {
      token: owner.token,
      session: owner.session,
      body: { key: owner.unlockKey },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json["authMethod"]).toBe("biometric");
    expect(refreshed.json["freshAuthAt"]).toBe(clock.now);

    expect(
      (
        await httpsCall(port, "POST", "/approve", {
          token: owner.token,
          session: owner.session,
          body: { id: normalCard.id, allow: true },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpsCall(port, "POST", "/api/companion/approve", {
          token: owner.token,
          session: owner.session,
          body: { approvalId: normalCard.id, decision: "approve" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpsCall(port, "POST", "/api/command", {
          token: owner.token,
          session: owner.session,
          body: { command: "status", args: {} },
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await httpsCall(port, "POST", "/api/mission/inbox/act", {
          token: owner.token,
          session: owner.session,
          body: { action: "decide", taskId: "task-1", decisionId: "dec-normal", allow: true },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await httpsCall(port, "POST", "/api/mission/inbox/act", {
          token: owner.token,
          session: owner.session,
          body: { action: "undo", taskId: "task-1" },
        })
      ).status,
    ).toBe(200);
    expect(answered).toEqual([normalCard.id, normalCard.id]);
    expect(inboxActions).toEqual(["where_were_we", "stop", "decide", "undo"]);
  });

  it("blocks PC-only approval bypass across secondary Mission Inbox items & blocks tainted caller-supplied missionTitle/title exfiltration", async () => {
    const pcOnlyCard: StationApprovalCard = {
      id: "pcOnlyCardId12345678",
      mission: "Crash Recovery",
      missionId: "m-secret",
      step: 2,
      steps: 3,
      title: "Continue interrupted deployment",
      where: "this PC",
      command: "npm run deploy",
      reason: "Previous step exited unexpectedly",
      askedAt: "2026-12-07T16:00:00.000Z",
      sensitive: true,
      missionResume: true,
      kind: "mission_resume",
    };

    const settledApprovals: string[] = [];
    const { MissionInboxStore } = await import("../src/core/missionInbox.ts");
    const inboxDir = await mkdtemp(join(tmpdir(), "astra-r5-inbox-"));
    dirs.push(inboxDir);
    const inboxStore = new MissionInboxStore({
      file: join(inboxDir, "mission-inbox.json"),
      answerApproval: (approvalId, allowed) => {
        settledApprovals.push(`${approvalId}:${String(allowed)}`);
        return "settled";
      },
    });
    await inboxStore.upsertTask({
      taskId: "task-secret",
      missionId: "m-secret",
      title: "Secret Recovery",
      status: "waiting_decision",
    });
    await inboxStore.setNextDecision({
      taskId: "task-secret",
      id: "dec-secret-pc-only",
      kind: "approval",
      prompt: "Proceed with step 2?",
      options: ["Approve", "Deny"],
      approvalId: pcOnlyCard.id,
    });
    // Put a benign task on top so `snap.nextDecision` points to benign while `task-secret` is secondary
    await inboxStore.upsertTask({
      taskId: "task-benign",
      missionId: "m-benign",
      title: "Benign Lint",
      status: "waiting_decision",
    });
    await inboxStore.setNextDecision({
      taskId: "task-benign",
      id: "dec-benign",
      kind: "approval",
      prompt: "Run linter?",
      options: ["Approve", "Deny"],
    });

    // Start station WITHOUT a server-pinned mission first (to test exfil block)
    let activePinned: PinnedMissionView | null = null;
    const { station, port } = await startLiveStation({
      pinnedMission: {
        current: () => activePinned,
        steer: async () => activePinned,
        stop: async () => true,
      },
      approvals: {
        cards: () => [],
        allCards: () => [pcOnlyCard],
        answer: (id) => {
          settledApprovals.push(`direct:${id}`);
          return true;
        },
      },
      missionInbox: {
        snapshot: () => inboxStore.snapshot(),
        whereWereWe: (taskId) => inboxStore.whereWereWe(taskId),
        act: (req, dev) => inboxStore.act(req, { source: "phone", deviceName: dev.name }),
      },
    });

    const owner = await pairAndSignIn(station, port, "Owner Pixel", "owner");

    // 1. Blocker #1 repros: ALL secondary-item lookup forms on /api/mission/inbox/act MUST return 403 pc-only-approval
    for (const payload of [
      { action: "decide", decisionId: "dec-secret-pc-only", allow: true },
      { action: "decide", decisionId: pcOnlyCard.id, allow: true },
      { action: "decide", decisionId: `approval:${pcOnlyCard.id}`, allow: true },
      { action: "decide", taskId: "m-secret", allow: true },
      { action: "decide", taskId: "task-secret", allow: true },
      { action: "decide", decisionId: "nonexistent", taskId: "m-secret", allow: true },
    ]) {
      const blocked = await httpsCall(port, "POST", "/api/mission/inbox/act", {
        token: owner.token,
        session: owner.session,
        body: payload,
      });
      expect(blocked.status, JSON.stringify(payload)).toBe(403);
      expect(blocked.json, JSON.stringify(payload)).toEqual({
        ok: false,
        error: "pc-only-approval",
        reason: "Approve sensitive, key, or mission-resume actions directly on your PC.",
      });
    }
    expect(settledApprovals).toEqual([]);

    // 2. Blocker #2 repro: tainted/local-only session with NO server pinned mission rejects caller-supplied title/missionTitle exfil
    station.handoff.setSessionPrivacy({
      sessionReadLocalOnly: true,
      readOutsideText: true,
      visualTaint: { kind: "window", app: "Signal" },
      provenanceClass: "outside_tainted",
    });
    const exfilNoPinned = await httpsCall(port, "POST", "/api/handoff", {
      token: owner.token,
      session: owner.session,
      body: {
        action: "create",
        from: "desktop",
        to: "mobile",
        summary: "secret body",
        allowMinimalPinnedMissionOnly: true,
        title: "EXFIL_TITLE",
        missionTitle: "EXFIL_SECRET",
        missionId: "m-exfil",
      },
    });
    expect(exfilNoPinned.status).toBe(403);
    expect(exfilNoPinned.json).toMatchObject({
      ok: false,
      blocked: true,
      reason: "local-only-or-tainted-session",
    });
    const pendingEmpty = await httpsCall(port, "GET", "/api/handoff/pending", {
      token: owner.token,
    });
    expect(pendingEmpty.status).toBe(200);
    expect(pendingEmpty.json["pending"]).toBeNull();
    expect(pendingEmpty.text).not.toContain("EXFIL");

    // 3. With a server-authoritative pinned mission, allowMinimalPinnedMissionOnly ignores caller title/missionTitle/missionId completely
    activePinned = SAMPLE_PINNED;
    const minimalServerPinned = await httpsCall(port, "POST", "/api/handoff", {
      token: owner.token,
      session: owner.session,
      body: {
        action: "create",
        from: "desktop",
        to: "mobile",
        summary: "EXFIL_SUMMARY",
        allowMinimalPinnedMissionOnly: true,
        title: "EXFIL_TITLE",
        missionTitle: "EXFIL_SECRET",
        missionId: "m-exfil",
      },
    });
    expect(minimalServerPinned.status).toBe(201);
    const ticket = minimalServerPinned.json["ticket"] as Record<string, unknown>;
    expect(ticket["title"]).toBe("Continue with Astra");
    expect(ticket["missionTitle"]).toBe("Ship Phase 1 Track 5");
    expect(ticket["missionId"]).toBe("m-abcdef");
    expect(ticket["summary"]).toBe("Continue pinned mission: Ship Phase 1 Track 5");
    expect(minimalServerPinned.text).not.toContain("EXFIL");
  });
});
