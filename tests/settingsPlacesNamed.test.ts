import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Element } from "happy-dom";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * A sentence that sends him to a place in Settings names the place where the control really is.
 * Every such sentence of the app is here with what he is to find there. One that is not fails:
 * add it, with the id of the control it is about.
 */

const ROOT = resolve(import.meta.dirname, "..");

/** The file, the place it names, and the controls he finds there. */
const PLACES: Readonly<Record<string, readonly string[]>> = {
  "src/core/engine.ts: Brain & speed": ["inf-provider", "inf-baseUrl", "inf-model"],
  "src/core/selfRepair/report.ts: Rules & checks › Self-repair": ["selfRepair"],
  "src/cli/index/configAndCoreCommands.ts: Rules & checks › Self-repair": ["selfRepair"],
  "src/core/listenerSecurity.ts: Add-ons & connections › Local & LAN Listeners": [
    "listener-localapi-gen",
    "listener-mcp-gen",
    "listener-wyoming-gen",
  ],
  "src/core/windowsAgentPlatform/controller.ts: Add-ons & connections › Local & LAN Listeners": [
    "listener-mcp-gen",
  ],
  "src/core/windowsAgentPlatform/odrManifest.ts: Add-ons & connections › Local & LAN Listeners": [
    "listener-mcp-gen",
  ],
  "src/renderer/src/workbench/wave2Panel.ts: Memory & sync › Encrypted LAN Sync": [
    "sync-pair-begin-btn",
  ],
  "src/core/learned.ts: Memory": ["memory-list", "memory-search"],
  "src/main/settingsHandlers/companionSoulIpc.ts: Memory": ["memory-add-text"],
  "src/core/crossDevice/cameraTransport.ts: Phone & devices": ["station", "pair"],
  "src/core/station/authAndStreams.ts: Phone & devices": ["signin-password"],
  "src/core/station/types.ts: Phone & devices": ["signin-name", "signin-password"],
  "src/core/stationPageScript/authAndPairing.ts: Phone & devices": ["signin-password"],
  "src/daemon/bootstrap/companionAndReach.ts: Phone & devices": ["devices"],
  "src/main/settingsIpc.ts: Phone & devices": ["signin-password", "devices"],
  "src/main/tailscaleMeshIpc.ts: Phone & devices": ["station"],
  "src/core/migrationImport.ts: Skills, and moving in from OpenClaw or Hermes": ["char-imported"],
  "src/core/fleet.ts: Your other machines": ["machine-form"],
  "src/core/fleetTools.ts: Your other machines": ["machine-form"],
  "src/core/desktopTools.ts: Helper models": ["helper-models-list"],
  "src/core/helperModels.ts: Helper models": ["helper-models-list"],
  "src/core/permissions/commandPolicy.ts: Helper models": ["helper-models-list"],
  "src/core/station/companionRoutes.ts: Helper models": ["helper-models-list"],
  "src/daemon/handlers/helperModelDownloads.ts: Helper models": ["helper-models-list"],
  "src/shared/liveSubtitles.ts: Helper models": ["helper-models-list"],
};

/** "Settings → Page → Group", "in Settings, under Page", "in her settings under Page", … */
const ARROWS = /(?<!Windows )Settings (?:→|->|›|>) ([^.,;:(*`"→›>]+(?:(?:→|->|›|>) [^.,;:(*`"→›>]+)?)/g;
const UNDER = /(?:[Ss]ettings,?|Allow it) under (?:"([^"]+)"|([A-Z][\w-]*(?: & [a-z]+)?))/g;

function filesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Every text of a file that the app can say: comments are not among them. */
function textsOf(path: string): string[] {
  const source = readFileSync(path, "utf8");
  if (!/[Ss]ettings|Allow it under/.test(source)) return [];
  const texts: string[] = [];
  const look = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) texts.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      texts.push([node.head, ...node.templateSpans.map(({ literal }) => literal)].map(({ text }) => text).join("…"));
      node.templateSpans.forEach(({ expression }) => look(expression));
      return;
    }
    ts.forEachChild(node, look);
  };
  look(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
  return texts;
}

/** The first page or group named: what follows it in the sentence ends at the next small word. */
function placesIn(text: string): string[] {
  const arrows = [...text.matchAll(ARROWS)].map(([, place]) =>
    (place ?? "")
      .split(/→|->|›|>/)
      .map((part) => part.trim().replace(/ (?:or|with|before|and [a-z]+ing)\b.*$/, ""))
      .join(" › "),
  );
  const under = [...text.matchAll(UNDER)].map(([, quoted, plain]) => quoted ?? plain ?? "");
  return [...arrows, ...under];
}

const named = [
  ...new Set(
    filesIn(join(ROOT, "src")).flatMap((path) => {
      const file = relative(ROOT, path).replaceAll("\\", "/");
      return textsOf(path)
        .flatMap(placesIn)
        .map((place) => `${file}: ${place}`);
    }),
  ),
].sort();

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

const words = (element: Element | null | undefined): string =>
  (element?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("sentences that name a place in Settings", () => {
  it("are read as they are written", () => {
    expect(placesIn("Enter a model name in Settings → Models & engines or switch back.")).toEqual([
      "Models & engines",
    ]);
    expect(placesIn("Turn it on in Settings -> Rules & checks -> Self-repair.")).toEqual([
      "Rules & checks › Self-repair",
    ]);
    expect(placesIn("Set them on the PC, in her settings under Phone & devices.")).toEqual([
      "Phone & devices",
    ]);
    // Those of Windows are not hers.
    expect(placesIn("Turn it on in Windows Settings -> System -> AI components.")).toEqual([]);
  });

  it("are all known here, with the control each is about", () => {
    expect(named).toEqual(Object.keys(PLACES).sort());
  });

  it("name the page and the group the control is on", async () => {
    const settings = await openSettingsPage();
    page = settings;
    const { CONTROL_CENTER_TABS, resolveTabForSection } = (await import(
      /* @vite-ignore */ join(ROOT, "src/renderer/src/settings/controlCenterTabs.ts")
    )) as {
      CONTROL_CENTER_TABS: readonly { id: string; label: string }[];
      resolveTabForSection(section: string): string | null;
    };
    const wrong: string[] = [];
    for (const [sentence, ids] of Object.entries(PLACES)) {
      const place = sentence.slice(sentence.indexOf(": ") + 2).split(" › ");
      for (const id of ids) {
        const control = settings.document.getElementById(id);
        const panel = control?.closest("main > .panel");
        const tab = resolveTabForSection(panel?.id ?? "");
        const label = CONTROL_CENTER_TABS.find((each) => each.id === tab)?.label ?? "nowhere";
        // The headings over the control, and those before it in its group.
        const headings = [...(panel?.querySelectorAll("h2, h3, summary") ?? [])].map(words);
        const isThere = place.every(
          (name) => name === label || headings.some((heading) => heading.startsWith(name)),
        );
        const startsWithPage =
          place.length === 1 || CONTROL_CENTER_TABS.some((each) => each.label === place[0]);
        if (!isThere || !startsWithPage) wrong.push(`${sentence} (#${id} is on ${label})`);
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});
