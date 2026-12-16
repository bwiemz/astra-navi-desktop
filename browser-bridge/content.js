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

  function getModelContext() {
    if (typeof navigator === "undefined" || !navigator.modelContext) return null;
    return navigator.modelContext;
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
    const ctx = getModelContext();
    let rawTools = [];
    if (ctx) {
      if (typeof ctx.listTools === "function") {
        const res = await ctx.listTools();
        rawTools = Array.isArray(res) ? res : Array.isArray(res && res.tools) ? res.tools : [];
      } else if (typeof ctx.getTools === "function") {
        const res = await ctx.getTools();
        rawTools = Array.isArray(res) ? res : [];
      } else if (Array.isArray(ctx.tools)) {
        rawTools = ctx.tools;
      }
    }
    const boundedTools = [];
    for (const item of rawTools.slice(0, MAX_WEBMCP_TOOLS)) {
      if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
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
      boundedTools.push({
        name: String(item.name).slice(0, 64),
        description:
          typeof item.description === "string"
            ? item.description.slice(0, MAX_WEBMCP_DESC_CHARS)
            : "",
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
        available: ctx !== null,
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
    const ctx = getModelContext();
    if (!ctx) {
      return {
        ok: false,
        errorCode: "WEBMCP_UNAVAILABLE",
        error: "navigator.modelContext is not exposed on this page.",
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
    let result;
    if (typeof ctx.callTool === "function") {
      result = await ctx.callTool({ name: toolName, arguments: args });
    } else if (typeof ctx.executeTool === "function") {
      result = await ctx.executeTool(toolName, args);
    } else {
      return {
        ok: false,
        errorCode: "WEBMCP_UNAVAILABLE",
        error: "navigator.modelContext has no callTool or executeTool entrypoint.",
      };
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
