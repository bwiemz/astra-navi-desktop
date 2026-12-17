#!/usr/bin/env node
/**
 * Clean-Install + Signed Beta Update + Automatic Boot-Health Rollback + Crash-Report PII Audit
 * + Encrypted Interruption Logger End-to-End Verification Harness (`Phase v5.0`).
 *
 * Runs cleanly on local Linux (no Proxmox VM stress required) and statically verifies
 * Windows/macOS installer scripts & manifests via `verifyReleaseReadiness()`:
 *   (a) Clean isolated `dataDir` cold boot (`AstraDaemon`, zero plaintext leaks, zero outbound network)
 *   (b) Signed `beta` manifest verification & staging with a real throwaway Ed25519 keypair
 *       (+ manifest signature tamper rejection, artifact SHA-256 tamper rejection, store disablement)
 *   (c) Simulated crash-loop across `maxBootFailures = 2` triggering automatic boot-health rollback
 *       to `previousVersion` / `previousArtifactPath`, quarantining the broken version in
 *       `blockedVersions`, and logging a structured `RollbackEvent`
 *   (d) Strictly opt-in crash-report preview & PII-leak audit (`0` PII leaks across injected
 *       Unix/Windows user paths, emails, LAN/Tailscale IPs, Bearer/API tokens, hostnames;
 *       wrong digest rejected; one-time digest succeeds once and blocks replay)
 *   (e) Interruption telemetry logger persistence across restart + encrypted-at-rest envelope check
 *       + zero raw window titles in JSONL export or ciphertext bytes on disk
 *
 * Usage:
 *   node scripts/test-clean-vm-install-rollback.ts [--json]
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CRASH_HEALTH_SEALED_FILE,
  CrashHealthStore,
  auditCrashReportPii,
} from "../src/core/crashReport.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import {
  INTERRUPTION_LOG_SEALED_FILE,
  InterruptionTelemetryStore,
} from "../src/core/interruptionTelemetry.ts";
import {
  computeSha256Hex,
  signRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  SignedUpdater,
  UPDATER_STATE_SEALED_FILE,
  type RollbackEvent,
} from "../src/core/signedUpdater.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { verifyReleaseReadiness } from "./verify-release-readiness.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Clean-VM install/rollback verification failed: ${message}`);
  }
}

function makeMemoryKeyring(): KeyringSecretBackend & { history: Buffer[] } {
  const map = new Map<string, Buffer>();
  const history: Buffer[] = [];
  return {
    history,
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
      if (!history.some((known) => known.equals(secret))) history.push(Buffer.from(secret));
    },
  };
}

function assertSealedEnvelopeBytes(raw: Buffer, expectedContext: string): void {
  const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  assert(parsed["version"] === 1, `${expectedContext}: envelope version must be 1`);
  assert(parsed["alg"] === "aes-256-gcm", `${expectedContext}: envelope alg must be aes-256-gcm`);
  assert(parsed["context"] === expectedContext, `${expectedContext}: context mismatch`);
  assert(typeof parsed["ciphertext"] === "string" && parsed["ciphertext"].length > 0, `${expectedContext}: empty ciphertext`);
}

export interface CleanInstallRollbackReport {
  ok: boolean;
  timestamp: string;
  stages: {
    id: string;
    ok: boolean;
    detail: string;
  }[];
}

export async function runCleanInstallRollbackHarness(): Promise<CleanInstallRollbackReport> {
  const root = await mkdtemp(join(tmpdir(), "astra-v5-clean-rollback-"));
  const stages: CleanInstallRollbackReport["stages"] = [];

  try {
    // Stage A: Clean isolated dataDir cold boot + static Windows/macOS packaging & signing verification
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    const stagingDir = join(root, "cache-updates");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(stagingDir, { recursive: true });

    const keyring = makeMemoryKeyring();
    const outboundRequests: string[] = [];
    const refuseNetwork = (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      outboundRequests.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("Zero outbound network allowed during cold boot."));
    };

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: {
        platform: "linux",
        safeStorageAvailable: true,
        hasSecretService: true,
      },
      fetchImpl: refuseNetwork,
    });
    await daemon.start();
    await daemon.stop();

    assert(outboundRequests.length === 0, `Expected 0 cold-boot network calls, got ${outboundRequests.length}`);
    assert(!existsSync(join(dataDir, "updater-state.json")), "Plaintext updater-state.json must not exist");
    assert(!existsSync(join(dataDir, "crash-health.json")), "Plaintext crash-health.json must not exist");
    assert(!existsSync(join(dataDir, "interruption-log.json")), "Plaintext interruption-log.json must not exist");

    // Static verification of Windows/macOS installer scripts & manifests (no Proxmox VM stress).
    const readiness = await verifyReleaseReadiness({
      rootDir: REPO_ROOT,
      requireBuildOutput: false,
    });
    const packagingGate = readiness.checks.find((c) => c.id === "packaging-signing");
    assert(packagingGate?.ok === true, `Packaging/signing static verification failed: ${packagingGate?.detail}`);
    const zpParityGate = readiness.checks.find((c) => c.id === "zero-plaintext-registry-parity");
    assert(zpParityGate?.ok === true, `Zero-plaintext .enc parity failed: ${zpParityGate?.detail}`);

    stages.push({
      id: "stage-a-clean-cold-boot-and-packaging",
      ok: true,
      detail: `Isolated AstraDaemon cold boot passed (0 outbound network calls, 0 plaintext state files; ${packagingGate.detail}; ${zpParityGate.detail}).`,
    });

    // Reuse the booted daemon's exact 32-byte data key so Stages B-E share the sealed dataDir cleanly.
    const encKey = keyring.history.find((k) => k.length === 32) ?? randomBytes(32);
    const makeEnc = () => new EncryptedStore({ dataDir, key: encKey });

    // Stage B: Real throwaway Ed25519 keypair + signed beta manifest verification & tamper rejection
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const prevBinaryPath = join(stagingDir, "astra-1.0.0-beta.2.AppImage");
    await writeFile(prevBinaryPath, Buffer.from("#!/bin/sh\necho astra-v1.0.0-beta.2\n", "utf8"), {
      mode: 0o700,
    });
    const newBinaryBytes = Buffer.from("#!/bin/sh\necho astra-v2.0.0-beta.1\n", "utf8");
    const newBinarySha256 = computeSha256Hex(newBinaryBytes);
    const now = Date.now();

    const unsignedManifest: UnsignedSignedRuntimeManifest = {
      schemaVersion: 1,
      sequenceNumber: 12,
      issuedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
      appVersion: "2.0.0-beta.1",
      tag: "v2.0.0-beta.1",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v2.0.0-beta.1",
      minCompanionProtocolVersion: 2,
      artifacts: [
        {
          kind: "app",
          id: "astra-linux-x64-appimage",
          version: "2.0.0-beta.1",
          platform: "linux",
          arch: "x64",
          format: "AppImage",
          url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v2.0.0-beta.1/astra-2.0.0-beta.1.AppImage",
          sha256: newBinarySha256,
          sizeBytes: newBinaryBytes.byteLength,
          osSignaturePolicy: "ed25519-only",
        },
      ],
    };
    const signedManifest = signRuntimeManifest(unsignedManifest, privPem);

    // Storefront disablement check (`flatpak` must refuse staging).
    const flatpakUpdater = new SignedUpdater({
      encryptedStore: makeEnc(),
      currentVersion: "1.0.0-beta.2",
      currentArtifactPath: prevBinaryPath,
      trustedPublicKeysPem: [pubPem],
      stagingDir,
      platform: "linux",
      arch: "x64",
      env: { FLATPAK_ID: "io.astranavi.Desktop" },
      exists: () => false,
    });
    const disabledStage = await flatpakUpdater.stageManifestUpdate({
      rawManifest: signedManifest,
      artifactBytes: newBinaryBytes,
    });
    assert(!disabledStage.ok && disabledStage.code === "CHANNEL_DISABLED", "Flatpak distribution must disable staging");

    let activeRuntimePath = prevBinaryPath;
    const rollbackEventsObserved: RollbackEvent[] = [];
    const makeUpdater = () =>
      new SignedUpdater({
        encryptedStore: makeEnc(),
        currentVersion: "1.0.0-beta.2",
        currentArtifactPath: prevBinaryPath,
        trustedPublicKeysPem: [pubPem],
        stagingDir,
        platform: "linux",
        arch: "x64",
        env: {},
        exists: () => false,
        maxBootFailures: 2,
        applyArtifactHook: (staged) => {
          activeRuntimePath = staged.artifactPath;
        },
        applyRollbackHook: (ev) => {
          rollbackEventsObserved.push(ev);
          if (ev.rolledBackToArtifactPath) activeRuntimePath = ev.rolledBackToArtifactPath;
        },
      });

    const updater = makeUpdater();
    const betaStatus = await updater.setChannel("beta");
    assert(betaStatus.channel === "beta", "Expected channel to switch to beta");

    // Tampered manifest signature MUST be rejected fail-closed.
    const tamperedManifest = { ...signedManifest, appVersion: "2.0.0-beta.9" };
    const tamperRes = await updater.stageManifestUpdate({
      rawManifest: tamperedManifest,
      artifactBytes: newBinaryBytes,
    });
    assert(!tamperRes.ok && tamperRes.code === "SIGNATURE_FAILED", "Tampered manifest signature must fail closed");

    // Tampered artifact bytes MUST be rejected fail-closed.
    const badArtifactRes = await updater.stageManifestUpdate({
      rawManifest: signedManifest,
      artifactBytes: Buffer.from("tampered-binary-bytes", "utf8"),
    });
    assert(!badArtifactRes.ok && badArtifactRes.code === "SHA256_MISMATCH", "Tampered artifact bytes must fail closed");

    // Authentic signed manifest + verified bytes MUST stage cleanly.
    const stagedRes = await updater.stageManifestUpdate({
      rawManifest: signedManifest,
      artifactBytes: newBinaryBytes,
    });
    assert(stagedRes.ok, `Valid signed beta update failed to stage: ${stagedRes.ok ? "" : stagedRes.reason}`);
    assert(stagedRes.staged.channel === "beta", "Staged update must record beta channel");

    stages.push({
      id: "stage-b-signed-beta-manifest-and-tamper-checks",
      ok: true,
      detail: `Signed beta v2.0.0-beta.1 verified & staged (Ed25519 + SHA-256); tampered manifest, tampered artifact, and Flatpak channel all rejected fail-closed.`,
    });

    // Stage C: Activate staged update + simulate 2-failure crash-loop -> automatic boot-health rollback & quarantine
    const activated = await updater.activateStagedUpdate();
    assert(activated.ok, `Activate staged update failed: ${activated.ok ? "" : activated.reason}`);
    assert(activeRuntimePath === stagedRes.staged.artifactPath, "applyArtifactHook must switch active runtime path");

    // Boot 1: crashes before markBootHealthy()
    const boot1 = await makeUpdater().recordBootStartup();
    assert(boot1.action === "boot-attempt-recorded" && boot1.pendingBootAttempts === 1 && !boot1.rolledBack, "Boot 1 should record attempt 1 without premature rollback");

    // Boot 2: crashes before markBootHealthy()
    const boot2 = await makeUpdater().recordBootStartup();
    assert(boot2.action === "boot-attempt-recorded" && boot2.pendingBootAttempts === 2 && boot2.failedBootCount === 1 && !boot2.rolledBack, "Boot 2 should record attempt 2 (1 failed boot)");

    // Boot 3: detects 2 consecutive unrecovered boot failures -> automatic rollback + quarantine!
    const boot3 = await makeUpdater().recordBootStartup();
    assert(boot3.action === "rolled-back" && boot3.rolledBack === true, "Boot 3 must trigger automatic rollback");
    assert(boot3.currentVersion === "1.0.0-beta.2", `Expected rollback to 1.0.0-beta.2, got ${boot3.currentVersion}`);
    assert(boot3.quarantinedVersion === "2.0.0-beta.1", "Broken version must be quarantined");
    assert(activeRuntimePath === prevBinaryPath, "applyRollbackHook must restore previousArtifactPath");
    assert(rollbackEventsObserved.length === 1, "Expected exactly 1 structured rollback event");

    // Verify quarantined version cannot re-stage in a boot loop!
    const reStage = await makeUpdater().stageManifestUpdate({
      rawManifest: signedManifest,
      artifactBytes: newBinaryBytes,
    });
    assert(!reStage.ok && reStage.code === "VERSION_QUARANTINED", "Quarantined version must be blocked from re-staging");

    assertSealedEnvelopeBytes(
      await readFile(join(dataDir, UPDATER_STATE_SEALED_FILE)),
      UPDATER_STATE_SEALED_FILE,
    );

    stages.push({
      id: "stage-c-crash-loop-automatic-rollback-and-quarantine",
      ok: true,
      detail: `Simulated 2-crash boot loop rolled back automatically from v2.0.0-beta.1 to v1.0.0-beta.2, restored previousArtifactPath, quarantined v2.0.0-beta.1, and sealed updater-state.enc.`,
    });

    // Stage D: Opt-in crash-report preview & PII-leak audit (`0` PII leaks across injected user paths/tokens/emails/LAN IPs)
    const crashStore = new CrashHealthStore({ encryptedStore: makeEnc() });
    const initHealth = await crashStore.getStatus();
    assert(initHealth.crashReportsEnabled === false, "Crash reports must default to opt-in false");

    // Record 49 clean sessions + 1 crash => 49/50 = 98.0% (meets >= 98% beta gate)
    for (let i = 0; i < 49; i += 1) {
      await crashStore.recordSessionStart();
      await crashStore.markSessionCleanExit();
    }
    await crashStore.recordSessionStart();
    const piiInjectedError = new Error(
      "Upload failed for alice@corp.internal at /home/alice/secret/app.ts and C:\\Users\\AliceAdmin\\AppData\\token.json via 192.168.50.14 (10.77.0.10, 100.88.12.34) with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 and sk-live-secret1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz1234567890 on workstation.ts.net",
    );
    piiInjectedError.stack = `Error: ${piiInjectedError.message}\n    at run (/home/alice/secret/app.ts:42:11)\n    at win (C:\\Users\\AliceAdmin\\Desktop\\launch.ts:10:3)`;

    const recordedCrash = await crashStore.recordCrash({
      error: piiInjectedError,
      appVersion: "1.0.0-beta.2",
      channel: "beta",
      gpuModel: "NVIDIA RTX PRO 4500 Blackwell",
      gpuVramMiB: 32623,
      breadcrumbs: [
        {
          at: new Date().toISOString(),
          category: "network",
          action: "probe",
          detail: "host=192.168.50.14 user=alice@corp.internal token=sk-live-secret1234567890abcdef",
        },
      ],
      scrubOptions: { extraUsernames: ["alice", "AliceAdmin"], extraHostnames: ["workstation.ts.net"] },
    });

    const healthAfterCrash = await crashStore.getStatus();
    assert(healthAfterCrash.crashFreeSessionRate === 0.98, `Expected 0.98 crashFreeSessionRate, got ${healthAfterCrash.crashFreeSessionRate}`);
    assert(healthAfterCrash.meetsBetaGate === true, "98.0% must meet >= 98% beta gate");

    const preview = await crashStore.previewCrashReport(recordedCrash.id, [
      "alice@corp.internal",
      "/home/alice",
      "AliceAdmin",
      "192.168.50.14",
      "10.77.0.10",
      "100.88.12.34",
      "sk-live-secret1234567890abcdef",
      "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
      "workstation.ts.net",
    ]);
    assert(preview !== null, "Expected crash report preview");
    assert(preview.piiAudit.passed === true && preview.piiAudit.findings.length === 0, `PII audit failed: ${preview.piiAudit.findings.join("; ")}`);
    const reAudit = auditCrashReportPii(preview.serializedJson, ["alice", "192.168.50.14", "sk-live-secret"]);
    assert(reAudit.passed === true, "Independent PII re-audit must pass with 0 leaks");

    // Export MUST fail while opt-in disabled
    const disabledExport = await crashStore.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
    });
    assert(!disabledExport.ok && disabledExport.code === "OPT_IN_DISABLED", "Export must fail while opt-in disabled");

    // Enable opt-in; wrong approval digest MUST fail; right digest succeeds ONCE and blocks replay
    await crashStore.setCrashReportsEnabled(true);
    const badDigestExport = await crashStore.exportApprovedReport(preview, {
      approvalDigest: "0".repeat(64),
    });
    assert(!badDigestExport.ok && badDigestExport.code === "APPROVAL_DIGEST_MISMATCH", "Wrong approval digest must fail closed");

    let exportedPayload = "";
    const goodExport = await crashStore.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
      transport: (json) => {
        exportedPayload = json;
      },
    });
    assert(goodExport.ok && exportedPayload === preview.serializedJson, "Approved export must deliver exact previewed bytes");

    const replayExport = await crashStore.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
    });
    assert(!replayExport.ok && replayExport.code === "APPROVAL_REPLAYED", "Replayed approval digest must fail closed");

    assertSealedEnvelopeBytes(
      await readFile(join(dataDir, CRASH_HEALTH_SEALED_FILE)),
      CRASH_HEALTH_SEALED_FILE,
    );

    stages.push({
      id: "stage-d-opt-in-crash-report-pii-audit",
      ok: true,
      detail: `49/50 sessions (98.0% crash-free gate PASS), 0 PII leaks across Unix/Windows paths, emails, LAN/Tailscale IPs, Bearer/API tokens, hostnames; opt-in & one-time approval digest verified; crash-health.enc sealed.`,
    });

    // Stage E: Interruption logger persistence across restart + encrypted-at-rest + zero raw titles
    const secretWindowTitle = "ConfidentialMergerSheet - PrivateBank - Visual Studio Code";
    const telemetry1 = new InterruptionTelemetryStore({ encryptedStore: makeEnc() });
    const ev1 = await telemetry1.recordInterruption({
      triggerKind: "build_result",
      foregroundApp: secretWindowTitle,
      gameModeActive: false,
      attentionState: "deep_focus",
      decision: "queue_digest",
      suppressedReason: "attention_state",
    });
    const ev2 = await telemetry1.recordInterruption({
      triggerKind: "agenda",
      foregroundApp: "EldenRing.exe",
      gameModeActive: true,
      attentionState: "gaming",
      decision: "overlay_non_intrusive",
    });
    await telemetry1.recordReaction({ eventId: ev2.id, reaction: "silenced" });
    await telemetry1.recordReaction({ eventId: ev1.id, reaction: "engaged" });
    await telemetry1.flush();

    // Restart fresh InterruptionTelemetryStore instance on same sealed dataDir
    const telemetry2 = new InterruptionTelemetryStore({ encryptedStore: makeEnc() });
    const reloadedEvents = await telemetry2.listEvents();
    assert(reloadedEvents.length === 2, `Expected 2 persisted interruption events, got ${reloadedEvents.length}`);
    assert(reloadedEvents[0]?.foregroundAppCategory === "ide_editor", "Raw VS Code title must classify to ide_editor");
    assert(reloadedEvents[0]?.userReaction === "engaged", "Engaged reaction must survive restart");
    assert(reloadedEvents[1]?.userReaction === "silenced" && reloadedEvents[1]?.gameModeActive === true, "Silenced gaming reaction must survive restart");

    const jsonl = await telemetry2.exportJsonl();
    assert(jsonl.trim().split("\n").length === 2, "JSONL export must have 2 lines");
    assert(!jsonl.includes("ConfidentialMergerSheet") && !jsonl.includes("PrivateBank"), "Raw window title must NEVER appear in JSONL");

    const rawEncBytes = await readFile(join(dataDir, INTERRUPTION_LOG_SEALED_FILE));
    assertSealedEnvelopeBytes(rawEncBytes, INTERRUPTION_LOG_SEALED_FILE);
    assert(!rawEncBytes.toString("utf8").includes("ConfidentialMergerSheet"), "Raw window title must NEVER appear in encrypted file bytes");
    assert(!rawEncBytes.toString("utf8").includes("ide_editor"), "Plaintext category must NOT appear unencrypted in interruption-log.enc");

    stages.push({
      id: "stage-e-interruption-telemetry-persistence-and-encryption",
      ok: true,
      detail: `2 interruption events + reactions survived restart in AES-256-GCM interruption-log.enc; 0 raw window titles in JSONL or on-disk ciphertext.`,
    });

    return {
      ok: stages.every((s) => s.ok),
      timestamp: new Date().toISOString(),
      stages,
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const asJson = process.argv.includes("--json");
  const report = await runCleanInstallRollbackHarness();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Clean-Install / Signed Update / Rollback E2E Harness: ${report.ok ? "PASS" : "FAIL"} (${report.stages.filter((s) => s.ok).length}/${report.stages.length} stages)`,
    );
    for (const stage of report.stages) {
      console.log(`  [${stage.ok ? "PASS" : "FAIL"}] ${stage.id}: ${stage.detail}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}
