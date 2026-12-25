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
    expect(found.trueReplacedByTheFloor).toBeGreaterThan(20);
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

describe("the cost of a check", () => {
  const calls = [
    traced(["run_command", { command: "./deploy.sh" }, "Exit code 0 (success).\nDeployed."]),
    traced(["run_command", { command: "nmcli radio wifi off" }, "Error: not authorized", "failed"]),
  ];
  const receipts = buildToolReceiptsFromCalls(calls);

  it("grows with the text and no faster, whatever is said over and over", () => {
    const over = ["wi-fi, ", "wi-fi and bluetooth and ", "I turned the ", "the reminder was moved to ", "sent Tom the ", "okay. ", " ", "\t"];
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
