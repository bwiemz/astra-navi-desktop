/**
 * Task 14: the live check of "these two" Part A on real programs, with a real, headless daemon.
 * Run it only through live_a.sh, which starts it inside scripts/test-desktop.sh's invisible
 * desktop with the stand-in accessibility switch (a11ybus.py) and the stand-in Klipper
 * (klipper_standin.py). Marks are taken with the daemon's own `marks.capture` call; nothing is
 * typed or clicked anywhere. Selections are made through AT-SPI (atspi_do.py), windows are
 * raised by the nested KWin, and Konsole's own copy, pasted into KWrite, is the ground truth
 * for what Konsole has selected. No brain turn is started and no model is loaded.
 *
 * It prints each check's outcome and writes them all, as JSON, to LIVE_A_OUT.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { DesktopLayout } from "../../src/core/desktop.ts";
import { Hands } from "../../src/core/hands.ts";
import { linesHash } from "../../src/core/theseTwo/anchor.ts";
import type { Mark } from "../../src/core/theseTwo/types.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import type { MarksView } from "../../src/shared/ipc.ts";

const run = promisify(execFile);

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run me through live_a.sh`);
  return value;
}

const WORK = need("LIVE_A_WORK");
const PROBES = need("LIVE_A_PROBES");
const HANDS_DIR = need("LIVE_A_HANDS");
const KLIPPER_LOG = need("LIVE_A_KLIPPER_LOG");
const SWITCH_LOG = need("LIVE_A_SWITCH_LOG");
const OUT = need("LIVE_A_OUT");

type Verdict = "PASS" | "FAIL" | "UNTESTABLE";
interface Outcome {
  check: string;
  command: string;
  expected: string;
  got: string;
  verdict: Verdict;
}
const outcomes: Outcome[] = [];

function record(check: string, command: string, expected: unknown, got: unknown, ok: boolean) {
  const outcome: Outcome = {
    check,
    command,
    expected: JSON.stringify(expected),
    got: JSON.stringify(got),
    verdict: ok ? "PASS" : "FAIL",
  };
  outcomes.push(outcome);
  console.log(
    `[${outcome.verdict}] ${check}\n    command: ${command}\n    expected: ${outcome.expected}\n    got: ${outcome.got}`,
  );
}

function untestable(check: string, why: string): void {
  outcomes.push({ check, command: "-", expected: "-", got: why, verdict: "UNTESTABLE" });
  console.log(`[UNTESTABLE] ${check}: ${why}`);
}

// ---------------------------------------------------------------- programs in the test desktop

/** As a program starts from Plasma: it finds the accessibility bus through org.a11y.Bus. */
const FORCED_A11Y = new Set([
  "AT_SPI_BUS_ADDRESS",
  "QT_LINUX_ACCESSIBILITY_ALWAYS_ON",
  "NO_AT_BRIDGE",
  "GNOME_ACCESSIBILITY",
  "ACCESSIBILITY_ENABLED",
]);

function plainEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !FORCED_A11Y.has(key)));
}

const programs = new Map<string, ChildProcess>();

function launch(name: string, command: string, args: string[]): void {
  const log = openSync(path.join(WORK, `${name}.log`), "a");
  const child = spawn(command, args, {
    env: plainEnv(),
    stdio: ["ignore", log, log],
    detached: true,
  });
  closeSync(log);
  programs.set(name, child);
  console.log(`  started ${name} (pid ${child.pid ?? "?"})`);
}

async function stopProgram(name: string): Promise<void> {
  const child = programs.get(name);
  if (!child?.pid) return;
  programs.delete(name);
  const group = -child.pid;
  try {
    process.kill(group, "SIGTERM");
  } catch {
    return; // already gone
  }
  await sleep(1500);
  try {
    process.kill(group, "SIGKILL");
  } catch {
    // gone after the first signal
  }
  console.log(`  stopped ${name}`);
}

