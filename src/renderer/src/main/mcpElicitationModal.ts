import type { ValidatedFormField } from "../../../core/mcpElicitation.ts";
import type { AichanBridge } from "../../../shared/ipc.ts";
import type {
  McpElicitationDecisionPayload,
  McpElicitationPendingPrompt,
} from "../../../shared/v6MountedIpc.ts";
import { keepTabIn } from "./giveFocus.ts";

/**
 * Interactive Electron Stage/Main window modal for MCP `2026-07-28` Form & URL Elicitation
 * (`src/renderer/src/main/mcpElicitationModal.ts`).
 *
 * Security & Accessibility Invariants:
 * 1. Built strictly via `document.createElement` / `textContent` (zero raw HTML string sinks).
 * 2. Displays requesting MCP server name + verified non-spoofable origin/URL banner.
 * 3. Renders schema-driven typed inputs (`string`, `number`, `integer`, `boolean`, `enum`)
 *    with strict client-side schema validation (matched on main-side before resolving).
 * 4. Fails closed on malformed/unsupported schemas (disables Approve, surfaces error, Cancel only).
 * 5. Keyboard-safe submit: pressing `Enter` NEVER auto-confirms high-impact or URL-mode
 *    elicitation requests!
 * 6. Nothing counts in the first moment after a prompt appears, by pointer or key: it comes up by
 *    itself, over what he was about to press.
 * 7. Tab goes round inside it: nothing behind it is reached by a key while it is up.
 */

const CLICK_NEEDED = "This one needs a click on the button. Enter will not auto-confirm it.";

/** As long as her own question waits (PERMISSION_CLICK_GUARD_MS). */
const FIRST_MOMENT_MS = 450;

const ALLOWED_FIELD_TYPES = new Set(["string", "number", "integer", "boolean"]);
const SAFE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export interface McpElicitationModalOptions {
  /** Whether a prompt may come up now; one that may not waits for `showWaiting`. */
  mayShow?: () => boolean;
  /** Told at once when it comes up and when it goes, before the focus moves. */
  onShownOrGone?: () => void;
}

export interface McpElicitationModalHandle {
  showPrompt(prompt: McpElicitationPendingPrompt): void;
  /** What a prompt had to wait for may be gone. */
  showWaiting(): void;
  getActivePrompt(): McpElicitationPendingPrompt | null;
  dispose(): void;
}

/** Fail-closed client validation of incoming elicitation prompt payload structure. */
export function validateIncomingElicitationPrompt(
  prompt: unknown,
): { ok: true; prompt: McpElicitationPendingPrompt } | { ok: false; reason: string } {
  if (typeof prompt !== "object" || prompt === null || Array.isArray(prompt)) {
    return { ok: false, reason: "Malformed elicitation payload: expected an object." };
  }
  const p = prompt as Partial<McpElicitationPendingPrompt>;
  if (typeof p.requestId !== "string" || !p.requestId.trim()) {
    return { ok: false, reason: "Malformed elicitation payload: missing requestId." };
  }
  if (typeof p.serverId !== "string" || !p.serverId.trim()) {
    return { ok: false, reason: "Malformed elicitation payload: missing serverId." };
  }
  if (typeof p.message !== "string" || !p.message.trim()) {
    return { ok: false, reason: "Malformed elicitation payload: missing prompt message." };
  }
  if (p.mode !== "form" && p.mode !== "url") {
    return { ok: false, reason: `Unsupported elicitation mode "${String(p.mode)}".` };
  }

  if (p.mode === "url") {
    if (
      !p.banner ||
      typeof p.banner.targetOrigin !== "string" ||
      !p.banner.targetOrigin.startsWith("https://") ||
      typeof p.banner.targetUrl !== "string" ||
      !p.banner.targetUrl.startsWith("https://")
    ) {
      return {
        ok: false,
        reason: "Rejected URL elicitation: verified https:// origin banner is missing or invalid.",
      };
    }
    return { ok: true, prompt: p as McpElicitationPendingPrompt };
  }

  if (!Array.isArray(p.fields) || p.fields.length === 0 || p.fields.length > 24) {
    return {
      ok: false,
      reason: "Rejected form elicitation: schema must declare 1..24 flat primitive fields.",
    };
  }
  for (const field of p.fields) {
    if (typeof field !== "object" || field === null || Array.isArray(field)) {
      return { ok: false, reason: "Rejected malformed form field schema entry." };
    }
    if (typeof field.key !== "string" || !SAFE_KEY_RE.test(field.key)) {
      return { ok: false, reason: `Rejected unsafe form field key "${String(field.key)}".` };
    }
    if (!ALLOWED_FIELD_TYPES.has(field.type)) {
      return {
        ok: false,
        reason: `Rejected unsupported nested/non-primitive field type "${String(field.type)}" for "${field.key}".`,
      };
    }
    if (field.enumValues !== undefined && (!Array.isArray(field.enumValues) || field.enumValues.length === 0)) {
      return { ok: false, reason: `Rejected malformed enum schema for "${field.key}".` };
    }
  }
  return { ok: true, prompt: p as McpElicitationPendingPrompt };
}

