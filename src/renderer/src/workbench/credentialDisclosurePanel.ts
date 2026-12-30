import type {
  HardwareAuthSdJwtSnapshotView,
  HardwareAuthSdJwtWorkbenchBridge,
} from "../../../shared/v80HardwareAuthSdJwtIpc.ts";
import type {
  SdJwtDisclosurePreview,
  StoredSdJwtCredentialSummary,
} from "../../../core/sdJwtConcierge.ts";
import {
  performBrowserPlatformAssertion,
  performBrowserPlatformRegistration,
  probeBrowserPlatformAuthenticator,
} from "./webAuthnBrowserCeremony.ts";

/**
 * Pure DOM Workbench *Credentials & Presence* inspector (Roadmap v8 Phase `v8.0` Track 2).
 * Constructed strictly via `document.createElement` and `textContent` (zero unsafe DOM sinks).
 */

export interface CredentialDisclosureUiState {
  selectedCredentialId: string;
  selectedClaimsByCred: Record<string, string[]>;
  audience: string;
  nonce: string;
  issueHardwareBound: boolean;
  lastPreview: SdJwtDisclosurePreview | null;
  lastSelfTestSummary: string | null;
  platformAuthenticatorAvailable?: boolean | null;
  platformProbeStarted?: boolean;
}

