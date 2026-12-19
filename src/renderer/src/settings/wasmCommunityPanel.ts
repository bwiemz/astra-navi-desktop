import type { SettingsBridge } from "../../../shared/settings.ts";
import {
  getCommunityPublisherKeyStatus,
  type CommunityKeyringSummaryView,
} from "../../../shared/wasmCommunityIpc.ts";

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

/**
 * Mounts the strictly `textContent`-only Community WASM Publisher Keys & Dev-Unsigned `.wasm`
 * Quarantine panel (`T-6b`) into `#wasm-community-keys-root` inside Safety & Permissions -> Plugins.
 */
export function mountWasmCommunityKeysPanel(bridge: SettingsBridge): void {
  const root = document.getElementById("wasm-community-keys-root");
  const api = bridge.communityPublisherKeys;
  if (!root || !api) return;
  if (root.dataset["mounted"] === "1") return;
  root.dataset["mounted"] = "1";

  const card = el("div", "cc-subpanel");
  const header = el("div", "mcp-head");
  header.appendChild(el("h3", undefined, "Community WASM Publisher Keys (PC-Only)"));
  const badge = el("span", "mcp-badge mcp-badge-off", "WASM-only · Sealed");
  header.appendChild(badge);
  card.appendChild(header);

  card.appendChild(
    el(
      "p",
      "why",
      "Enroll Ed25519 community publisher public keys strictly for WebAssembly plugins (native JS plugins remain first-party only), or pin an unsigned local dev .wasm by exact SHA-256 (network, secrets, HTTP, and WebSocket hard-locked).",
    ),
  );

  const statusLine = el("p", "why");
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");
  card.appendChild(statusLine);

  const keysList = el("ul", "machines");
  card.appendChild(keysList);

  // Add Publisher Key form
  const addForm = el("form", "machine-form");
  addForm.autocomplete = "off";

  const labelRow = el("label", "row");
  labelRow.appendChild(el("span", "what", "Publisher label"));
  const labelInput = el("input");
  labelInput.type = "text";
  labelInput.maxLength = 80;
  labelInput.placeholder = "Community Studio";
  labelInput.required = true;
  labelRow.appendChild(labelInput);
  addForm.appendChild(labelRow);

  const pemRow = el("label", "row");
  pemRow.appendChild(el("span", "what", "Ed25519 public key PEM"));
  const pemInput = el("textarea");
  pemInput.rows = 3;
  pemInput.placeholder = "-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----";
  pemInput.required = true;
  pemRow.appendChild(pemInput);
  addForm.appendChild(pemRow);

  const pluginsRow = el("label", "row");
  pluginsRow.appendChild(el("span", "what", "Allowed plugin IDs (optional)"));
  const pluginsInput = el("input");
  pluginsInput.type = "text";
  pluginsInput.maxLength = 300;
  pluginsInput.placeholder = "comma-separated slugs (leave blank for any WASM plugin)";
  pluginsRow.appendChild(pluginsInput);
  addForm.appendChild(pluginsRow);

  const addActions = el("div", "backup-actions");
  const addBtn = el("button", undefined, "Trust community WASM key");
  addBtn.type = "submit";
  addActions.appendChild(addBtn);
  addForm.appendChild(addActions);
  card.appendChild(addForm);

  // Dev-unsigned .wasm pin list & form
  card.appendChild(el("h4", undefined, "Pinned Unsigned Dev .wasm Plugins (Network & Secrets Locked)"));
  const pinsList = el("ul", "machines");
  card.appendChild(pinsList);

  const pinForm = el("form", "machine-form");
  pinForm.autocomplete = "off";

  const pluginIdRow = el("label", "row");
  pluginIdRow.appendChild(el("span", "what", "Plugin ID"));
  const pluginIdInput = el("input");
  pluginIdInput.type = "text";
  pluginIdInput.maxLength = 64;
  pluginIdInput.placeholder = "my-local-wasm-plugin";
  pluginIdInput.required = true;
  pluginIdRow.appendChild(pluginIdInput);
  pinForm.appendChild(pluginIdRow);

  const entryHashRow = el("label", "row");
  entryHashRow.appendChild(el("span", "what", "Entry .wasm SHA-256"));
  const entryHashInput = el("input");
  entryHashInput.type = "text";
  entryHashInput.maxLength = 64;
  entryHashInput.placeholder = "64 lowercase hex chars";
  entryHashInput.required = true;
  entryHashRow.appendChild(entryHashInput);
  pinForm.appendChild(entryHashRow);

  const manifestHashRow = el("label", "row");
  manifestHashRow.appendChild(el("span", "what", "manifest.json SHA-256"));
  const manifestHashInput = el("input");
  manifestHashInput.type = "text";
  manifestHashInput.maxLength = 64;
  manifestHashInput.placeholder = "64 lowercase hex chars";
  manifestHashInput.required = true;
  manifestHashRow.appendChild(manifestHashInput);
  pinForm.appendChild(manifestHashRow);

  const pinActions = el("div", "backup-actions");
  const pinBtn = el("button", "quiet", "Pin unsigned dev .wasm");
  pinBtn.type = "submit";
  pinActions.appendChild(pinBtn);
  pinForm.appendChild(pinActions);
  card.appendChild(pinForm);

  root.replaceChildren(card);

  const renderSummary = (summary: CommunityKeyringSummaryView): void => {
    badge.className = summary.sealed ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";
    badge.textContent = `${summary.sealed ? "Sealed" : "Locked"} · ${summary.activeKeyCount} active key(s) · ${summary.devPinCount} dev pin(s)`;

    keysList.replaceChildren();
    if (summary.keys.length === 0) {
      keysList.appendChild(el("li", "why", "No community WASM publisher keys enrolled."));
    } else {
      for (const key of summary.keys) {
        const li = el("li", "machine-row");
        const status = getCommunityPublisherKeyStatus(key);
        const info = el("div");
        info.appendChild(el("strong", undefined, key.label));
        info.appendChild(
          el(
            "div",
            "why",
            `${status} · wasm-only · fp:${key.fingerprintSha256.slice(0, 16)}…${key.allowedPluginIds?.length ? ` · plugins: ${key.allowedPluginIds.join(", ")}` : ""}`,
          ),
        );
        li.appendChild(info);
        const btns = el("div", "backup-actions");
        if (status === "active") {
          const revokeBtn = el("button", "quiet", "Revoke");
          revokeBtn.type = "button";
          revokeBtn.addEventListener("click", () => {
            revokeBtn.disabled = true;
            void api
              .revokeKey({ keyId: key.id })
              .then(() => refresh(`Revoked key "${key.label}".`))
              .catch((err: unknown) => {
                statusLine.textContent = err instanceof Error ? err.message : String(err);
              })
              .finally(() => {
                revokeBtn.disabled = false;
              });
          });
          btns.appendChild(revokeBtn);
        }
        const removeBtn = el("button", "danger", "Remove");
        removeBtn.type = "button";
        removeBtn.addEventListener("click", () => {
          removeBtn.disabled = true;
          void api
            .removeKey({ keyId: key.id })
            .then(() => refresh(`Removed key "${key.label}".`))
            .catch((err: unknown) => {
              statusLine.textContent = err instanceof Error ? err.message : String(err);
            })
            .finally(() => {
              removeBtn.disabled = false;
            });
        });
        btns.appendChild(removeBtn);
        li.appendChild(btns);
        keysList.appendChild(li);
      }
    }

    pinsList.replaceChildren();
    if (summary.devPins.length === 0) {
      pinsList.appendChild(el("li", "why", "No unsigned dev .wasm plugins pinned."));
    } else {
      for (const pin of summary.devPins) {
        const li = el("li", "machine-row");
        const info = el("div");
        info.appendChild(el("strong", undefined, pin.pluginId));
        info.appendChild(
          el(
            "div",
            "why",
            `wasm:${pin.entrySha256.slice(0, 12)}… · manifest:${pin.manifestSha256.slice(0, 12)}… · locked: ${pin.lockedCapabilities.join(", ")}`,
          ),
        );
        li.appendChild(info);
        const unpinBtn = el("button", "danger", "Unpin");
        unpinBtn.type = "button";
        unpinBtn.addEventListener("click", () => {
          unpinBtn.disabled = true;
          void api
            .unpinDevWasm({ pluginId: pin.pluginId })
            .then(() => refresh(`Unpinned dev .wasm "${pin.pluginId}".`))
            .catch((err: unknown) => {
              statusLine.textContent = err instanceof Error ? err.message : String(err);
            })
            .finally(() => {
              unpinBtn.disabled = false;
            });
        });
        li.appendChild(unpinBtn);
        pinsList.appendChild(li);
      }
    }
  };

  const refresh = (notice?: string): void => {
    void api
      .summary()
      .then((summary) => {
        renderSummary(summary);
        if (notice) statusLine.textContent = notice;
      })
      .catch((err: unknown) => {
        badge.className = "mcp-badge mcp-badge-off";
        badge.textContent = "Locked";
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      });
  };

  addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const submitBtn = addForm.querySelector<HTMLButtonElement>("button[type='submit']");
    if (submitBtn) submitBtn.disabled = true;
    const allowedPluginIds = pluginsInput.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    void api
      .addKey({
        label: labelInput.value.trim(),
        publicKeyPem: pemInput.value.trim(),
        ...(allowedPluginIds.length > 0 ? { allowedPluginIds } : {}),
      })
      .then((added) => {
        labelInput.value = "";
        pemInput.value = "";
        pluginsInput.value = "";
        refresh(`Trusted community WASM publisher key "${added.label}".`);
      })
      .catch((err: unknown) => {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (submitBtn) submitBtn.disabled = false;
      });
  });

  pinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const submitBtn = pinForm.querySelector<HTMLButtonElement>("button[type='submit']");
    if (submitBtn) submitBtn.disabled = true;
    void api
      .pinDevWasm({
        pluginId: pluginIdInput.value.trim(),
        entrySha256: entryHashInput.value.trim(),
        manifestSha256: manifestHashInput.value.trim(),
      })
      .then((pinned) => {
        pluginIdInput.value = "";
        entryHashInput.value = "";
        manifestHashInput.value = "";
        refresh(`Pinned unsigned dev .wasm "${pinned.pluginId}" (network/secrets locked).`);
      })
      .catch((err: unknown) => {
        statusLine.textContent = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (submitBtn) submitBtn.disabled = false;
      });
  });

  refresh();
}
