import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { CloudProfileCardStore } from "../../../src/core/cloudProfileCard.ts";
import {
  CommunityPublisherKeyring,
  verifyPluginBundleWithTrustTiers,
} from "../../../src/core/communityPublisherKeys.ts";
import { CostAuditLog } from "../../../src/core/costAudit.ts";
import { EncryptedStore } from "../../../src/core/encryptedStore.ts";
import { HouseholdIsolationManager } from "../../../src/core/household.ts";
import { McpLockfileStore } from "../../../src/core/mcpLockfile.ts";
import {
  approveAndPinMcpServer,
  createApprovalToken,
  inspectAndDiffMcpTools,
  McpApprovalLedger,
  parsePastedMcpCommand,
} from "../../../src/core/mcpPinResolver.ts";
import { MissionInboxStore } from "../../../src/core/missionInbox.ts";
import { MissionBoard, planMission } from "../../../src/core/missionPlan.ts";
import { signPluginManifest, type PluginManifest } from "../../../src/core/pluginSdk.ts";
import { Station } from "../../../src/core/station.ts";
import { createE2eSandbox, type E2eSandbox } from "../harness.ts";

const activeSandboxes: E2eSandbox[] = [];
const activeStations: Station[] = [];
const MINIMAL_VALID_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeStations.length > 0) {
    const st = activeStations.pop();
    if (st) await st.stop().catch(() => undefined);
  }
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

