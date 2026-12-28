import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

import { createDesktopUiActions, type DesktopUiActionsContext } from "../src/main/bootstrap/stageWindowOps.ts";

/** Choosing her brain, in the tray or in Settings: she changes over, or he hears why not. */

afterEach(() => vi.restoreAllMocks());

function rig(update: () => Promise<void>) {
  const did: string[] = [];
  const context = {
    config: { update },
    getDaemon: () => ({
      getBrain: () => null,
      getVisionSidecar: () => null,
      getEngine: () => ({ setChoice: async (choice: string) => void did.push(`uses ${choice}`) }),
    }),
    interruptBrain: () => void did.push("stops what she says"),
    rebuildTrayMenu: () => void did.push("menu"),
    showNotice: (text: string) => void did.push(`says: ${text}`),
  } as unknown as DesktopUiActionsContext;
  return { did, actions: createDesktopUiActions(context) };
}

describe("choosing her brain", () => {
  it("changes over once the choice is saved", async () => {
    const { did, actions } = rig(async () => undefined);
    actions.chooseBrain("small");
    await vi.waitFor(() => expect(did).toEqual(["stops what she says", "uses small", "menu"]));
  });

  it("says so when the choice cannot be saved, and leaves her as she is", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { did, actions } = rig(async () => {
      throw new Error("ENOSPC: no space left on device");
    });
    actions.chooseBrain("small");
    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());
    expect(did).toEqual([
      "says: Your choice of brain could not be saved. She keeps the one she uses now.",
    ]);
  });
});
