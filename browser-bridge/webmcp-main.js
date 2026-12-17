/* global URL, Event, CustomEvent */
(() => {
  "use strict";
  const CHANNEL = "astra-webmcp-main-bridge-v1";
  const MAX_TOOLS = 32;
  const MAX_DESC_CHARS = 512;
  const MAX_SCHEMA_BYTES = 12288;

  if (typeof window === "undefined" || typeof document === "undefined") return;
  try {
    if (window.top !== window.self) return;
  } catch {
    return;
  }

  /**
   * Chrome 150+ WebMCP feature detection:
   * Prefers `document.modelContext` (Chrome 150+ replacement) with graceful fallback to
   * legacy `navigator.modelContext`.
   */
  function resolveModelContext() {
    if (typeof document !== "undefined" && document.modelContext) {
      return { ctx: document.modelContext, apiSurface: "document.modelContext" };
    }
    if (typeof navigator !== "undefined" && navigator.modelContext) {
      return { ctx: navigator.modelContext, apiSurface: "navigator.modelContext" };
    }
    return { ctx: null, apiSurface: "none" };
  }

  function resolveSameOriginUrl(rawAction) {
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

  function discoverDeclarativeFormTools() {
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null") return [];
    const forms = Array.from(document.querySelectorAll("form[toolname]"));
    const out = [];
    for (const form of forms.slice(0, MAX_TOOLS)) {
      const rawName = String(form.getAttribute("toolname") || "").trim();
      if (!rawName) continue;
      const rawDesc = String(
        form.getAttribute("tooldescription") ||
          form.getAttribute("aria-label") ||
          `Declarative form tool ${rawName}`,
      ).slice(0, MAX_DESC_CHARS);
      const rawMethod = String(form.getAttribute("method") || "get").trim().toLowerCase();
      const rawAction = form.getAttribute("action") || "";
      const formActionOrigin = resolveSameOriginUrl(rawAction);
      const properties = {};
      const required = [];
      const fields = form.querySelectorAll("input[name], select[name], textarea[name]");
      for (const el of fields) {
        const tag = String(el.tagName || "").toLowerCase();
        const type = tag === "input" ? String(el.getAttribute("type") || "text").toLowerCase() : tag;
        // Never expose password, file, or hidden secret inputs as WebMCP form parameters.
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
      const isReadOnly = rawMethod === "get" && !/\b(?:delete|remove|pay|charge|transfer|submit_order)\b/i.test(rawName);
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

  function boundDescriptor(item, apiSurface) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") return null;
    let schema = undefined;
    if (item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)) {
      try {
        const serialized = JSON.stringify(item.inputSchema);
        if (serialized.length <= MAX_SCHEMA_BYTES) {
          schema = JSON.parse(serialized);
        }
      } catch {
        schema = undefined;
      }
    }
    return {
      name: String(item.name).slice(0, 64),
      description:
        typeof item.description === "string"
          ? item.description.slice(0, MAX_DESC_CHARS)
          : "",
      declarationKind: item.declarationKind === "declarative" ? "declarative" : "imperative",
      apiSurface: item.apiSurface || apiSurface,
      ...(typeof item.formActionOrigin === "string" ? { formActionOrigin: item.formActionOrigin } : {}),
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
    };
  }

  async function discoverTools() {
    const resolved = resolveModelContext();
    const ctx = resolved.ctx;
    let imperativeRaw = [];
    if (ctx) {
      if (typeof ctx.listTools === "function") {
        const res = await ctx.listTools();
        imperativeRaw = Array.isArray(res) ? res : Array.isArray(res && res.tools) ? res.tools : [];
      } else if (typeof ctx.getTools === "function") {
        const res = await ctx.getTools();
        imperativeRaw = Array.isArray(res) ? res : [];
      } else if (Array.isArray(ctx.tools)) {
        imperativeRaw = ctx.tools;
      }
    }
    const declarativeRaw = discoverDeclarativeFormTools();
    const seen = new Set();
    const merged = [];
    for (const item of imperativeRaw.slice(0, MAX_TOOLS)) {
      const clean = boundDescriptor(item, resolved.apiSurface);
      if (!clean || seen.has(clean.name)) continue;
      seen.add(clean.name);
      merged.push(clean);
    }
    for (const item of declarativeRaw) {
      if (merged.length >= MAX_TOOLS) break;
      const clean = boundDescriptor(item, "declarative-only");
      if (!clean || seen.has(clean.name)) continue;
      seen.add(clean.name);
      merged.push(clean);
    }
    const effectiveSurface =
      resolved.apiSurface !== "none"
        ? resolved.apiSurface
        : declarativeRaw.length > 0
          ? "declarative-only"
          : "none";
    return {
      ok: true,
      available: effectiveSurface !== "none",
      apiSurface: effectiveSurface,
      tools: merged,
    };
  }

  async function invokeDeclarativeForm(toolName, args, expectedOrigin) {
    const forms = Array.from(document.querySelectorAll("form[toolname]"));
    const form = forms.find((f) => String(f.getAttribute("toolname") || "").trim() === toolName);
    if (!form) {
      return {
        ok: false,
        errorCode: "WEBMCP_UNAVAILABLE",
        error: `Declarative WebMCP form "${toolName}" not found on page.`,
      };
    }
    const actionOrigin = resolveSameOriginUrl(form.getAttribute("action") || "");
    if (actionOrigin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        error: `Refused cross-origin declarative WebMCP form action "${actionOrigin}" !== "${expectedOrigin}".`,
      };
    }
    const populated = {};
    const controls = form.querySelectorAll("input[name], select[name], textarea[name]");
    for (const el of controls) {
      const tag = String(el.tagName || "").toLowerCase();
      const type = tag === "input" ? String(el.getAttribute("type") || "text").toLowerCase() : tag;
      if (type === "password" || type === "file" || type === "hidden") continue;
      const name = String(el.getAttribute("name") || "").trim();
      if (!name || !Object.prototype.hasOwnProperty.call(args, name)) continue;
      const val = args[name];
      if (type === "checkbox") {
        el.checked = Boolean(val);
        populated[name] = Boolean(val);
      } else {
        el.value = String(val ?? "");
        populated[name] = String(val ?? "");
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const submitEv = new CustomEvent("webmcp-tool-submit", {
      bubbles: true,
      cancelable: true,
      detail: { toolName, arguments: populated },
    });
    form.dispatchEvent(submitEv);
    return {
      ok: true,
      result: {
        declarativeForm: toolName,
        origin: expectedOrigin,
        populatedFields: populated,
      },
    };
  }

  async function invokeTool(toolName, args, expectedOrigin) {
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null" || currentOrigin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "ORIGIN_OR_NONCE_MISMATCH",
        error: "MAIN-world origin mismatch before WebMCP execution.",
      };
    }
    const resolved = resolveModelContext();
    const ctx = resolved.ctx;
    if (ctx) {
      if (typeof ctx.callTool === "function") {
        const result = await ctx.callTool({ name: toolName, arguments: args });
        return { ok: true, result };
      }
      if (typeof ctx.executeTool === "function") {
        const result = await ctx.executeTool(toolName, args);
        return { ok: true, result };
      }
      if (Array.isArray(ctx.tools)) {
        const match = ctx.tools.find((t) => t && t.name === toolName && typeof t.execute === "function");
        if (match) {
          const result = await match.execute(args);
          return { ok: true, result };
        }
      }
    }
    return invokeDeclarativeForm(toolName, args, expectedOrigin);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const currentOrigin = String((typeof location !== "undefined" && location.origin) || "");
    if (!currentOrigin || currentOrigin === "null" || event.origin !== currentOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.channel !== CHANNEL || msg.direction !== "to-main") {
      return;
    }
    const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
    if (!reqId) return;

    const respond = (payload) => {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: "from-main",
          reqId,
          ...payload,
        },
        currentOrigin,
      );
    };

    if (msg.command === "discover") {
      void discoverTools().then(respond, (error) =>
        respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (msg.command === "invoke") {
      const toolName = typeof msg.toolName === "string" ? msg.toolName.trim() : "";
      const args =
        msg.arguments && typeof msg.arguments === "object" && !Array.isArray(msg.arguments)
          ? msg.arguments
          : {};
      const expectedOrigin =
        typeof msg.expectedOrigin === "string" ? msg.expectedOrigin : currentOrigin;
      void invokeTool(toolName, args, expectedOrigin).then(respond, (error) =>
        respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    }
  });
})();
