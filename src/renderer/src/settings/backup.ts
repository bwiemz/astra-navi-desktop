import type { SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, redrawFromSaved, stamp } from "./dom.ts";

/** Updates, the backup file, the recovery key, and the report for support. */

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
    title.textContent = mode === "export" ? "Password for the backup" : "Password of the backup";
  }
  hint.textContent =
    mode === "export"
      ? "Everything in the file is locked with it. Nobody can open the backup without it, and it cannot be looked up later."
      : "The one that was chosen when this backup was made.";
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
        showError("Type a password first.");
        return;
      }
      if (mode === "export" && pass !== confirmInput.value) {
        showError("The two passwords are not the same.");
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

export function showBackup(view: SettingsView): void {
  const check = element<HTMLButtonElement>("check-updates");
  const policy = view.updatePolicy;
  if (policy) {
    const { version, channel, standaloneChecksEnabled } = policy;
    element("this-version").querySelector(".what")?.replaceChildren(`Astra Navi ${version ?? ""}`.trim());
    check.disabled = !standaloneChecksEnabled || version === null;
    const note = !standaloneChecksEnabled
      ? `New versions come by themselves (${channel === "standalone" ? "store edition" : channel}).`
      : "This copy was started without being installed, so its version number is not known.";
    if (check.disabled) element("update-status").textContent = note;
  }

  const enc = view.encryption;
  if (!enc) return;
  const statusBadge = element("enc-status-badge");
  const statusNote = element("enc-status-note");
  statusBadge.classList.remove("mcp-badge-ok", "mcp-badge-off", "mcp-badge-err");
  if (enc.locked) {
    statusBadge.classList.add("mcp-badge-err");
    statusBadge.textContent = "Locked";
  } else if (enc.available) {
    statusBadge.classList.add("mcp-badge-ok");
    const opensWith =
      enc.mode === "os-keyring" ? "this PC" : enc.mode === "passphrase" ? "your password" : "a key";
    statusBadge.textContent = enc.recoveryEnvelopeConfigured
      ? `Opens with ${opensWith} or your recovery password`
      : `Opens with ${opensWith}`;
  } else {
    statusBadge.classList.add("mcp-badge-off");
    statusBadge.textContent = "Not available on this PC";
  }

  if (enc.locked) {
    statusNote.textContent =
      "Her memories are locked. The notice at the top of this page helps you open them.";
  } else if (!enc.available) {
    statusNote.textContent =
      "Her memories are not open right now, so no key or password can be made.";
  } else if (enc.mode === "passphrase") {
    statusNote.textContent =
      "Your password opens her memories. The recovery key opens them too, if the password is ever lost.";
  } else {
    statusNote.textContent =
      "Her notes and your conversations are locked on this PC, and this PC's own keyring opens them. If that is ever lost, only a recovery key or a recovery password helps, so keep one of them somewhere else.";
  }

  element<HTMLButtonElement>("enc-reveal-key").disabled = !enc.canRevealRecoveryKey;
  // The note above says why there is none to set.
  element("enc-set-passphrase-form").hidden = !enc.canSetRecoveryPassphrase;
}

/** Asks for the backup's password, then for the file. Its buttons are on this page and in the notice for a locked vault. */
export async function restoreBackup(): Promise<void> {
  const button = element<HTMLButtonElement>("import-profile");
  const status = element("profile-status");
  const passphrase = await promptProfilePassphrase("import");
  if (!passphrase) {
    status.textContent = "Nothing was restored.";
    return;
  }
  button.disabled = true;
  status.textContent = "Choose the backup file.";
  try {
    const res = await bridge.importProfileBackup({ passphrase });
    if (res.ok) {
      const notes = res.result.notes.map((note) => ` ${note}`).join("");
      status.textContent = `Restored. She restarts now.${notes}`;
    } else if (!res.canceled) {
      status.textContent = `Not restored: ${res.error ?? "the file could not be read."}`;
    } else {
      status.textContent = "Nothing was restored.";
    }
  } catch (error) {
    status.textContent = `Not restored: ${ipcErrorText(error, "the file could not be read.")}`;
  } finally {
    button.disabled = false;
  }
}

export function wireBackup(onView: (fresh: SettingsView) => void): void {
  const checkUpdatesBtn = element<HTMLButtonElement>("check-updates");
  const updateStatus = element("update-status");
  checkUpdatesBtn.addEventListener("click", () => {
    checkUpdatesBtn.disabled = true;
    updateStatus.textContent = "Looking for a new version on GitHub.";
    void bridge
      .checkUpdates()
      .then((res) => {
        const outcome =
          res.status === "update-available"
            ? `Version ${res.latestVersion} is ready: ${res.releaseUrl ?? ""}`
            : res.status === "up-to-date"
              ? `This is the newest version (${res.currentVersion}).`
              : ipcErrorText(new Error(res.reason ?? ""), "It could not be checked.");
        updateStatus.textContent = [outcome, ...(res.notices ?? [])].join(" ");
      })
      .catch((error: unknown) => {
        updateStatus.textContent = ipcErrorText(error, "It could not be checked.");
      })
      .finally(() => {
        checkUpdatesBtn.disabled = false;
      });
  });

  const exportProfileBtn = element<HTMLButtonElement>("export-profile");
  const status = element("profile-status");

  exportProfileBtn.addEventListener("click", () => {
    void (async () => {
      const passphrase = await promptProfilePassphrase("export");
      if (!passphrase) {
        status.textContent = "No backup was made.";
        return;
      }
      exportProfileBtn.disabled = true;
      status.textContent = "Choose where to keep it.";
      try {
        const res = await bridge.exportProfileBackup({ passphrase });
        if (res.ok) {
          const leftOut = (res.summary.skipped ?? []).map((skip) => ` ${skip.why}`).join("");
          status.textContent = `Backup made and checked: ${res.path}${leftOut}`;
          stamp("Backup made");
        } else if (!res.canceled) {
          status.textContent = `No backup was made: ${res.error ?? "the file could not be written."}`;
        } else {
          status.textContent = "No backup was made.";
        }
      } catch (error) {
        status.textContent = `No backup was made: ${ipcErrorText(error, "the file could not be written.")}`;
      } finally {
        exportProfileBtn.disabled = false;
      }
    })();
  });

  element<HTMLButtonElement>("import-profile").addEventListener("click", () => {
    void restoreBackup();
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
          stamp("Kept");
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
      setPassStatus.textContent = "Type a password first.";
      return;
    }
    setPassBtn.disabled = true;
    setPassStatus.textContent = "Saving it.";
    void bridge
      .setRecoveryPassphrase({ passphrase })
      .then((res) => {
        setPassInput.value = "";
        if (res.ok) {
          setPassStatus.textContent = "Saved. It opens her memories if this PC's own key is ever lost.";
          redrawFromSaved(onView);
          stamp("Password saved");
        } else {
          setPassStatus.textContent = `Not saved: ${res.error}`;
        }
      })
      .catch((error: unknown) => {
        setPassInput.value = "";
        setPassStatus.textContent = `Not saved: ${ipcErrorText(error, "try again.")}`;
      })
      .finally(() => {
        setPassBtn.disabled = false;
      });
  });

  const exportBundleBtn = element<HTMLButtonElement>("export-support-bundle");
  const supportBundleStatus = element("support-bundle-status");
  exportBundleBtn.addEventListener("click", () => {
    exportBundleBtn.disabled = true;
    supportBundleStatus.textContent = "Collecting the report.";
    void bridge
      .exportSupportBundle()
      .then((result) => {
        supportBundleStatus.textContent = `Saved, with ${result.redactions} private bits taken out: ${result.path}`;
      })
      .catch((error: unknown) => {
        supportBundleStatus.textContent = `No report was saved: ${ipcErrorText(error, "the file could not be written.")}`;
      })
      .finally(() => {
        exportBundleBtn.disabled = false;
      });
  });
}
