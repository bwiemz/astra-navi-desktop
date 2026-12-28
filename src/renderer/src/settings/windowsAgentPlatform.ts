/**
 * Settings UI controller for Astra Navi's opt-in Windows Agent Platform (ODR + built-in Agent
 * Connectors) and cross-OS Isolated Workspace backend readiness panel (`#windowsAgentPlatform-panel`).
 *
 * Security & privacy invariants:
 * - Strictly `textContent` and DOM element creation (zero HTML string injection).
 * - Zero bearer tokens or secrets rendered in the DOM or manifest preview.
 * - Honest cross-OS status on Linux, macOS, and Windows (never overstates fallback isolation).
 */

import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import {
  createOffWindowsAgentPlatformStatus,
  DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG,
  type WindowsAgentPlatformStatus,
} from "../../../shared/windowsAgentPlatform.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

let currentOnView: ((fresh: SettingsView) => void) | null = null;
let lastStatus: WindowsAgentPlatformStatus | null = null;

function setCheckbox(id: string, checked: boolean): void {
  const node = document.getElementById(id) as HTMLInputElement | null;
  if (node) node.checked = checked;
}

function renderConnectorsList(status: WindowsAgentPlatformStatus): void {
  const list = document.getElementById("winAgent-connectors-list");
  if (!list) return;

  if (status.connectors.items.length === 0) {
    const empty = document.createElement("li");
    const why = document.createElement("span");
    why.className = "why";
    why.textContent =
      status.platform !== "win32"
        ? "No Windows ODR connectors on this OS (Windows 11 Build 26220+ with Experimental agentic features only)."
        : status.odr.featureEnabled
          ? 'No third-party or built-in ODR connectors discovered yet. Click "Discover ODR connectors" to query odr.exe.'
          : "ODR connector discovery requires Windows 11 with Experimental agentic features enabled in Windows Settings -> System -> AI components.";
    empty.append(why);
    list.replaceChildren(empty);
    return;
  }

  list.replaceChildren(
    ...status.connectors.items.map((conn) => {
      const item = document.createElement("li");

      const head = document.createElement("div");
      head.className = "mcp-head";
      const title = document.createElement("strong");
      title.textContent = `${conn.name} (${conn.mcpServerId})`;

      const badge = document.createElement("span");
      badge.className = conn.connected
        ? "mcp-badge mcp-badge-ok"
        : conn.blockedReason
          ? "mcp-badge mcp-badge-err"
          : "mcp-badge mcp-badge-off";
      badge.textContent = conn.connected
        ? `Approved & Connected · ${conn.toolCount} tool${conn.toolCount === 1 ? "" : "s"}`
        : conn.approved
          ? conn.blockedReason
            ? "Blocked"
            : "Approved (standby)"
          : "Not approved (off)";
      head.append(title, badge);

      const meta = document.createElement("span");
      meta.className = "why";
      const parts = [
        `[${conn.kind}]`,
        `[${conn.transport}] ${conn.targetSummary}`,
        conn.structuredApps.length > 0 ? `Routes: ${conn.structuredApps.join(", ")}` : "",
        conn.description || "",
      ].filter(Boolean);
      meta.textContent = parts.join(" · ");

      const actions = document.createElement("div");
      actions.className = "machine-actions";
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = conn.approved ? "danger" : "quiet";
      toggleBtn.textContent = conn.approved ? "Revoke approval" : "Approve connector";
      toggleBtn.addEventListener("click", () => {
        if (!bridge.setWindowsAgentConnectorApproval) return;
        toggleBtn.disabled = true;
        void bridge
          .setWindowsAgentConnectorApproval(conn.id, !conn.approved)
          .then((res) => {
            if (!res.ok) {
              stamp(res.error, true);
              return;
            }
            showWindowsAgentPlatformStatus(res.status);
            currentOnView?.(res.view);
            stamp(conn.approved ? "Connector approval revoked" : "Connector approved (MCP10 gated)");
          })
          .catch((error: unknown) =>
            stamp(ipcErrorText(error, "Could not update connector approval."), true),
          )
          .finally(() => {
            toggleBtn.disabled = false;
          });
      });
      actions.append(toggleBtn);

      item.append(head, meta, actions);
      if (conn.blockedReason) {
        const err = document.createElement("span");
        err.className = "why failed";
        err.textContent = conn.blockedReason;
        item.append(err);
      }
      return item;
    }),
  );
}

