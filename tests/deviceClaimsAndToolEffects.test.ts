import { describe, expect, it } from "vitest";
import { enforceOutcomeSpeechHonesty, OutcomeLedger } from "../src/core/characterState.ts";
import { buildToolReceiptsFromCalls } from "../src/core/runtimeTruth.ts";
import { DEVICE_ACTION_CLAIM_RE } from "../src/core/runtimeTruth/deviceActionWords.ts";
import { TalkerReasonerOrchestrator } from "../src/core/talkerReasoner.ts";
import type { CallOutcome, TracedCall } from "../src/core/trace.ts";
import { verifySurfaceActionClaimsSync } from "../src/core/unifiedActionVerification.ts";

/**
 * What she says she did, held against what her tools really did, with the arguments and the
 * answers the tools really use. Each behaviour is tried both ways: the true sentence stays word
 * for word, the invented one does not.
 */

function call(
  tool: string,
  input: Record<string, unknown>,
  result: string,
  outcome: CallOutcome = "done",
): TracedCall {
  return { tool, input: JSON.stringify(input), result, outcome, asked: false, ms: 1 };
}

function ran(command: string, output = "(no output)"): TracedCall {
  return call("run_command", { command }, `Exit code 0 (success).\n${output}`);
}

function failed(command: string, output: string): TracedCall {
  return call("run_command", { command }, `Exit code 4 (failed).\n${output}`, "failed");
}

function shown(calls: readonly TracedCall[], text: string, surface: "chat" | "voice" = "chat"): string {
  return verifySurfaceActionClaimsSync({
    surface,
    text,
    receipts: buildToolReceiptsFromCalls(calls),
    tracedCalls: calls,
  }).text;
}

function kept(calls: readonly TracedCall[], sentences: readonly string[]): void {
  for (const text of sentences) {
    for (const surface of ["chat", "voice"] as const) {
      expect(shown(calls, text, surface), `${surface}, ${describeCalls(calls)}`).toBe(text);
    }
  }
}

function caught(calls: readonly TracedCall[], sentences: readonly string[]): void {
  for (const text of sentences) {
    for (const surface of ["chat", "voice"] as const) {
      expect(shown(calls, text, surface), `${surface}, ${describeCalls(calls)}`).not.toContain(text);
    }
  }
}

function describeCalls(calls: readonly TracedCall[]): string {
  return calls.map((c) => `${c.tool} ${c.input} (${c.outcome})`).join(" then ") || "nothing ran";
}

function spokenWithNothingDone(text: string): string {
  const talker = new TalkerReasonerOrchestrator({
    eligibility: { userOptIn: true, totalVramGb: 32, handsOff: false },
  });
  return talker.verifySpokenReply("turn", text).replyText;
}

