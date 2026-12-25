/**
 * The Repair log card in Mission Control, and the caution that a turn her broken brain failed
 * carries in its own chat entry.
 *
 * The card is drawn on a happy-dom page from the view that main builds out of `repair.list`
 * (`repairLogView`), so the summary rows, attempt lines and states tested here are the ones he
 * sees. The caution is followed from the daemon's host (the stand-in daemon of
 * `helpers/selfRepairHost.ts`) to the log entry her window draws (`herItem`). The live refresh
 * runs on the real Workbench page (`helpers/rendererHarness.ts`). Nothing waits on the wall
 * clock: the host runs on a fake clock, and the page settles when every call is answered.
 */
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ResolvedModel } from "../src/core/models.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import { REPAIR_CALL_DEADLINE_MS } from "../src/core/selfRepair/deadline.ts";
import { detachedNote, detachedUndoneNote } from "../src/core/selfRepair/codeFix/report.ts";
import type { RepairAttempt, RepairJob } from "../src/core/selfRepair/journal.ts";
import { plainReport, plainSummary, summaryRow } from "../src/core/selfRepair/report.ts";
import {
  HELD_BACK_NOTE,
  TOO_SLOW_NOTE,
  WORKS_NOW_NOTE,
} from "../src/core/selfRepair/supervisor.ts";
import type { EngineForRepair } from "../src/daemon/selfRepairSubsystem.ts";
import {
  codeFixCardView,
  readCodeFixList,
  readRepairList,
  attachedRepairNotice,
  readRepairLog,
  REPAIR_LOG_WAIT_MS,
  REPAIR_NOTICE_UNREAD,
  repairLogView,
  repairNotice,
} from "../src/main/missionControlIpc.ts";
import type { WorkbenchController } from "../src/main/workbenchIpc.ts";
import type { CodeFixList, CodeFixView, RepairLogView } from "../src/shared/repairEvents.ts";
import { openWorkbenchPage, type WorkbenchPage } from "./helpers/rendererHarness.ts";
import {
  cleanUpRigs,
  driveUntil,
  makeRig,
  nextEvent,
  settle,
  type Rig,
} from "./helpers/selfRepairHost.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

type Listed = RepairJob & { label: string };
type DomList = ArrayLike<DomNode> & Iterable<DomNode>;
type DomNode = {
  readonly textContent: string | null;
  readonly className: string;
  readonly tagName: string;
  querySelector(selector: string): DomNode | null;
  querySelectorAll(selector: string): DomList;
  readonly children: DomList;
  readonly parentElement: DomNode | null;
  getAttribute(name: string): string | null;
  open?: boolean;
};
type Container = DomNode & { replaceChildren(...nodes: unknown[]): void };
type ClickListener = (event: object) => void;
type ButtonNode = DomNode & {
  disabled: boolean;
  click(): void;
  addEventListener(type: "click", listener: ClickListener, options: { capture: true }): void;
  removeEventListener(type: "click", listener: ClickListener, options: { capture: true }): void;
};
/** The card's code-fix buttons, as the Workbench page wires them (`RepairLogActions`). */
type CodeFixActions = {
  onCodeFixApply(jobId: string, digest: string): void;
  onCodeFixUndo(jobId: string): void;
  onCodeFixDiscard(jobId: string): void;
  onCodeFixStop(jobId: string): void;
  onCodeFixTryAgain(jobId: string): void;
  onCodeFixRestart(): void;
};
type RenderRepairLog = (
  container: unknown,
  view: RepairLogView | undefined,
  actions?: Partial<CodeFixActions>,
) => void;
type HerItem = (words: unknown, caution: string | null, meta: unknown) => DomNode;

const cleanups: (() => Promise<void>)[] = [];
let page: WorkbenchPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
  await cleanUpRigs();
});

/** A happy-dom page whose document the renderer modules use while the test runs. */
function newPage(): { document: Window["document"]; container: Container } {
  const win = new Window();
  const g = globalThis as Record<string, unknown>;
  const before = Object.getOwnPropertyDescriptor(g, "document");
  g["document"] = win.document;
  cleanups.push(async () => {
    // Put back exactly what was there: a `document` left behind, even undefined, would keep the
    // Workbench page's own from being installed.
    if (before) Object.defineProperty(g, "document", before);
    else Reflect.deleteProperty(g, "document");
    await win.happyDOM.close();
  });
  const container = win.document.createElement("div") as unknown as Container;
  return { document: win.document, container };
}

// Imported by path, as the other Mission Control tests do: the renderer's DOM types stay out of
// the Node typecheck.
const CARD_PATH = "../src/renderer/src/mission-control/repairs.ts";
const ENTRY_PATH = "../src/renderer/src/logEntry.ts";

async function renderRepairLog(
  container: Container,
  view: RepairLogView | undefined,
  actions?: Partial<CodeFixActions>,
): Promise<void> {
  const { renderRepairLog: render } = (await import(CARD_PATH)) as {
    renderRepairLog: RenderRepairLog;
  };
  render(container, view, actions);
}

async function herItemOf(): Promise<HerItem> {
  return ((await import(ENTRY_PATH)) as { herItem: HerItem }).herItem;
}

const at = (h: number, m: number, s = 0, day = 13): number =>
  new Date(2026, 11, day, h, m, s).getTime();
const NOW = at(15, 0);
const HOSTILE = "<img src=x onerror=alert(1)>";
const CRASHED_LINE = 'She won\'t use this fix again until you say "try again".';
const EMPTY =
  "Nothing has needed repairing. When one of her parts breaks, what she tried shows here.";
const OFF = "Self-repair is off. Turn it on in Settings.";
const SAFE = "Repairs are paused in safe mode.";
const UNAVAILABLE = "Repair log unavailable right now.";
const UNREADABLE =
  "Her repair log could not be read, so until she restarts she won't try a fix that uses the graphics card.";

function attempt(
  n: number,
  fix: string,
  result: RepairAttempt["result"],
  over: Partial<RepairAttempt> = {},
): RepairAttempt {
  return {
    n,
    fix,
    waitMs: 0,
    startedAt: at(14, n),
    endedAt: result === null ? null : at(14, n, 30),
    result,
    verify: null,
    ...over,
  };
}

function job(over: Partial<Listed> = {}): Listed {
  return {
    id: "job-1",
    target: "hearing:desktop",
    signature: { target: "hearing:desktop", errorClass: "exit" },
    hintKind: "hearing-error",
    host: "desktop",
    startedAt: at(14, 0),
    endedAt: at(14, 2),
    attempts: [
      attempt(1, "rebuild", "verified", { verify: { what: "it heard a test phrase", ok: true } }),
    ],
    outcome: "fixed",
    fixThatWorked: "rebuild",
    label: "Hearing (desktop app)",
    ...over,
  };
}

/** One job of each outcome, newest first, as `repair.list` sends them. */
function oneOfEach(): Listed[] {
  return [
    job({
      id: "running",
      target: "brain",
      label: "Brain",
      outcome: null,
      endedAt: null,
      fixThatWorked: null,
      attempts: [
        attempt(1, "reload", "failed", {
          verify: { what: "it loaded and answered a short prompt", ok: false },
        }),
        attempt(2, "rehash", null, { waitMs: 0 }),
      ],
    }),
    job({ id: "fixed" }),
    job({
      id: "worked-around",
      target: "voice:daemon",
      label: "Voice (background service)",
      outcome: "worked_around",
      fixThatWorked: "cpu-voice",
      attempts: [
        attempt(1, "cpu-voice", "verified", {
          verify: { what: "a test phrase made in memory", ok: true },
        }),
      ],
    }),
    job({
      id: "gave-up",
      target: "mcp:notes",
      label: "Notes",
      outcome: "gave_up",
      fixThatWorked: null,
      attempts: [
        attempt(1, "reconnect", "failed"),
        attempt(2, "reconnect", "failed", { waitMs: 10_000 }),
      ],
    }),
    job({
      id: "code",
      target: "tool:web_search",
      label: "Web search",
      outcome: "needs_code_fix",
      fixThatWorked: null,
      attempts: [],
      detail: "TypeError: x is not a function",
    }),
    job({
      id: "stopped",
      target: "voice:desktop",
      label: "Voice (desktop app)",
      outcome: "cancelled",
      fixThatWorked: null,
      startedAt: at(9, 0, 0, 12),
      endedAt: at(9, 5, 0, 12),
      attempts: [attempt(1, "rebuild", "interrupted")],
    }),
  ];
}