function renderWorkspaceBackends(status: WindowsAgentPlatformStatus): void {
  const list = document.getElementById("winAgent-backends-list");
  if (!list) return;
  const backends = status.isolatedWorkspace.backends;
  if (backends.length === 0) {
    list.hidden = true;
    list.replaceChildren();
    return;
  }
  list.hidden = false;
  list.replaceChildren(
    ...backends.map((b) => {
      const li = document.createElement("li");
      const head = document.createElement("div");
      head.className = "mcp-head";
      const name = document.createElement("strong");
      name.textContent = `${b.backend} (${b.isolationLevel})`;
      const badge = document.createElement("span");
      badge.className = b.available ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";
      badge.textContent = b.available
        ? b.hasRealDisplay
          ? "Available · real virtual display"
          : "Available (non-display)"
        : b.previewOnly
          ? "Detection-only (execution disabled)"
          : "Unavailable";
      head.append(name, badge);

      const desc = document.createElement("span");
      desc.className = "why";
      desc.textContent = `${b.summary} Limitation: ${b.honestLimitation}`;
      li.append(head, desc);
      return li;
    }),
  );
}

export function showWindowsAgentPlatformStatus(status: WindowsAgentPlatformStatus | undefined): void {
  const effective = status ?? createOffWindowsAgentPlatformStatus();
  lastStatus = effective;

  const statusEl = document.getElementById("winAgent-status");
  if (statusEl) {
    statusEl.textContent = `Status: ${effective.detail}`;
    statusEl.dataset["state"] = effective.state;
    statusEl.classList.toggle("failed", effective.state === "error");
  }

  const odrEl = document.getElementById("winAgent-odr-status");
  if (odrEl) {
    const tag = effective.odr.featureEnabled
      ? `Ready (${effective.odr.version ?? "odr.exe"}${effective.odr.packagedMsix ? " · MSIX" : " · Unpackaged"})`
      : effective.platform !== "win32"
        ? `Windows-only (${effective.platform})`
        : effective.odr.available
          ? "Installed · Experimental agentic features off"
          : "Not installed";
    odrEl.textContent = `Windows ODR: ${tag} — ${effective.odr.reason}`;
  }

  const wsEl = document.getElementById("winAgent-workspace-status");
  if (wsEl) {
    wsEl.textContent = `Isolated Workspace (${effective.isolatedWorkspace.platform}, level: ${effective.isolatedWorkspace.isolationLevel}): ${effective.isolatedWorkspace.summary}`;
  }

  const outboundEl = document.getElementById("winAgent-outbound-note");
  if (outboundEl) {
    outboundEl.textContent = effective.outbound.detail;
  }

  const isWinOdrReady =
    effective.enabled &&
    effective.platform === "win32" &&
    effective.odr.available &&
    effective.odr.featureEnabled &&
    effective.pauseReason === null;

  const regBtn = document.getElementById("winAgent-register-btn") as HTMLButtonElement | null;
  if (regBtn) regBtn.disabled = !isWinOdrReady;
  const verifyBtn = document.getElementById("winAgent-verify-btn") as HTMLButtonElement | null;
  if (verifyBtn) verifyBtn.disabled = effective.platform !== "win32" || !effective.odr.featureEnabled;
  const unregBtn = document.getElementById("winAgent-unregister-btn") as HTMLButtonElement | null;
  if (unregBtn) unregBtn.disabled = effective.platform !== "win32" || !effective.odr.available;
  const discoverBtn = document.getElementById(
    "winAgent-discover-connectors",
  ) as HTMLButtonElement | null;
  if (discoverBtn) discoverBtn.disabled = effective.platform !== "win32";

  renderConnectorsList(effective);
  renderWorkspaceBackends(effective);
}

export function showWindowsAgentPlatform(
  view: SettingsView,
  onView: (fresh: SettingsView) => void,
): void {
  currentOnView = onView;
  const cfg = view.windowsAgentPlatform ?? DEFAULT_WINDOWS_AGENT_PLATFORM_CONFIG;
  setCheckbox("winAgent-enabled", cfg.enabled);
  setCheckbox("winAgent-register-outbound", cfg.registerOutboundMcp);
  setCheckbox("winAgent-use-connectors", cfg.useBuiltinConnectors);
  setCheckbox("winAgent-prefer-structured", cfg.preferStructuredRoute);
  setCheckbox("winAgent-agent-workspace-optin", cfg.agentWorkspaceOptIn);
  setCheckbox("winAgent-fallback-constrained", cfg.fallbackConstrainedWorkspace);

  const serverIdInput = document.getElementById("winAgent-server-id") as HTMLInputElement | null;
  if (serverIdInput && document.activeElement !== serverIdInput) {
    serverIdInput.value = cfg.outboundServerId;
  }

  showWindowsAgentPlatformStatus(view.windowsAgentPlatformStatus ?? lastStatus ?? undefined);
}