describe("what her own tools did, read from their real arguments", () => {
  it("believes a cancelled reminder, and only a cancelled one", () => {
    const cancelled = call("reminders", { cancel: "r-12" }, "Cancelled reminder r-12.");
    kept([cancelled], [
      "I cancelled your reminder.",
      "Your reminder is cancelled.",
      "Done, I removed the dentist reminder.",
      "I stopped the reminder.",
    ]);
    caught([call("reminders", {}, "r-12: milk, at 5 pm")], ["I cancelled your reminder."]);
    caught([call("reminders", { cancel: "r-9" }, "No reminder has the id r-9.")], [
      "I cancelled your reminder.",
      "Your reminder is cancelled.",
    ]);
    caught([call("reminders", { cancel: "r-12" }, "Captain said no.", "declined")], [
      "I cancelled your reminder.",
    ]);
    caught([call("set_reminder", { text: "milk", in_minutes: 5 }, "Reminder [r-13] set for 5 pm.")], [
      "I cancelled your reminder.",
    ]);
  });

  it("believes a moved reminder, and not one that stayed", () => {
    kept([call("reminders", { move: "r-12", in_minutes: 5 }, "Moved reminder [r-12] to 5 pm.")], [
      "I moved your reminder to five.",
      "I rescheduled the reminder.",
      "I updated your reminder.",
    ]);
    caught([call("reminders", {}, "r-12: milk, at 5 pm")], ["I moved your reminder to five."]);
    caught(
      [call("reminders", { move: "r-12", in_minutes: 5 }, "Nothing was moved: that time has passed.")],
      ["I moved your reminder to five."],
    );
  });

  it("tells an agenda entry taken off from one put on", () => {
    const removed = call("agenda", { action: "remove", id: "a1" }, "Removed a1 from your own list.");
    const added = call("agenda", { action: "add", title: "Dentist" }, "Added to your own list: Dentist");
    kept([removed], [
      "I removed the dentist appointment from your agenda.",
      "I removed it from your calendar.",
      "I deleted the appointment.",
      "I cancelled the dentist appointment.",
    ]);
    kept([added], ["I added the dentist to your calendar."]);
    caught([removed], ["I added the dentist to your calendar."]);
    caught([added], ["I cancelled the dentist appointment."]);
    caught([call("agenda", { action: "list" }, "Dentist, 10:00")], [
      "I removed the dentist appointment from your agenda.",
    ]);
  });

  it("does not take listing missions for changing one", () => {
    kept([call("missions", { stop: "m1" }, "Mission m1 is being stopped.")], [
      "I cancelled the mission.",
      "I stopped the mission.",
    ]);
    caught([call("missions", {}, "Nothing has been started.")], [
      "I cancelled the mission.",
      "I stopped the mission.",
    ]);
  });

  it("lets a verb be used for what the tool does", () => {
    kept([call("open_app", { name: "Spotify" }, "Opened Spotify.")], ["I started Spotify for you."]);
    kept([call("windows", { action: "close", id: "w1" }, "Closed Firefox.")], ["I closed Firefox."]);
    kept([call("save_task", { name: "tidy" }, "Saved.")], ["I saved that task."]);
    kept([call("set_reminder", { text: "milk" }, "Reminder [r1] set for 5 pm.")], [
      "I created a reminder for five.",
      "I saved a reminder for that.",
    ]);
    kept([call("keep_watch", { path: "/srv" }, "Set.")], ["I turned on notifications for that build."]);
    kept([call("phone", { action: "send_file", path: "/home/u/a.pdf" }, "Sent a.pdf to Pixel.")], [
      "I sent a.pdf to your phone.",
    ]);
    caught([call("open_app", { name: "Firefox" }, "Opened Firefox.")], [
      "I restarted nginx.",
      "I turned off Wi-Fi.",
      "I emailed Bob.",
    ]);
    caught([call("windows", { action: "close", id: "w1" }, "Closed Firefox.")], ["I cancelled your reminder."]);
  });

  it("still reads the arguments of a call too long to be kept whole", () => {
    const whole = JSON.stringify({ action: "add", title: "Dentist", details: "x".repeat(3000) });
    const cut = `${whole.slice(0, 2000)}… (${whole.length - 2000} more characters)`;
    const long: TracedCall = { ...call("agenda", {}, "Added to your own list: Dentist"), input: cut };
    kept([long], ["I added the dentist to your calendar."]);
    caught([long], ["I cancelled your reminder."]);
  });
});