/** Makes the program's window the active one, through the nested KWin's scripting. */
async function raise(resourceClass: string): Promise<void> {
  const js = path.join(WORK, `raise-${resourceClass}.js`);
  await writeFile(
    js,
    `for (const w of workspace.windowList()) { if (String(w.resourceClass).toLowerCase().indexOf(${JSON.stringify(resourceClass)}) >= 0) { workspace.activeWindow = w; } }\n`,
  );
  const loaded = await run("busctl", [
    "--user",
    "call",
    "org.kde.KWin",
    "/Scripting",
    "org.kde.kwin.Scripting",
    "loadScript",
    "ss",
    js,
    `raise-${resourceClass}-${Date.now()}`,
  ]);
  const id = loaded.stdout.trim().split(/\s+/)[1] ?? "";
  const start = (object: string) =>
    run("busctl", ["--user", "call", "org.kde.KWin", object, "org.kde.kwin.Script", "run"]);
  await start(`/Scripting/Script${id}`).catch(() => start(`/${id}`));
  await sleep(800);
}

async function atspi(op: string, ...args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await run(
    "python3",
    ["-I", path.join(PROBES, "atspi_do.py"), HANDS_DIR, op, ...args],
    { env: plainEnv(), timeout: 60_000 },
  );
  const last = stdout.trim().split("\n").pop() ?? "{}";
  return JSON.parse(last) as Record<string, unknown>;
}

/** The switch set from outside the daemon, as another program would. */
async function setSwitch(on: boolean): Promise<void> {
  await run("busctl", [
    "--user",
    "set-property",
    "org.a11y.Bus",
    "/org/a11y/bus",
    "org.a11y.Status",
    "IsEnabled",
    "b",
    String(on),
  ]);
  await sleep(on ? 1500 : 500);
}

async function switchIsOn(): Promise<boolean> {
  const { stdout } = await run("busctl", [
    "--user",
    "get-property",
    "org.a11y.Bus",
    "/org/a11y/bus",
    "org.a11y.Status",
    "IsEnabled",
  ]);
  return stdout.trim() === "b true";
}

async function setClipboard(text: string): Promise<void> {
  await run("busctl", [
    "--user",
    "call",
    "org.kde.klipper",
    "/klipper",
    "org.kde.klipper.klipper",
    "setClipboardContents",
    "s",
    text,
  ]);
}

async function lineCount(file: string, word: string): Promise<number> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.includes(word)).length;
}

const klipperReads = () => lineCount(KLIPPER_LOG, "getClipboardContents");
const switchChanges = () => lineCount(SWITCH_LOG, "switch ");

/** Konsole's own copy of its selection, pasted into the scratch KWrite: what it has selected. */
async function konsoleCopy(): Promise<string> {
  await raise("konsole");
  await atspi("press", "konsole", "Copy");
  await sleep(500);
  await raise("kwrite");
  const pasted = await atspi("paste", "kwrite");
  return String(pasted["text"] ?? "").replace(/\n+$/, "");
}

// ---------------------------------------------------------------- the daemon

const helperOps: string[] = [];
const handsProto = Hands.prototype as unknown as {
  ask(op: string, ...rest: unknown[]): Promise<Record<string, unknown>>;
};
const realAsk = handsProto.ask;
handsProto.ask = function (this: unknown, op: string, ...rest: unknown[]) {
  helperOps.push(op);
  return realAsk.call(this, op, ...rest);
};
const reads = () => helperOps.filter((op) => op === "read_selection").length;

interface Internals {
  theseTwo: { store: { get(label: "A" | "B"): Mark | null } };
  watchSupervisor: { services(): { approve(dir: string): Promise<void> } };
  platformAdapter: { windowManager: { layout(): Promise<DesktopLayout> } } | null;
}

