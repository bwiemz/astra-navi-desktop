import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLButtonElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginExecutorKey } from "../src/core/agentTools.ts";
import { bwrapForOptionalPart } from "./helpers/bwrap.ts";
import {
  openWorkbenchPage,
  type WorkbenchPage,
  type WorkbenchPageOptions,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The Extensions tab of the Workbench window, on the real page
 * (`tests/helpers/rendererHarness.ts`): each bundled plugin's own Enable / Disable button,
 * through the real `wave2:plugin-toggle` handler (signature check, sandbox check) to the
 * settings file and the daemon's plugin tools. The plugins are the signed ones in `plugins/`.
 */

const ROOT = join(import.meta.dirname, "..");
const PLUGIN = "local-vault-rag";

let page: WorkbenchPage | null = null;
const cleanups: (() => Promise<void>)[] = [];

async function open(options?: WorkbenchPageOptions): Promise<WorkbenchPage> {
  page = await openWorkbenchPage({ tab: "extensions", ...options });
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/** One plugin's card on the page: its badges and its button, as they are now. */
function card(
  workbench: WorkbenchPage,
  id: string,
): { button: HTMLButtonElement; badges: string[]; text: string } {
  const button = workbench.query<HTMLButtonElement>(
    `#panel-extensions button[data-plugin-id="${id}"]`,
  );
  const item = button.closest(".option-card");
  if (!item) throw new Error(`The button of ${id} is not in a plugin card.`);
  return {
    button,
    badges: [...item.querySelectorAll(".badge")].map((badge) => badge.textContent ?? ""),
    text: (item.textContent ?? "").replace(/\s+/g, " "),
  };
}

function pluginButtons(workbench: WorkbenchPage): HTMLButtonElement[] {
  return workbench.queryAll<HTMLButtonElement>("#panel-extensions button[data-plugin-id]");
}

describe("Workbench: plugins on the Extensions tab", () => {
  it("lists every bundled plugin switched off, and approves and revokes one only from its own button", async (ctx) => {
    const bwrap = await bwrapForOptionalPart();
    const workbench = await open();
    expect(workbench.isShown("panel-extensions")).toBe(true);
    const buttons = pluginButtons(workbench);
    expect(buttons.length).toBeGreaterThanOrEqual(7);
    // Nothing is on until asked for: in the file, on the page and in the daemon.
    expect(workbench.config.value.wave2.enabledPlugins).toEqual([]);
    expect(workbench.config.value.tier10.signedPlugins).toBe(false);
    for (const button of buttons) {
      const id = button.dataset["pluginId"] ?? "";
      expect(button.textContent, id).toBe("Enable");
      expect(card(workbench, id).badges, id).toContain("Disabled (Default Off)");
    }
    expect(workbench.daemon.getPluginExecutors().size).toBe(0);

    if (!bwrap.usable) {
      // No sandbox to run a plugin in on this computer: the button cannot be pressed.
      const blocked = card(workbench, PLUGIN);
      expect(blocked.button.disabled).toBe(true);
      expect(blocked.badges.some((badge) => /bwrap/.test(badge))).toBe(true);
      expect(() => workbench.click(blocked.button)).toThrow(/disabled/);
      expect(workbench.calls("wave2:plugin-toggle")).toEqual([]);
      ctx.skip(`approving a plugin needs a bubblewrap sandbox: ${bwrap.reason}`);
      return;
    }

    // A yes is for what the card shows, which a fingerprint names. Asked for past the page
    // with none, or with another one, nothing is approved.
    const bridge = workbench.electron.exposed.get("workbench") as {
      wave2: {
        togglePlugin(
          id: string,
          on: boolean,
          fingerprint?: string,
        ): Promise<{ ok: boolean; message: string }>;
      };
    };
    for (const fingerprint of [undefined, "0123456789abcdef"]) {
      const unseen = await bridge.wave2.togglePlugin(PLUGIN, true, fingerprint);
      expect(unseen.ok).toBe(false);
      expect(unseen.message).toMatch(/^Not approved: what ".+" can do is not what was shown\./);
    }
    expect(workbench.config.value.wave2.enabledPlugins).toEqual([]);
    expect(workbench.config.value.tier10.signedPlugins).toBe(false);
    expect(workbench.daemon.getPluginExecutors().size).toBe(0);
    const askedBefore = workbench.calls("wave2:plugin-toggle").length;

    workbench.click(card(workbench, PLUGIN).button);
    await workbench.until(() => /approved \(opt-in\)/.test(workbench.status()), "the approval");
    // The button sent the fingerprint of what its card showed, and the answer says what the
    // plugin can reach: this one, nothing.
    const pressed = workbench.calls("wave2:plugin-toggle").slice(askedBefore);
    expect(pressed).toHaveLength(1);
    expect(pressed[0]?.args.slice(0, 2)).toEqual([PLUGIN, true]);
    expect(pressed[0]?.args[2]).toMatch(/^[0-9a-f]{16}$/);
    expect(workbench.status()).toMatch(
      new RegExp(
        `^Plugin ".+" \\(${PLUGIN}\\) approved \\(opt-in\\)\\. It cannot connect anywhere: it has no network of its own\\.$`,
      ),
    );
    await workbench.until(
      () => card(workbench, PLUGIN).button.textContent === "Disable",
      "the card to be redrawn",
    );
    expect(card(workbench, PLUGIN).badges).toContain("Enabled (Opt-In)");
    expect(workbench.config.value.wave2.enabledPlugins).toEqual([PLUGIN]);
    expect(workbench.config.value.tier10.signedPlugins).toBe(true);
    expect(
      ((await workbench.savedConfig())["wave2"] as { enabledPlugins: string[] }).enabledPlugins,
    ).toEqual([PLUGIN]);
    // Her tools now include this plugin's, and no other plugin's.
    expect([...workbench.daemon.getPluginExecutors().keys()].sort()).toEqual(
      ["plugin:vault.index_status", "plugin:vault.reindex", "plugin:vault.search"].map((tool) =>
        pluginExecutorKey(PLUGIN, tool),
      ),
    );
    // The others were not touched by approving this one.
    for (const button of pluginButtons(workbench)) {
      if (button.dataset["pluginId"] === PLUGIN) continue;
      expect(button.textContent, button.dataset["pluginId"]).toBe("Enable");
    }

    workbench.click(card(workbench, PLUGIN).button);
    await workbench.until(() => /revoked/.test(workbench.status()), "the revocation");
    await workbench.until(
      () => card(workbench, PLUGIN).button.textContent === "Enable",
      "the card to be redrawn",
    );
    expect(card(workbench, PLUGIN).badges).toContain("Disabled (Default Off)");
    expect(workbench.config.value.wave2.enabledPlugins).toEqual([]);
    expect(workbench.daemon.getPluginExecutors().size).toBe(0);
  }, 60_000);

  it("offers no way to switch on a plugin whose files do not match its signature", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-renderer-plugins-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const plugins = join(dir, "plugins");
    await cp(join(ROOT, "plugins"), plugins, { recursive: true });
    // One byte more than was signed.
    await appendFile(join(plugins, PLUGIN, "index.mjs"), "\n// changed after signing\n");

    const workbench = await open({ daemon: { pluginsDir: plugins } });
    const tampered = card(workbench, PLUGIN);
    // Off Linux the card says first that plugins run only there; its button still names the
    // changed file.
    expect(tampered.badges).toContain(
      process.platform === "linux" ? "Signature Invalid" : "Linux-only (bwrap required)",
    );
    expect(tampered.button.title).toMatch(/SHA-256|signature/i);
    expect(tampered.badges).toContain("Disabled (Default Off)");
    expect(tampered.button.disabled).toBe(true);
    expect(tampered.button.title).not.toBe("");
    expect(() => workbench.click(tampered.button)).toThrow(/disabled/);

    // Asked for anyway, past the page: the handler refuses, and nothing is saved.
    const bridge = workbench.electron.exposed.get("workbench") as {
      wave2: { togglePlugin(id: string, on: boolean): Promise<{ ok: boolean; message: string }> };
    };
    const answer = await bridge.wave2.togglePlugin(PLUGIN, true);
    expect(answer.ok).toBe(false);
    expect(workbench.config.value.wave2.enabledPlugins).toEqual([]);
    expect(workbench.config.value.tier10.signedPlugins).toBe(false);
    expect(workbench.daemon.getPluginExecutors().size).toBe(0);

    // A plugin that was not changed still verifies beside it.
    const sound = pluginButtons(workbench).find((button) => button.dataset["pluginId"] !== PLUGIN);
    if (!sound) throw new Error("expected another plugin");
    expect(card(workbench, sound.dataset["pluginId"] ?? "").badges).not.toContain(
      "Signature Invalid",
    );
  }, 60_000);
});
