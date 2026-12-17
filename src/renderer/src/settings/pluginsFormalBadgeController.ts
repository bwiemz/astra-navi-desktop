import type { SettingsBridge } from "../../../shared/settings.ts";
import type { FormalVerificationStatusSummary } from "../../../core/proofCarryingWasi.ts";

/**
 * Controller for the Settings *Plugins -> Formal Verification Badges* panel.
 * Displays real SHA-256 verified Quint + Verus + Z3 + Ed25519 proof badges per bundled Wasm plugin.
 */

export interface PluginsFormalBadgePanelHandle {
  refresh(): Promise<void>;
}

export function mountPluginsFormalBadgePanel(
  bridge: Pick<SettingsBridge, "pluginsFormalVerification">,
  options: { doc?: Document; autoLoad?: boolean } = {},
): PluginsFormalBadgePanelHandle | null {
  const doc = options.doc ?? document;
  const root = doc.getElementById("plugins-formal-badges-root");
  if (!root || !bridge.pluginsFormalVerification) return null;

  const api = bridge.pluginsFormalVerification;
  const refreshBtn = doc.getElementById("plugins-formal-refresh-btn") as HTMLButtonElement | null;
  const summaryBadge = doc.getElementById("plugins-formal-summary-badge");
  const statusLine = doc.getElementById("plugins-formal-status-line");
  const listEl = doc.getElementById("plugins-formal-list");

  const renderSummary = (summary: FormalVerificationStatusSummary): void => {
    if (summaryBadge) {
      summaryBadge.className = summary.ok
        ? "mcp-badge mcp-badge-ok"
        : "mcp-badge mcp-badge-err";
      summaryBadge.textContent = summary.ok
        ? `Verified: Verus ${summary.verusTotalVerifiedItems}/0 · Quint ${summary.quintSimulationTraces.toLocaleString("en-US")} traces · Z3 ${summary.z3PolicySeamPresent ? "OK" : "Missing"}`
        : `Verification Failed (${summary.failures.length} issue(s))`;
    }
    if (statusLine) {
      statusLine.textContent = summary.ok
        ? `Quint ${summary.quintVersion ?? "n/a"} (${summary.quintSpecsVerified} specs, ${summary.quintViolations} violations) · Verus ${summary.verusVersion ?? "n/a"} (${summary.scope})`
        : summary.failures.join("; ");
    }
    if (!listEl) return;
    if (summary.plugins.length === 0) {
      const empty = doc.createElement("p");
      empty.className = "why";
      empty.textContent = "No formal plugin attestations found on disk.";
      listEl.replaceChildren(empty);
      return;
    }

    listEl.replaceChildren(
      ...summary.plugins.map((p) => {
        const card = doc.createElement("div");
        card.className = "mcp-card";
        card.dataset["formalPluginId"] = p.pluginId;

        const head = doc.createElement("div");
        head.className = "mcp-head";
        const title = doc.createElement("strong");
        title.textContent = `${p.pluginId} v${p.version} (${p.wasiTarget})`;
        const badge = doc.createElement("span");
        badge.className = p.verified ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-err";
        badge.id = `formal-badge-${p.pluginId}`;
        badge.textContent = p.verified
          ? `Verus ${p.verusVerifiedItems} OK · Quint 0 viol · ${p.ed25519SignedBundledPlugin ? "Ed25519 Signed" : "Unsigned"}`
          : `Unverified: ${p.failureReason ?? "digest mismatch"}`;
        head.append(title, badge);

        const digests = doc.createElement("p");
        digests.className = "why";
        digests.textContent =
          `Commitment: ${p.proofCommitmentSha256.slice(0, 16)}… · ` +
          `Wasm SHA-256: ${p.wasmSha256.slice(0, 16)}… · ` +
          `Core SHA-256: ${p.verusCoreSha256.slice(0, 16)}… · ` +
          `Z3 policy seam: ${p.z3PolicySeamVerified ? "present" : "missing"}`;

        const scopeNote = doc.createElement("p");
        scopeNote.className = "why";
        scopeNote.textContent =
          `Verified properties (${p.verifiedProperties.length}): ${p.verifiedProperties.join(", ")} · ` +
          `Boundary: ${p.unverifiedBoundary}`;

        card.append(head, digests, scopeNote);
        return card;
      }),
    );
  };

  const refresh = async (): Promise<void> => {
    try {
      const summary = await api.status();
      renderSummary(summary);
    } catch (err: unknown) {
      if (statusLine) {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  };

  refreshBtn?.addEventListener("click", () => {
    void refresh();
  });

  if (options.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
