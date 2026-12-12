import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The "Plugin connections" section of Settings, from the page's own code to the settings
 * file: the renderer module (`settings/pluginConnections.ts`) runs against the elements of the
 * real `settings.html`, every call it makes goes to the real IPC handlers
 * (`registerPluginConnectionsIpc`), and those talk to a real `AstraDaemon` on a temp data
 * folder with copies of the bundled plugins.
 *
 * The repo has no DOM library, so the page is a small stand-in: each `id` in `settings.html`
 * becomes an element, and what the module creates are the same stand-in elements. The tests
 * press the buttons and read the words a user would.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, settingsSender } = vi.hoisted(() => ({
  invokeHandlers: new Map<string, IpcHandler>(),
  settingsSender: { id: 77 },
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      invokeHandlers.set(channel, handler);
    },
    on: () => undefined,
  },
}));

import { configFile } from "../src/core/paths.ts";
import { BUNDLED_PLUGIN_CONNECTIONS } from "../src/core/pluginConnections.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { topLevelFilesHolding } from "./helpers/sealedConfig.ts";
import { registerPluginConnectionsIpc } from "../src/main/pluginConnectionsIpc.ts";
import type {
  PluginConnectionsReply,
  PluginConnectionsView,
} from "../src/shared/pluginConnections.ts";
import { createUnavailableWasmtimeProbeStatus } from "../src/shared/wasmPluginSandbox.ts";

const ROOT = join(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

// Made up for these tests; it opens nothing anywhere.
const FAKE_TOKEN = "fake-test-token-not-real-0003";

// --- A stand-in for the Settings page, built from settings.html -----------------------------

type Listener = (event: { type: string; preventDefault(): void }) => void;

class FakeClassList {
  private readonly names = new Set<string>();
  constructor(initial = "") {
    for (const name of initial.split(/\s+/)) if (name) this.names.add(name);
  }
  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
  toString(): string {
    return [...this.names].join(" ");
  }
}

class FakeElement {
  id = "";
  type = "";
  value = "";
  placeholder = "";
  autocomplete = "";
  open = false;
  hidden = false;
  disabled = false;
  textContent: string | null = "";
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  readonly tagName: string;

  constructor(tagName: string) {
    this.tagName = tagName;
  }
  get className(): string {
    return this.classList.toString();
  }
  set className(value: string) {
    this.classList = new FakeClassList(value);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ type, preventDefault: () => undefined });
    }
  }
  /** A press of this button; a submit button submits the form it is in. */
  click(): void {
    if (!this.disabled) this.fire("click");
  }

  /** This element and everything under it. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
  /** Every word under this element, as a reader would meet them. */
  text(): string {
    return this.all()
      .map((el) => (el.children.length === 0 ? (el.textContent ?? "") : ""))
      .filter(Boolean)
      .join(" | ");
  }
  /** Everything the page holds here that could carry a secret: words, values, attributes. */
  everything(): string {
    return JSON.stringify(
      this.all().map((el) => [
        el.textContent,
        el.value,
        el.placeholder,
        [...el.attrs],
        el.dataset,
        el.className,
      ]),
    );
  }
}

interface Page {
  byId(id: string): FakeElement;
  /** The `<li>` of one plugin. */
  plugin(id: string): FakeElement;
  /** One connection's form in a plugin: the one it asks for by key, or the form that adds one. */
  form(pluginId: string, key: string, which?: "saved" | "add", index?: number): FakeElement;
}

