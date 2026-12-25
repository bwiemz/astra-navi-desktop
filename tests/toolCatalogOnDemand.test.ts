/**
 * The catalogue of her tools is brought up to date when something reads it: the Workbench page,
 * or a turn that holds tools back. A turn that offers its tools outright does not pay for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createToolCatalogIpc } from "../src/main/toolCatalogIpc.ts";
import { brainOnServer, withMoreTools, type BrainOnServer } from "./helpers/brainOnServer.ts";

const waterPlants = {
  description: "Waters the plants on the balcony.",
  params: { type: "object", properties: {} },
  handler: () => "Watered.",
};

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

let here: BrainOnServer | null = null;
afterEach(async () => {
  await here?.close();
  here = null;
});

/** Her brain with more tools than usual, as plugins and skills add them. */
async function withPlants(mode: "auto" | "on"): Promise<BrainOnServer> {
  here = await brainOnServer({
    config: { deferredToolCatalog: mode },
    deps: { lab: { tools: withMoreTools(40, { water_plants: waterPlants }) } },
  });
  return here;
}

describe("the catalogue of her tools", () => {
  it("is not brought up to date by a turn that does not need it, but when it is read", async () => {
    const { brain, say, sent } = await withPlants("auto");
    const sync = vi.spyOn(brain.deferredCatalog, "syncFromFunctions");
    await say("Please water the plants.");
    expect(sent.length).toBeGreaterThan(0);
    expect(sync).not.toHaveBeenCalled();

    const catalog = brain.getDeferredToolCatalog();
    expect(catalog.get("water_plants")?.description).toBe(waterPlants.description);
    expect(catalog.size).toBeGreaterThan(41);
    // Read twice, nothing has changed.
    const { revision } = catalog.getSnapshot();
    expect(brain.getDeferredToolCatalog().getSnapshot().revision).toBe(revision);
  });

  it("shows the Workbench the tools she has, not only the built-in ones", async () => {
    const { brain, say } = await withPlants("auto");
    await say("Please water the plants.");
    const page = createToolCatalogIpc({
      config: brain.deps.config,
      isAuthorizedSender: () => true,
      brain: () => brain,
    });
    const found = await page.search({ query: "water the plants" });
    expect(JSON.stringify(found)).toContain("water_plants");
  });

  it("is up to date in a turn that holds tools back", async () => {
    const { brain, say, sent } = await withPlants("on");
    await say("Please water the plants.");
    const offered = sent[0]?.tools?.map((tool) => tool.function.name) ?? [];
    expect(offered).toContain("tool_search");
    expect(offered).not.toContain("water_plants");
    expect(brain.deferredCatalog.get("water_plants")?.description).toBe(waterPlants.description);
  });
});