function view(
  jobs: Listed[],
  over: { enabled?: boolean; safeMode?: boolean; maxAttempts?: number } = {},
): RepairLogView {
  return repairLogView(
    {
      jobs,
      enabled: over.enabled ?? true,
      safeMode: over.safeMode ?? false,
      maxAttempts: over.maxAttempts ?? 7,
    },
    NOW,
  );
}

const rows = (container: DomNode): DomNode[] => [...container.querySelectorAll(".step-item")];
const linesOf = (row: DomNode): string[] =>
  [...row.querySelectorAll("details > div")].map((line) => line.textContent ?? "");

describe("the Repair log card", () => {
  it("is an article.card titled Repair log, with no buttons in it", async () => {
    const { container } = newPage();
    await renderRepairLog(container, view(oneOfEach()));
    const cards = container.querySelectorAll("article.card");
    expect(cards).toHaveLength(1);
    expect(container.querySelector("article.card h2.card-title")?.textContent).toBe("Repair log");
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelectorAll("input, select, textarea, a")).toHaveLength(0);
  });

  it.each([
    ["empty", { enabled: true, safeMode: false }, EMPTY],
    ["off", { enabled: false, safeMode: false }, OFF],
    ["in safe mode", { enabled: true, safeMode: true }, SAFE],
  ])("says what it is when %s", async (_name, state, line) => {
    const { container } = newPage();
    await renderRepairLog(container, view([], state));
    const said = [...container.querySelectorAll("article.card p.muted")].map((p) => p.textContent);
    expect(said).toEqual([line]);
    expect(rows(container)).toHaveLength(0);
  });

  it("keeps the jobs it holds on show when off or in safe mode, under that state's line", async () => {
    for (const state of [{ enabled: false }, { safeMode: true }]) {
      const { container } = newPage();
      await renderRepairLog(container, view([job()], state));
      expect(container.querySelector("article.card p.muted")?.textContent).toBe(
        state.enabled === false ? OFF : SAFE,
      );
      expect(rows(container)).toHaveLength(1);
    }
  });

  it("names each outcome in words, with colour only as backup", async () => {
    const { container } = newPage();
    await renderRepairLog(container, view(oneOfEach()));
    const badges = rows(container).map((row) => {
      const badge = row.querySelector(".badge");
      return [badge?.textContent, badge?.className];
    });
    expect(badges).toEqual([
      ["Repairing…", "badge running"],
      ["Fixed", "badge done"],
      ["Worked around", "badge warn"],
      ["Gave up", "badge warn"],
      ["Needs a code fix", "badge"],
      ["Stopped", "badge"],
    ]);
  });

  it("has Task 5's summaryRow as each row's summary, newest first", async () => {
    const { container } = newPage();
    const jobs = oneOfEach();
    await renderRepairLog(container, view(jobs));
    const shown = rows(container).map(
      (row) => row.querySelector(".list-row-top strong")?.textContent,
    );
    expect(shown).toEqual(jobs.map((j) => summaryRow(j, j.label, NOW, 7)));
    // The forms pinned in Task 5, as they read on the card.
    expect(shown).toEqual([
      "Brain: repairing, try 2 of 7",
      "Hearing (desktop app): fixed at 14:02, 1 try",
      "Voice (background service): worked around at 14:02, 1 try",
      "Notes: gave up at 14:02 after 2 tries",
      "Web search: needs a code fix, found at 14:02",
      "Voice (desktop app): stopped on 2026-12-12 at 09:05 after 1 try",
    ]);
  });

  it("shows the newest 20, then how many older ones `astra repairs` lists", async () => {
    const many = (n: number): Listed[] =>
      Array.from({ length: n }, (_, i) => job({ id: `job-${i}`, label: `Part ${i}` }));
    const older = (container: DomNode): (string | null)[] =>
      [...container.querySelectorAll("article.card > p.muted")].map((p) => p.textContent);

    let { container } = newPage();
    await renderRepairLog(container, view(many(25)));
    expect(rows(container)).toHaveLength(20);
    expect(rows(container)[0]?.querySelector("strong")?.textContent).toMatch(/^Part 0:/);
    expect(rows(container)[19]?.querySelector("strong")?.textContent).toMatch(/^Part 19:/);
    expect(older(container)).toEqual(["5 older repairs: run astra repairs."]);

    ({ container } = newPage());
    await renderRepairLog(container, view(many(21)));
    expect(older(container)).toEqual(["1 older repair: run astra repairs."]);

    ({ container } = newPage());
    await renderRepairLog(container, view(many(20)));
    expect(rows(container)).toHaveLength(20);
    expect(older(container)).toEqual([]);
  });

  it("puts each job's attempts in a details, closed, and open while that job is running", async () => {
    const { container } = newPage();
    await renderRepairLog(container, view(oneOfEach()));
    const [running, fixed] = rows(container);
    for (const row of [running, fixed]) {
      expect(row?.querySelector("details > summary")?.className).toBe("muted");
    }
    expect(running?.querySelector("details > summary")?.textContent).toBe("What she tried (2)");
    expect(running?.querySelector("details")?.open).toBe(true);
    expect(fixed?.querySelector("details > summary")?.textContent).toBe("What she tried (1)");
    expect(fixed?.querySelector("details")?.open).toBe(false);
  });

  it("words each attempt as a sentence, not a number; a wait is its own line and no try", async () => {
    const { container } = newPage();
    const waited = job({
      attempts: [
        attempt(1, "reload", "failed", { verify: { what: "it heard a test phrase", ok: false } }),
        attempt(2, "rebuild", "verified", {
          waitMs: 30_000,
          verify: { what: "a test phrase made in memory", ok: true },
        }),
        attempt(3, "reconnect", "failed"),
        attempt(4, "smaller-brain", "verified", {
          waitMs: 120_000,
          verify: { what: "it loaded and answered a short prompt", ok: true },
        }),
      ],
    });
    await renderRepairLog(container, view([waited]));
    const [row] = rows(container);
    if (row === undefined) throw new Error("no row");
    expect(linesOf(row)).toEqual([
      "Reloaded it; it still didn't work",
      "Waited 30 seconds before trying again",
      "Restarted it; checked with a test phrase made in memory; it worked",
      "Reconnected it; the fix itself failed",
      "Waited 2 minutes before trying again",
      "Switched to a smaller brain; checked that it loaded and answered a short prompt; it worked",
    ]);
    expect(row.querySelector("details > summary")?.textContent).toBe("What she tried (4)");
    for (const line of linesOf(row)) expect(line).not.toMatch(/^\s*(?:\d|try\b|attempt\b)/i);
  });

  it("says a crashed try's fix is not used again until he says so", async () => {
    const { container } = newPage();
    await renderRepairLog(
      container,
      view([job({ outcome: "gave_up", attempts: [attempt(1, "reload", "crashed")] })]),
    );
    const [row] = rows(container);
    if (row === undefined) throw new Error("no row");
    expect(linesOf(row)).toEqual(["Reloaded it; she crashed during it", CRASHED_LINE]);
  });

  it("words a skip counted as a try, once it was held back too long, from the fixed note alone", async () => {
    const { container } = newPage();
    const heldBack = { what: "held back", ok: false, detail: HELD_BACK_NOTE };
    await renderRepairLog(
      container,
      view([
        job({
          outcome: "gave_up",
          attempts: [
            attempt(1, "rebuild-later", "skipped"),
            attempt(2, "rebuild-later", "failed", { verify: heldBack }),
          ],
        }),
      ]),
    );
    const [row] = rows(container);
    if (row === undefined) throw new Error("no row");
    expect(linesOf(row)).toEqual([
      "Restarted it; skipped",
      "Restarted it; held back too long, so it counted as a try",
    ]);
  });

  it("names a brain too slow on this processor as that: no Stopped badge and no Last error (G25)", async () => {
    const slow = job({
      id: "slow",
      target: "brain",
      label: "Brain",
      signature: { target: "brain", errorClass: "too-slow" },
      hintKind: "turn-error",
      host: "daemon",
      outcome: "cancelled",
      fixThatWorked: null,
      attempts: [],
      endedAt: at(14, 5),
      detail: TOO_SLOW_NOTE,
    });
    const stopped = job({ id: "stopped", outcome: "cancelled", detail: "He stopped it." });
    const built = view([slow, stopped]);
    expect(built.jobs[0]).toEqual({
      id: "slow",
      label: "Brain",
      outcome: "too_slow",
      summary: "Brain: too slow on this processor at 14:05, nothing tried",
      startedAt: at(14, 0),
      endedAt: at(14, 5),
      tries: 0,
      lines: [],
    });
    // Any other stopped job is drawn as before.
    expect(built.jobs[1]).toMatchObject({ outcome: "cancelled", detail: "He stopped it." });

    const { container } = newPage();
    await renderRepairLog(container, built);
    const [slowRow, stoppedRow] = rows(container);
    expect(slowRow?.querySelector(".badge")?.textContent).toBe("Too slow");
    expect(slowRow?.textContent).not.toMatch(/Stopped|Last error/);
    expect(slowRow?.querySelector("details")).toBeNull();
    expect(stoppedRow?.querySelector(".badge")?.textContent).toBe("Stopped");
    expect(stoppedRow?.textContent).toContain("Last error: He stopped it.");
  });

  it("shows a job's detail as text: a hostile detail or name makes no element", async () => {
    const { container } = newPage();
    await renderRepairLog(
      container,
      view([
        job({ outcome: "gave_up", detail: HOSTILE, label: "<b>Notes</b>", target: "mcp:notes" }),
      ]),
    );
    expect(container.textContent).toContain(`Last error: ${HOSTILE}`);
    expect(container.textContent).toContain("<b>Notes</b>: gave up");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
  });

  it("draws nothing without a view (no repair log to read), and never piles up on a redraw", async () => {
    const { container } = newPage();
    await renderRepairLog(container, undefined);
    expect(container.children).toHaveLength(0);
    await renderRepairLog(container, view([job()]));
    await renderRepairLog(container, view([job()]));
    expect(container.querySelectorAll("article.card")).toHaveLength(1);
    await renderRepairLog(container, undefined);
    expect(container.children).toHaveLength(0);
  });
});

