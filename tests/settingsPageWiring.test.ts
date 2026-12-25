import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Element, HTMLElement } from "happy-dom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The Settings page's wiring, checked on the real page: `settings.html` parsed into a DOM,
 * the real renderer run on it, and what that renderer listened to recorded. A control with
 * nothing listening is a dead control; an id the scripts ask for that the page does not have
 * is a feature that silently does nothing (or throws on the click that needs it).
 */

const ROOT = resolve(import.meta.dirname, "..");
const SETTINGS_SOURCES = [
  join(ROOT, "src/renderer/src/settings.ts"),
  ...readdirSync(join(ROOT, "src/renderer/src/settings"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(ROOT, "src/renderer/src/settings", name)),
];

/** The events a user's own action raises on a control. */
const USER_EVENTS = ["click", "change", "input", "keydown", "submit", "toggle"];

/** The page of the group of tests that is running: one is open at a time. */
let page: SettingsPage;

function label(element: Element): string {
  const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  const tag = element.tagName.toLowerCase();
  return element.id ? `${tag}#${element.id}` : `${tag} "${text}" (no id)`;
}

function listensTo(element: Element): boolean {
  return page.listenersOn(element).some((type) => USER_EVENTS.includes(type));
}

/** Every id the Settings scripts look up by a literal name, with the file that does. */
function idsLookedUpInSource(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of SETTINGS_SOURCES) {
    const source = readFileSync(file, "utf8");
    // Named with `/` whatever the system, as SECTION_SOURCES names them: Windows gives `\`.
    const name = relative(ROOT, file).replaceAll(sep, "/");
    for (const match of source.matchAll(
      /(?:\belement(?:<[^>(]+>)?|getElementById)\(\s*"([^"]+)"/g,
    )) {
      found.set(match[1] ?? "", name);
    }
    for (const match of source.matchAll(/querySelector(?:All)?(?:<[^>(]+>)?\(\s*"#([\w-]+)/g)) {
      found.set(match[1] ?? "", name);
    }
    // Ids handed to a helper that looks them up: wireTokenButtons(..., "…-gen", "…-clear").
    for (const match of source.matchAll(/"(listener-[a-z0-9]+-(?:gen|clear))"/g)) {
      found.set(match[1] ?? "", name);
    }
    // Ids kept in a list and looked up one by one: for (const id of ["a", "b"]) element(id).
    for (const list of source.matchAll(/for \(const id of \[([^\]]+)\]\)/g)) {
      for (const match of (list[1] ?? "").matchAll(/"([^"]+)"/g)) found.set(match[1] ?? "", name);
    }
    // The helper models' list and note, drawn in two places: renderHelperModels("…-list", …).
    for (const match of source.matchAll(/\brenderHelperModels\(\s*"([\w-]+)",\s*"([\w-]+)"/g)) {
      found.set(match[1] ?? "", name);
      found.set(match[2] ?? "", name);
    }
  }
  return found;
}

/** A button does something: it is listened to, or it submits a form that is. */
function buttonIsWired(button: Element): boolean {
  const form = button.closest("form");
  const submits = button.getAttribute("type") === "submit" && form !== null && listensTo(form);
  return listensTo(button) || submits;
}

describe("the Settings page's controls and the scripts behind them", () => {
  beforeAll(async () => {
    page = await openSettingsPage();
    // Set-up is wired when it is first opened.
    page.click("open-wizard");
    await page.settle();
    page.click("wiz-skip");
    // The passphrase dialog listens only while it is asking: bring it up as Export does.
    page.click("export-profile");
  });

  afterAll(async () => {
    if (page.isShown("profile-passphrase-dialog")) page.click("profile-passphrase-cancel");
    await page.close();
  });

  it("gives every button in settings.html a handler", () => {
    const dead: string[] = [];
    const buttons = page.queryAll<HTMLElement>("button");
    for (const button of buttons) {
      if (!buttonIsWired(button)) dead.push(label(button));
    }
    expect(buttons.length).toBeGreaterThan(60);
    expect(dead, "buttons with nothing listening").toEqual([]);
  });

  it("gives every switch, list, text box and form in settings.html a handler or a reader", () => {
    const lookedUp = idsLookedUpInSource();
    const dead: string[] = [];
    const controls = page.queryAll<HTMLElement>("input, select, textarea, form, details[id]");
    for (const control of controls) {
      if (listensTo(control)) continue;
      const form = control.tagName === "FORM" ? null : control.closest("form");
      // A field of a form that is submitted, or one a handler reads when its button is pressed.
      if (form && listensTo(form)) continue;
      if (control.tagName !== "FORM" && control.id && lookedUp.has(control.id)) continue;
      // A <details> the scripts never touch is a plain fold: the browser opens and closes it.
      if (control.tagName === "DETAILS") continue;
      dead.push(label(control));
    }
    expect(controls.length).toBeGreaterThan(100);
    expect(dead, "controls nothing listens to and nothing reads").toEqual([]);
  });

  it("finds on the page every element id its scripts look up", () => {
    const lookedUp = idsLookedUpInSource();
    const missing = [...lookedUp]
      .filter(([id]) => !id.includes("${") && page.document.getElementById(id) === null)
      .map(([id, file]) => `#${id} (${file})`);
    expect(lookedUp.size).toBeGreaterThan(250);
    expect(missing, "ids the scripts ask for that settings.html does not have").toEqual([]);
    // Ids built from a number: each wizard step the script shows has its panel.
    for (const step of [1, 2, 3, 4]) {
      expect(page.document.getElementById(`wiz-step-${step}`), `#wiz-step-${step}`).not.toBeNull();
    }
    // And nothing was asked for and not found while the page loaded and drew its first view.
    expect(page.missingIds).toEqual([]);
  });

  it("names every element once, and points every label and section link at one that exists", () => {
    const ids = page.queryAll<HTMLElement>("[id]").map((element) => element.id);
    const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
    expect(twice, "ids used more than once").toEqual([]);

    const dangling: string[] = [];
    for (const element of page.queryAll<HTMLElement>(
      "label[for], [aria-labelledby], [aria-describedby], [aria-controls]",
    )) {
      for (const attribute of ["for", "aria-labelledby", "aria-describedby", "aria-controls"]) {
        for (const id of (element.getAttribute(attribute) ?? "").split(/\s+/).filter(Boolean)) {
          if (!ids.includes(id)) dangling.push(`${label(element)} ${attribute}="${id}"`);
        }
      }
    }
    for (const link of page.queryAll<HTMLElement>('a[href^="#"]')) {
      const id = (link.getAttribute("href") ?? "").slice(1);
      if (!ids.includes(id)) dangling.push(`${label(link)} href="#${id}"`);
    }
    expect(dangling, "references to ids that are not on the page").toEqual([]);
  });

  it("answers every call the page makes while it loads", () => {
    expect(page.electron.unanswered).toEqual([]);
    expect(page.calls("settings:load").length).toBeGreaterThan(0);
    // Plugin connections asks its own handlers, which the app registers beside the Settings
    // ones. With no daemon behind this page they answer that she is still starting.
    expect(page.calls("plugins:view")).toHaveLength(1);
    expect(page.text("plugins-status")).toBe(
      "She is still starting, so plugins cannot be changed yet. Try again in a moment.",
    );
    expect(page.queryAll("#plugins-list > li")).toEqual([]);
  });
});

describe("Helper models and Plugin connections, drawn from a running daemon", () => {

  beforeAll(async () => {
    page = await openSettingsPage({ daemon: true });
    await page.until(
      () => page.queryAll("#plugins-list > li").length > 0,
      "the plugins to be listed",
    );
    page.click("open-wizard");
    await page.settle();
  }, 60_000);

  afterAll(async () => {
    await page.close();
  });

  it("lists every helper model in Settings and in the setup wizard, each with a button that has a handler", () => {
    const keys = Object.keys(page.config.value.helperModels).sort();
    expect(keys.length).toBeGreaterThanOrEqual(7);
    for (const list of ["helper-models-list", "wiz-helper-models"]) {
      const rows = page.queryAll<HTMLElement>(`#${list} > [data-helper-model]`);
      expect(rows.map((row) => row.dataset["helperModel"]).sort(), list).toEqual(keys);
      for (const row of rows) {
        // None is on this computer and none is allowed: each has its one button.
        const buttons = [...row.querySelectorAll("button")];
        expect(buttons, `${list} ${row.dataset["helperModel"]}`).toHaveLength(1);
        expect(buttons[0]?.textContent, list).toMatch(/^Allow download \([\d.]+ (?:MB|GB)\)$/);
        expect(buttons.every(buttonIsWired), `${list} ${row.dataset["helperModel"]}`).toBe(true);
      }
    }
    // Showing them allowed nothing.
    expect(Object.values(page.config.value.helperModels)).not.toContain(true);
    expect(page.calls("settings:allow-helper-model")).toEqual([]);
  });

  it("gives every button, field and form of Plugin connections a handler", () => {
    const items = page.queryAll<HTMLElement>("#plugins-list > li[data-plugin]");
    expect(items.length).toBeGreaterThanOrEqual(7);
    const buttons = page.queryAll<HTMLElement>("#sec-plugins button");
    const forms = page.queryAll<HTMLElement>("#sec-plugins form");
    const fields = page.queryAll<HTMLElement>("#sec-plugins input, #sec-plugins select");
    // Some bundled plugins connect to a service of the user's: those have forms to fill in.
    expect(forms.length).toBeGreaterThan(0);
    expect(fields.length).toBeGreaterThanOrEqual(forms.length);
    expect(buttons.length).toBeGreaterThan(forms.length);
    expect(buttons.filter((button) => !buttonIsWired(button)).map(label)).toEqual([]);
    expect(forms.filter((form) => !listensTo(form)).map(label)).toEqual([]);
    const loose = fields.filter((field) => {
      const form = field.closest("form");
      return !(form !== null && listensTo(form)) && !listensTo(field);
    });
    expect(loose.map(label), "fields nothing reads").toEqual([]);
    // Each plugin can be acted on, or says why not.
    for (const item of items) {
      const actions = [...item.querySelectorAll(".machine-actions button")];
      const refused = item.querySelector(".why.failed") !== null;
      expect(actions.length > 0 || refused, item.dataset["plugin"]).toBe(true);
    }
  });

  it("finds every id the two sections look up, and answers every call they make while loading", () => {
    const lookedUp = [...idsLookedUpInSource()].filter(
      ([id, file]) => id.includes("helper-models") || file.endsWith("/pluginConnections.ts"),
    );
    expect(lookedUp.map(([id]) => id).sort()).toEqual([
      "helper-models-list",
      "helper-models-note",
      "plugins-list",
      "plugins-status",
      "wiz-helper-models",
      "wiz-helper-models-note",
    ]);
    for (const [id, file] of lookedUp) {
      expect(page.document.getElementById(id), `#${id} (${file})`).not.toBeNull();
    }
    expect(page.missingIds).toEqual([]);
    expect(page.electron.unanswered).toEqual([]);
    expect(page.calls("plugins:view")).toHaveLength(1);
    expect(page.text("plugins-status")).toBe("");
  });
});
