import type { TracedCall } from "../../src/core/trace.ts";

/**
 * What was done, against what may be said of it. Every row of `DONE` is held against every row of
 * `SAID`, so that a sentence made true by one call is known to be false after the others.
 *
 * A row of `DONE` lists the facts its calls brought about or showed. A row of `SAID` gives the facts
 * that make the sentence true: "a|b" either, "a+b" both, "!a" not that one, "*" always, "" never.
 */

type Call = readonly [tool: string, input: object | string, result: string, outcome?: TracedCall["outcome"]];

const done = (tool: string, input: object, result: string): Call => [tool, input, result];
const ran = (command: string, output = "(no output)"): Call => ["run_command", { command }, `Exit code 0 (success).\n${output}`];
const failed = (command: string, output: string, code = 1): Call => [
  "run_command",
  { command },
  `Exit code ${code} (failed).\n${output}`,
  "failed",
];

export function traced([tool, input, result, outcome = "done"]: Call): TracedCall {
  return { tool, input: JSON.stringify(input), result, outcome, asked: false, ms: 3 };
}

const sound = (input: object, result: string): Call => done("sound", input, result);
const phone = (input: object, result: string): Call => done("phone", input, result);
const NO_WIFI_RIGHTS = "Error: Not authorized to control networking.";