/** Client-side schema validator for user-entered form inputs before sending over IPC. */
export function validateClientFormInputs(
  fields: readonly ValidatedFormField[],
  controls: ReadonlyMap<string, HTMLInputElement | HTMLSelectElement>,
): { ok: true; content: Record<string, string | number | boolean> } | { ok: false; reason: string } {
  const content: Record<string, string | number | boolean> = {};
  for (const field of fields) {
    const ctrl = controls.get(field.key);
    if (!ctrl) {
      if (field.required) return { ok: false, reason: `"${field.title ?? field.key}" is still missing.` };
      continue;
    }

    if (field.type === "boolean") {
      if (ctrl.tagName === "SELECT") {
        if (!ctrl.value) {
          if (field.required) return { ok: false, reason: `Please choose something for "${field.title ?? field.key}".` };
          continue;
        }
        content[field.key] = ctrl.value === "true";
      } else {
        content[field.key] = (ctrl as HTMLInputElement).checked;
      }
      continue;
    }

    const rawVal = ctrl.value;
    if (rawVal.trim() === "") {
      if (field.required) {
        return { ok: false, reason: `"${field.title ?? field.key}" is still missing.` };
      }
      continue;
    }

    if (field.type === "number" || field.type === "integer") {
      const parsed = Number(rawVal);
      if (!Number.isFinite(parsed)) {
        return { ok: false, reason: `"${field.title ?? field.key}" must be a number.` };
      }
      if (field.type === "integer" && !Number.isInteger(parsed)) {
        return { ok: false, reason: `"${field.title ?? field.key}" must be a whole number.` };
      }
      if (field.minimum !== undefined && parsed < field.minimum) {
        return { ok: false, reason: `"${field.title ?? field.key}" must be ${field.minimum} or more.` };
      }
      if (field.maximum !== undefined && parsed > field.maximum) {
        return { ok: false, reason: `"${field.title ?? field.key}" must be ${field.maximum} or less.` };
      }
      if (field.enumValues && !field.enumValues.includes(parsed)) {
        return { ok: false, reason: `"${field.title ?? field.key}" must be one of the choices.` };
      }
      content[field.key] = parsed;
      continue;
    }

    // String field
    if (field.minLength !== undefined && rawVal.length < field.minLength) {
      return {
        ok: false,
        reason: `"${field.title ?? field.key}" is too short: ${field.minLength} characters or more.`,
      };
    }
    if (rawVal.length > field.maxLength) {
      return {
        ok: false,
        reason: `"${field.title ?? field.key}" is too long: ${field.maxLength} characters at most.`,
      };
    }
    if (field.enumValues && !field.enumValues.includes(rawVal)) {
      return { ok: false, reason: `"${field.title ?? field.key}" must be one of the choices.` };
    }
    content[field.key] = rawVal;
  }

  return { ok: true, content };
}

/**
 * Mounts the interactive MCP Elicitation modal inside `#mcp-elicitation-modal` on the
 * Stage/Main window and subscribes to `bridge.mcpElicitation`.
 */
