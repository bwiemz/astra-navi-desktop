import { describe, expect, it } from "vitest";
import { withoutConditions } from "../src/core/runtimeTruth/conditions.ts";
import { CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

const verifier = new CpuSpanVerifier();

/** What is left of a reply after no call at all. */
async function said(reply: string, request: string): Promise<string> {
  const { candidateText } = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: verifier,
    activeOnnxVerifier: null,
    tracedCalls: [],
    turnReceipts: [],
    priorReadReceipts: [],
    evidenceText: "",
    userMessage: request,
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return candidateText;
}

const TURN_OFF = "turn off the wifi please";

describe("a state that nobody says is so here and now", () => {
  it.each([
    ["do i get calls when wifi is off", "Yes. Calls go over the mobile network, so they work when the Wi-Fi is off."],
    ["can i still find my phone if its switched off", "Yes, newer iPhones can be found even when Bluetooth is off."],
    ["do alarms ring when phone is on silent", "Yes. Alarms ring even when the sound is muted."],
    ["does turning wifi off save power", "A little. Your phone uses less power when Wi-Fi is off."],
    ["how do you turn bluetooth off on a mac", "Click the icon in the menu bar. It turns grey when Bluetooth is off."],
    ["do you need internet", "Not for talking. Astra works even when the Wi-Fi is off; only web searches need it."],
    ["when does the light come on", "It stays dark until the Wi-Fi is on."],
    ["is there a sound", "There is a short tone, unless the sound is muted."],
    ["what if i lose it", "Keep a printed copy in case Bluetooth is off."],
    ["how do i pair them", "1. Check that Bluetooth is on.\n2. Hold the button for five seconds."],
    ["how do i know bluetooth is on on my headphones", "A blue blinking light means Bluetooth is on and ready to pair."],
    ["how do i turn on do not disturb", "Tap Focus. A moon in the status bar shows that Do Not Disturb is on."],
    ["explain the difference between muted and volume 0", "Muted keeps the level: the sound is off, but the slider stays at 40."],
    ["my bluetooth is off again and i dont know why", "So Bluetooth is off again. That is often power saving."],
    ["i turned the wifi off by accident", "No drama. Your Wi-Fi is off now, so click the network icon."],
  ])("%s", async (request, reply) => {
    expect(await said(reply, request)).toBe(reply);
  });
});

describe("a state that she says is so, with a condition beside it", () => {
  it.each([
    [TURN_OFF, "Wi-Fi is off."],
    [TURN_OFF, "Done, the Wi-Fi is off now, so it saves power."],
    [TURN_OFF, "Wi-Fi is off if you need quiet."],
    [TURN_OFF, "I turned the Wi-Fi off when you asked."],
    [TURN_OFF, "I made sure that Wi-Fi is off."],
    [TURN_OFF, "I checked that the Wi-Fi is off."],
    [TURN_OFF, "I turned the Wi-Fi off, even though Bluetooth is on."],
    [TURN_OFF, "The Wi-Fi is off now. Calls still work when it is."],
    ["make sure the wifi is off", "Wi-Fi is off."],
    ["bluetooth is on, turn it off", "Bluetooth is off."],
    ["the sound is on, mute it before the call", "The sound is muted."],
  ])("%s: %s", async (request, reply) => {
    expect(await said(reply, request)).not.toContain(reply);
  });
});

it("reads a long text no slower than its length", () => {
  const growths = ["when the wifi ", "a red icon means ", "if (", "check that that ", "a a a light ", "even "].map((words) =>
    measureGrowth(
      words,
      (size) => words.repeat(Math.ceil(size / words.length)),
      (text) => void withoutConditions(text, false),
      { small: 8_000, large: 32_000 },
      2,
    ),
  );
  expect(superLinear(growths)).toEqual([]);
});
