import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HTMLButtonElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BRAIN_MODELS, PINNED_SPECULATIVE_DRAFT_ASSETS } from "../src/core/models.ts";
import { openSettingsPage, TEST_HARDWARE, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** "Faster replies" under her brain, on the real Settings page with the real handlers and daemon. */

const GIB = 1024 ** 3;
const DRAFT = PINNED_SPECULATIVE_DRAFT_ASSETS.find((entry) => entry.id === "dflash-qwen3.5-9b");

let page: SettingsPage | null = null;
afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function open(vramGib: number): Promise<SettingsPage> {
  page = await openSettingsPage({
    daemon: true,
    hardwareProfile: {
      ...TEST_HARDWARE,
      totalVramBytes: vramGib * GIB,
      freeVramBytes: (vramGib - 1) * GIB,
    },
    seed: async ({ config, dataDir }) => {
      await config.update({ brain: "standard" });
      await mkdir(join(dataDir, "models"), { recursive: true });
      await writeFile(join(dataDir, "models", BRAIN_MODELS.standard.fileName), "brain");
      await mkdir(join(dataDir, "bin"), { recursive: true });
      const server = join(dataDir, "bin", "llama-server");
      const help = "--host H\\n--spec-type none|draft-dflash\\n-md F\\n";
      await writeFile(server, `#!${process.execPath}\nprocess.stdout.write("${help}");\n`);
      await chmod(server, 0o755);
    },
  });
  return page;
}

// Windows starts no `#!` script, so there the stand-in server cannot answer --help.
describe.skipIf(process.platform === "win32")("Settings: faster replies", () => {
  it("offers the helper of her brain with its size, and asks for it only once its button is pressed", async () => {
    const settings = await open(16);
    const button = (): HTMLButtonElement => settings.buttonById("faster-replies-change");
    const fromHub = (): string[] =>
      settings.refusedRequests.filter((url) => /huggingface\.co|hf\.co/.test(url));
    await settings.until(() => !button().hidden, "the offer");
    expect(settings.byId("faster-replies-row").hidden).toBe(false);
    expect(button().textContent).toBe("Download (about 766 MB)");
    expect(settings.text("faster-replies-detail")).toContain("Nothing is fetched until you say yes.");
    expect(fromHub()).toEqual([]);

    settings.click(button());
    // Refused here: nothing leaves this computer in a test.
    await settings.until(
      () => button().textContent === "Try again (about 766 MB)",
      "the refused download to end",
      20_000,
    );
    expect(settings.text("faster-replies-detail")).toContain("The download did not finish");
    expect(fromHub().every((url) => url === DRAFT?.url)).toBe(true);
    expect(settings.calls("settings:faster-replies").filter((call) => call.args[0])).toEqual([
      expect.objectContaining({ args: [{ do: "allow", id: DRAFT?.id }] }),
    ]);
  }, 60_000);

  it("says why there is none on a card of 8 GB, without a button", async () => {
    const settings = await open(8);
    await settings.until(
      () => settings.text("faster-replies-detail").includes("at least 12 GB"),
      "the reason",
    );
    expect(settings.text("faster-replies-detail")).toContain("This one has 8 GB.");
    expect(settings.buttonById("faster-replies-change").hidden).toBe(true);
  }, 60_000);
});
