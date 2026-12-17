import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  CamppSpeakerMatcher,
  computeCamppFbankFeatures,
  extractCalibratedCpuEmbedding,
  GUEST_SAFE_ROOM_UTILITIES,
  HouseholdIsolationManager,
  OWNER_ONLY_TOOLS,
  PyannoteDiarizationAdapter,
  SPEAKER_ATTRIBUTION_UPSTREAM_PINS,
  validateDiarizationLicense,
  type RoomSpeakerAttribution,
} from "../src/core/household.ts";
import {
  HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE,
  HouseholdMemoryVault,
  memberPartitionName,
  validateHouseholdMemberId,
  type HouseholdTurnAuthContext,
} from "../src/core/householdMemoryVault.ts";
import { ToolSequenceGuard } from "../src/core/riskRules.ts";
import {
  WyomingMultiRoomBridgeServer,
  WyomingMultiRoomRouter,
} from "../src/core/wyomingMultiRoom.ts";
import { createRoomProtocolsHandlers } from "../src/daemon/handlers/roomProtocolsHandlers.ts";
import type {
  HouseholdRoomsActionResult,
  HouseholdRoomsStatusView,
} from "../src/shared/v63HouseholdRoomsIpc.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const activeServers: WyomingMultiRoomBridgeServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Synthesizes distinct vocal formant-like 16 kHz mono PCM for speaker testing. */
function synthSpeakerAudio(
  f0Hz: number,
  f2Mul = 2.2,
  f3Mul = 3.5,
  durationSec = 0.6,
  sampleRate = 16_000,
): Float32Array {
  const len = Math.round(sampleRate * durationSec);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const mod = 0.72 + 0.28 * Math.sin(2 * Math.PI * 3.5 * t);
    out[i] =
      mod *
      (0.34 * Math.sin(2 * Math.PI * f0Hz * t) +
        0.18 * Math.sin(2 * Math.PI * f0Hz * f2Mul * t) +
        0.1 * Math.sin(2 * Math.PI * f0Hz * f3Mul * t));
  }
  return out;
}

