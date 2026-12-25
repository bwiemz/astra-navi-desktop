import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The native Android screens (phone and watch): what a person reads and touches. The rules for
 * pinning, tokens and approvals are in androidCompanionSecurity.test.ts.
 */
const APPS = [
  { name: "phone-app", java: "phone-app/java/app/astranavi/station" },
  { name: "wear-app", java: "wear-app/java/app/astranavi/watch" },
] as const;
const LANGUAGES = ["values", "values-ja", "values-zh"] as const;

const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");
const javaFiles = (dir: string): string[] =>
  readdirSync(join(process.cwd(), dir), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".java"))
    .map((name) => join(dir, name));
const withoutComments = (java: string): string => java.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** name → text of every string and of every form of a plural. */
function texts(xml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of xml.matchAll(/<string name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g)) found.set(m[1] ?? "", m[2] ?? "");
  for (const m of xml.matchAll(/<plurals name="([^"]+)">([\s\S]*?)<\/plurals>/g)) {
    for (const item of (m[2] ?? "").matchAll(/<item quantity="([^"]+)">([\s\S]*?)<\/item>/g)) {
      found.set(`${m[1]}#${item[1]}`, item[2] ?? "");
    }
  }
  return found;
}
const slots = (text: string): string[] => [...text.matchAll(/%\d\$[sd]/g)].map((m) => m[0]).sort();

describe.each(APPS)("$name: every text in three languages", ({ name, java }) => {
  const words = LANGUAGES.map((dir) => texts(read(`${name}/res/${dir}/strings.xml`)));
  const [en, ja, zh] = words as [Map<string, string>, Map<string, string>, Map<string, string>];

  it("has the same texts with the same places to fill in, and none is empty or left in English", () => {
    // Names and addresses are the same in every language.
    const own = (text: string): string => text.replace(/%\d\$[sd]|Astra(?: Navi)?|Tailscale|WireGuard|https:\S+/g, "");
    for (const [language, other] of [["ja", ja], ["zh", zh]] as const) {
      // Japanese and Chinese have one form for every number.
      const expected = new Map([...en].filter(([key]) => !key.endsWith("#one")));
      expect([...other.keys()].sort(), language).toEqual([...expected.keys()].sort());
      for (const [key, text] of expected) {
        const theirs = other.get(key) ?? "";
        expect(theirs.trim(), `${language} ${key}`).not.toBe("");
        expect(slots(theirs), `${language} ${key}`).toEqual(slots(text));
        if (/[A-Za-z]{4}/.test(own(text))) {
          expect(theirs, `${language} ${key}`).toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
        }
      }
    }
  });

  it("asks for no text that is missing and keeps none that nobody shows", () => {
    const sources = [
      ...javaFiles(java).map(read),
      read(`${name}/AndroidManifest.xml`),
      ...readdirSync(join(process.cwd(), name, "res"), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".xml") && !file.endsWith("strings.xml"))
        .map((file) => read(join(name, "res", file))),
    ].join("\n");
    const used = new Set(
      [...sources.matchAll(/(?:R\s*\.\s*(?:string|plurals)\s*\.\s*|@string\/)([a-z0-9_]+)/g)].map((m) => m[1] ?? ""),
    );
    const known = new Set([...en.keys()].map((key) => key.split("#")[0] ?? key));
    expect([...used].filter((key) => !known.has(key))).toEqual([]);
    expect([...known].filter((key) => !used.has(key))).toEqual([]);
  });

  it("puts no words into a view that do not come from the text files", () => {
    for (const file of javaFiles(java)) {
      const source = withoutComments(read(file));
      const literal =
        /\.(?:setText|setTitle|setHint|setContentTitle|setContentText|setContentDescription|setMessage|setSubtitle|setLabel|announceForAccessibility)\(\s*"(?!https:\/\/")[^"]*[A-Za-z]{2}[^"]*"/;
      expect(source, file).not.toMatch(literal);
      expect(source, file).not.toMatch(/Toast\.makeText\([^;]*"[^"]*[A-Za-z]{2}[^"]*"/);
    }
    const layouts = readdirSync(join(process.cwd(), name, "res"), { recursive: true, encoding: "utf8" }).filter((file) =>
      /^layout[^/]*\/.*\.xml$/.test(file),
    );
    for (const file of layouts) {
      expect(read(join(name, "res", file)), file).not.toMatch(/android:(?:text|hint|contentDescription)="(?![@?"])/);
    }
  });

  it("goes back one page with the phone's own Back, with and without the preview of Android 13+", () => {
    expect(read(`${name}/AndroidManifest.xml`)).toContain('android:enableOnBackInvokedCallback="true"');
    const all = javaFiles(java).map((file) => withoutComments(read(file)));
    expect(all.filter((source) => source.includes(".registerOnBackInvokedCallback(")).length).toBeGreaterThan(0);
    expect(all.filter((source) => source.includes(".unregisterOnBackInvokedCallback(")).length).toBeGreaterThan(0);
    expect(all.some((source) => /public void onBackPressed\(\)/.test(source))).toBe(true);
  });
});