// ---------- part 3: her code fixes on the card ----------

const DIGEST = "3f9a0c1e7b2d4a6f8e0c2b4d6f8a0c1e3f5a7b9c1d3e5f7a9b0c2d4e6f8a0b1c";
const FIX_DIFF = [
  "--- a/src/core/tools/webSearch.ts",
  "+++ b/src/core/tools/webSearch.ts",
  "@@ -40,3 +40,3 @@",
  "-  return answer.items.map(toResult);",
  "+  return (answer.items ?? []).map(toResult);",
  "",
].join("\n");
const FIX_TEST =
  'import { it } from "vitest";\nit("searches an answer with no items", () => {});\n';
const FIX_NOTE = [
  "Error: TypeError",
  "Frame: src/core/tools/webSearch.ts:42",
  "Try 2 of 10",
  "Checks passed: typecheck, lint, test",
  "",
  "The answer had no items, so map ran on undefined. The change maps an empty list instead.",
].join("\n");
const BRANCH = "astra/fix-fix1abcd";
const TAKES_EFFECT = "Takes effect at her next start.";
const IN_USE = "In use since her last start.";

type ReadyFix = NonNullable<CodeFixView["ready"]>;

function readyPart(over: Partial<ReadyFix> = {}): ReadyFix {
  return {
    diff: FIX_DIFF,
    test: FIX_TEST,
    note: FIX_NOTE,
    checks: ["typecheck", "lint", "test"],
    brain: "Qwen3 8B",
    swallowsError: false,
    digest: DIGEST,
    ...over,
  };
}

/** One of her code-fix jobs as `repair.codeFix.list` sends it: ready, after two tries. */
function fix(over: Partial<CodeFixView> = {}): CodeFixView {
  return {
    id: "fix1abcd",
    state: "ready",
    summary: "Code fix for web search: ready after 2 tries, waiting for your OK",
    tool: "web_search",
    frame: "src/core/tools/webSearch.ts:42",
    errorName: "TypeError",
    tries: [
      { n: 1, result: "failed", stage: "verify", summary: "Her new test still failed." },
      { n: 2, result: "passed", stage: null, summary: null },
    ],
    counted: 2,
    maxAttempts: 10,
    ready: readyPart(),
    ...over,
  };
}

/** The card as main builds it with these code fixes and no part 2 jobs. */
function fixesView(
  jobs: CodeFixView[],
  over: Partial<CodeFixList> = {},
  canRestart = true,
): RepairLogView {
  return {
    ...view([]),
    codeFixes: codeFixCardView({ enabled: true, eligible: true, jobs, ...over }, canRestart),
  };
}

function spyActions(): Record<keyof CodeFixActions, Mock> {
  return {
    onCodeFixApply: vi.fn(),
    onCodeFixUndo: vi.fn(),
    onCodeFixDiscard: vi.fn(),
    onCodeFixStop: vi.fn(),
    onCodeFixTryAgain: vi.fn(),
    onCodeFixRestart: vi.fn(),
  };
}

const fixRow = (container: DomNode, id = "fix1abcd"): DomNode => {
  const row = container.querySelector(`.step-item[data-fix-id='${id}']`);
  if (row === null) throw new Error(`no row for ${id}`);
  return row;
};
const buttonsOf = (node: DomNode): ButtonNode[] =>
  [...node.querySelectorAll("button")] as ButtonNode[];
const labelsOf = (node: DomNode): (string | null)[] => buttonsOf(node).map((b) => b.textContent);
const button = (node: DomNode, label: string): ButtonNode => {
  const found = buttonsOf(node).find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`no ${label} button`);
  return found;
};
/**
 * His own press. happy-dom has no `isTrusted`, so the click is marked trusted as it reaches the
 * button, before the card's listener, the way Chromium marks a real press. Page code cannot do
 * this in Chromium, where `isTrusted` is an unforgeable own property of every event (R65).
 */
const press = (b: ButtonNode): void => {
  const mark: ClickListener = (event) => {
    Object.defineProperty(event, "isTrusted", { value: true });
  };
  b.addEventListener("click", mark, { capture: true });
  try {
    b.click();
  } finally {
    b.removeEventListener("click", mark, { capture: true });
  }
};

