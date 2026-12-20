import { randomBytes } from "node:crypto";
import { BrowserWindow, ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import { runElectronPackagedWebAuthnCeremony } from "./webAuthnCeremonyHost.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { HardwareAuthConciergeController } from "../daemon/handlers/hardwareAuthConciergeHandlers.ts";
import {
  HARDWARE_AUTH_SDJWT_IPC_CHANNELS,
  type HardwareAuthBeginAssertionRequest,
  type HardwareAuthBeginRegistrationRequest,
  type HardwareAuthEnrollRequest,
  type HardwareAuthSdJwtActionResult,
  type HardwareAuthSdJwtSnapshotView,
  type HardwareAuthVerifyPresenceRequest,
  type SdJwtIssueCredentialRequest,
  type SdJwtPresentCredentialRequest,
  type SdJwtPreviewDisclosureRequest,
  type SdJwtVerifyPresentationRequest,
} from "../shared/v80HardwareAuthSdJwtIpc.ts";

/**
 * Main-process IPC controller for Roadmap v8 Phase `v8.0` Track 2 Workbench
 * *Credentials & Presence* (`src/main/hardwareAuthConciergeIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow(event)` (`isAuthorizedSender(event)`).
 * - Every mutating handler enforces `assertDataUnlocked(...)` fail-closed.
 * - Read-only `snapshot` redacts authenticators, credentials, audit log, and presentations
 *   whenever `isLocked()` is true (`vaultLocked: true`).
 */

export { HARDWARE_AUTH_SDJWT_IPC_CHANNELS };

export interface HardwareAuthConciergeIpcDeps {
  readonly config: ConfigStore;
  readonly hardwareAuthConcierge?: () => HardwareAuthConciergeController | null;
  readonly attachedClient?: () => AttachedDaemonClient | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface HardwareAuthConciergeIpcController {
  registerIpc(): void;
  getSnapshot(): Promise<HardwareAuthSdJwtSnapshotView>;
  probeHardware(): Promise<HardwareAuthSdJwtActionResult>;
  beginRegistration(raw?: unknown): Promise<HardwareAuthSdJwtActionResult>;
  beginAssertion(raw?: unknown): Promise<HardwareAuthSdJwtActionResult>;
  runPackagedRegistration(raw?: unknown, parentWindow?: BrowserWindow | null): Promise<HardwareAuthSdJwtActionResult>;
  runPackagedAssertion(raw?: unknown, parentWindow?: BrowserWindow | null): Promise<HardwareAuthSdJwtActionResult>;
  enrollAuthenticator(raw?: unknown): Promise<HardwareAuthSdJwtActionResult>;
  revokeAuthenticator(rawId: unknown): Promise<HardwareAuthSdJwtActionResult>;
  setHardwareLock(rawRequired: unknown): Promise<HardwareAuthSdJwtActionResult>;
  verifyPresence(raw?: unknown): Promise<HardwareAuthSdJwtActionResult>;
  issueCredential(raw?: unknown): Promise<HardwareAuthSdJwtActionResult>;
  previewDisclosure(raw: unknown): Promise<HardwareAuthSdJwtActionResult>;
  presentCredential(raw: unknown): Promise<HardwareAuthSdJwtActionResult>;
  verifyPresentation(raw: unknown): Promise<HardwareAuthSdJwtActionResult>;
  deleteCredential(rawId: unknown): Promise<HardwareAuthSdJwtActionResult>;
  runSelfTest(): Promise<HardwareAuthSdJwtActionResult>;
}

function redactSnapshotForLock(
  snap: HardwareAuthSdJwtSnapshotView,
): HardwareAuthSdJwtSnapshotView {
  return {
    ...snap,
    vaultLocked: true,
    hardwareLockRequired: false,
    enrolledCount: 0,
    authenticators: [],
    activeElevations: [],
    recentAudit: [],
    credentials: [],
    lastPresentation: null,
    lastVerification: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function fallbackSnapshot(config: ConfigStore, locked: boolean): HardwareAuthSdJwtSnapshotView {
  return {
    vaultLocked: locked,
    handsOff: config.value.handsOff === true,
    hardwareProbe: {
      platform: process.platform,
      probedAt: new Date().toISOString(),
      primaryMode: "passphrase_fallback",
      passphraseFallbackAvailable: true,
      hardwareReady: false,
      capabilities: [],
      summary: "daemon unavailable",
    },
    hardwareEnrollmentAvailable: false,
    rpId: "astra-navi.local",
    origin: "https://astra-navi.local",
    hardwareLockRequired: false,
    enrolledCount: 0,
    authenticators: [],
    activeElevations: [],
    recentAudit: [],
    credentials: [],
    lastPresentation: null,
    lastVerification: null,
    lastUpdatedAtMs: Date.now(),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function createHardwareAuthConciergeIpc(
  deps: HardwareAuthConciergeIpcDeps,
): HardwareAuthConciergeIpcController {
  let registered = false;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const getSnapshot = async (): Promise<HardwareAuthSdJwtSnapshotView> => {
    const locked = deps.isLocked?.() === true;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) {
      const snap = await ctrl.getSnapshot();
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const snap = await attached.call<HardwareAuthSdJwtSnapshotView>(
        "hardwareAuthSdJwt.snapshot",
        {},
      );
      return locked ? redactSnapshotForLock(snap) : snap;
    }
    return fallbackSnapshot(deps.config, locked);
  };

  const unavailable = async (): Promise<HardwareAuthSdJwtActionResult> => ({
    ok: false,
    code: "DAEMON_UNAVAILABLE",
    message: "Hardware Presence & SD-JWT controller is unavailable.",
    snapshot: await getSnapshot(),
  });

  const probeHardware = async (): Promise<HardwareAuthSdJwtActionResult> => {
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) {
      const res = await ctrl.probeHardware();
      return deps.isLocked?.() === true
        ? { ...res, snapshot: redactSnapshotForLock(res.snapshot) }
        : res;
    }
    const attached = deps.attachedClient?.();
    if (attached) {
      const res = await attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.probeHardware",
        {},
      );
      return deps.isLocked?.() === true
        ? { ...res, snapshot: redactSnapshotForLock(res.snapshot) }
        : res;
    }
    return unavailable();
  };

  const beginRegistration = async (raw?: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("starting WebAuthn L3 hardware registration");
    const req = asObject(raw) as HardwareAuthBeginRegistrationRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.beginRegistration(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.beginRegistration",
        req as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const beginAssertion = async (raw?: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("starting WebAuthn L3 hardware assertion");
    const req = asObject(raw) as HardwareAuthBeginAssertionRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.beginAssertion(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.beginAssertion",
        req as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const enrollAuthenticator = async (raw?: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("enrolling WebAuthn L3 hardware authenticator");
    const req = asObject(raw) as HardwareAuthEnrollRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.enrollAuthenticator(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.enrollAuthenticator",
        req as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const revokeAuthenticator = async (rawId: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("revoking WebAuthn L3 hardware authenticator");
    const credentialIdB64u = typeof rawId === "string" ? rawId.trim().slice(0, 512) : "";
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.revokeAuthenticator(credentialIdB64u);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.revokeAuthenticator",
        { credentialIdB64u },
      );
    }
    return unavailable();
  };

  const setHardwareLock = async (rawRequired: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("updating fail-closed hardware lock policy");
    const required = rawRequired === true;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.setHardwareLock(required);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>("hardwareAuthSdJwt.setHardwareLock", {
        required,
      });
    }
    return unavailable();
  };

  const verifyPresence = async (raw?: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("verifying WebAuthn L3 hardware presence");
    const req = asObject(raw) as HardwareAuthVerifyPresenceRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.verifyPresence(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.verifyPresence",
        req as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const issueCredential = async (raw?: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("issuing RFC 9901 SD-JWT credential");
    const req = asObject(raw) as SdJwtIssueCredentialRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.issueCredential(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.issueCredential",
        req as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const previewDisclosure = async (raw: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("previewing RFC 9901 SD-JWT selective disclosure");
    const req = asObject(raw) as unknown as SdJwtPreviewDisclosureRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.previewDisclosure(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.previewDisclosure",
        req as unknown as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const presentCredential = async (raw: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("approving and presenting RFC 9901 SD-JWT");
    const req = asObject(raw) as unknown as SdJwtPresentCredentialRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.presentCredential(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.presentCredential",
        req as unknown as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const verifyPresentation = async (raw: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("verifying RFC 9901 SD-JWT presentation");
    const req = asObject(raw) as unknown as SdJwtVerifyPresentationRequest;
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.verifyPresentation(req);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>(
        "hardwareAuthSdJwt.verifyPresentation",
        req as unknown as Record<string, unknown>,
      );
    }
    return unavailable();
  };

  const deleteCredential = async (rawId: unknown): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("deleting RFC 9901 SD-JWT credential");
    const credentialId = typeof rawId === "string" ? rawId.trim().slice(0, 128) : "";
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.deleteCredential(credentialId);
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>("hardwareAuthSdJwt.deleteCredential", {
        credentialId,
      });
    }
    return unavailable();
  };

  const runSelfTest = async (): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("running WebAuthn L3 & RFC 9901 SD-JWT self-test");
    const ctrl = deps.hardwareAuthConcierge?.();
    if (ctrl) return ctrl.runSelfTest();
    const attached = deps.attachedClient?.();
    if (attached) {
      return attached.call<HardwareAuthSdJwtActionResult>("hardwareAuthSdJwt.runSelfTest", {});
    }
    return unavailable();
  };

  const runPackagedRegistration = async (
    raw?: unknown,
    parentWindow?: BrowserWindow | null,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    assertDataUnlocked("enrolling a hardware passkey in the packaged app");
    const req = asObject(raw);
    const label = typeof req["label"] === "string" && req["label"].trim() ? req["label"].trim().slice(0, 80) : "Platform Passkey";
    const platform = typeof req["platform"] === "string" ? req["platform"] : process.platform;
    let challengeId = "";
    const outcome = await runElectronPackagedWebAuthnCeremony({
      parentWindow,
      buildPayload: async ({ origin, rpId }) => {
        const begin = await beginRegistration({ expectedOrigin: origin, rpId });
        if (!begin.ok || !begin.challenge) return null;
        challengeId = begin.challenge.challengeId;
        return {
          mode: "register",
          challengeB64u: begin.challenge.challengeB64u,
          rpId: begin.challenge.rpId,
          rpName: "Astra Navi",
          userIdB64u: randomBytes(16).toString("base64url"),
          userName: "astra-owner",
          userDisplayName: "Astra Navi Owner",
          prfSaltB64u: randomBytes(32).toString("base64url"),
          label,
        };
      },
    });
    if (!outcome.ok || outcome.mode !== "register") {
      return {
        ok: false,
        code: !outcome.ok && outcome.cancelled ? "CEREMONY_CANCELLED" : "CEREMONY_FAILED",
        message: !outcome.ok ? outcome.error : "Unexpected ceremony outcome.",
        snapshot: await getSnapshot(),
      };
    }
    return enrollAuthenticator({
      externalSubmission: {
        challengeId,
        label,
        transport: platform === "darwin" ? "platform_enclave" : "platform_tpm",
        clientDataJSONB64u: outcome.clientDataJSONB64u,
        authenticatorDataB64u: outcome.authenticatorDataB64u,
        attestationObjectB64u: outcome.attestationObjectB64u,
        prfSupported: outcome.prfSupported,
      },
    });
  };

  const runPackagedAssertion = async (
    raw?: unknown,
    parentWindow?: BrowserWindow | null,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const req = asObject(raw);
    const purpose =
      req["purpose"] === "vault-unlock" ||
      req["purpose"] === "approval-elevation" ||
      req["purpose"] === "voice-elevation" ||
      req["purpose"] === "sdjwt-holder-binding"
        ? req["purpose"]
        : "vault-unlock";
    const contextId = typeof req["contextId"] === "string" && req["contextId"].trim() ? req["contextId"].trim() : "packaged-app";
    const fallbackCredentialIdB64u =
      typeof req["fallbackCredentialIdB64u"] === "string" ? req["fallbackCredentialIdB64u"] : "";
    let challengeId = "";
    const outcome = await runElectronPackagedWebAuthnCeremony({
      parentWindow,
      buildPayload: async ({ origin, rpId }) => {
        const begin = await beginAssertion({ purpose, contextId, expectedOrigin: origin, rpId });
        if (!begin.ok || !begin.challenge) return null;
        challengeId = begin.challenge.challengeId;
        return {
          mode: "assert",
          challengeB64u: begin.challenge.challengeB64u,
          rpId: begin.challenge.rpId,
          allowCredentialIds: begin.allowCredentialIds ?? (fallbackCredentialIdB64u ? [fallbackCredentialIdB64u] : []),
          ...(begin.challenge.prfSaltB64u ? { prfSaltB64u: begin.challenge.prfSaltB64u } : {}),
        };
      },
    });
    if (!outcome.ok || outcome.mode !== "assert") {
      return {
        ok: false,
        code: !outcome.ok && outcome.cancelled ? "CEREMONY_CANCELLED" : "CEREMONY_FAILED",
        message: !outcome.ok ? outcome.error : "Unexpected ceremony outcome.",
        snapshot: await getSnapshot(),
      };
    }
    return verifyPresence({
      requirePrf: Boolean(outcome.prfOutputFirstB64u),
      externalSubmission: {
        challengeId,
        credentialIdB64u: outcome.credentialIdB64u,
        clientDataJSONB64u: outcome.clientDataJSONB64u,
        authenticatorDataB64u: outcome.authenticatorDataB64u,
        signatureB64u: outcome.signatureB64u,
        ...(outcome.prfOutputFirstB64u ? { prfOutputFirstB64u: outcome.prfOutputFirstB64u } : {}),
      },
    });
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.snapshot, (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot();
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.probeHardware, (event) => {
      assertWorkbenchWindow(event);
      return probeHardware();
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.beginRegistration, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return beginRegistration(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.beginAssertion, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return beginAssertion(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.runPackagedRegistration, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return runPackagedRegistration(raw, BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.runPackagedAssertion, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return runPackagedAssertion(raw, BrowserWindow.fromWebContents(event.sender));
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.enrollAuthenticator, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return enrollAuthenticator(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.revokeAuthenticator, (event, rawId: unknown) => {
      assertWorkbenchWindow(event);
      return revokeAuthenticator(rawId);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.setHardwareLock, (event, rawRequired: unknown) => {
      assertWorkbenchWindow(event);
      return setHardwareLock(rawRequired);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.verifyPresence, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return verifyPresence(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.issueCredential, (event, raw?: unknown) => {
      assertWorkbenchWindow(event);
      return issueCredential(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.previewDisclosure, (event, raw: unknown) => {
      assertWorkbenchWindow(event);
      return previewDisclosure(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.presentCredential, (event, raw: unknown) => {
      assertWorkbenchWindow(event);
      return presentCredential(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.verifyPresentation, (event, raw: unknown) => {
      assertWorkbenchWindow(event);
      return verifyPresentation(raw);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.deleteCredential, (event, rawId: unknown) => {
      assertWorkbenchWindow(event);
      return deleteCredential(rawId);
    });
    ipcMain.handle(HARDWARE_AUTH_SDJWT_IPC_CHANNELS.runSelfTest, (event) => {
      assertWorkbenchWindow(event);
      return runSelfTest();
    });
  };

  return {
    registerIpc,
    getSnapshot,
    probeHardware,
    beginRegistration,
    beginAssertion,
    runPackagedRegistration,
    runPackagedAssertion,
    enrollAuthenticator,
    revokeAuthenticator,
    setHardwareLock,
    verifyPresence,
    issueCredential,
    previewDisclosure,
    presentCredential,
    verifyPresentation,
    deleteCredential,
    runSelfTest,
  };
}