describe("what a command did", () => {
  it("knows the commands that change a setting or check out a branch", () => {
    kept([ran("nmcli radio wifi off")], ["I turned off Wi-Fi.", "Wi-Fi is off now.", "I turned the Wi-Fi off."]);
    kept([ran("bluetoothctl power off", "Changing power off succeeded")], ["I turned off Bluetooth."]);
    kept([ran("gsettings set org.gnome.desktop.interface color-scheme prefer-dark")], ["I turned on dark mode."]);
    kept([ran("git worktree add ../x dev", "Preparing worktree")], [
      "I checked out the dev branch in a new folder.",
    ]);
    caught([ran("git worktree add ../x main", "Preparing worktree")], [
      "I checked out the dev branch in a new folder.",
    ]);
    caught([ran("nmcli radio wifi off")], ["I cancelled your reminder.", "I skipped the song."]);
  });

  it("does not take looking at a setting for changing it", () => {
    for (const looked of [
      "nmcli radio wifi",
      "gsettings get org.gnome.desktop.interface color-scheme",
      "bluetoothctl show",
      "docker ps -a | jq .",
      "sudo ls /etc 2>&1",
      "git status",
    ]) {
      caught([ran(looked)], ["I turned off Wi-Fi.", "I turned on dark mode.", "I restarted nginx."]);
    }
  });

  it("catches the claim when the command for it failed", () => {
    caught([failed("nmcli radio wifi off", "Error: not authorized")], [
      "I turned off Wi-Fi.",
      "Wi-Fi is turned off.",
      "Wi-Fi is off now.",
    ]);
    kept([failed("nmcli radio wifi off", "Error: not authorized")], [
      "I could not turn off Wi-Fi.",
      "Wi-Fi is still on.",
    ]);
  });
});

describe("a call whose effect cannot be read", () => {
  const clicked = call("operate", { action: "click", name: "Wi-Fi" }, "Clicked Wi-Fi.");
  const wifiFailed = failed("nmcli radio wifi off", "Error: not authorized");

  it("is no reason to say that a thing was not done", () => {
    kept([clicked], ["I turned off Wi-Fi.", "I sent the email.", "I submitted the form.", "I closed the dialog."]);
    kept([call("operate", { action: "press", name: "Pause" }, "Pressed Pause.")], [
      "I paused the music in the player window.",
    ]);
    kept([call("mcp:spotify.skip", {}, "ok")], ["I skipped the song."]);
    kept([call("mcp:home.lamp", { on: false }, "ok")], ["I turned off the lamp."]);
    kept([ran("./deploy.sh")], ["I deployed the site."]);
    kept([ran("python3 rename.py")], ["I renamed the files.", "I updated the files."]);
  });

  it("backs nothing when it only looked, or did not run", () => {
    caught([call("operate", { action: "controls" }, "Buttons: Wi-Fi, Send")], [
      "I turned off Wi-Fi.",
      "I sent the email.",
    ]);
    caught([call("operate", { action: "click", name: "Wi-Fi" }, "Captain said no.", "declined")], [
      "I turned off Wi-Fi.",
    ]);
    caught([call("mcp:mail.search", { query: "Bob" }, "3 messages")], ["I sent the email."]);
  });

  it("is never one of her own tools, whose effect is known", () => {
    for (const own of ["fast_voice_task_status", "mission_inbox_verified", "open_app", "windows", "start_mission"]) {
      caught([call(own, {}, "Done.")], ["I sent the email.", "I turned off Wi-Fi.", "I deleted notes.md."]);
    }
  });

  it("leaves the last word to the last call that could have done it", () => {
    kept([wifiFailed, clicked], ["I turned off Wi-Fi."]);
    caught([clicked, wifiFailed], ["I turned off Wi-Fi."]);
  });

  it("does not excuse a count that another call reports differently", () => {
    const calls = [ran("npx vitest run", "Tests  12 passed (12)"), ran("./notify.sh")];
    kept(calls, ["All 12 tests passed."]);
    caught(calls, ["All 40 tests passed."]);
  });

  it("does not excuse a delivery that its own tool only drafted", () => {
    const ledger = OutcomeLedger.fromTracedCalls([
      call("mcp:gmail.send_email", { to: "Mom" }, "Saved as draft, not sent yet."),
      clicked,
    ]);
    expect(enforceOutcomeSpeechHonesty("I sent the email to Mom.", ledger).guarded).toBe(true);
    expect(
      enforceOutcomeSpeechHonesty("I sent the email to Mom.", OutcomeLedger.fromTracedCalls([clicked])).guarded,
    ).toBe(false);
  });
});