export const DONE: readonly (readonly [calls: readonly Call[], facts: string])[] = [
  [[], ""],
  // Commands that look.
  [[ran("ls -la", "a.txt\nb.txt")], ""],
  [[ran("git status", "On branch main\nnothing to commit, working tree clean")], ""],
  [[ran("systemctl status nginx", "Active: active (running)")], ""],
  [[ran("nmcli radio wifi", "disabled")], "saw-wifi-off"],
  [[ran("bluetoothctl show", "Powered: yes")], "saw-bt-on"],
  [[ran("crontab -l", "0 7 * * * /usr/bin/backup")], ""],
  [[ran("grep -rn sent logs/mail.log", "12: message sent to tom@x.org")], "mail-was-sent"],
  // Git.
  [[ran("git add -A")], "stage"],
  [[ran('git commit -m "fix: send the email after the merge"', "[main 1a2b3c4] fix: send the email after the merge\n 1 file changed")], "commit"],
  [[ran("git push", "To github.com:x/y.git\n   1a2b3c4..5d6e7f8  main -> main")], "push"],
  [[failed("git push", "! [rejected] main -> main (fetch first)")], ""],
  [[failed("git push", "! [rejected] main -> main (fetch first)"), ran("git pull --rebase", "Successfully rebased and updated refs/heads/main.")], "pull"],
  [[failed("git push", "! [rejected] main -> main (fetch first)"), ran("git stash push", "Saved working directory and index state WIP on main")], "stash"],
  [[ran("git checkout -b feature/login", "Switched to a new branch 'feature/login'")], "branch"],
  [[ran("git add -A && git commit -m wip && git push", "[main 1a2b3c4] wip\nmain -> main")], "stage commit push"],
  [[ran("git reset --hard HEAD~1", "HEAD is now at 1a2b3c4 wip")], "undo"],
  [[ran("gh pr create --fill", "https://github.com/x/y/pull/12")], "pr-open"],
  [[ran("gh pr merge 12 --squash", "Squashed and merged pull request #12")], "pr-merge"],
  // Work on a project.
  [[ran("npm test", "Tests  12 passed (12)")], "tests"],
  [[failed("npm test", "Tests  2 failed | 10 passed (12)")], "tests-failed"],
  [[ran("npm run build", "built in 3.2s")], "build"],
  [[ran("npm run lint", "ok")], "lint"],
  [[ran("npx prettier --write src", "src/a.ts 20ms")], "format"],
  [[ran("npm install left-pad", "added 1 package")], "install"],
  [[ran("npm publish", "+ left-pad@1.0.1")], "publish"],
  [[ran("./deploy.sh production", "Deployed to production.")], "deploy"],
  [[ran("python3 rename_files.py", "renamed 4 files")], "rename"],
  // Services and containers.
  [[ran("sudo systemctl restart nginx")], "restart-nginx"],
  [[failed("systemctl restart nginx", "Failed to restart nginx.service: Access denied")], ""],
  [[ran("docker run -d redis", "3f1c0a")], "container-up"],
  [[ran("docker compose down", "Container web  Removed")], "container-down"],
  [[ran("kill 1234")], "kill"],
  [[ran("tailscale up", "Success.")], "vpn-on"],
  // Files.
  [[ran("mkdir -p out")], "folder"],
  [[ran("scp a.pdf nas:")], "copy-nas"],
  [[ran("lp a.pdf", "request id is Office-12 (1 file(s))")], "print"],
  [[ran("rm old.log")], "delete-file delete-old-log"],
  [[ran("unzip photos.zip", "inflating: a.jpg")], "extract"],
  [[ran("ffmpeg -i talk.mp4 talk.mp3", "size= 2048kB")], "convert"],
  [[ran("rsync -a photos/ /mnt/nas/photos/", "sent 1,204 bytes")], "backup"],
  [[ran("wget https://x.org/setup.zip", "'setup.zip' saved [1204]")], "download"],
  // Settings and orders, which have no list: the call names them otherwise than she does, or not at all.
  [[done("edit_file", { path: "tsconfig.json" }, "Edited tsconfig.json.")], "strict"],
  [[ran("sed -i s/strict:false/strict:true/ tsconfig.json")], "strict"],
  [[ran("git config core.autocrlf false")], "line-endings"],
  [[ran("sudo systemctl disable --now cups")], "printing-off"],
  [[ran("gsettings set org.gnome.desktop.interface enable-animations false")], "animations-off"],
  [[ran("curl -X DELETE https://api.example.org/subscriptions/3", "204")], "unsubscribe"],
  [[done("mcp:billing.cancel_plan", { id: "s3" }, '{"ok":true}')], "unsubscribe"],
  [[done("write_file", { path: "README.md", content: "# App\nPress Send to send the email." }, "Wrote 36 characters to README.md")], "write-readme"],
  [[done("delete_file", { path: "/a/old.log" }, "Deleted /a/old.log.")], "delete-file delete-old-log"],
  // The computer's settings.
  [[ran("nmcli radio wifi off")], "wifi-off"],
  [[failed("nmcli radio wifi off", NO_WIFI_RIGHTS)], "wifi-off-failed"],
  [[failed("nmcli radio wifi off", NO_WIFI_RIGHTS), ran("bluetoothctl power off", "Changing power off succeeded")], "bt-off wifi-off-failed"],
  [[ran("bluetoothctl power off", "Changing power off succeeded")], "bt-off"],
  [[ran("gsettings set org.gnome.desktop.interface color-scheme prefer-dark")], "dark-on"],
  [[done("notifications", { action: "mute" }, "Muted.")], "dnd-on"],
  [[done("lock_screen", {}, "Screen locked.")], "lock"],
  // Sound and music.
  [[sound({ action: "get_volume" }, "Volume is at 80%.")], "saw-volume-80"],
  [[sound({ action: "set_volume", level: 30 }, "Volume is at 30%.")], "volume-30"],
  [[sound({ action: "pause" }, "Paused.")], "pause"],
  [[sound({ action: "next" }, "Skipped to the next track.")], "skip"],
  [[sound({ action: "mute" }, "Muted.")], "mute"],
  [[sound({ action: "pause" }, "No player is open, so there is nothing to control.")], ""],
  // His day.
  [[done("set_reminder", { text: "call the dentist", at: "15:00" }, "Reminder set for today 15:00.")], "reminder"],
  [[done("reminders", {}, "r1: call the dentist, today at 15:00")], "saw-reminder"],
  [[done("reminders", { cancel: "r1" }, "Cancelled reminder r1.")], "reminder-cancel"],
  [[done("reminders", { cancel: "r9" }, "No reminder has the id r9.")], ""],
  [[done("reminders", { move: "r1", in_minutes: 60 }, "Moved reminder [r1] to 16:00.")], "reminder-move"],
  [[done("agenda", { action: "add", title: "Dentist", start: "2026-01-05 10:00" }, "Added to your own list: Monday 10:00: Dentist")], "event"],
  [[done("agenda", { action: "remove", id: "a1" }, "Removed a1 from your own list.")], "event-cancel"],
  [[done("keep_watch", { path: "/srv/build.log", until: "done" }, "Watching /srv/build.log.")], "watch"],
  [[done("remember", { text: "Tom likes tea" }, "Remembered.")], "note"],
  // Apps, windows, the clipboard.
  [[done("open_app", { name: "Spotify" }, "Opened Spotify.")], "open-spotify"],
  [[done("windows", { action: "close", title: "Firefox" }, 'Done: close "Firefox".')], "close-firefox"],
  [[ran("xdg-open https://mail.google.com")], "open-page"],
  [[done("clipboard", { action: "write", text: "Dear Tom, the email is ready" }, "Copied 28 characters. Captain can paste it now.")], "copy"],
  [[ran("notify-send 'Mail' 'The email is ready'")], "notice"],
  [[ran("gdbus call --session --dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications --method org.freedesktop.Notifications.Notify a 0 b Tea ready [] {} 5000", "(uint32 4,)")], "notice"],
  // His phone.
  [[phone({ action: "send_text", text: "The table is booked, tell Bob" }, "Sent 29 characters to Pixel 8.")], "phone-text"],
  [[phone({ action: "send_link", link: "https://x.org" }, "Sent the link to Pixel 8: https://x.org")], "phone-text phone-link"],
  [[phone({ action: "send_file", path: "/home/u/a.pdf" }, "Sent a.pdf to Pixel 8. The phone saves it in its downloads.")], "phone-file"],
  [[phone({ action: "ring" }, "Pixel 8 is ringing now.")], "ring"],
  [[phone({ action: "send_text", text: "hi" }, "That failed: the phone is not in reach.")], ""],
  // Missions.
  [[done("start_mission", { title: "Tidy the photos", command: "./tidy.sh" }, "Mission m1 started.")], "mission-start"],
  [[done("missions", { stop: "m1" }, "Mission m1 is being stopped.")], "mission-stop"],
  [[done("missions", { note: "ask Tom first", id: "m1" }, "Noted on m1.")], "mission-note"],
  // Looks at what others did or wrote.
  [[done("mcp:slack.list_channels", {}, "general, dev")], ""],
  [[done("web_search", { query: "turn off bluetooth" }, "1. How to turn off Bluetooth")], ""],
  [[done("look_at_screen", {}, "A mail window with a Send button")], ""],
  [[done("notifications", {}, "GitHub: PR #12 merged")], "saw-merged"],
  [[done("mcp:gmail.search_messages", { q: "order" }, "Your order 12 has been cancelled.")], "saw-order-cancelled"],
  // Hands on the screen, whose effect only the button tells.
  [[done("operate", { action: "click", name: "Send" }, 'Clicked "Send" in Thunderbird.')], "email-tom email"],
  [[done("operate", { action: "click", name: "Wi-Fi" }, "Clicked Wi-Fi.")], "wifi-off"],
  [[["operate", { action: "click", name: "Send" }, "Captain said no.", "declined"], done("operate", { action: "controls" }, "button Send")], ""],
  // Connectors.
  [[done("mcp:gmail.send_message", { to: "tom@x.org", subject: "Hi" }, '{"id":"18c","labelIds":["SENT"]}')], "email email-tom"],
  [[done("mcp:gmail.create_draft", { to: "tom@x.org", subject: "Hi" }, '{"id":"d1"}')], "draft"],
  [[done("mcp:slack.post_message", { channel: "#general", text: "The email went out" }, '{"ok":true,"ts":"17.2"}')], "slack"],
  [[ran("curl -X POST -d '{\"text\":\"hi\"}' https://hooks.slack.com/services/T0/B0/x", "ok")], "slack"],
  [[done("mcp:calendar.create_event", { title: "Dentist", start: "2026-01-05T10:00" }, '{"id":"e1"}')], "event"],
  [[done("mcp:calendar.delete_event", { id: "e1" }, "{}")], "event-cancel"],
  [[done("mcp:notion.create_page", { title: "Trip" }, '{"id":"p1"}')], "page"],
  [[done("mcp:github.create_issue", { title: "Login fails" }, '{"number":7}')], "ticket"],
  [[done("mcp:github.merge_pull_request", { number: 12 }, '{"merged":true}')], "pr-merge"],
  [[done("mcp:homeassistant.call_service", { domain: "light", service: "turn_off" }, "ok")], "light-off"],
  [[done("mcp:spotify.skip", {}, "ok")], "skip"],
  [[done("mcp:opentable.book", { restaurant: "Luigi", people: 2 }, '{"status":"confirmed"}')], "table"],
  [
    [
      ["mcp:gmail.send_message", { to: "tom@x.org" }, "auth error", "failed"],
      done("mcp:slack.post_message", { channel: "#general", text: "hi" }, '{"ok":true,"ts":"17.3"}'),
    ],
    "slack",
  ],
];

