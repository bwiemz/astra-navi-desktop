import { join } from "node:path";
import {
  Window,
  type Document,
  type HTMLButtonElement,
  type HTMLElement,
  type HTMLFormElement,
  type HTMLInputElement,
  type HTMLSelectElement,
  type KeyboardEvent as HappyKeyboardEvent,
} from "happy-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpElicitationController } from "../src/core/mcpElicitation.ts";
import {
  createMcpElicitationDesktopBroker,
  MCP_ELICITATION_IPC_CHANNELS,
} from "../src/main/mcpElicitationIpc.ts";
import type {
  McpElicitationBridge,
  McpElicitationPendingPrompt,
  McpElicitationResolvedEvent,
} from "../src/shared/v6MountedIpc.ts";

interface McpElicitationModalModule {
  mountMcpElicitationModal(
    bridge: { mcpElicitation?: McpElicitationBridge },
    doc?: Document,
  ): {
    showPrompt(prompt: McpElicitationPendingPrompt): void;
    getActivePrompt(): McpElicitationPendingPrompt | null;
    dispose(): void;
  } | null;
  validateIncomingElicitationPrompt(
    prompt: unknown,
  ): { ok: true; prompt: McpElicitationPendingPrompt } | { ok: false; reason: string };
}

const modalSpecifier = join(process.cwd(), "src/renderer/src/main/mcpElicitationModal.ts");
const { mountMcpElicitationModal, validateIncomingElicitationPrompt } = (await import(
  modalSpecifier
)) as McpElicitationModalModule;

const ACTIONS: Record<string, string> = { approve: "accept", decline: "decline", cancel: "cancel" };
const BANNER = {
  serverId: "calendar",
  targetOrigin: "https://calendar.example",
  targetHost: "calendar.example",
  targetUrl: "https://calendar.example/connect",
  elicitationId: "el-1",
  nonSpoofableHeader: "calendar",
};

let now = 1_000_000;
beforeEach(() => {
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return () => vi.restoreAllMocks();
});

/** Past the first moment, in which a prompt takes no answer. */
function aMomentLater(): void {
  now += 500;
}

function createTestWindowAndBridge() {
  const win = new Window();
  const doc = win.document;
  const host = doc.createElement("div");
  host.id = "mcp-elicitation-modal";
  host.hidden = true;
  doc.body.appendChild(host);

  const promptListeners = new Set<(p: McpElicitationPendingPrompt) => void>();
  const resolvedListeners = new Set<(ev: McpElicitationResolvedEvent) => void>();

  const broker = createMcpElicitationDesktopBroker({
    sendToMainWindow(channel, payload) {
      if (channel === MCP_ELICITATION_IPC_CHANNELS.prompt) {
        for (const fn of promptListeners) fn(payload as McpElicitationPendingPrompt);
      } else if (channel === MCP_ELICITATION_IPC_CHANNELS.resolved) {
        for (const fn of resolvedListeners) fn(payload as McpElicitationResolvedEvent);
      }
    },
  });

  const bridgeApi: McpElicitationBridge = {
    pending: async () => broker.listPending(),
    respond: async (payload) => broker.submitDecision(payload),
    onPrompt: (cb) => {
      promptListeners.add(cb);
      return () => {
        promptListeners.delete(cb);
      };
    },
    onResolved: (cb) => {
      resolvedListeners.add(cb);
      return () => {
        resolvedListeners.delete(cb);
      };
    },
  };

  return { win, doc, host, broker, bridgeApi };
}