function installPage(bridge: Record<string, unknown>): Page {
  const elements = new Map<string, FakeElement>();
  for (const match of SETTINGS_HTML.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)(\s[^>]*?)?>/g)) {
    const attrs = match[2] ?? "";
    const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    if (!id || elements.has(id)) continue;
    const el = new FakeElement((match[1] ?? "").toUpperCase());
    el.id = id;
    el.className = /\sclass="([^"]*)"/.exec(attrs)?.[1] ?? "";
    elements.set(id, el);
  }
  vi.stubGlobal("document", {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  });
  vi.stubGlobal("window", {
    aichanSettings: bridge,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
  const byId = (id: string): FakeElement => {
    const el = elements.get(id);
    if (!el) throw new Error(`settings.html has no #${id}`);
    return el;
  };
  const plugin = (id: string): FakeElement => {
    const found = byId("plugins-list").children.find((li) => li.dataset["plugin"] === id);
    if (!found) throw new Error(`the page shows no plugin ${id}`);
    return found;
  };
  return {
    byId,
    plugin,
    form: (pluginId, key, which = "saved", index = 0) => {
      const forms = plugin(pluginId).children.filter(
        (el) => el.tagName === "FORM" && el.dataset[which === "add" ? "add" : "connection"] === key,
      );
      const found = forms[index];
      if (!found) throw new Error(`plugin ${pluginId} shows no ${which} form for ${key}`);
      return found;
    },
  };
}

function inputs(form: FakeElement): FakeElement[] {
  return form.all().filter((el) => el.tagName === "INPUT");
}
function buttonOf(root: FakeElement, label: string): FakeElement {
  const found = root
    .all()
    .find((el) => el.tagName === "BUTTON" && el.textContent === label && !ownedByForm(root, el));
  if (!found) throw new Error(`no "${label}" button here: ${root.text()}`);
  return found;
}
/** True when `el` sits in a form under `root` (and `root` is not that form). */
function ownedByForm(root: FakeElement, el: FakeElement): boolean {
  if (root.tagName === "FORM") return false;
  return root.children.some((child) => child.tagName === "FORM" && child.all().includes(el));
}
function badge(pluginItem: FakeElement): string {
  return pluginItem.all().find((el) => el.classList.contains("mcp-badge"))?.textContent ?? "";
}
/** What the last action said under a form or a plugin (its status line), and whether it failed. */
function said(root: FakeElement): { text: string; failed: boolean } {
  const line = root.children.find((el) => el.attrs.get("role") === "status");
  if (!line) throw new Error("no status line here");
  return { text: line.textContent ?? "", failed: line.classList.contains("failed") };
}

interface RendererModule {
  wirePluginConnections(): void;
  showPluginConnections(view: PluginConnectionsView): void;
  addressState(entry: Record<string, unknown>): string;
  secretState(entry: Record<string, unknown>): string;
  saveInputFor(
    pluginId: string,
    entry: { key: string; many: boolean; address: string },
    typedAddress: string,
    typedSecret: string,
  ): Record<string, unknown>;
}

async function importRenderer(): Promise<RendererModule> {
  // A computed specifier keeps the DOM-typed renderer code out of the Node type check.
  const specifier = join(ROOT, "src/renderer/src/settings/pluginConnections.ts");
  return (await import(/* @vite-ignore */ specifier)) as RendererModule;
}

// --- The real IPC handlers on a real daemon -------------------------------------------------

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  invokeHandlers.clear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const BUNDLED = ["home-assistant-mqtt", "obs-cohost", "homelab-ops", "local-vault-rag"] as const;

interface Rig {
  dataDir: string;
  daemon: AstraDaemon;
  page: Page;
  renderer: RendererModule;
  /** Every reply the main process gave the page. */
  replies: unknown[];
  calls: string[];
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  /** Waits until every call the page made has been answered and drawn. */
  settle: () => Promise<void>;
  connection: (pluginId: string) => unknown;
}

async function openSettings(options: { daemonReady?: boolean } = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plugin-settings-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const pluginsDir = join(dir, "plugins");
  for (const id of BUNDLED) {
    await cp(join(ROOT, "plugins", id), join(pluginsDir, id), { recursive: true });
  }
  const dataDir = join(dir, "data");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    pluginsDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    // Never probes the network.
    offlineProbe: async () => true,
    pluginSandboxOptions: {
      // Approving is tested here, not running: say the sandbox is there on any machine.
      platform: "linux",
      probeBwrap: async () => true,
      // Nor is the host asked for a Wasmtime: a machine without one answers the same.
      probeWasmtime: async () => createUnavailableWasmtimeProbeStatus("not installed"),
      // No name is ever looked up for real.
      resolveHost: async () => [],
    },
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();

  registerPluginConnectionsIpc({
    plugins: () => (options.daemonReady === false ? null : daemon),
    fromSettingsWindow: (event) => event.sender === (settingsSender as unknown),
  });

  const replies: unknown[] = [];
  const calls: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = invokeHandlers.get(channel);
    calls.push(channel);
    const call = (async () => {
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      // Electron copies what crosses to the main process and back; so does this.
      const reply: unknown = await handler(
        { sender: settingsSender },
        ...(JSON.parse(JSON.stringify(args)) as unknown[]),
      );
      replies.push(reply);
      return JSON.parse(JSON.stringify(reply)) as unknown;
    })();
    pending.add(call);
    void call.finally(() => pending.delete(call)).catch(() => undefined);
    return call;
  };
  // The preload bridge's methods, each sent to the channel the real preload uses (a test
  // below holds the two together).
  const bridge: Record<string, unknown> = {
    pluginConnections: () => invoke("plugins:view"),
    savePluginConnection: (input: unknown) => invoke("plugins:save-connection", input),
    removePluginConnection: (ref: unknown) => invoke("plugins:remove-connection", ref),
    testPluginConnection: (ref: unknown) => invoke("plugins:test-connection", ref),
    approvePlugin: (id: string, fingerprint: string) => invoke("plugins:approve", id, fingerprint),
    turnOffPlugin: (id: string) => invoke("plugins:turn-off", id),
  };
  const page = installPage(bridge);
  const renderer = await importRenderer();
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3;) {
      if (pending.size > 0) {
        await Promise.allSettled([...pending]);
        quiet = 0;
      } else {
        await new Promise((resolve) => setImmediate(resolve));
        quiet += 1;
      }
    }
  };
  renderer.wirePluginConnections();
  await settle();
  return {
    dataDir,
    daemon,
    page,
    renderer,
    replies,
    calls,
    invoke,
    settle,
    connection: (pluginId) => daemon.getConfigStore().value.wave2.pluginConnections[pluginId],
  };
}