describe("phone notifications", () => {
  const P = APPS[0].java;

  it("all come from one place, with an icon that is a drawing in one colour", () => {
    for (const file of javaFiles(P)) {
      if (file.endsWith("/Notices.java")) continue;
      const source = withoutComments(read(file));
      expect(source, file).not.toMatch(/new Notification\.Builder\(|\.setSmallIcon\(|new Notification\.Action\.Builder\(/);
    }
    expect(read(`${P}/Notices.java`)).toContain(".setSmallIcon(R.drawable.ic_notify)");
    // Android shows only the shape of this icon: a picture with a filled background is a blank square.
    const icon = read("phone-app/res/drawable/ic_notify.xml");
    expect(icon).toContain("<vector");
    expect(new Set([...icon.matchAll(/#[0-9A-Fa-f]{6,8}/g)].map((m) => m[0].toUpperCase())).size).toBe(1);
  });

  it("let nobody say yes on a locked phone, and always let them look", () => {
    const notices = read(`${P}/Notices.java`);
    expect(notices).toMatch(/if \(answers && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.S\) \{\s*action\.setAuthenticationRequired\(true\);/);
    expect(notices).toMatch(/R\.string\.action_approve,\s*answer\([^)]*true[^)]*\),\s*true\)/);
    expect(notices).toMatch(/R\.string\.action_look, look, false\)/);
    const receiver = read(`${P}/ApprovalActionReceiver.java`);
    const refused = receiver.search(/if \(allow && Notices\.isLocked\(context\)\) \{[^}]*approval_toast_unlock_first[^}]*return;\s*\}/);
    expect(refused).toBeGreaterThan(-1);
    expect(refused).toBeLessThan(receiver.indexOf("openPinned("));
  });
});

describe("phone settings", () => {
  const P = APPS[0].java;

  it("keeps 'only chosen apps, and none chosen' apart from 'every app'", () => {
    const picker = read(`${P}/AppPickerScreen.java`);
    expect(picker).toContain('static final String NONE = "-";');
    expect(picker).toContain("if (chosen.isEmpty()) chosen.add(NONE);");
    // No app can have this name, so that nothing is let through.
    expect("-").not.toMatch(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*$/);
  });

  it("has a themed launcher icon, and so has the watch", () => {
    for (const { name } of APPS) {
      expect(read(`${name}/res/mipmap-anydpi-v26/ic_launcher.xml`)).toContain("<monochrome ");
      expect(read(`${name}/res/drawable/ic_launcher_monochrome.xml`)).toContain("<vector");
    }
  });
});

describe("questions that decide something", () => {
  it("take no touch that comes through another app's window, on the phone and on the watch", () => {
    const ui = read(`${APPS[0].java}/Ui.java`);
    const sheet = ui.slice(ui.indexOf("static Dialog sheet("), ui.indexOf("dialog.setContentView(scroll);"));
    expect(sheet).toContain("scroll.setFilterTouchesWhenObscured(true);");
    const pairing = withoutComments(read(`${APPS[0].java}/PairingFlow.java`));
    expect(pairing).toContain("activity.showSheet(sheet, false)");
    expect(pairing).not.toMatch(/new (?:AlertDialog|Dialog)\b/);
    expect(read(`${APPS[1].java}/WatchMainActivity.java`)).toContain("scroll.setFilterTouchesWhenObscured(true);");
  });

  it("the emulator script looks for texts that the apps still have", () => {
    const script = read("scripts/test-android-companion.ts");
    const asked = [...script.matchAll(/\b(phoneWords|watchWords)\("([a-z0-9_]+)"/g)];
    expect(asked.length).toBeGreaterThan(40);
    for (const [, app, key] of asked) {
      const known = texts(read(`${app === "phoneWords" ? "phone-app" : "wear-app"}/res/values/strings.xml`));
      expect(known.has(key ?? ""), `${app} ${key}`).toBe(true);
    }
  });
});
