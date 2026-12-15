/**
 * G32: her nod as a reply opens says a tool of hers really did something. Steps that all ended
 * doing nothing (his no among them) open the reply plainly: no nod, and no shrug either.
 * G37: no nod beside a card that holds an error either; an error noted after she nodded gets her
 * shrug when its card comes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReplyStartTally } from "../src/renderer/src/replyStartOutcome.ts";
import { cardHoldsError, type DetailItem, type PermissionRequest } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

describe("the tally a reply opens with", () => {
  it("nothing shown: nothing", () => {
    expect(new ReplyStartTally().take(false)).toBeNull();
  });

  it("a step that ended ok: the nod", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(true);
    expect(tally.take(false)).toBe("success");
  });

  it("steps that all ended doing nothing: nothing", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(false);
    tally.stepShown();
    tally.stepEnded(false);
    expect(tally.take(false)).toBeNull();
  });

  it("one step ok beside one he said no to: the nod", () => {
    const tally = new ReplyStartTally();
    tally.answered(true);
    tally.stepShown();
    tally.stepEnded(true);
    tally.answered(false);
    expect(tally.take(false)).toBe("success");
  });

  it("his no beside a step that sends no end: nothing", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.answered(false);
    expect(tally.take(false)).toBeNull();
  });

  it("his no alone: nothing", () => {
    const tally = new ReplyStartTally();
    tally.answered(false);
    expect(tally.take(false)).toBeNull();
  });

  it("steps that send no end (skills, workflows): the nod, as before", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepShown();
    expect(tally.take(false)).toBe("success");
  });

  it("his yes counts no step of its own", () => {
    const tally = new ReplyStartTally();
    tally.answered(true);
    expect(tally.take(false)).toBeNull();
  });

  it("taking it starts the count again", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(false);
    expect(tally.take(false)).toBeNull();
    tally.stepShown();
    expect(tally.take(false)).toBe("success");
    expect(tally.take(false)).toBeNull();
  });

  it("a reset forgets every step", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(true);
    tally.reset();
    expect(tally.take(false)).toBeNull();
  });

  it("the brain's word that the card holds an error: nothing", () => {
    const tally = new ReplyStartTally();
    tally.stepShown();
    tally.stepEnded(true);
    expect(tally.take(true)).toBeNull();
  });
});

const ERROR_ITEM: DetailItem = {
  source: "build",
  file: "Source/Inv.cpp",
  line: 142,
  text: "error C2065: 'Foo': undeclared identifier",
  severity: "error",
};
const WARNING_ITEM: DetailItem = {
  ...ERROR_ITEM,
  text: "warning C4996: 'strcpy' was declared deprecated",
  severity: "warning",
};

describe("a card that holds an error", () => {
  it("is one with any item that isn't a warning", () => {
    expect(cardHoldsError([ERROR_ITEM])).toBe(true);
    expect(cardHoldsError([WARNING_ITEM, ERROR_ITEM])).toBe(true);
  });

  it("counts an item that names no severity as an error", () => {
    const unnamed: DetailItem = { ...ERROR_ITEM };
    delete unnamed.severity;
    expect(cardHoldsError([WARNING_ITEM, unnamed])).toBe(true);
  });

  it("is not one of warnings only, nor an empty one", () => {
    expect(cardHoldsError([WARNING_ITEM, WARNING_ITEM])).toBe(false);
    expect(cardHoldsError([])).toBe(false);
  });
});

describe("an error card that comes after she nodded", () => {
  function nodded(reply: string | null): ReplyStartTally {
    const tally = new ReplyStartTally();
    tally.newReply(reply);
    tally.stepShown();
    tally.stepEnded(true);
    expect(tally.take(false)).toBe("success");
    return tally;
  }

  it("answers the nod once", () => {
    const tally = nodded("r1");
    expect(tally.lateErrorCard("r1", [ERROR_ITEM])).toBe(true);
    expect(tally.lateErrorCard("r1", [ERROR_ITEM])).toBe(false);
  });

  it("still does after her reply ended", () => {
    const tally = nodded("r1");
    tally.reset();
    expect(tally.lateErrorCard("r1", [ERROR_ITEM])).toBe(true);
  });

  it("not with warnings only", () => {
    expect(nodded("r1").lateErrorCard("r1", [WARNING_ITEM])).toBe(false);
  });

  it("not for another reply, nor once her next reply began", () => {
    expect(nodded("r1").lateErrorCard("r2", [ERROR_ITEM])).toBe(false);
    const tally = nodded("r1");
    tally.newReply("r2");
    expect(tally.lateErrorCard("r1", [ERROR_ITEM])).toBe(false);
  });

  it("not for a reply she didn't nod at, nor one with no id", () => {
    const tally = new ReplyStartTally();
    tally.newReply("r1");
    tally.stepShown();
    tally.stepEnded(false);
    expect(tally.take(false)).toBeNull();
    expect(tally.lateErrorCard("r1", [ERROR_ITEM])).toBe(false);
    expect(nodded(null).lateErrorCard("r1", [ERROR_ITEM])).toBe(false);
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

  /** The outcome calls her stage was asked for while `events` were sent, in order. */
  async function outcomes(events: readonly unknown[]): Promise<unknown[][]> {
    const open = page;
    if (!open) throw new Error("no page");
    const stage = standInStage();
    const from = stage.calls.length;
    for (const event of events) open.electron.windows[0]?.webContents.send("brain:event", event);
    await open.settle();
    return stage.calls
      .slice(from)
      .filter((call) => call.method === "applyToolOutcomeChoreography")
      .map((call) => call.args);
  }

  /** A fresh reply id, as her brain gives each segment. */
  function nextReply(): string {
    turns += 1;
    return `r${turns}`;
  }

  const thinking = (reply: string): unknown => ({
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: false,
    reply,
  });
  const ends = [{ type: "reply-end" }, { type: "status", state: "idle" }];
  const card = (reply: string, items: DetailItem[]): unknown => ({
    type: "detail",
    reply,
    items,
    more: 0,
  });

  /** One turn of hers, from `status: thinking` to `status: idle`, with `middle` sent between. */
  function turn(middle: readonly unknown[]): Promise<unknown[][]> {
    return outcomes([thinking(nextReply()), ...middle, ...ends]);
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

  it(
    "the brain's word that the card holds an error stops the nod",
    async () => {
      expect(
        await turn([
          ...step("Building the game", true),
          { type: "reply-start", cardError: true },
          { type: "text", delta: "The build stopped on one error, Captain." },
        ]),
      ).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "an error card after she nodded gets her shrug",
    async () => {
      const reply = nextReply();
      expect(
        await outcomes([
          thinking(reply),
          ...step("Opening the build folder", true),
          ...opens,
          ...step("Building the game", true),
          card(reply, [ERROR_ITEM]),
          ...ends,
        ]),
      ).toEqual([["success"], ["error"]]);
    },
    testLimit(60_000),
  );

  it(
    "a card that comes after her reply ended still gets it, once",
    async () => {
      const reply = nextReply();
      expect(
        await outcomes([
          thinking(reply),
          ...step("Opening the build folder", true),
          ...opens,
          ...ends,
          card(reply, [ERROR_ITEM]),
          card(reply, [ERROR_ITEM]),
        ]),
      ).toEqual([["success"], ["error"]]);
    },
    testLimit(60_000),
  );

  it(
    "a card of warnings only leaves the nod as it is",
    async () => {
      const reply = nextReply();
      expect(
        await outcomes([
          thinking(reply),
          ...step("Building the game", true),
          ...opens,
          card(reply, [WARNING_ITEM]),
          ...ends,
        ]),
      ).toEqual([["success"]]);
    },
    testLimit(60_000),
  );

  it(
    "a card for a reply she didn't nod at plays nothing",
    async () => {
      const reply = nextReply();
      expect(
        await outcomes([
          thinking(reply),
          ...step("Clicking Build", false),
          ...opens,
          card(reply, [ERROR_ITEM]),
          ...ends,
        ]),
      ).toEqual([]);
    },
    testLimit(60_000),
  );

  it(
    "a card that comes once her next reply began plays nothing",
    async () => {
      const first = nextReply();
      expect(
        await outcomes([
          thinking(first),
          ...step("Opening the build folder", true),
          ...opens,
          ...ends,
          thinking(nextReply()),
          card(first, [ERROR_ITEM]),
          ...ends,
        ]),
      ).toEqual([["success"]]);
    },
    testLimit(60_000),
  );
});