describe("Settings: plugin connections", () => {
  it("is a section of the Settings page and shows each plugin with what it asks for and what it can reach", async () => {
    expect(SETTINGS_HTML).toMatch(/<section id="sec-plugins" class="panel">/);
    expect(SETTINGS_HTML).toMatch(/id="cc-tab-safety"/);

    const rig = await openSettings();
    expect(rig.calls).toEqual(["plugins:view"]);
    expect(rig.page.byId("plugins-status").textContent).toBe("");
    expect(rig.page.byId("plugins-list").children.map((li) => li.dataset["plugin"])).toEqual(
      [...BUNDLED].sort(),
    );

    const ha = rig.page.plugin("home-assistant-mqtt");
    expect(badge(ha)).toBe("Not approved");
    const form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(form.text()).toContain("Home Assistant");
    expect(form.text()).toMatch(/calls services through Home Assistant on your local network/);
    expect(form.text()).toContain("Not set yet.");
    const [address, token] = inputs(form);
    expect(address?.value).toBe("");
    expect(address?.placeholder).toBe("http://homeassistant.local:8123");
    // The token is typed into a password field, and the page says only whether one is saved.
    expect(token?.type).toBe("password");
    expect(form.text()).toContain("Long-lived access token");
    expect(form.text()).toContain("Not set.");

    // What approving would allow is on the page before the button: the manifest's own server
    // of the OBS plugin, with where that address is.
    const obs = rig.page.plugin("obs-cohost");
    expect(obs.text()).toMatch(/127\.0\.0\.1:4455, on this computer/);
    expect(obs.all().find((el) => el.tagName === "DETAILS")?.open).toBe(true);
    expect(buttonOf(obs, "Approve what is shown")).toBeDefined();

    // A plugin with no network permission has nothing to connect.
    expect(rig.page.plugin("local-vault-rag").text()).toMatch(/It asks for no connections/);
    expect(
      rig.page.plugin("local-vault-rag").children.filter((el) => el.tagName === "FORM"),
    ).toEqual([]);
  });

  it("saves an address and a token: the token goes to the main process once, never comes back, and the page says only that one is set", async () => {
    const rig = await openSettings();
    const form = rig.page.form("home-assistant-mqtt", "home-assistant");
    const [address, token] = inputs(form);
    if (!address || !token) throw new Error("the form has no address and token fields");
    address.value = "  http://homeassistant.local:8123  ";
    token.value = FAKE_TOKEN;
    form.fire("submit");
    // The typed token is off the page as soon as it is sent.
    expect(token.value).toBe("");
    await rig.settle();

    const after = rig.page.form("home-assistant-mqtt", "home-assistant");
    const [savedAddress, savedToken] = inputs(after);
    expect(savedAddress?.value).toBe("http://homeassistant.local:8123");
    expect(savedToken?.value).toBe("");
    expect(savedToken?.placeholder).toBe("Leave empty to keep the saved one");
    expect(after.text()).toContain("This address is on your local network.");
    expect(after.text()).toContain("A token is set. It is never shown");
    expect(said(after)).toEqual({
      text: "Saved Home Assistant: homeassistant.local:8123, on your local network. The plugin is not approved yet. Approve it to let it run.",
      failed: false,
    });
    expect(rig.page.byId("saved").textContent).toBe("Saved");

    // Saving approved nothing, and the new address is in what approving would allow.
    expect(badge(rig.page.plugin("home-assistant-mqtt"))).toBe("Not approved");
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
    expect(rig.page.plugin("home-assistant-mqtt").text()).toMatch(
      /homeassistant\.local:8123, on your local network/,
    );

    // The token is nowhere on the page and in nothing the main process answered.
    expect(rig.page.byId("plugins-list").everything()).not.toContain(FAKE_TOKEN);
    expect(rig.page.byId("plugins-status").everything()).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(rig.replies)).not.toContain(FAKE_TOKEN);
    // It is with the daemon, sealed: not in the settings file.
    expect(rig.connection("home-assistant-mqtt")).toEqual({
      destinations: ["homeassistant.local:8123"],
      settings: { haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN },
      secretOrigins: { haToken: "http://homeassistant.local:8123" },
    });
    expect(topLevelFilesHolding(rig.dataDir, FAKE_TOKEN)).toEqual([]);
    expect(existsSync(configFile(rig.dataDir))).toBe(false);

    // Saving again with the token field left empty keeps the token, for the address it was
    // saved with (another address would not take it: pluginConnectionSecretBinding.test.ts).
    const [again] = inputs(after);
    if (!again) throw new Error("no address field");
    again.value = "http://homeassistant.local:8123";
    after.fire("submit");
    await rig.settle();
    expect(rig.connection("home-assistant-mqtt")).toEqual({
      destinations: ["homeassistant.local:8123"],
      settings: { haUrl: "http://homeassistant.local:8123", haToken: FAKE_TOKEN },
      secretOrigins: { haToken: "http://homeassistant.local:8123" },
    });

    // A fresh Settings window is told the same and no more.
    const fresh = (await rig.invoke("plugins:view")) as PluginConnectionsReply;
    expect(JSON.stringify(fresh)).not.toContain(FAKE_TOKEN);
    expect(
      fresh.view.plugins.find((p) => p.id === "home-assistant-mqtt")?.connections[0]?.secretSet,
    ).toBe(true);
  });

  it("an address the broker would refuse is refused by the main process with what to do, and nothing is saved", async () => {
    const rig = await openSettings();
    const refused: [string, RegExp][] = [
      [
        "http://169.254.169.254/latest",
        /link-local.*may never reach.*Use the address of the service/,
      ],
      ["http://ha.example.com:8123", /must be encrypted\. Use https:\/\//],
      ["homeassistant.local:8123", /must start with http:\/\/ or https:\/\//],
      ["", /Enter the address of Home Assistant/],
    ];
    for (const [typed, why] of refused) {
      const form = rig.page.form("home-assistant-mqtt", "home-assistant");
      const [address, token] = inputs(form);
      if (!address || !token) throw new Error("no fields");
      address.value = typed;
      token.value = FAKE_TOKEN;
      form.fire("submit");
      await rig.settle();
      const line = said(rig.page.form("home-assistant-mqtt", "home-assistant"));
      expect(line.failed, typed).toBe(true);
      expect(line.text, typed).toMatch(why);
    }
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
    expect(rig.page.byId("plugins-list").everything()).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(rig.replies)).not.toContain(FAKE_TOKEN);

    // The handlers check what they are sent themselves: a page that sent anything else
    // saves nothing.
    for (const junk of [
      null,
      "text",
      42,
      [],
      { pluginId: 7, key: {}, address: ["10.0.0.5:80"] },
      { pluginId: "home-assistant-mqtt", key: "home-assistant", address: "x".repeat(301) },
      { pluginId: "../../etc", key: "other", address: "10.0.0.5:80" },
      {
        pluginId: "home-assistant-mqtt",
        key: "home-assistant",
        address: "http://10.0.0.5:8123",
        secret: "x".repeat(4001),
      },
    ]) {
      const reply = (await rig.invoke("plugins:save-connection", junk)) as PluginConnectionsReply;
      expect(reply.ok, JSON.stringify(junk).slice(0, 80)).toBe(false);
      expect(reply.message).not.toBe("");
    }
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
  });

  it("only the Settings window may call these handlers", async () => {
    const rig = await openSettings();
    const elsewhere = { sender: { id: 1 } };
    const args: Record<string, unknown[]> = {
      "plugins:view": [],
      "plugins:save-connection": [
        { pluginId: "homelab-ops", key: "other", address: "10.0.0.5:80" },
      ],
      "plugins:remove-connection": [{ pluginId: "homelab-ops", key: "other" }],
      "plugins:test-connection": [{ pluginId: "homelab-ops", key: "other" }],
      "plugins:approve": ["homelab-ops", "0000000000000000"],
      "plugins:turn-off": ["homelab-ops"],
    };
    expect([...invokeHandlers.keys()].sort()).toEqual(Object.keys(args).sort());
    for (const [channel, sent] of Object.entries(args)) {
      const handler = invokeHandlers.get(channel);
      if (!handler) throw new Error(`no handler for ${channel}`);
      await expect((async () => handler(elsewhere, ...sent))(), channel).rejects.toThrow(
        "Not allowed from here.",
      );
    }
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
  });

  it("approves what the page showed and nothing else; a new address turns the plugin off until it is approved again", async () => {
    const rig = await openSettings();

    // The page is stale: an address was added (by the CLI, say) after it was drawn.
    const stale = buttonOf(rig.page.plugin("obs-cohost"), "Approve what is shown");
    await rig.daemon.savePluginConnection({
      pluginId: "obs-cohost",
      key: "other",
      address: "127.0.0.3:4466",
    });
    stale.click();
    await rig.settle();
    let obs = rig.page.plugin("obs-cohost");
    expect(said(obs)).toEqual({
      text: "Not approved: what this plugin can reach changed after this page showed it. Read it again below, then approve.",
      failed: true,
    });
    expect(badge(obs)).toBe("Not approved");
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
    // The redraw shows the address that was added, and its button approves that.
    expect(obs.text()).toMatch(/127\.0\.0\.3:4466, on this computer/);

    buttonOf(obs, "Approve what is shown").click();
    await rig.settle();
    obs = rig.page.plugin("obs-cohost");
    expect(badge(obs)).toBe("Approved");
    expect(said(obs)).toEqual({ text: "Approved. It can run now.", failed: false });
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("obs-cohost")).toBe(true);
    // Approved, what it reaches is folded away and can be opened again.
    expect(obs.all().find((el) => el.tagName === "DETAILS")?.open).toBe(false);

    // Adding an address on the page: saved, and the plugin waits for a new approval.
    const add = rig.page.form("obs-cohost", "other", "add");
    const [typed] = inputs(add);
    if (!typed) throw new Error("no address field");
    typed.value = "127.0.0.4:4477";
    add.fire("submit");
    await rig.settle();
    obs = rig.page.plugin("obs-cohost");
    expect(badge(obs)).toBe("Waiting for your approval");
    expect(obs.text()).toMatch(/Turned off until you approve it again\. Since you approved it:/);
    expect(obs.text()).toMatch(/127\.0\.0\.4:4477/);
    expect(said(rig.page.form("obs-cohost", "other", "add")).text).toMatch(
      /Saved Other address: 127\.0\.0\.4:4477, on this computer\. The plugin is turned off until you approve it again/,
    );
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("obs-cohost")).toBe(false);

    buttonOf(obs, "Approve again").click();
    await rig.settle();
    obs = rig.page.plugin("obs-cohost");
    expect(badge(obs)).toBe("Approved");
    expect(rig.daemon.getPluginRegistry()?.isPluginApproved("obs-cohost")).toBe(true);

    // Turning it off keeps its connections.
    buttonOf(obs, "Turn off").click();
    await rig.settle();
    obs = rig.page.plugin("obs-cohost");
    expect(badge(obs)).toBe("Not approved");
    expect(said(obs).text).toMatch(/Turned off\. Its connections are kept/);
    expect(rig.connection("obs-cohost")).toEqual({
      destinations: ["127.0.0.3:4466", "127.0.0.4:4477"],
      settings: {},
    });

    // A page that sends no fingerprint approves nothing.
    const blind = (await rig.invoke("plugins:approve", "obs-cohost", "")) as PluginConnectionsReply;
    expect(blind.ok).toBe(false);
    expect(rig.daemon.getConfigStore().value.wave2.enabledPlugins).toEqual([]);
  });

  it("tests the typed address without saving it or sending anything, and removes a token or a whole connection", async () => {
    let connections = 0;
    let bytes = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.on("data", (chunk) => {
        bytes += chunk.length;
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.2", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;

    const rig = await openSettings();
    let form = rig.page.form("home-assistant-mqtt", "home-assistant");
    let [address, token] = inputs(form);
    if (!address || !token) throw new Error("no fields");
    address.value = `http://127.0.0.2:${port}`;
    token.value = FAKE_TOKEN;
    buttonOf(form, "Test").click();
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(said(form)).toEqual({
      text: `Connected to 127.0.0.2:${port}, on this computer. Nothing was sent, and the token was not used.`,
      failed: false,
    });
    expect(connections).toBe(1);
    // Testing saved nothing, and the token typed beside it went nowhere.
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
    expect(JSON.stringify(rig.replies)).not.toContain(FAKE_TOKEN);

    // A test with nothing typed and nothing saved says what to do first.
    buttonOf(form, "Test").click();
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(said(form)).toEqual({
      text: "Enter the address of Home Assistant first, then test it.",
      failed: true,
    });

    [address, token] = inputs(form);
    if (!address || !token) throw new Error("no fields");
    address.value = `http://127.0.0.2:${port}`;
    token.value = FAKE_TOKEN;
    form.fire("submit");
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(form.text()).toContain("A token is set.");

    buttonOf(form, "Remove the saved token").click();
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(form.text()).toContain("Not set.");
    expect(rig.connection("home-assistant-mqtt")).toEqual({
      destinations: [`127.0.0.2:${port}`],
      settings: { haUrl: `http://127.0.0.2:${port}` },
    });
    expect(() => buttonOf(form, "Remove the saved token")).toThrow();

    buttonOf(form, "Remove").click();
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(inputs(form)[0]?.value).toBe("");
    expect(form.text()).toContain("Not set yet.");
    expect(said(rig.page.plugin("home-assistant-mqtt")).text).toBe("Removed Home Assistant.");
    expect(rig.daemon.getConfigStore().value.wave2.pluginConnections).toEqual({});
    // Nothing left to remove: the button is gone.
    expect(() => buttonOf(form, "Remove")).toThrow();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections).toBe(1);
    expect(bytes).toBe(0);
  });

  it("edits one of several addresses in place and removes one without touching the others", async () => {
    const rig = await openSettings();
    for (const url of ["http://10.0.0.5:9100/health", "http://10.0.0.6:9100/health"]) {
      const add = rig.page.form("homelab-ops", "health", "add");
      const [typed] = inputs(add);
      if (!typed) throw new Error("no address field");
      typed.value = url;
      add.fire("submit");
      await rig.settle();
    }
    expect(rig.connection("homelab-ops")).toEqual({
      destinations: ["10.0.0.5:9100", "10.0.0.6:9100"],
      settings: {
        homelabHealthUrls: ["http://10.0.0.5:9100/health", "http://10.0.0.6:9100/health"],
      },
    });
    expect(rig.page.form("homelab-ops", "health", "saved", 0).text()).toContain(
      "This address is on your local network.",
    );

    // Changing the first row replaces that address; it does not add a third.
    const first = rig.page.form("homelab-ops", "health", "saved", 0);
    const [address] = inputs(first);
    if (!address) throw new Error("no address field");
    address.value = "http://10.0.0.7:9100/health";
    first.fire("submit");
    await rig.settle();
    expect(rig.connection("homelab-ops")).toEqual({
      destinations: ["10.0.0.7:9100", "10.0.0.6:9100"],
      settings: {
        homelabHealthUrls: ["http://10.0.0.7:9100/health", "http://10.0.0.6:9100/health"],
      },
    });

    buttonOf(rig.page.form("homelab-ops", "health", "saved", 1), "Remove").click();
    await rig.settle();
    expect(rig.connection("homelab-ops")).toEqual({
      destinations: ["10.0.0.7:9100"],
      settings: { homelabHealthUrls: ["http://10.0.0.7:9100/health"] },
    });
    expect(said(rig.page.plugin("homelab-ops")).text).toBe(
      "Removed Health address (http://10.0.0.6:9100/health).",
    );
  });

  it("removes a saved token even when the saved address is no longer accepted, and says when an address is too long", async () => {
    const rig = await openSettings();
    const config = rig.daemon.getConfigStore();
    await config.update({
      wave2: {
        ...config.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": {
            destinations: [],
            settings: { haUrl: "ftp://10.0.0.5:21", haToken: FAKE_TOKEN },
          },
        },
      },
    });
    rig.renderer.wirePluginConnections();
    await rig.settle();
    let form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(form.text()).toMatch(/must start with http:\/\/ or https:\/\//);
    buttonOf(form, "Remove the saved token").click();
    await rig.settle();
    form = rig.page.form("home-assistant-mqtt", "home-assistant");
    expect(said(form)).toMatchObject({ failed: false });
    expect(form.text()).toContain("Not set.");
    expect(config.value.wave2.pluginConnections["home-assistant-mqtt"]?.settings).toEqual({
      haUrl: "ftp://10.0.0.5:21",
    });
    expect(JSON.stringify(rig.replies)).not.toContain(FAKE_TOKEN);

    const [address] = inputs(form);
    if (!address) throw new Error("no address field");
    address.value = `http://10.0.0.5:8123/${"a".repeat(300)}`;
    form.fire("submit");
    await rig.settle();
    expect(said(rig.page.form("home-assistant-mqtt", "home-assistant"))).toEqual({
      text: "This address is too long (300 characters at most). Check what was pasted.",
      failed: true,
    });
  });

  it("says so when she is still starting, and when the section cannot be loaded at all", async () => {
    const starting = await openSettings({ daemonReady: false });
    expect(starting.page.byId("plugins-status").textContent).toBe(
      "She is still starting, so plugins cannot be changed yet. Try again in a moment.",
    );
    expect(starting.page.byId("plugins-status").classList.contains("failed")).toBe(true);
    expect(starting.page.byId("plugins-list").children).toEqual([]);

    // With her data locked the handlers are not there at all: the page says what to do.
    invokeHandlers.clear();
    starting.renderer.wirePluginConnections();
    await starting.settle();
    expect(starting.page.byId("plugins-status").textContent).toMatch(
      /Plugins cannot be shown right now\. If her data is locked, unlock it first/,
    );
  });
});