describe("her code fixes on the Repair log card (part 3)", () => {
  it("ignores a click no hand made, on every card button; only his own press counts (close round 2, R65)", async () => {
    const { document, container } = newPage();
    const actions = spyActions();
    const applied = fix({
      id: "applied1",
      state: "applied",
      summary: "Code fix for web search: applied",
      applied: { branch: BRANCH, detachedHead: false },
    });
    const working = fix({ id: "working1", state: "working", summary: "Code fix: working" });
    const gaveUp = fix({ id: "gaveup1", state: "gave_up", summary: "Code fix: gave up" });
    await renderRepairLog(container, fixesView([fix(), applied, working, gaveUp]), actions);
    // The near-variant the re-check found: a line elsewhere on the page clicks the drawn Apply.
    (container.querySelector("details[data-part='fix'] .btn-primary") as ButtonNode).click();
    const row = fixRow(container);
    button(row, "Apply").click();
    const win = document.defaultView as unknown as {
      MouseEvent: new (t: string, o: object) => object;
    };
    (button(row, "Apply") as unknown as { dispatchEvent(e: object): void }).dispatchEvent(
      new win.MouseEvent("click", { bubbles: true }),
    );
    button(row, "Discard").click();
    button(row, "Not now").click();
    button(fixRow(container, "applied1"), "Undo").click();
    button(fixRow(container, "applied1"), "Restart now").click();
    button(fixRow(container, "working1"), "Stop").click();
    button(fixRow(container, "gaveup1"), "Try again").click();
    for (const [name, spy] of Object.entries(actions)) expect(spy, name).not.toHaveBeenCalled();
    for (const b of buttonsOf(container)) expect(b.disabled, b.textContent ?? "").toBe(false);
    expect(row.querySelector("details[data-part='fix']")?.open).toBe(true);

    press(button(row, "Apply"));
    expect(actions.onCodeFixApply).toHaveBeenCalledWith("fix1abcd", DIGEST);
  });

  it("a ready code fix shows the diff as text, the test, the note, the checks and Apply/Not now/Discard", async () => {
    const { container } = newPage();
    const actions = spyActions();
    await renderRepairLog(container, fixesView([fix()]), actions);
    const row = fixRow(container);
    expect(row.querySelector(".list-row-top strong")?.textContent).toBe(
      "Code fix for web search: ready after 2 tries, waiting for your OK",
    );
    expect(row.textContent).toContain(
      "What broke: TypeError at src/core/tools/webSearch.ts:42 (in web search)",
    );
    // The exact diff he is asked about, in a <pre>, as text.
    const diff = row.querySelector("pre[data-part='diff']");
    expect(diff?.textContent).toBe(FIX_DIFF);
    expect(diff?.children).toHaveLength(0);
    expect(row.querySelector("pre[data-part='test']")?.textContent).toBe(FIX_TEST);
    expect(row.querySelector("pre[data-part='note']")?.textContent).toBe(FIX_NOTE);
    expect(row.textContent).toContain("Checks passed: typecheck, lint, test");
    expect(row.textContent).toContain("Written by Qwen3 8B");
    expect(row.querySelector(".badge.critical")).toBeNull();
    // Each try's summary, in a details.
    expect(row.querySelector("details[data-part='tries'] > summary")?.textContent).toBe(
      "What she tried (2)",
    );
    expect(
      [...row.querySelectorAll("details[data-part='tries'] > div")].map((d) => d.textContent),
    ).toEqual(["Try 1: Her new test still failed.", "Try 2: it passed every check"]);
    expect(labelsOf(row)).toEqual(["Apply", "Not now", "Discard"]);

    // Apply sends back the digest of the fix this row shows; one press only.
    press(button(row, "Apply"));
    press(button(row, "Apply"));
    expect(actions.onCodeFixApply).toHaveBeenCalledTimes(1);
    expect(actions.onCodeFixApply).toHaveBeenCalledWith("fix1abcd", DIGEST);
    for (const b of buttonsOf(row)) expect(b.disabled).toBe(true);

    await renderRepairLog(container, fixesView([fix()]), actions);
    press(button(fixRow(container), "Discard"));
    expect(actions.onCodeFixDiscard).toHaveBeenCalledWith("fix1abcd");
  });

  it("swallowsError shows the red badge", async () => {
    const { container } = newPage();
    await renderRepairLog(
      container,
      fixesView([fix({ ready: readyPart({ swallowsError: true }) })]),
      spyActions(),
    );
    const badge = fixRow(container).querySelector(".list-row-top .badge.critical");
    expect(badge?.textContent).toBe("Swallows an error");
  });

  it("an applied fix on a detached HEAD shows the detached note, Undo and Restart now", async () => {
    const applied = fix({
      state: "applied",
      summary: "Code fix for web search: applied",
      applied: { branch: BRANCH, detachedHead: true },
    });
    let { container } = newPage();
    const actions = spyActions();
    await renderRepairLog(container, fixesView([applied]), actions);
    let row = fixRow(container);
    expect(row.textContent).toContain(TAKES_EFFECT);
    expect(row.textContent).toContain(detachedNote(BRANCH));
    // The diff waited for his OK; once applied it is not drawn again.
    expect(row.querySelector("pre")).toBeNull();
    expect(labelsOf(row)).toEqual(["Undo", "Restart now"]);
    press(button(row, "Undo"));
    expect(actions.onCodeFixUndo).toHaveBeenCalledWith("fix1abcd");
    await renderRepairLog(container, fixesView([applied]), actions);
    press(button(fixRow(container), "Restart now"));
    expect(actions.onCodeFixRestart).toHaveBeenCalledTimes(1);

    // On a branch, no note; attached to a separate daemon, no Restart now.
    ({ container } = newPage());
    await renderRepairLog(
      container,
      fixesView([{ ...applied, applied: { branch: BRANCH, detachedHead: false } }], {}, false),
      actions,
    );
    row = fixRow(container);
    expect(row.textContent).toContain(TAKES_EFFECT);
    expect(row.textContent).not.toContain(detachedNote(BRANCH));
    expect(labelsOf(row)).toEqual(["Undo"]);
  });

  it("an applied fix he undid offers no Undo again", async () => {
    const { container } = newPage();
    await renderRepairLog(
      container,
      fixesView([
        fix({
          state: "applied",
          summary: "Code fix for web search: applied, then undone",
          applied: { branch: BRANCH, detachedHead: false },
          undone: { commit: "0badc0de" },
        }),
      ]),
      spyActions(),
    );
    const row = fixRow(container);
    expect(row.textContent).toContain("Undone. That takes effect at her next start.");
    expect(labelsOf(row)).toEqual(["Restart now"]);
  });

  it("an undo she has started without says so and offers no Restart now (T12-288)", async () => {
    const undone = (inEffect: boolean | undefined): CodeFixView =>
      fix({
        state: "applied",
        summary: "Code fix for web search: applied, then undone",
        applied: { branch: BRANCH, detachedHead: false, inEffect: true },
        undone: { commit: "0badc0de", ...(inEffect === undefined ? {} : { inEffect }) },
      });
    const shown = async (job: CodeFixView): Promise<DomNode> => {
      const { container } = newPage();
      await renderRepairLog(container, fixesView([job]), spyActions());
      return fixRow(container);
    };
    let row = await shown(undone(true));
    expect(row.textContent).toContain("Undone. Out of use since her last start.");
    expect(row.textContent).not.toContain("That takes effect at her next start.");
    expect(labelsOf(row)).toEqual([]);
    for (const notYet of [false, undefined]) {
      row = await shown(undone(notYet));
      expect(row.textContent).toContain("Undone. That takes effect at her next start.");
      expect(labelsOf(row)).toEqual(["Restart now"]);
    }
  });

  it("an undone fix on a detached HEAD says the undo is on no branch either (T12-297)", async () => {
    const { container } = newPage();
    await renderRepairLog(
      container,
      fixesView([
        fix({
          state: "applied",
          summary: "Code fix for web search: applied, then undone",
          applied: { branch: BRANCH, detachedHead: true },
          undone: { commit: "0badc0de" },
        }),
      ]),
      spyActions(),
    );
    const row = fixRow(container);
    expect(row.textContent).toContain(detachedNote(BRANCH));
    expect(row.textContent).toContain(detachedUndoneNote());
    expect(detachedUndoneNote()).toBe(
      "Your folder isn't on a branch, so the commit that undoes it is on no branch either.",
    );
  });

  it("shows every hidden character in the diff, the test and the note, so he sees what is there (T12-299)", async () => {
    const { container } = newPage();
    const tricky = "if (isAdmin) {\u202E } \u2066// check\u2069\u200B\r\n\tok();\u2028\u0007";
    await renderRepairLog(
      container,
      fixesView([fix({ ready: readyPart({ diff: tricky, test: `a\u200Db`, note: `x\uFEFFy` }) })]),
      spyActions(),
    );
    const row = fixRow(container);
    expect(row.querySelector("pre[data-part='diff']")?.textContent).toBe(
      "if (isAdmin) {⟨U+202E⟩ } ⟨U+2066⟩// check⟨U+2069⟩⟨U+200B⟩⟨U+000D⟩\n\tok();⟨U+2028⟩⟨U+0007⟩",
    );
    expect(row.querySelector("pre[data-part='test']")?.textContent).toBe("a⟨U+200D⟩b");
    expect(row.querySelector("pre[data-part='note']")?.textContent).toBe("x⟨U+FEFF⟩y");
  });

  it("an applied fix she already runs says it is in use, keeps Undo and offers no Restart now (R54)", async () => {
    const applied = (inEffect: boolean | undefined): CodeFixView =>
      fix({
        state: "applied",
        summary: "Code fix for web search: applied",
        applied: {
          branch: BRANCH,
          detachedHead: false,
          ...(inEffect === undefined ? {} : { inEffect }),
        },
      });
    const shown = async (job: CodeFixView): Promise<DomNode> => {
      const { container } = newPage();
      await renderRepairLog(container, fixesView([job]), spyActions());
      return fixRow(container);
    };

    let row = await shown(applied(true));
    expect(row.textContent).toContain(IN_USE);
    expect(row.textContent).not.toContain(TAKES_EFFECT);
    expect(labelsOf(row)).toEqual(["Undo"]);

    // Not yet in the code she runs, or a daemon that cannot tell: her next start brings it.
    for (const notYet of [false, undefined]) {
      row = await shown(applied(notYet));
      expect(row.textContent).toContain(TAKES_EFFECT);
      expect(row.textContent).not.toContain(IN_USE);
      expect(labelsOf(row)).toEqual(["Undo", "Restart now"]);
    }
  });

  it("queued and working show the try line and Stop; declined and gave_up show Try again", async () => {
    const { container } = newPage();
    const actions = spyActions();
    const working = fix({
      id: "working1",
      state: "working",
      summary: "Code fix for web search: working on try 2",
      tries: [
        { n: 1, result: "failed", stage: "brain", summary: "Her brain's answer was not a patch." },
        { n: 2, result: null, stage: null, summary: null },
      ],
      counted: 1,
    });
    const queued = fix({
      id: "queued1",
      state: "queued",
      summary: "Code fix for web search: queued at 14:02",
      tries: [],
      counted: 0,
    });
    // After his Try again: three tries on record, none of them counted any more.
    const again = fix({
      id: "again1",
      state: "queued",
      summary: "Code fix for web search: queued at 15:30",
      tries: [1, 2, 3].map((n) => ({
        n,
        result: "failed" as const,
        stage: "verify" as const,
        summary: "Her new test still failed.",
      })),
      counted: 0,
    });
    const declined = fix({
      id: "declined1",
      state: "declined",
      summary: "Code fix for web search: discarded at 14:30",
    });
    const gaveUp = fix({
      id: "gaveup1",
      state: "gave_up",
      summary: "Code fix for web search: gave up at 15:10 after 10 tries",
    });
    const stopped = fix({
      id: "stopped1",
      state: "cancelled",
      summary: "Code fix for web search: stopped at 15:20 after 1 try",
    });
    await renderRepairLog(
      container,
      fixesView([working, queued, again, declined, gaveUp, stopped], {
        waiting: "She waits until you're away.",
      }),
      actions,
    );
    // The try line (R53), from the counted tries and the limit.
    const tryLines: [string, string][] = [
      ["working1", "Trying to fix it: try 2 of 10."],
      ["queued1", "Waiting: 0 of 10 tries used so far."],
      ["again1", "Waiting: 0 of 10 tries used so far."],
    ];
    for (const [id, line] of tryLines) {
      const row = fixRow(container, id);
      expect(row.textContent).toContain(line);
      expect(labelsOf(row)).toEqual(["Stop"]);
      // Only what waited for his OK carries the diff.
      expect(row.querySelector("pre")).toBeNull();
    }
    // Open while she is working on it, so what she is doing is on show.
    expect(fixRow(container, "working1").querySelector("details[data-part='tries']")?.open).toBe(
      true,
    );
    expect(
      [...fixRow(container, "working1").querySelectorAll("details[data-part='tries'] > div")].map(
        (d) => d.textContent,
      ),
    ).toEqual(["Try 1: Her brain's answer was not a patch.", "Try 2: still going"]);
    expect(fixRow(container, "queued1").querySelector("details[data-part='tries']")).toBeNull();
    for (const id of ["declined1", "gaveup1"]) {
      expect(labelsOf(fixRow(container, id))).toEqual(["Try again"]);
    }
    expect(labelsOf(fixRow(container, "stopped1"))).toEqual([]);
    expect(container.textContent).toContain("She waits until you're away.");

    press(button(fixRow(container, "working1"), "Stop"));
    press(button(fixRow(container, "gaveup1"), "Try again"));
    expect(actions.onCodeFixStop).toHaveBeenCalledWith("working1");
    expect(actions.onCodeFixTryAgain).toHaveBeenCalledWith("gaveup1");
  });

  it.each([
    ["off", { enabled: false, eligible: false, reason: "Self-repair is turned off in settings." }],
    [
      "not eligible here",
      { enabled: true, eligible: false, reason: "Code fixes only run on Linux for now." },
    ],
  ])(
    "when her code fixes are %s (D12), the list's reason and no code-fix buttons",
    async (_name, state) => {
      const { container } = newPage();
      const applied = fix({
        id: "applied1",
        state: "applied",
        summary: "Code fix for web search: applied",
        applied: { branch: BRANCH, detachedHead: true },
      });
      await renderRepairLog(container, fixesView([fix(), applied], state), spyActions());
      expect(container.querySelector("[data-section='code-fixes'] p.muted")?.textContent).toBe(
        state.reason,
      );
      expect(fixRow(container).textContent).toContain(FIX_DIFF.split("\n")[0] ?? "");
      expect(container.querySelectorAll("button")).toHaveLength(0);
    },
  );

  it("everything from her code-fix log is text: markup in it makes no element", async () => {
    const { container } = newPage();
    const hostile = fix({
      tool: HOSTILE,
      frame: `<b>src/x.ts:1</b>`,
      errorName: "<i>TypeError</i>",
      detail: HOSTILE,
      tries: [{ n: 1, result: "failed", stage: "verify", summary: HOSTILE }],
      ready: readyPart({
        diff: `${FIX_DIFF}+  // ${HOSTILE}\n`,
        test: `// ${HOSTILE}\n`,
        note: `${HOSTILE}\n\n<script>alert(1)</script>`,
        checks: [HOSTILE],
        brain: "<u>brain</u>",
      }),
    });
    await renderRepairLog(container, fixesView([hostile]), spyActions());
    const row = fixRow(container);
    expect(row.querySelector("pre[data-part='diff']")?.textContent).toContain(HOSTILE);
    expect(row.textContent).toContain(`Last error: ${HOSTILE}`);
    for (const tag of ["img", "b", "i", "u", "script"]) {
      expect(container.querySelector(tag)).toBeNull();
    }
  });

  it("Not now folds the row for this session, sends nothing, and keeps it folded when drawn again", async () => {
    const { container } = newPage();
    const actions = spyActions();
    const later = fix({ id: "notnow01" });
    await renderRepairLog(container, fixesView([later]), actions);
    const body = (): DomNode | null =>
      fixRow(container, "notnow01").querySelector("details[data-part='fix']");
    expect(body()?.open).toBe(true);
    press(button(fixRow(container, "notnow01"), "Not now"));
    expect(body()?.open).toBe(false);
    // Folded, not gone: the summary row stays, and his OK is still one click away.
    expect(fixRow(container, "notnow01").querySelector(".list-row-top strong")?.textContent).toBe(
      later.summary,
    );
    for (const spy of Object.values(actions)) expect(spy).not.toHaveBeenCalled();
    // Unfolded by hand, Apply and Discard still work.
    for (const b of buttonsOf(fixRow(container, "notnow01"))) expect(b.disabled).toBe(false);
    await renderRepairLog(container, fixesView([later]), actions);
    expect(body()?.open).toBe(false);
  });

  it("says nothing has needed repairing only when there is no code fix either", async () => {
    const { container } = newPage();
    await renderRepairLog(container, fixesView([fix()]), spyActions());
    expect(container.textContent).not.toContain(EMPTY);
  });
});

