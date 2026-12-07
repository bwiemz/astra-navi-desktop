import type {
  PluginApprovalStateView,
  PluginConnectionAddableView,
  PluginConnectionEntryView,
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsPluginView,
  PluginConnectionsReply,
  PluginConnectionsView,
} from "../../../shared/pluginConnections.ts";
import { bridge, element, stamp } from "./dom.ts";
import { showPluginSandboxStatus } from "./pluginSandboxStatus.ts";

/**
 * The "Plugin connections" section: for each plugin, the connections it asks for, where each
 * address is, and approving the plugin with everything it can reach shown.
 *
 * A token is typed into a password field and sent to the main process when Save is pressed.
 * It never comes back: the page is told only whether one is saved, and every redraw starts
 * with the field empty.
 */

/** What an action last said, kept by row while Settings stays open (a redraw follows each). */
const notes = new Map<string, { text: string; failed: boolean }>();

const noteKey = (pluginId: string, key = "", address = ""): string =>
  `${pluginId}\n${key}\n${address}`;

function stripIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

// ---------- small pieces with no page in them, so they are easy to check ----------

export function approvalBadge(approval: PluginApprovalStateView): { text: string; kind: string } {
  switch (approval) {
    case "approved":
      return { text: "Approved", kind: "mcp-badge-ok" };
    case "changed":
      return { text: "Waiting for your approval", kind: "mcp-badge-err" };
    case "refused":
      return { text: "Cannot be used", kind: "mcp-badge-err" };
    default:
      return { text: "Not approved", kind: "mcp-badge-off" };
  }
}

/** Where a connection's address is, or that none is set. */
export function addressState(entry: PluginConnectionEntryView): string {
  if (entry.problem) return entry.problem;
  if (!entry.address) {
    return entry.addressOptional
      ? "No address set: it uses the one in its manifest."
      : "Not set yet.";
  }
  return entry.where ? `This address is ${entry.where}.` : "";
}

/** "set" or "not set": all the page ever knows about a saved token. */
export function secretState(entry: PluginConnectionEntryView): string {
  if (entry.secretSet && entry.secretStale) {
    return "The saved token is for another address, so it is not used. Type it again to use it with this one.";
  }
  return entry.secretSet
    ? "A token is set. It is never shown; type a new one to replace it."
    : "Not set.";
}

/** What Save sends for one row: the token only when one was typed. */
export function saveInputFor(
  pluginId: string,
  entry: Pick<PluginConnectionEntryView, "key" | "many" | "address">,
  typedAddress: string,
  typedSecret: string,
): PluginConnectionSaveInput {
  return {
    pluginId,
    key: entry.key,
    address: typedAddress.trim(),
    ...(typedSecret ? { secret: typedSecret } : {}),
    ...(entry.many && entry.address ? { replaces: entry.address } : {}),
  };
}

// ---------- the page ----------

type Kind = "default" | "quiet" | "danger";

function button(label: string, act: () => void, kind: Kind = "default"): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.textContent = label;
  if (kind !== "default") made.className = kind;
  made.addEventListener("click", act);
  return made;
}

function words(tag: "span" | "strong" | "pre", className: string, content: string): HTMLElement {
  const made = document.createElement(tag);
  if (className) made.className = className;
  made.textContent = content;
  return made;
}

function noteLine(key: string): HTMLElement {
  const made = words("span", "why machine-state", notes.get(key)?.text ?? "");
  made.setAttribute("role", "status");
  made.classList.toggle("failed", notes.get(key)?.failed === true);
  return made;
}

function inputRow(
  what: string,
  input: HTMLInputElement,
  why: string,
): { row: HTMLLabelElement; why: HTMLElement } {
  const row = document.createElement("label");
  row.className = "row";
  const whyEl = words("span", "why", why);
  row.append(words("span", "what", what), input, whyEl);
  return { row, why: whyEl };
}

/**
 * Runs one action: says it is working, then keeps what the main process answered under the
 * row and redraws from the fresh view it sent.
 */
