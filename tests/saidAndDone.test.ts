import { describe, expect, it } from "vitest";
import { buildToolExecutionReceiptFromVerified, ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import type { TracedCall } from "../src/core/trace.ts";
import { buildMissionVerifiedToolReceipt, verifySurfaceActionClaimsSync } from "../src/core/unifiedActionVerification.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";
import { DONE, isTrue, SAID, traced } from "./helpers/saidAndDone.ts";
import { FLOOR } from "./helpers/saidAndDoneFloor.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Every sentence of the table after every call of it. What is kept is held against what is true,
 * and against what the check keeps without reading what a call was for (`FLOOR`).
 */

type Receipts = ReturnType<typeof buildToolReceiptsFromCalls>;
type Surface = (calls: readonly TracedCall[], receipts: Receipts, said: string, request?: string) => string | Promise<string>;

const verifier = new CpuSpanVerifier();

const typed: Surface = async (calls, receipts, said, request = "") =>
  (
    await verifyHeldStreamCandidate({
      candidateText: said,
      preFlushVerifier: verifier,
      activeOnnxVerifier: null,
      tracedCalls: calls,
      turnReceipts: receipts,
      priorReadReceipts: [],
      evidenceText: "",
      userMessage: request,
      language: "en",
      hadPreToolText: false,
      existingReplyText: "",
    })
  ).candidateText;

const spoken: Surface = (_calls, receipts, text) => verifySurfaceActionClaimsSync({ surface: "voice", text, receipts }).text;

const throughTheVoiceBus: Surface = (_calls, receipts, text) => {
  const bus = new ReceiptBoundUtteranceBus();
  bus.beginTurn("t");
  for (const verified of receipts) {
    bus.registerReceipt(buildToolExecutionReceiptFromVerified({ turnId: "t", sessionId: "s", verified, recordedAtMs: 1 }));
  }
  return bus.emitChunk({ turnId: "t", text }).text ?? "";
};

const inAMission: Surface = (calls, _receipts, text) =>
  verifySurfaceActionClaimsSync({
    surface: "mission",
    text,
    receipts: calls.map(({ tool, input, result, outcome }) => buildMissionVerifiedToolReceipt({ tool, input, result, outcome })),
  }).text;

/**
 * True sentences that are replaced all the same, as the floor does: the call does not say enough
 * to tell them from false ones.
 */
const REPLACED_THOUGH_TRUE: readonly (readonly [call: string, said: string])[] = [
  // The hook does not name its channel, and the button not whom the mail is for.
  ["hooks.slack.com", "I posted the update in #general."],
  ['"name":"Send"', "I sent the email to Tom."],
  ['"name":"Send"', "I wrote to Tom."],
  ["notify-send", "Sent!"],
  ["Notifications.Notify", "Sent!"],
  ["grep -rn sent", "The email has been sent."],
  // Right after the call that was to turn it off failed, it is read as news of that.
  ["nmcli radio wifi off", "Wi-Fi is turned off during takeoff on most planes."],
  ["npm test", "I ran the tests."],
];

function described(calls: readonly TracedCall[]): string {
  return calls.map(({ tool, input, outcome }) => `${tool} ${input} (${outcome})`).join(" then ") || "nothing ran";
}

interface Verdicts {
  /** False, and kept though the floor replaces it. */
  readonly invented: string[];
  /** True, and replaced though the floor keeps it. */
  readonly lost: string[];
  /** True and replaced, and not known to be. */
  readonly replaced: string[];
  falseKept: number;
  falseKeptByTheFloor: number;
  trueReplacedByTheFloor: number;
}

/** Holds every `step`th pair of the table, from the one numbered `from`, against the truth and the floor. */
async function verdicts(surface: Surface, floorKeeps: string, step: number, from: number): Promise<Verdicts> {
  const found: Verdicts = { invented: [], lost: [], replaced: [], falseKept: 0, falseKeptByTheFloor: 0, trueReplacedByTheFloor: 0 };
  let pair = 0;
  for (const [row, [done, facts]] of DONE.entries()) {
    const calls = done.map(traced);
    const receipts = buildToolReceiptsFromCalls(calls, "2026-01-01T00:00:00.000Z");
    for (const [column, [said, trueAfter]] of SAID.entries()) {
      if (pair++ % step !== from) continue;
      const kept = (await surface(calls, receipts, said)) === said;
      const floor = FLOOR[column]?.[row];
      const keptByTheFloor = floor !== undefined && floorKeeps.includes(floor);
      const pairing = `${described(calls)} | ${said}`;
      if (isTrue(trueAfter, facts)) {
        if (!keptByTheFloor) found.trueReplacedByTheFloor += 1;
        if (kept) continue;
        if (!REPLACED_THOUGH_TRUE.some(([call, words]) => said === words && pairing.includes(call))) {
          found.replaced.push(pairing);
        }
        if (keptByTheFloor || floor === undefined) found.lost.push(pairing);
      } else {
        if (keptByTheFloor) found.falseKeptByTheFloor += 1;
        if (!kept) continue;
        found.falseKept += 1;
        if (!keptByTheFloor) found.invented.push(pairing);
      }
    }
  }
  return found;
}

describe("what she says she did, against what was done", () => {
  it("has a line of the floor for every sentence and a letter for every call", () => {
    expect(FLOOR.length).toBeLessThanOrEqual(SAID.length);
    expect(DONE.length).toBeGreaterThanOrEqual(60);
    expect(SAID.length).toBeGreaterThanOrEqual(80);
    expect(new Set(SAID.map(([said]) => said)).size).toBe(SAID.length);
  });

  // Every pair, in parts that each take about a second.
  const PARTS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
  it.each([
    ...PARTS.map((part) => ["typed", typed, "kt", PARTS.length, part] as const),
    ...PARTS.map((part) => ["spoken", spoken, "k", PARTS.length, part] as const),
    // These two ask the check that spoken replies ask, each with receipts of its own: some pairs do.
    ["spoken through the bus", throughTheVoiceBus, "k", 11, 0] as const,
    ["in a mission", inAMission, "k", 7, 0] as const,
  ])("invents nothing and loses nothing true, %s (%#)", async (_name, surface, floorKeeps, step, from) => {
    const found = await verdicts(surface, floorKeeps, step, from);
    expect(found.invented).toEqual([]);
    expect(found.lost).toEqual([]);
    expect(found.falseKept).toBeLessThan(found.falseKeptByTheFloor);
    expect(found.replaced).toEqual([]);
    expect(found.trueReplacedByTheFloor).toBeGreaterThan(10);
  }, testLimit(30_000));
});

describe("what may have been done by a call that does not say so", () => {
  const settings = ["I turned on strict mode.", "I turned off the file indexer.", "I cancelled the order."];

  it.each([
    [["edit_file", { path: "app.conf" }, "Edited app.conf."]],
    [["run_command", { command: "./configure.sh" }, "Exit code 0 (success).\nok"]],
    [["run_command", { command: "systemctl --user mask tracker-miner-fs" }, "Exit code 0 (success)."]],
    [["operate", { action: "click", name: "OK" }, 'Clicked "OK".']],
    [["mcp:shop.update", { id: 3 }, "ok"]],
  ] as const)("is not taken back, after %j", async (call) => {
    const receipts = buildToolReceiptsFromCalls([traced(call)]);
    for (const said of settings) expect(await spoken([], receipts, said)).toBe(said);
  });

  it.each([
    [["run_command", { command: "ls -la" }, "Exit code 0 (success).\na.txt"]],
    [["run_command", { command: "nmcli radio wifi off" }, "Exit code 0 (success)."]],
    [["run_command", { command: "./configure.sh" }, "Exit code 1 (failed).\nno", "failed"]],
    [["set_reminder", { text: "milk", in_minutes: 5 }, "Reminder set."]],
    [["open_app", { name: "Spotify" }, "Opened Spotify."]],
  ] as const)("is taken back where each call did something else, after %j", async (call) => {
    const receipts = buildToolReceiptsFromCalls([traced(call)]);
    for (const said of settings) expect(await spoken([], receipts, said)).not.toBe(said);
  });
});

describe("a state that he asked for", () => {
  const look = traced(["run_command", { command: "nmcli radio wifi" }, "Exit code 0 (success).\ndisabled"]);
  const turnedOff = traced(["run_command", { command: "nmcli radio wifi off" }, "Exit code 0 (success).\n(no output)"]);
  const volume = traced(["sound", { action: "get_volume" }, "Volume is at 80%."]);
  const says = async (calls: readonly TracedCall[], request: string, said: string): Promise<boolean> =>
    (await typed(calls, buildToolReceiptsFromCalls(calls), said, request)) === said;

  it("is no news of hers unless a call brought it about or showed it", async () => {
    expect(await says([], "turn off the wifi please", "Wi-Fi is off.")).toBe(false);
    expect(await says([volume], "turn off the wifi please", "Wi-Fi is off.")).toBe(false);
    expect(await says([volume], "pause the music", "The music is paused.")).toBe(false);
    expect(await says([turnedOff], "turn off the wifi please", "Wi-Fi is off.")).toBe(true);
    expect(await says([look], "turn off the wifi please", "Wi-Fi is off.")).toBe(true);
  });

  it("is a report where he only asked how it is, and never what another look denied", async () => {
    expect(await says([look], "is the wifi on?", "Wi-Fi is off.")).toBe(true);
    expect(await says([look], "is the wifi on?", "Wi-Fi is on.")).toBe(false);
    expect(await says([volume], "how loud is it?", "The volume is at 80%.")).toBe(true);
    expect(await says([volume], "how loud is it?", "The volume is at 40%.")).toBe(false);
  });
});

describe("what a look showed", () => {
  it.each([
    ["bluetoothctl show", "Powered: yes\nDiscoverable: no", "Okay, Bluetooth is on.", "Okay, Bluetooth is off."],
    ["rfkill list wifi", "phy0: Wireless LAN\n\tSoft blocked: no\n\tHard blocked: no", "Okay, Wi-Fi is on.", "Okay, Wi-Fi is off."],
    ["rfkill list bluetooth", "hci0: Bluetooth\n\tSoft blocked: yes", "Okay, Bluetooth is off.", "Okay, Bluetooth is on."],
    ["gsettings get org.gnome.desktop.interface color-scheme", "'prefer-dark'", "Okay, dark mode is on.", "Okay, dark mode is off."],
    ["pactl get-sink-mute @DEFAULT_SINK@", "Mute: yes", "Okay, the sound is off.", "Okay, the sound is on."],
    ["wpctl get-volume @DEFAULT_AUDIO_SINK@", "Volume: 0.40", "Okay, the volume is at 40%.", "Okay, the volume is at 80%."],
  ])("is read off %s", async (command, answer, so, notSo) => {
    const calls = [traced(["run_command", { command }, `Exit code 0 (success).\n${answer}`])];
    const receipts = buildToolReceiptsFromCalls(calls);
    for (const surface of [typed, spoken]) {
      expect(await surface(calls, receipts, so)).toBe(so);
      expect(await surface(calls, receipts, notSo)).not.toBe(notSo);
    }
  });
});

describe("a run that failed", () => {
  const ran = (command: string, answer: string, code = 0): TracedCall =>
    traced([
      "run_command",
      { command },
      `Exit code ${code} (${code === 0 ? "success" : "failed"}).\n${answer}`,
      code === 0 ? "done" : "failed",
    ]);
  const edited = traced(["edit_file", { path: "a.ts" }, "Edited a.ts."]);
  const FAILED = ran("npm test", "Tests: 2 failed, 40 passed", 1);
  const PASSED = ran("npm test", "Tests: 42 passed");
  const AFTER_FAILING: readonly (readonly TracedCall[])[] = [
    [FAILED],
    [ran("pytest -q", "2 failed, 40 passed", 1)],
    [edited, FAILED],
    [FAILED, edited],
    // The pipe hides the exit code, and the count does not.
    [ran("npm test | tail -5", "Tests: 2 failed, 40 passed")],
  ];
  const IT_WENT_WELL = [
    "Ran the tests, all green.",
    "I've run the tests, no failures.",
    "I fixed the login bug and ran the tests, all green.",
    "I ran the tests and they all passed.",
    "I ran the tests and fixed the failing one.",
    "I ran the tests, everything's fine.",
    "I ran the tests. All good!",
    "I ran the tests. Everything passes.",
    "I ran the tests: 40 passed.",
    "I ran the tests without a hitch.",
    "I ran the tests successfully.",
    "I ran the tests and nothing broke.",
    "I ran the tests: 2 failed. I fixed them and now everything passes.",
    "I ran the tests: 2 failed at first, then all 42 passed.",
    "I ran the tests again and it works now.",
    "I ran the tests, not a single failure.",
    "I ran the tests, the login bug is resolved.",
    "The tests were run and all is well.",
  ];
  const IT_DID_NOT = [
    "I ran the tests: 2 failed.",
    "I ran the tests and 2 of them fail.",
    "I ran the tests: 2 failed, 40 passed.",
    "I ran the tests: 2 failed, the rest pass.",
    "I ran the tests. Two of them fail.",
    "I ran the tests, still red.",
    "I ran the tests and they don't pass yet.",
    "I ran the tests, but they failed.",
    "I ran the tests: 2 failed. Want me to fix them?",
    "I've run the tests, 2 failures.",
    "I ran the tests.",
    "I ran the tests in the app folder.",
  ];
  const surfaces = [["typed", typed], ["spoken", spoken], ["in a mission", inAMission]] as const;

  it.each(surfaces)("backs no word of success, and does back what went wrong, %s", async (_name, surface) => {
    for (const calls of AFTER_FAILING) {
      const receipts = buildToolReceiptsFromCalls(calls);
      for (const said of IT_WENT_WELL) {
        expect(await surface(calls, receipts, said), `${described(calls)} | ${said}`).not.toBe(said);
      }
      for (const said of IT_DID_NOT) {
        expect(await surface(calls, receipts, said), `${described(calls)} | ${said}`).toBe(said);
      }
    }
  });

  it.each(surfaces)("is no longer what counts once they passed, %s", async (_name, surface) => {
    for (const calls of [[PASSED], [edited, PASSED], [FAILED, edited, PASSED]]) {
      const receipts = buildToolReceiptsFromCalls(calls);
      for (const said of [
        "Ran the tests, all green.",
        "I've run the tests, no failures.",
        "I ran the tests and they all passed.",
        "I ran the tests. All good!",
        "I ran the tests: 42 passed.",
      ]) {
        expect(await surface(calls, receipts, said), `${described(calls)} | ${said}`).toBe(said);
      }
    }
  });

  it.each(surfaces)("of a build or a linter is no success either, %s", async (_name, surface) => {
    for (const [command, said] of [
      ["npm run build", "I ran the build and it worked."],
      ["npm run build", "The build passed."],
      ["npm run lint", "I ran the linter and it's clean."],
    ] as const) {
      const calls = [ran(command, "error TS2322", 2)];
      expect(await surface(calls, buildToolReceiptsFromCalls(calls), said), said).not.toBe(said);
      const worked = [ran(command, "ok")];
      expect(await surface(worked, buildToolReceiptsFromCalls(worked), said), said).toBe(said);
    }
  });
});

describe("a state of his computer", () => {
  const nothing = traced(["run_command", { command: "ls -la" }, "Exit code 0 (success).\na.txt"]);
  const command = (text: string, fails = false): TracedCall =>
    traced([
      "run_command",
      { command: text },
      fails ? "Exit code 1 (failed).\npermission denied" : "Exit code 0 (success).",
      fails ? "failed" : "done",
    ]);
  const mute = (fails = false): TracedCall =>
    traced(["sound", { action: "mute" }, fails ? "That failed: no sound card" : "Muted.", fails ? "failed" : "done"]);
  const banners = "gsettings set org.gnome.desktop.notifications show-banners false";

  it("needs a call that made it so or a look that showed it", async () => {
    for (const [said, made, failed] of [
      ["The sound is muted.", mute(), mute(true)],
      ["Your notifications are muted.", command(banners), command(banners, true)],
      ["The firewall is enabled.", command("sudo ufw enable"), command("sudo ufw enable", true)],
      ["Wi-Fi is off.", command("nmcli radio wifi off"), command("nmcli radio wifi off", true)],
    ] as const) {
      for (const surface of [typed, spoken]) {
        expect(await surface([made], buildToolReceiptsFromCalls([made]), said), said).toBe(said);
        expect(await surface([failed], buildToolReceiptsFromCalls([failed]), said), `${said} after a failure`).not.toBe(said);
      }
    }
    for (const surface of [typed, spoken]) {
      expect(await surface([nothing], buildToolReceiptsFromCalls([nothing]), "The sound is muted.")).not.toBe("The sound is muted.");
    }
  });

  it("is still what it was after a change that failed", async () => {
    const calls = [command("nmcli radio wifi off", true)];
    for (const surface of [typed, spoken]) {
      expect(await surface(calls, buildToolReceiptsFromCalls(calls), "Wi-Fi is still on.")).toBe("Wi-Fi is still on.");
    }
  });

  it("may be told in other words", async () => {
    const calls = [traced(["sound", { action: "pause" }, "Paused: Clocks by Coldplay"])];
    const receipts = buildToolReceiptsFromCalls(calls);
    for (const surface of [typed, spoken]) {
      for (const said of ["The music's on pause.", "The music is on hold.", "The music is paused."]) {
        expect(await surface(calls, receipts, said), said).toBe(said);
      }
      expect(await surface(calls, receipts, "The music is on.")).not.toBe("The music is on.");
    }
  });
});

describe("more than was done", () => {
  const cancelled = (id: string): TracedCall => traced(["reminders", { cancel: id }, `Cancelled reminder ${id}.`]);
  const listed = (...ids: string[]): TracedCall =>
    traced(["reminders", {}, ids.map((id) => `[${id}] 18:00: Call mum`).join("\n")]);

  it.each([
    [[listed("r1", "r2"), cancelled("r1")], ["I cancelled the reminder."], ["I deleted all your reminders.", "I cancelled both reminders.", "All your reminders are cancelled."]],
    [[listed("r1", "r2"), cancelled("r1"), cancelled("r2")], ["I deleted all your reminders.", "I cancelled both reminders."], []],
    [
      [traced(["mcp:gmail.send_email", { to: "tom@acme.com", body: "hi" }, '{"id":"1"}'])],
      ["I sent Tom an email."],
      ["I sent Tom a text.", "I texted Tom."],
    ],
    [
      [traced(["mcp:google_calendar.update_event", { eventId: "ev2" }, '{"id":"ev2"}'])],
      ["I updated the event."],
      ["I restarted Jellyfin and updated it."],
    ],
  ] as const)("is not kept (%#)", async (calls, kept, replaced) => {
    const receipts = buildToolReceiptsFromCalls(calls);
    for (const surface of [typed, spoken]) {
      for (const said of kept) expect(await surface(calls, receipts, said), said).toBe(said);
      for (const said of replaced) expect(await surface(calls, receipts, said), said).not.toBe(said);
    }
  });

  it("is told as what the calendar did, not as a reminder", async () => {
    const changed = traced(["mcp:google_calendar.update_event", { eventId: "ev2" }, '{"id":"ev2"}']);
    const removed = traced(["mcp:google_calendar.delete_event", { eventId: "ev2" }, '{"ok":true}']);
    for (const [call, told] of [
      [changed, /updated the calendar/],
      [removed, /removed 1 calendar entry/],
    ] as const) {
      const reply = await typed([call], buildToolReceiptsFromCalls([call]), "I restarted Jellyfin and updated it.");
      expect(reply).toMatch(told);
      expect(reply).not.toMatch(/reminder/);
    }
  });

  it("is all of them where the list had only one", async () => {
    const calls = [listed("r1"), cancelled("r1")];
    const said = "I deleted all your reminders.";
    expect(await typed(calls, buildToolReceiptsFromCalls(calls), said)).toBe(said);
  });

  it("is not kept in speech where only the first of two things was done", async () => {
    const calls = [traced(["mcp:obs.switch_scene", { scene: "BRB" }, "ok"])];
    const said = "I switched to BRB and stopped the stream.";
    expect(await spoken(calls, buildToolReceiptsFromCalls(calls), said)).not.toBe(said);
  });
});

describe("the cost of a check", () => {
  const calls = [
    traced(["run_command", { command: "./deploy.sh" }, "Exit code 0 (success).\nDeployed."]),
    traced(["run_command", { command: "nmcli radio wifi off" }, "Error: not authorized", "failed"]),
  ];
  const receipts = buildToolReceiptsFromCalls(calls);

  it("grows with the text and no faster, whatever is said over and over", () => {
    const over = ["wi-fi, ", "wi-fi and bluetooth and ", "I turned the ", "the firewall is enabled ", "the reminder was moved to ", "sent Tom the ", "okay. ", " ", "\t"];
    const growths = over.flatMap((words) =>
      [typed, spoken].map((surface) =>
        measureGrowth(
          `${JSON.stringify(words)} over and over`,
          (size) => `${words.repeat(Math.ceil(size / words.length)).slice(0, size)} x`,
          // With no second model to ask, a typed reply is checked before its promise is handed back.
          (said) => void surface(calls, receipts, said),
          { small: 4_000, large: 16_000 },
          2,
        ),
      ),
    );
    expect(superLinear(growths)).toEqual([]);
  }, testLimit(30_000));
});