function stationJsonRequest(
  port: number,
  fingerprint: string,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body !== undefined ? JSON.stringify(body) : "";
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...headers,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
      },
      (res) => {
        const served = (res.socket as TLSSocket).getPeerCertificate().fingerprint256;
        if (served !== fingerprint) {
          res.destroy();
          rejectPromise(new Error(`Unexpected Station cert fingerprint: ${served}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // Non-JSON response
          }
          resolvePromise({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end(payload);
  });
}

describe("Tier 5 Adversarial — Phase 0–2 Hardening (Station Household Member, MCP Directory Pinning, WASM Trust Tiers & Cloud Profile Card)", () => {
  it("redacts pendingRecovery from household member Station state and blocks member & unpinned/pcOnly recovery approval over live TLS", async () => {
    const sb = await makeSandbox("t5-p2-station-member");
    const enc = new EncryptedStore({ dataDir: sb.dataDir, key: Buffer.alloc(32, 0xa1) });
    const inbox = new MissionInboxStore({
      file: join(sb.dataDir, "mission-inbox.json"),
      encryptedStore: enc,
    });
    const board = new MissionBoard({
      file: join(sb.dataDir, "missions.json"),
      artifactsDir: join(sb.dataDir, "artifacts"),
      encryptedStore: enc,
      judge: async () => ({ decision: "ask", sensitive: true, reason: "Touches credentials" }),
      fingerprint: (s) => `${s.kind}:${s.command}`,
      run: async () => ({ ok: true, output: "ok" }),
      ask: async () => ({ allowed: false, by: { from: "pc" } }),
      tell: () => undefined,
    });
    try {
      const planned = planMission(
        {
          title: "Pinned Recovery Mission",
          steps: [{ title: "Rotate secret keys", where: "here", command: "echo hi" }],
        },
        [],
        new Date("2026-12-07T12:00:00Z"),
      );
      expect("mission" in planned).toBe(true);
      if (!("mission" in planned)) return;
      planned.mission.state = "blocked";
      planned.mission.pinnedToDevices = true;
      const firstStep = planned.mission.steps[0];
      if (!firstStep) throw new Error("Expected planned mission step 0");
      firstStep.state = "failed";
      firstStep.pendingRecovery = {
        id: "rec-tier5-01",
        stepIndex: 0,
        attempt: 1,
        failureReason: "step failed",
        rationale: "secret recovery rationale",
        diff: "echo hi -> echo rotated",
        status: "pending",
        createdAt: "2026-12-07T12:00:00Z",
        proposed: { kind: "shell", command: "echo rotated" },
      };
      await board.add(planned.mission);

      const proposal = await inbox.proposeHybridRecovery({
        missionId: planned.mission.id,
        stepNumber: 1,
        totalSteps: 1,
        failedStepTitle: "Rotate secret keys",
        failureReason: "key error",
        proposedStepTitle: "Rotate signing keyring credentials",
        proposedToolName: "run_command",
        proposedCommandPreview: "echo rotated",
        pcOnly: false,
      });
      expect(proposal.pcOnly).toBe(true);

      const household = new HouseholdIsolationManager({ enabled: true });
      const station = new Station({
        dir: sb.dataDir,
        port: 0,
        encryptedStore: enc,
        mdns: false,
        localAddresses: () => ["127.0.0.1"],
        passwordCost: 1 << 14,
        missionInbox: {
          snapshot: () => inbox.snapshot(),
          whereWereWe: (taskId) => inbox.whereWereWe(taskId),
          act: (req, device) =>
            inbox.act(req, {
              source: "phone",
              deviceName: device.name,
            }),
        },
        household,
        pinnedMission: {
          current: () => board.pinnedView(),
          steer: async () => board.pinnedView(),
          stop: async () => false,
        },
        onSay: () => true,
        onStop: () => undefined,
      });
      activeStations.push(station);
      await station.start();
      await station.setAccount("captain", "correct horse battery staple");

      const fp = station.fingerprint();
      if (!fp) throw new Error("Expected Station TLS fingerprint");

      // Pair owner device and member device
      const ownerCode = station.beginPairing().code;
      const ownerPair = await stationJsonRequest(station.port, fp, "POST", "/pair", {}, {
        code: ownerCode,
        name: "OwnerPhone",
      });
      expect(ownerPair.status).toBe(200);
      const ownerToken = String(ownerPair.json["token"] ?? "");
      const ownerDevId = String(
        (ownerPair.json["device"] as { id?: string } | undefined)?.id ?? "",
      );
      expect(ownerDevId).not.toBe("");

      const memberCode = station.beginPairing().code;
      const memberPair = await stationJsonRequest(station.port, fp, "POST", "/pair", {}, {
        code: memberCode,
        name: "GuestPhone",
      });
      expect(memberPair.status).toBe(200);
      const memberToken = String(memberPair.json["token"] ?? "");
      const memberDevId = String(
        (memberPair.json["device"] as { id?: string } | undefined)?.id ?? "",
      );
      expect(memberDevId).not.toBe("");

      household.registerProfile({
        userId: "owner-u",
        displayName: "Captain",
        role: "owner",
        deviceIds: [ownerDevId],
        memoryNamespace: "owner",
        calendarIds: [],
      });
      household.registerProfile({
        userId: "member-u",
        displayName: "Guest",
        role: "member",
        deviceIds: [memberDevId],
        memoryNamespace: "guest",
        calendarIds: [],
      });

      // Sign in both devices
      const ownerLogin = await stationJsonRequest(
        station.port,
        fp,
        "POST",
        "/sign-in",
        { Authorization: `Bearer ${ownerToken}` },
        { username: "captain", password: "correct horse battery staple" },
      );
      expect(ownerLogin.status).toBe(200);
      const ownerSession = String(ownerLogin.json["session"] ?? "");

      const memberLogin = await stationJsonRequest(
        station.port,
        fp,
        "POST",
        "/sign-in",
        { Authorization: `Bearer ${memberToken}` },
        { username: "captain", password: "correct horse battery staple" },
      );
      expect(memberLogin.status).toBe(200);
      const memberSession = String(memberLogin.json["session"] ?? "");

      // Household member /api/companion/state MUST strip pendingRecovery and report 0 pendingRecoveryCount
      const memberState = await stationJsonRequest(
        station.port,
        fp,
        "GET",
        "/api/companion/state",
        {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
        },
      );
      expect(memberState.status).toBe(200);
      expect(memberState.json["pendingRecoveryCount"]).toBe(0);
      expect(memberState.json["pendingRecoverySummary"]).toBeNull();
      expect(memberState.json["recoveryProposals"]).toEqual([]);

      // Household member /mission MUST strip pendingRecovery from pinnedMission steps
      const memberMission = await stationJsonRequest(station.port, fp, "GET", "/mission", {
        Authorization: `Bearer ${memberToken}`,
        "X-Session": memberSession,
      });
      expect(memberMission.status).toBe(200);
      const memberPinned = memberMission.json["mission"] as
        | { steps?: Array<Record<string, unknown>> }
        | null
        | undefined;
      expect(memberPinned?.steps?.[0]?.["pendingRecovery"]).toBeUndefined();

      // Household member /api/mission/inbox MUST be refused (403 owner-only)
      const memberInbox = await stationJsonRequest(
        station.port,
        fp,
        "GET",
        "/api/mission/inbox",
        {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
        },
      );
      expect(memberInbox.status).toBe(403);

      // Household member remote approval MUST be refused (403 owner-only)
      const memberRemoteApprove = await stationJsonRequest(
        station.port,
        fp,
        "POST",
        "/approve",
        {
          Authorization: `Bearer ${memberToken}`,
          "X-Session": memberSession,
        },
        { id: proposal.proposalId, allow: true },
      );
      expect(memberRemoteApprove.status).toBe(403);

      // Owner /api/companion/state sees pendingRecoverySummary with pcOnly: true, AND remote approval is blocked with 403 pc-only
      const ownerState = await stationJsonRequest(
        station.port,
        fp,
        "GET",
        "/api/companion/state",
        {
          Authorization: `Bearer ${ownerToken}`,
          "X-Session": ownerSession,
        },
      );
      expect(ownerState.status).toBe(200);
      expect(ownerState.json["pendingRecoveryCount"]).toBe(1);
      expect(
        (ownerState.json["pendingRecoverySummary"] as { pcOnly?: boolean } | null)?.pcOnly,
      ).toBe(true);

      const ownerRemoteApprove = await stationJsonRequest(
        station.port,
        fp,
        "POST",
        "/approve",
        {
          Authorization: `Bearer ${ownerToken}`,
          "X-Session": ownerSession,
        },
        { id: proposal.proposalId, allow: true },
      );
      expect(ownerRemoteApprove.status).toBe(403);
      expect(String(ownerRemoteApprove.json["error"] ?? "")).toMatch(/pc[-_ ]only/i);
      expect(String(ownerRemoteApprove.json["reason"] ?? "")).toMatch(/directly on your PC/i);
    } finally {
      await board.dispose();
    }
  });

  it("enforces sealed MCP lockfile zero-plaintext storage, schema-diff digest binding, WASM-only community keys, and Cloud Profile Card local-only refusal", async () => {
    const sb = await makeSandbox("t5-p2-mcp-wasm-card");
    await mkdir(sb.workspaceDir, { recursive: true });
    await writeFile(join(sb.workspaceDir, "note.md"), "safe note", "utf8");

    const enc = new EncryptedStore({ dataDir: sb.dataDir, key: Buffer.alloc(32, 0xb2) });
    const lockfile = new McpLockfileStore({
      filePath: join(sb.dataDir, "mcp-tools.lock.json"),
      encryptedStore: enc,
    });
    const ledger = new McpApprovalLedger();

    // Unpinned command fails closed
    expect(parsePastedMcpCommand("npx -y @modelcontextprotocol/server-memory@latest").ok).toBe(false);

    // Pin a valid inspected toolset -> must write ONLY sealed mcp-tools.lock.enc (zero plaintext JSON!)
    const tools = [
      {
        name: "read_note",
        description: "Reads a local note",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ];
    const diff = inspectAndDiffMcpTools("notes", tools, lockfile);
    const token = createApprovalToken(
      {
        serverId: "notes",
        command: "npx",
        args: ["-y", "obsidian-mcp@1.1.0", sb.workspaceDir],
        toolHashesSha256: diff.toolHashesSha256,
      },
      ledger,
    );
    const pinned = await approveAndPinMcpServer(
      {
        serverId: "notes",
        command: "npx",
        args: ["-y", "obsidian-mcp@1.1.0", sb.workspaceDir],
        approvalNonce: token.approvalNonce,
        humanConfirmed: true,
        discoveredTools: tools,
      },
      { lockfileStore: lockfile, ledger },
    );
    expect(pinned.ok).toBe(true);
    expect(existsSync(join(sb.dataDir, "mcp-tools.lock.enc"))).toBe(true);
    expect(existsSync(join(sb.dataDir, "mcp-tools.lock.json"))).toBe(false);

    // Community Ed25519 key works for WASM but fails closed on native JS
    const keyring = new CommunityPublisherKeyring({ encryptedStore: enc });
    const kp = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await keyring.addPublisherKey({
      callerOrigin: "pc-local",
      label: "Tier5 Community",
      publicKeyPem: kp.publicKey,
    });
    const wasmManifest: PluginManifest = {
      id: "tier5-wasm",
      name: "Tier5 WASM",
      version: "1.0.0",
      author: "Community",
      description: "Valid community WASM",
      runtime: "wasm",
      entry: "plugin.wasm",
      sha256: createHash("sha256").update(MINIMAL_VALID_WASM).digest("hex"),
      permissions: ["register_tool"],
      tools: [],
    };
    const wasmRes = await verifyPluginBundleWithTrustTiers(
      {
        manifest: wasmManifest,
        entryBytes: MINIMAL_VALID_WASM,
        signature: signPluginManifest(wasmManifest, kp.privateKey),
      },
      { keyring },
    );
    expect(wasmRes.ok).toBe(true);
    if (wasmRes.ok) expect(wasmRes.trustTier).toBe("community-publisher");

    const nativeManifest: PluginManifest = {
      ...wasmManifest,
      id: "tier5-native",
      runtime: "node",
      entry: "index.mjs",
    };
    const nativeRes = await verifyPluginBundleWithTrustTiers(
      {
        manifest: nativeManifest,
        entryBytes: MINIMAL_VALID_WASM,
        signature: signPluginManifest(nativeManifest, kp.privateKey),
      },
      { keyring },
    );
    expect(nativeRes.ok).toBe(false);
    if (!nativeRes.ok) expect(nativeRes.code).toBe("NATIVE_REQUIRES_FIRST_PARTY");

    // Cloud Profile Card seals at rest and refuses egress under sessionReadLocalOnly & taint
    const card = new CloudProfileCardStore(join(sb.dataDir, "cloud-profile-card.json"), {
      encryptedStore: enc,
    });
    await card.setCard(
      { displayName: "Captain", staticBio: "Linux developer", enabled: true },
      { source: "manual_owner_input" },
    );
    expect(existsSync(join(sb.dataDir, "cloud-profile-card.enc"))).toBe(true);
    expect(existsSync(join(sb.dataDir, "cloud-profile-card.json"))).toBe(false);

    const audit = new CostAuditLog({ file: join(sb.dataDir, "cost-audit.jsonl") });
    expect(
      card.prepareForOffMachineTurn({
        taskId: "t5-card",
        provider: "openai",
        modelId: "gpt-4.1",
        locality: "remote-internet",
        sessionReadLocalOnly: true,
        tainted: false,
        exclusionBlocked: false,
        costAudit: audit,
      }).included,
    ).toBe(false);
  });
});