async function main(): Promise<void> {
  const dataDir = path.join(WORK, "astra-data");
  await mkdir(dataDir, { recursive: true });
  // A fresh data folder would otherwise start a morning briefing, a brain turn and a model.
  await writeFile(
    path.join(dataDir, "config.json"),
    JSON.stringify({ morningBriefing: false, doNotDisturb: true }),
  );
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: path.join(WORK, "astra-workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  const inside = daemon as unknown as Internals;
  const rpc = async (name: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(name);
    if (!handler) throw new Error(`no ${name} call`);
    return await handler(params, { emitEvent: () => undefined, principal: "owner" });
  };
  const capture = async (params: Record<string, unknown> = {}) =>
    (await rpc("marks.capture", params)) as MarksView;
  const list = async () => (await rpc("marks.list")) as MarksView;
  const forget = async (which: "A" | "B" | "both") =>
    (await rpc("marks.forget", { which })) as MarksView;
  const text = (label: "A" | "B") => inside.theseTwo.store.get(label)?.text ?? null;
  const front = async (): Promise<string> => {
    const layout = await inside.platformAdapter?.windowManager.layout().catch(() => null);
    return layout?.windows.find((w) => w.active)?.app ?? "none";
  };
  const summary = (view: MarksView) =>
    view.marks.map((m) => ({
      label: m.label,
      source: m.source,
      route: m.route,
      place: m.place,
      preview: m.preview,
      hidden: m.hidden,
    }));

  console.log("== starting the daemon");
  await daemon.start();
  try {
    const keep = (await rpc("config.get", { path: "theseTwo.keepAccessibilityOn" })) as {
      value: unknown;
    };
    console.log(`  theseTwo.keepAccessibilityOn = ${String(keep.value)}`);
    const scratch = path.join(WORK, "scratch.txt");
    await writeFile(scratch, "");

    // ------------------------------------------------ 1. Konsole, the switch off: a short hold
    console.log("== 1. Konsole with a selected line");
    launch("kwrite-scratch", "kwrite", [scratch]);
    launch("konsole-diff", "konsole", [
      "--separate",
      "--hold",
      "-e",
      "cat",
      path.join(PROBES, "diff.txt"),
    ]);
    await sleep(7000);
    await setSwitch(true);
    const diffRows = await atspi("konsole_rows", "@@ -10,3 +10,3 @@");
    const w = Number(diffRows["trueWidth"]);
    const line = "+    int ZEBRA_42 = 42;";
    // Konsole's set_selection end is its last selected cell, like its get_selection.
    await atspi("select_cells", "konsole", String(4 * w), String(4 * w + line.length - 1));
    const konsoleTruth = await konsoleCopy();
    await setSwitch(false);
    await raise("konsole");
    const fg1 = await front();
    const v1 = await capture();
    record(
      "1. Konsole: the selected line is taken as A (switch off, the capture's own hold)",
      `select_cells konsole ${4 * w} ${4 * w + line.length - 1}; switch off; raise konsole; marks.capture {}`,
      { label: "A", source: "Konsole", route: "atspi", text: konsoleTruth },
      { front: fg1, marks: summary(v1), text: text("A"), notice: v1.notice },
      v1.marks[0]?.label === "A" &&
        v1.marks[0]?.source === "Konsole" &&
        v1.marks[0]?.route === "atspi" &&
        text("A") === konsoleTruth &&
        konsoleTruth === line,
    );
    await stopProgram("konsole-diff");

    // ------------------------------------------------ 2. meld, started without NO_AT_BRIDGE
    console.log("== 2. meld");
    launch("meld", "meld", [path.join(PROBES, "a.txt"), path.join(PROBES, "b.txt")]);
    await sleep(8000);
    const meldSel = await atspi("select", "meld", "ZEBRA_42", "0", "8");
    console.log(`  meld selection: ${JSON.stringify(meldSel)}`);
    await raise("meld");
    const fg2 = await front();
    const v2 = await capture();
    record(
      "2. meld (env -u NO_AT_BRIDGE): the selection is taken as B",
      "select meld ZEBRA_42 0 8 (focused); raise meld; marks.capture {}",
      { label: "B", source: "Meld", route: "atspi", text: "ZEBRA_42" },
      { front: fg2, marks: summary(v2), text: text("B"), notice: v2.notice },
      v2.marks[1]?.label === "B" &&
        v2.marks[1]?.source === "Meld" &&
        v2.marks[1]?.route === "atspi" &&
        text("B") === "ZEBRA_42",
    );

    // ------------------------------------------------ 6a. the list, a third press, forgetting
    const l6 = await list();
    record(
      "6a. marks.list matches what was taken (Konsole A, meld B)",
      "marks.list",
      [
        { label: "A", source: "Konsole", preview: line },
        { label: "B", source: "Meld", preview: "ZEBRA_42" },
      ],
      summary(l6),
      l6.marks.length === 2 &&
        l6.marks[0]?.label === "A" &&
        l6.marks[0]?.source === "Konsole" &&
        l6.marks[0]?.preview === line &&
        l6.marks[1]?.label === "B" &&
        l6.marks[1]?.source === "Meld" &&
        l6.marks[1]?.preview === "ZEBRA_42",
    );
    const third = await capture();
    record(
      "6a. a third press with A and B held takes nothing",
      "marks.capture {}",
      "You have A and B. Clear one first.",
      { notice: third.notice, marks: third.marks.length },
      third.notice === "You have A and B. Clear one first." && third.marks.length === 2,
    );
    const afterA = await forget("A");
    const afterBoth = await forget("both");
    record(
      "6a. marks.forget A, then both, clears them",
      'marks.forget {"which":"A"}; marks.forget {"which":"both"}',
      { afterA: ["B"], afterBoth: [] },
      { afterA: afterA.marks.map((m) => m.label), afterBoth: afterBoth.marks.map((m) => m.label) },
      afterA.marks.length === 1 && afterA.marks[0]?.label === "B" && afterBoth.marks.length === 0,
    );
    await stopProgram("meld");

    // ------------------------------------------------ 7, 8. Konsole's grid: R29, the exclusive end
    console.log("== 7. Konsole row width (R29), blank lines, the whole-selection hash");
    const repo = path.join(WORK, "repo");
    await mkdir(repo, { recursive: true });
    const tickLines = [
      "void tick() {",
      "    int ZEBRA_42 = 42;",
      "",
      "    update_world_state(ZEBRA_42);",
      "}",
      "",
      "void tock() {",
      "    int ZEBRA_42 = 42;",
      "    update_world_state(ZEBRA_42);",
      "}",
    ];
    await writeFile(path.join(repo, "tick.cpp"), `${tickLines.join("\n")}\n`);
    const git = (...args: string[]) =>
      run("git", [
        "-C",
        repo,
        "-c",
        "user.name=live",
        "-c",
        "user.email=live@example.invalid",
        ...args,
      ]);
    await git("init", "-q", "-b", "main");
    await git("add", "tick.cpp");
    await git("commit", "-q", "-m", "fixture");
    await inside.watchSupervisor.services().approve(repo);
    launch("konsole-tick", "konsole", [
      "--separate",
      "--hold",
      "-e",
      "cat",
      path.join(repo, "tick.cpp"),
    ]);
    await sleep(7000);
    await setSwitch(true);
    const rows = await atspi("konsole_rows", tickLines[1] ?? "");
    const width = Number(rows["trueWidth"]);
    const count = Number(rows["count"]);
    record(
      "7. R29: the helper's row width on a real Konsole, and its sanity check",
      "konsole_rows (hands._konsole_row_width on the terminal; true width from where line 2 starts)",
      { helperWidth: width, sane: "1..1000, divides the cell count" },
      rows,
      Number(rows["helperWidth"]) === width && width >= 1 && width <= 1000 && count % width === 0,
    );
    const last = tickLines[3] ?? "";
    await atspi("select_cells", "konsole", String(width), String(3 * width + last.length - 1));
    const blockTruth = await konsoleCopy();
    await setSwitch(false);
    await raise("konsole");
    const v7 = await capture();
    const a7 = inside.theseTwo.store.get("A");
    const anchor = a7?.anchor?.kind === "file" ? a7.anchor : null;
    const expectedBlock = tickLines.slice(1, 4).join("\n");
    record(
      "7. a multi-line Konsole selection keeps its blank line in the exact rows",
      `select_cells konsole ${width} ${3 * width + last.length - 1}; switch off; raise konsole; marks.capture {}`,
      expectedBlock,
      { text: a7?.text ?? null, konsoleCopy: blockTruth, notice: v7.notice },
      a7?.text === expectedBlock && blockTruth === expectedBlock,
    );
    record(
      "7. the whole-selection hash anchors it in tick.cpp, lines 2-4 (not tock's twin lines)",
      "the same capture; the repo approved as a build-watch root; linesHash of the file's lines 2-4",
      { place: "tick.cpp:2-4", linesHash: linesHash(tickLines.slice(1, 4)) },
      { place: v7.marks[0]?.place ?? null, linesHash: anchor?.linesHash ?? null, said: v7.notice },
      v7.marks[0]?.place === "tick.cpp:2-4" &&
        anchor?.linesHash === linesHash(tickLines.slice(1, 4)),
    );
    await forget("both");

    console.log("== 8. the end of get_selection: Konsole");
    await setSwitch(true);
    const at = width + (tickLines[1] ?? "").indexOf("ZEBRA_42");
    await atspi("select_cells", "konsole", String(at), String(at + 7));
    const spanTruth = await konsoleCopy();
    await setSwitch(false);
    await raise("konsole");
    await capture();
    record(
      "8. Konsole: a known span is taken as Konsole itself copies it",
      `select_cells konsole ${at} ${at + 7} (cells of ZEBRA_42); marks.capture {}`,
      { konsoleCopy: "ZEBRA_42" },
      { taken: text("A"), konsoleCopy: spanTruth },
      spanTruth === "ZEBRA_42" && text("A") === spanTruth,
    );
    await forget("both");
    await stopProgram("konsole-tick");
    await stopProgram("kwrite-scratch");

    // ------------------------------------------------ 3, 9. browsers, the setting on first
    console.log("== 3. Firefox with keepAccessibilityOn on");
    await rpc("config.set", { path: "theseTwo.keepAccessibilityOn", value: true });
    let held = false;
    for (let i = 0; i < 20 && !held; i++) {
      await sleep(250);
      held = await switchIsOn();
    }
    await sleep(1500);
    console.log(`  the switch is ${held ? "on" : "still off"} after the setting`);
    const profile = path.join(WORK, "ff");
    await mkdir(profile, { recursive: true });
    await copyFile(path.join(PROBES, "user.js"), path.join(profile, "user.js"));
    launch("firefox", "firefox", [
      "--no-remote",
      "--profile",
      profile,
      `file://${PROBES}/diff.html`,
    ]);
    await sleep(15000);
    await raise("firefox");
    const fg3 = await front();
    const v3 = await capture();
    const firefoxText = "    int zebra = 41;\n11\t+    int ZEBRA_42 = 42";
    record(
      "3. Firefox on diff.html (switch on before the page selected): taken as A; 8. its end is exclusive (no ';')",
      "config.set theseTwo.keepAccessibilityOn true; firefox diff.html; raise firefox; marks.capture {}",
      { label: "A", source: "Firefox", text: firefoxText },
      { front: fg3, marks: summary(v3), text: text("A"), notice: v3.notice },
      v3.marks[0]?.label === "A" && v3.marks[0]?.source === "Firefox" && text("A") === firefoxText,
    );

    console.log("== 9. Chrome with --force-renderer-accessibility");
    const chromeArgs = (page: string) => [
      `--user-data-dir=${path.join(WORK, "chrome")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-component-update",
      "--disable-default-apps",
      "--password-store=basic",
      "--proxy-server=127.0.0.1:9",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--ozone-platform=wayland",
      "--force-renderer-accessibility",
      `file://${PROBES}/${page}`,
    ];
    launch("chrome", "google-chrome-stable", chromeArgs("diff.html"));
    await sleep(15000);
    await raise("chrome");
    const fg9 = await front();
    const v9 = await capture();
    const chromeText = "    int zebra = 41;\n11\n+    int ZEBRA_42 = 42";
    record(
      "9. R30: Chrome, a selection across cells, read in document order, taken as B",
      "google-chrome-stable --force-renderer-accessibility (throwaway profile, network blocked) diff.html; raise chrome; marks.capture {}",
      { label: "B", source: "Chrome", text: chromeText },
      { front: fg9, marks: summary(v9), text: text("B"), notice: v9.notice },
      v9.marks[1]?.label === "B" && v9.marks[1]?.source === "Chrome" && text("B") === chromeText,
    );
    const l6b = await list();
    record(
      "6b. marks.list matches (Firefox A, Chrome B)",
      "marks.list",
      ["A Firefox", "B Chrome"],
      summary(l6b),
      l6b.marks.map((m) => `${m.label} ${m.source}`).join(",") === "A Firefox,B Chrome",
    );
    await forget("both");
    await stopProgram("chrome");
    launch("chrome", "google-chrome-stable", chromeArgs("diff_same.html"));
    await sleep(15000);
    await raise("chrome");
    const v9b = await capture();
    record(
      "9. Chrome, a selection inside one cell; 8. its end is exclusive",
      "google-chrome-stable ... diff_same.html (offsets 9..17 of the added line); marks.capture {}",
      { label: "A", text: "ZEBRA_42" },
      { marks: summary(v9b), text: text("A") },
      v9b.marks[0]?.label === "A" && text("A") === "ZEBRA_42",
    );
    await forget("both");
    await stopProgram("chrome");
    await stopProgram("firefox");
    await rpc("config.set", { path: "theseTwo.keepAccessibilityOn", value: false });
    await sleep(1000);

    // ------------------------------------------------ 4. KWrite: copy, then mark
    console.log("== 4. KWrite, copy then mark, through the stand-in Klipper");
    const kwriteFile = path.join(WORK, "kwrite.txt");
    const warning = "LogShooter: Warning: Ammo pool exhausted for weapon Rifle_02";
    const passwordLike = "Tq7#Lm9$Rv2!Xp4@Zk8w";
    await writeFile(kwriteFile, `${warning}\n${passwordLike}\n`);
    launch("kwrite", "kwrite", [kwriteFile]);
    await sleep(7000);
    await raise("kwrite");
    const k0 = await klipperReads();
    const p1 = await capture();
    const k1 = await klipperReads();
    record(
      "4. KWrite, first press with nothing selected: a snapshot (one Klipper read), nothing taken",
      "raise kwrite; marks.capture {}",
      { marks: 0, awaitingCopy: true, klipperReads: 1 },
      {
        marks: p1.marks.length,
        awaitingCopy: p1.awaitingCopy,
        klipperReads: k1 - k0,
        notice: p1.notice,
      },
      p1.marks.length === 0 && p1.awaitingCopy && k1 - k0 === 1,
    );
    await setSwitch(true);
    const copied = String((await atspi("line", "kwrite", "0"))["text"] ?? "");
    await setSwitch(false);
    await setClipboard(copied);
    await raise("kwrite");
    const p2 = await capture();
    const k2 = await klipperReads();
    record(
      "4. KWrite, second press after the copy: KWrite's text is taken",
      "setClipboardContents <KWrite line 1, read over AT-SPI>; marks.capture {}",
      { label: "A", source: "KWrite", route: "clipboard", text: warning, klipperReads: 1 },
      { marks: summary(p2), text: text("A"), klipperReads: k2 - k1, notice: p2.notice },
      copied === warning &&
        p2.marks[0]?.label === "A" &&
        p2.marks[0]?.source === "KWrite" &&
        p2.marks[0]?.route === "clipboard" &&
        text("A") === warning &&
        k2 - k1 === 1,
    );
    const p3 = await capture();
    const p4 = await capture();
    record(
      "4. an unchanged clipboard is not taken",
      "marks.capture {} (snapshot); marks.capture {} (no copy between)",
      "Nothing new was copied since your first press, so I didn't take anything. Press the key, copy it, and press again.",
      { first: p3.awaitingCopy, notice: p4.notice, marks: p4.marks.length },
      p3.awaitingCopy &&
        p4.marks.length === 1 &&
        p4.notice ===
          "Nothing new was copied since your first press, so I didn't take anything. Press the key, copy it, and press again.",
    );
    await capture();
    await setClipboard(passwordLike);
    const p6 = await capture();
    record(
      "4. a password-like item is refused",
      "marks.capture {}; setClipboardContents <a lone 20-character mixed token>; marks.capture {}",
      "That looks like a password; I won't take it.",
      { notice: p6.notice, marks: p6.marks.length },
      p6.notice === "That looks like a password; I won't take it." && p6.marks.length === 1,
    );
    const l6c = await list();
    record(
      "6c. marks.list matches (KWrite A, by the clipboard)",
      "marks.list",
      [{ label: "A", source: "KWrite", route: "clipboard", preview: warning }],
      summary(l6c),
      l6c.marks.length === 1 &&
        l6c.marks[0]?.label === "A" &&
        l6c.marks[0]?.source === "KWrite" &&
        l6c.marks[0]?.route === "clipboard" &&
        l6c.marks[0]?.preview === warning,
    );

    // ------------------------------------------------ 10. a lock drops marks and a waiting copy
    console.log("== 10. lock");
    const pending = await capture();
    const lockedOn = await rpc("screenLock.set", { locked: true });
    const whileLocked = await list();
    const pressLocked = await capture();
    await rpc("screenLock.set", { locked: false });
    await setClipboard("copied after the lock, before a second press");
    const afterUnlock = await capture();
    record(
      "10. a lock drops both marks and the waiting clipboard snapshot",
      'marks.capture {} (snapshot, A held); screenLock.set {"locked":true}; marks.list; marks.capture {}; screenLock.set {"locked":false}; setClipboardContents ...; marks.capture {}',
      {
        before: { marks: 1, awaitingCopy: true },
        locked: {
          marks: 0,
          awaitingCopy: false,
          press: "Your screen is locked, so I won't mark anything.",
        },
        afterUnlock: "a first press again (a snapshot), not a take",
      },
      {
        before: { marks: pending.marks.length, awaitingCopy: pending.awaitingCopy },
        lockCall: lockedOn,
        locked: {
          marks: whileLocked.marks.length,
          awaitingCopy: whileLocked.awaitingCopy,
          press: pressLocked.notice,
        },
        afterUnlock: {
          marks: afterUnlock.marks.length,
          awaitingCopy: afterUnlock.awaitingCopy,
          notice: afterUnlock.notice,
        },
      },
      pending.marks.length === 1 &&
        pending.awaitingCopy &&
        whileLocked.marks.length === 0 &&
        !whileLocked.awaitingCopy &&
        pressLocked.notice === "Your screen is locked, so I won't mark anything." &&
        afterUnlock.marks.length === 0 &&
        afterUnlock.awaitingCopy,
    );
    await forget("both");

    // ------------------------------------------------ 5. an excluded app: refused, nothing read
    console.log("== 5. an excluded app");
    const policy = daemon.getMemoryStore()?.getExclusionPolicy();
    if (!policy) {
      untestable("5. excluded app", "the daemon has no exclusion policy (memory store not open)");
    } else {
      policy.addRule({ apps: ["kwrite"], reason: "Task 14 live check" });
      await setSwitch(true);
      const kwSel = await atspi("select", "kwrite", "Rifle_02", "0", "8");
      console.log(`  kwrite selection: ${JSON.stringify(kwSel)}`);
      await setSwitch(false);
      await raise("kwrite");
      const before = {
        reads: reads(),
        ops: helperOps.length,
        klipper: await klipperReads(),
        switch: await switchChanges(),
      };
      const v5 = await capture();
      await sleep(1500);
      const after = {
        reads: reads(),
        ops: helperOps.length,
        klipper: await klipperReads(),
        switch: await switchChanges(),
      };
      record(
        "5. an excluded app (KWrite, by an app rule) is refused, with zero reads",
        'ExclusionPolicy.addRule {"apps":["kwrite"]}; KWrite with a selection; raise kwrite; marks.capture {}',
        {
          notice: "That window is one you've kept me out of.",
          marks: 0,
          readSelection: 0,
          helperOps: 0,
          klipperReads: 0,
          switchChanges: 0,
        },
        {
          notice: v5.notice,
          marks: v5.marks.length,
          readSelection: after.reads - before.reads,
          helperOps: after.ops - before.ops,
          klipperReads: after.klipper - before.klipper,
          switchChanges: after.switch - before.switch,
        },
        v5.notice === "That window is one you've kept me out of." &&
          v5.marks.length === 0 &&
          after.reads === before.reads &&
          after.ops === before.ops &&
          after.klipper === before.klipper &&
          after.switch === before.switch,
      );
    }
    await stopProgram("kwrite");
    console.log(
      `== helper ops this run: ${JSON.stringify(helperOps.reduce<Record<string, number>>((all, op) => ({ ...all, [op]: (all[op] ?? 0) + 1 }), {}))}`,
    );
  } finally {
    for (const name of [...programs.keys()]) await stopProgram(name);
    await daemon.stop().catch((error: unknown) => console.log(`  daemon stop: ${String(error)}`));
    await writeFile(OUT, `${JSON.stringify(outcomes, null, 2)}\n`);
    const tally = outcomes.reduce<Record<string, number>>(
      (all, o) => ({ ...all, [o.verdict]: (all[o.verdict] ?? 0) + 1 }),
      {},
    );
    console.log(`== done: ${JSON.stringify(tally)}; outcomes in ${OUT}`);
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(
      `live_a failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    process.exit(1);
  },
);
