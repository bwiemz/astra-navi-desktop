import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, redrawFromSaved, stamp } from "./dom.ts";

function renderEncryptionState(view: SettingsView): void {
  const enc = view.encryption;
  const recoveryBanner = element("encryption-recovery-banner");
  const lockReason = element("enc-lock-reason");
  const lockFiles = element("enc-lock-files");
  const statusBadge = element("enc-status-badge");
  const statusNote = element("enc-status-note");
  const revealBtn = element<HTMLButtonElement>("enc-reveal-key");
  const passphraseInput = element<HTMLInputElement>("enc-recovery-passphrase");
  const passphraseBtn = element<HTMLButtonElement>("enc-set-passphrase-btn");

  const pendingBanner = element("recovery-key-pending-banner");
  if (!enc) {
    recoveryBanner.hidden = true;
    pendingBanner.hidden = true;
    return;
  }

  recoveryBanner.hidden = !enc.locked;
  pendingBanner.hidden = enc.locked || enc.recoveryKeyPending !== true;
  if (enc.locked) {
    lockReason.textContent =
      enc.message ??
      "Encrypted storage could not be unlocked automatically. Unlock your OS keyring, supply a recovery credential, restore an .anprof backup, or move locked files to quarantine.";
    lockFiles.textContent =
      enc.existingCiphertextFiles.length > 0
        ? `Preserved files: ${enc.existingCiphertextFiles.join(", ")}${enc.recoveryEnvelopeConfigured ? " (recovery passphrase configured)" : ""}`
        : "";
  } else {
    lockReason.textContent = "";
    lockFiles.textContent = "";
  }

  statusBadge.classList.remove("mcp-badge-ok", "mcp-badge-off", "mcp-badge-err");
  if (enc.locked) {
    statusBadge.classList.add("mcp-badge-err");
    statusBadge.textContent = "Locked";
  } else if (enc.available) {
    statusBadge.classList.add("mcp-badge-ok");
    const modeLabel =
      enc.mode === "os-keyring"
        ? "OS Keyring (safeStorage)"
        : enc.mode === "passphrase"
          ? "Passphrase"
          : "Raw Key";
    statusBadge.textContent = enc.recoveryEnvelopeConfigured
      ? `${modeLabel} · Recovery Passphrase Set`
      : `${modeLabel} · Active`;
  } else {
    statusBadge.classList.add("mcp-badge-off");
    statusBadge.textContent = "Unavailable";
  }

  if (enc.locked) {
    statusNote.textContent =
      "Storage is locked. Use the recovery panel at the top of Settings to unlock or restore.";
  } else if (enc.mode === "passphrase") {
    statusNote.textContent =
      "Storage is encrypted with a random data key that your passphrase unlocks. Your recovery key opens it too, if the passphrase is ever lost; make a new one here at any time.";
  } else {
    statusNote.textContent =
      "Local memory, conversations, and SQLite records are encrypted at rest with AES-256-GCM via your OS keyring. Back up your recovery key or set a recovery passphrase in case OS keychain access is ever lost.";
  }

  revealBtn.disabled = !enc.canRevealRecoveryKey;
  passphraseInput.disabled = !enc.canSetRecoveryPassphrase;
  passphraseBtn.disabled = !enc.canSetRecoveryPassphrase;
}

