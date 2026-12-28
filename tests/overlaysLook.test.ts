import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CharacterStateMachine } from "../src/core/characterState.ts";
import type { CoachOverlayRenderPayload } from "../src/main/guidedCoachOverlay.ts";
import type { LiveSubtitlesOverlayPayload, SubtitleCaptionItem } from "../src/shared/liveSubtitles.ts";
import { openTestPage, rendererModule, type HTMLElementLike, type TestPage } from "./helpers/workbenchDom.ts";

/** The two pages she lays over the screen: what they say, and that they hold still while they say it. */

const ROOT = join(import.meta.dirname, "..");
let page: TestPage;

beforeEach(() => {
  page = openTestPage();
});
afterEach(async () => {
  await page.close();
});

async function show(html: string): Promise<(id: string) => HTMLElementLike> {
  page.win.document.write(await readFile(join(ROOT, "src/renderer", html), "utf8"));
  return (id) => {
    const node = page.win.document.getElementById(id);
    if (!node) throw new Error(`No #${id} in ${html}`);
    return node as unknown as HTMLElementLike;
  };
}

describe("subtitles", () => {
  const caption = (id: number, over: Partial<SubtitleCaptionItem> = {}): SubtitleCaptionItem => ({
    id,
    speaker: "media",
    speakerLabel: "Astra",
    text: "Good morning.",
    originalText: "おはよう。",
    language: "ja",
    translated: true,
    isFinal: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    expiresAtMs: 9_000,
    ...over,
  });
  const payload = (over: Partial<LiveSubtitlesOverlayPayload>): LiveSubtitlesOverlayPayload => ({
    visible: true,
    mode: "ja-en",
    dualLine: true,
    state: "listening",
    micMuted: false,
    captions: [],
    updatedAtMs: 0,
    characterState: null,
    avatarVisible: true,
    ...over,
  });
  const load = (): Promise<{ renderSubtitlesOverlay(payload: LiveSubtitlesOverlayPayload): void }> =>
    rendererModule("subtitles.ts");

  it("lets a line grow in its place, and reads it out once, when it is whole", async () => {
    const el = await show("subtitles.html");
    const { renderSubtitlesOverlay } = await load();
    const first = caption(1);
    renderSubtitlesOverlay(payload({ captions: [first, caption(2, { text: "I will", isFinal: false })] }));
    const stack = el("subtitles-stack");
    const [kept, growing] = Array.from(stack.children);
    expect(growing?.getAttribute("aria-busy")).toBe("true");
    renderSubtitlesOverlay(payload({ captions: [first, caption(2, { text: "I will look." })] }));
    expect(Array.from(stack.children)).toEqual([kept, growing]);
    expect(growing?.getAttribute("aria-busy")).toBe("false");
    expect(growing?.textContent).toContain("I will look.");
    renderSubtitlesOverlay(payload({ captions: [caption(2, { text: "I will look." })] }));
    expect(Array.from(stack.children)).toEqual([growing]);
    renderSubtitlesOverlay(payload({ captions: [] }));
    expect(stack.childElementCount).toBe(0);
  });

  it("names who speaks and from which language in words, and hides what there is not", async () => {
    const el = await show("subtitles.html");
    const { renderSubtitlesOverlay } = await load();
    renderSubtitlesOverlay(payload({ captions: [caption(11)] }));
    const card = el("subtitles-stack").children[0];
    expect(card?.querySelector(".subtitle-meta")?.textContent).toBe("Astra, from Japanese");
    expect(card?.querySelector(".subtitle-original")?.getAttribute("lang")).toBe("ja");
    renderSubtitlesOverlay(
      payload({ dualLine: false, captions: [caption(11, { translated: false, language: "en" })] }),
    );
    expect(card?.querySelector(".subtitle-meta")?.textContent).toBe("Astra");
    expect(card?.querySelector(".subtitle-original")?.hidden).toBe(true);
  });

  it("says who speaks once for captions that belong together, and leaves out whole what has no room", async () => {
    const el = await show("subtitles.html");
    const { renderSubtitlesOverlay } = await load();
    const stack = el("subtitles-stack");
    renderSubtitlesOverlay(payload({ captions: [caption(31), caption(32), caption(33, { speakerLabel: "You" })] }));
    const abouts = Array.from(stack.children, (card) => card.querySelector(".subtitle-meta"));
    expect(abouts.map((about) => about?.hidden)).toEqual([false, true, false]);

    const [oldest] = Array.from(stack.children);
    let top = -20;
    Object.defineProperty(oldest, "getBoundingClientRect", { value: () => ({ top }) });
    renderSubtitlesOverlay(payload({ captions: [caption(31), caption(33)] }));
    expect(oldest?.dataset["noRoom"]).toBe("true");
    top = 8;
    renderSubtitlesOverlay(payload({ captions: [caption(31), caption(33)] }));
    expect(oldest?.dataset["noRoom"]).toBeUndefined();
  });

  it("says her state once, without a label inside the sentence, and leaves it alone while captions run", async () => {
    const el = await show("subtitles.html");
    const { renderSubtitlesOverlay } = await load();
    const machine = new CharacterStateMachine({ avatarVisible: false });
    const characterState = machine.dispatch({ type: "approval_requested", title: "Send the mail?" });
    renderSubtitlesOverlay(payload({ characterState, avatarVisible: false }));
    const pill = el("subtitles-character-pill");
    expect(pill.children[0]?.textContent).toBe("Needs your answer");
    expect(pill.textContent).not.toMatch(/[[\]]|\?\./);
    expect(pill.children[1]?.textContent).toContain("Send the mail?");
    const label = pill.children[0];
    renderSubtitlesOverlay(payload({ characterState, avatarVisible: false, captions: [caption(21)] }));
    expect(pill.children[0]).toBe(label);
  });
});