export interface CredentialDisclosurePanelDeps {
  credentials: HardwareAuthSdJwtWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatCoseAlg(alg: number): string {
  if (alg === -7) return "ES256 (P-256)";
  if (alg === -8) return "EdDSA (Ed25519)";
  if (alg === -257) return "RS256 (RSA)";
  return `COSE(${alg})`;
}

function hardwareModeBadge(snapshot: HardwareAuthSdJwtSnapshotView): {
  label: string;
  cls: string;
} {
  switch (snapshot.hardwareProbe.primaryMode) {
    case "hardware_tpm_or_enclave":
      return { label: "TPM 2.0 / Enclave Ready", cls: "wb-badge wb-badge-ok" };
    case "hardware_fido2":
      return { label: "FIDO2 Hardware Ready", cls: "wb-badge wb-badge-ok" };
    case "permission_restricted_hardware":
      return { label: "TPM Present (EACCES) · Passphrase Fallback", cls: "wb-badge wb-badge-warn" };
    case "passphrase_fallback":
    default:
      return { label: "Passphrase Fallback Active", cls: "wb-badge" };
  }
}

function availabilityBadgeClass(avail: string): string {
  if (avail === "available") return "wb-badge wb-badge-ok";
  if (avail === "permission_denied") return "wb-badge wb-badge-warn";
  return "wb-badge";
}

function defaultSelectedClaims(cred: StoredSdJwtCredentialSummary): string[] {
  const lowDefaults = cred.claims.filter((c) => c.selectedByDefault).map((c) => c.name);
  if (lowDefaults.length > 0) return lowDefaults;
  const first = cred.claims[0];
  return first ? [first.name] : [];
}

function randomNonce(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `nonce_${hex}`;
}

export function renderWorkbenchCredentialDisclosurePanel(
  container: HTMLElement,
  snapshot: HardwareAuthSdJwtSnapshotView,
  uiState: CredentialDisclosureUiState,
  deps: CredentialDisclosurePanelDeps,
): void {
  container.replaceChildren();

  if (!uiState.audience.trim()) uiState.audience = "https://concierge.example";
  if (!uiState.nonce.trim()) uiState.nonce = randomNonce();
  if (!uiState.platformProbeStarted) {
    uiState.platformProbeStarted = true;
    uiState.platformAuthenticatorAvailable = false;
    void probeBrowserPlatformAuthenticator().then((avail) => {
      if (uiState.platformAuthenticatorAvailable !== avail) {
        uiState.platformAuthenticatorAvailable = avail;
        renderWorkbenchCredentialDisclosurePanel(container, snapshot, uiState, deps);
      }
    });
  }
  const hasRealPlatformAuthenticator = uiState.platformAuthenticatorAvailable === true;
  const fido2Cap = snapshot.hardwareProbe.capabilities.find(
    (c) => c.kind === "fido2" && c.availability === "available",
  );
  const hasRealUsbFido2 = Boolean(fido2Cap);
  const hasPhysicalAuthenticator = hasRealPlatformAuthenticator || hasRealUsbFido2;

  // Keep selected credential synchronized with snapshot
  const activeCred =
    snapshot.credentials.find((c) => c.id === uiState.selectedCredentialId) ??
    snapshot.credentials[0] ??
    null;
  if (activeCred) {
    uiState.selectedCredentialId = activeCred.id;
    if (!uiState.selectedClaimsByCred[activeCred.id]) {
      uiState.selectedClaimsByCred[activeCred.id] = defaultSelectedClaims(activeCred);
    }
  }

  const root = el("div", "wb-stack");
  root.id = "credential-disclosure-root";

  if (snapshot.vaultLocked) {
    const lockBanner = el("section", "wb-card");
    lockBanner.id = "credentials-locked-banner";
    lockBanner.append(
      el("strong", undefined, "Vault Locked — Credentials & Hardware Keys Redacted"),
      el(
        "p",
        "wb-muted",
        "Enrolled WebAuthn authenticators, RFC 9901 SD-JWT credentials, claim previews, and disclosure logs are redacted while the encrypted vault is locked.",
      ),
    );
    root.append(lockBanner);
  }

  // ── 1. Hardware Presence Auth (`WebAuthn L3 prf` + OS TPM / Enclave / FIDO2) ──
  const hwCard = el("section", "wb-card");
  hwCard.id = "hw-presence-card";

  const modeInfo = hardwareModeBadge(snapshot);
  const hwHead = el("div", "wb-card-head");
  const hwTitle = el("h2", undefined, "Hardware Presence Auth (WebAuthn L3 prf & OS TPM / FIDO2)");
  const modeBadge = el("span", modeInfo.cls, modeInfo.label);
  modeBadge.id = "hw-presence-mode-badge";
  modeBadge.dataset["primaryMode"] = snapshot.hardwareProbe.primaryMode;

  const lockBadge = el(
    "span",
    snapshot.hardwareLockRequired ? "wb-badge wb-badge-ok" : "wb-badge",
    snapshot.hardwareLockRequired
      ? "Hardware Lock: Fail-Closed (No Passphrase Bypass)"
      : "Hardware Lock: Off (Passphrase Fallback Permitted)",
  );
  lockBadge.id = "hw-lock-badge";
  lockBadge.dataset["hardwareLock"] = String(snapshot.hardwareLockRequired);

  hwHead.append(hwTitle, modeBadge, lockBadge);

  const hwMeta = el("div", "wb-metrics");
  const mPlatform = el("div", "wb-metric");
  mPlatform.append(
    el("span", "wb-muted", "OS Hardware Probe"),
    el("strong", undefined, `${snapshot.hardwareProbe.platform} · ${snapshot.hardwareProbe.summary}`),
  );
  const mEnrolled = el("div", "wb-metric");
  mEnrolled.append(
    el("span", "wb-muted", "Enrolled WebAuthn L3 Keys"),
    el(
      "strong",
      undefined,
      `${snapshot.enrolledCount} enrolled · ${snapshot.activeElevations.length} active UV=1 elevation(s)`,
    ),
  );
  const mRp = el("div", "wb-metric");
  mRp.append(
    el("span", "wb-muted", "Relying Party / Origin Binding"),
    el("strong", undefined, `${snapshot.rpId} (${snapshot.origin})`),
  );
  hwMeta.append(mPlatform, mEnrolled, mRp);

  const capList = el("div", "wb-stack");
  capList.id = "hw-capabilities-list";
  for (const cap of snapshot.hardwareProbe.capabilities) {
    const row = el("div", "wb-card-head");
    row.dataset["capabilityKind"] = cap.kind;
    row.dataset["capabilityAvailability"] = cap.availability;
    row.append(
      el("span", availabilityBadgeClass(cap.availability), `${cap.kind}: ${cap.availability}`),
      el("span", "wb-muted", cap.detail),
    );
    capList.append(row);
  }

  const hwActions = el("div", "wb-inline-actions");

  const probeBtn = el("button", "btn-secondary", "Probe OS Hardware");
  probeBtn.type = "button";
  probeBtn.id = "hw-probe-btn";
  probeBtn.addEventListener("click", () => {
    probeBtn.disabled = true;
    void (async () => {
      try {
        uiState.platformAuthenticatorAvailable = await probeBrowserPlatformAuthenticator();
        const res = await deps.credentials.probeHardware();
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        probeBtn.disabled = false;
      }
    })();
  });

  const enrollBtn = el("button", "btn-primary", "Enroll Hardware Passkey (WebAuthn L3 + prf)");
  enrollBtn.type = "button";
  enrollBtn.id = "hw-enroll-btn";
  enrollBtn.disabled = snapshot.vaultLocked || !hasPhysicalAuthenticator;
  enrollBtn.addEventListener("click", () => {
    enrollBtn.disabled = true;
    void (async () => {
      try {
        const label = `Hardware Passkey #${snapshot.enrolledCount + 1} (WebAuthn L3)`;
        if (hasRealPlatformAuthenticator) {
          const res = await performBrowserPlatformRegistration({
            credentials: deps.credentials,
            label,
            platform: snapshot.hardwareProbe.platform,
          });
          if (!res) {
            deps.setStatus("Hardware passkey enrollment cancelled or unsupported.");
            return;
          }
          deps.setStatus(res.message);
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
          return;
        }
        const usbPath = fido2Cap?.devicePaths?.[0];
        const res = await deps.credentials.enrollAuthenticator({
          label,
          ...(usbPath ? { usbFido2DevicePath: usbPath } : {}),
        });
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        enrollBtn.disabled = snapshot.vaultLocked || !hasPhysicalAuthenticator;
      }
    })();
  });

  const lockToggleBtn = el(
    "button",
    snapshot.hardwareLockRequired ? "btn-secondary" : "btn-primary",
    snapshot.hardwareLockRequired ? "Disable Hardware Lock" : "Enable Fail-Closed Hardware Lock",
  );
  lockToggleBtn.type = "button";
  lockToggleBtn.id = "hw-lock-toggle-btn";
  lockToggleBtn.disabled =
    snapshot.vaultLocked ||
    (!snapshot.hardwareLockRequired && (!hasPhysicalAuthenticator || snapshot.enrolledCount === 0));
  lockToggleBtn.addEventListener("click", () => {
    lockToggleBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.credentials.setHardwareLock(!snapshot.hardwareLockRequired);
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        lockToggleBtn.disabled = false;
      }
    })();
  });

  const verifyPresenceBtn = el("button", "btn-secondary", "Verify UV=1 Presence & PRF KEK");
  verifyPresenceBtn.type = "button";
  verifyPresenceBtn.id = "hw-verify-presence-btn";
  verifyPresenceBtn.disabled = snapshot.vaultLocked || snapshot.enrolledCount === 0;
  verifyPresenceBtn.addEventListener("click", () => {
    verifyPresenceBtn.disabled = true;
    void (async () => {
      try {
        const contextId = activeCred?.hardwareBound ? activeCred.id : "owner-vault";
        const purpose = activeCred?.hardwareBound ? "sdjwt-holder-binding" : "vault-unlock";
        const firstAuth = snapshot.authenticators[0];
        if (firstAuth && firstAuth.transport !== "usb_fido2") {
          const res = await performBrowserPlatformAssertion({
            credentials: deps.credentials,
            purpose,
            contextId,
            fallbackCredentialIdB64u: firstAuth.credentialIdB64u,
          });
          if (!res) {
            deps.setStatus("Hardware presence verification cancelled.");
            return;
          }
          deps.setStatus(res.message);
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
          return;
        }
        const usbPath = fido2Cap?.devicePaths?.[0];
        const res = await deps.credentials.verifyPresence({
          purpose,
          contextId,
          requirePrf: true,
          ...(usbPath ? { usbFido2DevicePath: usbPath } : {}),
        });
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        verifyPresenceBtn.disabled = snapshot.vaultLocked || snapshot.enrolledCount === 0;
      }
    })();
  });

  const selfTestBtn = el("button", "btn-secondary", "Run WebAuthn + SD-JWT Self-Test");
  selfTestBtn.type = "button";
  selfTestBtn.id = "hw-selftest-btn";
  selfTestBtn.disabled = snapshot.vaultLocked;
  selfTestBtn.addEventListener("click", () => {
    selfTestBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.credentials.runSelfTest();
        uiState.lastSelfTestSummary = `${res.ok ? "PASS" : "FAIL"}: ${res.message}`;
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        selfTestBtn.disabled = false;
      }
    })();
  });

  hwActions.append(probeBtn, enrollBtn, lockToggleBtn, verifyPresenceBtn, selfTestBtn);

  const authList = el("div", "wb-stack");
  authList.id = "hw-authenticators-list";
  if (snapshot.authenticators.length === 0) {
    const emptyMsg = el(
      "p",
      "wb-muted",
      snapshot.vaultLocked
        ? "Redacted while vault is locked."
        : !hasPhysicalAuthenticator
          ? "No physical hardware authenticator available on this system — local passphrase unlock remains active."
          : "No hardware authenticators enrolled yet. Local passphrase fallback remains active until enrolled.",
    );
    if (!snapshot.vaultLocked && !hasPhysicalAuthenticator) {
      emptyMsg.id = "hw-unavailable-notice";
    }
    authList.append(emptyMsg);
  } else {
    for (const auth of snapshot.authenticators) {
      const item = el("div", "wb-card-head");
      item.dataset["authenticatorId"] = auth.credentialIdB64u;
      const revokeBtn = el("button", "btn-secondary", "Revoke");
      revokeBtn.type = "button";
      revokeBtn.addEventListener("click", () => {
        revokeBtn.disabled = true;
        void (async () => {
          try {
            const res = await deps.credentials.revokeAuthenticator(auth.credentialIdB64u);
            deps.setStatus(res.message);
            renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
          } catch (error) {
            deps.setStatus(error instanceof Error ? error.message : String(error));
          } finally {
            revokeBtn.disabled = false;
          }
        })();
      });
      item.append(
        el("strong", undefined, auth.label),
        el("span", "wb-badge", formatCoseAlg(auth.coseAlg)),
        el("span", auth.prfEnabled ? "wb-badge wb-badge-ok" : "wb-badge", auth.prfEnabled ? "prf: on" : "prf: off"),
        el("span", "wb-badge", `signCount: ${auth.signCount}`),
        revokeBtn,
      );
      authList.append(item);
    }
  }

  if (uiState.lastSelfTestSummary) {
    const stBox = el("p", "wb-muted", uiState.lastSelfTestSummary);
    stBox.id = "hw-selftest-result";
    hwCard.append(hwHead, hwMeta, capList, hwActions, authList, stBox);
  } else {
    hwCard.append(hwHead, hwMeta, capList, hwActions, authList);
  }

  // ── 2. RFC 9901 SD-JWT Credential & Selective Disclosure Preview Card ──
  const sdCard = el("section", "wb-card");
  sdCard.id = "sdjwt-disclosure-card";

  const sdHead = el("div", "wb-card-head");
  sdHead.append(
    el("h2", undefined, "Credential & Disclosure Preview (IETF RFC 9901 SD-JWT + kb+jwt)"),
    el(
      "span",
      "wb-badge",
      `${snapshot.credentials.length} stored credential(s)`,
    ),
  );

  const issueRow = el("div", "wb-inline-actions");
  const hwBoundLabel = el("label", "wb-muted");
  const hwBoundChk = el("input");
  hwBoundChk.type = "checkbox";
  hwBoundChk.id = "sdjwt-hardware-bound-chk";
  hwBoundChk.checked = uiState.issueHardwareBound;
  hwBoundChk.addEventListener("change", () => {
    uiState.issueHardwareBound = hwBoundChk.checked;
  });
  hwBoundLabel.append(hwBoundChk, document.createTextNode(" Hardware-bind kb+jwt (require UV=1)"));

  const issueSampleBtn = el(
    "button",
    "btn-primary",
    "Issue 6-Claim Identity Credential (RFC 9901)",
  );
  issueSampleBtn.type = "button";
  issueSampleBtn.id = "sdjwt-issue-sample-btn";
  issueSampleBtn.disabled = snapshot.vaultLocked;
  issueSampleBtn.addEventListener("click", () => {
    issueSampleBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.credentials.issueCredential({
          preset: "identity_membership_6claim",
          alg: "ES256",
          hardwareBound: uiState.issueHardwareBound,
        });
        const newest = res.snapshot.credentials[0];
        if (newest) {
          uiState.selectedCredentialId = newest.id;
          uiState.selectedClaimsByCred[newest.id] = defaultSelectedClaims(newest);
          uiState.lastPreview = null;
        }
        deps.setStatus(res.message);
        renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        issueSampleBtn.disabled = false;
      }
    })();
  });
  issueRow.append(issueSampleBtn, hwBoundLabel);
  sdCard.append(sdHead, issueRow);

  if (!activeCred) {
    sdCard.append(
      el(
        "p",
        "wb-muted",
        snapshot.vaultLocked
          ? "Redacted while vault is locked."
          : "No SD-JWT credentials stored in concierge-sdjwt-vault.enc yet. Issue the 6-claim RFC 9901 sample credential above to inspect selective disclosure and kb+jwt binding.",
      ),
    );
  } else {
    // Selector + audience + nonce controls
    const selectorRow = el("div", "wb-inline-actions");
    const credSelect = el("select");
    credSelect.id = "sdjwt-credential-select";
    for (const cred of snapshot.credentials) {
      const opt = el("option", undefined, `${cred.label} (${cred.alg}, ${cred.claims.length} claims)`);
      opt.value = cred.id;
      if (cred.id === activeCred.id) opt.selected = true;
      credSelect.append(opt);
    }
    credSelect.addEventListener("change", () => {
      uiState.selectedCredentialId = credSelect.value;
      uiState.lastPreview = null;
      renderWorkbenchCredentialDisclosurePanel(container, snapshot, uiState, deps);
    });

    const deleteBtn = el("button", "btn-secondary", "Delete Credential");
    deleteBtn.type = "button";
    deleteBtn.id = "sdjwt-delete-btn";
    deleteBtn.addEventListener("click", () => {
      deleteBtn.disabled = true;
      void (async () => {
        try {
          const res = await deps.credentials.deleteCredential(activeCred.id);
          uiState.lastPreview = null;
          deps.setStatus(res.message);
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
        } catch (error) {
          deps.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
          deleteBtn.disabled = false;
        }
      })();
    });
    selectorRow.append(credSelect, deleteBtn);

    const bindingRow = el("div", "wb-inline-actions");
    const audLabel = el("label", "wb-muted", "Audience (aud): ");
    const audInput = el("input");
    audInput.type = "text";
    audInput.id = "sdjwt-audience-input";
    audInput.value = uiState.audience;
    audInput.addEventListener("input", () => {
      uiState.audience = audInput.value;
    });
    audLabel.append(audInput);

    const nonceLabel = el("label", "wb-muted", "Challenge Nonce: ");
    const nonceInput = el("input");
    nonceInput.type = "text";
    nonceInput.id = "sdjwt-nonce-input";
    nonceInput.value = uiState.nonce;
    nonceInput.addEventListener("input", () => {
      uiState.nonce = nonceInput.value;
    });
    nonceLabel.append(nonceInput);
    bindingRow.append(audLabel, nonceLabel);

    // Per-claim disclosure checkboxes
    const selectedSet = new Set(uiState.selectedClaimsByCred[activeCred.id] ?? []);
    const claimsBox = el("div", "wb-stack");
    claimsBox.id = "sdjwt-claim-checkboxes";
    claimsBox.append(
      el(
        "strong",
        undefined,
        "Select Exact Minimal Claims to Disclose (unchecked claims emit 0 wire bytes):",
      ),
    );
    for (const claim of activeCred.claims) {
      const row = el("label", "wb-card-head");
      row.dataset["claimRow"] = claim.name;
      const chk = el("input");
      chk.type = "checkbox";
      chk.id = `sdjwt-claim-chk-${claim.name}`;
      chk.dataset["claimName"] = claim.name;
      chk.checked = selectedSet.has(claim.name);
      chk.addEventListener("change", () => {
        const next = new Set(uiState.selectedClaimsByCred[activeCred.id] ?? []);
        if (chk.checked) next.add(claim.name);
        else next.delete(claim.name);
        uiState.selectedClaimsByCred[activeCred.id] = [...next];
        uiState.lastPreview = null;
        renderWorkbenchCredentialDisclosurePanel(container, snapshot, uiState, deps);
      });
      const sensCls =
        claim.sensitivity === "high"
          ? "wb-badge wb-badge-warn"
          : claim.sensitivity === "medium"
            ? "wb-badge"
            : "wb-badge wb-badge-ok";
      row.append(
        chk,
        el("strong", undefined, claim.name),
        el("span", sensCls, `${claim.sensitivity} sensitivity`),
        el("span", "wb-muted", `preview: ${claim.previewValue}`),
      );
      claimsBox.append(row);
    }

    // Live Disclosure & kb+jwt Binding Preview Box
    const sharedNow = activeCred.claims.filter((c) => selectedSet.has(c.name));
    const withheldNow = activeCred.claims.filter((c) => !selectedSet.has(c.name));

    const previewBox = el("div", "wb-card");
    previewBox.id = "sdjwt-preview-box";
    const sharedText =
      sharedNow.length > 0
        ? sharedNow.map((c) => `${c.name}=${c.previewValue}`).join(", ")
        : "(none — proof of possession only)";
    const withheldText =
      withheldNow.length > 0 ? withheldNow.map((c) => c.name).join(", ") : "(none)";

    const sharedP = el("p", undefined, `Minimal Fields Shared (${sharedNow.length}): ${sharedText}`);
    sharedP.id = "sdjwt-shared-fields-preview";
    const withheldP = el(
      "p",
      "wb-muted",
      `Withheld Fields (${withheldNow.length}, 0 wire bytes): ${withheldText}`,
    );
    withheldP.id = "sdjwt-withheld-fields-preview";
    const kbPreviewP = el(
      "p",
      "wb-muted",
      `kb+jwt Binding Preview: typ=kb+jwt · alg=${activeCred.holderAlg} · aud=${uiState.audience} · nonce=${uiState.nonce}${
        uiState.lastPreview?.credentialId === activeCred.id
          ? ` · sd_hash=${uiState.lastPreview.kbJwtPreview.sdHashPreview.slice(0, 18)}…`
          : ""
      } · hardwarePresence=${activeCred.hardwareBound ? "REQUIRED (UV=1)" : "optional"}`,
    );
    kbPreviewP.id = "sdjwt-kbjwt-preview";
    previewBox.append(sharedP, withheldP, kbPreviewP);

    const sdActions = el("div", "wb-inline-actions");

    const previewBtn = el("button", "btn-secondary", "Compute Live sd_hash Preview");
    previewBtn.type = "button";
    previewBtn.id = "sdjwt-preview-btn";
    previewBtn.addEventListener("click", () => {
      previewBtn.disabled = true;
      void (async () => {
        try {
          const res = await deps.credentials.previewDisclosure({
            credentialId: activeCred.id,
            revealClaimNames: uiState.selectedClaimsByCred[activeCred.id] ?? [],
            audience: uiState.audience,
            nonce: uiState.nonce,
          });
          if (res.preview) uiState.lastPreview = res.preview;
          deps.setStatus(res.message);
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
        } catch (error) {
          deps.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
          previewBtn.disabled = false;
        }
      })();
    });

    const presentBtn = el("button", "btn-primary", "Approve & Present Minimal SD-JWT");
    presentBtn.type = "button";
    presentBtn.id = "sdjwt-present-btn";
    presentBtn.addEventListener("click", () => {
      presentBtn.disabled = true;
      void (async () => {
        try {
          const matchingElev = snapshot.activeElevations.find(
            (e) => e.purpose === "sdjwt-holder-binding" && e.contextId === activeCred.id,
          );
          const res = await deps.credentials.presentCredential({
            credentialId: activeCred.id,
            revealClaimNames: uiState.selectedClaimsByCred[activeCred.id] ?? [],
            audience: uiState.audience,
            nonce: uiState.nonce,
            hardwarePresenceReceiptId: matchingElev?.receiptId,
          });
          deps.setStatus(res.message);
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
        } catch (error) {
          deps.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
          presentBtn.disabled = false;
        }
      })();
    });

    const verifyBtn = el("button", "btn-secondary", "Verify Presented SD-JWT + kb+jwt");
    verifyBtn.type = "button";
    verifyBtn.id = "sdjwt-verify-btn";
    verifyBtn.disabled = !snapshot.lastPresentation;
    verifyBtn.addEventListener("click", () => {
      const lastPres = snapshot.lastPresentation;
      if (!lastPres) return;
      verifyBtn.disabled = true;
      void (async () => {
        try {
          const res = await deps.credentials.verifyPresentation({
            presentation: lastPres.presentation,
            issuerPublicKeyPem: lastPres.issuerPublicKeyPem,
            expectedAudience: lastPres.audience,
            expectedNonce: lastPres.nonce,
          });
          deps.setStatus(res.message);
          // A nonce counts once: the next credential to be shown needs another one.
          const checked = res.snapshot.lastVerification;
          const spent = checked?.valid === true || checked?.errorCode === "SDJWT_NONCE_REPLAYED";
          if (spent && uiState.nonce === lastPres.nonce) uiState.nonce = randomNonce();
          renderWorkbenchCredentialDisclosurePanel(container, res.snapshot, uiState, deps);
        } catch (error) {
          deps.setStatus(error instanceof Error ? error.message : String(error));
        } finally {
          verifyBtn.disabled = false;
        }
      })();
    });

    sdActions.append(previewBtn, presentBtn, verifyBtn);
    sdCard.append(selectorRow, bindingRow, claimsBox, previewBox, sdActions);
  }

  // ── 3. Live Presentation Wire Audit & Verification Receipt Card ──
  if (snapshot.lastPresentation) {
    const pres = snapshot.lastPresentation;
    const resCard = el("section", "wb-card");
    resCard.id = "sdjwt-result-card";
    const resHead = el("div", "wb-card-head");
    const leakBadge = el(
      "span",
      pres.wireLeakAudit.clean ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
      pres.wireLeakAudit.clean
        ? `Wire Leak Audit: 0 Undisclosed Leaks (${pres.withheldClaimNames.length} withheld)`
        : "Wire Leak Audit: LEAK DETECTED",
    );
    leakBadge.id = "sdjwt-leak-audit-badge";
    leakBadge.dataset["wireLeakClean"] = String(pres.wireLeakAudit.clean);

    resHead.append(el("h2", undefined, "Presented RFC 9901 SD-JWT & Verification Receipt"), leakBadge);
    if (snapshot.lastVerification) {
      const v = snapshot.lastVerification;
      const vBadge = el(
        "span",
        v.valid ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
        v.valid
          ? `RFC 9901 Verified (${v.disclosedClaimNames?.length ?? 0} disclosed · ${v.hiddenDigestCount ?? 0} hidden _sd digests)`
          : `Verification Rejected (${v.errorCode ?? "INVALID"})`,
      );
      vBadge.id = "sdjwt-verify-badge";
      vBadge.dataset["sdjwtVerified"] = String(v.valid);
      resHead.append(vBadge);
    }

    const revealedLine = el(
      "p",
      undefined,
      `Disclosed Claims: ${JSON.stringify(pres.revealedClaims)} · Withheld: [${pres.withheldClaimNames.join(", ")}]`,
    );
    revealedLine.id = "sdjwt-presented-claims";

    const compactLine = el(
      "p",
      "wb-muted",
      `Compact Wire Payload (${pres.presentation.length} chars, sd_hash=${pres.sdHash.slice(0, 18)}…): ${pres.presentation.slice(0, 120)}…`,
    );
    compactLine.id = "sdjwt-compact-preview";

    resCard.append(resHead, revealedLine, compactLine);
    root.append(hwCard, sdCard, resCard);
  } else {
    root.append(hwCard, sdCard);
  }

  container.append(root);
}