function run(
  key: string,
  line: HTMLElement,
  working: string,
  act: () => Promise<PluginConnectionsReply>,
  done?: string,
): void {
  line.textContent = working;
  line.classList.remove("failed");
  void act()
    .then((reply) => {
      notes.set(key, { text: reply.message, failed: !reply.ok });
      showPluginConnections(reply.view);
      if (reply.ok && done) stamp(done);
    })
    .catch((error: unknown) => {
      line.textContent = `That did not work: ${stripIpcError(error)} Close Settings, open it again, then try once more.`;
      line.classList.add("failed");
    });
}

function connectionForm(
  plugin: PluginConnectionsPluginView,
  entry: PluginConnectionEntryView,
): HTMLFormElement {
  const key = noteKey(plugin.id, entry.key, entry.many ? entry.address : "");
  const form = document.createElement("form");
  form.className = "plugin-connection";
  form.autocomplete = "off";
  form.dataset["connection"] = entry.key;

  const address = document.createElement("input");
  address.type = "text";
  address.maxLength = 300;
  address.spellcheck = false;
  address.placeholder = entry.placeholder;
  address.value = entry.address;
  const addressRow = inputRow("Address", address, addressState(entry));

  let secret: HTMLInputElement | null = null;
  let secretRow: HTMLLabelElement | null = null;
  if (entry.takesSecret) {
    secret = document.createElement("input");
    secret.type = "password";
    secret.maxLength = 4000;
    // Not a sign-in form: keep the browser's password manager away from it.
    secret.autocomplete = "new-password";
    secret.placeholder =
      entry.secretSet && !entry.secretStale ? "Leave empty to keep the saved one" : "";
    secretRow = inputRow(entry.secretLabel ?? "Token", secret, secretState(entry)).row;
  }

  const line = noteLine(key);
  const ref: PluginConnectionRef = {
    pluginId: plugin.id,
    key: entry.key,
    ...(entry.many ? { address: entry.address } : {}),
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = saveInputFor(plugin.id, entry, address.value, secret?.value ?? "");
    // The typed token is handed over once and not kept on the page.
    if (secret) secret.value = "";
    run(key, line, "Saving…", () => bridge.savePluginConnection(input), "Saved");
  });

  const save = document.createElement("button");
  save.type = "submit";
  save.textContent = "Save";

  const actions = document.createElement("div");
  actions.className = "machine-actions";
  actions.append(
    save,
    button(
      "Test",
      () => {
        const typed = address.value.trim();
        run(key, line, "Testing…", () =>
          bridge.testPluginConnection({
            pluginId: plugin.id,
            key: entry.key,
            ...(typed ? { address: typed } : {}),
          }),
        );
      },
      "quiet",
    ),
  );
  if (entry.secretSet) {
    actions.append(
      button(
        "Remove the saved token",
        () =>
          run(
            key,
            line,
            "Removing the token…",
            () =>
              bridge.savePluginConnection({
                pluginId: plugin.id,
                key: entry.key,
                // The address stays as it is saved, also one that is no longer accepted.
                address: "",
                keepAddress: true,
                clearSecret: true,
              }),
            "Token removed",
          ),
        "quiet",
      ),
    );
  }
  if (entry.address || entry.secretSet) {
    actions.append(
      button(
        "Remove",
        () =>
          run(
            noteKey(plugin.id),
            line,
            "Removing…",
            () => bridge.removePluginConnection(ref),
            "Connection removed",
          ),
        "danger",
      ),
    );
  }

  form.append(
    words("strong", "", entry.label),
    words("span", "why", entry.purpose),
    addressRow.row,
    ...(secretRow ? [secretRow] : []),
    actions,
    line,
  );
  return form;
}

function addForm(
  plugin: PluginConnectionsPluginView,
  addable: PluginConnectionAddableView,
): HTMLFormElement {
  const key = noteKey(plugin.id, addable.key, "+");
  const form = document.createElement("form");
  form.className = "plugin-connection";
  form.autocomplete = "off";
  form.dataset["add"] = addable.key;

  const address = document.createElement("input");
  address.type = "text";
  address.maxLength = 300;
  address.spellcheck = false;
  address.placeholder = addable.placeholder;
  const row = inputRow(`Add: ${addable.label.toLowerCase()}`, address, addable.purpose);
  const line = noteLine(key);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    run(
      key,
      line,
      "Saving…",
      () =>
        bridge.savePluginConnection({
          pluginId: plugin.id,
          key: addable.key,
          address: address.value.trim(),
        }),
      "Saved",
    );
  });
  const add = document.createElement("button");
  add.type = "submit";
  add.textContent = "Add";
  const actions = document.createElement("div");
  actions.className = "machine-actions";
  actions.append(
    add,
    button(
      "Test",
      () =>
        run(key, line, "Testing…", () =>
          bridge.testPluginConnection({
            pluginId: plugin.id,
            key: addable.key,
            address: address.value.trim(),
          }),
        ),
      "quiet",
    ),
  );
  form.append(row.row, actions, line);
  return form;
}

