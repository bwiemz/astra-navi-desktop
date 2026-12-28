import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HouseholdIsolationManager } from "../src/core/household.ts";
import {
  HybridRecoveryLimitError,
  isPcOnlyRecoveryProposal,
  MAX_HYBRID_RECOVERY_ATTEMPTS,
  MissionInboxStore,
  toHybridRecoverySummary,
} from "../src/core/missionInbox.ts";
import { annotateRecoveryProposal } from "../src/core/station/approvalsAndInbox.ts";
import { Station, type StationApprovalCard } from "../src/core/station.ts";
import { FRESH_AUTH_MAX_AGE_MS } from "../src/core/stationAccount.ts";
import type { HybridRecoveryProposal } from "../src/shared/missionInbox.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";
import { auditDataDir, textNeedles } from "./helpers/zpDataDir.ts";

interface HttpReply {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function httpsCall(
  port: number,
  method: string,
  path: string,
  options: { token?: string; session?: string; body?: unknown } = {},
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (options.token) headers["Authorization"] = `Bearer ${options.token}`;
    if (options.session) headers["X-Session"] = options.session;
    let payload: Buffer | null = null;
    if (options.body !== undefined) {
      payload = Buffer.from(JSON.stringify(options.body), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers,
        ...trustedOn(port),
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
            // non-JSON
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSse(
  port: number,
  path: string,
  token: string,
  session: string,
): {
  status: Promise<number>;
  messages: Record<string, unknown>[];
  waitFor(pred: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
} {
  const messages: Record<string, unknown>[] = [];
  const waiters: {
    pred: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
  }[] = [];
  let resolveStatus!: (s: number) => void;
  const status = new Promise<number>((r) => {
    resolveStatus = r;
  });

  const req = httpsRequest(
    {
      host: "127.0.0.1",
      port,
      method: "GET",
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Session": session,
        Accept: "text/event-stream",
      },
      ...trustedOn(port),
    },
    (res) => {
      resolveStatus(res.statusCode ?? 0);
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let cut: number;
        while ((cut = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              const msg = JSON.parse(line.slice(6)) as Record<string, unknown>;
              messages.push(msg);
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                const w = waiters[i];
                if (w && w.pred(msg)) {
                  waiters.splice(i, 1);
                  w.resolve(msg);
                }
              }
            } catch {
              // ignore partial frame
            }
          }
        }
      });
    },
  );
  req.on("error", () => undefined);
  req.end();