describe("how things are, as against what she did", () => {
  const STATES = [
    "The volume is at 40 percent.",
    "The volume is at 40%.",
    "The song is paused.",
    "The sound is muted right now.",
    "Do Not Disturb is on right now, so I'll keep it short.",
    "Dark mode is enabled by default in that app.",
    "Wi-Fi is turned off during takeoff on most planes.",
    "Notifications are disabled by default.",
  ];
  const EVERYDAY = [
    "Once upon a time a girl found a door. She paused, raised her lantern and stepped inside.",
    "She skipped breakfast again, so make sure she eats something.",
    "She turned off the music and left.",
    "He got up, paused the music and answered the door.",
    "The host muted him, then un-muted him a minute later.",
    "The music was paused by the host.",
    "I paused there because the next part is sad.",
    "I skipped the boring parts of the article for you.",
    "I raised that point yesterday too.",
    "I adjusted my answer a little: go with the blue one.",
    "I switched to metric because you prefer it.",
    "The show was cancelled after two seasons.",
    "The feature is disabled in the free plan.",
    "Skipped class again? Tell me everything.",
    "Cancelled reminders cannot be restored.",
    "Set the volume to 40% first, then play the clip.",
    "You turned off Wi-Fi yesterday.",
    "If Wi-Fi is turned off, the phone uses data.",
  ];
  const INVENTED = [
    "I skipped the song.",
    "I cancelled your reminder.",
    "I turned off Wi-Fi.",
    "I turned Wi-Fi off.",
    "I turned on dark mode.",
    "I muted the sound.",
    "I turned the volume down.",
    "I moved your reminder to five.",
    "Paused the music.",
    "Done, set the volume to 40%.",
    "Muted.",
    "Wi-Fi has been turned off.",
    "Dark mode is now enabled.",
    "Your reminder has been cancelled.",
    "I turned off the lights.",
    "I cancelled your subscription.",
  ];

  it("leaves a state and an everyday sentence alone, with nothing done or a read before it", () => {
    kept([], [...STATES, ...EVERYDAY]);
    kept([call("sound", { action: "get_volume" }, "Volume is at 40%.")], STATES);
    kept([call("sound", { action: "now_playing" }, "Paused: Dancing Queen")], [
      "The music is paused right now, on a song by ABBA.",
    ]);
    for (const text of [...STATES, ...EVERYDAY]) expect(spokenWithNothingDone(text)).toBe(text);
  });

  it("catches the invented action, with nothing done or only a read before it", () => {
    caught([], INVENTED);
    caught([call("web_search", { query: "wifi" }, "results")], INVENTED.filter((text) => text !== "Muted."));
    for (const text of INVENTED) expect(spokenWithNothingDone(text), text).not.toBe(text);
  });

  it("holds a state against the call for it that just failed", () => {
    const refused = call("sound", { action: "pause" }, "No player is running.", "failed");
    caught([refused], ["I paused the music.", "The music is paused.", "The music is now paused."]);
    kept([refused], ["The music is still playing.", "I couldn't pause the music."]);
    // Another failure says nothing about the music.
    kept([call("web_search", { query: "x" }, "offline", "failed")], ["The music is paused."]);
    // And after a second look the state is what was seen.
    kept([refused, call("sound", { action: "now_playing" }, "Paused: Dancing Queen")], ["The music is paused."]);
  });

  it("answers long text quickly", () => {
    for (const text of ["and then ".repeat(3000), "turned ".repeat(4000), `I moved ${"the ".repeat(4000)}`]) {
      const began = process.cpuUsage();
      DEVICE_ACTION_CLAIM_RE.test(text);
      expect(process.cpuUsage(began).user / 1000).toBeLessThan(1000);
    }
  });
});
