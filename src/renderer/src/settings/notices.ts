import type { SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, redrawFromSaved, stamp } from "./dom.ts";

/**
 * What stands above every page until it is settled: memories that are locked, a careful start,
 * damaged files, a key to keep, a download. Only the most urgent one is open; the rest wait
 * behind one button, but for the download: its bar and its Pause are looked for while it runs.
 * Their order is the order in `settings.html`.
 */

let allOpen = false;

/** Call it after a notice came or went. */
export function arrangeNotices(): void {
  const active = [...element("notices").querySelectorAll<HTMLElement>(".banner")].filter(
    (notice) => notice.parentElement?.id === "notices" && !notice.hidden,
  );
  const later = active.filter((notice, at) => at > 0 && notice.id !== "download-banner");
  if (later.length === 0) allOpen = false;
  for (const notice of active) notice.classList.toggle("notice-later", later.includes(notice) && !allOpen);
  const more = element<HTMLButtonElement>("notices-more");
  more.hidden = later.length === 0;
  more.setAttribute("aria-expanded", String(allOpen));
  more.textContent = allOpen
    ? "Show only the first"
    : `${later.length} more ${later.length === 1 ? "thing" : "things"} to know`;
}

function showLocked(view: SettingsView): void {
  const enc = view.encryption;
  element("encryption-recovery-banner").hidden = !enc?.locked;
  element("recovery-key-pending-banner").hidden =
    !enc || enc.locked || enc.recoveryKeyPending !== true;
  element("enc-lock-reason").textContent = enc?.locked
    ? "She cannot open what she wrote down, so she starts with nothing in mind. Nothing is lost."
    : "";
  element("enc-lock-files").textContent = enc?.locked
    ? [
        enc.message ?? "",
        enc.existingCiphertextFiles.length > 0
          ? `Kept as they are: ${enc.existingCiphertextFiles.join(", ")}.`
          : "",
        enc.recoveryEnvelopeConfigured ? "A recovery password is set." : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";
}

export function showNotices(view: SettingsView): void {
  showLocked(view);

  const safe = view.safeModeNotice;
  element("safe-mode-banner").hidden = !safe?.active;
  element("safe-mode-reason").textContent =
    safe?.reason ?? "After a few bad starts, she leaves out what is not needed.";

  const damaged = view.damagedSealedFiles ?? [];
  element("damaged-sealed-files-banner").hidden = damaged.length === 0;
  element("damaged-sealed-files-message").textContent =
    damaged.length > 0
      ? `They were set aside in her data folder, and those parts start afresh: ${damaged.join(", ")}. A backup leaves them out until they are replaced.`
      : "";

  const mixed = view.restoreMixedStateWarning ?? null;
  element("restore-mixed-state-banner").hidden = mixed === null;
  element("restore-mixed-state-message").textContent = mixed
    ? [
        mixed.reason,
        mixed.failedFiles.length > 0 ? `Files: ${mixed.failedFiles.join(", ")}.` : "",
        mixed.journalFile ? `Written down in pre-restore-backups/${mixed.journalFile}.` : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";

  arrangeNotices();
}

/** `restore` opens the page with the backup and asks for the file. */
export function wireNotices(
  onView: (fresh: SettingsView) => void,
  restore: () => Promise<void>,
): void {
  element<HTMLButtonElement>("notices-more").addEventListener("click", () => {
    allOpen = !allOpen;
    arrangeNotices();
  });

  const settle = (id: string, call: () => Promise<SettingsView>, done: string): void => {
    const button = element<HTMLButtonElement>(id);
    button.addEventListener("click", () => {
      button.disabled = true;
      void call()
        .then((fresh) => {
          onView(fresh);
          stamp(done);
        })
        .catch((error: unknown) => stamp(ipcErrorText(error, "That did not work."), true))
        .finally(() => {
          button.disabled = false;
        });
    });
  };
  settle("clear-safe-mode", () => bridge.clearSafeMode(), "Back to normal");
  settle(
    "dismiss-restore-mixed-state",
    () => bridge.dismissRestoreMixedStateWarning(),
    "Dismissed",
  );

  element<HTMLButtonElement>("enc-recovery-restore-backup").addEventListener("click", () => {
    void restore();
  });

  const encRetryBtn = element<HTMLButtonElement>("enc-retry-unlock");
  const encRecoveryStatus = element("enc-recovery-status");
  encRetryBtn.addEventListener("click", () => {
    encRetryBtn.disabled = true;
    encRecoveryStatus.textContent = "Asking this PC's keyring.";
    void bridge
      .retryKeyringUnlock()
      .then((res) => {
        if (res.ok) {
          encRecoveryStatus.textContent = "Open again. She restarts now.";
        } else {
          encRecoveryStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        encRecoveryStatus.textContent = ipcErrorText(error, "The keyring did not answer.");
      })
      .finally(() => {
        encRetryBtn.disabled = false;
      });
  });

  const encRecoveryForm = element<HTMLFormElement>("enc-recovery-form");
  const encRecoveryKind = element<HTMLSelectElement>("enc-recovery-kind");
  const encRecoverySecret = element<HTMLInputElement>("enc-recovery-secret");
  const encRecoveryNewPassphrase = element<HTMLInputElement>("enc-recovery-new-passphrase");
  const encRecoverySubmit = element<HTMLButtonElement>("enc-recovery-submit");
  encRecoveryForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const secret = encRecoverySecret.value;
    if (secret.trim().length === 0) {
      encRecoveryStatus.textContent = "Type your recovery password or the key (ANRK1-…) first.";
      return;
    }
    encRecoverySubmit.disabled = true;
    encRecoveryStatus.textContent = "Trying it.";
    const newPassphrase = encRecoveryNewPassphrase.value;
    const payload = {
      ...(encRecoveryKind.value === "key"
        ? { recoveryKey: secret.trim() }
        : { recoveryPassphrase: secret }),
      ...(newPassphrase.trim().length > 0 ? { newPassphrase } : {}),
    };
    void bridge
      .recoverEncryption(payload)
      .then((res) => {
        encRecoverySecret.value = "";
        encRecoveryNewPassphrase.value = "";
        if (res.ok) {
          const setAside = (res.setAside ?? []).map((entry) => ` ${entry.why}`).join("");
          const passphraseNote =
            res.passphraseSet === true
              ? " Her data now opens with the new password: start Astra Navi with ASTRA_NAVI_PASSPHRASE set to it."
              : "";
          encRecoveryStatus.textContent =
            (res.reboundToKeyring
              ? "Open again, and this PC's keyring knows the key. She restarts now."
              : "Open again. She restarts now.") +
            passphraseNote +
            setAside;
        } else {
          encRecoveryStatus.textContent = `Still locked: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        encRecoverySecret.value = "";
        encRecoveryNewPassphrase.value = "";
        encRecoveryStatus.textContent = `Still locked: ${ipcErrorText(error, "try again.")}`;
      })
      .finally(() => {
        encRecoverySubmit.disabled = false;
      });
  });

  const quarantineBtn = element<HTMLButtonElement>("enc-quarantine-submit");
  const quarantineInput = element<HTMLInputElement>("enc-quarantine-confirm");
  quarantineBtn.addEventListener("click", () => {
    const confirmText = quarantineInput.value.trim();
    if (confirmText !== "RESET") {
      encRecoveryStatus.textContent = 'Type RESET first. Nothing was moved.';
      return;
    }
    quarantineBtn.disabled = true;
    encRecoveryStatus.textContent = "Setting the locked files aside.";
    void bridge
      .quarantineLockedData({ confirmText })
      .then((res) => {
        quarantineInput.value = "";
        if (res.ok) {
          encRecoveryStatus.textContent = `${res.movedFiles.length} file(s) set aside in ${res.quarantineDir ?? "quarantined-locked"}. She restarts now.`;
        } else {
          encRecoveryStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        encRecoveryStatus.textContent = ipcErrorText(error, "The files could not be set aside.");
      })
      .finally(() => {
        quarantineBtn.disabled = false;
      });
  });

  const pendingShowBtn = element<HTMLButtonElement>("enc-pending-show");
  const pendingAckBtn = element<HTMLButtonElement>("enc-pending-ack");
  const pendingKeyBox = element("enc-pending-key-box");
  const pendingKeyVal = element("enc-pending-key-value");
  const pendingStatus = element("enc-pending-status");
  pendingShowBtn.addEventListener("click", () => {
    pendingShowBtn.disabled = true;
    void bridge
      .takePendingRecoveryKey()
      .then((res) => {
        if (res.ok) {
          pendingKeyVal.textContent = res.recoveryKey;
          pendingKeyBox.hidden = false;
          pendingStatus.textContent = "";
        } else {
          pendingStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        pendingStatus.textContent = ipcErrorText(error, "The key could not be shown.");
      })
      .finally(() => {
        pendingShowBtn.disabled = false;
      });
  });
  pendingAckBtn.addEventListener("click", () => {
    const recoveryKey = pendingKeyVal.textContent ?? "";
    if (recoveryKey.length === 0) return;
    pendingAckBtn.disabled = true;
    void bridge
      .acknowledgeRecoveryKey({ recoveryKey })
      .then((res) => {
        if (res.ok) {
          pendingKeyVal.textContent = "";
          pendingKeyBox.hidden = true;
          pendingStatus.textContent = "";
          redrawFromSaved(onView);
          stamp("Kept");
        } else {
          pendingStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        pendingStatus.textContent = ipcErrorText(error, "That could not be noted.");
      })
      .finally(() => {
        pendingAckBtn.disabled = false;
      });
  });
}
