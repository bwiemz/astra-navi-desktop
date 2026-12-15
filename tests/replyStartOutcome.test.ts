/**
 * G32: her nod as a reply opens says a tool of hers really did something. Steps that all ended
 * doing nothing (his no among them) open the reply plainly: no nod, and no shrug either.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplyStartTally } from "../src/renderer/src/replyStartOutcome.ts";
import type { PermissionRequest } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

describe("the tally a reply opens with", () => {
  it("nothing shown: nothing", () => {
    expect(new ReplyStartTally().take()).toBeNull();
  });

  it("a step that ended ok: the nod", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(true);
    expect(tally.take()).toBe("success");
  });

  it("steps that all ended doing nothing: nothing", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(false);
    tally.stepShown();
    tally.stepEnded(false);
    expect(tally.take()).toBeNull();
  });

  it("one step ok beside one he said no to: the nod", () => {
    const tally = new ReplyStartTally();
    tally.answered(true);
    tally.stepShown();
    tally.stepEnded(true);
    tally.answered(false);
    expect(tally.take()).toBe("success");
  });

  it("his no beside a step that sends no end: nothing", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.answered(false);
    expect(tally.take()).toBeNull();
  });

  it("his no alone: nothing", () => {
    const tally = new ReplyStartTally();
    tally.answered(false);
    expect(tally.take()).toBeNull();
  });

  it("steps that send no end (skills, workflows): the nod, as before", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepShown();
    expect(tally.take()).toBe("success");
  });

  it("his yes counts no step of its own", () => {
    const tally = new ReplyStartTally();
    tally.answered(true);
    expect(tally.take()).toBeNull();
  });

  it("taking it starts the count again", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(false);
    expect(tally.take()).toBeNull();
    tally.stepShown();
    expect(tally.take()).toBe("success");
    expect(tally.take()).toBeNull();
  });

  it("a reset forgets every step", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(true);
    tally.reset();
    expect(tally.take()).toBeNull();
  });
});

const MODEL = { url: "astranavi://model/1/astra.vrm", hash: "replystartoutcome" };

const QUESTION: PermissionRequest = {
  id: "q-delete",
  title: "Delete these files?",
  detail: "old-build/",
  note: null,
  sensitive: false,
  canRemember: false,
};

describe("her page, as a reply opens", () => {
  let page: CompanionPage | null = null;
  let turns = 0;

  beforeAll(async () => {
    page = await openCompanionPage({ model: MODEL });
  }, testLimit(60_000));

  afterAll(async () => {
    const closing = page;
    page = null;
    await closing?.close();
  }, testLimit(60_000));

  /**
   * One turn of hers, from `status: thinking` to `status: idle`, with `middle` sent between: the
   * outcome calls her stage was asked for during it, in order.
   */
  async function turn(middle: readonly unknown[]): Promise<unknown[][]> {
    const open = page;
    if (!open) throw new Error("no page");
    const stage = standInStage();
    const from = stage.calls.length;
    turns += 1;
    const events: unknown[] = [
      { type: "status", state: "thinking", spoken: false, initiated: false, reply: `r${turns}` },
      ...middle,
      { type: "reply-end" },
      { type: "status", state: "idle" },
    ];
    for (const event of events) open.electron.windows[0]?.webContents.send("brain:event", event);
    await open.settle();
    return stage.calls
      .slice(from)
      .filter((call) => call.method === "applyToolOutcomeChoreography")
      .map((call) => call.args);
  }

  const opens = [{ type: "reply-start" }, { type: "text", delta: "Done, Captain." }];
  const step = (label: string, ok?: boolean): unknown[] => [
    { type: "activity", label },
    ...(ok === undefined ? [] : [{ type: "activity-ended", ok }]),
  ];
  const asked = (id: string, allowed: boolean): unknown[] => [
    { type: "permission", request: { ...QUESTION, id } },
    {
      type: "permission-resolved",
      id,
      allowed,
      ...(allowed ? {} : { reason: "said-no" }),
    },
  ];

  it(
    "a step that ended ok nods",
    async () => {
      expect(await turn([...step("Opening the build folder", true), ...opens])).toEqual([
        ["success"],
      ]);
    },
    testLimit(60_000),
  );

  it(
    "steps that all did nothing open the reply with no outcome",
    async () => {
      expect(
        await turn([
          ...step("Clicking Save", false),
          ...step("Clicking Save again", false),
          ...opens,
        ]),
      ).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "one step ok beside one he said no to still nods",
    async () => {
      expect(
        await turn([
          ...asked("q-ok", true),
          ...step("Deleting old-build/", true),
          ...asked("q-no", false),
          ...opens,
        ]),
      ).toEqual([["success"], ["denied"], ["success"]]);
    },
    testLimit(60_000),
  );

  it(
    "his no beside a step that sends no end: denied, then no nod",
    async () => {
      expect(
        await turn([...step("Running the tidy-up skill"), ...asked("q-skill", false), ...opens]),
      ).toEqual([["denied"]]);
    },
    testLimit(60_000),
  );

  it(
    "steps that send no end nod, as before",
    async () => {
      expect(await turn([...step("Running the tidy-up skill"), ...opens])).toEqual([["success"]]);
    },
    testLimit(60_000),
  );

  it(
    "a reply opened before any tool plays no outcome",
    async () => {
      expect(await turn([...opens, ...step("Opening the build folder", true)])).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "an error shrugs, and no nod follows it",
    async () => {
      expect(
        await turn([
          ...step("Opening the build folder", true),
          { type: "error", message: "Her brain stopped answering" },
        ]),
      ).toEqual([["error"]]);
    },
    testLimit(60_000),
  );

  it(
    "a turn cut before its reply leaves nothing for the next",
    async () => {
      expect(await turn([...step("Clicking Save", false)])).toEqual([]);
      expect(await turn([...step("Running the tidy-up skill"), ...opens])).toEqual([["success"]]);
      expect(await turn([...step("Opening the build folder", true)])).toEqual([]);
      expect(await turn(opens)).toEqual([]);
    },
    testLimit(60_000),
  );
});
