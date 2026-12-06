import type { ConnectorKind, ConnectorScopePrompt, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

let pendingScopeKind: ConnectorKind | null = null;
let pendingScopePrompt: ConnectorScopePrompt | null = null;

function stripIpcError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || fallback;
}

function hideScopePrompt(): void {
  pendingScopeKind = null;
  pendingScopePrompt = null;
  const box = element("connector-scope-prompt");
  box.hidden = true;
  element<HTMLInputElement>("connector-scope-confirm-check").checked = false;
  element<HTMLTextAreaElement>("connector-scope-sources").value = "";
}

function openScopePrompt(
  prompt: ConnectorScopePrompt,
  existingSources: readonly string[],
): void {
  pendingScopeKind = prompt.kind;
  pendingScopePrompt = prompt;
  element("connector-scope-title").textContent = `Enable ${prompt.title}?`;
  element("connector-scope-summary").textContent = prompt.scopeSummary;
  element("connector-scope-inputs").textContent = `Inputs accessed: ${prompt.inputsAccessed}`;
  const notices: string[] = ["Local-only (never sent to cloud providers)", "Treated as untrusted input (never auto-injected into system prompt)"];
  if (prompt.thirdPartyDataNotice) {
    notices.push("May include other people's messages/calendar data");
  }
  if (prompt.ramOnly) {
    notices.push("RAM-only (cleared on stop, zero plaintext titles/URLs written to disk)");
  }
  element("connector-scope-notice").textContent = notices.join(" · ");
  const sourcesRow = element("connector-scope-sources-row");
  sourcesRow.hidden = prompt.ramOnly;
  element<HTMLTextAreaElement>("connector-scope-sources").value = existingSources.join("\n");
  element<HTMLInputElement>("connector-scope-confirm-check").checked = false;
  element("connector-scope-prompt").hidden = false;
}

