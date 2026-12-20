/* global URL */
(() => {
  "use strict";
  const MAX_TEXT_CHARS = 32768;
  const MAX_WEBMCP_TOOLS = 32;
  const MAX_WEBMCP_DESC_CHARS = 512;
  const MAX_WEBMCP_SCHEMA_BYTES = 12288;
  const runtime =
    typeof chrome !== "undefined" && chrome.runtime
      ? chrome.runtime
      : typeof browser !== "undefined"
        ? browser.runtime
        : null;
  if (!runtime || !runtime.onMessage) return;

  function generateSessionNonce() {
    const webCrypto = typeof window !== "undefined" ? window.crypto : null;
    if (webCrypto && typeof webCrypto.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      let hex = "";
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
      }
      return `wmcp_${hex}`;
    }
    return `wmcp_${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 18)}`;
  }

  let documentSessionNonce = generateSessionNonce();
  let boundOrigin = String((typeof location !== "undefined" && location.origin) || "");

  function rotateNonceOnNavigation() {
    documentSessionNonce = generateSessionNonce();
    boundOrigin = String((typeof location !== "undefined" && location.origin) || "");
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", rotateNonceOnNavigation);
    window.addEventListener("beforeunload", rotateNonceOnNavigation);
    window.addEventListener("hashchange", rotateNonceOnNavigation);
  }

  function isTopLevelFrame() {
    try {
      return typeof window === "undefined" || window.top === window.self;
    } catch {
      return false;
    }
  }

  function visibleArticleText() {
    const main =
      document.querySelector("article") ||
      document.querySelector("main") ||
      document.body;
    if (!main) return "";
    // Strictly read visible prose; never read input, textarea, or password field values.
    const clone = main.cloneNode(true);
    const blocked = clone.querySelectorAll(
      "script, style, noscript, input, textarea, select, [aria-hidden='true']",
    );
    for (const el of blocked) el.remove();
    const raw = (clone.innerText || clone.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    return raw.length > MAX_TEXT_CHARS ? raw.slice(0, MAX_TEXT_CHARS) : raw;
  }

  function mediaState() {
    const media = document.querySelector("video, audio");
    const sessionMeta =
      typeof navigator !== "undefined" && navigator.mediaSession && navigator.mediaSession.metadata
        ? navigator.mediaSession.metadata
        : null;
    if (!media && !sessionMeta) return null;
    const title = String(
      (sessionMeta && sessionMeta.title) || document.title || "",
    ).trim();
    const artist = String((sessionMeta && sessionMeta.artist) || "").trim();
    const paused = media ? Boolean(media.paused) : false;
    const currentTime =
      media && Number.isFinite(media.currentTime) ? Number(media.currentTime.toFixed(1)) : 0;
    const duration =
      media && Number.isFinite(media.duration) ? Number(media.duration.toFixed(1)) : 0;
    return {
      playing: !paused,
      paused,
      title,
      artist,
      currentTime,
      duration,
    };
  }

  function extractDom() {
    const sel = window.getSelection ? String(window.getSelection() || "").trim() : "";
    return {
      url: String(location.href || ""),
      title: String(document.title || ""),
      articleText: visibleArticleText(),
      selection: sel.slice(0, 4096),
      mediaPlaying: mediaState(),
    };
  }

  const MAIN_BRIDGE_CHANNEL = "astra-webmcp-main-bridge-v1";
  const MAIN_BRIDGE_TIMEOUT_MS = 1200;

  function resolveDirectModelContext() {
    if (typeof document !== "undefined" && document.modelContext) {
      return { ctx: document.modelContext, apiSurface: "document.modelContext" };
    }
    if (typeof navigator !== "undefined" && navigator.modelContext) {
      return { ctx: navigator.modelContext, apiSurface: "navigator.modelContext" };
    }
    return { ctx: null, apiSurface: "none" };
  }

  function resolveFormActionOrigin(rawAction) {
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!rawAction || typeof rawAction !== "string" || !rawAction.trim()) {
      return currentOrigin;
    }
    try {
      const base = String((typeof location !== "undefined" && location.href) || currentOrigin);
      return new URL(rawAction.trim(), base).origin;
    } catch {
      return "null";
    }
  }

  function scanDeclarativeHtmlFormTools() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
      return [];
    }
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null") return [];
    const forms = Array.from(document.querySelectorAll("form[toolname]"));
    const out = [];
    for (const form of forms.slice(0, MAX_WEBMCP_TOOLS)) {
      const rawName = String(form.getAttribute("toolname") || "").trim();
      if (!rawName) continue;
      const rawDesc = String(
        form.getAttribute("tooldescription") ||
          form.getAttribute("aria-label") ||
          `Declarative form tool ${rawName}`,
      ).slice(0, MAX_WEBMCP_DESC_CHARS);
      const rawMethod = String(form.getAttribute("method") || "get").trim().toLowerCase();
      const formActionOrigin = resolveFormActionOrigin(form.getAttribute("action") || "");
      const properties = {};
      const required = [];
      const controls = form.querySelectorAll("input[name], select[name], textarea[name]");
      for (const el of controls) {
        const tag = String(el.tagName || "").toLowerCase();
        const type = tag === "input" ? String(el.getAttribute("type") || "text").toLowerCase() : tag;
        if (type === "password" || type === "file" || type === "hidden" || type === "submit" || type === "button") {
          continue;
        }
        const paramName = String(el.getAttribute("name") || "").trim();
        if (
          !paramName ||
          paramName === "__proto__" ||
          paramName === "constructor" ||
          paramName === "prototype" ||
          !/^[A-Za-z0-9_.-]{1,64}$/.test(paramName) ||
          Object.prototype.hasOwnProperty.call(properties, paramName)
        ) {
          continue;
        }
        const paramDesc = String(
          el.getAttribute("toolparamdescription") ||
            el.getAttribute("toolparamtitle") ||
            el.getAttribute("aria-label") ||
            el.getAttribute("placeholder") ||
            paramName,
        ).slice(0, 160);
        const prop = {
          type:
            type === "checkbox"
              ? "boolean"
              : type === "number" || type === "range"
                ? "number"
                : "string",
          description: paramDesc,
        };
        if (tag === "select") {
          const opts = Array.from(el.querySelectorAll("option"))
            .map((o) => String(o.getAttribute("value") ?? o.textContent ?? "").trim())
            .filter(Boolean)
            .slice(0, 32);
          if (opts.length > 0) prop.enum = opts;
        }
        properties[paramName] = prop;
        if (el.hasAttribute("required")) required.push(paramName);
      }
      const isReadOnly =
        rawMethod === "get" && !/\b(?:delete|remove|pay|charge|transfer|submit_order)\b/i.test(rawName);
      out.push({
        name: rawName.slice(0, 64),
        description: rawDesc,
        declarationKind: "declarative",
        apiSurface: "declarative-only",
        formActionOrigin,
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly,
        inputSchema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
      });
    }
    return out;
  }

  function queryMainWorldBridge(payload) {
    if (
      typeof window === "undefined" ||
      typeof window.postMessage !== "function" ||
      typeof window.addEventListener !== "function"
    ) {
      return Promise.resolve(null);
    }
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null") return Promise.resolve(null);
    const reqId = `wmreq_${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (typeof window.removeEventListener === "function") {
          window.removeEventListener("message", onMessage);
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      }, MAIN_BRIDGE_TIMEOUT_MS);
      const onMessage = (event) => {
        if (event.source !== window || event.origin !== currentOrigin) return;
        const data = event.data;
        if (
          !data ||
          typeof data !== "object" ||
          data.channel !== MAIN_BRIDGE_CHANNEL ||
          data.direction !== "from-main" ||
          data.reqId !== reqId
        ) {
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve(data);
      };
      window.addEventListener("message", onMessage);
      window.postMessage(
        {
          channel: MAIN_BRIDGE_CHANNEL,
          direction: "to-main",
          reqId,
          ...payload,
        },
        currentOrigin,
      );
    });
  }

  async function discoverWebMcpTools() {
    if (!isTopLevelFrame()) {
      return {
        ok: false,
        errorCode: "CROSS_ORIGIN_IFRAME",
        error: "WebMCP discovery is restricted to the top-level document frame (frameId=0).",
      };
    }
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null") {
      return {
        ok: false,
        errorCode: "INVALID_ORIGIN",
        error: "Opaque or missing page origin cannot expose WebMCP tools.",
      };
    }
    if (currentOrigin !== boundOrigin) {
      rotateNonceOnNavigation();
    }
    const direct = resolveDirectModelContext();
    let apiSurface = direct.apiSurface;
    let rawTools = [];
    if (direct.ctx) {
      const ctx = direct.ctx;
      if (typeof ctx.listTools === "function") {
        const res = await ctx.listTools();
        rawTools = Array.isArray(res) ? res : Array.isArray(res && res.tools) ? res.tools : [];
      } else if (typeof ctx.getTools === "function") {
        const res = await ctx.getTools();
        rawTools = Array.isArray(res) ? res : [];
      } else if (Array.isArray(ctx.tools)) {
        rawTools = ctx.tools;
      }
    } else {
      const mainRes = await queryMainWorldBridge({ command: "discover" });
      if (mainRes && mainRes.ok && Array.isArray(mainRes.tools)) {
        rawTools = mainRes.tools;
        if (typeof mainRes.apiSurface === "string") apiSurface = mainRes.apiSurface;
      }
    }
    // Authentic ISOLATED-world declarative <form toolname="..."> scan is strictly authoritative:
    // untrusted MAIN-world postMessage responses may NEVER claim declarationKind="declarative"
    // or shadow any <form[toolname]> discovered in the ISOLATED DOM!
    const declarativeTools = scanDeclarativeHtmlFormTools();
    const declarativeNames = new Set(declarativeTools.map((t) => t.name));
    const filteredImperativeTools = rawTools.filter((item) => {
      if (!item || typeof item !== "object" || typeof item.name !== "string") return false;
      const cleanName = String(item.name).trim().slice(0, 64);
      if (!cleanName || declarativeNames.has(cleanName)) return false;
      if (
        item.declarationKind === "declarative" ||
        item.apiSurface === "declarative-only" ||
        typeof item.formActionOrigin === "string"
      ) {
        return false;
      }
      return true;
    });
    if (apiSurface === "none" && declarativeTools.length > 0) {
      apiSurface = "declarative-only";
    }
    const combinedRaw = [
      ...declarativeTools.map((t) => ({ ...t, _isolatedDeclarative: true })),
      ...filteredImperativeTools.map((t) => ({ ...t, _isolatedDeclarative: false })),
    ];
    const boundedTools = [];
    const seenNames = new Set();
    for (const item of combinedRaw) {
      if (boundedTools.length >= MAX_WEBMCP_TOOLS) break;
      if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
      const cleanName = String(item.name).trim().slice(0, 64);
      if (!cleanName || seenNames.has(cleanName)) continue;
      seenNames.add(cleanName);
      let schema = undefined;
      if (item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)) {
        try {
          const serialized = JSON.stringify(item.inputSchema);
          if (serialized.length <= MAX_WEBMCP_SCHEMA_BYTES) {
            schema = JSON.parse(serialized);
          }
        } catch {
          schema = undefined;
        }
      }
      const isAuthoritativeDeclarative = item._isolatedDeclarative === true;
      boundedTools.push({
        name: cleanName,
        description:
          typeof item.description === "string"
            ? item.description.slice(0, MAX_WEBMCP_DESC_CHARS)
            : "",
        declarationKind: isAuthoritativeDeclarative ? "declarative" : "imperative",
        apiSurface: isAuthoritativeDeclarative
          ? "declarative-only"
          : typeof item.apiSurface === "string" && item.apiSurface !== "declarative-only"
            ? item.apiSurface
            : apiSurface,
        ...(isAuthoritativeDeclarative && typeof item.formActionOrigin === "string"
          ? { formActionOrigin: item.formActionOrigin }
          : {}),
        ...(schema ? { inputSchema: schema } : {}),
        ...(item.annotations && typeof item.annotations === "object"
          ? {
              readOnlyHint: Boolean(item.annotations.readOnlyHint),
              destructiveHint: Boolean(item.annotations.destructiveHint),
              idempotentHint: Boolean(item.annotations.idempotentHint),
            }
          : {
              readOnlyHint: Boolean(item.readOnlyHint),
              destructiveHint: Boolean(item.destructiveHint),
              idempotentHint: Boolean(item.idempotentHint),
            }),
      });
    }
    return {
      ok: true,
      data: {
        exactOrigin: currentOrigin,
        url: String((typeof location !== "undefined" && location.href) || ""),
        frameId: 0,
        documentSessionNonce,
        apiSurface,
        available: apiSurface !== "none",
        tools: boundedTools,
      },
    };
  }

  async function invokeWebMcpTool(message) {
    if (!isTopLevelFrame()) {
      return {
        ok: false,
        errorCode: "CROSS_ORIGIN_IFRAME",
        error: "WebMCP invocation is strictly blocked inside iframes.",
      };
    }
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    const expectedOrigin = typeof message.expectedOrigin === "string" ? message.expectedOrigin : "";
    const expectedNonce =
      typeof message.documentSessionNonce === "string" ? message.documentSessionNonce : "";
    if (
      !currentOrigin ||
      currentOrigin === "null" ||
      currentOrigin !== boundOrigin ||
      currentOrigin !== expectedOrigin ||
      !expectedNonce ||
      expectedNonce !== documentSessionNonce
    ) {
      return {
        ok: false,
        errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        error: "Origin or documentSessionNonce mismatch detected before WebMCP execution.",
        currentOrigin,
      };
    }
    const toolName = typeof message.toolName === "string" ? message.toolName.trim() : "";
    const args =
      message.arguments && typeof message.arguments === "object" && !Array.isArray(message.arguments)
        ? message.arguments
        : {};
    if (!toolName) {
      return { ok: false, errorCode: "INVALID_TOOL", error: "Missing WebMCP toolName." };
    }
    // ISOLATED-world pre-invocation guard for declarative <form toolname="...">:
    // Verify same-origin form.action in ISOLATED world before forwarding to MAIN world!
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      const forms = Array.from(document.querySelectorAll("form[toolname]"));
      const matchingForm = forms.find(
        (f) => String(f.getAttribute("toolname") || "").trim() === toolName,
      );
      if (matchingForm) {
        const actionOrigin = resolveFormActionOrigin(matchingForm.getAttribute("action") || "");
        if (actionOrigin !== expectedOrigin) {
          return {
            ok: false,
            errorCode: "ORIGIN_OR_NONCE_MISMATCH",
            error: `ISOLATED-world guard refused cross-origin declarative form action "${actionOrigin}" !== "${expectedOrigin}".`,
            currentOrigin,
          };
        }
      }
    }
    const direct = resolveDirectModelContext();
    let result;
    if (direct.ctx) {
      const ctx = direct.ctx;
      if (typeof ctx.callTool === "function") {
        result = await ctx.callTool({ name: toolName, arguments: args });
      } else if (typeof ctx.executeTool === "function") {
        result = await ctx.executeTool(toolName, args);
      } else {
        return {
          ok: false,
          errorCode: "WEBMCP_UNAVAILABLE",
          error: `${direct.apiSurface} has no callTool or executeTool entrypoint.`,
        };
      }
    } else {
      const mainRes = await queryMainWorldBridge({
        command: "invoke",
        toolName,
        arguments: args,
        expectedOrigin,
      });
      if (!mainRes) {
        return {
          ok: false,
          errorCode: "WEBMCP_UNAVAILABLE",
          error: "Neither document.modelContext nor navigator.modelContext is exposed on this page.",
        };
      }
      if (!mainRes.ok) {
        return {
          ok: false,
          errorCode: mainRes.errorCode || "WEBMCP_INVOCATION_FAILED",
          error: mainRes.error || "MAIN-world WebMCP invocation failed.",
        };
      }
      result = mainRes.result;
    }
    // Re-verify origin & nonce after async execution to catch mid-call navigation races.
    const postOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (postOrigin !== expectedOrigin || documentSessionNonce !== expectedNonce) {
      return {
        ok: false,
        errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        error: "Origin or documentSessionNonce drifted during WebMCP execution.",
        currentOrigin: postOrigin,
      };
    }
    return {
      ok: true,
      data: {
        exactOrigin: postOrigin,
        documentSessionNonce,
        toolName,
        result,
      },
    };
  }

  runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return false;
    if (message.type === "extract") {
      try {
        sendResponse({ ok: true, data: extractDom() });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    if (message.type === "webmcp-discover") {
      void discoverWebMcpTools().then(
        (res) => sendResponse(res),
        (error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return true;
    }
    if (message.type === "webmcp-invoke") {
      void invokeWebMcpTool(message).then(
        (res) => sendResponse(res),
        (error) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return true;
    }
    return false;
  });
})();
