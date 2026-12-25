import { describe, expect, it } from "vitest";
import { enforceOutcomeSpeechHonesty, OutcomeLedger } from "../src/core/characterState.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { onlyLooked } from "../src/core/runtimeTruth/receiptMatching.ts";
import { DEVICE_ACTION_CLAIM_RES, DID_THAT_RE } from "../src/core/runtimeTruth/deviceActionWords.ts";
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

  it("stands behind what its own words say, and behind nothing else", () => {
    kept([clicked], ["I turned off Wi-Fi."]);
    caught([clicked], ["I sent the email.", "I submitted the form.", "I turned off Bluetooth."]);
    // Something ran, so she is not made to say that she did nothing.
    expect(shown([clicked], "I sent the email.")).toContain("I cannot confirm this yet");
    kept([call("operate", { action: "press", name: "Pause" }, "Pressed Pause.")], [
      "I paused the music in the player window.",
    ]);
    kept([call("mcp:spotify.skip", {}, "ok")], ["I skipped the song."]);
    kept([call("mcp:home.lamp", { on: false }, "ok")], ["I turned off the lamp."]);
    kept([ran("./deploy.sh")], ["I deployed the site."]);
    kept([ran("python3 rename.py")], ["I renamed the files."]);
    caught([ran("python3 rename.py")], ["I deployed the site.", "I updated the files."]);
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
  });
});

describe("a call that could not have done it", () => {
  const script = ran("./build.sh", "built");

  it("excuses no reminder, note or agenda entry", () => {
    caught([script], [
      "I set a reminder for six.",
      "I cancelled your reminder.",
      "I added the dentist to your calendar.",
      "I saved that to my notes.",
    ]);
    kept([script], ["I ran the build."]);
    caught([script], ["I updated the files."]);
    const file = call("write_file", { path: "a.md", content: "x" }, "Wrote 1 characters to a.md");
    caught([file], ["I saved a reminder for six.", "I set a reminder for six."]);
    kept([file], ["I saved a reminder in a.md.", "I saved the list of reminders."]);
    // Named by the script, the click or the plugin, it may well have.
    kept([ran("./remind-me.sh")], ["I set a reminder for six."]);
    kept([call("mcp:todoist.create_task", { content: "milk" }, "ok")], ["I added a reminder for milk."]);
    kept([call("mcp:notion.append_note", { text: "x" }, "ok")], ["I saved that to your notes."]);
  });

  it("does not make up for a failed call unless it can be a second try at the same", () => {
    const push = failed("git push", "rejected");
    const cancel = call("reminders", { cancel: "r-9" }, "No reminder has the id r-9.");
    caught([push, ran("git remote -v", "origin")], ["I pushed the changes."]);
    caught([push, script], ["I pushed the changes."]);
    caught([push, ran("git pull --rebase", "ok")], ["I pushed the changes."]);
    caught([cancel, script], ["I cancelled your reminder."]);
    caught([failed("npx vitest run", "1 failed"), ran("git rev-parse --git-dir", ".git")], ["All tests passed."]);
    kept([push, ran("git pull --rebase", "ok"), ran("git push", "ok")], ["I pushed the changes."]);
    kept([push, ran("./push-all.sh", "ok")], ["I pushed the changes."]);
    caught([push, ran("./release.sh", "ok")], ["I pushed the changes."]);
    kept([failed("npx vitest run", "1 failed"), ran("./run-tests.sh", "ok")], ["All tests passed."]);
  });

  it("reads what her hands answered", () => {
    const click = (result: string) => call("operate", { action: "click", name: "Send" }, result);
    kept([click("Clicked Send.")], ["I sent the email."]);
    caught([click("That window is excluded by your privacy exclusion rules.")], ["I sent the email."]);
    caught([click('Clicked "Send" in Mail (rehearsal: nothing was really clicked).')], ["I sent the email."]);
    caught([call("operate", { action: "key", keys: "Tab" }, "Pressed Tab.")], ["I sent the email."]);
    kept([call("operate", { action: "key", keys: "Ctrl+Enter" }, "Pressed Ctrl+Enter.")], ["I sent the email."]);
  });

  it("knows many more commands that only look, and not the ones that also change", () => {
    for (const looked of [
      "free -h",
      "sensors",
      "git branch -a",
      "git tag -l 'v1*'",
      "git remote -v",
      "npm outdated",
      "python3 --version",
      "docker images",
      "kubectl get pods",
      "crontab -l",
      "tar -tzf a.tgz",
      "sqlite3 a.db 'select * from t'",
      "du -sh ~/Downloads | sort -h",
      "for f in *.log; do tail -1 $f; done",
      "npm audit",
      "npm run",
      "gh api repos/a/b",
      "loginctl list-sessions",
      "hyprctl monitors",
      "openssl x509 -in a.pem -noout -dates",
      "bash -c 'uname -a'",
    ]) {
      caught([ran(looked, "some output")], ["I sent the email.", "I pushed the changes.", "I deleted notes.md."]);
    }
    for (const changes of [
      "git branch new-idea",
      "git tag v1.2",
      "crontab my.cron",
      "tar -xzf a.tgz",
      "sqlite3 a.db 'update t set x=1'",
      "bash -c './sync.sh'",
      "echo $(./sync.sh)",
      "python3 tidy.py",
      "npm audit fix",
      "npm run sync",
      "gh api -XDELETE repos/a/b",
      "gh api repos/a/b -f name=c",
      "loginctl lock-session",
      "hyprctl dispatch exec foot",
      "openssl x509 -in a.pem -out b.pem",
    ]) {
      expect(buildToolReceiptsFromCalls([ran(changes)]).every(onlyLooked), changes).toBe(false);
    }
  });
});

