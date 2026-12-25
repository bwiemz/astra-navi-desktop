import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** What a panel is made of (src/renderer/src/settingsPanels/domBuilder.ts). */
type PanelNode =
  | string
  | readonly [
      tag: string,
      attrs?: Readonly<Record<string, string>> | null,
      children?: readonly PanelNode[],
    ];

const VOID_TAGS: ReadonlySet<string> = new Set(["input", "br", "hr", "img"]);

const escaped = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

function markupOf(node: PanelNode): string {
  if (typeof node === "string") return escaped(node);
  const [tag, attrs, children] = node;
  const start = `<${tag}${Object.entries(attrs ?? {})
    .map(([name, value]) => ` ${name}="${escaped(value)}"`)
    .join("")}>`;
  if (VOID_TAGS.has(tag)) return start;
  return `${start}${(children ?? []).map(markupOf).join("")}</${tag}>`;
}

/**
 * The Settings page as its owner gets it, as text: settings.html with every panel in its place.
 * Most controls are built by the panels, so the file alone says nothing about them: a check that
 * something is not on the page would pass on it without having looked.
 */
export async function settingsPageMarkup(repoRoot: string): Promise<string> {
  let page = await readFile(resolve(repoRoot, "src/renderer/settings.html"), "utf8");
  // By its address, not by an import of its own: it is code for a page, and these tests are
  // checked without the types of a browser. The panels themselves are plain data.
  const panels = pathToFileURL(resolve(repoRoot, "src/renderer/src/settingsPanels/index.ts")).href;
  const { PANEL_SLOTS } = (await import(panels)) as {
    PANEL_SLOTS: Readonly<Record<string, readonly PanelNode[]>>;
  };
  for (const [slot, nodes] of Object.entries(PANEL_SLOTS)) {
    const place = `<div id="${slot}" class="cc-panel-slot">`;
    const parts = page.split(place);
    if (parts.length !== 2) {
      throw new Error(`settings.html has ${parts.length - 1} places for the panel ${slot}.`);
    }
    page = parts.join(place + nodes.map(markupOf).join(""));
  }
  return page;
}
