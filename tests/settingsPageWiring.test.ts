import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

let page: SettingsPage;

beforeAll(async () => {
  page = await openSettingsPage();
  // The passphrase dialog listens only while it is asking: bring it up as Export does.
  page.click("export-profile");
});

afterAll(async () => {
  if (page.isShown("profile-passphrase-dialog")) page.click("profile-passphrase-cancel");
  await page.close();
});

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
    const name = file.slice(ROOT.length + 1);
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
  }
  return found;
}

describe("the Settings page's controls and the scripts behind them", () => {
  it("gives every button in settings.html a handler", () => {
    const dead: string[] = [];
    const buttons = page.queryAll<HTMLElement>("button");
    for (const button of buttons) {
      const form = button.closest("form");
      const submits = button.getAttribute("type") === "submit" && form !== null && listensTo(form);
      if (!listensTo(button) && !submits) dead.push(label(button));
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
  });
});