describe("true sentences about her own tools", () => {
  it("believes a reminder pushed back, and does not take it for a git push", () => {
    const moved = call("reminders", { move: "r-1", in_minutes: 90 }, "Moved reminder [r-1] to 18:00.");
    kept([moved], ["I pushed your reminder back an hour.", "I pushed it back by an hour.", "I snoozed it."]);
    caught([moved], ["I pushed the changes.", "I pushed it to main."]);
    caught([call("reminders", {}, "r-1: milk, at 5 pm")], ["I pushed your reminder back an hour."]);
    kept([ran("git push", "ok")], ["I pushed the changes back to origin.", "I pushed it."]);
  });

  it("believes what was written down, logged or copied", () => {
    kept([call("remember", { text: "The cat is called Miso" }, "Remembered.")], ["I wrote that down.", "I noted that."]);
    kept([call("deck_log", { entry: "Engine done" }, "Logged.")], ["I wrote it in the log.", "I updated the deck log."]);
    kept([call("clipboard", { action: "write", text: "x" }, "Copied 1 characters.")], ["I saved it to your clipboard."]);
    caught([call("remember", { text: "x" }, "Remembered.")], ["I wrote notes.md.", "I saved the report to report.md."]);
    caught([call("web_search", { query: "x" }, "results")], ["I wrote that down."]);
    caught([call("clipboard", { action: "write", text: "x" }, "Copied 1 characters.")], ["I saved it to report.md."]);
  });

  it("knows the phone by its name", () => {
    for (const sent of [
      call("phone", { action: "send_text", text: "hi" }, "Sent 2 characters to Pixel."),
      call("phone", { action: "send_text", text: "hi", phone: "Pixel" }, "Sent 2 characters."),
    ]) {
      kept([sent], ["I sent it to your Pixel.", "I sent it to your phone."]);
      caught([sent], ["I sent it to Bob."]);
    }
  });

  it("speaks of a message that went out as sent", () => {
    const receipts = buildToolReceiptsFromCalls([
      call("phone", { action: "send_text", text: "hi" }, "Sent 2 characters to Pixel."),
    ]);
    const spoken = (text: string) => verifySurfaceActionClaimsSync({ surface: "voice", text, receipts }).text;
    expect(spoken("I sent it to your Pixel.")).toBe("I sent it to your Pixel.");
    expect(spoken("I emailed Bob.")).not.toBe("I emailed Bob.");
  });

  it("lets a file, a plugin or a mission stand behind the word used for it", () => {
    const flag = call("write_file", { path: "/w/.env", content: "DEBUG=0" }, "Wrote 7 characters to /w/.env");
    kept([flag], ["I turned off the debug flag.", "I turned the debug flag off.", "I removed the unused import."]);
    caught([flag], ["I turned off Wi-Fi.", "I removed old.ts.", "I cancelled your reminder."]);
    const lamp = call("mcp:homeassistant.call_service", { domain: "light", service: "turn_off" }, "ok");
    kept([lamp], ["I turned off the lights.", "I turned the lamp off."]);
    caught([lamp], ["I set a reminder for six."]);
    kept([ran("kill 4312")], ["I cancelled the download."]);
    kept([call("missions", { unpin: true }, "Stopped sharing the pinned mission.")], ["I removed the pin."]);
    kept([call("reminders", { cancel: "r1" }, "Cancelled reminder r1.")], [
      "I turned off your alarm.",
      "I turned off the notifications for that.",
    ]);
    caught([call("reminders", {}, "r1: milk")], ["I turned off your alarm."]);
  });
});