function pluginItem(plugin: PluginConnectionsPluginView): HTMLLIElement {
  const key = noteKey(plugin.id);
  const item = document.createElement("li");
  item.dataset["plugin"] = plugin.id;

  const head = document.createElement("div");
  head.className = "mcp-head";
  const badge = approvalBadge(plugin.approval);
  const runtimeBadgeText =
    plugin.runtime === "wasm" ? "WASM · WASI 0.3" : "Linux native · bwrap";
  head.append(
    words("strong", "", plugin.name),
    words("span", `mcp-badge ${badge.kind}`, badge.text),
    words("span", "why plugin-runtime-tag", runtimeBadgeText),
  );
  item.append(head);
  if (plugin.description) item.append(words("span", "why", plugin.description));
  if (plugin.problem) item.append(words("span", "why failed", plugin.problem));

  const line = noteLine(key);
  const canApprove = plugin.approval !== "refused" && plugin.fingerprint !== "" && !plugin.problem;

  if (plugin.reachLines.length > 0) {
    const reach = document.createElement("details");
    reach.className = "mcp-tools-drawer";
    // Open until it is approved: this is what the approval is for.
    reach.open = plugin.approval !== "approved";
    const summary = document.createElement("summary");
    summary.textContent = "What it can do and reach";
    reach.append(summary, words("pre", "why prints", plugin.reachLines.join("\n")));
    item.append(reach);
  }

  if (plugin.approval === "changed") {
    item.append(
      words(
        "span",
        "why prints failed",
        `Turned off until you approve it again. Since you approved it:\n${plugin.approvalChanges.join("\n")}`,
      ),
    );
  }

  const actions = document.createElement("div");
  actions.className = "machine-actions";
  if (plugin.approval === "approved") {
    actions.append(
      button(
        "Turn off",
        () => run(key, line, "Turning off…", () => bridge.turnOffPlugin(plugin.id), "Turned off"),
        "quiet",
      ),
    );
  } else if (canApprove) {
    actions.append(
      button(
        plugin.approval === "changed" ? "Approve again" : "Approve what is shown",
        () =>
          run(
            key,
            line,
            "Approving…",
            () => bridge.approvePlugin(plugin.id, plugin.fingerprint),
            "Approved",
          ),
        "danger",
      ),
    );
  }
  item.append(actions, line);

  for (const entry of plugin.connections) item.append(connectionForm(plugin, entry));
  for (const addable of plugin.addable) item.append(addForm(plugin, addable));
  if (plugin.connections.length === 0 && plugin.addable.length === 0 && !plugin.problem) {
    item.append(words("span", "why", "It asks for no connections: it has no network permission."));
  }
  return item;
}

export function showPluginConnections(view: PluginConnectionsView): void {
  showPluginSandboxStatus(view.sandbox);
  const status = element("plugins-status");
  status.classList.remove("failed");
  status.textContent = view.offline
    ? "Offline mode is on: addresses away from this computer wait until you turn it off."
    : view.plugins.length === 0
      ? "No plugins are installed."
      : "";
  element("plugins-list").replaceChildren(...view.plugins.map(pluginItem));
}

/** Loads the section when Settings opens. */
export function wirePluginConnections(): void {
  const status = element("plugins-status");
  void bridge
    .pluginConnections()
    .then((reply) => {
      showPluginConnections(reply.view);
      if (!reply.ok) {
        status.textContent = reply.message;
        status.classList.add("failed");
      }
    })
    .catch(() => {
      status.textContent =
        "Plugins cannot be shown right now. If her data is locked, unlock it first; otherwise close Settings and open it again.";
      status.classList.add("failed");
    });
}
