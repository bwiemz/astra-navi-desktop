(() => {
  "use strict";
  const HOST_NAME = "app.astranavi.dom_bridge";
  const ALLOWED_ACTIONS = new Set(["ping", "read-page", "webmcp-discover", "webmcp-invoke"]);
  const api = typeof browser !== "undefined" ? browser : chrome;

  let port = null;
  let reconnectTimer = null;

  function extractExactOrigin(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    const match = /^(https?:\/\/[^/?#\s@]+)/i.exec(rawUrl.trim());
    if (!match || !match[1]) return "";
    const raw = match[1];
    const schemeEnd = raw.indexOf("://");
    const scheme = raw.slice(0, schemeEnd).toLowerCase();
    const authority = raw.slice(schemeEnd + 3).toLowerCase();
    if (!authority) return "";
    if (scheme === "https" && authority.endsWith(":443")) {
      return `https://${authority.slice(0, -4)}`;
    }
    if (scheme === "http" && authority.endsWith(":80")) {
      return `http://${authority.slice(0, -3)}`;
    }
    return `${scheme}://${authority}`;
  }

  function connect() {
    if (port) return port;
    try {
      port = api.runtime.connectNative(HOST_NAME);
      port.onMessage.addListener((message) => {
        void handleHostRequest(message);
      });
      port.onDisconnect.addListener(() => {
        port = null;
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 3000);
        }
      });
    } catch {
      port = null;
    }
    return port;
  }

  function reply(id, ok, payload, extra) {
    const target = connect();
    if (!target) return;
    target.postMessage(
      ok
        ? { id, ok: true, data: payload }
        : { id, ok: false, error: payload, ...(extra && typeof extra === "object" ? extra : {}) },
    );
  }

  async function queryActiveTab() {
    const tabs = await new Promise((resolve) => {
      api.tabs.query({ active: true, currentWindow: true }, (found) => {
        resolve(Array.isArray(found) ? found : []);
      });
    });
    const tab = tabs[0];
    if (!tab || typeof tab.id !== "number") {
      throw new Error("No active browser tab available.");
    }
    return tab;
  }

  async function extractTabDom(tabId) {
    return new Promise((resolve, reject) => {
      api.tabs.sendMessage(tabId, { type: "extract" }, (res) => {
        const runtimeErr = api.runtime.lastError;
        if (runtimeErr) {
          reject(new Error(runtimeErr.message || "Content script unavailable."));
          return;
        }
        if (!res || !res.ok) {
          reject(new Error((res && res.error) || "DOM extraction failed."));
          return;
        }
        resolve(res.data);
      });
    });
  }

  async function sendWebMcpMessage(tabId, payload) {
    return new Promise((resolve, reject) => {
      const onResp = (res) => {
        const runtimeErr = api.runtime.lastError;
        if (runtimeErr) {
          reject(new Error(runtimeErr.message || "Content script unavailable."));
          return;
        }
        resolve(res || { ok: false, error: "Empty WebMCP content-script response." });
      };
      // Strictly bind to main frame (frameId: 0) when the tabs API supports frame options.
      if (api.tabs.sendMessage.length >= 4) {
        api.tabs.sendMessage(tabId, payload, { frameId: 0 }, onResp);
      } else {
        api.tabs.sendMessage(tabId, payload, onResp);
      }
    });
  }

  function parseHttpUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      const parsed = new globalThis.URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function urlMatchesRequestedTarget(actualRaw, requestedRaw) {
    const actual = parseHttpUrl(actualRaw);
    const requested = parseHttpUrl(requestedRaw);
    if (!actual || !requested) return false;
    if (actual.origin !== requested.origin) return false;
    const reqPath = requested.pathname || "/";
    if (reqPath === "/") return true;
    if (actual.pathname === reqPath) return true;
    const prefix = reqPath.endsWith("/") ? reqPath : `${reqPath}/`;
    return actual.pathname.startsWith(prefix);
  }

  async function handleHostRequest(message) {
    const id = message && typeof message.id === "string" ? message.id : "";
    const action = message && typeof message.action === "string" ? message.action : "";
    if (!id || !ALLOWED_ACTIONS.has(action)) {
      if (id) reply(id, false, "Unsupported DOM bridge action.");
      return;
    }
    if (action === "ping") {
      reply(id, true, { alive: true, host: HOST_NAME });
      return;
    }
    try {
      const tab = await queryActiveTab();
      if (tab.incognito) {
        reply(id, false, "Private browsing tabs are excluded from local DOM inspection.");
        return;
      }
      const tabUrl = String(tab.url || "");
      const requestedUrl = typeof message.url === "string" ? message.url : "";

      if (action === "read-page") {
        if (!parseHttpUrl(requestedUrl)) {
          reply(id, false, "A valid http/https requested URL is required.");
          return;
        }
        if (tabUrl && !urlMatchesRequestedTarget(tabUrl, requestedUrl)) {
          reply(id, false, "Active tab URL does not match requested allowlisted page.");
          return;
        }
        const data = await extractTabDom(tab.id);
        const extractedUrl = data && typeof data.url === "string" ? data.url : "";
        if (!urlMatchesRequestedTarget(extractedUrl, requestedUrl)) {
          reply(id, false, "Active tab URL does not match requested allowlisted page.");
          return;
        }
        if (tabUrl && extractExactOrigin(extractedUrl) !== extractExactOrigin(tabUrl)) {
          reply(id, false, "Active tab navigated during DOM inspection.");
          return;
        }
        reply(id, true, data);
        return;
      }

      // Hard frameId === 0 & exact-origin check for WebMCP actions.
      const requestedFrameId =
        typeof message.frameId === "number" ? message.frameId : 0;
      if (requestedFrameId !== 0) {
        reply(id, false, "WebMCP actions are strictly restricted to main frame (frameId=0).", {
          errorCode: "CROSS_ORIGIN_IFRAME",
        });
        return;
      }
      if (typeof message.tabId === "number" && message.tabId !== tab.id) {
        reply(id, false, "Requested WebMCP tabId does not match active tab.", {
          errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        });
        return;
      }

      const tabOrigin = extractExactOrigin(tabUrl);
      const expectedOrigin =
        typeof message.expectedOrigin === "string"
          ? extractExactOrigin(message.expectedOrigin)
          : requestedUrl
            ? extractExactOrigin(requestedUrl)
            : "";

      if (!tabOrigin || (expectedOrigin && tabOrigin !== expectedOrigin)) {
        reply(id, false, "Active tab origin does not match requested WebMCP exactOrigin.", {
          errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        });
        return;
      }

      if (action === "webmcp-discover") {
        const res = await sendWebMcpMessage(tab.id, { type: "webmcp-discover" });
        if (!res || !res.ok || !res.data) {
          reply(id, false, (res && res.error) || "WebMCP discovery failed.", {
            ...(res && res.errorCode ? { errorCode: res.errorCode } : {}),
          });
          return;
        }
        const postTab = await queryActiveTab();
        if (postTab.id !== tab.id || extractExactOrigin(String(postTab.url || "")) !== tabOrigin) {
          reply(id, false, "Tab navigated during WebMCP discovery.", {
            errorCode: "ORIGIN_OR_NONCE_MISMATCH",
          });
          return;
        }
        reply(id, true, {
          ...res.data,
          tabId: tab.id,
          frameId: 0,
          exactOrigin: tabOrigin,
          apiSurface:
            typeof res.data.apiSurface === "string" ? res.data.apiSurface : "none",
        });
        return;
      }

      if (action === "webmcp-invoke") {
        const nonce =
          typeof message.documentSessionNonce === "string" ? message.documentSessionNonce : "";
        const toolName = typeof message.toolName === "string" ? message.toolName : "";
        if (!expectedOrigin || !nonce || !toolName) {
          reply(
            id,
            false,
            "webmcp-invoke requires expectedOrigin, documentSessionNonce, and toolName.",
            { errorCode: "ORIGIN_OR_NONCE_MISMATCH" },
          );
          return;
        }
        const res = await sendWebMcpMessage(tab.id, {
          type: "webmcp-invoke",
          expectedOrigin,
          documentSessionNonce: nonce,
          toolName,
          arguments:
            message.arguments &&
            typeof message.arguments === "object" &&
            !Array.isArray(message.arguments)
              ? message.arguments
              : {},
        });
        if (!res || !res.ok) {
          reply(id, false, (res && res.error) || "WebMCP tool invocation failed.", {
            ...(res && res.errorCode ? { errorCode: res.errorCode } : {}),
          });
          return;
        }
        const postTab = await queryActiveTab();
        if (postTab.id !== tab.id || extractExactOrigin(String(postTab.url || "")) !== expectedOrigin) {
          reply(id, false, "Navigation race detected after WebMCP invocation.", {
            errorCode: "ORIGIN_OR_NONCE_MISMATCH",
          });
          return;
        }
        reply(id, true, res.data);
      }
    } catch (error) {
      reply(id, false, error instanceof Error ? error.message : String(error));
    }
  }

  connect();
})();