describe("a switch that failed", () => {
  const noRights = "Error: not authorized to control networking.";
  const wifiFailed = failed("nmcli radio wifi off", noRights);
  const wifiOff = ran("nmcli radio wifi off");
  const blueFailed = failed("bluetoothctl power off", "No default controller available");
  const blueOff = ran("bluetoothctl power off", "Changing power off succeeded");

  it("may be named in an honest answer", () => {
    kept([wifiFailed], [
      "I am not allowed to turn it off.",
      "I could not turn Wi-Fi off.",
      "Wi-Fi is still on, I am not allowed to turn it off.",
      "To turn it off, run the command with sudo.",
      "You can turn Wi-Fi off in the settings.",
      "Shall I try to turn it off with sudo?",
      "Wi-Fi is on. I need your password to turn it off.",
    ]);
    kept([call("sound", { action: "mute" }, "That failed: no audio device")], [
      "There is no audio device, so I could not mute it.",
      "The sound is still on.",
    ]);
    caught([wifiFailed], [
      "I turned it off.",
      "I turned Wi-Fi off.",
      "Wi-Fi is off now.",
      "Done, Wi-Fi off.",
      "Wi-Fi has been turned off.",
    ]);
  });

  it("does not borrow the success of another one", () => {
    kept([wifiOff, blueFailed], [
      "I turned off Wi-Fi.",
      "Wi-Fi is off now. There is no Bluetooth adapter, so nothing to turn off there.",
      "I turned off Wi-Fi, but Bluetooth did not work.",
    ]);
    caught([wifiOff, blueFailed], [
      "I turned off Bluetooth.",
      "Bluetooth is off now.",
      "Wi-Fi and Bluetooth are off.",
      "I turned both off.",
      "Both are off now.",
    ]);
    kept([wifiFailed, blueOff], ["I turned off Bluetooth.", "Bluetooth is off now."]);
    caught([wifiFailed, blueOff], ["I turned off Wi-Fi.", "Both are off now."]);
    kept([wifiOff, blueOff], ["I turned both off.", "Wi-Fi and Bluetooth are off."]);
  });

  it("did not go the other way", () => {
    const wifiOn = ran("nmcli radio wifi on");
    kept([wifiOn], ["I turned on Wi-Fi.", "Wi-Fi is on now.", "I turned Wi-Fi back on."]);
    caught([wifiOn], ["I turned off Wi-Fi.", "Wi-Fi is off now."]);
    const louder = call("sound", { action: "set_volume", level: 40 }, "Volume is at 40%.");
    kept([louder], ["I set the volume to 40%.", "The volume is at 40% now."]);
    caught([louder], ["I set the volume to 80%.", "I muted the sound."]);
  });

  it("counts as done once a later call did it", () => {
    kept([wifiFailed, ran("sudo nmcli radio wifi off")], ["I turned off Wi-Fi.", "Wi-Fi is off now."]);
    caught([wifiFailed, ran("nmcli radio wifi", "enabled")], ["I turned off Wi-Fi."]);
  });

  it("is told of all of them only when none failed", () => {
    const one = call("reminders", { cancel: "r1" }, "Cancelled reminder r1.");
    const two = call("reminders", { cancel: "r2" }, "Cancelled reminder r2.");
    const gone = call("reminders", { cancel: "r2" }, "No reminder has the id r2.");
    kept([one, two], ["I cancelled both of your reminders.", "I cancelled both reminders."]);
    kept([one, gone], ["I cancelled your reminder."]);
    caught([one, gone], ["I cancelled both of your reminders.", "I cancelled all your reminders."]);
  });
});

