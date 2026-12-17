import type { SettingsBridge } from "../../../shared/settings.ts";
import type { HouseholdRoomsStatusView } from "../../../shared/v63HouseholdRoomsIpc.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface HouseholdRoomsPanelHandle {
  refresh(): Promise<void>;
}

/**
 * Interactive Settings controller for the *Household & Rooms* panel (Phase v6.3 Track 1).
 * Uses direct `document.getElementById(...)` lookups and safe `document.createElement` /
 * `textContent` rendering exclusively.
 */
export function mountHouseholdRoomsPanel(
  bridge: Pick<SettingsBridge, "householdRooms">,
  options?: { autoLoad?: boolean },
): HouseholdRoomsPanelHandle | null {
  const root = document.getElementById("household-rooms-root");
  const api = bridge.householdRooms;
  if (!root || !api) return null;

  const refreshBtn = document.getElementById("hh-refresh-btn") as HTMLButtonElement | null;
  const modeBadge = document.getElementById("hh-mode-badge");
  const camppBadge = document.getElementById("hh-campp-badge");
  const statusLine = document.getElementById("hh-status-line");

  const isolationToggle = document.getElementById("hh-isolation-toggle") as HTMLInputElement | null;
  const guestModeToggle = document.getElementById("hh-guest-mode-toggle") as HTMLInputElement | null;
  const guestModeStatus = document.getElementById("hh-guest-mode-status");

  const memberIdInput = document.getElementById("hh-member-id") as HTMLInputElement | null;
  const memberNameInput = document.getElementById("hh-member-name") as HTMLInputElement | null;
  const memberRoleSelect = document.getElementById("hh-member-role") as HTMLSelectElement | null;
  const enrollMemberBtn = document.getElementById("hh-enroll-member-btn") as HTMLButtonElement | null;
  const memberFeedback = document.getElementById("hh-member-feedback");
  const membersList = document.getElementById("hh-members-list");

  const testRoomIdInput = document.getElementById("hh-test-room-id") as HTMLInputElement | null;
  const testProbeSelect = document.getElementById("hh-test-probe-target") as HTMLSelectElement | null;
  const testSpeakerBtn = document.getElementById("hh-test-speaker-btn") as HTMLButtonElement | null;
  const confidenceIndicator = document.getElementById("hh-confidence-indicator");

  const roomIdInput = document.getElementById("hh-room-id") as HTMLInputElement | null;
  const roomLabelInput = document.getElementById("hh-room-label") as HTMLInputElement | null;
  const roomSatelliteInput = document.getElementById("hh-room-satellite-id") as HTMLInputElement | null;
  const roomGuestOnlyToggle = document.getElementById("hh-room-guest-only") as HTMLInputElement | null;
  const roomAllowMemberToggle = document.getElementById("hh-room-allow-member-mem") as HTMLInputElement | null;
  const saveRoomBtn = document.getElementById("hh-save-room-btn") as HTMLButtonElement | null;
  const roomFeedback = document.getElementById("hh-room-feedback");
  const roomsList = document.getElementById("hh-rooms-list");

  const inspectPartitionInput = document.getElementById(
    "hh-inspect-partition-input",
  ) as HTMLInputElement | null;
  const inspectPartitionBtn = document.getElementById(
    "hh-inspect-partition-btn",
  ) as HTMLButtonElement | null;
  const inspectOutput = document.getElementById("hh-inspect-output");
  const wipeReceiptsList = document.getElementById("hh-wipe-receipts-list");

  const diarizationConsentToggle = document.getElementById(
    "hh-diarization-consent",
  ) as HTMLInputElement | null;
  const diarizationEnabledToggle = document.getElementById(
    "hh-diarization-enabled",
  ) as HTMLInputElement | null;
  const diarizationStatus = document.getElementById("hh-diarization-status");

  const renderStatus = (view: HouseholdRoomsStatusView): void => {
    if (modeBadge) {
      if (view.guestMode) {
        modeBadge.textContent = "Instant Guest Mode ACTIVE (RAM-Only)";
        modeBadge.classList.add("mcp-badge-off");
        modeBadge.classList.remove("mcp-badge-on");
      } else if (view.householdEnabled) {
        modeBadge.textContent = `Household Isolation ON (${view.members.length} member${view.members.length === 1 ? "" : "s"})`;
        modeBadge.classList.add("mcp-badge-on");
        modeBadge.classList.remove("mcp-badge-off");
      } else {
        modeBadge.textContent = "Single-Owner Mode";
        modeBadge.classList.add("mcp-badge-off");
        modeBadge.classList.remove("mcp-badge-on");
      }
      modeBadge.dataset["guestMode"] = String(view.guestMode);
      modeBadge.dataset["householdEnabled"] = String(view.householdEnabled);
    }

    if (camppBadge) {
      camppBadge.textContent = view.camppOnnxModelPresent
        ? "CAM++ ONNX CPU (0 MiB VRAM) · voice_hint_only (AAL0)"
        : "CAM++ Calibrated Fbank CPU (0 MiB VRAM) · voice_hint_only (AAL0)";
    }

    if (statusLine) {
      statusLine.textContent = view.voiceAuthInvariantNotice;
    }

    if (isolationToggle) {
      isolationToggle.checked = view.householdEnabled;
    }

    if (guestModeToggle) {
      guestModeToggle.checked = view.guestMode;
    }
    if (guestModeStatus) {
      guestModeStatus.textContent = view.guestMode
        ? "ACTIVE — All room and voice turns are restricted to ephemeral guest context (0 persistent memory writes, 0 private retrieval)."
        : "Off. Toggle on at any time to force fail-closed ephemeral guest mode across all rooms.";
    }

    // Update calibration speaker probe options while preserving selection.
    if (testProbeSelect) {
      const prev = testProbeSelect.value || "unknown";
      const opts: HTMLOptionElement[] = [];
      const unknownOpt = document.createElement("option");
      unknownOpt.value = "unknown";
      unknownOpt.textContent = "Unknown Visitor (Guest Fallback Test)";
      opts.push(unknownOpt);
      for (const m of view.members) {
        const opt = document.createElement("option");
        opt.value = m.userId;
        opt.textContent = `${m.displayName} (${m.userId})`;
        opts.push(opt);
      }
      testProbeSelect.replaceChildren(...opts);
      const validValues = new Set(opts.map((o) => o.value));
      testProbeSelect.value = validValues.has(prev) ? prev : "unknown";
    }

    // Render enrolled members with Inspect, Wipe Partition, and Remove buttons.
    if (membersList) {
      if (view.members.length === 0) {
        const p = document.createElement("p");
        p.className = "why";
        p.textContent = "No household members enrolled yet.";
        membersList.replaceChildren(p);
      } else {
        const rows = view.members.map((member) => {
          const item = document.createElement("div");
          item.className = "row";
          item.dataset["memberId"] = member.userId;

          const label = document.createElement("span");
          label.className = "what";
          label.textContent = `${member.displayName} (${member.userId}) · ${member.role}`;

          const meta = document.createElement("span");
          meta.className = "why";
          meta.textContent = `Partition: ${member.partition} · Voice: ${
            member.voiceEnrolled ? `${member.embeddingDim}-D CPU` : "unenrolled"
          }`;

          const actions = document.createElement("div");
          actions.className = "backup-actions";

          const inspectBtn = document.createElement("button");
          inspectBtn.type = "button";
          inspectBtn.className = "quiet";
          inspectBtn.textContent = "Inspect Partition";
          inspectBtn.dataset["action"] = "inspect";
          inspectBtn.dataset["memberId"] = member.userId;
          inspectBtn.addEventListener("click", () => {
            void api
              .inspectPartition(member.partition)
              .then((res) => {
                renderStatus(res.status);
                if (inspectOutput) {
                  inspectOutput.textContent =
                    res.ok && res.inspection
                      ? `${res.inspection.partition}: ${res.inspection.entryCount} entries · HKDF epoch ${res.inspection.epoch} · ownerCryptoIsolated=${String(res.inspection.ownerCryptoIsolated)}`
                      : (res.error ?? "Partition inspection failed.");
                }
              })
              .catch((err: unknown) => {
                stamp(ipcErrorText(err, "Could not inspect member partition."), true);
              });
          });

          const wipeBtn = document.createElement("button");
          wipeBtn.type = "button";
          wipeBtn.className = "danger";
          wipeBtn.textContent = "Wipe Partition";
          wipeBtn.dataset["action"] = "wipe";
          wipeBtn.dataset["memberId"] = member.userId;
          wipeBtn.addEventListener("click", () => {
            void api
              .wipePartition({
                userId: member.userId,
                reason: `Settings 1-click wipe for ${member.userId}`,
              })
              .then((res) => {
                renderStatus(res.status);
                if (res.ok && res.wipeReceipt) {
                  const msg = `Wiped ${res.wipeReceipt.partitionLabel} (${res.wipeReceipt.wipedEntryCount} entries, epoch ${res.wipeReceipt.previousEpoch}→${res.wipeReceipt.newEpoch}, SHA-256 ${res.wipeReceipt.receiptSha256.slice(0, 12)}).`;
                  if (memberFeedback) memberFeedback.textContent = msg;
                  stamp(msg);
                } else {
                  const errMsg = res.error ?? "Could not wipe member partition.";
                  if (memberFeedback) memberFeedback.textContent = errMsg;
                  stamp(errMsg, true);
                }
              })
              .catch((err: unknown) => {
                stamp(ipcErrorText(err, "Could not wipe member partition."), true);
              });
          });

          const removeBtn = document.createElement("button");
          removeBtn.type = "button";
          removeBtn.className = "quiet";
          removeBtn.textContent = "Remove";
          removeBtn.dataset["action"] = "remove";
          removeBtn.dataset["memberId"] = member.userId;
          removeBtn.addEventListener("click", () => {
            void api
              .removeMember(member.userId)
              .then((res) => {
                renderStatus(res.status);
                stamp(
                  res.ok
                    ? `Removed household member "${member.userId}".`
                    : (res.error ?? "Could not remove member."),
                  !res.ok,
                );
              })
              .catch((err: unknown) => {
                stamp(ipcErrorText(err, "Could not remove household member."), true);
              });
          });

          actions.append(inspectBtn, wipeBtn, removeBtn);
          item.append(label, meta, actions);
          return item;
        });
        membersList.replaceChildren(...rows);
      }
    }

    // Render last speaker confidence indicator.
    if (confidenceIndicator && view.lastConfidenceTest) {
      const a = view.lastConfidenceTest;
      const who = a.probableDisplayName ?? a.probableSpeaker ?? "guest (unmatched)";
      confidenceIndicator.textContent = `Room ${a.roomId}: ${who} · confidence ${(a.confidence * 100).toFixed(1)}% · authTier=${a.authTier} · ambiguous=${String(a.ambiguous)} · ${a.spokenIdentity}`;
      confidenceIndicator.dataset["probableSpeaker"] = a.probableSpeaker ?? "guest";
      confidenceIndicator.dataset["authTier"] = a.authTier;
    }

    // Render Wyoming room rules.
    if (roomsList) {
      if (view.roomRules.length === 0) {
        const p = document.createElement("p");
        p.className = "why";
        p.textContent = "No Wyoming room rules configured yet.";
        roomsList.replaceChildren(p);
      } else {
        const rows = view.roomRules.map((rule) => {
          const item = document.createElement("div");
          item.className = "row";
          item.dataset["roomId"] = rule.roomId;

          const label = document.createElement("span");
          label.className = "what";
          label.textContent = rule.label ? `${rule.label} (${rule.roomId})` : rule.roomId;

          const meta = document.createElement("span");
          meta.className = "why";
          meta.textContent = `${rule.guestModeOnly ? "Guest-Only" : rule.allowMemberMemories ? "Member Memories Allowed" : "Shared-Only"}${
            rule.satelliteId ? ` · Satellite: ${rule.satelliteId}` : ""
          }`;

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "quiet";
          delBtn.textContent = "Remove Room";
          delBtn.addEventListener("click", () => {
            void api
              .removeRoom(rule.roomId)
              .then((res) => {
                renderStatus(res.status);
                stamp(
                  res.ok
                    ? `Removed room rule "${rule.roomId}".`
                    : (res.error ?? "Could not remove room."),
                  !res.ok,
                );
              })
              .catch((err: unknown) => {
                stamp(ipcErrorText(err, "Could not remove room rule."), true);
              });
          });

          item.append(label, meta, delBtn);
          return item;
        });
        roomsList.replaceChildren(...rows);
      }
    }

    // Render wipe receipts.
    if (wipeReceiptsList) {
      if (view.wipeReceipts.length === 0) {
        const p = document.createElement("p");
        p.className = "why";
        p.textContent = "No member partition wipes recorded yet.";
        wipeReceiptsList.replaceChildren(p);
      } else {
        const items = view.wipeReceipts
          .slice(-8)
          .reverse()
          .map((receipt) => {
            const p = document.createElement("p");
            p.className = "why";
            p.textContent = `[${receipt.receiptId}] ${receipt.partitionLabel} wiped (${receipt.wipedEntryCount} entries, epoch ${receipt.previousEpoch}→${receipt.newEpoch}, HKDF shredded, sha256=${receipt.receiptSha256.slice(0, 16)})`;
            return p;
          });
        wipeReceiptsList.replaceChildren(...items);
      }
    }

    // Render opt-in CC-BY-4.0 pyannote diarization state.
    if (diarizationConsentToggle) {
      diarizationConsentToggle.checked = view.diarization.ccBy40ConsentAccepted;
    }
    if (diarizationEnabledToggle) {
      diarizationEnabledToggle.checked = view.diarization.enabled;
    }
    if (diarizationStatus) {
      diarizationStatus.textContent = view.diarization.enabled
        ? `Enabled (${view.diarization.modelId}@${view.diarization.commitSha.slice(0, 10)}, ${view.diarization.weightsLicense}). Overlapping speakers fail closed to guest.`
        : view.diarization.ccBy40ConsentAccepted
          ? `CC-BY-4.0 consent accepted (${view.diarization.modelId}@${view.diarization.commitSha.slice(0, 10)}); toggle above to enable overlapping speaker diarization.`
          : `Disabled by default. Accept CC-BY-4.0 consent before enabling ${view.diarization.modelId}. ${view.diarization.blockedLicensesNotice}`;
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
    } catch (error) {
      if (statusLine) {
        statusLine.textContent = ipcErrorText(error, "Could not load Household & Rooms status.");
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  isolationToggle?.addEventListener("change", () => {
    const enabled = isolationToggle.checked;
    void api
      .setEnabled(enabled)
      .then((res) => {
        renderStatus(res.status);
        stamp(
          enabled ? "Multi-User Household Isolation enabled." : "Household Isolation disabled.",
        );
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not update Household Isolation."), true);
      });
  });

  guestModeToggle?.addEventListener("change", () => {
    const enabled = guestModeToggle.checked;
    void api
      .setGuestMode(enabled)
      .then((res) => {
        renderStatus(res.status);
        stamp(
          enabled
            ? "Instant Guest Mode ENGAGED (ephemeral RAM-only, zero persistent writes)."
            : "Instant Guest Mode disabled.",
        );
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not toggle Guest Mode."), true);
      });
  });

  enrollMemberBtn?.addEventListener("click", () => {
    const userId = memberIdInput?.value.trim() ?? "";
    const displayName = memberNameInput?.value.trim() ?? "";
    const role = memberRoleSelect?.value === "owner" ? "owner" : "member";
    void api
      .enrollMember({ userId, displayName, role })
      .then((res) => {
        renderStatus(res.status);
        if (res.ok) {
          if (memberIdInput) memberIdInput.value = "";
          if (memberNameInput) memberNameInput.value = "";
          if (memberFeedback) {
            memberFeedback.textContent = `Enrolled ${displayName || userId} with isolated HKDF partition.`;
            memberFeedback.classList.remove("failed");
          }
          stamp(`Enrolled household member "${displayName || userId}".`);
        } else {
          const msg = res.error ?? "Could not enroll household member.";
          if (memberFeedback) {
            memberFeedback.textContent = msg;
            memberFeedback.classList.add("failed");
          }
          stamp(msg, true);
        }
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, "Could not enroll household member.");
        if (memberFeedback) {
          memberFeedback.textContent = msg;
          memberFeedback.classList.add("failed");
        }
        stamp(msg, true);
      });
  });

  testSpeakerBtn?.addEventListener("click", () => {
    const roomId = testRoomIdInput?.value.trim() || "living_room";
    const probeTarget = testProbeSelect?.value || "unknown";
    void api
      .testSpeakerConfidence({ roomId, probeTarget })
      .then((res) => {
        renderStatus(res.status);
        if (!res.ok && confidenceIndicator) {
          confidenceIndicator.textContent = res.error ?? "Speaker confidence test failed.";
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not run speaker confidence test."), true);
      });
  });

  saveRoomBtn?.addEventListener("click", () => {
    const roomId = roomIdInput?.value.trim() ?? "";
    const label = roomLabelInput?.value.trim() ?? "";
    const satelliteId = roomSatelliteInput?.value.trim() ?? "";
    const guestModeOnly = roomGuestOnlyToggle?.checked === true;
    const allowMemberMemories = roomAllowMemberToggle?.checked !== false && !guestModeOnly;
    void api
      .upsertRoom({
        roomId,
        ...(label ? { label } : {}),
        ...(satelliteId ? { satelliteId } : {}),
        guestModeOnly,
        allowMemberMemories,
      })
      .then((res) => {
        renderStatus(res.status);
        if (res.ok) {
          if (roomIdInput) roomIdInput.value = "";
          if (roomLabelInput) roomLabelInput.value = "";
          if (roomSatelliteInput) roomSatelliteInput.value = "";
          if (roomFeedback) {
            roomFeedback.textContent = `Saved room rule for "${roomId}".`;
            roomFeedback.classList.remove("failed");
          }
          stamp(`Saved Wyoming room rule "${roomId}".`);
        } else {
          const msg = res.error ?? "Could not save room rule.";
          if (roomFeedback) {
            roomFeedback.textContent = msg;
            roomFeedback.classList.add("failed");
          }
          stamp(msg, true);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not save room rule."), true);
      });
  });

  inspectPartitionBtn?.addEventListener("click", () => {
    const partition = inspectPartitionInput?.value.trim() || "household_shared";
    void api
      .inspectPartition(partition)
      .then((res) => {
        renderStatus(res.status);
        if (inspectOutput) {
          inspectOutput.textContent =
            res.ok && res.inspection
              ? `${res.inspection.partition}: ${res.inspection.entryCount} entries · HKDF epoch ${res.inspection.epoch} · ownerCryptoIsolated=${String(res.inspection.ownerCryptoIsolated)}`
              : (res.error ?? "Partition inspection failed.");
          inspectOutput.classList.toggle("failed", !res.ok);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not inspect partition."), true);
      });
  });

  diarizationConsentToggle?.addEventListener("change", () => {
    const accepted = diarizationConsentToggle.checked;
    void api
      .setDiarizationConsent(accepted)
      .then((res) => {
        renderStatus(res.status);
        stamp(
          accepted
            ? "Accepted CC-BY-4.0 license terms for pyannote diarization."
            : "Revoked CC-BY-4.0 consent; diarization disabled.",
        );
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not update CC-BY-4.0 consent."), true);
      });
  });

  diarizationEnabledToggle?.addEventListener("change", () => {
    const enabled = diarizationEnabledToggle.checked;
    void api
      .setDiarizationEnabled(enabled)
      .then((res) => {
        renderStatus(res.status);
        if (!res.ok) {
          if (diarizationStatus) {
            diarizationStatus.textContent = res.error ?? "Diarization toggle blocked.";
            diarizationStatus.classList.add("failed");
          }
          stamp(res.error ?? "Explicit CC-BY-4.0 consent required first.", true);
        } else {
          diarizationStatus?.classList.remove("failed");
          stamp(
            enabled
              ? "Opt-in pyannote overlapping speaker diarization enabled."
              : "Opt-in pyannote diarization disabled.",
          );
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not toggle pyannote diarization."), true);
      });
  });

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
