import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Element, HTMLButtonElement, HTMLElement, Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { framedHeadTopPx } from "../src/shared/spatialStage.ts";
import type { McpElicitationPendingPrompt } from "../src/shared/v6MountedIpc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * What stands at the front of her window: her question, or what a connected app asks, one at a
 * time. While she asks, nothing else that floats is on show unless the page says that it keeps
 * clear of the card (`data-beside-question`), and the plates that say something he must know or
 * stop something stand in the card. happy-dom lays nothing out, so where things end up is not
 * seen here; what is found is every element the page's own styles take out of the flow.
 */

const RENDERER = join(import.meta.dirname, "../src/renderer");
const STYLE = readFileSync(join(RENDERER, "src/style.css"), "utf8");
const FRONT = 2147483647;
const PLATES = ["reflex-hud-overlay", "remote-inference-badge", "mission-hud-pill"];

function question(id: string): PermissionRequest {
  return {
    id,
    title: "Run this command?",
    detail: "python3 clean.py",
    note: "To tidy the folder.",
    sensitive: false,
    canRemember: true,
    risk: "modify",
    rawCommand: "python3 clean.py",
    toolName: "run_command",
  };
}

const PROMPT = {
  requestId: "e-1",
  mode: "form",
  serverId: "calendar",
  message: "Which calendar should the new event go into?",
  createdAtIso: "2026-06-20T10:00:00.000Z",
  highImpact: false,
  stepUpRequired: false,
  fields: [
    { key: "note", type: "string", title: "Note", required: false, sensitiveFlagged: false },
  ],
} as unknown as McpElicitationPendingPrompt;

const MISSION = {
  missionId: "m-1",
  status: "running",
  title: "Sort the holiday photos",
  activeStepTitle: "Find exact doubles",
  stepIndex: 1,
  totalSteps: 4,
};

let page: CompanionPage | null = null;
let now = 1_000_000;
/** Who watches the size of what; happy-dom has no such observer. */
let watched: { target: unknown; tell: () => void }[] = [];

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  vi.restoreAllMocks();
});

async function open(options: { fixedSize?: boolean } = {}): Promise<CompanionPage> {
  watched = [];
  const companion = await openCompanionPage({
    ...options,
    model: { url: "astra-model://model/1/test-character.pmx", hash: "front12345678901" },
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
    prepare: (win: Window) => {
      (win as unknown as Record<string, unknown>)["ResizeObserver"] = class {
        private readonly tell: () => void;
        constructor(callback: () => void) {
          this.tell = callback;
        }
        observe(target: unknown): void {
          watched.push({ target, tell: this.tell });
        }
        unobserve(): void {}
        disconnect(): void {}
      };
    },
  });
  page = companion;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(companion.window.performance, "now").mockImplementation(() => now);
  await companion.until(() => companion.calls("window:layout").length > 0, "the page to start");
  return companion;
}

async function ask(companion: CompanionPage, id = "q1"): Promise<void> {
  companion.push("brain:event", { type: "permission", request: question(id) });
  await companion.settle();
}

async function answered(companion: CompanionPage, id = "q1"): Promise<void> {
  companion.push("brain:event", { type: "permission-resolved", id, allowed: false });
  await companion.settle();
}

/** Its size as laid out, told to who watches it. */
function resize(companion: CompanionPage, id: string, height: number): void {
  const element = companion.byId(id);
  for (const name of ["offsetHeight", "clientHeight"]) {
    Object.defineProperty(element, name, { value: height, configurable: true });
  }
  for (const each of watched) if (each.target === element) each.tell();
}

function lowerEdge(companion: CompanionPage, id: string, bottom: number): void {
  companion.byId(id).getBoundingClientRect = () => new companion.window.DOMRect(0, 0, 300, bottom);
}

const readState = (companion: CompanionPage): string | undefined =>
  companion.byId("permission").dataset["read"];

const untilRead = (companion: CompanionPage): Promise<void> =>
  companion.until(() => readState(companion) === "yes", "the end to have been on show");

const frames = async (companion: CompanionPage, count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) {
    await new Promise((done) => companion.window.requestAnimationFrame(done));
  }
};

const inCard = (companion: CompanionPage, id: string): boolean =>
  companion.byId(id).closest("#permission-plates") !== null;

/** Every place her question can have, each entered and left on the same page. */
const MODES: Record<string, (companion: CompanionPage, on: boolean) => void> = {
  "her balloon": () => undefined,
  "the conversation": (companion) => companion.click("log-toggle"),
  "a short window": ({ document }, on) =>
    on
      ? (document.body.dataset["windowShort"] = "true")
      : delete document.body.dataset["windowShort"],
  "large text": ({ document }, on) =>
    (document.documentElement.dataset["text"] = on ? "150" : "100"),
};