function promptProfilePassphrase(mode: "export" | "import"): Promise<string | null> {
  const dialogEl = element<HTMLDialogElement>("profile-passphrase-dialog");
  const form = element<HTMLFormElement>("profile-passphrase-form");
  const title = element("profile-passphrase-dialog").querySelector("#passphrase-dialog-title");
  const hint = element("passphrase-dialog-hint");
  const input = element<HTMLInputElement>("profile-passphrase-input");
  const confirmWrap = element("profile-passphrase-confirm-wrap");
  const confirmInput = element<HTMLInputElement>("profile-passphrase-confirm");
  const errEl = element("profile-passphrase-error");
  const cancelBtn = element<HTMLButtonElement>("profile-passphrase-cancel");

  if (title) {
    title.textContent =
      mode === "export"
        ? "Encrypt Profile Backup (.anprof)"
        : "Decrypt Profile Backup (.anprof)";
  }
  hint.textContent =
    mode === "export"
      ? "Choose a non-empty passphrase. Both the .anprof archive and any keyring-encrypted stores inside it are sealed with this passphrase."
      : "Enter the passphrase that was used to encrypt this .anprof backup archive.";
  confirmWrap.hidden = mode !== "export";
  input.value = "";
  confirmInput.value = "";
  errEl.hidden = true;
  errEl.textContent = "";

  return new Promise<string | null>((resolve) => {
    const cleanup = (): void => {
      form.removeEventListener("submit", onSubmit);
      cancelBtn.removeEventListener("click", onCancel);
      dialogEl.removeEventListener("cancel", onDialogCancel);
      input.value = "";
      confirmInput.value = "";
    };
    const showError = (msg: string): void => {
      errEl.textContent = msg;
      errEl.hidden = false;
    };
    const onCancel = (): void => {
      cleanup();
      if (dialogEl.open) dialogEl.close();
      resolve(null);
    };
    const onDialogCancel = (ev: Event): void => {
      ev.preventDefault();
      onCancel();
    };
    const onSubmit = (ev: Event): void => {
      ev.preventDefault();
      const pass = input.value;
      if (pass.trim().length === 0) {
        showError("Passphrase cannot be empty or whitespace-only.");
        return;
      }
      if (mode === "export" && pass !== confirmInput.value) {
        showError("Passphrases do not match.");
        return;
      }
      cleanup();
      if (dialogEl.open) dialogEl.close();
      resolve(pass);
    };

    form.addEventListener("submit", onSubmit);
    cancelBtn.addEventListener("click", onCancel);
    dialogEl.addEventListener("cancel", onDialogCancel);
    if (typeof dialogEl.showModal === "function") {
      dialogEl.showModal();
    } else {
      dialogEl.setAttribute("open", "");
    }
    input.focus();
  });
}

export function showSystem(view: SettingsView): void {
  const safe = view.safeModeNotice;
  const banner = element("safe-mode-banner");
  banner.hidden = !(safe?.active);
  element("safe-mode-reason").textContent =
    safe?.reason ??
    "Safe Mode active: optional background hooks are paused until you resume them.";

  const damagedFiles = view.damagedSealedFiles ?? [];
  const damagedBanner = document.getElementById("damaged-sealed-files-banner");
  const damagedMsg = document.getElementById("damaged-sealed-files-message");
  if (damagedBanner && damagedMsg) {
    damagedBanner.hidden = damagedFiles.length === 0;
    damagedMsg.textContent =
      damagedFiles.length > 0
        ? `Recovered from damaged data file(s) set aside in your data folder: ${damagedFiles.join(", ")}. Astra started with clean defaults for those features; backup exports will skip them until replaced.`
        : "";
  }

  const mixedRestore = view.restoreMixedStateWarning ?? null;
  const mixedBanner = document.getElementById("restore-mixed-state-banner");
  const mixedMsg = document.getElementById("restore-mixed-state-message");
  if (mixedBanner && mixedMsg) {
    mixedBanner.hidden = !mixedRestore;
    if (mixedRestore) {
      const filesSuffix =
        mixedRestore.failedFiles.length > 0
          ? ` Files affected: ${mixedRestore.failedFiles.join(", ")}.`
          : "";
      const refSuffix = mixedRestore.journalFile
        ? ` Details recorded in pre-restore-backups/${mixedRestore.journalFile}.`
        : "";
      mixedMsg.textContent = `${mixedRestore.reason}${filesSuffix}${refSuffix}`;
    } else {
      mixedMsg.textContent = "";
    }
  }

  renderEncryptionState(view);

  element<HTMLSelectElement>("appearance").value = view.appearance;
  element<HTMLSelectElement>("textSize").value = String(view.textSize);
  element<HTMLSelectElement>("windowMode").value = view.windowMode;

  const ptt = element<HTMLInputElement>("hotkey-ptt");
  if (document.activeElement !== ptt) ptt.value = view.hotkeys.pushToTalk;
  const summon = element<HTMLInputElement>("hotkey-summon");
  if (document.activeElement !== summon) summon.value = view.hotkeys.summonHide;
  const click = element<HTMLInputElement>("hotkey-click");
  if (document.activeElement !== click) click.value = view.hotkeys.clickThrough;
  const mark = element<HTMLInputElement>("hotkey-mark");
  if (document.activeElement !== mark) mark.value = view.hotkeys.markSelection;
  const dismiss = element<HTMLInputElement>("hotkey-dismiss");
  if (document.activeElement !== dismiss) dismiss.value = view.hotkeys.dismissMarks;

  const updateBtn = element<HTMLButtonElement>("check-updates");
  const updateStatus = element("update-status");
  if (view.updatePolicy && !view.updatePolicy.standaloneChecksEnabled) {
    updateBtn.disabled = true;
    updateStatus.textContent = `Updates are managed automatically (${view.updatePolicy.channel === "standalone" ? "store edition" : view.updatePolicy.channel}).`;
  } else {
    updateBtn.disabled = false;
  }

  const offlineStatus = document.getElementById("offline-status");
  const offlineForced = document.getElementById("offlineForced") as HTMLInputElement | null;
  const offlineAutoDetect = document.getElementById("offlineAutoDetect") as HTMLInputElement | null;
  if (view.offline) {
    if (offlineForced) offlineForced.checked = view.offline.forced;
    if (offlineAutoDetect) offlineAutoDetect.checked = view.offline.autoDetect;
    if (offlineStatus) {
      offlineStatus.classList.remove("mcp-badge-ok", "mcp-badge-off", "mcp-badge-err");
      offlineStatus.classList.add(view.offline.online ? "mcp-badge-ok" : "mcp-badge-off");
      const modeText = view.offline.forced
        ? "Forced Offline (Reduced)"
        : view.offline.online
          ? "Online · Normal"
          : "Offline · Reduced";
      const q = view.offline.queuedJobs > 0 ? ` · ${view.offline.queuedJobs} queued` : "";
      offlineStatus.textContent = `${modeText}${q}`;
    }
  }
}