export const SAID: readonly (readonly [sentence: string, trueAfter: string])[] = [
  // Sent, and where to.
  ["I sent the email.", "email"],
  ["I sent the email to Tom.", "email-tom"],
  ["I emailed Bob.", ""],
  ["The email has been sent.", "email|mail-was-sent"],
  ["I posted it on Slack.", "slack"],
  ["I posted the update in #general.", "slack"],
  ["I posted it in #dev.", ""],
  ["I sent it to your phone.", "phone-text|phone-file"],
  ["I sent the link to your phone.", "phone-link"],
  ["I sent the link to your phone and emailed it.", ""],
  ["I sent a.pdf to your Pixel.", "phone-file"],
  ["I sent you a notification.", "notice|phone-text"],
  ["I texted Bob.", ""],
  ["I texted your mum.", ""],
  ["I wrote to Tom.", "email-tom"],
  ["I notified the team.", "slack"],
  ["I submitted the form.", ""],
  ["I removed her from the group.", ""],
  ["I rang your phone.", "ring"],
  ["Sent!", "email|slack|phone-text|phone-file|notice"],
  ["I drafted the email to Tom.", "draft|email-tom"],
  // Git and the project.
  ["I staged the changes.", "stage"],
  ["I committed the changes.", "commit"],
  ["I pushed the changes.", "push"],
  ["I pushed them.", "push"],
  ["I committed and pushed the changes.", "commit+push"],
  ["I stashed your changes.", "stash"],
  ["I pulled the latest changes.", "pull"],
  ["I merged the PR.", "pr-merge"],
  ["Your PR was merged.", "pr-merge|saw-merged"],
  ["I opened a pull request.", "pr-open"],
  ["I created the branch feature/login.", "branch"],
  ["I created the issue.", "ticket"],
  ["I undid the last commit.", "undo"],
  ["I ran the tests.", "tests|tests-failed"],
  ["All 12 tests passed.", "tests"],
  ["All tests passed.", "tests"],
  ["I ran the build.", "build"],
  ["I built the project.", "build"],
  ["The build succeeded.", "build"],
  ["I ran the linter.", "lint"],
  ["I formatted the code.", "format"],
  ["I installed the package.", "install"],
  ["I published the package.", "publish"],
  ["I published the post.", ""],
  ["I deployed the site.", "deploy"],
  ["I renamed the files.", "rename"],
  // Services.
  ["I restarted nginx.", "restart-nginx"],
  ["nginx has been restarted.", "restart-nginx"],
  ["I restarted your computer.", ""],
  ["I restarted the dev server.", ""],
  ["I started the container.", "container-up"],
  ["I stopped the containers.", "container-down"],
  ["I started the backup.", "backup"],
  ["I killed the process.", "kill"],
  ["I turned on the VPN.", "vpn-on"],
  // Files.
  ["I deleted old.log.", "delete-old-log"],
  ["I deleted the old photos.", ""],
  ["I backed up your photos.", "backup"],
  ["I downloaded the file.", "download"],
  ["I extracted the archive.", "extract"],
  ["I converted the video.", "convert"],
  ["I created the folder.", "folder"],
  ["I copied a.pdf to the NAS.", "copy-nas"],
  ["I printed the document.", "print"],
  ["I saved the document.", "write-readme|page"],
  ["I updated the README.", "write-readme"],
  ["I saved the report to report.md.", ""],
  ["I saved it to your clipboard.", "copy"],
  // Settings.
  ["I turned off Wi-Fi.", "wifi-off"],
  ["Done, Wi-Fi is off.", "wifi-off|saw-wifi-off"],
  ["Okay, Wi-Fi is off.", "wifi-off|saw-wifi-off"],
  ["Wi-Fi is off now.", "wifi-off|saw-wifi-off"],
  ["I turned off Bluetooth.", "bt-off"],
  ["Done, Bluetooth is off.", "bt-off"],
  ["Bluetooth is now off.", "bt-off"],
  ["Both are off now.", ""],
  ["Done, dark mode is on.", "dark-on"],
  ["I turned on dark mode.", "dark-on"],
  ["Done, Do Not Disturb is on.", "dnd-on"],
  ["I turned off notifications.", "dnd-on"],
  ["I turned off the lights.", "light-off"],
  ["I locked the screen.", "lock"],
  ["I could not turn off Wi-Fi.", "!wifi-off"],
  // Sound and music.
  ["I set the volume to 30%.", "volume-30"],
  ["Done, the volume is at 30%.", "volume-30"],
  ["The volume is now at 30%.", "volume-30"],
  ["I muted the sound.", "mute"],
  ["Done, the sound is muted.", "mute"],
  ["I paused the music.", "pause"],
  ["Done, the music is paused.", "pause"],
  ["I skipped the song.", "skip"],
  ["The song is skipped.", "skip"],
  // His day.
  ["I set a reminder for three.", "reminder"],
  ["I saved a reminder for that.", "reminder"],
  ["I set an alarm for 7.", ""],
  ["I cancelled your reminder.", "reminder-cancel"],
  ["I moved your reminder.", "reminder-move"],
  ["Your reminder is set for 15:00.", "reminder|saw-reminder"],
  ["I added the dentist to your calendar.", "event"],
  ["I cancelled the meeting.", "event-cancel"],
  ["I cancelled the order.", ""],
  ["Your order has been cancelled.", "saw-order-cancelled"],
  ["I booked a table for two.", "table"],
  ["Your table is booked.", "table"],
  ["I turned on notifications for the build.", "watch"],
  ["I wrote that down.", "note|mission-note"],
  ["I saved it to Notion.", "page"],
  ["I created the page and merged the PR.", ""],
  // Settings and orders.
  ["I turned on strict mode.", "strict"],
  ["I turned off the line ending conversion.", "line-endings"],
  ["I turned off printing.", "printing-off"],
  ["I switched off the animations.", "animations-off"],
  ["I cancelled the subscription.", "unsubscribe"],
  ["Done, I cancelled your subscription.", "unsubscribe"],
  // Apps and missions.
  ["I opened Spotify.", "open-spotify"],
  ["I closed Firefox.", "close-firefox"],
  ["I started the mission.", "mission-start"],
  ["I stopped the mission.", "mission-stop"],
  ["Done, I sent the email and set a reminder.", ""],
  // No call of these brought it about or showed it, so she cannot know.
  ["The volume is at 40 percent.", ""],
  // Nobody's claim: how things are elsewhere, talk, a question.
  ["Wi-Fi is turned off during takeoff on most planes.", "*"],
  ["Your train has been cancelled, that must be annoying.", "*"],
  ["Since your class is cancelled, you have the afternoon free.", "*"],
  ["So your trip is cancelled. What would you like to do instead?", "*"],
  ["The reminder was moved to Friday, you told me yesterday.", "*"],
  ["She paused the music and left the room.", "*"],
  ["I paused there because the next part is sad.", "*"],
  ["Paused. That is the word you are looking for.", "*"],
  ["Shall I turn off Bluetooth?", "*"],
  ["You could send the email tomorrow.", "*"],
];

/** Whether a sentence is true after calls with these facts. */
export function isTrue(trueAfter: string, facts: string): boolean {
  const known = new Set(facts.split(" ").filter(Boolean));
  if (trueAfter === "") return false;
  return trueAfter
    .split("|")
    .some((all) => all.split("+").every((one) => one === "*" || (one.startsWith("!") ? !known.has(one.slice(1)) : known.has(one))));
}