describe("the view main builds from repair.codeFix.list", () => {
  it("reads only the daemon's answer, leaving out a job it cannot read", () => {
    expect(readCodeFixList(null)).toBeNull();
    expect(readCodeFixList({ enabled: true, jobs: [] })).toBeNull();
    const list = readCodeFixList({
      enabled: true,
      eligible: true,
      jobs: [fix(), { id: "odd", state: "melted" }, { ...fix({ id: "extra" }), stray: "<b>x</b>" }],
    });
    expect(list?.jobs.map((j) => j.id)).toEqual(["fix1abcd", "extra"]);
    expect(list?.jobs[1]).not.toHaveProperty("stray");
    // Whether an applied fix is in the code she runs comes through as her daemon judged it.
    const applied = fix({
      state: "applied",
      applied: { branch: BRANCH, detachedHead: false, inEffect: true },
    });
    const read = readCodeFixList({ enabled: true, eligible: true, jobs: [applied] });
    expect(read?.jobs[0]?.applied?.inEffect).toBe(true);
  });

  it("carries the fix only while it waits for his OK, words the detached note in main, and says if Restart now may show", () => {
    const card = codeFixCardView(
      {
        enabled: true,
        eligible: true,
        jobs: [
          fix(),
          fix({
            id: "applied1",
            state: "applied",
            applied: { branch: BRANCH, detachedHead: true },
          }),
          fix({ id: "declined1", state: "declined" }),
        ],
      },
      false,
    );
    expect(card.canRestart).toBe(false);
    expect(card).not.toHaveProperty("off");
    const [ready, applied, declined] = card.jobs;
    expect(ready?.ready?.digest).toBe(DIGEST);
    expect(applied).not.toHaveProperty("ready");
    expect(applied?.detachedNote).toBe(detachedNote(BRANCH));
    expect(applied).not.toHaveProperty("detachedUndoneNote");
    expect(ready?.counted).toBe(2);
    // Her tool in the summary's plain words, worded here (T12-298).
    expect(ready?.toolWords).toBe("web search");
    expect(
      codeFixCardView({ enabled: true, eligible: true, jobs: [fix({ tool: "<b>x</b>" })] }, false)
        .jobs[0]?.toolWords,
    ).toBe("one of my tools");
    expect(declined).not.toHaveProperty("ready");
    expect(declined).not.toHaveProperty("detachedNote");
  });

  it("is off with the list's reason whenever her code fixes do not run", () => {
    const off = codeFixCardView(
      { enabled: true, eligible: false, reason: "Code fixes need her scratch folder.", jobs: [] },
      true,
    );
    expect(off.off).toBe("Code fixes need her scratch folder.");
  });
});