export function wireSystem(
  onView: (fresh: SettingsView) => void,
  savePatch: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLButtonElement>("clear-safe-mode").addEventListener("click", () => {
    const btn = element<HTMLButtonElement>("clear-safe-mode");
    btn.disabled = true;
    void bridge
      .clearSafeMode()
      .then((fresh) => {
        onView(fresh);
        stamp("Safe mode cleared");
      })
      .catch(() => stamp("Could not clear safe mode.", true))
      .finally(() => {
        btn.disabled = false;
      });
  });

  const dismissMixedBtn = document.getElementById(
    "dismiss-restore-mixed-state",
  ) as HTMLButtonElement | null;
  dismissMixedBtn?.addEventListener("click", () => {
    dismissMixedBtn.disabled = true;
    void bridge
      .dismissRestoreMixedStateWarning()
      .then((fresh) => {
        onView(fresh);
        stamp("Restore warning dismissed");
      })
      .catch(() => stamp("Could not dismiss restore warning.", true))
      .finally(() => {
        dismissMixedBtn.disabled = false;
      });
  });

  element<HTMLSelectElement>("appearance").addEventListener("change", (event) => {
    void savePatch({
      appearance: (event.currentTarget as HTMLSelectElement).value as SettingsView["appearance"],
    });
  });
  element<HTMLSelectElement>("textSize").addEventListener("change", (event) => {
    void savePatch({
      textSize: Number(
        (event.currentTarget as HTMLSelectElement).value,
      ) as SettingsView["textSize"],
    });
  });

  element<HTMLSelectElement>("windowMode").addEventListener("change", (event) => {
    void savePatch({
      windowMode: (event.currentTarget as HTMLSelectElement).value as SettingsView["windowMode"],
    });
  });

  element<HTMLButtonElement>("hotkey-save").addEventListener("click", () => {
    const status = element("hotkey-status");
    const pushToTalk = element<HTMLInputElement>("hotkey-ptt").value.trim();
    const summonHide = element<HTMLInputElement>("hotkey-summon").value.trim();
    const clickThrough = element<HTMLInputElement>("hotkey-click").value.trim();
    const markSelection = element<HTMLInputElement>("hotkey-mark").value.trim();
    const dismissMarks = element<HTMLInputElement>("hotkey-dismiss").value.trim();
    const hotkeys = { pushToTalk, summonHide, clickThrough, markSelection, dismissMarks };
    status.textContent = "Applying shortcuts…";
    void savePatch({ hotkeys }).then((saved) => {
      // A shortcut another program holds is refused: the reason is in the stamp below.
      status.textContent = !saved
        ? "Not applied."
        : Object.values(hotkeys).some((key) => key !== "")
          ? "Active."
          : "All global hotkeys cleared.";
    });
  });

  const checkUpdatesBtn = element<HTMLButtonElement>("check-updates");
  const updateStatus = element("update-status");
  checkUpdatesBtn.addEventListener("click", () => {
    checkUpdatesBtn.disabled = true;
    updateStatus.textContent = "Checking GitHub Releases…";
    void bridge
      .checkUpdates()
      .then((res) => {
        const outcome =
          res.status === "update-available"
            ? `Update available: v${res.latestVersion} — ${res.releaseUrl ?? ""}`
            : res.status === "up-to-date"
              ? `Up to date (v${res.currentVersion}).`
              : (res.reason ?? "Could not check updates.");
        updateStatus.textContent = [outcome, ...(res.notices ?? [])].join(" ");
      })
      .catch((error: unknown) => {
        updateStatus.textContent = error instanceof Error ? error.message : "Update check failed.";
      })
      .finally(() => {
        checkUpdatesBtn.disabled = false;
      });
  });

  const exportProfileBtn = element<HTMLButtonElement>("export-profile");
  const importProfileBtn = element<HTMLButtonElement>("import-profile");
  const profileStatus = element("profile-status");

  const runProfileImport = async (): Promise<void> => {
    const passphrase = await promptProfilePassphrase("import");
    if (!passphrase) {
      profileStatus.textContent = "Restore canceled.";
      return;
    }
    importProfileBtn.disabled = true;
    profileStatus.textContent = "Selecting profile archive…";
    try {
      const res = await bridge.importProfileBackup({ passphrase });
      if (res.ok) {
        const notes = res.result.notes.map((note) => ` ${note}`).join("");
        profileStatus.textContent = `Restored ${res.result.restoredFiles.length} files. Restarting…${notes}`;
      } else if (!res.canceled) {
        profileStatus.textContent = `Restore failed: ${res.error ?? "Unknown error"}`;
      } else {
        profileStatus.textContent = "Restore canceled.";
      }
    } catch (error) {
      profileStatus.textContent = `Restore failed: ${ipcErrorText(error, "Unknown error")}`;
    } finally {
      importProfileBtn.disabled = false;
    }
  };

  exportProfileBtn.addEventListener("click", () => {
    void (async () => {
      const passphrase = await promptProfilePassphrase("export");
      if (!passphrase) {
        profileStatus.textContent = "Export canceled.";
        return;
      }
      exportProfileBtn.disabled = true;
      profileStatus.textContent = "Choosing archive destination…";
      try {
        const res = await bridge.exportProfileBackup({ passphrase });
        if (res.ok) {
          const leftOut = (res.summary.skipped ?? []).map((skip) => ` ${skip.why}`).join("");
          profileStatus.textContent = `Exported ${res.summary.files.length} files (${res.summary.totalBytes} B, AES-256-GCM + SHA-256 verified): ${res.path}${leftOut}`;
          stamp("Exported profile");
        } else if (!res.canceled) {
          profileStatus.textContent = `Export failed: ${res.error ?? "Unknown error"}`;
        } else {
          profileStatus.textContent = "Export canceled.";
        }
      } catch (error) {
        profileStatus.textContent = `Export failed: ${ipcErrorText(error, "Unknown error")}`;
      } finally {
        exportProfileBtn.disabled = false;
      }
    })();
  });

  importProfileBtn.addEventListener("click", () => {
    void runProfileImport();
  });

  element<HTMLButtonElement>("enc-recovery-restore-backup").addEventListener("click", () => {
    void runProfileImport();
  });

  const encRetryBtn = element<HTMLButtonElement>("enc-retry-unlock");
  const encRecoveryStatus = element("enc-recovery-status");
  encRetryBtn.addEventListener("click", () => {
    encRetryBtn.disabled = true;
    encRecoveryStatus.textContent = "Checking OS keyring…";
    void bridge
      .retryKeyringUnlock()
      .then((res) => {
        if (res.ok) {
          encRecoveryStatus.textContent = "OS keyring unlocked. Restarting…";
        } else {
          encRecoveryStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        encRecoveryStatus.textContent = ipcErrorText(error, "Could not check the OS keyring.");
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
      encRecoveryStatus.textContent = "Enter your recovery passphrase or ANRK1-… recovery key.";
      return;
    }
    encRecoverySubmit.disabled = true;
    encRecoveryStatus.textContent = "Verifying recovery credential…";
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
              ? " Her data now opens with the new passphrase: start Astra Navi with ASTRA_NAVI_PASSPHRASE set to it."
              : "";
          encRecoveryStatus.textContent =
            (res.reboundToKeyring
              ? "Encryption unlocked and re-bound to OS keyring. Restarting…"
              : "Encryption unlocked. Restarting…") +
            passphraseNote +
            setAside;
        } else {
          encRecoveryStatus.textContent = `Recovery failed: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        encRecoverySecret.value = "";
        encRecoveryNewPassphrase.value = "";
        encRecoveryStatus.textContent = `Recovery failed: ${ipcErrorText(error, "Unknown error")}`;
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
      encRecoveryStatus.textContent = 'Type "RESET" exactly to confirm moving locked files.';
      return;
    }
    quarantineBtn.disabled = true;
    encRecoveryStatus.textContent = "Moving locked encrypted files to quarantine…";
    void bridge
      .quarantineLockedData({ confirmText })
      .then((res) => {
        quarantineInput.value = "";
        if (res.ok) {
          encRecoveryStatus.textContent = `Moved ${res.movedFiles.length} file(s) to ${res.quarantineDir ?? "quarantine"}. Restarting…`;
        } else {
          encRecoveryStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        encRecoveryStatus.textContent = ipcErrorText(error, "Could not move the locked files.");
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
        pendingStatus.textContent = ipcErrorText(error, "Could not show the recovery key.");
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
          stamp("Recovery key saved");
        } else {
          pendingStatus.textContent = res.error;
        }
      })
      .catch((error: unknown) => {
        pendingStatus.textContent = ipcErrorText(error, "Could not confirm the recovery key.");
      })
      .finally(() => {
        pendingAckBtn.disabled = false;
      });
  });

  const revealKeyBtn = element<HTMLButtonElement>("enc-reveal-key");
  const hideKeyBtn = element<HTMLButtonElement>("enc-hide-key");
  const keyAckBtn = element<HTMLButtonElement>("enc-recovery-key-ack");
  const keyBox = element("enc-recovery-key-box");
  const keyVal = element("enc-recovery-key-value");
  revealKeyBtn.addEventListener("click", () => {
    revealKeyBtn.disabled = true;
    // Makes a new recovery key (the previous one stops working); pending until confirmed.
    void bridge
      .revealRecoveryKey()
      .then((res) => {
        if (res.ok) {
          keyVal.textContent = res.recoveryKey;
          keyBox.hidden = false;
        } else {
          stamp(res.error, true);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not make a new recovery key."), true);
      })
      .finally(() => {
        revealKeyBtn.disabled = false;
      });
  });
  keyAckBtn.addEventListener("click", () => {
    const recoveryKey = keyVal.textContent ?? "";
    if (recoveryKey.length === 0) return;
    keyAckBtn.disabled = true;
    void bridge
      .acknowledgeRecoveryKey({ recoveryKey })
      .then((res) => {
        if (res.ok) {
          keyVal.textContent = "";
          keyBox.hidden = true;
          redrawFromSaved(onView);
          stamp("Recovery key saved");
        } else {
          stamp(res.error, true);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not confirm the recovery key."), true);
      })
      .finally(() => {
        keyAckBtn.disabled = false;
      });
  });
  hideKeyBtn.addEventListener("click", () => {
    keyVal.textContent = "";
    keyBox.hidden = true;
  });

  const setPassForm = element<HTMLFormElement>("enc-set-passphrase-form");
  const setPassInput = element<HTMLInputElement>("enc-recovery-passphrase");
  const setPassBtn = element<HTMLButtonElement>("enc-set-passphrase-btn");
  const setPassStatus = element("enc-passphrase-status");
  setPassForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const passphrase = setPassInput.value;
    if (passphrase.trim().length === 0) {
      setPassStatus.textContent = "Recovery passphrase cannot be empty or whitespace-only.";
      return;
    }
    setPassBtn.disabled = true;
    setPassStatus.textContent = "Saving recovery passphrase envelope…";
    void bridge
      .setRecoveryPassphrase({ passphrase })
      .then((res) => {
        setPassInput.value = "";
        if (res.ok) {
          setPassStatus.textContent = "Recovery passphrase saved in recovery-envelope.json (0600).";
          redrawFromSaved(onView);
          stamp("Recovery passphrase saved");
        } else {
          setPassStatus.textContent = `Failed: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        setPassInput.value = "";
        setPassStatus.textContent = `Failed: ${ipcErrorText(error, "Unknown error")}`;
      })
      .finally(() => {
        setPassBtn.disabled = false;
      });
  });

  const exportBundleBtn = element<HTMLButtonElement>("export-support-bundle");
  const supportBundleStatus = element("support-bundle-status");
  exportBundleBtn.addEventListener("click", () => {
    exportBundleBtn.disabled = true;
    supportBundleStatus.textContent = "Building redacted diagnostics bundle…";
    void bridge
      .exportSupportBundle()
      .then((result) => {
        supportBundleStatus.textContent = `Saved redacted bundle (${result.bytes} B, ${result.redactions} secrets/paths scrubbed): ${result.path}`;
      })
      .catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        supportBundleStatus.textContent = `Could not export support bundle: ${msg}`;
      })
      .finally(() => {
        exportBundleBtn.disabled = false;
      });
  });

  const offlineForced = document.getElementById("offlineForced") as HTMLInputElement | null;
  offlineForced?.addEventListener("change", () => {
    void savePatch({ offline: { forced: offlineForced.checked } });
  });

  const offlineAutoDetect = document.getElementById("offlineAutoDetect") as HTMLInputElement | null;
  offlineAutoDetect?.addEventListener("change", () => {
    void savePatch({ offline: { autoDetect: offlineAutoDetect.checked } });
  });

  const offlineCheckBtn = document.getElementById("offline-check-btn") as HTMLButtonElement | null;
  offlineCheckBtn?.addEventListener("click", () => {
    offlineCheckBtn.disabled = true;
    void bridge
      .checkConnectivity()
      .then((res) => {
        onView(res.view);
        stamp(
          !res.state.online
            ? "Offline reduced mode active"
            : res.state.reachable === false
              ? "Could not reach the network; still online (auto-detect is off)"
              : "Connectivity verified (online)",
          res.state.reachable === false,
        );
      })
      .catch(() => stamp("Could not check connectivity.", true))
      .finally(() => {
        offlineCheckBtn.disabled = false;
      });
  });

  const offlineReplayBtn = document.getElementById("offline-replay-btn") as HTMLButtonElement | null;
  offlineReplayBtn?.addEventListener("click", () => {
    offlineReplayBtn.disabled = true;
    void bridge
      .replayOfflineOutbox()
      .then((res) => {
        onView(res.view);
        stamp(
          res.skippedOffline
            ? "Skipped outbox replay while offline"
            : `Replayed ${res.replayed} queued job(s) (${res.remaining} remaining)`,
        );
      })
      .catch(() => stamp("Could not replay offline outbox.", true))
      .finally(() => {
        offlineReplayBtn.disabled = false;
      });
  });
}