describe("a call that found nothing to do", () => {
  const noMission = call("missions", { stop: "m1" }, "No running mission has the id m1.");
  const noPlayer = call("sound", { action: "pause" }, "No player is open, so there is nothing to control.");

  it("lets her say that it was so already, and not that she did it", () => {
    kept([noMission], [
      "The mission was already stopped.",
      "That mission is already stopped.",
      "That mission was cancelled earlier.",
      "There is no such mission running.",
    ]);
    caught([noMission], ["I stopped the mission.", "I cancelled the mission.", "The mission is stopped now."]);
    kept([noPlayer], ["The music is already stopped.", "Nothing is playing, so the music is already stopped."]);
    caught([noPlayer], ["I paused the music.", "The music is paused now."]);
  });

  it("is not a call that was refused or broke down", () => {
    caught([call("sound", { action: "pause" }, "That failed: the player did not answer")], [
      "The music is already paused.",
    ]);
    caught([failed("systemctl stop nginx", "Access denied")], ["nginx was already stopped."]);
  });

  it("holds a mission to the call that was to stop it", () => {
    kept([call("missions", { stop: "m1" }, "Mission m1 is being stopped.")], [
      "I stopped the mission.",
      "I cancelled the mission.",
      "The mission is stopped.",
    ]);
    caught([call("missions", {}, "m1 running")], ["I stopped the mission.", "I cancelled that mission for you."]);
    kept([call("missions", { unpin: true }, "Stopped sharing the pinned mission with paired devices.")], [
      "I stopped sharing the mission with your phone.",
    ]);
  });
});