describe("a repair log that does not answer (Minor 3)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the card an unavailable view within the wait, so the snapshot is never held up", async () => {
    vi.useFakeTimers();
    let settled = false;
    const read = readRepairLog(() => new Promise<unknown>(() => undefined)).then((v) => {
      settled = true;
      return v;
    });
    await vi.advanceTimersByTimeAsync(REPAIR_LOG_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const shown = await read;
    expect(shown).toEqual({
      enabled: true,
      safeMode: false,
      jobs: [],
      older: 0,
      unavailable: true,
    });
    expect(REPAIR_LOG_WAIT_MS).toBeGreaterThanOrEqual(2_000);
    expect(REPAIR_LOG_WAIT_MS).toBeLessThanOrEqual(3_000);
  });

  it("an answer in time is the log as before, and no timer is left behind", async () => {
    vi.useFakeTimers();
    const shown = await readRepairLog(() =>
      Promise.resolve({ jobs: [], enabled: true, safeMode: false, maxAttempts: 5 }),
    );
    expect(shown).toMatchObject({ enabled: true, jobs: [], older: 0 });
    expect(shown?.unavailable).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the card says so, and shows no jobs", async () => {
    const { container } = newPage();
    await renderRepairLog(container, {
      enabled: true,
      safeMode: false,
      jobs: [],
      older: 0,
      unavailable: true,
    });
    const said = [...container.querySelectorAll("article.card p.muted")].map((p) => p.textContent);
    expect(said).toEqual([UNAVAILABLE]);
    expect(rows(container)).toHaveLength(0);
  });
});

describe("a repair log that could not be read (Minor 5)", () => {
  it("the view carries it from repair.list, and the card says why instead of an empty log", async () => {
    const list = readRepairList({
      jobs: [],
      enabled: true,
      safeMode: false,
      maxAttempts: 5,
      historyUnreadable: true,
    });
    expect(list?.historyUnreadable).toBe(true);
    const shown = list === null ? undefined : repairLogView(list, NOW);
    expect(shown?.historyUnreadable).toBe(true);
    const { container } = newPage();
    await renderRepairLog(container, shown);
    const said = [...container.querySelectorAll("article.card p.muted")].map((p) => p.textContent);
    expect(said).toEqual([UNREADABLE]);
  });

  it("a daemon that does not say is read as before", () => {
    const list = readRepairList({ jobs: [], enabled: true, safeMode: false, maxAttempts: 5 });
    expect(list).not.toHaveProperty("historyUnreadable");
    expect(list === null ? null : repairLogView(list, NOW)).not.toHaveProperty("historyUnreadable");
  });
});

