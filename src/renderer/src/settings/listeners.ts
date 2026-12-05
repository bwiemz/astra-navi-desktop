import type {
  ListenerStatusView,
  ListenerTargetId,
  SettingsPatch,
  SettingsView,
} from "../../../shared/settings.ts";
import { bridge, element, stamp } from "./dom.ts";

function formatListenerStatus(status: ListenerStatusView): string {
  if (status.error) return `Error: ${status.error}`;
  if (status.running && status.baseUrl) return `Running (${status.baseUrl})`;
  if (status.enabled) return "Enabled (not running)";
  return status.hasToken ? "Off (token configured)" : "Off (no token)";
}

function updateOneTimeTokenBanner(label: string, token: string | null): void {
  const box = element("listener-token-once");
  const code = element("listener-token-once-value");
  if (!token) {
    box.hidden = true;
    code.textContent = "";
    return;
  }
  element("listener-token-once-label").textContent = `${label} token (shown once — copy now):`;
  code.textContent = token;
  box.hidden = false;
}

export function showListeners(view: SettingsView): void {
  const { localApi, mcpServer, a2a, wyoming } = view.listeners;

  element<HTMLInputElement>("listener-localapi-enabled").checked = localApi.enabled;
  const localApiHost = element<HTMLInputElement>("listener-localapi-host");
  if (document.activeElement !== localApiHost) localApiHost.value = localApi.host;
  const localApiPort = element<HTMLInputElement>("listener-localapi-port");
  if (document.activeElement !== localApiPort) localApiPort.value = String(localApi.port);
  element("listener-localapi-status").textContent = formatListenerStatus(localApi);
  element<HTMLButtonElement>("listener-localapi-clear").disabled = !localApi.hasToken;

  element<HTMLInputElement>("listener-mcp-enabled").checked = mcpServer.enabled;
  const mcpHost = element<HTMLInputElement>("listener-mcp-host");
  if (document.activeElement !== mcpHost) mcpHost.value = mcpServer.host;
  const mcpPort = element<HTMLInputElement>("listener-mcp-port");
  if (document.activeElement !== mcpPort) mcpPort.value = String(mcpServer.port);
  element("listener-mcp-status").textContent = formatListenerStatus(mcpServer);
  element<HTMLButtonElement>("listener-mcp-clear").disabled = !mcpServer.hasToken;

  element<HTMLInputElement>("listener-a2a-enabled").checked = a2a.enabled;
  element<HTMLInputElement>("listener-a2a-lan").checked = Boolean(a2a.lanOptIn);
  const a2aHost = element<HTMLInputElement>("listener-a2a-host");
  if (document.activeElement !== a2aHost) a2aHost.value = a2a.host;
  const a2aPort = element<HTMLInputElement>("listener-a2a-port");
  if (document.activeElement !== a2aPort) a2aPort.value = String(a2a.port);
  element("listener-a2a-status").textContent = formatListenerStatus(a2a);
  element<HTMLButtonElement>("listener-a2a-clear").disabled = !a2a.hasToken;

  element<HTMLInputElement>("listener-wyoming-enabled").checked = wyoming.enabled;
  element<HTMLInputElement>("listener-wyoming-lan").checked = Boolean(wyoming.lanOptIn);
  const wyomingHost = element<HTMLInputElement>("listener-wyoming-host");
  if (document.activeElement !== wyomingHost) wyomingHost.value = wyoming.host;
  const wyomingPort = element<HTMLInputElement>("listener-wyoming-port");
  if (document.activeElement !== wyomingPort) wyomingPort.value = String(wyoming.port);
  element("listener-wyoming-status").textContent = formatListenerStatus(wyoming);
  element<HTMLButtonElement>("listener-wyoming-clear").disabled = !wyoming.hasToken;
}

function parsePort(raw: string): number | null {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}

