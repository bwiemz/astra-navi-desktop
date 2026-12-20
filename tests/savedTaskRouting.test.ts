/**
 * A saved task is offered when he describes it in his own words, not only when he says its
 * exact name (live finding B3); and `save_task` is offered only when he means to save (O2).
 */
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/core/permissions.ts";
import {
  CORE_TOOLS,
  SAVED_TASK_BACK_REFERENCE,
  ToolRouter,
  type CompiledWorkflowRouteDescriptor,
} from "../src/core/toolRouter.ts";

const NAME = "Downloads folder";
const DESCRIPTION =
  "Delete temp files, unfinished downloads and old ISO images from the Downloads folder";

function descriptor(
  over: Partial<CompiledWorkflowRouteDescriptor> = {},
): CompiledWorkflowRouteDescriptor {
  return {
    toolName: "workflow:downloads-folder",
    name: NAME,
    description: DESCRIPTION,
    sayings: [NAME, "downloads-folder", DESCRIPTION],
    savedTask: true,
    ...over,
  };
}

async function offered(
  message: string,
  descriptors: CompiledWorkflowRouteDescriptor[],
): Promise<string[]> {
  const available = [...CORE_TOOLS, ...descriptors.map((d) => d.toolName)];
  const route = await new ToolRouter(null).route(message, {
    available,
    compiledSkills: descriptors,
  });
  return route.offered;
}

describe("saved tasks are offered in his own words", () => {
  it.each([
    "my downloads have filled up with rubbish again: temp files, unfinished downloads, old ISOs",
    "Didn't you save this as a task last time? Just use that.",
  ])("offers the task for: %s", async (said) => {
    expect(await offered(said, [descriptor()])).toContain("workflow:downloads-folder");
  });

  it.each(["what's my download speed", "good morning"])(
    "does not offer it for: %s",
    async (said) => {
      expect(await offered(said, [descriptor()])).not.toContain("workflow:downloads-folder");
    },
  );

  it("does not use the new rules for a workflow that is not a saved task", async () => {
    const plain = descriptor({ savedTask: false });
    for (const said of [
      "my downloads have filled up with rubbish again: temp files, unfinished downloads, old ISOs",
      "Didn't you save this as a task last time? Just use that.",
    ]) {
      expect(await offered(said, [plain])).not.toContain("workflow:downloads-folder");
    }
  });

  it("needs a shared word from the name, not only from the description", async () => {
    // Shares temp, file, unfinished, old, iso with the description, nothing with the name.
    const said = "temp file unfinished old iso";
    expect(await offered(said, [descriptor()])).not.toContain("workflow:downloads-folder");
  });

  it("matches every back-reference phrase", () => {
    for (const phrase of [
      "run the saved task",
      "the thing you saved",
      "the task you saved",
      "do it like last time",
      "same as before please",
      "like before",
      "do it again",
      "保存したやつをやって",
      "前と同じにして",
      "上次那样做",
      "用保存的那个",
    ]) {
      expect(SAVED_TASK_BACK_REFERENCE.test(phrase), phrase).toBe(true);
    }
    expect(SAVED_TASK_BACK_REFERENCE.test("good morning")).toBe(false);
  });

  it("offers at most four saved tasks on a back-reference, most recently approved first", async () => {
    const many = Array.from({ length: 6 }, (_v, i) =>
      descriptor({
        toolName: `workflow:task-${i}`,
        name: `Task ${i}`,
        sayings: [`Task ${i}`],
        approvedAt: `2026-12-0${i + 1}T10:00:00.000Z`,
      }),
    );
    const got = (await offered("do it like last time", many)).filter((t) =>
      t.startsWith("workflow:"),
    );
    expect(got.sort()).toEqual(
      ["workflow:task-2", "workflow:task-3", "workflow:task-4", "workflow:task-5"].sort(),
    );
  });

  it("offers every saved task when fewer than the cap match", async () => {
    const two = [
      descriptor({ toolName: "workflow:a", name: "Alpha", sayings: ["Alpha"] }),
      descriptor({ toolName: "workflow:b", name: "Beta", sayings: ["Beta"] }),
    ];
    const got = await offered("the task you saved", two);
    expect(got).toEqual(expect.arrayContaining(["workflow:a", "workflow:b"]));
  });
});

describe("save_task is offered by words, never by meaning (O2)", () => {
  const everything: string[] = Object.values(TOOLS);

  it("does not offer it for a plain cleanup request", async () => {
    const route = await new ToolRouter(null).route("clean the temp files out of my downloads", {
      available: everything,
    });
    expect(route.offered).not.toContain(TOOLS.saveTask);
  });

  it("offers it for the words", async () => {
    const route = await new ToolRouter(null).route("save that as a task", {
      available: everything,
    });
    expect(route.offered).toContain(TOOLS.saveTask);
  });

  it("does not bring it in by meaning even when the embedder puts it nearest", async () => {
    // Anything about saving, remembering or tasks lands on one point, everything else on another.
    const embedder = {
      embed: (texts: string[]) =>
        Promise.resolve(
          texts.map((t) =>
            /save|remember|next time|task|保存|次から/i.test(t)
              ? Float32Array.from([1, 0])
              : Float32Array.from([0, 1]),
          ),
        ),
    };
    const route = await new ToolRouter(embedder).route("tidy up the leftovers from the task", {
      available: everything,
    });
    expect(route.why[TOOLS.saveTask]).toBeUndefined();
  });
});

describe("a named task is not crowded out by a back-reference", () => {
  const saved = (i: number, name: string): CompiledWorkflowRouteDescriptor =>
    descriptor({
      toolName: `workflow:${name.toLowerCase().replace(/ /g, "-")}`,
      name,
      description: `Does thing ${i}`,
      sayings: [name],
      approvedAt: `2026-12-0${i}T10:00:00.000Z`,
    });

  it("offers the oldest saved task when he names it with 'like last time'", async () => {
    const tasks = [
      saved(1, "Downloads folder"),
      saved(2, "Alpha job"),
      saved(3, "Beta job"),
      saved(4, "Gamma job"),
      saved(5, "Delta job"),
    ];
    const got = await offered("run Downloads folder like last time", tasks);
    expect(got).toContain("workflow:downloads-folder");
    expect(got.filter((t) => t.startsWith("workflow:"))).toHaveLength(4);
    // The rest of the slots go to the newest.
    expect(got).toContain("workflow:delta-job");
    expect(got).not.toContain("workflow:alpha-job");
  });

  it("offers a named non-saved workflow listed after four saved tasks", async () => {
    const plain: CompiledWorkflowRouteDescriptor = {
      toolName: "workflow:nas-backup",
      name: "NAS backup",
      description: "Back up the NAS",
      sayings: ["NAS backup"],
    };
    const tasks = [1, 2, 3, 4].map((i) => saved(i, `Job ${i}x`));
    const got = await offered("do the NAS backup like last time", [...tasks, plain]);
    expect(got).toContain("workflow:nas-backup");
    expect(got.filter((t) => t.startsWith("workflow:"))).toHaveLength(4);
    // Newest saved tasks fill the other three.
    expect(got).toContain("workflow:job-4x");
    expect(got).not.toContain("workflow:job-1x");
  });
});