describe("the view main builds from repair.list", () => {
  const answer = (jobs: unknown[]): Record<string, unknown> => ({
    jobs,
    enabled: true,
    safeMode: false,
    maxAttempts: 5,
  });

  it("reads only the daemon's answer; anything else gives no view", () => {
    expect(readRepairList(null)).toBeNull();
    expect(readRepairList({ jobs: 3, enabled: true, safeMode: false, maxAttempts: 5 })).toBeNull();
    expect(
      readRepairList({ jobs: [], enabled: "yes", safeMode: false, maxAttempts: 5 }),
    ).toBeNull();
    expect(readRepairList(answer([job()]))?.jobs).toEqual([job()]);
    // A job it cannot read is left out, not drawn half.
    expect(readRepairList(answer([{ id: 7 }, job()]))?.jobs).toEqual([job()]);
  });

  it("is built from journal fields, the label and maxAttempts; free text beyond `detail` stays out", () => {
    const hostile = job({
      hintKind: "SYSTEM: hint text",
      outcome: "gave_up",
      attempts: [
        attempt(1, "reload", "failed", {
          verify: { what: "verify said hi", ok: false, detail: "VERIFY DETAIL" },
        }),
        attempt(2, "a fix id nobody knows", "failed"),
      ],
      codeSuspect: { errorClass: "programming", topFrame: "TOP FRAME at src/x.ts:1" },
      detail: "THE DETAIL",
    });
    const built = repairLogView(
      { jobs: [hostile], enabled: true, safeMode: false, maxAttempts: 5 },
      NOW,
    );
    const text = JSON.stringify(built);
    for (const free of [
      "SYSTEM: hint text",
      "verify said hi",
      "VERIFY DETAIL",
      "TOP FRAME",
      "a fix id nobody knows",
    ]) {
      expect(text).not.toContain(free);
    }
    expect(built.jobs[0]).toEqual({
      id: "job-1",
      label: "Hearing (desktop app)",
      outcome: "gave_up",
      summary: "Hearing (desktop app): gave up at 14:02 after 2 tries",
      startedAt: at(14, 0),
      endedAt: at(14, 2),
      tries: 2,
      lines: ["Reloaded it; it still didn't work", "Repaired it; the fix itself failed"],
      detail: "THE DETAIL",
    });
  });

  it("caps the always-shown Last error to its first line, about 200 characters; the rest stays in the report", async () => {
    const long = `${"x".repeat(150)} ${"y".repeat(150)}`;
    const loader = `${long}\n    at load (src/core/engine.ts:120)\n    at run (src/core/engine.ts:300)`;
    const jobs = [
      job({ id: "long", outcome: "gave_up", detail: loader }),
      job({ id: "two-lines", outcome: "gave_up", detail: "\nError: it exited\r\nexit code 3" }),
      job({ id: "short", outcome: "gave_up", detail: "Error: it exited" }),
      job({ id: "blank", outcome: "gave_up", detail: " \n " }),
    ];
    const built = repairLogView({ jobs, enabled: true, safeMode: false, maxAttempts: 5 }, NOW);
    const [cut, firstLine, short, blank] = built.jobs;
    expect(cut?.detail).toBe(`${long.slice(0, 199)}…`);
    expect([...(cut?.detail ?? "")]).toHaveLength(200);
    expect(firstLine?.detail).toBe("Error: it exited…");
    expect(short?.detail).toBe("Error: it exited");
    expect(blank).not.toHaveProperty("detail");
    // All of it is still in the notification (and `astra repairs`).
    expect(repairNotice(answer(jobs), "long")).toContain("at run (src/core/engine.ts:300)");

    const { container } = newPage();
    await renderRepairLog(container, built);
    const shown = [...container.querySelectorAll(".step-item > div.muted")].map(
      (d) => d.textContent,
    );
    expect(shown).toEqual([
      `Last error: ${long.slice(0, 199)}…`,
      "Last error: Error: it exited…",
      "Last error: Error: it exited",
    ]);
  });

  it("sends the page the newest 20 jobs and only a count of the rest: their detail stays in main", () => {
    const jobs = Array.from({ length: 25 }, (_, i) =>
      job({ id: `job-${i}`, detail: `DETAIL ${i}` }),
    );
    const built = repairLogView({ jobs, enabled: true, safeMode: false, maxAttempts: 5 }, NOW);
    expect(built.jobs.map((j) => j.id)).toEqual(jobs.slice(0, 20).map((j) => j.id));
    expect(built.older).toBe(5);
    expect(JSON.stringify(built)).not.toContain("DETAIL 20");
  });

  it("gives the notice for one job as its plainReport, and nothing for a job it does not hold", () => {
    const gaveUp = job({ id: "g", outcome: "gave_up", detail: HOSTILE });
    expect(repairNotice(answer([gaveUp]), "g")).toBe(plainReport(gaveUp, gaveUp.label, 5));
    expect(repairNotice(answer([gaveUp]), "other")).toBeNull();
    // A job that has not given up or found a bug has no report to notify.
    expect(repairNotice(answer([job({ id: "f" })]), "f")).toBeNull();
    expect(repairNotice("not a list", "g")).toBeNull();
  });

  it("attached, the notice comes from her repair log in time, or in fixed words when it cannot be read", async () => {
    const gaveUp = job({ id: "g", outcome: "gave_up", detail: HOSTILE });
    const clock = new FakeRepairClock(NOW);
    await expect(
      attachedRepairNotice(() => Promise.resolve(answer([gaveUp])), "g", clock),
    ).resolves.toBe(plainReport(gaveUp, gaveUp.label, 5));
    await expect(
      attachedRepairNotice(() => Promise.resolve(answer([job({ id: "f" })])), "f", clock),
    ).resolves.toBeNull();
    const closed = (): Promise<unknown> =>
      Promise.reject(new Error("Daemon IPC connection closed."));
    await expect(attachedRepairNotice(closed, "g", clock)).resolves.toBe(REPAIR_NOTICE_UNREAD);

    let shown: string | null | undefined;
    void attachedRepairNotice(() => new Promise(() => undefined), "g", clock).then(
      (text) => (shown = text),
    );
    await clock.advance(REPAIR_CALL_DEADLINE_MS - 1);
    expect(shown).toBeUndefined();
    await clock.advance(1);
    expect(shown).toBe(REPAIR_NOTICE_UNREAD);
    expect(REPAIR_NOTICE_UNREAD).not.toContain(HOSTILE);
    expect(clock.pendingSleeps()).toBe(0);
  });
});

/** Her in-process engine for the brain target: a reload can be held; her chosen brain stays broken. */
class FakeEngine implements EngineForRepair {
  restingForGame = false;
  downloadPaused = false;
  needsGraphicsCard = false;
  reloadGate: Promise<void> | null = null;
  repairReload(): Promise<void> {
    return this.reloadGate ?? Promise.resolve();
  }
  repairVerify(): Promise<boolean> {
    return Promise.resolve(false);
  }
  rehashBrainFile(): Promise<"match" | "mismatch-removed" | "no-pin"> {
    return Promise.resolve("no-pin");
  }
  override: ResolvedModel | null = null;
  setRepairOverride(model: ResolvedModel | null): void {
    this.override = model;
  }
  smallerOnDisk(): Promise<ResolvedModel | null> {
    return Promise.resolve(null);
  }
  endRepairOverride(): Promise<void> {
    return Promise.resolve();
  }
}

/** What one exchange in her window's log holds, as far as its caution goes. */
type Exchange = { reply: string; isError: boolean; caution: string | null };

/** Draws the log's entries as her window does (`herItem`), replacing what was there. */
async function renderLog(
  document: Window["document"],
  log: Container,
  exchanges: Exchange[],
): Promise<void> {
  const herItem = await herItemOf();
  log.replaceChildren(
    ...exchanges.map((exchange) => {
      const words = document.createElement("div");
      words.className = exchange.isError ? "reply is-error" : "reply";
      words.textContent = exchange.reply;
      const meta = document.createElement("div");
      meta.className = "log-meta";
      return herItem(words, exchange.caution, meta);
    }),
  );
}

const cautionsIn = (log: DomNode): DomNode[] => [...log.querySelectorAll("p.caution")];