export function wireWindowsAgentPlatform(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  currentOnView = onView;

  const bindSwitch = (
    id: string,
    buildPatch: (checked: boolean) => SettingsPatch["windowsAgentPlatform"],
  ): void => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) return;
    input.addEventListener("change", () => {
      void save({ windowsAgentPlatform: buildPatch(input.checked) });
    });
  };

  bindSwitch("winAgent-enabled", (enabled) => ({ enabled }));
  bindSwitch("winAgent-register-outbound", (registerOutboundMcp) => ({ registerOutboundMcp }));
  bindSwitch("winAgent-use-connectors", (useBuiltinConnectors) => ({ useBuiltinConnectors }));
  bindSwitch("winAgent-prefer-structured", (preferStructuredRoute) => ({ preferStructuredRoute }));
  bindSwitch("winAgent-agent-workspace-optin", (agentWorkspaceOptIn) => ({ agentWorkspaceOptIn }));
  bindSwitch("winAgent-fallback-constrained", (fallbackConstrainedWorkspace) => ({
    fallbackConstrainedWorkspace,
  }));

  document.getElementById("winAgent-server-id-apply")?.addEventListener("click", () => {
    const raw = element<HTMLInputElement>("winAgent-server-id").value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(raw)) {
      stamp(
        "Server ID must be 2–64 lowercase letters, digits, '.', '-', or '_'.",
        true,
      );
      return;
    }
    void save({ windowsAgentPlatform: { outboundServerId: raw } });
  });

  document.getElementById("winAgent-probe")?.addEventListener("click", () => {
    if (!bridge.probeWindowsAgentPlatform) return;
    const btn = document.getElementById("winAgent-probe") as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    void bridge
      .probeWindowsAgentPlatform()
      .then((res) => {
        if (!res.ok) {
          stamp(res.error, true);
          return;
        }
        showWindowsAgentPlatformStatus(res.status);
        onView(res.view);
        stamp("Windows Agent Platform probed");
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Platform probe failed."), true))
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  });

  document.getElementById("winAgent-discover-connectors")?.addEventListener("click", () => {
    if (!bridge.discoverWindowsAgentConnectors) return;
    const btn = document.getElementById("winAgent-discover-connectors") as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    void bridge
      .discoverWindowsAgentConnectors()
      .then((res) => {
        if (!res.ok) {
          stamp(res.error, true);
          return;
        }
        showWindowsAgentPlatformStatus(res.status);
        onView(res.view);
        stamp(`Discovered ${res.status.connectors.discoveredCount} ODR connector(s)`);
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Connector discovery failed."), true))
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  });

  document.getElementById("winAgent-preview-manifest")?.addEventListener("click", () => {
    if (!bridge.previewWindowsOdrManifest) return;
    const previewEl = document.getElementById("winAgent-manifest-preview");
    const noteEl = document.getElementById("winAgent-outbound-note");
    void bridge
      .previewWindowsOdrManifest()
      .then((res) => {
        if (!res.ok) {
          stamp(res.error, true);
          return;
        }
        if (previewEl) {
          previewEl.hidden = false;
          previewEl.textContent = [
            `# ${res.preview.filename}`,
            res.preview.manifestJson.trim(),
            "",
            "# MSIX AppxManifest.xml extension (for packaged builds):",
            res.preview.msixExtensionXml,
            "",
            `# CLI Register:   ${res.preview.cliRegisterCommand}`,
            `# CLI Unregister: ${res.preview.cliUnregisterCommand}`,
          ].join("\n");
        }
        if (noteEl) noteEl.textContent = res.preview.note;
        stamp("ODR manifest preview ready");
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Could not preview manifest."), true));
  });

  document.getElementById("winAgent-export-manifest")?.addEventListener("click", () => {
    if (!bridge.exportWindowsOdrManifest) return;
    void bridge
      .exportWindowsOdrManifest()
      .then((res) => {
        if (!res.ok) {
          if (!res.canceled) stamp(res.error ?? "Manifest export failed.", true);
          return;
        }
        const noteEl = document.getElementById("winAgent-outbound-note");
        if (noteEl) noteEl.textContent = `Exported durably to ${res.path} (${res.bytes} bytes).`;
        stamp("ODR manifest exported");
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Manifest export failed."), true));
  });

  const wireOutboundAction = (
    buttonId: string,
    call:
      | (() => Promise<{ ok: true; result: { ok: boolean; detail: string }; view: SettingsView } | { ok: false; error: string }>)
      | undefined,
  ): void => {
    document.getElementById(buttonId)?.addEventListener("click", () => {
      if (!call) return;
      const btn = document.getElementById(buttonId) as HTMLButtonElement | null;
      if (btn) btn.disabled = true;
      void call()
        .then((res) => {
          if (!res.ok) {
            stamp(res.error, true);
            return;
          }
          onView(res.view);
          stamp(res.result.detail, !res.result.ok);
        })
        .catch((error: unknown) => stamp(ipcErrorText(error, "ODR action failed."), true))
        .finally(() => {
          if (btn) btn.disabled = false;
        });
    });
  };

  wireOutboundAction("winAgent-register-btn", bridge.registerWindowsOdrOutbound);
  wireOutboundAction("winAgent-verify-btn", bridge.verifyWindowsOdrOutbound);
  wireOutboundAction("winAgent-unregister-btn", bridge.unregisterWindowsOdrOutbound);
}