describe("the front of her window", { timeout: testLimit(60_000) }, () => {
  it.each([false, true])(
    "shows nothing that floats beside a question unless the page says it keeps clear (fixed size: %s)",
    async (fixedSize) => {
      const companion = await open({ fixedSize });
      const { document } = companion;
      const styleOf = (el: Element): { position: string; zIndex: string } =>
        companion.window.getComputedStyle(el as HTMLElement);
      const partOf = (el: Element): HTMLElement | null =>
        (el.closest("#stage-wrap > *") ?? el.closest("#window-box > *")) as HTMLElement | null;
      // Found from the page itself: each counts with the part of the page it stands in.
      const floats = [...document.querySelectorAll("#window-box *")].filter((el) =>
        /^(absolute|fixed|sticky)$/.test(styleOf(el).position),
      );
      expect(floats.length).toBeGreaterThan(20);
      const parts = new Set(floats.map(partOf));
      const added = ["window-box", "stage-wrap"].map((parent) => {
        const later = document.createElement("div");
        later.className = "added-later";
        later.setAttribute("style", "position: fixed; z-index: 2147483647");
        companion.byId(parent).append(later);
        parts.add(later);
        return later;
      });
      for (const [mode, enter] of Object.entries(MODES)) {
        enter(companion, true);
        await ask(companion, mode);
        const card = companion.byId("permission");
        const panel = card.closest(".balloon, .log") as HTMLElement;
        expect(companion.isShown(card), mode).toBe(true);
        expect(Number(styleOf(panel).zIndex), mode).toBe(FRONT);

        for (const part of parts) {
          // Her own plates stand in the card by now.
          if (!part || part.contains(card) || panel.contains(part)) continue;
          // As if it were on show by itself.
          const { hidden } = part;
          part.hidden = false;
          const name = `${part.id || part.className} beside ${mode}`;
          const shown = companion.isShown(part);
          if (!part.hasAttribute("data-beside-question")) expect(shown, name).toBe(false);
          else if (shown) expect(Number(styleOf(part).zIndex) || 0, name).toBeLessThan(FRONT);
          part.hidden = hidden;
        }
        await answered(companion, mode);
        for (const el of added) expect(companion.isShown(el), `${mode}, answered`).toBe(true);
        enter(companion, false);
      }
    },
  );

  it("has nothing in the page that a browser would lay over everything else", () => {
    const html = readFileSync(join(RENDERER, "index.html"), "utf8");
    expect(html).not.toMatch(/<dialog|\spopover(=|\s|>)/);
    const sources = ["src", "src/main"].flatMap((folder) =>
      readdirSync(join(RENDERER, folder))
        .filter((name) => name.endsWith(".ts"))
        .map((name) => join(RENDERER, folder, name)),
    );
    for (const file of sources) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/showModal\(|showPopover\(|popover\b.*=/);
    }
    const layers = [...STYLE.matchAll(/z-index:\s*(-?\d+)/g)].map((match) => Number(match[1]));
    expect(layers.filter((layer) => layer >= FRONT)).toEqual([FRONT]);
  });

  it("puts her plates in the card while she asks, and back where they stood", async () => {
    const companion = await open();
    const focused = (): string | undefined => companion.document.activeElement?.id;
    const order = (id: string): string[] =>
      [...companion.byId(id).childNodes].map((node) => (node as HTMLElement).id ?? node.nodeName);
    const places = (): string[][] => [order("stage-wrap"), order("window-box")];
    companion.push("stage:mission-update", MISSION);
    await companion.settle();
    for (const [mode, enter] of Object.entries(MODES)) {
      enter(companion, true);
      companion.byId("mission-hud-pause").focus();
      const before = places();
      await ask(companion, mode);
      for (const id of PLATES) expect(inCard(companion, id), `${id} in ${mode}`).toBe(true);
      expect(companion.isShown("mission-hud-pause"), mode).toBe(true);
      expect(focused(), mode).toBe("mission-hud-pause");
      // One that comes up while she asks has its place there too.
      companion.byId("reflex-hud-overlay").hidden = false;
      expect(companion.isShown("reflex-hud-estop-btn"), mode).toBe(true);
      companion.byId("reflex-hud-overlay").hidden = true;
      await answered(companion, mode);
      expect(places(), mode).toEqual(before);
      expect(focused(), mode).toBe("mission-hud-pause");
      enter(companion, false);
    }
  });

  it("gives her question the gap over her head, where nothing else floats then", async () => {
    const companion = await open();
    const overHer = (): number =>
      Number.parseInt(companion.document.body.style.getPropertyValue("--over-her"), 10);
    const usual = overHer();
    await ask(companion);
    expect(overHer()).toBe(usual - 32);
    expect(overHer()).toBeGreaterThan(framedHeadTopPx(null));
    await answered(companion);
    expect(overHer()).toBe(usual);
  });

  it("offers hands off with the question itself", async () => {
    const companion = await open();
    await ask(companion);
    companion.click("permission-choices-toggle");
    companion.click("permission-hands-off");
    expect(companion.calls("hands:off").map((call) => call.args)).toEqual([[true]]);
    expect(companion.calls("permission:answer").map((call) => call.args)).toEqual([["q1", "deny"]]);
  });

  it("shows her question and an app's one after the other, whichever came first", async () => {
    const companion = await open();
    const { document } = companion;
    companion.push("mcpElicitation:prompt", PROMPT);
    await companion.settle();
    expect(companion.isShown("mcp-elicitation-modal")).toBe(true);
    await ask(companion);
    expect(companion.isShown("mcp-elicitation-modal")).toBe(true);
    expect(companion.isShown("permission")).toBe(false);
    companion.push("mcpElicitation:resolved", { requestId: "e-1", action: "cancel", ok: true });
    await companion.until(() => companion.isShown("permission"), "her question to come up");
    expect(companion.isShown("mcp-elicitation-modal")).toBe(false);

    // Now hers is up, and the app's next one waits for the answer.
    companion.push("mcpElicitation:prompt", { ...PROMPT, requestId: "e-2" });
    await companion.settle();
    expect(companion.isShown("mcp-elicitation-modal")).toBe(false);
    expect(document.body.dataset["front"]).toBe("question");
    await answered(companion);
    await companion.until(() => companion.isShown("mcp-elicitation-modal"), "the app's question");
    expect(document.body.dataset["front"]).toBe("dialog");
  });

  it("keeps the keyboard in the app's question while it is up, and her Stop in reach", async () => {
    const companion = await open();
    const { document } = companion;
    const focused = (): string | undefined => document.activeElement?.id;
    companion.byId("mic").focus();
    companion.push("stage:mission-update", MISSION);
    companion.push("mcpElicitation:prompt", PROMPT);
    await companion.settle();

    const dialog = companion.byId("mcp-elicitation-modal");
    const isLive = (el: Element): boolean => el.closest("[inert]") === null;
    const reachable = companion
      .queryAll<HTMLElement>("button, input, textarea, select, a[href]")
      .filter((el) => isLive(el) && !dialog.contains(el));
    expect(reachable.map((el) => el.closest("#status-pill")?.id)).toEqual(
      reachable.map(() => "status-pill"),
    );
    expect(isLive(companion.byId("reply-aloud"))).toBe(true);
    expect(dialog.contains(companion.byId("reflex-hud-overlay"))).toBe(true);

    // Past the last one comes the first one, and the other way round.
    const tab = (shiftKey: boolean): boolean => {
      const event = new companion.window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      document.activeElement?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    companion.byId("mcp-elicit-approve").focus();
    expect(tab(false)).toBe(true);
    const first = focused();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(first).not.toBe("mcp-elicit-approve");
    expect(tab(true)).toBe(true);
    expect(focused()).toBe("mcp-elicit-approve");

    companion.push("mcpElicitation:resolved", { requestId: "e-1", action: "cancel", ok: true });
    await companion.until(() => !companion.isShown(dialog), "the app's question to go");
    expect(companion.queryAll("[inert]")).toEqual([]);
    expect(focused()).toBe("mic");
    expect(companion.byId("mission-hud-pill").parentElement?.id).toBe("stage-wrap");
  });
});

describe("the lock on a yes", { timeout: testLimit(30_000) }, () => {
  it("waits until the card has stood still for two frames", async () => {
    const companion = await open();
    // The card is laid out for the larger window at first: for a moment all of it is in view.
    lowerEdge(companion, "permission-body", 319);
    lowerEdge(companion, "permission-detail", 310);
    resize(companion, "permission", 500);
    companion.push("brain:event", { type: "permission", request: question("q1") });
    for (let i = 0; i < 4; i += 1) {
      resize(companion, "permission", 490 - i);
      await frames(companion, 1);
      expect(readState(companion)).toBe("no");
    }
    lowerEdge(companion, "permission-body", 287);
    resize(companion, "permission", 400);
    await companion.until(() => companion.isShown("permission-detail-more"), "the hint to scroll");
    expect(readState(companion)).toBe("no");
  });

  it("locks again when the card shrinks over the end of the command", async () => {
    const companion = await open();
    lowerEdge(companion, "permission-body", 400);
    lowerEdge(companion, "permission-detail", 380);
    resize(companion, "permission", 500);
    await ask(companion);
    await untilRead(companion);
    // Larger, or the same with less of the text in it: what he saw stays seen.
    resize(companion, "permission", 520);
    resize(companion, "permission", 500);
    expect(readState(companion)).toBe("yes");
    lowerEdge(companion, "permission-body", 300);
    resize(companion, "permission-body", 200);
    expect(readState(companion)).toBe("yes");

    resize(companion, "permission", 380);
    expect(readState(companion)).toBe("no");
    now += 5_000;
    const allow = companion.byId<HTMLButtonElement>("permission-allow");
    allow.dispatchEvent(new companion.window.Event("pointerdown", { bubbles: true }));
    allow.dispatchEvent(new companion.window.MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(companion.calls("permission:answer")).toEqual([]);

    lowerEdge(companion, "permission-detail", 290);
    companion.fire("permission-body", "scroll");
    await untilRead(companion);
  });

  it("does not take a card for read that shows no line of the command", async () => {
    const companion = await open();
    lowerEdge(companion, "permission-body", 8);
    lowerEdge(companion, "permission-detail", 8);
    companion.byId("permission-detail").getBoundingClientRect = () =>
      new companion.window.DOMRect(0, -40, 300, 48);
    await ask(companion);
    await companion.until(() => companion.isShown("permission-detail-more"), "the hint to scroll");
    expect(readState(companion)).toBe("no");
  });
});

describe("the ring that drags her window", () => {
  it("comes before everything that can stand on it, and each of that takes its own clicks", async () => {
    const companion = await open();
    const rules = [...STYLE.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
      selector: (match[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").trim(),
      region: /-webkit-app-region:\s*([a-z-]+)/.exec(match[2] ?? "")?.[1],
    }));
    const selectors = (region: string): string[] =>
      rules.filter((rule) => rule.region === region).map((rule) => rule.selector);
    expect(selectors("drag")).toEqual([".grip"]);
    const own = selectors("no-drag").join(", ");
    const grip = companion.byId("grip");
    const controls = companion.queryAll<HTMLElement>(
      "button, input, textarea, select, a[href], .status-pill",
    );
    expect(controls.length).toBeGreaterThan(40);
    for (const control of controls) {
      expect(control.closest(own), control.id).not.toBeNull();
      expect(
        grip.compareDocumentPosition(control) & companion.window.Node.DOCUMENT_POSITION_FOLLOWING,
        control.id,
      ).toBeTruthy();
    }
  });

  it("leaves the plate with her Stop over what a mission does beside it", async () => {
    const companion = await open();
    const [plate, mission] = ["status-pill", "mission-hud-pill"].map((id) => companion.byId(id));
    if (!plate || !mission) throw new Error("The page has lost a plate.");
    const layer = (el: HTMLElement): number =>
      Number(companion.window.getComputedStyle(el).zIndex);
    expect(layer(plate)).toBeGreaterThanOrEqual(layer(mission));
    expect(
      mission.compareDocumentPosition(plate) & companion.window.Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("her quick bar under what stands above her", () => {
  it.each([false, true])(
    "keeps the edges of that and the usual distance, and stands over her alone else (fixed size: %s)",
    async (fixedSize) => {
      const companion = await open({ fixedSize });
      const { document } = companion;
      const bar = companion.byId("controls-island");
      const at = (name: string): string =>
        companion.window.getComputedStyle(bar).getPropertyValue(name);
      const isUnderIt = (): boolean => {
        const is = document.body.dataset["aboveHer"] === "true";
        expect(at("transform")).toBe(is ? "none" : "translateX(-50%)");
        expect(at("right") === "16px").toBe(is);
        return is;
      };
      expect(isUnderIt()).toBe(false);
      companion.push("ui:focus-input");
      await companion.settle();
      expect(isUnderIt()).toBe(true);
      const { right } = companion.window.getComputedStyle(companion.byId("ask"));
      expect(right).toBe("16px");
      companion.press("ask-input", "Escape");
      await companion.settle();
      expect(isUnderIt()).toBe(false);
      // The conversation stands beside her, and above her only where her window cannot grow.
      companion.click("log-toggle");
      expect(isUnderIt()).toBe(fixedSize);
    },
    testLimit(30_000),
  );

  it("is as wide as that, whatever the size of the text", () => {
    const rule = (selector: string): string => {
      const at = STYLE.indexOf(`\n${selector} {`);
      expect(at, selector).toBeGreaterThan(0);
      return STYLE.slice(at, STYLE.indexOf("}", at));
    };
    const bar = rule('body[data-above-her="true"] .controls-island');
    expect(bar).toContain("top: calc(100% - var(--over-her) + 8px + var(--badge-room));");
    expect(bar).toContain("width: min(368px, calc(var(--window-width, 100vw) - 32px));");
    for (const above of [".ask", ".balloon", 'body[data-fixed="true"] .log']) {
      expect(rule(above), above).toContain("width: min(368px, calc(100% - 32px));");
      expect(rule(above), above).toContain("right: 16px;");
    }
  });
});