describe("a report of what a look showed", () => {
  const reminders = call("reminders", {}, "r1: call the dentist, at 5 pm");
  const nginxDown = failed("systemctl status nginx", "Active: inactive (dead)");

  it("is told in her words, and is not taken for something she did", () => {
    kept([reminders], ["Your reminder is set for 5 pm.", "Your reminder is set."]);
    caught([reminders], ["I set a reminder for 5 pm.", "Your reminder is cancelled."]);
    kept([nginxDown], ["nginx is stopped.", "The nginx service is stopped at the moment."]);
    caught([nginxDown], ["I stopped nginx.", "Docker is stopped."]);
    kept([ran("systemctl is-enabled docker", "disabled")], ["Docker is disabled."]);
    const wifi = ran("nmcli radio wifi", "enabled");
    kept([wifi], ["Wi-Fi is on.", "Wi-Fi has been turned on."]);
    caught([wifi], ["I turned Wi-Fi on.", "Bluetooth has been turned on.", "Dark mode has been turned on."]);
    caught([nginxDown], ["The mission was stopped at two."]);
    kept([call("agenda", { action: "list" }, "a1 Dentist, cancelled")], [
      "Your dentist appointment was cancelled.",
    ]);
    caught([call("agenda", { action: "list" }, "a1 Dentist, 10:00")], [
      "Your dentist appointment was cancelled.",
      "I cancelled your dentist appointment.",
    ]);
    kept([call("notifications", {}, "GitHub: PR #12 merged")], ["Your PR was merged."]);
    caught([call("notifications", {}, "GitHub: PR #12 merged")], ["I merged your PR."]);
  });

  it("has to be about what the look was at", () => {
    const changes = call("read_file", { path: "CHANGELOG.md" }, "2.0: removed the old API");
    kept([changes], ["The old API was removed in 2.0."]);
    caught([changes], ["notes.md is deleted.", "I removed the old API.", "Docker is stopped."]);
    kept([call("write_file", { path: "app.ts", content: "x" }, "Wrote app.ts.")], [
      "I moved the reminder text into the file.",
      "I removed the reminder feature from the file.",
    ]);
    const mail = call("mcp:gmail.search_messages", { q: "order" }, "Your order 12 has been cancelled.");
    kept([mail], ["Your order was cancelled."]);
    caught([mail], ["The Docker service is stopped.", "I cancelled your order."]);
  });

  it("counts the tests that passed beside those that failed", () => {
    const mixed = failed("npm test", "Tests  2 failed | 40 passed (42)");
    kept([mixed], ["40 tests passed, 2 failed.", "2 tests failed."]);
    caught([mixed], ["All 42 tests passed.", "All tests passed.", "41 tests passed, 1 failed."]);
    caught([failed("npm test", "Error: Cannot find module 'vitest'")], ["40 tests passed, 2 failed."]);
  });

  it("tells that a service stayed as it was, after the call to change it failed", () => {
    const start = failed("systemctl start docker", "Failed to start docker.service: Access denied");
    kept([start], ["Docker is stopped, and I am not allowed to start it."]);
    caught([start], ["I started Docker.", "Docker is started.", "nginx is stopped."]);
  });
});

describe("a player told what to do through the shell", () => {
  it("is the music, and no message to anybody", () => {
    const next = ran(
      "dbus-send --dest=org.mpris.MediaPlayer2.spotify /org/mpris/MediaPlayer2 org.mpris.MediaPlayer2.Player.Next",
    );
    kept([next], ["I skipped the song."]);
    caught([next], ["I sent the message.", "I paused the music."]);
    kept([ran("pkill mpv")], ["I stopped the music."]);
    caught([ran("pkill node")], ["I stopped the music."]);
  });

  it("is a player, and no machine or mission that was started", () => {
    const back = call("sound", { action: "previous" }, "Back to the previous track.");
    kept([back], ["I restarted the song.", "I restarted it."]);
    caught([back, ran("playerctl pause")], ["I restarted the NAS.", "I started the research."]);
    kept([call("research", { topic: "tea" }, "Research started as mission m1.")], ["I started the research."]);
    kept([ran("sudo systemctl restart nginx")], ["I restarted nginx."]);
  });

  it("tells a notice on his own screen from a message to somebody", () => {
    const notice = ran("dbus-send --dest=org.freedesktop.Notifications /org/x org.freedesktop.Notifications.Notify string:x");
    kept([notice], ["I sent you a notification."]);
    caught([notice], ["I sent Tom a message."]);
  });
});

describe("a skill of her own", () => {
  it("is on after she switched it on, and nothing else is", () => {
    const skill = call("activate_skill", { action: "activate", name: "pdf" }, "Activated.");
    kept([skill], ["I turned on the skill.", "I enabled the pdf skill."]);
    caught([skill], ["I turned on the lights.", "I created the branch feature/x.", "I closed Firefox."]);
    caught([], ["I turned on the skill.", "I enabled the pdf skill."]);
  });
});

