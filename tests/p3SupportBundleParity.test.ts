import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SELF_CHECKED_SEALED_FILES } from "../src/core/encryptedStore.ts";
import {
  isPatternStateFile,
  keptAcrossRestore,
  PROFILE_STATE_FILES,
  PROFILE_STATE_NAME_PATTERNS,
} from "../src/core/profileBackup.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  collectMcpRedactionLists,
  FORBIDDEN_BUNDLE_FIELDS,
  formatSupportBundleJson,
  redactSupportText,
} from "../src/core/supportBundle.ts";
import { SEALED_FILES, SEALED_NAME, SEALED_NAME_PATTERNS } from "./helpers/zpDataDir.ts";

const REPO_ROOT = join(import.meta.dirname, "..");

async function walkTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Phase 3 Track 3: Support-Bundle Redaction Parity & Zero-Plaintext Registry Audit", () => {
  it("rejects every Phase 0–2 forbidden field in assertSupportBundleSafe (top-level and nested)", () => {
    const requiredForbiddenFields = [
      "companionState",
      "companion_state",
      "dailyRituals",
      "openLoops",
      "passiveEpisodes",
      "passive_episodes",
      "episodes",
      "episodicGraph",
      "contextPulse",
      "cloudProfileCard",
      "cloud_profile_card",
      "staticBio",
      "tonePreferences",
      "displayPreferences",
      "missionInbox",
      "mission_inbox",
      "recoveryProposals",
      "pendingRecovery",
      "missionArtifacts",
      "mcpLockfile",
      "mcp_lockfile",
      "mcpToolsLock",
      "mcpPins",
      "mcpDirectorySecrets",
      "approvalNonce",
      "canonicalSha256",
      "toolHashesSha256",
      "managedLlamaServer",
      "llamaServerToken",
      "llamaServerUrl",
      "expressiveGpuTts",
      "lanTts",
      "lanTtsUrl",
      "lanTtsToken",
      "lanTtsHost",
      "ttsToken",
      "ttsAuthToken",
      "pinnedCertSha256",
      "tlsCertSha256",
      "clientKeyPem",
      "clientCertPem",
      "caCertPem",
      "tailscaleHostname",
      "tailscaleIp",
      "tailscaleIps",
      "magicDnsHost",
      "pairingToken",
      "meshDeepLink",
      "wasmKv",
      "wasmPluginKv",
      "wasmWsToken",
      "wasmWsTokens",
      "wasmKvSecrets",
      "ideBridge",
      "ideBridgeToken",
      "communityPublisherKeys",
      "devUnsignedPins",
      "visionEndpoint",
      "userCdpUrl",
    ] as const;

    const declared = new Set<string>(FORBIDDEN_BUNDLE_FIELDS);
    for (const field of requiredForbiddenFields) {
      expect(declared.has(field), `FORBIDDEN_BUNDLE_FIELDS missing "${field}"`).toBe(true);
      expect(() =>
        assertSupportBundleSafe(JSON.stringify({ schemaVersion: 1, nested: { [field]: "leaked" } })),
      ).toThrow(/forbidden field/i);
    }
  });

  it("scrubs all Phase 0–2 tokens, Tailscale hosts/CGNAT IPs, pair-mesh deep links, LAN TTS, Managed Llama Server, MCP Directory/args, WASM, IDE bridge, and Cloud Profile Card data", () => {
    const secrets = {
      tailscaleHost: "workstation-alpha.tail7e2b9.ts.net",
      tailscaleMagicHost: "studio-rig.tail9c1a.ts.net",
      tailscaleIpA: "100.64.23.91",
      tailscaleIpB: "100.118.4.55",
      pairingToken: "meshPairOneTime987654",
      wasmWsToken: "astra_ws_tok_9f8e7d6c5b4a3210",
      wasmKvSecret: "astra_kv_tok_1a2b3c4d5e6f7890",
      communityPubKey: "ed25519_pub_Qm9vU2VjcmV0UHVibGlzaGVyS2V5MTIzNDU=",
      ideBridgeToken: "astra_ide_tok_abcdef1234567890",
      ideBridgeEndpoint: "ws://ide-relay.lan.internal:9411/bridge?token=bridgeQuerySecret99",
      lanTtsHost: "voicebox.home.lan",
      lanTtsUrl: "https://voicebox.home.lan:8443/v1/tts?key=lanTtsQuerySecret",
      lanTtsToken: "astra_tts_tok_5566778899aabbcc",
      lanTtsCertPin: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
      llamaServerToken: "astra_llama_tok_fedcba9876543210",
      llamaServerUrl: "http://127.0.0.1:18089/v1/chat/completions",
      llamaModelPath: "/srv/models/private-user-qwen-9b.gguf",
      mcpArgToken: "mcp-arg-secret-token-778899",
      mcpArgSplitSecret: "mcp-split-api-key-445566",
      mcpArgUrl: "wss://mcp-vault.corp.internal:9443/stream?auth=mcpWsSecret42",
      mcpDirSecret: "astra_mcp_tok_dirsecret00112233",
      mcpDirPin: "c0ffee1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
      cardDisplayName: "Commander Shepard",
      cardTone: "terse tactical bullet summaries only",
      cardBio: "Maintains private homelab cluster at SectorSeven",
      journalDir: "/mnt/private-saves/EliteDangerous/CmdrShepard",
      cascadePin: "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
    };

    const mcpLists = collectMcpRedactionLists([
      {
        headers: { "X-Api-Key": "mcp-header-secret-1122" },
        env: { MCP_HOST: "obsidian-sync.corp.internal" },
        args: [
          "-y",
          "obsidian-mcp@1.1.0",
          `--token=${secrets.mcpArgToken}`,
          "--api-key",
          secrets.mcpArgSplitSecret,
          secrets.mcpArgUrl,
        ],
      },
    ]);
    expect(mcpLists.credentials).toContain(secrets.mcpArgToken);
    expect(mcpLists.credentials).toContain(secrets.mcpArgSplitSecret);
    expect(mcpLists.identifiers).toContain(secrets.mcpArgUrl);

    const lists = collectConfigRedactionLists({
      inference: {
        managedLlamaServer: {
          baseUrl: secrets.llamaServerUrl,
          bearerToken: secrets.llamaServerToken,
          modelPath: secrets.llamaModelPath,
        },
      },
      sight: {
        visionEndpoint: "http://127.0.0.1:18090/vision?token=visTok999",
      },
      voice: {
        expressiveGpuTts: {
          endpointUrl: secrets.lanTtsUrl,
          host: secrets.lanTtsHost,
          bearerToken: secrets.lanTtsToken,
          pinnedCertSha256: secrets.lanTtsCertPin,
        },
      },
      routing: {
        cascadeTarget: {
          baseUrl: "https://gpu-rig.home.lan:8443/v1",
          apiKey: "cascade-key-99887766",
          tlsCertSha256: secrets.cascadePin,
        },
      },
      mcp: {
        servers: [
          {
            url: "https://mcp-user:mcp-pass-4321@mcp-gateway.home.lan/sse?session=sess999",
            args: [
              `--token=${secrets.mcpArgToken}`,
              "--api-key",
              secrets.mcpArgSplitSecret,
              secrets.mcpArgUrl,
            ],
          },
        ],
      },
      mcpDirectory: {
        secrets: [secrets.mcpDirSecret],
        pins: [secrets.mcpDirPin],
      },
      ideBridge: {
        token: secrets.ideBridgeToken,
        endpoint: secrets.ideBridgeEndpoint,
      },
      wasmPlugins: {
        wsTokens: [secrets.wasmWsToken],
        kvSecrets: [secrets.wasmKvSecret],
        publisherKeys: [secrets.communityPubKey],
      },
      station: {
        tailscaleHostname: secrets.tailscaleHost,
        magicDnsHost: secrets.tailscaleMagicHost,
        tailscaleIp: secrets.tailscaleIpA,
        tailscaleIps: [secrets.tailscaleIpB],
        pairingToken: secrets.pairingToken,
      },
      cloudProfileCard: {
        displayName: secrets.cardDisplayName,
        tonePreferences: secrets.cardTone,
        staticBio: secrets.cardBio,
      },
      tacticalOfficer: {
        eliteDangerous: { journalDir: secrets.journalDir },
      },
    });

    const dirtyErrors = [
      `Tailscale connect failed to ${secrets.tailscaleHost} (${secrets.tailscaleIpA}) / ${secrets.tailscaleMagicHost} (${secrets.tailscaleIpB})`,
      `Deep link astranavi://pair-mesh?host=${secrets.tailscaleHost}&fp=${secrets.cascadePin}&token=${secrets.pairingToken}`,
      `WASM error ws=${secrets.wasmWsToken} kv=${secrets.wasmKvSecret} pub=${secrets.communityPubKey}`,
      `IDE bridge ${secrets.ideBridgeEndpoint} auth=${secrets.ideBridgeToken}`,
      `LAN TTS ${secrets.lanTtsUrl} host=${secrets.lanTtsHost} token=${secrets.lanTtsToken} pin=${secrets.lanTtsCertPin}`,
      `Managed llama-server ${secrets.llamaServerUrl} model=${secrets.llamaModelPath} llama_server_token=${secrets.llamaServerToken}`,
      `MCP dir secret=${secrets.mcpDirSecret} pin=${secrets.mcpDirPin} arg1=${secrets.mcpArgToken} arg2=${secrets.mcpArgSplitSecret} ws=${secrets.mcpArgUrl}`,
      `Profile card leak: ${secrets.cardDisplayName} / ${secrets.cardTone} / ${secrets.cardBio}`,
      `ED journal ${secrets.journalDir} approval_nonce=nonce-secret-998877`,
    ];

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      recentErrors: dirtyErrors,
      credentialLiterals: lists.credentials,
      mcpEnvLiterals: lists.mcpCredentials,
      extraSecretLiterals: lists.identifiers,
    });

    const json = formatSupportBundleJson(bundle);
    expect(() => assertSupportBundleSafe(json)).not.toThrow();

    const mustNotAppear = [
      secrets.tailscaleHost,
      secrets.tailscaleMagicHost,
      secrets.tailscaleIpA,
      secrets.tailscaleIpB,
      secrets.pairingToken,
      secrets.wasmWsToken,
      secrets.wasmKvSecret,
      secrets.communityPubKey,
      secrets.ideBridgeToken,
      "bridgeQuerySecret99",
      secrets.lanTtsHost,
      "lanTtsQuerySecret",
      secrets.lanTtsToken,
      secrets.lanTtsCertPin,
      secrets.llamaServerToken,
      secrets.llamaModelPath,
      secrets.mcpArgToken,
      secrets.mcpArgSplitSecret,
      "mcpWsSecret42",
      "mcp-vault.corp.internal",
      secrets.mcpDirSecret,
      secrets.mcpDirPin,
      secrets.cardDisplayName,
      secrets.cardTone,
      secrets.cardBio,
      secrets.journalDir,
      secrets.cascadePin,
      "nonce-secret-998877",
    ];
    for (const needle of mustNotAppear) {
      expect(json, `Support bundle leaked "${needle}"`).not.toContain(needle);
    }
    expect(json).toContain("astranavi://pair-mesh?[redacted-query]");
  });

  it("assertSupportBundleSafe rejects unredacted Tailscale CGNAT IPs, pair-mesh deep links, and new Astra token prefixes", () => {
    expect(() =>
      assertSupportBundleSafe(JSON.stringify({ recentErrors: ["peer 100.64.12.34 refused"] })),
    ).toThrow(/Tailscale CGNAT/i);
    expect(() =>
      assertSupportBundleSafe(
        JSON.stringify({
          recentErrors: ["astranavi://pair-mesh?host=box.tail123.ts.net&token=abc12345"],
        }),
      ),
    ).toThrow(/Tailscale hostname|mesh pairing deep link/i);
    expect(() =>
      assertSupportBundleSafe(
        JSON.stringify({
          recentErrors: ["astranavi://pair-mesh?host=10.0.0.5&fp=deadbeef&token=abc12345"],
        }),
      ),
    ).toThrow(/mesh pairing deep link/i);
    expect(() =>
      assertSupportBundleSafe(
        JSON.stringify({ recentErrors: ["token astra_llama_tok_0123456789abcdef"] }),
      ),
    ).toThrow(/API token/i);
    expect(() =>
      assertSupportBundleSafe(
        JSON.stringify({ recentErrors: ["token astra_tts_tok_0123456789abcdef"] }),
      ),
    ).toThrow(/API token/i);
    expect(() =>
      assertSupportBundleSafe(
        JSON.stringify({ recentErrors: ["token astra_mcp_tok_0123456789abcdef"] }),
      ),
    ).toThrow(/API token/i);

    // Structural scrubber cleans unconfigured pair-mesh deep links and ws:// queries too.
    const scrubbed = redactSupportText(
      "pair astranavi://pair-mesh?host=10.1.2.3&fp=abcdef&token=secret999 ws://user:pass99@box.local:9000/ws?token=wsTok123",
    );
    expect(scrubbed.text).not.toContain("secret999");
    expect(scrubbed.text).not.toContain("pass99");
    expect(scrubbed.text).not.toContain("wsTok123");
    expect(scrubbed.text).toContain("astranavi://pair-mesh?[redacted-query]");
  });

  it("keeps every active sealed .enc file in src/core synchronized across zpDataDir SEALED_FILES and profileBackup registries", async () => {
    // 1. Explicit Phase 0–2 sealed file coverage in both zpDataDir and profileBackup
    const phase0To2SealedFiles = [
      "companion-state.enc",
      "daily-rituals.enc",
      "open-loops.enc",
      "cloud-profile-card.enc",
      "community-publisher-keys.enc",
      "mission-inbox.enc",
      "voice-timers.enc",
      "durable-execution.enc",
      "mcp-tools.lock.enc",
      "wasm-plugin-kv.0123456789abcdef0123456789abcdef.enc",
    ] as const;

    const isTrackedByBackup = (name: string): boolean =>
      PROFILE_STATE_FILES.some((entry) => entry === name) ||
      isPatternStateFile(name) ||
      keptAcrossRestore(name) ||
      SELF_CHECKED_SEALED_FILES.has(name);

    for (const file of phase0To2SealedFiles) {
      expect(SEALED_NAME.test(file), `zpDataDir SEALED_NAME missing ${file}`).toBe(true);
      expect(isTrackedByBackup(file), `profileBackup registry missing ${file}`).toBe(true);
    }

    // 2. Backup entry cap invariant (zeroPlaintextDataDir.test.ts enforces <= 37)
    expect(PROFILE_STATE_FILES.length).toBeLessThanOrEqual(37);
    expect(SEALED_FILES.length).toBeGreaterThanOrEqual(35);
    expect(SEALED_NAME_PATTERNS.length).toBeGreaterThanOrEqual(6);
    expect(PROFILE_STATE_NAME_PATTERNS.length).toBeGreaterThanOrEqual(3);

    // 3. Static scan of every exported *_FILE constant ending in .enc across src/core/
    const coreFiles = await walkTsFiles(join(REPO_ROOT, "src", "core"));
    const legacyReadOnlyOrSubdir = new Set([
      // Read-once migration file from older builds; never written now.
      "config-secrets.enc",
      // Stored inside snapshots/ subdirectory (not top-level dataDir).
      "manifest.enc",
      // Suffix pattern for pre-restore backup copies inside pre-restore-backups/.
      ".copy.enc",
      // Stored beside those copies (`pre-restore-backups/`), only until a forget is through.
      "forget-in-copies.enc",
    ]);

    const discovered = new Set<string>();
    const constRe = /export\s+const\s+[A-Z0-9_]*FILE[A-Z0-9_]*\s*=\s*"([A-Za-z0-9._-]+\.enc)"/g;
    for (const filePath of coreFiles) {
      const content = await readFile(filePath, "utf8");
      for (const match of content.matchAll(constRe)) {
        const name = match[1];
        if (name && !legacyReadOnlyOrSubdir.has(name)) {
          discovered.add(name);
        }
      }
    }

    expect(discovered.size).toBeGreaterThanOrEqual(15);
    for (const name of discovered) {
      expect(SEALED_NAME.test(name), `zpDataDir SEALED_NAME missing exported file "${name}"`).toBe(
        true,
      );
      expect(
        isTrackedByBackup(name),
        `profileBackup registry missing exported file "${name}"`,
      ).toBe(true);
    }
  });

  it("redacts vtsAuthToken=, vts_auth_token=, vts-auth-token=, and JSON forms in recentErrors with zero leaks (BLOCKER-3)", () => {
    const secrets = [
      "supersecret_vts_token_99999",
      "supersecret_vts_under_77777",
      "supersecret_vts_dash_88888",
      "supersecret_vts_json_55555",
    ];
    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      recentErrors: [
        `VTS handshake failed: vtsAuthToken=${secrets[0]}`,
        `VTS retry error vts_auth_token=${secrets[1]} while connecting`,
        `VTS fallback vts-auth-token=${secrets[2]}`,
        `VTS payload {"vtsAuthToken":"${secrets[3]}"}`,
      ],
    });
    const json = formatSupportBundleJson(bundle);
    for (const secret of secrets) {
      expect(json).not.toContain(secret);
    }
    expect(bundle.redactionsApplied).toBeGreaterThanOrEqual(4);
    expect(() => assertSupportBundleSafe(json)).not.toThrow();
  });
});