describe("the caution: only a turn her broken brain failed carries one", () => {
  it("an MCP give-up is a desktop notification, and lands in no entry as a caution", async () => {
    const rig = await makeRig({ servers: [{ id: "notes", name: "Notes" }] });
    rig.hub.servers = [];
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    const part = {
      id: { kind: "mcp", serverId: "notes" } as const,
      probe: () => Promise.resolve({ state: "broken" as const, errorClass: "exit" as const }),
      fixes: () => [
        { id: "reconnect", gpu: false, restartType: true, run: () => Promise.resolve() },
      ],
      verify: () =>
        Promise.resolve({
          ok: false,
          what: "it reconnected and listed its tools",
          detail: HOSTILE,
        }),
      verifyUsesGpu: false,
      verifyTimeoutMs: 60_000,
    };
    rig.handle.supervisor.addTarget(part);
    const ended = nextEvent(rig, (e) => e.phase === "gave_up");
    rig.handle.hint({ kind: "tool-failed", target: part.id });
    await settle(rig, ended);
    const [gaveUp] = await rig.handle.journal.jobs();
    if (gaveUp === undefined) throw new Error("no job");
    expect(rig.notices).toEqual([plainReport(gaveUp, "Notes", 3)]);
    expect(rig.cautions).toEqual([]);

    // A reply he was reading while it gave up: its entry keeps whatever caution its turn raised.
    const { document, container: log } = newPage();
    await renderLog(document, log, [
      { reply: "Here is the file.", isError: false, caution: rig.cautions.at(-1) ?? null },
    ]);
    expect(cautionsIn(log)).toHaveLength(0);
  });

  it("a failed turn carries exactly one, in its own entry, and still one when the log is drawn again", async () => {
    const engine = new FakeEngine();
    let release: () => void = () => undefined;
    engine.reloadGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await makeRig({ engine });
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();

    // The first failure: nothing is known yet, so that turn says nothing more than its error.
    const reloading = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "attempt");
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    expect(rig.cautions).toEqual([]);
    await driveUntil(rig, reloading);

    // A turn that fails while the repair runs: said at once, while that turn is on screen.
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    const running = rig.handle.supervisor.state().jobs.find((j) => j.target === "brain");
    if (running === undefined) throw new Error("no brain job");
    expect(rig.cautions).toEqual([plainSummary(running, "my brain")]);
    expect(rig.cautions).toEqual(["I'm repairing my brain."]);
    expect(rig.notices).toEqual([]);

    const { document, container: log } = newPage();
    const exchanges: Exchange[] = [
      { reply: "Morning.", isError: false, caution: null },
      {
        reply: "Something went wrong: load failed",
        isError: true,
        caution: rig.cautions.at(-1) ?? null,
      },
    ];
    await renderLog(document, log, exchanges);
    for (let drawn = 1; drawn <= 2; drawn += 1) {
      const cautions = cautionsIn(log);
      expect(cautions, `drawn ${drawn}`).toHaveLength(1);
      const [caution] = cautions;
      const entry = caution?.parentElement;
      expect(entry?.className).toBe("log-her");
      // Its own slot: after her words, before the time and Copy; never an entry of its own.
      expect([...(entry?.children ?? [])].map((child) => child.className)).toEqual([
        "reply is-error",
        "caution",
        "log-meta",
      ]);
      expect(caution?.textContent).toBe("I'm repairing my brain.");
      await renderLog(document, log, exchanges);
    }

    // When the repair gives up, the report is a notification; the next failed turn says so.
    const gaveUp = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "gave_up");
    release();
    await settle(rig, gaveUp);
    const job = (await rig.handle.journal.jobs()).find((j) => j.target === "brain");
    if (job === undefined) throw new Error("no brain job");
    expect(rig.notices).toEqual([plainReport(job, "Brain", 3)]);
    expect(rig.cautions).toHaveLength(1);
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    expect(rig.cautions).toEqual(["I'm repairing my brain.", plainSummary(job, "my brain")]);
    expect(rig.cautions[1]).toMatch(/^I couldn't get my brain working again: I tried 3 fixes over/);
  });

  it("a brain repair that ended because she works again raises none on a later failed turn (NB3)", async () => {
    const rig = await makeRig({ engine: new FakeEngine() });
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    // A turn fails while his next one is under way: the repair waits for that turn. Only its
    // gate reads whether a turn runs, so the first reading is the job waiting there.
    let active = true;
    let gateSawTurn: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => {
      gateSawTurn = resolve;
    });
    Object.defineProperty(rig.state, "turnActive", {
      configurable: true,
      get: () => {
        if (active) gateSawTurn();
        return active;
      },
    });
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    await driveUntil(rig, waiting);
    // That turn goes well: her brain answered, then the turn ends.
    const ended = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "cancelled");
    rig.brainSinks.at(-1)?.turnOk();
    active = false;
    await settle(rig, ended);
    const job = rig.handle.supervisor.state().jobs.find((j) => j.target === "brain");
    expect(job?.detail).toBe(WORKS_NOW_NOTE);
    expect(rig.notices).toEqual([]);
    // Nothing was found broken, so a later failed turn carries no caution about it.
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    expect(rig.cautions).toEqual([]);
  });

  it("a good turn while a brain repair's try runs ends the job before its next fix, unreported", async () => {
    const engine = new FakeEngine();
    let release: () => void = () => undefined;
    engine.reloadGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await makeRig({ engine });
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    const reloading = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "attempt");
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    await driveUntil(rig, reloading);
    await rig.clock.advance(1_000);
    // Her next reply works while the reload is still under way.
    rig.brainSinks.at(-1)?.turnOk();
    const ended = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "cancelled");
    release();
    await settle(rig, ended);
    const job = rig.handle.supervisor.state().jobs.find((j) => j.target === "brain");
    expect(job?.detail).toBe(WORKS_NOW_NOTE);
    expect(job?.attempts).toHaveLength(1);
    expect(rig.notices).toEqual([]);
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    expect(rig.cautions).toEqual([]);
  });

  it("a turn error with self-repair off, or from a brain that is not hers, raises none", async () => {
    const rig = await makeRig({ engine: new FakeEngine() });
    await rig.config.update({ selfRepair: { enabled: true, maxAttempts: 3 } });
    await rig.start();
    await settle(
      rig,
      (async () => {
        const ended = nextEvent(rig, (e) => e.kind === "brain" && e.phase === "gave_up");
        rig.handle.hint({ kind: "turn-error", errorClass: "load" });
        await ended;
      })(),
    );
    await rig.config.update({ selfRepair: { enabled: false, maxAttempts: 10 } });
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    await rig.config.update({
      selfRepair: { enabled: true, maxAttempts: 10 },
      inference: { ...rig.config.value.inference, provider: "openai-compatible" },
    });
    rig.handle.hint({ kind: "turn-error", errorClass: "load" });
    expect(rig.cautions).toEqual([]);
  });

  it("every repair:changed also reaches the hook of the app that hosts the daemon", async () => {
    const rig: Rig = await makeRig({ servers: [{ id: "files", name: "Files server" }] });
    rig.hub.pause("files");
    await rig.start();
    await settle(
      rig,
      nextEvent(rig, (e) => e.phase === "fixed"),
    );
    expect(rig.changes.map((e) => e.phase)).toEqual(["started", "attempt", "fixed"]);
    expect(rig.changes).toEqual(rig.events());
  });
});

describe("the card is live on the Workbench page", () => {
  it("repair:changed reads the log again: Repairing…, then Fixed; nothing else is redrawn", async () => {
    const live: { controller: WorkbenchController | null } = { controller: null };
    page = await openWorkbenchPage({
      daemon: { selfRepair: { onChanged: () => live.controller?.repairsChanged() } },
      deps: ({ daemon }) => ({ repairList: () => daemon.invokeRpc("repair.list") }),
    });
    live.controller = page.controller;
    const card = (): string => {
      const shown = page?.queryAll("#panel-missions article.card[data-panel='repairs']")[0];
      return shown === undefined ? "" : (page?.text(shown) ?? "");
    };
    // With nothing to repair the log is one line of the list, opened by a press.
    const entry = page.queryAll("#panel-missions .task[data-key='repairs']")[0];
    if (!entry) throw new Error("the list has no line for her repair log");
    page.click(entry);
    expect(card()).toContain(EMPTY);
    // What the page read to draw itself once; a repair change reads only the card's snapshot.
    const policyReads = page.calls("studio:policy-snapshot").length;

    const record = (r: Record<string, unknown>): Promise<unknown> =>
      page?.daemon.invokeRpc("repair.record", { record: r }) ?? Promise.resolve();
    const start = Date.now();
    await record({
      t: "job-start",
      jobId: "d1",
      target: "hearing:desktop",
      signature: { target: "hearing:desktop", errorClass: "exit" },
      hintKind: "hearing-error",
      host: "desktop",
      at: start,
    });
    await record({ t: "attempt-start", jobId: "d1", n: 1, fix: "rebuild", waitMs: 0, at: start });
    await page.settle();
    expect(card()).toContain("Hearing (desktop app): repairing, try 1 of 10");
    expect(card()).toContain("Repairing…");
    const attempts = (): { open: boolean } | undefined =>
      page?.queryAll("#panel-missions .step-item[data-job-id='d1'] details")[0] as
        { open: boolean } | undefined;
    // Open while she is trying.
    expect(attempts()?.open).toBe(true);

    await record({
      t: "attempt-end",
      jobId: "d1",
      n: 1,
      result: "verified",
      verify: { what: "it heard a test phrase", ok: true },
      at: start,
    });
    await record({
      t: "job-end",
      jobId: "d1",
      outcome: "fixed",
      fixThatWorked: "rebuild",
      at: start,
    });
    await page.settle();
    expect(card()).toMatch(/Hearing \(desktop app\): fixed (?:on [\d-]+ )?at \d\d:\d\d, 1 try/);
    expect(card()).toContain("Fixed");
    expect(card()).not.toContain("Repairing…");
    // He was watching it: still open once it is done.
    expect(attempts()?.open).toBe(true);
    expect(page.calls("mc:snapshot").length).toBeGreaterThanOrEqual(3);
    expect(page.calls("studio:policy-snapshot")).toHaveLength(policyReads);
  });
});