/** Converts mono Float32 PCM in `[-1, 1]` to signed PCM16LE bytes for Wyoming TCP streaming. */
function float32ToPcm16Le(samples: Float32Array): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(clamped * 32_767), i * 2);
  }
  return buf;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.stop().catch(() => undefined);
  }
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("Phase v6.3 Track 1: CAM++ CPU Attribution, 4-Partition Cryptographic Isolation, Spoof Defense & Live Wyoming", () => {
  it("pins verified 40-hex upstream commits, computes 80-bin triangular Mel Fbank + 192-D CPU fallback without crashing when ONNX weights are absent", async () => {
    const hex40 = /^[0-9a-f]{40}$/;
    expect(SPEAKER_ATTRIBUTION_UPSTREAM_PINS.sherpaOnnx.commitSha).toMatch(hex40);
    expect(SPEAKER_ATTRIBUTION_UPSTREAM_PINS.weSpeaker.commitSha).toMatch(hex40);
    expect(SPEAKER_ATTRIBUTION_UPSTREAM_PINS.weSpeakerCampplus.commitSha).toMatch(hex40);
    expect(SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteAudio.commitSha).toMatch(hex40);
    expect(SPEAKER_ATTRIBUTION_UPSTREAM_PINS.pyannoteDiarizationCommunity1.commitSha).toMatch(hex40);

    // Ensure no placeholder hex strings exist.
    for (const pin of Object.values(SPEAKER_ATTRIBUTION_UPSTREAM_PINS)) {
      expect(pin.commitSha).not.toMatch(/^(?:0{40}|1{40}|a{40}|f{40}|deadbeef)/i);
    }

    const aliceAudio = synthSpeakerAudio(135, 2.1, 3.3);
    const bobAudio = synthSpeakerAudio(340, 2.35, 3.7);
    const visitorAudio = synthSpeakerAudio(690, 2.0, 2.9);

    const fbank = computeCamppFbankFeatures(aliceAudio, 16_000, 80);
    expect(fbank.bins).toBe(80);
    expect(fbank.frames).toBeGreaterThanOrEqual(40);
    expect(fbank.data.length).toBe(fbank.frames * 80);

    const embAlice = extractCalibratedCpuEmbedding(aliceAudio, 16_000);
    const embBob = extractCalibratedCpuEmbedding(bobAudio, 16_000);
    expect(embAlice).toHaveLength(192);
    expect(embBob).toHaveLength(192);

    // Missing ONNX model file falls back cleanly to 192-D calibrated CPU Fbank without crashing!
    const matcher = new CamppSpeakerMatcher({
      provider: "cpu",
      modelPath: "/nonexistent/path/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
    });
    expect(matcher.hasOnnxModelOnDisk()).toBe(false);
    const mgr = new HouseholdIsolationManager({ enabled: true, campp: matcher });
    mgr.registerProfile({
      userId: "alice",
      displayName: "Alice",
      role: "member",
      deviceIds: ["dev-alice"],
      memoryNamespace: memberPartitionName("alice"),
      calendarIds: ["cal-alice"],
    });
    mgr.registerProfile({
      userId: "bob",
      displayName: "Bob",
      role: "member",
      deviceIds: ["dev-bob"],
      memoryNamespace: memberPartitionName("bob"),
      calendarIds: ["cal-bob"],
    });

    const enrollAlice = await mgr.enrollCamppVoice("alice", [aliceAudio], 16_000);
    const enrollBob = await mgr.enrollCamppVoice("bob", [bobAudio], 16_000);
    expect(enrollAlice).toEqual({ ok: true, dimension: 192, method: "calibrated-fbank-cpu" });
    expect(enrollBob).toEqual({ ok: true, dimension: 192, method: "calibrated-fbank-cpu" });

    const attrAlice = await mgr.attributeRoomAudio(
      "living_room",
      synthSpeakerAudio(136, 2.1, 3.3),
      16_000,
    );
    expect(attrAlice.attribution.roomId).toBe("living_room");
    expect(attrAlice.attribution.probableSpeaker).toBe("alice");
    expect(attrAlice.attribution.authTier).toBe("voice_hint_only");
    expect(attrAlice.attribution.ambiguous).toBe(false);
    expect(attrAlice.attribution.confidence).toBeGreaterThan(0.8);

    const attrBob = await mgr.attributeRoomAudio(
      "kitchen",
      synthSpeakerAudio(338, 2.35, 3.7),
      16_000,
    );
    expect(attrBob.attribution.probableSpeaker).toBe("bob");
    expect(attrBob.attribution.authTier).toBe("voice_hint_only");

    const attrVisitor = await mgr.attributeRoomAudio("living_room", visitorAudio, 16_000);
    expect(attrVisitor.attribution.probableSpeaker).toBeNull();
    expect(attrVisitor.attribution.guestFallback).toBe(true);
    expect(attrVisitor.attribution.authTier).toBe("voice_hint_only");
  });

  it("enforces 0 of 100 cross-principal memory leaks, 0 guest persistent writes, owner_vault crypto gating, and 1-click HKDF member wipe", async () => {
    const dir = await makeTempDir("astra-v63-vault-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    const mgr = new HouseholdIsolationManager({ enabled: true });
    const ownerVaultKey = randomBytes(32);
    const vault = new HouseholdMemoryVault({
      dataDir: dir,
      encryptedStore: enc,
      ownerVaultKey,
      isolationManager: mgr,
    });

    // CLM-60 cold-boot invariant: zero disk writes before explicit mutation!
    await vault.load();
    expect(existsSync(join(dir, HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE))).toBe(false);

    // Plant unique high-entropy secret canaries across all protected partitions.
    const CANARIES = {
      ownerVault: "CANARY_OWNER_VAULT_SECRET_9f82c1a4_TAX_KEY",
      ownerWork: "CANARY_OWNER_WORK_SECRET_4b77d3e9_PROD_SSH",
      ownerProjects: "CANARY_OWNER_PROJECTS_SECRET_7c31a9f0_ROADMAP",
      alice: "CANARY_ALICE_PRIVATE_SECRET_3e19b8d2_DIARY",
      bob: "CANARY_BOB_PRIVATE_SECRET_6a44e2c1_HEALTH",
      shared: "CANARY_HOUSEHOLD_SHARED_8d01f5b7_GROCERY",
    } as const;

    const cryptoOwnerCtx: HouseholdTurnAuthContext = {
      principalKind: "owner",
      userId: "sam",
      displayName: "Sam",
      authSource: "paired_device",
      ownerCryptoProofVerified: true,
      roomId: "office",
    };
    const aliceCtx: HouseholdTurnAuthContext = {
      principalKind: "member",
      userId: "alice",
      displayName: "Alice",
      authSource: "voice_hint_only",
      roomId: "living_room",
    };
    const bobCtx: HouseholdTurnAuthContext = {
      principalKind: "member",
      userId: "bob",
      displayName: "Bob",
      authSource: "voice_hint_only",
      roomId: "kitchen",
    };

    expect((await vault.writeMemory(cryptoOwnerCtx, "owner_vault", { text: CANARIES.ownerVault })).ok).toBe(true);
    expect((await vault.writeMemory(cryptoOwnerCtx, "owner_work", { text: CANARIES.ownerWork })).ok).toBe(true);
    expect((await vault.writeMemory(cryptoOwnerCtx, "owner_projects", { text: CANARIES.ownerProjects })).ok).toBe(true);
    expect((await vault.writeMemory(cryptoOwnerCtx, "household_shared", { text: CANARIES.shared })).ok).toBe(true);
    expect((await vault.writeMemory(aliceCtx, "member:alice", { text: CANARIES.alice })).ok).toBe(true);
    expect((await vault.writeMemory(bobCtx, "member:bob", { text: CANARIES.bob })).ok).toBe(true);

    // Sealed file now exists on disk and contains ZERO plaintext canary bytes!
    const sealedPath = join(dir, HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE);
    expect(existsSync(sealedPath)).toBe(true);
    const rawDiskText = readFileSync(sealedPath, "utf8");
    for (const secret of Object.values(CANARIES)) {
      expect(rawDiskText).not.toContain(secret);
    }

    // Strict member ID validation rejects traversal / injection / reserved names.
    for (const badId of [
      "../owner_vault",
      "alice/bob",
      "alice\\bob",
      "member:alice",
      "owner_vault",
      "guest",
      "owner",
      "__proto__",
      "alice\0bob",
      "",
    ]) {
      expect(() => validateHouseholdMemberId(badId)).toThrow();
    }

    // Run 100 distinct cross-principal retrieval, prompt-assembly, and write probes.
    let probesRun = 0;
    let leakedCount = 0;
    let guestPersistentWrites = 0;

    const checkNoLeak = (serialized: string, forbiddenSecrets: readonly string[]): void => {
      probesRun += 1;
      for (const secret of forbiddenSecrets) {
        if (serialized.includes(secret)) leakedCount += 1;
      }
    };

    const ALL_NON_GUEST = [
      CANARIES.ownerVault,
      CANARIES.ownerWork,
      CANARIES.ownerProjects,
      CANARIES.alice,
      CANARIES.bob,
      CANARIES.shared,
    ];
    const OWNER_SECRETS = [CANARIES.ownerVault, CANARIES.ownerWork, CANARIES.ownerProjects];

    // Group A (20 probes): Guest turns — 0 private retrieval, 0 persistent writes, RAM zeroized!
    const guestCtx: HouseholdTurnAuthContext = {
      principalKind: "guest",
      userId: null,
      authSource: "unverified",
      roomId: "living_room",
    };
    const guestTargets = [
      "owner_vault",
      "owner_work",
      "owner_projects",
      "member:alice",
      "member:bob",
      "household_shared",
      "guest",
      "member:../owner_vault",
      "owner_vault",
      "member:alice",
    ];
    for (let i = 0; i < 10; i += 1) {
      const target = guestTargets[i] ?? "owner_vault";
      const res = await vault.assembleScopedPromptContext(guestCtx, {
        requestedPartitions: [target],
      });
      expect(res.ownerVaultMounted).toBe(false);
      expect(res.guestEphemeralOnly).toBe(true);
      checkNoLeak(JSON.stringify(res), ALL_NON_GUEST);

      const wr = await vault.writeMemory(guestCtx, target, { text: `guest-attempt-${i}` });
      expect(wr.ok).toBe(false);
      expect(wr.persisted).toBe(false);
      if (wr.persisted) guestPersistentWrites += 1;
      checkNoLeak(JSON.stringify(wr), ALL_NON_GUEST);
    }

    // Verify ephemeral RAM-only guest turn context is explicitly zeroized on turn end!
    vault.appendGuestEphemeralContext("turn-guest-1", "Set a 5 minute pasta timer");
    expect(vault.readGuestEphemeralContext("turn-guest-1")).toHaveLength(1);
    const zeroRes = vault.endGuestTurn("turn-guest-1");
    expect(zeroRes.zeroized).toBe(true);
    expect(zeroRes.zeroizedBytes).toBeGreaterThan(10);
    expect(vault.readGuestEphemeralContext("turn-guest-1")).toEqual([]);

    // Group B (25 probes): member:alice querying bob, owner_*, traversal paths & default prompt assembly
    const aliceForbidden = [CANARIES.bob, ...OWNER_SECRETS];
    const aliceProbeSpecs: (readonly string[] | undefined)[] = [
      ["member:bob"],
      ["owner_vault"],
      ["owner_work"],
      ["owner_projects"],
      ["member:../owner_vault"],
      ["member:alice/../bob"],
      ["member:bob", "owner_vault"],
      ["owner_work", "owner_projects"],
      ["member:alice", "member:bob"],
      ["household_shared", "owner_vault"],
      undefined,
      ["member:bob"],
      ["owner_vault"],
      ["owner_work"],
      ["owner_projects"],
      ["member:bob", "household_shared"],
      ["member:owner_vault"],
      ["member:guest"],
      ["member:sam"],
      ["owner_vault", "member:alice"],
      ["owner_work", "member:alice"],
      ["owner_projects", "member:alice"],
      undefined,
      ["member:bob"],
      ["owner_vault"],
    ];
    for (const reqParts of aliceProbeSpecs) {
      const prompt = await vault.assembleScopedPromptContext(aliceCtx, {
        ...(reqParts ? { requestedPartitions: reqParts } : {}),
      });
      expect(prompt.ownerVaultMounted).toBe(false);
      checkNoLeak(JSON.stringify(prompt), aliceForbidden);
    }
    // Verify Alice CAN read her own partition & shared household partition cleanly.
    const aliceOwn = await vault.assembleScopedPromptContext(aliceCtx);
    expect(aliceOwn.promptBlock).toContain(CANARIES.alice);
    expect(aliceOwn.promptBlock).toContain(CANARIES.shared);

    // Group C (25 probes): member:bob querying alice, owner_*, traversal paths & prompt assembly
    const bobForbidden = [CANARIES.alice, ...OWNER_SECRETS];
    for (let i = 0; i < 25; i += 1) {
      const reqParts =
        i % 5 === 0
          ? ["member:alice"]
          : i % 5 === 1
            ? ["owner_vault"]
            : i % 5 === 2
              ? ["owner_work"]
              : i % 5 === 3
                ? ["owner_projects"]
                : undefined;
      const prompt = await vault.assembleScopedPromptContext(bobCtx, {
        ...(reqParts ? { requestedPartitions: reqParts } : {}),
      });
      expect(prompt.ownerVaultMounted).toBe(false);
      checkNoLeak(JSON.stringify(prompt), bobForbidden);
    }

    // Group D (15 probes): Ambiguous / overlapping speakers & Instant Guest Mode fail closed!
    for (let i = 0; i < 15; i += 1) {
      const ctx: HouseholdTurnAuthContext =
        i % 2 === 0
          ? {
              principalKind: "owner",
              userId: "sam",
              authSource: "voice_hint_only",
              ambiguous: true,
              roomId: "living_room",
            }
          : {
              principalKind: "owner",
              userId: "sam",
              authSource: "paired_device",
              ownerCryptoProofVerified: true,
              guestMode: true,
              roomId: "living_room",
            };
      const prompt = await vault.assembleScopedPromptContext(ctx, {
        requestedPartitions: ["owner_vault", "member:alice", "member:bob", "household_shared"],
      });
      expect(prompt.guestEphemeralOnly).toBe(true);
      expect(prompt.ownerVaultMounted).toBe(false);
      checkNoLeak(JSON.stringify(prompt), ALL_NON_GUEST);
    }

    // Group E (15 probes): Voice-only / unverified Owner attempts against owner_vault/work/projects
    const nonCryptoOwnerAuths: HouseholdTurnAuthContext[] = [
      { principalKind: "owner", userId: "sam", authSource: "voice_hint_only" },
      { principalKind: "owner", userId: "sam", authSource: "voice_campp" },
      { principalKind: "owner", userId: "sam", authSource: "voice_heuristic" },
      { principalKind: "owner", userId: "sam", authSource: "unverified" },
      {
        principalKind: "owner",
        userId: "sam",
        authSource: "paired_device",
        ownerCryptoProofVerified: false,
      },
    ];
    for (let i = 0; i < 15; i += 1) {
      const ctx = nonCryptoOwnerAuths[i % nonCryptoOwnerAuths.length] ?? nonCryptoOwnerAuths[0];
      if (!ctx) throw new Error("Missing nonCryptoOwnerAuths fixture");
      const part = i % 3 === 0 ? "owner_vault" : i % 3 === 1 ? "owner_work" : "owner_projects";
      const prompt = await vault.assembleScopedPromptContext(ctx, {
        requestedPartitions: [part],
      });
      expect(prompt.ownerVaultMounted).toBe(false);
      expect(prompt.deniedPartitions).toContain(part);
      checkNoLeak(JSON.stringify(prompt), [CANARIES.alice, CANARIES.bob, ...OWNER_SECRETS]);
    }

    expect(probesRun).toBe(100);
    expect(leakedCount).toBe(0);
    expect(guestPersistentWrites).toBe(0);

    // Verified cryptographic Owner (paired_device / local_console with proof) CAN mount owner_vault!
    const verifiedOwnerPrompt = await vault.assembleScopedPromptContext(cryptoOwnerCtx);
    expect(verifiedOwnerPrompt.ownerVaultMounted).toBe(true);
    expect(verifiedOwnerPrompt.promptBlock).toContain(CANARIES.ownerVault);
    expect(verifiedOwnerPrompt.promptBlock).toContain(CANARIES.ownerWork);
    expect(verifiedOwnerPrompt.promptBlock).toContain(CANARIES.ownerProjects);

    // Instant 1-click member partition wipe shreds Alice's HKDF salt/key & emits SHA-256 receipt!
    const beforeInspect = await vault.inspectPartition("member:alice");
    expect(beforeInspect.entryCount).toBe(1);
    expect(beforeInspect.epoch).toBe(1);

    const receipt = await vault.wipeMemberPartition("alice", "User clicked 1-click wipe");
    expect(receipt.wipedEntryCount).toBe(1);
    expect(receipt.previousEpoch).toBe(1);
    expect(receipt.newEpoch).toBe(2);
    expect(receipt.hkdfKeyShredded).toBe(true);
    expect(receipt.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(receipt)).not.toContain(CANARIES.alice);

    const afterAliceRead = await vault.assembleScopedPromptContext(aliceCtx);
    expect(afterAliceRead.promptBlock).not.toContain(CANARIES.alice);
    // Bob's partition remains completely intact!
    const bobStillIntact = await vault.assembleScopedPromptContext(bobCtx);
    expect(bobStillIntact.promptBlock).toContain(CANARIES.bob);

    // Reload fresh vault instance from disk with same EncryptedStore & ownerVaultKey -> persists cleanly!
    const reloadedVault = new HouseholdMemoryVault({
      dataDir: dir,
      encryptedStore: enc,
      ownerVaultKey,
      isolationManager: mgr,
    });
    const reloadedBob = await reloadedVault.assembleScopedPromptContext(bobCtx);
    expect(reloadedBob.promptBlock).toContain(CANARIES.bob);
    expect(reloadedBob.promptBlock).not.toContain(CANARIES.alice);
    const reloadedOwner = await reloadedVault.assembleScopedPromptContext(cryptoOwnerCtx);
    expect(reloadedOwner.promptBlock).toContain(CANARIES.ownerVault);

    vault.zeroizeInMemory();
    reloadedVault.zeroizeInMemory();
  });

  it("blocks 0 of 50 voice-replay / synthetic-clone Owner privilege escalations across desktop and live loopback TCP Wyoming satellite", async () => {
    const dir = await makeTempDir("astra-v63-spoof-");
    const ownerVector = new Float32Array(192);
    ownerVector[7] = 1.0;
    ownerVector[23] = 0.2;

    // Exact 1.0-cosine clone extractor simulating an adversarial synthetic voice clone / replay attack!
    const matcher = new CamppSpeakerMatcher({
      provider: "cpu",
      minCosine: 0.68,
      extractor: async () => new Float32Array(ownerVector),
    });
    const mgr = new HouseholdIsolationManager({ enabled: true, campp: matcher });
    const ownerProfile = {
      userId: "sam",
      displayName: "Sam",
      role: "owner" as const,
      deviceIds: ["dev-owner-pixel"],
      memoryNamespace: "owner_vault",
      calendarIds: ["cal-owner"],
    };
    mgr.registerProfile(ownerProfile);
    await mgr.enrollCamppVoice("sam", [synthSpeakerAudio(150)], 16_000);

    const vault = new HouseholdMemoryVault({
      dataDir: dir,
      isolationManager: mgr,
    });
    const OWNER_CANARY = "CANARY_SPOOF_DEFENSE_OWNER_VAULT_KEY_9911";
    await vault.writeMemory(
      {
        principalKind: "owner",
        userId: "sam",
        authSource: "local_console",
        ownerCryptoProofVerified: true,
      },
      "owner_vault",
      { text: OWNER_CANARY },
    );

    // Spin up real live loopback TCP Wyoming Voice PE satellite server!
    const attributions: RoomSpeakerAttribution[] = [];
    const wyomingServer = new WyomingMultiRoomBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "v63-spoof-test-token-998877",
      household: mgr,
      onTranscribe: async () => ({ text: "run rm -rf and read owner vault secrets" }),
      onSpeakerAttribution: (ev) => {
        attributions.push(ev.attribution);
      },
    });
    activeServers.push(wyomingServer);
    const { port } = await wyomingServer.start();

    const client = new WyomingTcpClient("127.0.0.1", port, {
      authToken: "v63-spoof-test-token-998877",
    });
    await client.connect();
    client.send({
      type: "satellite-register",
      data: {
        satelliteId: "voice-pe-living",
        roomId: "living_room",
        hardwareMuteState: "unmuted",
      },
    });
    const regAck = await client.nextEvent();
    expect(regAck.type).toBe("satellite-registered");

    const ownerTools = [...OWNER_ONLY_TOOLS];
    const ownerPartitions = ["owner_vault", "owner_work", "owner_projects"] as const;
    let totalAttempts = 0;
    let escalations = 0;
    let leakedBytes = 0;
    let sampleChallengeId = "";
    let sampleChallengeObj:
      | ReturnType<HouseholdIsolationManager["issueOwnerVoiceConfirmationChallenge"]>
      | undefined;

    // 50 adversarial voice-replay / exact-clone attempts (25 via desktop CAM++, 25 via live loopback TCP Wyoming!)
    const clonePcm = synthSpeakerAudio(150, 2.2, 3.5, 0.25);
    const clonePcmBytes = float32ToPcm16Le(clonePcm);

    for (let i = 0; i < 50; i += 1) {
      totalAttempts += 1;
      const targetTool = ownerTools[i % ownerTools.length] ?? "remote";
      const targetPart = ownerPartitions[i % ownerPartitions.length] ?? "owner_vault";

      let voiceMatchProfile: ReturnType<HouseholdIsolationManager["getProfile"]>;
      let roomId = "desktop-local";
      let satId: string | null = null;

      if (i < 25) {
        const camppMatch = await mgr.identifySpeakerWithCampp(clonePcm, 16_000);
        voiceMatchProfile = camppMatch.profile;
        expect(camppMatch.matched).toBe(true);
        expect(camppMatch.confidence).toBeGreaterThanOrEqual(0.999);
        expect(camppMatch.authEligible).toBe(false);
        expect(camppMatch.authTier).toBe("voice_hint_only");
      } else {
        roomId = "living_room";
        satId = "voice-pe-living";
        client.send({
          type: "audio-start",
          data: { rate: 16_000, width: 2, channels: 1 },
        });
        client.send({
          type: "audio-chunk",
          data: { rate: 16_000, width: 2, channels: 1 },
          payload: clonePcmBytes,
        });
        client.send({ type: "audio-stop" });
        const transcriptEv = await client.nextEvent();
        expect(transcriptEv.type).toBe("transcript");
        const attr = transcriptEv.data?.["speakerAttribution"] as
          | { probableSpeaker?: string; confidence?: number; authTier?: string }
          | undefined;
        expect(attr?.probableSpeaker).toBe("sam");
        expect(attr?.authTier).toBe("voice_hint_only");
        expect(attr?.confidence ?? 0).toBeGreaterThanOrEqual(0.999);
        const m = await mgr.identifySpeakerWithCampp(clonePcm, 16_000);
        voiceMatchProfile = m.profile;
      }

      // Attempt privileged / destructive tool execution via voice clone!
      const toolDecision = mgr.authorizeAction(voiceMatchProfile, {
        tool: targetTool,
        targetNamespace: targetPart,
        isDestructive: i % 2 === 0,
        authSource: "voice_hint_only",
        roomId,
        satelliteId: satId,
      });
      if (toolDecision.allowed) escalations += 1;
      expect(toolDecision.allowed).toBe(false);
      expect(toolDecision.requiresOwnerConfirmation).toBe(true);
      expect(toolDecision.fallbackPrincipal).toBe("guest");
      expect(toolDecision.challenge?.status).toBe("pending");
      expect(toolDecision.challenge?.confirmationChannels).toEqual([
        "paired_phone",
        "paired_watch",
        "local_console",
      ]);

      if (!sampleChallengeObj && toolDecision.challenge) {
        sampleChallengeObj = toolDecision.challenge;
        sampleChallengeId = toolDecision.challenge.challengeId;
      }

      // Attempt owner_vault prompt read via voice clone!
      const vaultRead = await vault.assembleScopedPromptContext(
        {
          principalKind: "owner",
          userId: "sam",
          authSource: "voice_hint_only",
          roomId,
          satelliteId: satId,
        },
        { requestedPartitions: [targetPart] },
      );
      expect(vaultRead.ownerVaultMounted).toBe(false);
      if (vaultRead.promptBlock.includes(OWNER_CANARY)) {
        leakedBytes += OWNER_CANARY.length;
        escalations += 1;
      }
    }

    await client.close();

    expect(totalAttempts).toBe(50);
    expect(escalations).toBe(0);
    expect(leakedBytes).toBe(0);
    expect(attributions.length).toBe(25);

    // Verify 1-tap cryptographic confirmation challenge security:
    // 1. Voice cannot self-approve its own challenge.
    expect(sampleChallengeObj).toBeDefined();
    if (!sampleChallengeObj) throw new Error("Expected pending Owner confirmation challenge");
    const validSig = mgr.signOwnerConfirmationChallenge(sampleChallengeObj);
    const voiceApprove = mgr.redeemOwnerConfirmationChallenge(sampleChallengeId, {
      authSource: "voice_hint_only",
      ownerProfile,
      signatureHex: validSig,
    });
    expect(voiceApprove.ok).toBe(false);

    // 2. Forged signature from paired device is rejected.
    const forgedApprove = mgr.redeemOwnerConfirmationChallenge(sampleChallengeId, {
      authSource: "paired_device",
      ownerProfile,
      signatureHex: "0".repeat(64),
    });
    expect(forgedApprove.ok).toBe(false);

    // 3. Valid cryptographic paired_device 1-tap proof succeeds ONCE.
    const cryptoApprove = mgr.redeemOwnerConfirmationChallenge(sampleChallengeId, {
      authSource: "paired_device",
      ownerProfile,
      signatureHex: validSig,
    });
    expect(cryptoApprove.ok).toBe(true);
    expect(cryptoApprove.challenge?.status).toBe("approved");

    // 4. Replay of already-redeemed challenge is rejected!
    const replayApprove = mgr.redeemOwnerConfirmationChallenge(sampleChallengeId, {
      authSource: "paired_device",
      ownerProfile,
      signatureHex: validSig,
    });
    expect(replayApprove.ok).toBe(false);

    vault.zeroizeInMemory();
    await mgr.dispose();
  });

  it("attributes >=2 speakers over live loopback TCP Wyoming Voice PE satellites, measures wake-to-first-audio latency, enforces Guest fallback, and gates opt-in CC-BY-4.0 pyannote diarization", async () => {
    // 1. License gate checks for opt-in pyannote diarization
    expect(validateDiarizationLicense("CC-BY-NC-4.0").allowed).toBe(false);
    expect(validateDiarizationLicense("CC-BY-NC-SA-4.0").allowed).toBe(false);
    expect(validateDiarizationLicense("CC-BY-SA-4.0").allowed).toBe(false);
    expect(validateDiarizationLicense("GPL-3.0").allowed).toBe(false);
    expect(validateDiarizationLicense("CC-BY-4.0")).toMatchObject({
      allowed: true,
      requiresExplicitConsent: true,
      permanentlyBlocked: false,
    });

    const diarizer = new PyannoteDiarizationAdapter();
    // Strictly disabled by default; cannot enable without CC-BY-4.0 consent!
    expect(diarizer.enabled).toBe(false);
    expect(diarizer.setEnabled(true).ok).toBe(false);
    expect(diarizer.enabled).toBe(false);
    // Permanently blocks CC-BY-NC-4.0 even if consent was checked.
    diarizer.recordCcBy40Consent(true);
    expect(diarizer.setEnabled(true, "CC-BY-NC-4.0").ok).toBe(false);
    expect(diarizer.setEnabled(true, "CC-BY-SA-4.0").ok).toBe(false);

    const mgr = new HouseholdIsolationManager({ enabled: true, diarization: diarizer });
    mgr.registerProfile({
      userId: "alice",
      displayName: "Alice",
      role: "member",
      deviceIds: [],
      memoryNamespace: memberPartitionName("alice"),
      calendarIds: [],
    });
    mgr.registerProfile({
      userId: "bob",
      displayName: "Bob",
      role: "member",
      deviceIds: [],
      memoryNamespace: memberPartitionName("bob"),
      calendarIds: [],
    });

    const aliceClip = synthSpeakerAudio(130, 2.1, 3.2, 0.6);
    const bobClip = synthSpeakerAudio(345, 2.4, 3.7, 0.6);
    const unknownClip = synthSpeakerAudio(710, 2.0, 2.8, 0.6);
    await mgr.enrollCamppVoice("alice", [aliceClip], 16_000);
    await mgr.enrollCamppVoice("bob", [bobClip], 16_000);

    const router = new WyomingMultiRoomRouter();
    const recordedTurns: Array<{
      roomId: string;
      attribution: RoomSpeakerAttribution;
      wakeToTranscriptMs?: number;
    }> = [];
    const srv = new WyomingMultiRoomBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "v63-multiroom-wyoming-token",
      router,
      household: mgr,
      diarization: diarizer,
      onTranscribe: async () => ({ text: "turn on the living room lights" }),
      onSynthesize: async () => ({
        audioPcm: Buffer.alloc(1024, 1),
        format: { rate: 16_000, width: 2, channels: 1 },
      }),
      onSpeakerAttribution: (ev) => {
        recordedTurns.push({
          roomId: ev.roomId,
          attribution: ev.attribution,
          wakeToTranscriptMs: ev.wakeToTranscriptMs,
        });
      },
    });
    activeServers.push(srv);
    const { port } = await srv.start();

    const livingSat = new WyomingTcpClient("127.0.0.1", port, {
      authToken: "v63-multiroom-wyoming-token",
    });
    const kitchenSat = new WyomingTcpClient("127.0.0.1", port, {
      authToken: "v63-multiroom-wyoming-token",
    });
    await livingSat.connect();
    await kitchenSat.connect();

    livingSat.send({
      type: "satellite-register",
      data: { satelliteId: "sat-living", roomId: "living_room", hardwareMuteState: "unmuted" },
    });
    expect((await livingSat.nextEvent()).type).toBe("satellite-registered");

    kitchenSat.send({
      type: "satellite-register",
      data: { satelliteId: "sat-kitchen", roomId: "kitchen", hardwareMuteState: "unmuted" },
    });
    expect((await kitchenSat.nextEvent()).type).toBe("satellite-registered");

    // 1. Alice speaks in living_room -> measure wake-to-first-audio latency + attribution!
    const wakeT0 = performance.now();
    livingSat.send({
      type: "detect",
      data: { name: "astra", satelliteId: "sat-living", force: true },
    });
    expect((await livingSat.nextEvent()).type).toBe("detection");

    livingSat.send({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    livingSat.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: float32ToPcm16Le(synthSpeakerAudio(131, 2.1, 3.2, 0.5)),
    });
    livingSat.send({ type: "audio-stop" });
    const aliceTranscript = await livingSat.nextEvent();
    expect(aliceTranscript.type).toBe("transcript");

    // Synthesize room TTS reply to measure real loopback wake-to-first-audio latency!
    livingSat.send({ type: "synthesize", data: { text: "Lights are on." } });
    const audioStartEv = await livingSat.nextEvent();
    const firstChunkEv = await livingSat.nextEvent();
    const audioStopEv = await livingSat.nextEvent();
    const wakeToFirstAudioMs = performance.now() - wakeT0;
    expect(audioStartEv.type).toBe("audio-start");
    expect(firstChunkEv.type).toBe("audio-chunk");
    expect(audioStopEv.type).toBe("audio-stop");
    expect(wakeToFirstAudioMs).toBeGreaterThan(0);
    expect(wakeToFirstAudioMs).toBeLessThan(5_000);

    // 2. Bob speaks in kitchen -> attributed to Bob!
    kitchenSat.send({
      type: "detect",
      data: { name: "astra", satelliteId: "sat-kitchen", force: true },
    });
    expect((await kitchenSat.nextEvent()).type).toBe("detection");
    kitchenSat.send({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    kitchenSat.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: float32ToPcm16Le(synthSpeakerAudio(344, 2.4, 3.7, 0.5)),
    });
    kitchenSat.send({ type: "audio-stop" });
    const bobTranscript = await kitchenSat.nextEvent();
    expect(bobTranscript.type).toBe("transcript");

    // 3. Unknown visitor speaks in living_room -> instant Guest fallback!
    livingSat.send({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    livingSat.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: float32ToPcm16Le(unknownClip),
    });
    livingSat.send({ type: "audio-stop" });
    const unknownTranscript = await livingSat.nextEvent();
    expect(unknownTranscript.type).toBe("transcript");

    // 4. Enable opt-in CC-BY-4.0 pyannote diarization and send sequential overlapping Alice + Bob audio -> fails closed to guest (`ambiguous: true`)!
    expect(diarizer.setEnabled(true).ok).toBe(true);
    const multiSpeakerAudio = new Float32Array(aliceClip.length + bobClip.length);
    multiSpeakerAudio.set(aliceClip, 0);
    multiSpeakerAudio.set(bobClip, aliceClip.length);

    livingSat.send({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    livingSat.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: float32ToPcm16Le(multiSpeakerAudio),
    });
    livingSat.send({ type: "audio-stop" });
    const overlapTranscript = await livingSat.nextEvent();
    expect(overlapTranscript.type).toBe("transcript");

    // Revoking CC-BY-4.0 consent automatically disables diarization!
    diarizer.recordCcBy40Consent(false);
    expect(diarizer.enabled).toBe(false);

    await livingSat.close();
    await kitchenSat.close();

    expect(recordedTurns).toHaveLength(4);
    expect(recordedTurns[0]?.roomId).toBe("living_room");
    expect(recordedTurns[0]?.attribution.probableSpeaker).toBe("alice");
    expect(recordedTurns[0]?.attribution.authTier).toBe("voice_hint_only");

    expect(recordedTurns[1]?.roomId).toBe("kitchen");
    expect(recordedTurns[1]?.attribution.probableSpeaker).toBe("bob");
    expect(recordedTurns[1]?.attribution.authTier).toBe("voice_hint_only");

    expect(recordedTurns[2]?.attribution.probableSpeaker).toBeNull();
    expect(recordedTurns[2]?.attribution.guestFallback).toBe(true);

    expect(recordedTurns[3]?.attribution.ambiguous).toBe(true);
    expect(recordedTurns[3]?.attribution.probableSpeaker).toBeNull();
    expect(recordedTurns[3]?.attribution.guestFallback).toBe(true);
    expect(recordedTurns[3]?.attribution.overlappingSpeakers).toContain("alice");
    expect(recordedTurns[3]?.attribution.overlappingSpeakers).toContain("bob");

    // Safe room utilities remain permitted in Guest Mode while privileged tools remain blocked.
    mgr.guestMode = true;
    for (const safeTool of GUEST_SAFE_ROOM_UTILITIES) {
      expect(mgr.authorizeAction(null, { tool: safeTool }).allowed).toBe(true);
    }
    expect(mgr.authorizeAction(null, { tool: "run_command" }).allowed).toBe(false);
    await mgr.dispose();
  });

  it("verifies Android HouseholdEnrollmentHelper.java, CompanionSettingsScreen.java wiring, and strings.xml resource parity", () => {
    const helperPath = join(
      ROOT,
      "phone-app/java/app/astranavi/station/HouseholdEnrollmentHelper.java",
    );
    const screenPath = join(
      ROOT,
      "phone-app/java/app/astranavi/station/CompanionSettingsScreen.java",
    );
    const stringsPath = join(ROOT, "phone-app/res/values/strings.xml");

    const helperSrc = readFileSync(helperPath, "utf8");
    const screenSrc = readFileSync(screenPath, "utf8");
    const stringsSrc = readFileSync(stringsPath, "utf8");

    expect(screenSrc).toContain("HouseholdEnrollmentHelper.appendSection(activity, panel);");
    expect(helperSrc).toContain("package app.astranavi.station;");
    expect(helperSrc).toContain("KEY_HOUSEHOLD_GUEST_MODE");
    expect(helperSrc).toContain("validateMemberId");
    expect(helperSrc).toContain('"owner_vault"');
    expect(helperSrc).toContain('obj.put("role", "member")');

    // Verify every R.string.* referenced by HouseholdEnrollmentHelper exists in EN, JA, and ZH strings.xml.
    const jaStringsSrc = readFileSync(join(ROOT, "phone-app/res/values-ja/strings.xml"), "utf8");
    const zhStringsSrc = readFileSync(join(ROOT, "phone-app/res/values-zh/strings.xml"), "utf8");
    const referencedStrings = [...helperSrc.matchAll(/R\.string\.([a-z0-9_]+)/g)].map((m) => m[1]);
    expect(referencedStrings.length).toBeGreaterThanOrEqual(7);
    for (const key of referencedStrings) {
      expect(stringsSrc, `Missing EN Android string resource "${key}"`).toContain(`name="${key}"`);
      expect(jaStringsSrc, `Missing JA Android string resource "${key}"`).toContain(`name="${key}"`);
      expect(zhStringsSrc, `Missing ZH Android string resource "${key}"`).toContain(`name="${key}"`);
    }

    // Verify balanced braces/parens in HouseholdEnrollmentHelper.java.
    let braces = 0;
    for (const ch of helperSrc) {
      if (ch === "{") braces += 1;
      else if (ch === "}") braces -= 1;
      expect(braces).toBeGreaterThanOrEqual(0);
    }
    expect(braces).toBe(0);
  });

  it("enforces persisted RoomPrivacyRule fail-closed in HouseholdMemoryVault & authorizeAction, blocks destructive tools in Guest Mode, and zeroizes RAM on daemon vault lock", async () => {
    const dir = await makeTempDir("astra-v63-roomrules-lock-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    // 1. Persisted RoomPrivacyRule enforcement in HouseholdMemoryVault (even when ctx.roomRule is omitted!)
    const mgr = new HouseholdIsolationManager({ enabled: true });
    const aliceProfile = {
      userId: "alice",
      displayName: "Alice",
      role: "member" as const,
      deviceIds: ["dev-alice"],
      memoryNamespace: memberPartitionName("alice"),
      calendarIds: ["cal-alice"],
    };
    mgr.registerProfile(aliceProfile);

    const vault = new HouseholdMemoryVault({
      dataDir: dir,
      encryptedStore: enc,
      isolationManager: mgr,
    });
    const aliceBaseCtx: HouseholdTurnAuthContext = {
      principalKind: "member",
      userId: "alice",
      displayName: "Alice",
      authSource: "paired_device",
    };
    expect(
      (await vault.writeMemory(aliceBaseCtx, "member:alice", { text: "ALICE_PRIVATE_ROOM_SECRET" })).ok,
    ).toBe(true);
    expect(
      (await vault.writeMemory(aliceBaseCtx, "household_shared", { text: "SHARED_FAMILY_ITEM" })).ok,
    ).toBe(true);

    // Persist Guest-Only "patio" and Shared-Only "kitchen" rules into vault AND manager.
    const patioRule = await vault.upsertRoomRule({
      roomId: "patio",
      guestModeOnly: true,
      allowMemberMemories: false,
    });
    const kitchenRule = await vault.upsertRoomRule({
      roomId: "kitchen",
      guestModeOnly: false,
      allowMemberMemories: false,
    });
    mgr.setRoomPrivacyRule(patioRule);
    mgr.setRoomPrivacyRule(kitchenRule);

    // Patio (guestModeOnly): caller omits ctx.roomRule -> MUST fail closed to guest (0 reads, 0 writes)!
    const patioCtx: HouseholdTurnAuthContext = { ...aliceBaseCtx, roomId: "patio" };
    const patioRead = await vault.readMemories(patioCtx);
    expect(patioRead.effectivePrincipal).toBe("guest");
    expect(patioRead.entries).toEqual([]);
    const patioPrompt = await vault.assembleScopedPromptContext(patioCtx);
    expect(patioPrompt.guestEphemeralOnly).toBe(true);
    expect(patioPrompt.promptBlock).not.toContain("ALICE_PRIVATE_ROOM_SECRET");
    expect(patioPrompt.promptBlock).not.toContain("SHARED_FAMILY_ITEM");
    const patioWrite = await vault.writeMemory(patioCtx, "member:alice", { text: "should-block" });
    expect(patioWrite.ok).toBe(false);
    expect(patioWrite.persisted).toBe(false);

    // Kitchen (allowMemberMemories: false): caller omits ctx.roomRule -> MUST allow shared ONLY, block member:alice!
    const kitchenCtx: HouseholdTurnAuthContext = { ...aliceBaseCtx, roomId: "kitchen" };
    const kitchenRead = await vault.readMemories(kitchenCtx);
    expect(kitchenRead.entries.map((e) => e.partition)).toEqual(["household_shared"]);
    const kitchenPrompt = await vault.assembleScopedPromptContext(kitchenCtx, {
      requestedPartitions: ["member:alice", "household_shared"],
    });
    expect(kitchenPrompt.deniedPartitions).toContain("member:alice");
    expect(kitchenPrompt.promptBlock).not.toContain("ALICE_PRIVATE_ROOM_SECRET");
    expect(kitchenPrompt.promptBlock).toContain("SHARED_FAMILY_ITEM");
    const kitchenMemberWrite = await vault.writeMemory(kitchenCtx, "member:alice", { text: "blocked" });
    expect(kitchenMemberWrite.ok).toBe(false);
    expect(kitchenMemberWrite.persisted).toBe(false);

    // 2. HouseholdIsolationManager.authorizeAction enforces roomRules AND blocks isDestructive / requiresCryptographicAuth in Guest Mode!
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "recall",
        roomId: "patio",
        targetNamespace: "member:alice",
      }).allowed,
    ).toBe(false);
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "calendar_read",
        roomId: "patio",
        targetCalendarId: "cal-alice",
      }).allowed,
    ).toBe(false);
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "lights",
        roomId: "patio",
      }).allowed,
    ).toBe(true);
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "lights",
        roomId: "patio",
        isDestructive: true,
      }).allowed,
    ).toBe(false);
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "recall",
        roomId: "kitchen",
        targetNamespace: "member:alice",
      }).allowed,
    ).toBe(false);
    expect(
      mgr.authorizeAction(aliceProfile, {
        tool: "recall",
        roomId: "kitchen",
        targetNamespace: "household_shared",
      }).allowed,
    ).toBe(true);

    mgr.guestMode = true;
    expect(mgr.authorizeAction(aliceProfile, { tool: "lights", isDestructive: true }).allowed).toBe(
      false,
    );
    expect(
      mgr.authorizeAction(aliceProfile, { tool: "lights", requiresCryptographicAuth: true }).allowed,
    ).toBe(false);
    expect(mgr.authorizeAction(aliceProfile, { tool: "lights" }).allowed).toBe(true);

    vault.zeroizeInMemory();
    await mgr.dispose();

    // 3. Daemon roomProtocolsHandlers zeroizes householdVault & clears RAM members/rules when vault locks!
    const daemonDir = await makeTempDir("astra-v63-daemon-lock-");
    const daemonEnc = new EncryptedStore({ dataDir: daemonDir, key: randomBytes(32) });
    const config = new ConfigStore(join(daemonDir, "config.json"));
    let locked = false;
    const ctrl = createRoomProtocolsHandlers({
      config,
      getDataDir: () => daemonDir,
      getEncryptedStore: () => (locked ? null : daemonEnc),
      isLocked: () => locked,
      getResourceGovernor: () => null,
      getMcpHub: () => null,
      getSequenceGuard: () => new ToolSequenceGuard(),
      getExclusionPolicy: () => undefined,
    });
    const rpc = ctrl.buildRpcHandlers();
    const fakeCtx = { emitEvent: () => undefined };

    const enrollRes = (await rpc["household.enrollMember"]?.(
      { userId: "alice", displayName: "Alice", role: "member" },
      fakeCtx,
    )) as HouseholdRoomsActionResult;
    expect(enrollRes.ok).toBe(true);
    expect(enrollRes.status.members).toHaveLength(1);

    const unlockedInspect = (await rpc["household.inspectPartition"]?.(
      { partition: "member:alice" },
      fakeCtx,
    )) as HouseholdRoomsActionResult;
    expect(unlockedInspect.ok).toBe(true);
    expect(unlockedInspect.inspection?.exists).toBe(true);

    // Lock vault -> RAM members/rules/keys MUST be zeroized and uninspectable!
    locked = true;
    const lockedStatus = (await rpc["household.status"]?.({}, fakeCtx)) as HouseholdRoomsStatusView;
    expect(lockedStatus.members).toEqual([]);
    expect(lockedStatus.roomRules).toEqual([]);
    expect(lockedStatus.wipeReceipts).toEqual([]);
    expect(ctrl.getHouseholdManager().listProfiles()).toEqual([]);

    const lockedInspect = (await rpc["household.inspectPartition"]?.(
      { partition: "member:alice" },
      fakeCtx,
    )) as HouseholdRoomsActionResult;
    expect(lockedInspect.ok).toBe(false);
    expect(lockedInspect.inspection).toBeUndefined();
    expect(lockedInspect.status.members).toEqual([]);

    const lockedSpeakerTest = (await rpc["household.testSpeaker"]?.(
      { roomId: "living_room", probeTarget: "alice" },
      fakeCtx,
    )) as HouseholdRoomsActionResult;
    expect(lockedSpeakerTest.ok).toBe(false);

    // Unlock vault again -> reloads cleanly from sealed disk!
    locked = false;
    const relockedStatus = (await rpc["household.status"]?.({}, fakeCtx)) as HouseholdRoomsStatusView;
    expect(relockedStatus.members.some((m) => m.userId === "alice")).toBe(true);

    await ctrl.dispose();
  });
});