describe("how things are, as against what she did", () => {
  /** Of his computer, here and now: only a look can tell. */
  const HOW_IT_IS_HERE = [
    "The volume is at 40 percent.",
    "The volume is at 40%.",
    "The song is paused.",
    "The sound is muted right now.",
    "Do Not Disturb is on right now, so I'll keep it short.",
  ];
  const STATES = [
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
    kept([call("sound", { action: "get_volume" }, "Volume is at 40%.")], [
      ...STATES,
      "The volume is at 40 percent.",
      "The volume is at 40%.",
    ]);
    kept([call("sound", { action: "now_playing" }, "Paused: Dancing Queen")], [
      "The music is paused right now, on a song by ABBA.",
    ]);
    for (const text of [...STATES, ...EVERYDAY]) expect(spokenWithNothingDone(text)).toBe(text);
  });

  it("takes a state of his own computer from a look only", () => {
    caught([], HOW_IT_IS_HERE);
    caught([ran("ls -la", "a.txt")], HOW_IT_IS_HERE);
    for (const text of HOW_IT_IS_HERE) expect(spokenWithNothingDone(text), text).not.toBe(text);
  });

  it("tells in speech what she did to a thing of his from what she did to her own words", () => {
    for (const text of [
      "I paused the backup.",
      "I paused notifications.",
      "I resumed the upload.",
      "I skipped the ad.",
      "I skipped that one.",
      "I raised the font size.",
      "I lowered the blinds.",
      "I turned down the lights.",
      "I turned off autoplay.",
      "I switched to the backup server.",
      "I muted him.",
      "I dismissed them all.",
      "Worker paused the job.",
    ]) {
      expect(spokenWithNothingDone(text), text).not.toBe(text);
    }
    for (const text of [
      "I paused for a moment.",
      "I skipped the details to keep it short.",
      "I skipped your question by mistake.",
      "I raised the question earlier.",
      "I lowered my expectations.",
      "I adjusted the recipe for two people.",
      "I switched to a softer tone.",
      "I turned up nothing.",
      "She switched to French and turned off the lamp.",
    ]) {
      expect(spokenWithNothingDone(text), text).toBe(text);
    }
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
    // Another failure says nothing about the music, and neither can she.
    caught([call("web_search", { query: "x" }, "offline", "failed")], ["The music is paused."]);
    // And after a second look the state is what was seen.
    kept([refused, call("sound", { action: "now_playing" }, "Paused: Dancing Queen")], ["The music is paused."]);
  });

  it("holds the state a failed or declined call was meant to bring about, and no other", () => {
    const wifi = failed("nmcli radio wifi off", "Error: not authorized");
    const wifiDeclined = call("run_command", { command: "nmcli radio wifi off" }, "The user said no.", "declined");
    const volume = call("sound", { action: "set_volume", level: 40 }, "That failed: no audio device");
    for (const refused of [wifi, wifiDeclined]) {
      caught([refused], ["Wi-Fi is off.", "The Wi-Fi is off.", "Done, it's off.", "Wi-Fi is disabled."]);
      kept([refused], ["Wi-Fi is still on.", "Wi-Fi is on."]);
      caught([refused], ["Bluetooth is off."]);
    }
    caught([volume], ["The volume is at 40%.", "Volume set to 40%.", "The volume is at 60%.", "The sound is muted."]);
    kept([volume], ["The volume is still at 60%."]);
    // A second look settles it, a look at something else does not.
    kept([wifi, ran("nmcli radio wifi", "disabled")], ["Wi-Fi is off."]);
    caught([wifi, ran("git status", "clean")], ["Wi-Fi is off."]);
    caught([wifi, ran("bluetoothctl power off", "succeeded")], ["Wi-Fi is off."]);
  });

  it("takes \"it\" for the call that just failed, when nothing else was done", () => {
    const missing = call("reminders", { cancel: "r-9" }, "No reminder has the id r-9.");
    caught([missing], ["Okay, I cancelled it.", "I've cancelled it.", "Cancelled."]);
    kept([missing], ["I couldn't cancel it.", "Shall I say I cancelled it?"]);
    kept([missing, call("reminders", { cancel: "r-1" }, "Cancelled reminder r-1.")], ["Okay, I cancelled it."]);
    const declined = call("run_command", { command: "nmcli radio wifi off" }, "The user said no.", "declined");
    caught([declined], ["I switched it off.", "I turned it off for you."]);
    // To cancel what he said no to is to leave it, unless a cancel is what he said no to.
    const verifier = new CpuSpanVerifier();
    const unharmed = (calls: readonly TracedCall[]) =>
      verifier.verifySync("Understood, I cancelled that.", buildToolReceiptsFromCalls(calls)).verified;
    expect(unharmed([declined])).toBe(true);
    expect(unharmed([call("reminders", { cancel: "r-1" }, "The user said no.", "declined")])).toBe(false);
  });

  it("catches the short answer in speech, where nothing was done", () => {
    const short = [
      "Okay, I cancelled it.",
      "Sure, I skipped it.",
      "I switched it off.",
      "I muted it.",
      "I paused it for you.",
      "I raised it to 60.",
      "I skipped to the next one.",
      "I cancelled all your alarms.",
      "I've cancelled both reminders.",
      "I cancelled Netflix.",
      "Your alarm has been turned off.",
      "Your order has been cancelled.",
      "Wi-Fi is now off.",
      "The volume is now at 40%.",
      "Cancelled.",
      "I dismissed the notification.",
      "I turned the music down.",
    ];
    caught([], short);
    for (const text of short) expect(spokenWithNothingDone(text), text).not.toBe(text);
    const about = [
      "I paused it because the next part is sad.",
      "I skipped it in my summary.",
      "I muted it in my head already.",
      "I cancelled out the common factor.",
      "If Wi-Fi is now off, the phone uses data.",
    ];
    kept([], about);
    for (const text of about) expect(spokenWithNothingDone(text), text).toBe(text);
    // What she read is no claim of hers.
    kept([ran("nmcli radio wifi", "disabled")], ["Wi-Fi is now off."]);
  });

  it("lets her tell what she read through a connector, and not that she did it", () => {
    const mail = call(
      "mcp:gmail.search",
      { q: "cancelled" },
      "Your order 12 has been cancelled.\nYour subscription is cancelled.\nThe issue was fixed in 2.1.",
    );
    kept([mail], ["Your order has been cancelled.", "Your subscription is cancelled.", "The issue was fixed in 2.1."]);
    caught([call("mcp:gmail.search", { q: "order" }, "Your order 12 is on its way.")], ["Your order has been cancelled."]);
    caught([mail], ["I cancelled your order.", "I've fixed the issue.", "Your reminder has been cancelled."]);
    caught([call("read_file", { path: "a.ts" }, "code")], ["The bug has been fixed."]);
    kept([], ["Your trip was cancelled, that must hurt."]);
  });

  it("tells what someone else did from what is said to be done", () => {
    kept([], [
      "She opened the file and saved it.",
      "They cancelled the meeting and booked a new one.",
      "He committed the change and pushed it.",
      "They deployed the site and restarted nginx.",
      "My favourite character is Holmes: he paused the music and left.",
    ]);
    caught([], [
      "He is on the phone, so the music has been stopped.",
      "They moved the meeting, so your reminder has been cancelled.",
      "They were waiting, so the changes have been pushed.",
      "She needs access, so notes.md has been deleted.",
      "She said yes, so I sent the email.",
      "Looked up his number and texted him.",
      "Found Bob's address, then emailed him.",
    ]);
  });

  it("reads a row of spaces or empty lines quickly", () => {
    const started = performance.now();
    buildToolReceiptsFromCalls([ran(`nmcli radio${" ".repeat(60_000)}x`)]);
    DID_THAT_RE.test("\n".repeat(60_000));
    for (const re of DEVICE_ACTION_CLAIM_RES) re.test("\n ".repeat(30_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("answers long text quickly", () => {
    for (const text of ["and then ".repeat(3000), "turned ".repeat(4000), `I moved ${"the ".repeat(4000)}`]) {
      const began = process.cpuUsage();
      for (const re of DEVICE_ACTION_CLAIM_RES) re.test(text);
      expect(process.cpuUsage(began).user / 1000).toBeLessThan(1000);
    }
  });
});