export function showConnectors(view: SettingsView, onView: (fresh: SettingsView) => void): void {
  const list = element("connectors-list");
  const statusEl = element("connectors-status");
  const connectors = view.connectors ?? [];
  if (connectors.length === 0) {
    list.replaceChildren();
    return;
  }

  list.replaceChildren(
    ...connectors.map((conn) => {
      const item = document.createElement("li");

      const head = document.createElement("div");
      head.className = "mcp-head";

      const info = document.createElement("div");
      info.className = "backup-actions";

      const title = document.createElement("strong");
      title.textContent = conn.title;
      info.append(title);

      const badge = document.createElement("span");
      badge.className = conn.enabled ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";
      badge.textContent = conn.enabled
        ? conn.ramOnly
          ? "Enabled (RAM-only)"
          : "Enabled (Local-only)"
        : "Off";
      info.append(badge);

      head.append(info);

      const actions = document.createElement("div");
      actions.className = "machine-actions";

      if (conn.enabled) {
        if (!conn.ramOnly) {
          const ingestBtn = document.createElement("button");
          ingestBtn.type = "button";
          ingestBtn.className = "quiet";
          ingestBtn.textContent = "Ingest now";
          ingestBtn.addEventListener("click", () => {
            ingestBtn.disabled = true;
            void bridge
              .ingestConnector(conn.kind)
              .then((res) => {
                if (res.ok) {
                  statusEl.textContent = [
                    `Ingested ${res.result.ingested} item(s) from ${conn.title} (skipped ${res.result.skipped}).`,
                    ...(res.result.notices ?? []),
                  ].join(" ");
                  stamp("Connector ingested");
                } else {
                  statusEl.textContent = res.error;
                  stamp("Ingest failed", true);
                }
              })
              .catch((err: unknown) => {
                statusEl.textContent = stripIpcError(err, "Ingest failed.");
              })
              .finally(() => {
                ingestBtn.disabled = false;
              });
          });
          actions.append(ingestBtn);
        } else {
          const clearBtn = document.createElement("button");
          clearBtn.type = "button";
          clearBtn.className = "quiet";
          clearBtn.textContent = "Clear RAM";
          clearBtn.addEventListener("click", () => {
            void bridge
              .clearScreenTimeline()
              .then((res) => {
                onView(res.view);
                statusEl.textContent = "Cleared Screen Timeline RAM buffer.";
                stamp("RAM timeline cleared");
              })
              .catch((err: unknown) => {
                statusEl.textContent = ipcErrorText(err, "Could not clear the timeline.");
              });
          });
          actions.append(clearBtn);
        }

        const disableBtn = document.createElement("button");
        disableBtn.type = "button";
        disableBtn.className = "danger";
        disableBtn.textContent = "Disable";
        disableBtn.addEventListener("click", () => {
          disableBtn.disabled = true;
          void bridge
            .disableConnector(conn.kind)
            .then((res) => {
              if (res.ok) {
                onView(res.view);
                statusEl.textContent = `${conn.title} disabled.`;
                stamp("Connector disabled");
              } else {
                statusEl.textContent = res.error;
              }
            })
            .catch((err: unknown) => {
              statusEl.textContent = stripIpcError(err, "Could not disable connector.");
            })
            .finally(() => {
              disableBtn.disabled = false;
            });
        });
        actions.append(disableBtn);
      } else {
        const enableBtn = document.createElement("button");
        enableBtn.type = "button";
        enableBtn.textContent = "Review Scope & Enable…";
        enableBtn.addEventListener("click", () => {
          void bridge
            .getConnectorScope(conn.kind)
            .then((prompt) => {
              openScopePrompt(prompt, conn.sources);
            })
            .catch((err: unknown) => {
              statusEl.textContent = stripIpcError(err, "Could not load connector scope.");
            });
        });
        actions.append(enableBtn);
      }

      head.append(actions);
      item.append(head);

      const desc = document.createElement("p");
      desc.className = "why";
      desc.textContent = conn.scopePrompt.scopeSummary;
      item.append(desc);

      if (conn.sources.length > 0) {
        const src = document.createElement("p");
        src.className = "why";
        src.textContent = `Configured sources (${conn.sources.length}): ${conn.sources.join(", ")}`;
        item.append(src);
      }

      return item;
    }),
  );
}

export function wireConnectors(onView: (fresh: SettingsView) => void): void {
  const cancelBtn = element<HTMLButtonElement>("connector-scope-cancel-btn");
  cancelBtn.addEventListener("click", () => {
    hideScopePrompt();
  });

  const confirmBtn = element<HTMLButtonElement>("connector-scope-confirm-btn");
  confirmBtn.addEventListener("click", () => {
    const statusEl = element("connectors-status");
    const kind = pendingScopeKind;
    const prompt = pendingScopePrompt;
    if (!kind || !prompt) return;
    const checked = element<HTMLInputElement>("connector-scope-confirm-check").checked;
    if (!checked) {
      statusEl.textContent = "Tick the scope confirmation box before enabling.";
      stamp("Scope confirmation required", true);
      return;
    }
    const rawSources = element<HTMLTextAreaElement>("connector-scope-sources").value;
    const sources = prompt.ramOnly
      ? []
      : rawSources
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean);
    confirmBtn.disabled = true;
    void bridge
      .enableConnector({
        kind,
        scopePromptConfirmed: true,
        sources,
      })
      .then((res) => {
        if (res.ok) {
          hideScopePrompt();
          onView(res.view);
          statusEl.textContent = `${res.connector.title} enabled.`;
          stamp("Connector enabled");
        } else {
          statusEl.textContent = res.error;
          stamp("Enable failed", true);
        }
      })
      .catch((err: unknown) => {
        statusEl.textContent = stripIpcError(err, "Failed to enable connector.");
      })
      .finally(() => {
        confirmBtn.disabled = false;
      });
  });
}
