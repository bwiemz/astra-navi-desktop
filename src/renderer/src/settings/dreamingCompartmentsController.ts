import type { SettingsBridge } from "../../../shared/settings.ts";
import type { Dreaming3StatusSnapshot } from "../../../core/dreaming3Compartments.ts";

/**
 * Controller for the Settings *Dreaming 3.0 & Isolated Compartments (DurableUn)* panel.
 * Strictly opt-in (off by default) and strictly skills/style ONLY.
 */

export interface DreamingCompartmentsPanelHandle {
  refresh(): Promise<void>;
}

export function mountDreamingCompartmentsPanel(
  bridge: Pick<SettingsBridge, "dreaming3">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): DreamingCompartmentsPanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("dreaming3-compartments-root");
  if (!root || !bridge.dreaming3) return null;

  const api = bridge.dreaming3;
  const enabledToggle = doc.getElementById("dreaming3-enabled-toggle") as HTMLInputElement | null;
  const statusLine = doc.getElementById("dreaming3-status-line");
  const refreshBtn = doc.getElementById("dreaming3-refresh-btn") as HTMLButtonElement | null;
  const auditBadge = doc.getElementById("dreaming3-audit-badge");
  const vramBadge = doc.getElementById("dreaming3-vram-budget-badge");
  const auditDetail = doc.getElementById("dreaming3-audit-detail");
  const compIdEl = doc.getElementById("dreaming3-comp-id") as HTMLInputElement | null;
  const domainEl = doc.getElementById("dreaming3-domain") as HTMLSelectElement | null;
  const titleEl = doc.getElementById("dreaming3-record-title") as HTMLInputElement | null;
  const promptEl = doc.getElementById("dreaming3-record-prompt") as HTMLInputElement | null;
  const responseEl = doc.getElementById("dreaming3-record-response") as HTMLInputElement | null;
  const admitBtn = doc.getElementById("dreaming3-admit-btn") as HTMLButtonElement | null;
  const admitFeedback = doc.getElementById("dreaming3-admit-feedback");
  const wipeStatusEl = doc.getElementById("dreaming3-wipe-receipt-status");
  const listEl = doc.getElementById("dreaming3-compartments-list");

  const renderStatus = (snap: Dreaming3StatusSnapshot): void => {
    if (enabledToggle) {
      enabledToggle.checked = snap.enabled;
    }
    if (statusLine) {
      if (snap.dreaming3Disabled) {
        statusLine.textContent = `Auto-disabled by kill-criterion: ${snap.killSwitchReason ?? "rollback latched"}`;
      } else if (snap.enabled) {
        statusLine.textContent =
          `Enabled (opt-in) · ${snap.compartmentCount} compartment(s) · ` +
          `${snap.activeAdapterCount} active adapter(s) · ${snap.totalCleanRecords} clean skill/style record(s)`;
      } else {
        statusLine.textContent =
          "Disabled by default (zero background training or disk writes; skills/style opt-in only).";
      }
    }

    if (vramBadge) {
      vramBadge.textContent = `VRAM Budget < ${snap.vramBudgetGb.toFixed(1)} GB`;
    }

    const audit = snap.latestDurableUnAudit;
    if (auditBadge && auditDetail) {
      if (audit) {
        auditBadge.className = audit.killCriterionPassed
          ? "mcp-badge mcp-badge-ok"
          : "mcp-badge mcp-badge-err";
        auditBadge.textContent = audit.killCriterionPassed
          ? `BF16->INT4 Audit PASS (${audit.bf16PostWipeRecovered}/${audit.bf16PostWipeTotal} BF16, ${audit.int4PostWipeRecovered}/${audit.int4PostWipeTotal} INT4)`
          : "BF16->INT4 Audit FAILED (Kill-Switch)";
        auditDetail.textContent =
          `${audit.gpuName} · ${audit.baseModel} · Peak VRAM ${audit.peakVramGb.toFixed(3)} GB / ${audit.vramBudgetGb.toFixed(1)} GB · ` +
          `Style retained: ${audit.compBStyleRetained ? "yes" : "no"} · Digest: ${audit.artifactSha256.slice(0, 16)}…`;
      } else {
        auditBadge.className = "mcp-badge mcp-badge-off";
        auditBadge.textContent = "BF16->INT4 DurableUn Audit: No local run recorded";
        auditDetail.textContent =
          "Kill-criterion: auto-disables on >0% post-wipe canary recovery or >=16.0 GB VRAM.";
      }
    }

    if (!listEl) return;
    if (snap.compartments.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "why";
      empty.textContent = "No skill/style compartments created yet.";
      listEl.replaceChildren(empty);
      return;
    }

    listEl.replaceChildren(
      ...snap.compartments.map((comp) => {
        const card = doc.createElement("div");
        card.className = "mcp-card";
        card.dataset["compartmentId"] = comp.compartmentId;

        const head = doc.createElement("div");
        head.className = "mcp-head";
        const title = doc.createElement("strong");
        title.textContent = `${comp.compartmentId} [${comp.domain}]`;
        const badge = doc.createElement("span");
        badge.className = comp.activeAdapterSha256
          ? "mcp-badge mcp-badge-ok"
          : "mcp-badge mcp-badge-off";
        badge.textContent = comp.activeAdapterSha256
          ? `Epoch ${comp.epoch} (${(comp.adapterFormat ?? comp.adapterKind).toUpperCase()})`
          : `Epoch ${comp.epoch} (No Active Adapter)`;
        head.append(title, badge);

        const meta = doc.createElement("p");
        meta.className = "why";
        meta.textContent =
          `${comp.recordCount} clean record(s)` +
          (comp.activeAdapterSha256
            ? ` · Adapter SHA-256: ${comp.activeAdapterSha256.slice(0, 16)}…`
            : "") +
          (typeof comp.peakVramGb === "number"
            ? ` · Peak VRAM: ${comp.peakVramGb.toFixed(3)} GB`
            : "");

        const actions = doc.createElement("div");
        actions.className = "backup-actions";

        const retrainBtn = doc.createElement("button");
        retrainBtn.type = "button";
        retrainBtn.className = "quiet";
        retrainBtn.dataset["action"] = "retrain";
        retrainBtn.textContent = "Retrain Compartment";
        retrainBtn.addEventListener("click", () => {
          retrainBtn.disabled = true;
          if (admitFeedback) admitFeedback.textContent = `Retraining ${comp.compartmentId}...`;
          void api
            .retrainCompartment({ compartmentId: comp.compartmentId })
            .then((res) => {
              if (admitFeedback) {
                admitFeedback.textContent = res.ok
                  ? `Retrained ${comp.compartmentId} -> epoch ${res.epoch ?? "?"}.`
                  : `Retrain failed: ${res.error ?? "unknown error"}`;
              }
              renderStatus(res.status);
            })
            .catch((err: unknown) => {
              if (admitFeedback) {
                admitFeedback.textContent = `Retrain failed: ${err instanceof Error ? err.message : String(err)}`;
              }
            })
            .finally(() => {
              retrainBtn.disabled = false;
            });
        });

        const wipeBtn = doc.createElement("button");
        wipeBtn.type = "button";
        wipeBtn.className = "danger";
        wipeBtn.dataset["action"] = "wipe";
        wipeBtn.textContent = "Wipe + 7-Surface Receipt";
        let wipeArmed = false;
        wipeBtn.addEventListener("click", () => {
          if (!wipeArmed) {
            wipeArmed = true;
            wipeBtn.textContent = "Confirm Wipe";
            return;
          }
          wipeArmed = false;
          wipeBtn.disabled = true;
          if (wipeStatusEl) wipeStatusEl.textContent = `Wiping ${comp.compartmentId}...`;
          void api
            .wipeCompartment({
              compartmentId: comp.compartmentId,
              withErasureCascade: true,
              reason: `Owner wiped Dreaming 3.0 compartment ${comp.compartmentId} from Settings`,
            })
            .then((res) => {
              if (wipeStatusEl) {
                wipeStatusEl.textContent = res.ok
                  ? `Wiped ${comp.compartmentId} (${res.filesRemoved} adapter file(s), ${res.zeroizedBytes} bytes zeroed, epoch ${res.newEpoch})` +
                    (res.erasureReceiptId
                      ? ` · 7-surface receipt ${res.erasureReceiptId} (${res.erasureReceiptHash?.slice(0, 12) ?? ""}…)`
                      : "")
                  : `Wipe failed: ${res.error ?? "unknown error"}`;
              }
              renderStatus(res.status);
            })
            .catch((err: unknown) => {
              if (wipeStatusEl) {
                wipeStatusEl.textContent = `Wipe failed: ${err instanceof Error ? err.message : String(err)}`;
              }
            })
            .finally(() => {
              wipeBtn.disabled = false;
              wipeBtn.textContent = "Wipe + 7-Surface Receipt";
            });
        });

        actions.append(retrainBtn, wipeBtn);
        card.append(head, meta, actions);
        return card;
      }),
    );
  };

  const refresh = async (): Promise<void> => {
    try {
      const snap = await api.status();
      renderStatus(snap);
    } catch (err: unknown) {
      if (statusLine) {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  enabledToggle?.addEventListener("change", async () => {
    const want = enabledToggle.checked;
    enabledToggle.disabled = true;
    try {
      const res = await api.setEnabled({
        enabled: want,
        captainOptIn: want,
      });
      if (!res.ok) {
        enabledToggle.checked = !want;
        if (statusLine) {
          statusLine.textContent = res.error ?? "Could not update Dreaming 3.0 opt-in.";
        }
      }
      renderStatus(res.status);
    } catch (err: unknown) {
      enabledToggle.checked = !want;
      if (statusLine) {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      enabledToggle.disabled = false;
    }
  });

  admitBtn?.addEventListener("click", async () => {
    const compartmentId = compIdEl?.value.trim() ?? "";
    const domain = domainEl?.value ?? "style";
    const title = titleEl?.value.trim() ?? "";
    const prompt = promptEl?.value.trim() ?? "";
    const response = responseEl?.value.trim() ?? "";
    if (!compartmentId || !title || !prompt || !response) {
      if (admitFeedback) {
        admitFeedback.textContent = "Fill compartment ID, title, prompt, and target output first.";
      }
      return;
    }
    admitBtn.disabled = true;
    try {
      const res = await api.admitRecord({
        compartmentId,
        domain,
        title,
        prompt,
        response,
      });
      if (res.ok && res.admitted) {
        if (admitFeedback) {
          admitFeedback.textContent = `Admitted ${domain} record into "${compartmentId}".`;
        }
        if (titleEl) titleEl.value = "";
        if (promptEl) promptEl.value = "";
        if (responseEl) responseEl.value = "";
      } else if (admitFeedback) {
        admitFeedback.textContent =
          res.error ??
          (res.reasons?.length
            ? `Rejected (${res.code ?? "FILTER"}): ${res.reasons.join("; ")}`
            : "Record rejected by Dreaming 3.0 safety filter.");
      }
      renderStatus(res.status);
    } catch (err: unknown) {
      if (admitFeedback) {
        admitFeedback.textContent = `Admit failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      admitBtn.disabled = false;
    }
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