describe("the coach's card", () => {
  const step = (over: Partial<CoachOverlayRenderPayload> = {}): CoachOverlayRenderPayload => ({
    sessionId: "s",
    active: true,
    stepIndex: 1,
    totalSteps: 4,
    label: "Open the menu",
    title: "Export",
    instruction: "Press File at the top left.",
    targetRect: { x: 100, y: 500, width: 200, height: 40 },
    windowTitle: "Blender",
    targetVerified: true,
    ariaAnnouncement: "Step 2 of 4. Press File at the top left.",
    reanchorRequired: false,
    viewport: { width: 1280, height: 720 },
    ...over,
  });
  const load = (): Promise<{ renderCoachOverlay(payload: CoachOverlayRenderPayload | null): void }> =>
    rendererModule("coach.ts");

  it("says where he is, that he does the clicking, and how to stop, in a practice too", async () => {
    const el = await show("coach.html");
    const { renderCoachOverlay } = await load();
    renderCoachOverlay(step());
    expect(el("coach-step-badge").textContent).toBe("Step 2 of 4");
    expect(el("coach-voice-hints").textContent).toContain("You do the clicking");
    expect(el("coach-stop-hint").textContent).toContain("“stop coaching”");
    renderCoachOverlay(
      step({ practice: { lessonId: "l", name: "Export" } }),
    );
    expect(el("coach-voice-hints").hidden).toBe(true);
    expect(el("coach-stop-hint").hidden).toBe(false);
    expect(el("coach-stop-hint").textContent).toContain("“stop”");
  });

  it("has one place a screen reader reads out, and it is not the card", async () => {
    const el = await show("coach.html");
    const { renderCoachOverlay } = await load();
    renderCoachOverlay(step());
    expect(page.win.document.querySelectorAll("[aria-live]")).toHaveLength(1);
    expect(el("coach-aria-live").textContent).toBe("Step 2 of 4. Press File at the top left.");
    expect(el("coach-step-card").closest("[aria-live]")).toBeNull();
  });

  it("is placed by the size it really has, so that a larger text never covers what it points at", async () => {
    const el = await show("coach.html");
    const { renderCoachOverlay } = await load();
    const card = el("coach-step-card");
    Object.defineProperty(card, "offsetWidth", { value: 560 });
    Object.defineProperty(card, "offsetHeight", { value: 300 });
    renderCoachOverlay(step());
    const top = Number.parseInt((card as unknown as { style: { top: string } }).style.top, 10);
    expect(top + 300, "above the target it points at").toBeLessThanOrEqual(500);
    expect(top).toBeGreaterThanOrEqual(0);
  });

  it("shows nothing of the last step once it is over", async () => {
    const el = await show("coach.html");
    const { renderCoachOverlay } = await load();
    renderCoachOverlay(step());
    renderCoachOverlay(null);
    expect(el("coach-step-card").hidden).toBe(true);
    expect(el("coach-highlight-ring").hidden).toBe(true);
    expect(el("coach-aria-live").textContent).toBe("");
  });
});