describe("Settings: plugin connections, the pieces", () => {
  it("the preload sends each call to the channel these tests use", () => {
    const preload = readFileSync(join(ROOT, "src/preload/settings.ts"), "utf8").replace(
      /\s+/g,
      " ",
    );
    for (const [method, call] of [
      ["pluginConnections: ()", 'ipcRenderer.invoke("plugins:view")'],
      ["savePluginConnection: (input", 'ipcRenderer.invoke("plugins:save-connection", input)'],
      ["removePluginConnection: (ref", 'ipcRenderer.invoke("plugins:remove-connection", ref)'],
      ["testPluginConnection: (ref", 'ipcRenderer.invoke("plugins:test-connection", ref)'],
      [
        "approvePlugin: (pluginId: string, fingerprint: string)",
        'ipcRenderer.invoke("plugins:approve", pluginId, fingerprint)',
      ],
      ["turnOffPlugin: (pluginId: string)", 'ipcRenderer.invoke("plugins:turn-off", pluginId)'],
    ] as const) {
      const at = preload.indexOf(method);
      expect(at, method).toBeGreaterThan(-1);
      expect(preload.slice(at, at + 200), method).toContain(call);
    }
  });

  it("the setting names of each bundled plugin's connections are the ones that plugin reads", () => {
    for (const [id, specs] of Object.entries(BUNDLED_PLUGIN_CONNECTIONS)) {
      const source = readFileSync(join(ROOT, "plugins", id, "index.ts"), "utf8");
      const manifest = JSON.parse(
        readFileSync(join(ROOT, "plugins", id, "manifest.json"), "utf8"),
      ) as { permissions: string[] };
      // A connection is of no use to a plugin that may not use the network.
      expect(manifest.permissions, id).toContain("connect_mcp");
      for (const spec of specs) {
        for (const name of [spec.addressSetting, spec.secretSetting]) {
          if (name === undefined) continue;
          expect(source, `${id} reads settings["${name}"]`).toContain(`settings?.["${name}"]`);
        }
      }
    }
  });

  it("words a row's state without ever having the token", async () => {
    installPage({});
    const renderer = await importRenderer();
    expect(renderer.secretState({ secretSet: false })).toBe("Not set.");
    expect(renderer.secretState({ secretSet: true })).toMatch(
      /^A token is set\. It is never shown/,
    );
    expect(renderer.addressState({ address: "", addressOptional: true, problem: null })).toBe(
      "No address set: it uses the one in its manifest.",
    );
    expect(renderer.addressState({ address: "x", where: "on the internet", problem: null })).toBe(
      "This address is on the internet.",
    );
    expect(renderer.addressState({ address: "x", where: null, problem: "Fix it." })).toBe(
      "Fix it.",
    );
    // Save sends a token only when one was typed, and names the address a row replaces.
    expect(renderer.saveInputFor("p", { key: "k", many: false, address: "a" }, " b ", "")).toEqual({
      pluginId: "p",
      key: "k",
      address: "b",
    });
    expect(renderer.saveInputFor("p", { key: "k", many: true, address: "a" }, "b", "s3")).toEqual({
      pluginId: "p",
      key: "k",
      address: "b",
      secret: "s3",
      replaces: "a",
    });
  });
});