  return {
    status,
    messages,
    waitFor(pred, timeoutMs = 4000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const entry = { pred, resolve };
        waiters.push(entry);
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE frame on ${path}`));
        }, timeoutMs);
        const orig = entry.resolve;
        entry.resolve = (msg) => {
          clearTimeout(timer);
          orig(msg);
        };
      });
    },
    close() {
      req.destroy();
    },
  };
}

describe("Phase 2 Hybrid Mission Recovery Proposals (MissionInboxStore + Station API)", () => {
  it("enforces hard <= 2 recovery attempts cap fail-closed (max-recovery-attempts-exceeded) including across disk reload", async () => {
    const dir = await tempDir("astra-hybrid-rec-cap-");
    const inboxFile = join(dir, "mission-inbox.json");
    const inbox = new MissionInboxStore({ file: inboxFile });

    expect(MAX_HYBRID_RECOVERY_ATTEMPTS).toBe(2);

    // Attempt 1/2 succeeds
    const p1 = await inbox.proposeHybridRecovery({
      missionId: "m-build-01",
      taskId: "mission:m-build-01",
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Run unit tests",
      failureReason: "Port 4173 already in use",
      proposedStepTitle: "Run unit tests on port 4174",
      proposedToolName: "run_command",
      proposedCommandPreview: "npm test -- --port 4174",
      recoveryAttempt: 1,
      maxAttempts: 5, // clamped strictly to <= 2
    });
    expect(p1.recoveryAttempt).toBe(1);
    expect(p1.maxAttempts).toBe(2);
    expect(p1.status).toBe("pending");
    expect(p1.pcOnly).toBe(false);
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(1);
    expect(inbox.snapshot().nextDecision?.proposalId).toBe(p1.proposalId);

    // Deny attempt 1
    const denied1 = await inbox.decideHybridRecovery(p1.proposalId, {
      allow: false,
      via: "phone:Pixel 9",
      source: "phone",
    });
    expect(denied1.ok).toBe(true);
    expect(denied1.recoveryResolved?.status).toBe("denied");
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(0);

    // Attempt 2/2 succeeds
    const p2 = await inbox.proposeHybridRecovery({
      missionId: "m-build-01",
      taskId: "mission:m-build-01",
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Run unit tests",
      failureReason: "Port 4174 timed out",
      proposedStepTitle: "Run unit tests in isolated worker",
      proposedToolName: "run_command",
      proposedCommandPreview: "npm test -- --pool=forks",
      recoveryAttempt: 2,
      maxAttempts: 2,
    });
    expect(p2.recoveryAttempt).toBe(2);
    expect(p2.maxAttempts).toBe(2);

    // Reload from disk and verify attempt 3/2 (and sneaky attempt 1/2!) are strictly rejected fail-closed!
    const reloaded = new MissionInboxStore({ file: inboxFile });
    await reloaded.load();
    expect(reloaded.getPendingRecoveryProposals()).toHaveLength(1);

    await expect(
      reloaded.proposeHybridRecovery({
        missionId: "m-build-01",
        stepNumber: 2,
        totalSteps: 4,
        failedStepTitle: "Run unit tests",
        failureReason: "Failed again",
        proposedStepTitle: "Try third time",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm test",
        recoveryAttempt: 3,
        maxAttempts: 3,
      }),
    ).rejects.toThrow(/max-recovery-attempts-exceeded/);

    // Even attempting to reset recoveryAttempt=1 for the same step fails closed!
    await expect(
      reloaded.proposeHybridRecovery({
        missionId: "m-build-01",
        stepNumber: 2,
        totalSteps: 4,
        failedStepTitle: "Run unit tests",
        failureReason: "Loop reset attempt",
        proposedStepTitle: "Sneaky attempt 1",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm test",
        recoveryAttempt: 1,
      }),
    ).rejects.toThrow(HybridRecoveryLimitError);

    // Explicit maxAttempts=1 also caps attempt 2 fail-closed on a fresh step
    await expect(
      reloaded.proposeHybridRecovery({
        missionId: "m-build-01",
        stepNumber: 3,
        totalSteps: 4,
        failedStepTitle: "Deploy bundle",
        failureReason: "Transient error",
        proposedStepTitle: "Retry deploy",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm run deploy",
        recoveryAttempt: 2,
        maxAttempts: 1,
      }),
    ).rejects.toThrow(/max-recovery-attempts-exceeded/);
  });

  it("scrubs secrets & credential tokens from failureReason, proposedStepTitle, and proposedCommandPreview and seals on disk", async () => {
    const root = await tempDir("astra-hybrid-rec-scrub-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const enc = new EncryptedStore({ dataDir, key });

    const leakedAws = "AKIAIOSFODNN7EXAMPLE";
    const leakedGh = "ghp_0123456789abcdef0123456789abcdef1234";
    const leakedGoogle = "AIzaSyD-1234567890abcdef1234567890abcd";
    const leakedPass = "SuperSecretDbPass99!";
    const leakedPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAnotrealkeydata\n-----END RSA PRIVATE KEY-----";

    const inbox = new MissionInboxStore({
      file: join(dataDir, "mission-inbox.json"),
      encryptedStore: enc,
    });

    const p = await inbox.proposeHybridRecovery({
      missionId: "m-scrub-1",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: `Fetch artifact with ${leakedGh}`,
      failureReason: `HTTP 401: Authorization: Bearer ${leakedGh}; aws=${leakedAws}; ${leakedPem}`,
      proposedStepTitle: `Retry fetch with ${leakedGoogle}`,
      proposedToolName: "http_fetch",
      proposedCommandPreview: `curl -H "Authorization: Bearer ${leakedGh}" "https://api.local/data?password=${leakedPass}&token=${leakedGoogle}"`,
      recoveryAttempt: 1,
    });

    const serialized = JSON.stringify(p);
    for (const secret of [leakedAws, leakedGh, leakedGoogle, leakedPass, "MIIEowIBAAKCAQEAnotrealkeydata"]) {
      expect(serialized).not.toContain(secret);
    }
    // PEM private key in failureReason also forces pcOnly: true fail-closed!
    expect(p.pcOnly).toBe(true);

    // Bearer-only summary never contains failureReason, toolName, or commandPreview
    const summary = toHybridRecoverySummary(p);
    expect(Object.keys(summary).sort()).toEqual([
      "failedStepTitle",
      "maxAttempts",
      "pcOnly",
      "proposalId",
      "proposedStepTitle",
      "recoveryAttempt",
      "stepNumber",
      "totalSteps",
    ]);

    // Zero plaintext findings in encrypted data directory
    const findings = await auditDataDir(dataDir, {
      dataKeys: [key],
      needles: textNeedles([leakedAws, leakedGh, leakedGoogle, leakedPass, p.proposalId]),
    });
    expect(findings).toEqual([]);
  });

  it("classifies sensitive, pcOnly, key, credential, signing, keyring, mission_resume, and crash-recovery proposals as pcOnly: true", () => {
    expect(
      isPcOnlyRecoveryProposal({
        sensitive: false,
        pcOnly: false,
        failedStepTitle: "Run linter",
        failureReason: "ESLint returned 2 formatting issues",
        proposedStepTitle: "Run linter with --fix",
        proposedToolName: "run_command",
        proposedCommandPreview: "npm run lint -- --fix",
      }),
    ).toBe(false);

    const sensitiveCases = [
      { sensitive: true, proposedStepTitle: "Benign step" },
      { pcOnly: true, proposedStepTitle: "Benign step" },
      { proposedToolName: "mission_resume", proposedStepTitle: "Continue run" },
      { proposedStepTitle: "Trigger crash-recovery checkpoint" },
      { proposedCommandPreview: "astra keyring unlock" },
      { proposedStepTitle: "Rotate signing key" },
      { failureReason: "Credentials expired in local store" },
      { proposedCommandPreview: "cat ~/.ssh/id_ed25519 && ssh-add key" },
    ];
    for (const tc of sensitiveCases) {
      expect(isPcOnlyRecoveryProposal(tc), JSON.stringify(tc)).toBe(true);
    }
  });

  it("tells the phone what another try would do, and lets no command be allowed there that may have been cut", () => {
    const host = {
      deps: {} as Parameters<typeof annotateRecoveryProposal>[0]["deps"],
      knownPcOnlyApprovalIds: new Set<string>(),
      knownPcOnlyRecoveryIds: new Set<string>(),
    };
    const proposal = (
      command: string,
      more: Partial<HybridRecoveryProposal> = {},
    ): HybridRecoveryProposal => ({
      proposalId: "rec_facts_01",
      missionId: "m-facts",
      taskId: "mission:m-facts",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: "Tidy up",
      failureReason: "It was in use",
      proposedStepTitle: "Delete the old build",
      proposedToolName: "run_command",
      proposedCommandPreview: command,
      recoveryAttempt: 1,
      maxAttempts: 2,
      sensitive: false,
      pcOnly: false,
      status: "pending",
      createdAt: "2026-12-07T18:00:00Z",
      ...more,
    });
    const short = annotateRecoveryProposal(host, proposal("rm -rf ./build"));
    // The question is the checker's; what she calls the step is only what she says.
    expect(short.facts?.title).not.toContain("Delete the old build");
    expect(short.facts?.herWords).toBe("Delete the old build");
    expect(short.facts?.exact.text).toBe("rm -rf ./build");
    expect(short.facts?.undo.tone).not.toBe("ok");
    expect(short.facts?.pcOnly).toBe(false);

    // Exactly as long as what is kept of a command: the end may be missing.
    const cut = annotateRecoveryProposal(host, proposal(`echo ${"a".repeat(495)}`));
    expect(cut.proposedCommandPreview).toHaveLength(500);
    expect(cut.facts?.pcOnly).toBe(true);
    expect(cut.facts?.pcOnlyReason).toContain("too long to be shown whole");
    expect(annotateRecoveryProposal(host, proposal(`echo ${"a".repeat(494)}`)).facts?.pcOnly).toBe(
      false,
    );

    const kept = annotateRecoveryProposal(host, proposal("npm test", { sensitive: true }));
    expect(kept.pcOnly).toBe(true);
    expect(kept.facts?.pcOnly).toBe(true);
  });

  it("enforces <=5m fresh biometric step-up, 403 pc-only-approval (decide_recovery & decide), Bearer-only minimal summary, and household member isolation over live HTTPS/SSE", async () => {
    const dir = await tempDir("astra-hybrid-rec-station-");
    const clock = { now: Date.parse("2026-12-07T18:00:00.000Z") };
    const answeredApprovals: { id: string; allow: boolean }[] = [];
    const decidedProposals: { proposalId: string; allow: boolean; via?: string }[] = [];

    const inbox = new MissionInboxStore({
      file: join(dir, "mission-inbox.json"),
      now: () => new Date(clock.now),
      answerApproval: (id, allowed) => {
        answeredApprovals.push({ id, allow: allowed });
        return "settled";
      },
      onRecoveryDecided: (prop, dec) => {
        decidedProposals.push({ proposalId: prop.proposalId, allow: dec.allow, via: dec.via });
      },
    });

    const pcOnlyCard: StationApprovalCard = {
      id: "pcOnlyLinkedApproval1234",
      mission: "Deploy Vault",
      missionId: "m-vault",
      step: 2,
      steps: 3,
      title: "Unlock vault",
      where: "this PC",
      command: "vault unseal",
      reason: "Touches master signing key",
      askedAt: new Date(clock.now).toISOString(),
      sensitive: true,
      pcOnly: true,
    };

    const household = new HouseholdIsolationManager({ enabled: true });
    const station = new Station({
      dir: join(dir, "station"),
      port: 0,
      mdns: false,
      passwordCost: 1 << 14,
      now: () => clock.now,
      localAddresses: () => ["127.0.0.1"],
      household,
      approvals: {
        cards: () => [pcOnlyCard],
        allCards: () => [pcOnlyCard],
        answer: (id, allowed) => {
          answeredApprovals.push({ id, allow: allowed });
          return true;
        },
      },
      missionInbox: {
        snapshot: () => inbox.snapshot(),
        whereWereWe: (taskId) => inbox.whereWereWe(taskId),
        act: (req, device) => inbox.act(req, { source: "phone", deviceName: device.name }),
        subscribe: (listener) => inbox.subscribe(listener),
      },
      onSay: () => true,
      onStop: () => undefined,
    });

    await station.start();
    await trustStation(station);
    await station.setAccount("captain", "correct horse battery");
    const addr = station.addresses()[0];
    if (!addr) throw new Error("Missing station address");
    const port = Number(new URL(addr).port);
    cleanups.push(async () => station.stop());

    // Pair owner + member
    const ownerPair = await httpsCall(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "Owner Pixel" },
    });
    const ownerToken = String(ownerPair.json["token"]);
    const ownerId = String((ownerPair.json["device"] as Record<string, unknown>)["id"]);
    await station.setDeviceIdentity(ownerId, { role: "owner", userId: "owner-1" });

    const memberPair = await httpsCall(port, "POST", "/pair", {
      body: { code: station.beginPairing().code, name: "Guest Tablet" },
    });
    const memberToken = String(memberPair.json["token"]);
    const memberId = String((memberPair.json["device"] as Record<string, unknown>)["id"]);
    await station.setDeviceIdentity(memberId, { role: "member", userId: "guest-1" });

    const ownerSign = await httpsCall(port, "POST", "/sign-in", {
      token: ownerToken,
      body: { username: "captain", password: "correct horse battery" },
    });
    const ownerSession = String(ownerSign.json["session"]);
    const unlockIssued = await httpsCall(port, "POST", "/unlock-key", {
      token: ownerToken,
      session: ownerSession,
      body: {},
    });
    const ownerUnlockKey = String(unlockIssued.json["key"]);

    const memberSign = await httpsCall(port, "POST", "/sign-in", {
      token: memberToken,
      body: { username: "captain", password: "correct horse battery" },
    });
    const memberSession = String(memberSign.json["session"]);

    // Open SSE streams for owner & member
    const ownerSse = openSse(port, "/events", ownerToken, ownerSession);
    const memberSse = openSse(port, "/events", memberToken, memberSession);
    cleanups.push(async () => {
      ownerSse.close();
      memberSse.close();
    });
    await ownerSse.waitFor((m) => m["type"] === "hello");
    await memberSse.waitFor((m) => m["type"] === "hello");

    // 1. Propose non-sensitive Step 2 recovery (Attempt 1/2)
    const benignProp = await inbox.proposeHybridRecovery({
      proposalId: "rec_benign_step2_001",
      missionId: "m-ci-01",
      taskId: "mission:m-ci-01",
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Run integration tests",
      failureReason: "Transient port conflict on 4173",
      proposedStepTitle: "Run integration tests on port 4175",
      proposedToolName: "run_command",
      proposedCommandPreview: "npm run test:int -- --port 4175",
      recoveryAttempt: 1,
      maxAttempts: 2,
      sensitive: false,
      pcOnly: false,
    });

    // Owner SSE receives mission-inbox with pending recovery proposal
    const ownerInboxFrame = await ownerSse.waitFor(
      (m) =>
        m["type"] === "mission-inbox" &&
        Array.isArray((m["inbox"] as Record<string, unknown>)?.["recoveryProposals"]) &&
        ((m["inbox"] as Record<string, unknown>)["recoveryProposals"] as unknown[]).length === 1,
    );
    expect(ownerInboxFrame).toBeDefined();

    // Bearer-only owner GET /api/companion/state gets minimal non-secret summary ONLY (zero command preview / failureReason)
    const bearerState = await httpsCall(port, "GET", "/api/companion/state", { token: ownerToken });
    expect(bearerState.status).toBe(200);
    expect(bearerState.json["pendingRecoveryCount"]).toBe(1);
    expect(bearerState.json["recoveryProposals"]).toEqual([]);
    const summary = bearerState.json["pendingRecoverySummary"] as Record<string, unknown>;
    expect(summary).toEqual({
      proposalId: benignProp.proposalId,
      stepNumber: 2,
      totalSteps: 4,
      failedStepTitle: "Run integration tests",
      proposedStepTitle: "Run integration tests on port 4175",
      recoveryAttempt: 1,
      maxAttempts: 2,
      pcOnly: false,
    });
    expect(JSON.stringify(bearerState.json)).not.toContain("npm run test:int");
    expect(JSON.stringify(bearerState.json)).not.toContain("Transient port conflict");

    // Owner with X-Session gets full recoveryProposals on /api/companion/state AND /api/mission/inbox
    const fullState = await httpsCall(port, "GET", "/api/companion/state", {
      token: ownerToken,
      session: ownerSession,
    });
    expect(fullState.status).toBe(200);
    expect((fullState.json["recoveryProposals"] as unknown[]).length).toBe(1);

    const inboxGet = await httpsCall(port, "GET", "/api/mission/inbox", {
      token: ownerToken,
      session: ownerSession,
    });
    expect(inboxGet.status).toBe(200);
    expect(
      ((inboxGet.json["inbox"] as Record<string, unknown>)["recoveryProposals"] as unknown[]).length,
    ).toBe(1);

    // Household member gets 403 on inbox routes, zero recovery data on /api/companion/state, and 0 SSE frames!
    expect(
      (await httpsCall(port, "GET", "/api/mission/inbox", { token: memberToken, session: memberSession })).status,
    ).toBe(403);
    expect(
      (
        await httpsCall(port, "POST", "/api/mission/inbox/act", {
          token: memberToken,
          session: memberSession,
          body: { action: "decide_recovery", proposalId: benignProp.proposalId, allow: true },
        })
      ).status,
    ).toBe(403);
    const memberState = await httpsCall(port, "GET", "/api/companion/state", {
      token: memberToken,
      session: memberSession,
    });
    expect(memberState.status).toBe(200);
    expect(memberState.json["pendingRecoveryCount"]).toBe(0);
    expect(memberState.json["pendingRecoverySummary"]).toBeNull();
    expect(memberState.json["recoveryProposals"]).toEqual([]);

    // 2. Stale session (> 5m) -> 401 { ok: false, need: "fresh-biometric", maxAgeMs: 300000 }
    clock.now += FRESH_AUTH_MAX_AGE_MS + 1_000;
    const staleRes = await httpsCall(port, "POST", "/api/mission/inbox/act", {
      token: ownerToken,
      session: ownerSession,
      body: { action: "decide_recovery", proposalId: benignProp.proposalId, allow: true },
    });
    expect(staleRes.status).toBe(401);
    expect(staleRes.json).toMatchObject({
      ok: false,
      need: "fresh-biometric",
      maxAgeMs: 300_000,
    });
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(1);

    // 3. Biometric /unlock refreshes session -> decide_recovery succeeds 200 OK!
    const refreshed = await httpsCall(port, "POST", "/unlock", {
      token: ownerToken,
      session: ownerSession,
      body: { key: ownerUnlockKey },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json["authMethod"]).toBe("biometric");

    const approvedRes = await httpsCall(port, "POST", "/api/mission/inbox/act", {
      token: ownerToken,
      session: ownerSession,
      body: { action: "decide_recovery", proposalId: benignProp.proposalId, allow: true },
    });
    expect(approvedRes.status).toBe(200);
    expect(approvedRes.json["ok"]).toBe(true);
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(0);
    expect(decidedProposals).toHaveLength(1);
    expect(decidedProposals[0]?.proposalId).toBe(benignProp.proposalId);
    expect(decidedProposals[0]?.allow).toBe(true);

    // 4. Sensitive / mission_resume / linked-PC-only recovery proposals MUST return 403 pc-only-approval
    //    even with fresh biometric session across decide_recovery, decide (decisionId), AND /approve!
    const pcOnlyResume = await inbox.proposeHybridRecovery({
      proposalId: "rec_pconly_resume_001",
      missionId: "m-vault",
      taskId: "mission:m-vault",
      stepNumber: 2,
      totalSteps: 3,
      failedStepTitle: "Resume interrupted vault step",
      failureReason: "Worker restarted cleanly",
      proposedStepTitle: "Invoke mission_resume on vault step",
      proposedToolName: "mission_resume",
      proposedCommandPreview: "astra mission_resume m-vault",
      recoveryAttempt: 1,
      sensitive: false,
      pcOnly: false,
    });
    expect(pcOnlyResume.pcOnly).toBe(true);

    const pcOnlyLinked = await inbox.proposeHybridRecovery({
      proposalId: "rec_pconly_linked_002",
      missionId: "m-linked",
      taskId: "mission:m-linked",
      stepNumber: 1,
      totalSteps: 2,
      failedStepTitle: "Check service",
      failureReason: "Service check stopped",
      proposedStepTitle: "Restart service",
      proposedToolName: "run_command",
      proposedCommandPreview: "systemctl restart app",
      recoveryAttempt: 1,
      sensitive: false,
      pcOnly: false,
      approvalId: pcOnlyCard.id,
    });

    for (const reqSpec of [
      {
        path: "/api/mission/inbox/act",
        body: { action: "decide_recovery", proposalId: pcOnlyResume.proposalId, allow: true },
      },
      {
        path: "/api/mission/inbox/act",
        body: { action: "decide", decisionId: pcOnlyResume.proposalId, allow: true },
      },
      {
        path: "/approve",
        body: { proposalId: pcOnlyResume.proposalId, allow: true },
      },
      {
        path: "/api/mission/inbox/act",
        body: { action: "decide_recovery", proposalId: pcOnlyLinked.proposalId, allow: true },
      },
      {
        path: "/api/mission/inbox/act",
        body: { action: "decide", decisionId: pcOnlyLinked.proposalId, allow: true },
      },
    ]) {
      const res = await httpsCall(port, "POST", reqSpec.path, {
        token: ownerToken,
        session: ownerSession,
        body: reqSpec.body,
      });
      expect(res.status, JSON.stringify(reqSpec)).toBe(403);
      expect(res.json, JSON.stringify(reqSpec)).toMatchObject({
        ok: false,
        error: "pc-only-approval",
      });
    }
    expect(answeredApprovals).toEqual([]);
    expect(inbox.getPendingRecoveryProposals()).toHaveLength(2);

    // Confirm household member received ZERO mission-inbox SSE frames throughout
    station.setMood("happy");
    await memberSse.waitFor((m) => m["type"] === "mood" && m["mood"] === "happy");
    expect(memberSse.messages.some((m) => m["type"] === "mission-inbox")).toBe(false);
  });
});
