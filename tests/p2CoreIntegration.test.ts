import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLOUD_PROFILE_CARD_SEALED_FILE } from "../src/core/cloudProfileCard.ts";
import { COMMUNITY_PUBLISHER_KEYS_FILE } from "../src/core/communityPublisherKeys.ts";
import { PROFILE_STATE_FILES } from "../src/core/profileBackup.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
} from "../src/core/supportBundle.ts";
import { isWasmPluginKvFileName, wasmPluginKvFileName } from "../src/core/wasmPluginKv.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { buildAppPageCspHeader } from "../src/main/windowSecurity.ts";
import { COMMUNITY_PUBLISHER_RPC_METHODS } from "../src/shared/wasmCommunityIpc.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 2 core integration wiring", () => {
  it("wires S-6b, R-7, V-6b, O-1b, O-3b, O-4, O-5, O-6, and dailyRituals nested/flat normalization on AstraDaemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-p2-core-int-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "p2-core-integration-passphrase",
    });

    await daemon.start();
    try {
      // S-6b: CloudProfileCardStore is sealed, default-OFF, manual-only via RPC
      const card = daemon.getCloudProfileCard();
      expect(card).not.toBeNull();
      expect(card?.sealed).toBe(true);
      expect(card?.isEnabled()).toBe(false);
      expect(PROFILE_STATE_FILES).toContain(CLOUD_PROFILE_CARD_SEALED_FILE);

      await expect(
        daemon.invokeRpc("cloudProfileCard.set", {
          source: "learner",
          displayName: "ShouldReject",
        }),
      ).rejects.toThrow(/manual_owner_input/i);

      const updated = (await daemon.invokeRpc("cloudProfileCard.set", {
        enabled: true,
        displayName: "Captain",
        tonePreferences: "Concise and direct",
        staticBio: "Systems engineer",
      })) as {
        state: { enabled: boolean; fields: { displayName: string } };
        preview: { scrubbedText: string; scrubbedBytes: number };
      };
      expect(updated.state.enabled).toBe(true);
      expect(updated.state.fields.displayName).toBe("Captain");
      expect(updated.preview.scrubbedBytes).toBeGreaterThan(0);
      expect(existsSync(join(dataDir, CLOUD_PROFILE_CARD_SEALED_FILE))).toBe(true);
      expect(existsSync(join(dataDir, "cloud-profile-card.json"))).toBe(false);

      await daemon.invokeRpc("cloudProfileCard.clear", {});
      expect(card?.isEnabled()).toBe(false);

      // R-7: ModelRouter has GameWatch & ResourceGovernor wired; LAN failover is default-OFF
      const router = daemon.getModelRouter();
      expect(router).not.toBeNull();
      expect(router?.getGameModeLanFailover()).toBeNull();
      expect(daemon.getManagedLlamaServer()).toBeNull();

      // O-1b & O-6: Interactive browser actions strictly default-OFF on both bridge and background hands
      expect(daemon.getSemanticBridgeStack()?.interactiveBrowserActionsEnabled).toBe(false);
      expect(daemon.getBackgroundBrowserHands()?.interactiveBrowserActionsEnabled).toBe(false);

      // O-4: SemanticContextPulse instantiated default-OFF & sidecar HybridVisualGrounder wired into Sight/Reach
      const pulse = daemon.getContextPulse();
      expect(pulse).not.toBeNull();
      expect(pulse?.isEnabled()).toBe(false);
      expect(daemon.getVisualGrounder()).not.toBeNull();
      expect(daemon.getSight()?.hasVisualGrounder()).toBe(true);
      expect(daemon.getReach()?.handsServices.visualGrounder).toBe(daemon.getVisualGrounder());

      // O-5: Recovery proposal approval/rejection RPCs wired cleanly
      const approveRes = (await daemon.invokeRpc("mission.approveRecoveryProposal", {
        missionId: "missing-mission",
        proposalId: "missing-proposal",
      })) as { ok: boolean; reason?: string };
      expect(approveRes.ok).toBe(false);
      const rejectRes = (await daemon.invokeRpc("mission.rejectRecoveryProposal", {
        missionId: "missing-mission",
        proposalId: "missing-proposal",
      })) as { ok: boolean };
      expect(rejectRes.ok).toBe(false);

      // O-3b: GuidedCoach wired with AntiCheatBoundaryGuard & isHandsOff
      const coach = daemon.getGuidedCoach();
      expect(coach).not.toBeNull();
      if (!coach) throw new Error("Expected GuidedCoach to be initialized.");
      await daemon.getConfigStore().update({ handsOff: true });
      await expect(coach.start("Open settings")).rejects.toThrow(/hands-off|hands off/i);
      await daemon.getConfigStore().update({ handsOff: false });

      // Phase 1 polish: dailyRituals.configure normalizes nested morningWindow/eodWindow AND flat keys
      await daemon.invokeRpc("dailyRituals.configure", {
        morningHelloEnabled: true,
        morningWindow: { startHour: 7, endHour: 11 },
        eodWindow: { startHour: 18, endHour: 22 },
      });
      expect(daemon.getConfigStore().value.dailyRituals.morningHelloEnabled).toBe(true);
      expect(daemon.getConfigStore().value.dailyRituals.morningStartHour).toBe(7);
      expect(daemon.getConfigStore().value.dailyRituals.morningEndHour).toBe(11);
      expect(daemon.getConfigStore().value.dailyRituals.eodStartHour).toBe(18);
      expect(daemon.getConfigStore().value.dailyRituals.eodEndHour).toBe(22);

      await daemon.invokeRpc("dailyRituals.configure", {
        morningStartHour: 8,
        eodEndHour: 21,
      });
      expect(daemon.getConfigStore().value.dailyRituals.morningStartHour).toBe(8);
      expect(daemon.getConfigStore().value.dailyRituals.eodEndHour).toBe(21);

      // Track 4 (T-6b): CommunityPublisherKeyStore sealed, PC-only RPCs, support bundle redaction
      const keyStore = daemon.getCommunityKeyStore();
      expect(keyStore).not.toBeNull();
      expect(keyStore?.sealed).toBe(true);
      expect(PROFILE_STATE_FILES).toContain(COMMUNITY_PUBLISHER_KEYS_FILE);
      expect(isWasmPluginKvFileName(wasmPluginKvFileName("demo-wasm-plugin"))).toBe(true);

      const { publicKey } = generateKeyPairSync("ed25519");
      const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
      await expect(
        daemon.invokeRpc(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
          callerOrigin: "remote",
          label: "RemoteAttempt",
          publicKeyPem: pubPem,
        }),
      ).rejects.toThrow(/pc-local|local/i);

      const addedKey = (await daemon.invokeRpc(COMMUNITY_PUBLISHER_RPC_METHODS.addKey, {
        label: "TrustedCommunityStudio",
        publicKeyPem: pubPem,
      })) as { id: string; scope: string; fingerprintSha256: string };
      expect(addedKey.scope).toBe("wasm-only");
      expect(existsSync(join(dataDir, COMMUNITY_PUBLISHER_KEYS_FILE))).toBe(true);
      expect(existsSync(join(dataDir, "community-publisher-keys.json"))).toBe(false);

      const bundle = buildRedactedSupportBundle({
        appVersion: "1.0.0-rc.1",
        edition: "open-core",
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        communityKeys: keyStore,
        wasmKvTelemetry: {
          pluginId: "secret-plugin-id",
          keys: ["secret-token-key"],
          totalBytes: 128,
        },
      });
      const bundleJson = JSON.stringify(bundle);
      assertSupportBundleSafe(bundleJson);
      expect(bundle.communityKeys?.activeCount).toBe(1);
      expect(bundle.wasmKvTelemetry?.totalKeys).toBe(1);
      expect(bundleJson).not.toContain("TrustedCommunityStudio");
      expect(bundleJson).not.toContain("BEGIN PUBLIC KEY");
      expect(bundleJson).not.toContain("secret-plugin-id");
      expect(bundleJson).not.toContain("secret-token-key");

      await daemon.invokeRpc(COMMUNITY_PUBLISHER_RPC_METHODS.removeKey, { keyId: addedKey.id });

      // Track 5 (T-1c / M-2 / O-5): McpLockfileStore exposed & MissionInboxStore hybrid recovery wired
      expect(daemon.getMcpLockfileStore()).not.toBeNull();
      const inbox = daemon.getMissionInbox();
      expect(inbox).not.toBeNull();
      if (inbox) {
        const proposed = await inbox.proposeHybridRecovery({
          proposalId: "prop-int-1",
          missionId: "mission-int-1",
          stepNumber: 1,
          totalSteps: 2,
          failedStepTitle: "Read readme",
          failureReason: "Transient read error",
          proposedStepTitle: "Retry read readme",
          proposedToolName: "read_file",
          proposedCommandPreview: "read_file README.md",
          sensitive: false,
        });
        expect(proposed.status).toBe("pending");
        expect(proposed.proposalId).toBe("prop-int-1");
        // Since mission-int-1 is not an active blocked mission on MissionBoard, Blocker-1 atomic
        // validation fails closed (ok: false) instead of split-braining MissionInboxStore.
        const decided = await inbox.decideHybridRecovery("prop-int-1", {
          allow: false,
          source: "desktop",
        });
        expect(decided.ok).toBe(false);
        expect(inbox.snapshot().recoveryProposals?.[0]?.status).toBe("pending");
      }
    } finally {
      await daemon.stop();
    }

    expect(daemon.getContextPulse()).toBeNull();
    expect(daemon.getBackgroundBrowserHands()).toBeNull();
    expect(daemon.getVisualGrounder()).toBeNull();
    expect(daemon.getCloudProfileCard()).toBeNull();
    expect(daemon.getCommunityKeyStore()).toBeNull();
    expect(daemon.getMcpLockfileStore()).toBeNull();
  }, 60_000);

  it("enforces strict coach CSP, preserves Control Center anchors + linux-only wording, and redacts Phase 2 secrets", async () => {
    const coachCsp = buildAppPageCspHeader("coach");
    expect(coachCsp).toContain("default-src 'none'");
    expect(coachCsp).toContain("frame-ancestors 'none'");
    expect(coachCsp).not.toContain("unsafe-eval");

    const settingsHtml = await readFile(join(ROOT, "src", "renderer", "settings.html"), "utf8");
    expect(settingsHtml).toContain('id="mcp-directory-root"');
    expect(settingsHtml).toContain('id="wasm-community-keys-root"');
    expect(settingsHtml).toMatch(/linux[- ]only/i);

    const redaction = collectConfigRedactionLists({
      routing: {
        cascadeTarget: {
          baseUrl: "https://lan-gpu.home.arpa:8443/v1",
          apiKey: "sk-cascade-secret-999",
        },
        gameModeLanFailover: {
          baseUrl: "https://192.168.1.50:8443/v1",
          apiKey: "sk-failover-secret-777",
          clientKeyPem: "-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----",
        },
      },
      browser: {
        userCdpUrl: "http://127.0.0.1:9222",
      },
    });
    expect(redaction.credentials).toContain("sk-cascade-secret-999");
    expect(redaction.credentials).toContain("sk-failover-secret-777");
    expect(redaction.identifiers).toContain("https://lan-gpu.home.arpa:8443/v1");
    expect(redaction.identifiers).toContain("https://192.168.1.50:8443/v1");
  });
});