export function mountMcpElicitationModal(
  bridge: Pick<AichanBridge, "mcpElicitation">,
  doc: Document = document,
  options: McpElicitationModalOptions = {},
): McpElicitationModalHandle | null {
  const host = doc.getElementById("mcp-elicitation-modal");
  const api = bridge.mcpElicitation;
  if (!host || !api) return null;
  const mayShow = options.mayShow ?? ((): boolean => true);
  /** Her own plates stand at its top while it is up (frontOfWindow.ts), so this part stays. */
  const plates = [...host.querySelectorAll(".front-plates")];

  const queue: McpElicitationPendingPrompt[] = [];
  let activePrompt: McpElicitationPendingPrompt | null = null;
  let activeMalformedId: string | null = null;
  let controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  let sensitiveConsentBox: HTMLInputElement | null = null;
  let errorEl: HTMLElement | null = null;
  let approveBtn: HTMLButtonElement | null = null;
  let submitting = false;
  let shownAt = 0;
  let pointerDownAt: number | null = null;
  /** What had the focus before the first prompt came up. */
  let focusBefore: Element | null = null;

  /** Measures the first moment again: something new is on show. */
  const justAppeared = (): void => {
    shownAt = performance.now();
    pointerDownAt = null;
  };

  /** Whether he can have meant this prompt. A pointer must also have gone down on it since. */
  const isMeant = (click?: MouseEvent): boolean => {
    const ready = shownAt + FIRST_MOMENT_MS;
    if (performance.now() < ready) return false;
    if (click === undefined || click.detail === 0) return true;
    return pointerDownAt !== null && pointerDownAt >= ready;
  };

  const onPointerDown = (): void => {
    pointerDownAt = performance.now();
  };
  /** A key held down since before this prompt answers nothing either. */
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      const typing = event.key === " " && (event.target as Element | null)?.tagName === "INPUT";
      if (!typing) event.preventDefault();
    }
  };
  /** One press answers one thing: while this lies on top, Escape is for it, wherever the focus is. */
  const onEscape = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || host.hidden) return;
    // While text is being composed it closes the list of candidates.
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && isMeant()) sayNotNow();
  };
  const onTab = (event: KeyboardEvent): void => keepTabIn(host, event);
  host.addEventListener("pointerdown", onPointerDown, true);
  host.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("keydown", onEscape, true);
  doc.addEventListener("keydown", onTab, true);
  doc.addEventListener("visibilitychange", justAppeared);

  const showCard = (card: HTMLElement): void => {
    if (host.hidden) focusBefore = doc.activeElement;
    host.replaceChildren(...plates, card);
    host.hidden = false;
    justAppeared();
    options.onShownOrGone?.();
  };

  const hideModal = (): void => {
    const hadFocus = host.contains(doc.activeElement) || doc.activeElement === doc.body;
    activePrompt = null;
    activeMalformedId = null;
    controls = new Map();
    sensitiveConsentBox = null;
    errorEl = null;
    approveBtn = null;
    submitting = false;
    host.hidden = true;
    host.replaceChildren(...plates);
    options.onShownOrGone?.();
    if (hadFocus && focusBefore?.isConnected) (focusBefore as HTMLElement).focus?.();
    focusBefore = null;
  };

  const advanceQueue = (): void => {
    const next = mayShow() ? queue.shift() : undefined;
    if (next) {
      renderPrompt(next);
    } else {
      hideModal();
    }
  };

  const setError = (msg: string): void => {
    if (!errorEl) return;
    errorEl.textContent = msg;
    errorEl.hidden = msg.length === 0;
  };

  const sendDecision = async (payload: McpElicitationDecisionPayload): Promise<void> => {
    if (submitting) return;
    submitting = true;
    if (approveBtn) approveBtn.disabled = true;
    setError("");
    try {
      const res = await api.respond(payload);
      if (!res.ok) {
        setError(res.error ?? "Your answer was not taken. Try again, or don't answer.");
        submitting = false;
        if (approveBtn && activePrompt) approveBtn.disabled = false;
        return;
      }
      // Main broadcasts `mcpElicitation:resolved` before respond() settles, so
      // onResolved may already have advanced past this prompt. Only advance if
      // the prompt we answered is still the active one; otherwise a queued
      // prompt would be skipped unanswered and time out to cancel.
      if (activePrompt?.requestId === payload.requestId) {
        advanceQueue();
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : "Your answer could not be sent.");
      submitting = false;
      if (approveBtn && activePrompt) approveBtn.disabled = false;
    }
  };

  const isHighImpactPrompt = (prompt: McpElicitationPendingPrompt): boolean =>
    prompt.highImpact === true ||
    prompt.mode === "url" ||
    prompt.stepUpRequired === true ||
    (prompt.sensitiveFields?.length ?? 0) > 0;

  /** "Not now", or "Close" for one that can't be shown. */
  const sayNotNow = (): void => {
    if (activePrompt) {
      void sendDecision({ requestId: activePrompt.requestId, action: "cancel" });
      return;
    }
    if (activeMalformedId && activeMalformedId !== "malformed") {
      void api.respond({ requestId: activeMalformedId, action: "cancel" }).catch(() => undefined);
    }
    advanceQueue();
  };

  const handleApproveClick = (): void => {
    if (!activePrompt || submitting) return;
    if (activePrompt.mode === "url") {
      void sendDecision({ requestId: activePrompt.requestId, action: "accept" });
      return;
    }
    const fields = activePrompt.fields ?? [];
    const check = validateClientFormInputs(fields, controls);
    if (!check.ok) {
      setError(check.reason);
      return;
    }
    const hasSensitive = (activePrompt.sensitiveFields?.length ?? 0) > 0;
    if (hasSensitive && sensitiveConsentBox?.checked !== true) {
      setError("Tick the box first: this would send something private.");
      return;
    }
    void sendDecision({
      requestId: activePrompt.requestId,
      action: "accept",
      content: check.content,
      ...(hasSensitive ? { explicitSensitiveConsent: true } : {}),
    });
  };

  const renderMalformedRejection = (rawPrompt: unknown, reason: string): void => {
    activePrompt = null;
    const rawId =
      typeof rawPrompt === "object" &&
      rawPrompt !== null &&
      typeof (rawPrompt as Record<string, unknown>)["requestId"] === "string"
        ? String((rawPrompt as Record<string, unknown>)["requestId"])
        : "malformed";
    activeMalformedId = rawId;
    controls = new Map();
    sensitiveConsentBox = null;
    submitting = false;

    const card = doc.createElement("div");
    card.className = "mcp-elicit-card mcp-elicit-malformed";

    const heading = doc.createElement("h2");
    heading.id = "mcp-elicit-title";
    heading.className = "mcp-elicit-title";
    heading.textContent = "A connected app asked something I can't show you";

    const err = doc.createElement("p");
    err.id = "mcp-elicit-error";
    err.className = "mcp-elicit-error";
    err.setAttribute("role", "alert");
    err.textContent = reason;
    errorEl = err;

    const actions = doc.createElement("div");
    actions.className = "mcp-elicit-actions";

    const disabledApprove = doc.createElement("button");
    disabledApprove.id = "mcp-elicit-approve";
    disabledApprove.type = "button";
    disabledApprove.className = "button button-primary";
    disabledApprove.textContent = "Send";
    disabledApprove.disabled = true;
    approveBtn = disabledApprove;

    const cancelBtn = doc.createElement("button");
    cancelBtn.id = "mcp-elicit-cancel";
    cancelBtn.type = "button";
    cancelBtn.className = "button";
    cancelBtn.textContent = "Close";
    cancelBtn.addEventListener("click", (event) => {
      if (isMeant(event)) sayNotNow();
    });

    actions.append(cancelBtn, disabledApprove);
    card.append(heading, err, actions);
    showCard(card);
  };

  const renderPrompt = (rawPrompt: McpElicitationPendingPrompt): void => {
    const validated = validateIncomingElicitationPrompt(rawPrompt);
    if (!validated.ok) {
      renderMalformedRejection(rawPrompt, validated.reason);
      return;
    }

    const prompt = validated.prompt;
    activePrompt = prompt;
    activeMalformedId = null;
    controls = new Map();
    sensitiveConsentBox = null;
    submitting = false;
    const highImpact = isHighImpactPrompt(prompt);

    const card = doc.createElement("div");
    card.className = "mcp-elicit-card";
    card.dataset["mode"] = prompt.mode;
    card.dataset["highImpact"] = String(highImpact);
    card.dataset["requestId"] = prompt.requestId;

    const header = doc.createElement("div");
    header.className = "mcp-elicit-head";

    const title = doc.createElement("h2");
    title.id = "mcp-elicit-title";
    title.className = "mcp-elicit-title";
    title.textContent =
      prompt.mode === "url"
        ? `${prompt.serverId} wants to open a page`
        : `${prompt.serverId} has a question`;

    const badge = doc.createElement("span");
    badge.id = "mcp-elicit-origin-badge";
    badge.className = highImpact ? "mcp-elicit-from" : "mcp-elicit-from quiet";
    badge.textContent =
      prompt.mode === "url" && prompt.banner
        ? `${prompt.serverId} → ${prompt.banner.targetOrigin}`
        : `From the connected app ${prompt.serverId}, not from Astra`;
    header.append(badge, title);

    const msgEl = doc.createElement("p");
    msgEl.id = "mcp-elicit-message";
    msgEl.className = "mcp-elicit-message";
    msgEl.textContent = prompt.message;

    const formEl = doc.createElement("form");
    formEl.id = "mcp-elicit-form";
    formEl.className = "mcp-elicit-form";
    formEl.noValidate = true;

    // Keyboard safety: NEVER allow Enter to auto-confirm high-impact or URL-mode requests!
    formEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        // On a button it presses that button.
        if ((ev.target as Element | null)?.closest("button")) return;
        ev.preventDefault();
        if (!highImpact && prompt.mode === "form") {
          if (!ev.repeat && isMeant()) handleApproveClick();
        } else {
          setError(CLICK_NEEDED);
        }
      }
    });
    formEl.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (highImpact || prompt.mode === "url") {
        setError(CLICK_NEEDED);
        return;
      }
      if (isMeant()) handleApproveClick();
    });

    if (prompt.mode === "url" && prompt.banner) {
      const originBox = doc.createElement("div");
      originBox.id = "mcp-elicit-url-banner";
      originBox.className = "mcp-elicit-url-banner";
      const bannerTitle = doc.createElement("strong");
      bannerTitle.textContent = `This opens ${prompt.banner.targetOrigin}`;
      const urlLine = doc.createElement("code");
      urlLine.id = "mcp-elicit-verified-url";
      urlLine.textContent = prompt.banner.targetUrl;
      originBox.append(bannerTitle, urlLine);
      formEl.append(originBox);
    }

    if (highImpact) {
      const guardNote = doc.createElement("p");
      guardNote.id = "mcp-elicit-guard-note";
      guardNote.className = "mcp-elicit-guard-note";
      guardNote.textContent =
        prompt.stepUpReason ??
        "Look at the address first. Only go on if you expected this.";
      formEl.append(guardNote);
    }

    if (prompt.mode === "form" && prompt.fields) {
      for (const field of prompt.fields) {
        const row = doc.createElement("label");
        row.className = "mcp-elicit-field";

        const labelSpan = doc.createElement("span");
        labelSpan.className = "mcp-elicit-field-label";
        labelSpan.textContent = `${field.title ?? field.key}${field.required ? "" : " (optional)"}`;
        row.append(labelSpan);

        let control: HTMLInputElement | HTMLSelectElement;
        if (field.enumValues && field.enumValues.length > 0) {
          const select = doc.createElement("select");
          select.id = `mcp-elicit-input-${field.key}`;
          select.dataset["fieldKey"] = field.key;
          const blank = doc.createElement("option");
          blank.value = "";
          blank.textContent = "Choose…";
          select.append(blank);
          for (const val of field.enumValues) {
            const opt = doc.createElement("option");
            opt.value = String(val);
            opt.textContent = String(val);
            select.append(opt);
          }
          control = select;
        } else if (field.type === "boolean") {
          const cb = doc.createElement("input");
          cb.type = "checkbox";
          cb.id = `mcp-elicit-input-${field.key}`;
          cb.dataset["fieldKey"] = field.key;
          control = cb;
        } else {
          const input = doc.createElement("input");
          input.id = `mcp-elicit-input-${field.key}`;
          input.dataset["fieldKey"] = field.key;
          input.autocomplete = "off";
          if (field.type === "number" || field.type === "integer") {
            input.type = "number";
            input.step = field.type === "integer" ? "1" : "any";
            if (field.minimum !== undefined) input.min = String(field.minimum);
            if (field.maximum !== undefined) input.max = String(field.maximum);
          } else {
            input.type = field.format === "email" ? "email" : field.format === "uri" ? "url" : "text";
            input.maxLength = field.maxLength;
          }
          control = input;
        }
        controls.set(field.key, control);
        row.append(control);

        if (field.description) {
          const desc = doc.createElement("span");
          desc.className = "mcp-elicit-field-desc";
          desc.textContent = field.description;
          row.append(desc);
        }
        formEl.append(row);
      }

      if ((prompt.sensitiveFields?.length ?? 0) > 0) {
        const consentRow = doc.createElement("label");
        consentRow.className = "mcp-elicit-consent";
        const cb = doc.createElement("input");
        cb.type = "checkbox";
        cb.id = "mcp-elicit-sensitive-consent";
        sensitiveConsentBox = cb;
        const sensitiveList = prompt.sensitiveFields ?? [];
        const txt = doc.createElement("span");
        txt.textContent = `Yes, send this to ${prompt.serverId}: ${sensitiveList.join(", ")}. It is private; Astra never fills it in for you.`;
        consentRow.append(cb, txt);
        formEl.append(consentRow);
      }
    }

    const err = doc.createElement("p");
    err.id = "mcp-elicit-error";
    err.className = "mcp-elicit-error";
    err.setAttribute("role", "alert");
    err.hidden = true;
    errorEl = err;

    const actions = doc.createElement("div");
    actions.className = "mcp-elicit-actions";

    const cancelBtn = doc.createElement("button");
    cancelBtn.id = "mcp-elicit-cancel";
    cancelBtn.type = "button";
    cancelBtn.className = "button";
    cancelBtn.textContent = "Not now";
    cancelBtn.addEventListener("click", (event) => {
      if (isMeant(event)) sayNotNow();
    });

    const declineBtn = doc.createElement("button");
    declineBtn.id = "mcp-elicit-decline";
    declineBtn.type = "button";
    declineBtn.className = "button";
    declineBtn.textContent = "Don't answer";
    declineBtn.addEventListener("click", (event) => {
      if (isMeant(event)) void sendDecision({ requestId: prompt.requestId, action: "decline" });
    });

    const appBtn = doc.createElement("button");
    appBtn.id = "mcp-elicit-approve";
    appBtn.type = "button";
    appBtn.className = "button button-primary";
    appBtn.textContent = prompt.mode === "url" ? "Open the page" : "Send";
    appBtn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && (highImpact || prompt.mode === "url")) {
        ev.preventDefault();
        setError(CLICK_NEEDED);
      }
    });
    appBtn.addEventListener("click", (event) => {
      if (isMeant(event)) handleApproveClick();
    });
    approveBtn = appBtn;

    // As on her own question: no on the left, yes on the right.
    actions.append(cancelBtn, declineBtn, appBtn);
    formEl.append(err, actions);
    card.append(header, msgEl, formEl);
    showCard(card);

    // Focus Cancel on high-impact prompts so stray keystrokes can NEVER confirm!
    if (highImpact) {
      cancelBtn.focus();
    } else {
      const firstControl = controls.values().next().value;
      if (firstControl) firstControl.focus();
      else cancelBtn.focus();
    }
  };

  const enqueuePrompt = (prompt: McpElicitationPendingPrompt): void => {
    if (activePrompt?.requestId === prompt.requestId) return;
    if (queue.some((q) => q.requestId === prompt.requestId)) return;
    if (activePrompt || activeMalformedId || !mayShow()) {
      queue.push(prompt);
    } else {
      renderPrompt(prompt);
    }
  };

  const unsubPrompt = api.onPrompt((prompt) => {
    enqueuePrompt(prompt);
  });

  const unsubResolved = api.onResolved((ev) => {
    if (activePrompt?.requestId === ev.requestId) {
      advanceQueue();
      return;
    }
    const idx = queue.findIndex((q) => q.requestId === ev.requestId);
    if (idx >= 0) queue.splice(idx, 1);
  });

  // Hydrate any prompts queued before the renderer finished mounting
  void api
    .pending()
    .then((items) => {
      for (const item of items) enqueuePrompt(item);
    })
    .catch(() => undefined);

  return {
    showPrompt: enqueuePrompt,
    showWaiting: () => {
      if (activePrompt || activeMalformedId || queue.length === 0 || !mayShow()) return;
      advanceQueue();
    },
    getActivePrompt: () => activePrompt,
    dispose: () => {
      unsubPrompt();
      unsubResolved();
      host.removeEventListener("pointerdown", onPointerDown, true);
      host.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("keydown", onEscape, true);
      doc.removeEventListener("keydown", onTab, true);
      doc.removeEventListener("visibilitychange", justAppeared);
      queue.length = 0;
      hideModal();
    },
  };
}
