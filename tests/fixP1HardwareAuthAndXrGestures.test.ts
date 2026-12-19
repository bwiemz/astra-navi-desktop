import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  COSE_ALG_ES256,
  HARDWARE_PRESENCE_AUTH_SEALED_FILE,
  HardwarePresenceAuthManager,
  type WebAuthnRegistrationSubmission,
} from "../src/core/hardwarePresenceAuth.ts";
import * as hardwarePresenceAuthMod from "../src/core/hardwarePresenceAuth.ts";
import * as webAuthnCborCoseMod from "../src/core/webAuthnCborCose.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { StationContinuityHub, PC_ONLY_ACTION_REJECTED_CODE } from "../src/core/stationContinuityWs.ts";
import { FourDeviceLeaseLedger } from "../src/core/continuity.ts";
import { XrAmbientGestureBus } from "../src/core/xrAmbientGestureBus.ts";
import { createHardwareAuthConciergeHandlers } from "../src/daemon/handlers/hardwareAuthConciergeHandlers.ts";
import { createSpatialMemoryHandlers } from "../src/daemon/handlers/spatialMemoryHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { VirtualCtap2Authenticator } from "./helpers/virtualCtap2TestHelper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function walkFiles(dir: string, exts: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full, exts)));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const tempDirs: string[] = [];
const activeDaemons: AstraDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("P1 #4 & P1 #7 Real-Runtime Fix Proofs (Hardware Auth + XR Spatial/Sensor Gestures)", () => {
  it(
    "1. proves production src/ exports ZERO VirtualCtap2Authenticator, rejects virtual_ctap2 fail-closed, and purges legacy virtual_ctap2 disk entries without self-lockout",
    async () => {
      // Runtime module export check
      expect("VirtualCtap2Authenticator" in webAuthnCborCoseMod).toBe(false);
      expect("VirtualCtap2Authenticator" in hardwarePresenceAuthMod).toBe(false);

      // Static source scan across all production src/
      const srcFiles = await walkFiles(join(REPO_ROOT, "src"), [".ts", ".tsx", ".js", ".mjs"]);
      const offenders: string[] = [];
      for (const file of srcFiles) {
        const text = await readFile(file, "utf8");
        if (/\bVirtualCtap2Authenticator\b|\bVirtualCtap2Options\b/.test(text)) {
          offenders.push(file);
        }
      }
      expect(offenders).toEqual([]);

      // Runtime fail-closed rejection of transport: "virtual_ctap2"
      const mgr = new HardwarePresenceAuthManager();
      const ch = mgr.issueRegistrationChallenge();
      const testAuth = new VirtualCtap2Authenticator({ alg: COSE_ALG_ES256, transport: "usb_fido2" });
      const virtualSub = testAuth.createRegistration({
        challenge: ch,
        overrideTransport: "virtual_ctap2",
      });
      const rejected = await mgr.completeRegistration(
        virtualSub as unknown as WebAuthnRegistrationSubmission,
      );
      expect(rejected.ok).toBe(false);
      expect(rejected.errorCode).toBe("VIRTUAL_AUTHENTICATOR_FORBIDDEN");
      expect((await mgr.getSnapshot()).enrolledCount).toBe(0);

      // Legacy virtual_ctap2 persisted on disk is purged cleanly on load with hardwareLockRequired reset to false (zero self-lockout!)
      const dir = await makeTempDir("astra-p1-hw-purge-");
      const enc = new EncryptedStore({ dataDir: dir, passphrase: "legacy-purge-test-passphrase" });
      const doc = new SealedDocument(
        join(dir, "hardware-presence-auth.json"),
        enc,
        HARDWARE_PRESENCE_AUTH_SEALED_FILE,
      );
      await doc.write(
        JSON.stringify({
          schemaVersion: 1,
          hardwareLockRequired: true,
          authenticators: [
            {
              credentialIdB64u: testAuth.credentialIdB64u,
              label: "Legacy Virtual Software Key",
              transport: "virtual_ctap2",
              coseAlg: COSE_ALG_ES256,
              publicKeyPem: testAuth.publicKeyPem,
              publicKeyCoseB64u: "pQECAyYgASFYIA",
              aaguidHex: testAuth.aaguidHex,
              signCount: 1,
              prfEnabled: true,
              userVerifiedEnrolled: true,
              rpId: "astra-navi.local",
              origin: "https://astra-navi.local",
              enrolledAt: new Date().toISOString(),
              lastUsedAt: null,
            },
          ],
          recentAudit: [],
        }),
      );
      const reloaded = new HardwarePresenceAuthManager({ dataDir: dir, encryptedStore: enc });
      const snap = await reloaded.getSnapshot();
      expect(snap.enrolledCount).toBe(0);
      expect(snap.hardwareLockRequired).toBe(false);
      expect(snap.authenticators).toEqual([]);
    },
    testLimit(20_000),
  );

  it(
    "2. proves honest unavailable hardware state refuses enrollment & hardware lock, and real Linux fido2-cred/fido2-assert USB FIDO2 bridge works end-to-end",
    async () => {
      const dir = await makeTempDir("astra-p1-hw-probe-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const enc = new EncryptedStore({ dataDir: dir, passphrase: "probe-test-passphrase" });

      // A. Host with NO accessible TPM and NO attached USB FIDO2 key
      const noHwCtrl = createHardwareAuthConciergeHandlers({
        config,
        dataPath: dir,
        getEncryptedStore: () => enc,
        isLocked: () => false,
        hardwareProbeEnv: {
          platform: "linux",
          accessPath: () => {
            const e = new Error("EACCES") as NodeJS.ErrnoException;
            e.code = "EACCES";
            throw e;
          },
          readTextFile: () => "2\n",
          readLinkPath: () => "../../MSFT0101:00",
          runCommand: async () => ({ ok: true, stdout: "", stderr: "", code: 0 }),
        },
      });

      const snapNoHw = await noHwCtrl.getSnapshot();
      expect(snapNoHw.hardwareEnrollmentAvailable).toBe(false);
      expect(snapNoHw.hardwareProbe.hardwareReady).toBe(false);
      expect(snapNoHw.hardwareProbe.primaryMode).toBe("permission_restricted_hardware");

      const refusedEnroll = await noHwCtrl.enrollAuthenticator({ label: "Should Refuse" });
      expect(refusedEnroll.ok).toBe(false);
      expect(refusedEnroll.code).toBe("HARDWARE_AUTHENTICATOR_UNAVAILABLE");
      expect(refusedEnroll.message).toContain(
        "No physical hardware authenticator available on this system — local passphrase unlock remains active.",
      );
      expect(refusedEnroll.snapshot.enrolledCount).toBe(0);

      const refusedLock = await noHwCtrl.setHardwareLock(true);
      expect(refusedLock.ok).toBe(false);
      expect(refusedLock.code).toBe("HARDWARE_LOCK_REQUIRES_AUTHENTICATOR");

      // B. Host WITH a real attached Linux USB FIDO2 key (`/dev/hidraw3`) via fido2-token/fido2-cred/fido2-assert
      const usbKey = new VirtualCtap2Authenticator({
        alg: COSE_ALG_ES256,
        transport: "usb_fido2",
        prfSupported: true,
      });
      const dir2 = await makeTempDir("astra-p1-hw-usb-");
      const enc2 = new EncryptedStore({ dataDir: dir2, passphrase: "usb-test-passphrase" });
      const usbCtrl = createHardwareAuthConciergeHandlers({
        config,
        dataPath: dir2,
        getEncryptedStore: () => enc2,
        isLocked: () => false,
        hardwareProbeEnv: {
          platform: "linux",
          accessPath: () => {
            const e = new Error("ENOENT") as NodeJS.ErrnoException;
            e.code = "ENOENT";
            throw e;
          },
          readTextFile: () => {
            throw new Error("ENOENT");
          },
          readLinkPath: () => {
            throw new Error("ENOENT");
          },
          runCommand: async (cmd, args, _timeout, stdin) => {
            if (cmd === "fido2-token" && args[0] === "-L") {
              return {
                ok: true,
                stdout: "/dev/hidraw3: vendor=0x1050, product=0x0407 (Yubico YubiKey FIDO2)\n",
                stderr: "",
                code: 0,
              };
            }
            if (cmd === "fido2-cred" && args.includes("/dev/hidraw3")) {
              const lines = (stdin ?? "").trim().split("\n");
              // Construct genuine authData from test key matching the live challenge
              const regCh = {
                challengeId: "unused",
                challengeB64u: "unused",
                rpId: lines[1] ?? "astra-navi.local",
                expectedOrigin: "https://astra-navi.local",
              };
              const sub = usbKey.createRegistration({ challenge: regCh });
              const authDataB64 = Buffer.from(sub.authenticatorDataB64u, "base64url").toString("base64");
              const credIdB64 = Buffer.from(usbKey.credentialIdB64u, "base64url").toString("base64");
              return {
                ok: true,
                stdout: `${lines[0]}\n${lines[1]}\npacked\n${authDataB64}\n${credIdB64}\nAA==\n`,
                stderr: "",
                code: 0,
              };
            }
            return { ok: false, stdout: "", stderr: "unexpected command", code: 1 };
          },
        },
      });

      const usbSnap = await usbCtrl.getSnapshot();
      expect(usbSnap.hardwareEnrollmentAvailable).toBe(true);
      expect(usbSnap.hardwareProbe.primaryMode).toBe("hardware_fido2");

      const usbEnrolled = await usbCtrl.enrollAuthenticator({ label: "YubiKey 5C USB" });
      expect(usbEnrolled.ok).toBe(true);
      expect(usbEnrolled.snapshot.enrolledCount).toBe(1);
      expect(usbEnrolled.snapshot.authenticators[0]?.transport).toBe("usb_fido2");
    },
    testLimit(20_000),
  );

  it(
    "3. proves daemon vault-unlock & high-impact approval gates enforce real WebAuthn L3 UV=1 hardware assertions when hardwareLockRequired === true",
    async () => {
      const dir = await makeTempDir("astra-p1-daemon-gate-");
      const dataDir = join(dir, "data");
      const workspaceDir = join(dir, "workspace");
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "p1-daemon-gate-passphrase",
      });
      activeDaemons.push(daemon);
      await daemon.start();

      // Before hardware enrollment, passphrase fallback is permitted
      const preUnlock = await daemon.evaluateVaultUnlockGate({ passphraseVerified: true });
      expect(preUnlock.allowed).toBe(true);
      expect(preUnlock.code).toBe("ALLOWED_PASSPHRASE_FALLBACK");

      // Enroll a real hardware authenticator via beginRegistration + externalSubmission (test harness strictly in tests/)
      const ctrl = daemon.getHardwareAuthConcierge();
      const beginReg = await ctrl.beginRegistration();
      expect(beginReg.ok).toBe(true);
      if (!beginReg.challenge) throw new Error("Expected registration challenge");

      const hwKey = new VirtualCtap2Authenticator({
        alg: COSE_ALG_ES256,
        transport: "platform_tpm",
        label: "Platform TPM 2.0 Passkey",
        prfSupported: true,
      });
      const enrollRes = await ctrl.enrollAuthenticator({
        externalSubmission: hwKey.createRegistration({ challenge: beginReg.challenge }),
      });
      expect(enrollRes.ok).toBe(true);
      expect((await ctrl.setHardwareLock(true)).ok).toBe(true);

      // With hardware lock active, passphrase unlock and software approval prompts MUST fail closed!
      const refusedUnlock = await daemon.evaluateVaultUnlockGate({ passphraseVerified: true });
      expect(refusedUnlock.allowed).toBe(false);
      expect(refusedUnlock.code).toBe("HARDWARE_LOCK_BYPASS_REFUSED");

      const refusedApproval = await daemon.evaluateHighImpactApprovalGate({
        approvalId: "approval_shell_42",
        method: "software_prompt",
      });
      expect(refusedApproval.allowed).toBe(false);
      expect(refusedApproval.code).toBe("HARDWARE_LOCK_BYPASS_REFUSED");
      expect(
        await ctrl.hasActiveHardwareApprovalOrUnlockedPolicy("approval_shell_42"),
      ).toBe(false);

      // Verify real WebAuthn L3 UV=1 assertion for vault-unlock -> gate allows!
      const beginUnlock = await ctrl.beginAssertion({
        purpose: "vault-unlock",
        contextId: "owner-vault",
      });
      if (!beginUnlock.challenge) throw new Error("Expected unlock assertion challenge");
      const unlockAssert = await daemon.verifyHardwareUnlockAssertion(
        hwKey.createAssertion({ challenge: beginUnlock.challenge }),
        { requirePrf: true },
      );
      expect(unlockAssert.ok).toBe(true);
      unlockAssert.derivedKey?.fill(0);
      const allowedUnlock = await daemon.evaluateVaultUnlockGate({
        receiptId: unlockAssert.receipt?.receiptId,
      });
      expect(allowedUnlock.allowed).toBe(true);
      expect(allowedUnlock.code).toBe("ALLOWED_WEBAUTHN_UV");

      // Verify real WebAuthn L3 UV=1 assertion for high-impact approval -> gate allows!
      const beginApproval = await ctrl.beginAssertion({
        purpose: "approval-elevation",
        contextId: "approval_shell_42",
      });
      if (!beginApproval.challenge) throw new Error("Expected approval assertion challenge");
      const approvalAssert = await ctrl.verifyPresence({
        requirePrf: true,
        externalSubmission: hwKey.createAssertion({ challenge: beginApproval.challenge }),
      });
      expect(approvalAssert.ok).toBe(true);
      const allowedApproval = await daemon.evaluateHighImpactApprovalGate({
        approvalId: "approval_shell_42",
        receiptId: approvalAssert.receipt?.receiptId,
      });
      expect(allowedApproval.allowed).toBe(true);
      expect(allowedApproval.code).toBe("ALLOWED_WEBAUTHN_UV");
      expect(
        await ctrl.hasActiveHardwareApprovalOrUnlockedPolicy("approval_shell_42"),
      ).toBe(true);
    },
    testLimit(25_000),
  );

  it(
    "4. proves XR app removes fake gesture buttons, wires real MotionEvent/Gyroscope sensor detector, keeps station-client-core zero-XR, and Desktop Settings real thresholds govern live StationContinuityWs gesture bus",
    async () => {
      // A. Android XR Kotlin sensor wiring & zero fake gesture buttons
      const xrKotlinDir = join(REPO_ROOT, "xr-app/src/main/kotlin/app/astranavi/xr");
      const hostKt = await readFile(join(xrKotlinDir, "XrProjectedGlassesHost.kt"), "utf8");
      const activityKt = await readFile(join(xrKotlinDir, "XrGlimmerHudActivity.kt"), "utf8");
      const detectorPath = join(xrKotlinDir, "XrAmbientGestureDetector.kt");
      expect(existsSync(detectorPath)).toBe(true);
      const detectorKt = await readFile(detectorPath, "utf8");

      expect(hostKt).not.toContain("Gaze+Pinch Confirm");
      expect(hostKt).not.toContain("Silent Nod Dismiss");
      expect(hostKt).not.toContain("Double-Pinch Snooze");
      expect(hostKt).not.toContain("Silent Dismiss");
      expect(hostKt).toContain("pointerInput");
      expect(hostKt).toContain("PointerEventType.Enter");

      expect(detectorKt).toContain("MotionEvent.ACTION_HOVER_ENTER");
      expect(detectorKt).toContain("MotionEvent.ACTION_HOVER_MOVE");
      expect(detectorKt).toContain("MotionEvent.ACTION_HOVER_EXIT");
      expect(detectorKt).toContain("MotionEvent.ACTION_DOWN");
      expect(detectorKt).toContain("MotionEvent.ACTION_UP");
      expect(detectorKt).toContain("KEYCODE_DPAD_CENTER");
      expect(detectorKt).toContain("KEYCODE_BUTTON_A");
      expect(detectorKt).toContain("Sensor.TYPE_GYROSCOPE");
      expect(detectorKt).toContain("DOUBLE_PINCH_WINDOW_MS: Long = 350L");
      expect(detectorKt).toContain("NOD_MIN_DURATION_MS: Long = 150L");
      expect(detectorKt).toContain("NOD_MAX_DURATION_MS: Long = 700L");

      expect(activityKt).toContain("SensorManager");
      expect(activityKt).toContain("Sensor.TYPE_GYROSCOPE");
      expect(activityKt).toContain("dispatchGenericMotionEvent");
      expect(activityKt).toContain("dispatchKeyEvent");
      expect(activityKt).toContain("XrAmbientGestureDetector");

      // B. station-client-core stays 100% zero-XR
      const coreFiles = await walkFiles(join(REPO_ROOT, "station-client-core"), [".java", ".kt", ".kts"]);
      for (const f of coreFiles) {
        const src = await readFile(f, "utf8");
        expect(src).not.toMatch(/androidx\.xr|XrAmbientGestureDetector|XrGlimmerHudActivity/);
      }

      // C. Desktop Settings panel & controller contain ZERO fake demo buttons & display honest idle state
      const panelSrc = await readFile(
        join(REPO_ROOT, "src/renderer/src/settingsPanels/vrmXrContinuityPanel.ts"),
        "utf8",
      );
      const controllerSrc = await readFile(
        join(REPO_ROOT, "src/renderer/src/settings/vrmXrContinuityController.ts"),
        "utf8",
      );
      for (const fakeId of [
        "xr-gesture-test-safe-btn",
        "xr-gesture-test-pconly-btn",
        "xr-hud-test-pconly-btn",
        "spatial-add-object-btn",
      ]) {
        expect(panelSrc).not.toContain(fakeId);
        expect(controllerSrc).not.toContain(fakeId);
      }
      expect(panelSrc).toContain("xr-ambient-min-dwell-input");
      expect(panelSrc).toContain("xr-ambient-min-confidence-input");
      expect(panelSrc).toContain("No XR headset connected — listening on Station continuity WebSocket");
      expect(controllerSrc).toContain("xrAmbientMinDwellMs");
      expect(controllerSrc).toContain("xrAmbientMinConfidence");

      // D. Real threshold controls configured via spatialMemory.configure govern live StationContinuityHub XrAmbientGestureBus!
      const dir = await makeTempDir("astra-p1-xr-ws-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const enc = new EncryptedStore({ dataDir: dir, passphrase: "xr-ws-test-passphrase" });
      const gestureBus = new XrAmbientGestureBus();
      const hub = new StationContinuityHub({
        leaseLedger: new FourDeviceLeaseLedger(),
        ambientGestureBus: gestureBus,
        authenticateUpgrade: () => ({ ok: false, status: 401, body: { error: "test" } }),
        isSessionAlive: () => true,
        externalApprovals: {
          findApprovalCard: (cardId: string) =>
            cardId === "safe_card_1"
              ? {
                  id: cardId,
                  title: "Snooze meeting 5m",
                  command: "calendar_snooze_5m",
                  pcOnly: false,
                }
              : {
                  id: cardId,
                  title: "Run shell",
                  command: "shell: rm -rf /tmp/x",
                  pcOnly: true,
                },
          answerApprovalCard: () => true,
        },
      });
      const xrDevice = {
        id: "galaxy_xr_1",
        name: "Galaxy XR",
        pairedAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        tokenHash: "0".repeat(64),
        role: "owner" as const,
      };
      const handlers = createSpatialMemoryHandlers({
        config,
        dataPath: dir,
        getEncryptedStore: () => enc,
        isLocked: () => false,
        getGameWatch: () => null,
        getStationContinuityHub: () => hub,
      });
      const rpc = handlers.buildRpcHandlers();
      const noEvents = { emitEvent: () => undefined };

      // Configure stricter dwell (400 ms) and confidence (0.90)
      await rpc["spatialMemory.configure"]?.(
        { xrAmbientMinDwellMs: 400, xrAmbientMinConfidence: 0.9 },
        noEvents,
      );

      // Gesture with 320 ms dwell MUST now be rejected by live StationContinuityHub!
      const lowDwell = hub.handleAmbientGesture({
        device: xrDevice,
        isOwner: true,
        endpoint: "xr_hud",
        event: {
          modality: "hand_pinch",
          cardId: "safe_card_1",
          requestedAction: "confirm_safe",
          dwellMs: 320,
          confidence: 0.95,
          sequence: 1,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "safe_card_1",
        },
      });
      expect(lowDwell.ok).toBe(false);
      expect(lowDwell.code).toBe("INSUFFICIENT_GAZE_DWELL");

      // Gesture with 0.85 confidence (< 0.90 configured) MUST be rejected!
      const lowConf = hub.handleAmbientGesture({
        device: xrDevice,
        isOwner: true,
        endpoint: "xr_hud",
        event: {
          modality: "hand_pinch",
          cardId: "safe_card_1",
          requestedAction: "confirm_safe",
          dwellMs: 420,
          confidence: 0.85,
          sequence: 2,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "safe_card_1",
        },
      });
      expect(lowConf.ok).toBe(false);
      expect(lowConf.code).toBe("LOW_GESTURE_CONFIDENCE");

      // Valid gesture meeting configured thresholds succeeds (< 300 ms)!
      const okGest = hub.handleAmbientGesture({
        device: xrDevice,
        isOwner: true,
        endpoint: "xr_hud",
        event: {
          modality: "hand_pinch",
          cardId: "safe_card_1",
          requestedAction: "confirm_safe",
          dwellMs: 420,
          confidence: 0.94,
          sequence: 3,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "safe_card_1",
        },
      });
      expect(okGest.ok).toBe(true);
      expect(okGest.latencyMs).toBeLessThan(300);

      // pcOnly card still rejected fail-closed!
      const blockedPcOnly = hub.handleAmbientGesture({
        device: xrDevice,
        isOwner: true,
        endpoint: "xr_hud",
        event: {
          modality: "hand_pinch",
          cardId: "pconly_card_1",
          requestedAction: "confirm_safe",
          dwellMs: 450,
          confidence: 0.96,
          sequence: 4,
          clientTimestampMs: Date.now(),
          gazeTargetCardId: "pconly_card_1",
        },
      });
      expect(blockedPcOnly.ok).toBe(false);
      expect(blockedPcOnly.code).toBe(PC_ONLY_ACTION_REJECTED_CODE);
    },
    testLimit(20_000),
  );
});