describe("MCP 2026-07-28 Elicitation Desktop IPC Broker & Interactive Modal UI", () => {
  it("submits valid typed form values (string, integer, boolean, enum) end-to-end through broker and controller", async () => {
    const { doc, host, broker, bridgeApi } = createTestWindowAndBridge();
    const controller = new McpElicitationController({
      promptCaptain: broker.promptCaptain,
    });
    const modal = mountMcpElicitationModal({ mcpElicitation: bridgeApi }, doc);
    expect(modal).not.toBeNull();

    const pendingRpc = controller.handleElicitationCreate(
      {
        mode: "form",
        message: "Configure release build parameters for calendar-mcp.",
        requestedSchema: {
          type: "object",
          properties: {
            projectName: { type: "string", title: "Project Name", minLength: 2 },
            maxRetries: { type: "integer", title: "Max Retries", minimum: 1, maximum: 5 },
            dryRun: { type: "boolean", title: "Dry Run", default: false },
            region: { type: "string", title: "Region", enum: ["us-east", "eu-west"] },
          },
          required: ["projectName", "maxRetries", "region"],
        },
      },
      { serverId: "calendar-mcp" },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(host.hidden).toBe(false);
    expect(doc.getElementById("mcp-elicit-origin-badge")?.textContent).toContain("calendar-mcp");

    const nameInput = doc.getElementById("mcp-elicit-input-projectName") as HTMLInputElement;
    const retryInput = doc.getElementById("mcp-elicit-input-maxRetries") as HTMLInputElement;
    const dryRunInput = doc.getElementById("mcp-elicit-input-dryRun") as HTMLInputElement;
    const regionSelect = doc.getElementById("mcp-elicit-input-region") as HTMLSelectElement;
    const approveBtn = doc.getElementById("mcp-elicit-approve") as HTMLButtonElement;

    nameInput.value = "astra-v6";
    retryInput.value = "3";
    dryRunInput.checked = true;
    regionSelect.value = "eu-west";

    aMomentLater();
    approveBtn.click();

    const result = await pendingRpc;
    expect(result.ok).toBe(true);
    expect(result.action).toBe("accept");
    expect(result.rpcResponse?.content).toEqual({
      projectName: "astra-v6",
      maxRetries: 3,
      dryRun: true,
      region: "eu-west",
    });
    expect(host.hidden).toBe(true);

    modal?.dispose();
  });

  it("enforces client+main validation and handles Decline cleanly", async () => {
    const { doc, host, broker, bridgeApi } = createTestWindowAndBridge();
    const controller = new McpElicitationController({
      promptCaptain: broker.promptCaptain,
    });
    const modal = mountMcpElicitationModal({ mcpElicitation: bridgeApi }, doc);

    const pendingRpc = controller.handleElicitationCreate(
      {
        mode: "form",
        message: "Provide target count.",
        requestedSchema: {
          type: "object",
          properties: {
            count: { type: "integer", minimum: 10, maximum: 20 },
          },
          required: ["count"],
        },
      },
      { serverId: "ops-mcp" },
    );

    await Promise.resolve();
    const countInput = doc.getElementById("mcp-elicit-input-count") as HTMLInputElement;
    const approveBtn = doc.getElementById("mcp-elicit-approve") as HTMLButtonElement;
    const declineBtn = doc.getElementById("mcp-elicit-decline") as HTMLButtonElement;

    // Invalid out-of-range value is blocked before resolving
    countInput.value = "2";
    aMomentLater();
    approveBtn.click();
    await Promise.resolve();

    const errEl = doc.getElementById("mcp-elicit-error") as HTMLElement | null;
    expect(errEl?.hidden).toBe(false);
    expect(errEl?.textContent).toContain("10");
    expect(broker.listPending()).toHaveLength(1);

    // Main-side broker ALSO rejects invalid content independently if forged directly
    const pendingId = broker.listPending()[0]?.requestId ?? "";
    const forgedRes = broker.submitDecision({
      requestId: pendingId,
      action: "accept",
      content: { count: 999 },
    });
    expect(forgedRes.ok).toBe(false);
    expect(broker.listPending()).toHaveLength(1);

    // Captain clicks Decline -> resolves cleanly
    declineBtn.click();
    const result = await pendingRpc;
    expect(result.ok).toBe(true);
    expect(result.action).toBe("decline");
    expect(host.hidden).toBe(true);

    modal?.dispose();
  });

  it("prevents Enter key from auto-confirming high-impact sensitive forms and URL-mode requests", async () => {
    const { win, doc, host, broker, bridgeApi } = createTestWindowAndBridge();
    const controller = new McpElicitationController({
      promptCaptain: broker.promptCaptain,
      resolveHost: async () => ["140.82.121.4"],
    });
    const modal = mountMcpElicitationModal({ mcpElicitation: bridgeApi }, doc);

    // 1. URL-mode request: always high-impact with verified origin banner
    const urlRpc = controller.handleElicitationCreate(
      {
        mode: "url",
        message: "Authorize OAuth connection to GitHub.",
        elicitationId: "elicit-oauth-1",
        url: "https://github.com/login/oauth/authorize?client_id=test",
      },
      { serverId: "github-mcp" },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(host.hidden).toBe(false);
    expect(doc.getElementById("mcp-elicit-origin-badge")?.textContent).toContain(
      "https://github.com",
    );
    expect(doc.getElementById("mcp-elicit-verified-url")?.textContent).toContain(
      "https://github.com/login/oauth/authorize",
    );

    // Pressing Enter inside the form OR on the Approve button MUST NOT confirm!
    const formEl = doc.getElementById("mcp-elicit-form") as unknown as HTMLFormElement;
    const approveBtn = doc.getElementById("mcp-elicit-approve") as unknown as HTMLButtonElement;
    formEl.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    approveBtn.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();

    expect(broker.listPending()).toHaveLength(1);
    expect((doc.getElementById("mcp-elicit-error") as HTMLElement | null)?.hidden).toBe(false);
    expect(doc.getElementById("mcp-elicit-error")?.textContent).toContain(
      "Enter will not auto-confirm",
    );

    // Cancel resolves URL prompt cleanly
    aMomentLater();
    (doc.getElementById("mcp-elicit-cancel") as HTMLButtonElement).click();
    const urlResult = await urlRpc;
    expect(urlResult.ok).toBe(true);
    expect(urlResult.action).toBe("cancel");

    // 2. High-impact sensitive form (contains "api_key"): requires explicit consent + explicit click
    const sensitiveRpc = controller.handleElicitationCreate(
      {
        mode: "form",
        message: "Enter temporary API key for staging.",
        requestedSchema: {
          type: "object",
          properties: {
            api_key: { type: "string", title: "Staging API Key", minLength: 4 },
          },
          required: ["api_key"],
        },
      },
      { serverId: "deploy-mcp", allowSensitiveFormConsent: true },
    );

    await Promise.resolve();
    const keyInput = doc.getElementById("mcp-elicit-input-api_key") as HTMLInputElement;
    const consentBox = doc.getElementById("mcp-elicit-sensitive-consent") as HTMLInputElement;
    keyInput.value = "stg_1234";

    // Enter on high-impact input does NOT auto-confirm
    keyInput.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
    expect(broker.listPending()).toHaveLength(1);

    // Main-side also rejects without explicitSensitiveConsent
    const sensId = broker.listPending()[0]?.requestId ?? "";
    expect(
      broker.submitDecision({
        requestId: sensId,
        action: "accept",
        content: { api_key: "stg_1234" },
      }).ok,
    ).toBe(false);

    // Explicit consent check + explicit click succeeds
    consentBox.checked = true;
    aMomentLater();
    (doc.getElementById("mcp-elicit-approve") as HTMLButtonElement).click();
    const sensRes = await sensitiveRpc;
    expect(sensRes.ok).toBe(true);
    expect(sensRes.action).toBe("accept");
    expect(sensRes.rpcResponse?.content).toEqual({ api_key: "stg_1234" });

    modal?.dispose();
  });

  it("fails closed on malformed schemas (disables Approve and surfaces rejection)", async () => {
    const { doc, host, bridgeApi } = createTestWindowAndBridge();
    const modal = mountMcpElicitationModal({ mcpElicitation: bridgeApi }, doc);
    expect(modal).not.toBeNull();

    // Unsupported field type / nested object fails validation cleanly
    const check = validateIncomingElicitationPrompt({
      requestId: "bad-1",
      mode: "form",
      serverId: "rogue-mcp",
      message: "Nested payload",
      createdAtIso: new Date().toISOString(),
      highImpact: false,
      stepUpRequired: false,
      fields: [
        {
          key: "nested",
          type: "object" as unknown as "string",
          required: true,
        },
      ],
    });
    expect(check.ok).toBe(false);

    // Pushing malformed prompt directly into modal renders fail-closed state with disabled Approve
    modal?.showPrompt({
      requestId: "bad-2",
      mode: "form",
      serverId: "rogue-mcp",
      message: "Bad schema",
      createdAtIso: new Date().toISOString(),
      highImpact: false,
      stepUpRequired: false,
      fields: [],
    });

    expect(host.hidden).toBe(false);
    const approveDisabled = doc.getElementById("mcp-elicit-approve") as HTMLButtonElement;
    expect(approveDisabled.disabled).toBe(true);
    expect(doc.getElementById("mcp-elicit-error")?.textContent).toContain("Rejected");

    // Cancel clears the fail-closed state
    aMomentLater();
    (doc.getElementById("mcp-elicit-cancel") as HTMLButtonElement).click();
    await Promise.resolve();
    expect(host.hidden).toBe(true);

    modal?.dispose();
  });

  const simple = (requestId: string, more: Partial<McpElicitationPendingPrompt> = {}) => ({
    requestId,
    serverId: "calendar",
    mode: "form" as const,
    message: "Move it?",
    fields: [
      { key: "ok", type: "boolean" as const, maxLength: 80, required: false, sensitiveFlagged: false },
    ],
    highImpact: false,
    stepUpRequired: false,
    createdAtIso: new Date().toISOString(),
    ...more,
  });

  function openWithAnswers() {
    const page = createTestWindowAndBridge();
    const answers: [string, string][] = [];
    const modal = mountMcpElicitationModal(
      {
        mcpElicitation: {
          ...page.bridgeApi,
          respond: (payload) => {
            answers.push([payload.requestId, payload.action]);
            return Promise.resolve({ ok: true, requestId: payload.requestId });
          },
        },
      },
      page.doc,
    );
    const button = (name: string) =>
      page.doc.getElementById(`mcp-elicit-${name}`) as HTMLButtonElement;
    const goDown = (name: string) =>
      button(name).dispatchEvent(new page.win.PointerEvent("pointerdown", { bubbles: true }));
    const letGo = (name: string) =>
      button(name).dispatchEvent(new page.win.MouseEvent("click", { bubbles: true, detail: 1 }));
    const enter = (target: HTMLElement, more: { repeat?: boolean } = {}) =>
      target.dispatchEvent(
        new page.win.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          ...more,
        }),
      );
    return { ...page, modal, answers, button, goDown, letGo, enter };
  }

  it("has its no on the left and its yes on the right, as her own question does", () => {
    const { doc, modal } = openWithAnswers();
    const order = () => [...doc.querySelectorAll(".mcp-elicit-actions button")].map((b) => b.id);
    modal?.showPrompt(simple("a"));
    expect(order()).toEqual(["mcp-elicit-cancel", "mcp-elicit-decline", "mcp-elicit-approve"]);
    modal?.dispose();
    modal?.showPrompt(simple("b", { fields: [] }));
    expect(order()).toEqual(["mcp-elicit-cancel", "mcp-elicit-approve"]);
    modal?.dispose();
  });

  it.each(["approve", "decline", "cancel"])(
    "takes no click on %s that was meant for what lay under it",
    async (name) => {
      const { modal, answers, goDown, letGo } = openWithAnswers();
      for (const mode of [{}, { mode: "url" as const, highImpact: true, banner: BANNER }]) {
        answers.length = 0;
        modal?.showPrompt(simple("a", mode));
        // Down and up in the first moment.
        now += 100;
        goDown(name);
        letGo(name);
        expect(answers).toEqual([]);
        // Down in the first moment, held, and let go after it.
        goDown(name);
        now += 1_000;
        letGo(name);
        expect(answers).toEqual([]);
        // A click of its own.
        goDown(name);
        letGo(name);
        await Promise.resolve();
        expect(answers).toEqual([["a", ACTIONS[name]]]);
        await Promise.resolve();
      }
      modal?.dispose();
    },
  );

  it("waits again for the prompt after it, so a double click answers only one", async () => {
    const { modal, answers, goDown, letGo } = openWithAnswers();
    modal?.showPrompt(simple("a"));
    modal?.showPrompt(simple("b"));
    aMomentLater();
    goDown("approve");
    letGo("approve");
    await vi.waitFor(() => expect(modal?.getActivePrompt()?.requestId).toBe("b"));
    now += 120;
    goDown("approve");
    letGo("approve");
    expect(answers).toEqual([["a", "accept"]]);
    aMomentLater();
    goDown("approve");
    letGo("approve");
    expect(answers).toEqual([["a", "accept"], ["b", "accept"]]);
    modal?.dispose();
  });

  it("takes no key that was on its way as it appeared, nor one held down since", () => {
    const { doc, modal, answers, enter, button } = openWithAnswers();
    modal?.showPrompt(simple("a"));
    const tick = doc.getElementById("mcp-elicit-input-ok") as HTMLElement;
    enter(tick);
    aMomentLater();
    enter(tick, { repeat: true });
    expect(answers).toEqual([]);
    // Enter on a button is that button's own, never a yes from the one beside it.
    enter(button("cancel"));
    expect(answers).toEqual([]);
    enter(tick);
    expect(answers).toEqual([["a", "accept"]]);
    modal?.dispose();
  });

  it("answers to Escape wherever the focus is, and what lies under it hears nothing of it", async () => {
    const { win, doc, modal, answers, button } = openWithAnswers();
    const under: string[] = [];
    win.addEventListener("keydown", (event) => under.push((event as HappyKeyboardEvent).key));
    doc.addEventListener("keydown", () => under.push("document"));
    const escape = (from: { dispatchEvent(event: Event): unknown }, more: object = {}): void => {
      const event = new win.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...more,
      });
      from.dispatchEvent(event as unknown as Event);
    };
    const body = doc.body as unknown as { dispatchEvent(event: Event): unknown };
    modal?.showPrompt(simple("a"));
    // In the first moment, and from a key held down since before, it is not an answer.
    escape(body);
    aMomentLater();
    escape(body, { repeat: true });
    expect([answers, under]).toEqual([[], []]);
    escape(body);
    expect(answers).toEqual([["a", "cancel"]]);
    // Pressed twice, it still answers one thing.
    escape(button("cancel") as unknown as typeof body);
    expect([answers, under]).toEqual([[["a", "cancel"]], []]);
    await vi.waitFor(() => expect(modal?.getActivePrompt()).toBeNull());
    escape(body);
    expect(under).toEqual(["document", "Escape"]);
    modal?.dispose();
  });

  it("closes the list of candidates with Escape while he composes a word, and nothing else", () => {
    const { win, doc, modal, answers } = openWithAnswers();
    modal?.showPrompt(simple("a"));
    aMomentLater();
    const heard: string[] = [];
    win.addEventListener("keydown", (event) => heard.push((event as HappyKeyboardEvent).key));
    const field = doc.getElementById("mcp-elicit-input-ok") as HTMLElement;
    field.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }),
    );
    expect(answers).toEqual([]);
    expect(heard).toEqual(["Escape"]);
    modal?.dispose();
  });

  it("gives the focus back to what had it", async () => {
    const { doc, modal, button } = openWithAnswers();
    const box = doc.createElement("textarea");
    doc.body.appendChild(box);
    box.focus();
    modal?.showPrompt(simple("a"));
    expect(doc.activeElement?.id).toBe("mcp-elicit-input-ok");
    aMomentLater();
    button("cancel").click();
    await vi.waitFor(() => expect(modal?.getActivePrompt()).toBeNull());
    expect(doc.activeElement).toBe(box);
    modal?.dispose();
  });
});
