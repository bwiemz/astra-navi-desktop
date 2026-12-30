import type { Document, HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchTab } from "../src/shared/workbench.ts";
import { electronBus } from "./helpers/electronStandIn.ts";
import { openWorkbenchPage, type WorkbenchPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * Once the window has loaded, it is told which page it was opened for. The pages can be chosen
 * before that: one he had chosen by then was taken from him again.
 */

let page: WorkbenchPage | null = null;
afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

/** Opens the window for `tab`; `first` is pressed when its script has run and it is still loading. */
async function open(tab: WorkbenchTab, first?: WorkbenchTab): Promise<WorkbenchPage> {
  let pressed = 0;
  page = await openWorkbenchPage({
    tab,
    deps: () => {
      const { windows } = electronBus();
      const push = windows.push.bind(windows);
      windows.push = (...added) => {
        for (const window of added) {
          const finish = window.finishLoad.bind(window);
          window.finishLoad = () => {
            const { document } = globalThis as unknown as { document: Document };
            if (first) {
              (document.getElementById(`tab-${first}`) as HTMLElement).click();
              pressed += 1;
            }
            finish();
          };
        }
        return push(...added);
      };
      return {};
    },
  });
  await page.settle();
  expect(pressed).toBe(first ? 1 : 0);
  return page;
}

const shown = (of: WorkbenchPage): string[] =>
  of.queryAll('[id^="panel-"]').filter((panel) => !panel.hidden).map((panel) => panel.id);

describe("the page the window opens with", () => {
  it("is the one it was opened for", async () => {
    expect(shown(await open("policy"))).toEqual(["panel-policy"]);
  });

  it("is the one he chose while it was still loading", async () => {
    expect(shown(await open("missions", "memory"))).toEqual(["panel-memory"]);
  });

  it("gives way to one that is asked for later", async () => {
    const opened = await open("missions", "memory");
    opened.controller.open("missions");
    await opened.settle();
    expect(shown(opened)).toEqual(["panel-missions"]);
  });
});