export function wireListeners(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLButtonElement>("listener-token-once-dismiss").addEventListener("click", () => {
    updateOneTimeTokenBanner("", null);
  });

  const wireTokenButtons = (
    target: ListenerTargetId,
    label: string,
    genId: string,
    clearId: string,
  ): void => {
    element<HTMLButtonElement>(genId).addEventListener("click", () => {
      void bridge
        .generateListenerToken(target)
        .then((res) => {
          if (!res.ok) {
            stamp(res.error, true);
            return;
          }
          updateOneTimeTokenBanner(label, res.token);
          onView(res.view);
          stamp("Token generated");
        })
        .catch(() => stamp("Failed to generate token", true));
    });
    element<HTMLButtonElement>(clearId).addEventListener("click", () => {
      void bridge
        .clearListenerToken(target)
        .then((fresh) => {
          updateOneTimeTokenBanner("", null);
          onView(fresh);
          stamp("Token cleared and listener disabled");
        })
        .catch(() => stamp("Failed to clear token", true));
    });
  };

  wireTokenButtons("localApi", "Local API", "listener-localapi-gen", "listener-localapi-clear");
  wireTokenButtons("mcpServer", "MCP Server", "listener-mcp-gen", "listener-mcp-clear");
  wireTokenButtons("a2a", "A2A", "listener-a2a-gen", "listener-a2a-clear");
  wireTokenButtons("wyoming", "Wyoming", "listener-wyoming-gen", "listener-wyoming-clear");

  element<HTMLInputElement>("listener-localapi-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { localApi: { enabled } } });
  });
  element<HTMLInputElement>("listener-localapi-host").addEventListener("change", (ev) => {
    const host = (ev.currentTarget as HTMLInputElement).value.trim();
    void save({ listeners: { localApi: { host } } });
  });
  element<HTMLInputElement>("listener-localapi-port").addEventListener("change", (ev) => {
    const port = parsePort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Port must be an integer between 0 and 65535.", true);
      void bridge.load().then(onView);
      return;
    }
    void save({ listeners: { localApi: { port } } });
  });

  element<HTMLInputElement>("listener-mcp-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { mcpServer: { enabled } } });
  });
  element<HTMLInputElement>("listener-mcp-host").addEventListener("change", (ev) => {
    const host = (ev.currentTarget as HTMLInputElement).value.trim();
    void save({ listeners: { mcpServer: { host } } });
  });
  element<HTMLInputElement>("listener-mcp-port").addEventListener("change", (ev) => {
    const port = parsePort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Port must be an integer between 0 and 65535.", true);
      void bridge.load().then(onView);
      return;
    }
    void save({ listeners: { mcpServer: { port } } });
  });

  element<HTMLInputElement>("listener-a2a-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { a2a: { enabled } } });
  });
  element<HTMLInputElement>("listener-a2a-lan").addEventListener("change", (ev) => {
    const lanOptIn = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { a2a: { lanOptIn } } });
  });
  element<HTMLInputElement>("listener-a2a-host").addEventListener("change", (ev) => {
    const host = (ev.currentTarget as HTMLInputElement).value.trim();
    void save({ listeners: { a2a: { host } } });
  });
  element<HTMLInputElement>("listener-a2a-port").addEventListener("change", (ev) => {
    const port = parsePort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Port must be an integer between 0 and 65535.", true);
      void bridge.load().then(onView);
      return;
    }
    void save({ listeners: { a2a: { port } } });
  });

  element<HTMLInputElement>("listener-wyoming-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { wyoming: { enabled } } });
  });
  element<HTMLInputElement>("listener-wyoming-lan").addEventListener("change", (ev) => {
    const lanOptIn = (ev.currentTarget as HTMLInputElement).checked;
    void save({ listeners: { wyoming: { lanOptIn } } });
  });
  element<HTMLInputElement>("listener-wyoming-host").addEventListener("change", (ev) => {
    const host = (ev.currentTarget as HTMLInputElement).value.trim();
    void save({ listeners: { wyoming: { host } } });
  });
  element<HTMLInputElement>("listener-wyoming-port").addEventListener("change", (ev) => {
    const port = parsePort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Port must be an integer between 0 and 65535.", true);
      void bridge.load().then(onView);
      return;
    }
    void save({ listeners: { wyoming: { port } } });
  });
}
