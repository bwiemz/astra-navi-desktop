import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commandFacts } from "../src/core/questionFacts.ts";
import { annotateApprovalCard } from "../src/core/station/types.ts";
import { QUESTION_WORDS } from "../src/shared/plainWords.ts";
import { type QuestionFacts, SENT, SENT_ALONG, UNDO } from "../src/shared/questionFacts.ts";

/**
 * The checked facts of a question on the native screens: the Android phone, the Wear OS watch, the
 * iPhone and the Apple Watch. Who can say yes there sees them first.
 */
const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");
const CORE = "station-client-core/src/main/java/app/astranavi/core/QuestionFacts.java";
const PHONE = "phone-app/java/app/astranavi/station";
const WEAR = "wear-app/java/app/astranavi/watch";
const LANGUAGES = ["values", "values-ja", "values-zh"] as const;

/** name → text, for the texts of facts. */
function factTexts(app: string, language: string): Map<string, string> {
  const xml = read(`${app}/res/${language}/strings.xml`);
  return new Map([...xml.matchAll(/<string name="(fact_[^"]+)">([\s\S]*?)<\/string>/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
}
/** The texts of the PC that the Android apps have in their own languages. */
const known = new Map(
  [...read(CORE).matchAll(/^ {8}([A-Z_]+)\(\s*"([^\n]*)"\)[,;]$/gm)].map((m) => [m[1] ?? "", m[2] ?? ""]),
);
const withPlaces = (text: string): boolean => text.includes("%1$s");

describe("the PC's fixed texts, in the languages of the Android apps", () => {
  it("are the PC's, letter for letter, and all answers are among them", () => {
    expect(known.size).toBeGreaterThan(25);
    const texts = [...known.values()];
    for (const { text } of [...Object.values(UNDO), ...Object.values(SENT)]) expect(texts).toContain(text);
    for (const along of Object.values(SENT_ALONG)) expect(texts).toContain(along("%1$s"));
    for (const why of ["privateAtPc", "chatAtPc", "onlyAtPc"] as const) expect(texts).toContain(QUESTION_WORDS[why]);
    const pc = ["src/shared/questionFacts.ts", "src/shared/plainWords.ts", "src/core/questionFacts.ts", "src/core/station/approvalsAndInbox.ts"]
      .map(read)
      .join("\n");
    for (const text of texts.filter((one) => !withPlaces(one) && !/on this PC$/.test(one))) expect(pc).toContain(text);
  });

  it("have the same words on the phone and on the watch, and in English those of the PC", () => {
    // The three labels are part of a line on the phone and a line of their own on the watch.
    const own = new Set(["fact_touches", "fact_undo", "fact_sent", "fact_runs", "fact_changes", "fact_why"]);
    for (const language of LANGUAGES) {
      const shared = (app: string): Array<[string, string]> =>
        [...factTexts(app, language)].filter(([name]) => !own.has(name)).sort(([a], [b]) => a.localeCompare(b));
      expect(shared("wear-app"), language).toEqual(shared("phone-app"));
    }
    for (const [app, java] of [["phone-app", PHONE], ["wear-app", WEAR]] as const) {
      const english = factTexts(app, "values");
      const names = new Map(
        [...read(`${java}/FactWords.java`).matchAll(/case ([A-Z_]+) -> R\.string\.([a-z_]+);/g)].map((m) => [m[1] ?? "", m[2] ?? ""]),
      );
      expect([...names.keys()].sort()).toEqual([...known.keys()].sort());
      for (const [name, text] of known) {
        const shown = english.get(names.get(name) ?? "")?.replaceAll("’", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
        expect(shown, name).toBe(text);
      }
      // Each language has all of them, with the same places to fill in.
      const places = (text = ""): string[] => [...text.matchAll(/%\d\$s/g)].map((m) => m[0]).sort();
      for (const language of LANGUAGES) {
        const told = factTexts(app, language);
        expect([...told.keys()].sort(), language).toEqual([...english.keys()].sort());
        for (const [name, text] of told) expect(places(text), `${language} ${name}`).toEqual(places(english.get(name)));
      }
    }
  });
});

const JSON_STAND_IN = `package org.json;
import java.util.*;
/** The few methods of Android's org.json that are used, with its answers for what is missing. */
public class JSONObject {
    public static final Object NULL = new Object();
    private final Map<String, Object> all = new LinkedHashMap<>();
    public JSONObject put(String key, Object value) { all.put(key, value); return this; }
    public Object opt(String key) { return all.get(key); }
    public JSONObject optJSONObject(String key) { return opt(key) instanceof JSONObject o ? o : null; }
    public JSONArray optJSONArray(String key) { return opt(key) instanceof JSONArray a ? a : null; }
    public boolean optBoolean(String key, boolean or) { return opt(key) instanceof Boolean b ? b : or; }
    @Override public String toString() { return all.toString(); }
}
`;
const ARRAY_STAND_IN = `package org.json;
import java.util.*;
public class JSONArray {
    private final List<Object> all = new ArrayList<>();
    public JSONArray add(Object value) { all.add(value); return this; }
    public int length() { return all.size(); }
    public Object opt(int at) { return all.get(at); }
    @Override public String toString() { return all.toString(); }
}
`;

/** A value as the Java that makes it. */
function java(value: unknown): string {
  if (typeof value === "string") {
    // Java reads its \\u signs before it looks for the end of a text; the others are octal.
    const sign = (unit: number): string =>
      unit > 126
        ? `\\${"u"}${unit.toString(16).padStart(4, "0")}`
        : unit < 32 || unit === 34 || unit === 92
          ? `\\${unit.toString(8).padStart(3, "0")}`
          : String.fromCharCode(unit);
    const units = Array.from({ length: value.length }, (_, at) => value.charCodeAt(at));
    // No text in a Java source may be longer than 65,535 bytes.
    const parts: string[] = [];
    for (let at = 0; at < units.length; at += 2000) {
      parts.push(`"${units.slice(at, at + 2000).map(sign).join("")}"`);
    }
    return parts.length === 0 ? '""' : `String.join("", ${parts.join(", ")})`;
  }
  if (Array.isArray(value)) return `new JSONArray()${value.map((one) => `.add(${java(one)})`).join("")}`;
  if (value !== null && typeof value === "object") {
    return `new JSONObject()${Object.entries(value).filter(([, one]) => one !== undefined).map(([key, one]) => `.put(${java(key)}, ${java(one)})`).join("")}`;
  }
  return value === null ? "JSONObject.NULL" : String(value);
}

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface Shown {
  none: boolean;
  onlyAtPc: boolean;
  title: string;
  touches: string;
  undo: string;
  undoTone: string;
  sent: string;
  sentTone: string;
  exact: string;
  warnings: string[];
  reasons: string[];
  why: string;
  length: number;
}

/** What the Android apps make of these cards. A text they know comes back as `[NAME|filled in]`. */
function onAndroid(cards: readonly object[]): Shown[] {
  const dir = mkdtempSync(join(tmpdir(), "astra-facts-"));
  made.push(dir);
  const json = join(dir, "org", "json");
  mkdirSync(json, { recursive: true });
  writeFileSync(join(json, "JSONObject.java"), JSON_STAND_IN);
  writeFileSync(join(json, "JSONArray.java"), ARRAY_STAND_IN);
  writeFileSync(
    join(dir, "Harness.java"),
    `import app.astranavi.core.QuestionFacts;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.json.*;
public class Harness {
    static void say(String name, Object text) {
        System.out.println(name + " " + Base64.getEncoder().encodeToString(String.valueOf(text).getBytes(StandardCharsets.UTF_8)));
    }
    static void card(JSONObject card) {
        QuestionFacts.Words words = (known, with) -> { StringBuilder s = new StringBuilder("[" + known); for (Object one : with) s.append('|').append(one); return s.append(']').toString(); };
        QuestionFacts facts = QuestionFacts.of(card);
        say("card", QuestionFacts.onlyAtPc(card));
        if (facts == null) return;
        say("title", facts.title); say("touches", facts.touches(words)); say("undo", facts.undo(words)); say("undoTone", facts.undoTone);
        say("sent", facts.sent(words)); say("sentTone", facts.sentTone); say("exact", facts.exact); say("why", facts.pcOnlyReason(words)); say("length", facts.length());
        for (String one : facts.warnings(words)) say("warning", one);
        for (String one : facts.reasons()) say("reason", one);
        if (!facts.sameAs(QuestionFacts.of(card)) || facts.sameAs(null)) throw new AssertionError("the same facts are the same");
    }
    public static void main(String[] args) {
${cards.map((card) => `        card(${java(card)});`).join("\n")}
    }
}
`,
  );
  const sources = [join(json, "JSONObject.java"), join(json, "JSONArray.java"), join(process.cwd(), CORE), join(dir, "Harness.java")];
  mkdirSync(join(dir, "out"));
  execFileSync("javac", ["--release", "17", "-encoding", "UTF-8", "-Xlint:all", "-Werror", "-d", join(dir, "out"), ...sources], { stdio: "pipe" });
  const said = execFileSync("java", ["-cp", join(dir, "out"), "Harness"], { encoding: "utf8", stdio: "pipe", maxBuffer: 32 * 1024 * 1024 });
  const all: Shown[] = [];
  for (const line of said.trim().split("\n")) {
    const [name = "", value = ""] = line.trim().split(" ");
    const text = Buffer.from(value, "base64").toString("utf8");
    if (name === "card") {
      all.push({ none: true, onlyAtPc: text === "true", title: "", touches: "", undo: "", undoTone: "", sent: "", sentTone: "", exact: "", warnings: [], reasons: [], why: "", length: 0 });
      continue;
    }
    const card = all.at(-1);
    if (!card) throw new Error(said);
    card.none = false;
    if (name === "warning") card.warnings.push(text);
    else if (name === "reason") card.reasons.push(text);
    else if (name === "length") card.length = Number(text);
    else Object.assign(card, { [name]: text });
  }
  return all;
}

function onPath(program: string): boolean {
  try {
    execFileSync(program, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const home = "/home/u";
const facts = (command: string, more: Partial<QuestionFacts> = {}): QuestionFacts => ({
  ...commandFacts(command, { startsIn: home, home, platform: "linux", searchPath: "/usr/bin" }, { title: "Run this command?", herWords: "Tidy up" }),
  ...more,
});
const card = (given: QuestionFacts | undefined, more: object = {}): object => ({
  id: "abcdefghij0123456789",
  title: "Tidy up",
  command: given?.exact.text ?? "ls",
  ...(given ? { facts: given } : {}),
  ...more,
});

describe("the facts of a card on Android", () => {
  it.skipIf(!onPath("javac") || !onPath("java"))(
    "are the PC's three answers, in the language of the device where that can be done exactly",
    () => {
      const upload = "curl -T a.txt https://files.example.net/up";
      const four = ["a.example", "b.example", "c.example", "d.example"].map((host) => `curl -T a.txt https://${host}/`).join("; ");
      const long = "\u0645\u062c\u0644\u062f ".repeat(1_500);
      const [gone, sent, sentOn, many, unsure, atPc, odd, old, half, halfAtPc, unmarked] = onAndroid([
        card(facts("rm a.jpg", { sent: { ...SENT.nothing, hosts: [] }, reasons: ["It deletes files."] })),
        card(facts(upload, { sent: { ...SENT.internet, text: "Yes, to the internet (files.example.net, b.example)", hosts: [] } })),
        card(facts(upload, { sent: { ...SENT.internet, text: "Yes, to the internet (files.example.net and maybe others)", hosts: [] } })),
        card(facts(four, { sent: { ...SENT.internet, text: "Yes, to the internet (4 addresses, all written below and maybe others)", hosts: [] } })),
        // The PC never looked into this one: its own card says so.
        annotateApprovalCard({ id: "abcdefghij0123456789", mission: "m", missionId: "m1", step: 1, steps: 2, title: "Tidy up", where: "this PC", command: "make all", reason: "It changes files", askedAt: "" }),
        card(facts("cat a", { pcOnly: true, pcOnlyReason: QUESTION_WORDS.privateAtPc })),
        card(
          facts("rm a", {
            title: "Delete\n\u202e1 file?",
            touches: { text: `"${long}"`, places: [], count: null },
            sent: { ...SENT.internet, text: "Yes, to the internet (a.example)\nIs anything sent? No)", hosts: [] },
            reasons: ["one\u2028two\u200b", "  ", "\t"],
          }),
        ),
        card(undefined),
        card(undefined, { facts: { ...facts("ls"), undo: { answer: "yes" } } }),
        card(undefined, { facts: { pcOnly: true } }),
        card(undefined, { facts: { ...facts("ls"), undo: { text: "Perhaps" } } }),
      ]);
      expect(gone).toMatchObject({ none: false, onlyAtPc: false, title: 'Delete "a.jpg" for good?', touches: '"a.jpg" in your own folder', undoTone: "FINAL", sent: "[SENT_NOTHING]", exact: "rm a.jpg", reasons: ["It deletes files."] });
      expect(gone?.undo).toMatch(/^\[UNDO_(?:GONE_ONE|FINAL|GONE)\]$/);
      expect(sent?.sent).toBe("[WITH_PLACES|[SENT_INTERNET]|files.example.net, b.example]");
      expect(sentOn?.sent).toBe("[WITH_PLACES|[SENT_INTERNET]|[MAYBE_OTHERS|files.example.net]]");
      expect(many?.sent).toBe("[WITH_PLACES|[SENT_INTERNET]|[MAYBE_OTHERS|[ADDRESSES|4]]]");
      expect(many?.warnings).toEqual(["[COMMANDS_IN_ONE|4]"]);
      expect(unsure).toMatchObject({ touches: "[NO_IDEA]", undo: "[UNDO_UNKNOWN]", undoTone: "CARE", sent: "[SENT_UNKNOWN]", sentTone: "CARE", exact: "make all" });
      expect(atPc).toMatchObject({ onlyAtPc: true, why: "[PC_PRIVATE]" });
      // Text from outside: one line, nothing that is not seen, an end, and never taken for a known one.
      expect(odd?.title).toBe("Delete <U+202E>1 file?");
      expect(odd?.touches.length).toBeLessThanOrEqual(5_000);
      expect(odd?.touches).toMatch(/^"\u0645\u062c\u0644\u062f [^\n]*…$/);
      expect(odd?.sent).toBe("Yes, to the internet (a.example) Is anything sent? No)");
      expect(odd?.reasons).toEqual(["one two<U+200B>"]);
      expect(odd?.length).toBeGreaterThan(4_000);
      // Without all three answers there are no facts, and none is made up.
      expect(old).toMatchObject({ none: true, onlyAtPc: false });
      expect(half).toMatchObject({ none: true, onlyAtPc: false });
      expect(halfAtPc).toMatchObject({ none: true, onlyAtPc: true });
      // One that nobody marked is drawn as the worse, not as a yes.
      expect(unmarked).toMatchObject({ none: false, undo: "Perhaps", undoTone: "CARE" });
    },
    60_000,
  );

  it.skipIf(!onPath("javac") || !onPath("java"))(
    "have the answers about a synced folder in the language of the device, with the service's name",
    () => {
      const telling = (text: string, answer: keyof typeof SENT = "unknown"): object => card(facts("rm a", { sent: { ...SENT[answer], text, hosts: [] } }));
      const known = ["OneDrive", "Google Drive", "pCloud"];
      // What is no plain name is shown as it came, and so is a text that only begins like one of these.
      const others = [...["", "Drop_box", "a (b", "x), so it is copied to that service. (y"].map(SENT_ALONG.file), `${SENT_ALONG.change("OneDrive")} No.`];
      const said = onAndroid([
        ...(["nothingNew", "fileNotByHer", "changeNotByHer"] as const).map((name) => telling(SENT[name].text, name)),
        ...known.flatMap((service) => [telling(SENT_ALONG.file(service)), telling(SENT_ALONG.change(service))]),
        ...others.map((text) => telling(text)),
      ]).map(({ sent }) => sent);
      expect(said).toEqual([
        "[SENT_NOTHING_NEW]",
        "[SENT_FILE_NOT_BY_HER]",
        "[SENT_CHANGE_NOT_BY_HER]",
        ...known.flatMap((service) => [`[SENT_FILE_ALONG|${service}]`, `[SENT_CHANGE_ALONG|${service}]`]),
        ...others,
      ]);
      // Every name the PC has for a service is one that the apps take for one.
      const names = [...read("src/core/questionFacts/syncedFolders.ts").matchAll(/^ {2}\[\/.*\/, "([^"]+)"\],$/gm)].map((m) => m[1] ?? "");
      expect(names.length).toBeGreaterThan(10);
      expect(onAndroid(names.map((name) => telling(SENT_ALONG.change(name)))).map(({ sent }) => sent)).toEqual(names.map((name) => `[SENT_CHANGE_ALONG|${name}]`));
    },
    60_000,
  );
});

/** The body of the method or type that begins with these words. */
function block(source: string, start: string): string {
  const from = source.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  let depth = 0;
  for (let at = source.indexOf("{", from); at < source.length; at += 1) {
    if (source[at] === "{") depth += 1;
    else if (source[at] === "}" && --depth === 0) return source.slice(from, at + 1);
  }
  throw new Error(`${start} is not closed`);
}
function inOrder(source: string, ...parts: string[]): void {
  let at = 0;
  for (const part of parts) {
    const next = source.indexOf(part, at);
    expect(next, part).toBeGreaterThan(-1);
    at = next + part.length;
  }
}
const ORDER = ["What it touches", "Can it be undone?", "Is anything sent?"];

describe("every native screen with a yes shows the facts above it", () => {
  it("the Android notification, which has the yes only when all of it is there to be read", () => {
    const poller = read(`${PHONE}/AlertPollerService.java`);
    expect(poller).toMatch(
      /boolean here =\s*Notices\.writeQuestion\(\s*this, builder, CHANNEL_ID, text, facts, pcOnly\);\s*if \(here && !pcOnly\) \{\s*Notices\.addAnswers\(this, builder, approvalId, notifyId, pi\);\s*\} else if \(!pcOnly\) \{\s*Notices\.addLook\(this, builder, pi\);/,
    );
    const write = block(read(`${PHONE}/Notices.java`), "static boolean writeQuestion(");
    inOrder(write, "R.string.fact_none", "R.string.fact_touches", "R.string.fact_undo", "R.string.fact_sent", "R.string.fact_runs", "facts.warnings(", "facts.reasons()");
    expect(write).toContain("return facts == null || whole && !popsUp(context, channel);");
    expect(factTexts("phone-app", "values").get("fact_none")).toMatch(/^Your PC doesn’t say/);
  });

  it("the Wear OS watch, where the yes counts only after the last line above it", () => {
    const main = read(`${WEAR}/WatchMainActivity.java`);
    const page = block(main, "private void showQuestion(");
    inOrder(page, "WatchUi.title(", "addFacts(col, next, words)", "R.string.fact_none", "WatchUi.command(this, next.command)", "facts.warnings(words)", "R.string.ask_why", "questionEnd = ", "if (next.mayAnswer() && fits) {", "R.string.ask_refuse", "R.string.ask_allow", "Tone.FINAL");
    inOrder(block(main, "private void addFacts("), "R.string.fact_touches", "R.string.fact_undo", "R.string.fact_sent");
    expect(block(main, "private void noteHowFarRead()")).toContain("int end = questionEnd.getBottom();");
    const question = read(`${WEAR}/WatchQuestion.java`);
    expect(block(question, "boolean mayAnswer()")).toContain("if (facts != null && facts.length() > MOST_ABOUT_IT) return false;");
    expect(block(question, "boolean sameAs(")).toContain("facts.sameAs(other.facts)");
    // Both kinds of question bring them, and a long command does not cut the answer of the PC short.
    const client = read(`${WEAR}/WatchStationClient.java`);
    expect(client.match(/QuestionFacts\.of\((?:first|rawRecovery)\)/g)).toHaveLength(2);
    expect(client.match(/QuestionFacts\.onlyAtPc\((?:first|rawRecovery)\)/g)).toHaveLength(2);
    expect(block(client, "private static String readBody(")).toContain("< MOST_READ");
  });

  it("the iPhone and the Apple Watch", () => {
    const app = "ios-app/Sources";
    for (const file of [CORE, `${app}/AstraStationCore/QuestionFacts.swift`]) expect(existsSync(join(process.cwd(), file))).toBe(true);
    const card = block(read(`${app}/AstraStation/HybridRecoveryCardView.swift`), "struct HybridRecoveryCardView");
    inOrder(block(card, "var body: some View"), ...ORDER, "QuestionFacts.missing", "AstraCommandText(command: command)", "facts.warnings", "facts.reasons", "\n            answer\n");
    expect(card).toContain(".buttonStyle(proposal.facts?.undo.tone == .final ? .astraLoss : .astraMain)");
    const watch = read(`${app}/AstraWatchStation/WatchStationView.swift`);
    const page = watch.slice(watch.indexOf("private struct WatchQuestionPage: View {"));
    inOrder(block(page, "var body: some View"), "question.title", ...ORDER, "QuestionFacts.missing", "\n                bottom\n");
    inOrder(block(page, "private var bottom: some View"), "case .here:", "question.command", "besides(facts)", 'Button("Don\'t allow")', '"Allow once"', "case .onThePhone:");
    expect(read(`${app}/AstraStationCore/WatchQuestion.swift`)).toContain(
      "return Self.fitsOnTwoPages(command) && (facts?.length ?? 0) <= Self.mostAboutIt ? .here : .onThePhone",
    );
  });
});
