import type { ActivityEntry } from "./everyday.ts";

/** Her record of what she did, in the words he would use. */

/** What she did, and the same as something wanted or tried: "Ran a command", "run a command". */
const WORDS: Readonly<Record<string, readonly [did: string, to: string]>> = {
  activate_skill: ["Used a skill", "use a skill"],
  agenda: ["Looked at your calendar", "look at your calendar"],
  arrange_windows: ["Arranged your windows", "arrange your windows"],
  batch_organize: ["Tidied files", "tidy files"],
  borrow_phone_camera: ["Looked through your phone's camera", "look through your phone's camera"],
  browser_tab: ["Looked at your browser tab", "look at your browser tab"],
  calculate: ["Worked something out", "work something out"],
  clipboard: ["Used your clipboard", "use your clipboard"],
  clipboard_quick_action: ["Used your clipboard", "use your clipboard"],
  deck_log: ["Looked at what she did before", "look at what she did before"],
  delete_file: ["Moved a file to the bin", "move a file to the bin"],
  find_apps: ["Looked for an app", "look for an app"],
  find_files: ["Looked for files", "look for files"],
  forget: ["Forgot a note", "forget a note"],
  ide_context: ["Looked at your code editor", "look at your code editor"],
  keep_watch: ["Started watching something", "watch something for you"],
  lesson_practice: ["Practised with you", "practise with you"],
  listen_to_pc: ["Listened to what your PC plays", "listen to what your PC plays"],
  lock_screen: ["Locked your screen", "lock your screen"],
  look_at_screen: ["Looked at your screen", "look at your screen"],
  mission_inbox_verified: ["Checked her work", "check her work"],
  missions: ["Looked at her tasks", "look at her tasks"],
  notifications: ["Read your notifications", "read your notifications"],
  open: ["Opened something", "open something"],
  open_app: ["Opened an app", "open an app"],
  operate: ["Used an app for you", "use an app for you"],
  phone: ["Did something on your phone", "do something on your phone"],
  plan_mission: ["Planned a task", "plan a task"],
  queue: ["Worked in the background", "work in the background"],
  read_file: ["Read a file", "read a file"],
  read_web_page: ["Read a web page", "read a web page"],
  recall: ["Looked in her memory", "look in her memory"],
  remember: ["Remembered something", "remember something"],
  reminders: ["Looked at your reminders", "look at your reminders"],
  remote: ["Did something on another PC", "do something on another PC"],
  repair_part: ["Repaired a part of herself", "repair a part of herself"],
  research: ["Looked something up", "look something up"],
  rlm_python_repl: ["Worked through a long text", "work through a long text"],
  run_command: ["Ran a command", "run a command"],
  save_task: ["Saved a task", "save a task"],
  search_connectors: ["Searched your connected accounts", "search your connected accounts"],
  self_check: ["Checked herself", "check herself"],
  set_reminder: ["Set a reminder", "set a reminder"],
  ship_status: ["Looked at how your PC is doing", "look at how your PC is doing"],
  snapshot_undo: ["Took a change back", "take a change back"],
  sound: ["Changed the sound", "change the sound"],
  spawn_isolated_worker: ["Let a helper work on a copy", "let a helper work on a copy"],
  spawn_scout: ["Sent a helper to look around", "send a helper to look around"],
  start_mission: ["Started a task", "start a task"],
  summarize_lecture: ["Summed up a lecture", "sum up a lecture"],
  tidy_storage: ["Freed disk space", "free disk space"],
  watch_build: ["Watched a build", "watch a build"],
  weather: ["Looked up the weather", "look up the weather"],
  web_search: ["Searched the web", "search the web"],
  windows: ["Looked after your windows", "look after your windows"],
  write_file: ["Changed a file", "change a file"],
};

export type ActivityTone = "ok" | "calm" | "problem";

export interface ActivityWords {
  readonly title: string;
  /** What came of it and whether he was asked. Empty when there is nothing to add. */
  readonly result: string;
  readonly tone: ActivityTone;
}

const RESULTS: Record<ActivityEntry["outcome"], { words: string; tone: ActivityTone }> = {
  done: { words: "", tone: "ok" },
  skipped: { words: "There was nothing to do", tone: "calm" },
  failed: { words: "It did not work", tone: "problem" },
  declined: { words: "You said no", tone: "calm" },
  refused: { words: "It was not allowed", tone: "calm" },
  cancelled: { words: "It was stopped before the end", tone: "calm" },
};

export function activityWords(
  entry: Pick<ActivityEntry, "tool" | "outcome" | "asked" | "by" | "dryRun">,
): ActivityWords {
  const step = entry.tool.startsWith("mission step");
  const known = step
    ? (["Did a step of a task", "do a step of a task"] as const)
    : (WORDS[entry.tool] ?? ([`Used ${entry.tool.replaceAll("_", " ")}`, `use ${entry.tool.replaceAll("_", " ")}`] as const));
  const { words, tone } = RESULTS[entry.outcome];
  const verb =
    entry.outcome === "done"
      ? known[0]
      : entry.outcome === "failed" || entry.outcome === "cancelled"
        ? `Tried to ${known[1]}`
        : `Wanted to ${known[1]}`;
  // His own click is his doing, not hers.
  const title = entry.by === "user" && entry.outcome === "done" ? `You: ${known[1]}` : verb;
  const said = [
    words,
    entry.asked && entry.outcome !== "declined" && entry.by !== "user" ? "You allowed it" : "",
    entry.by === "research" ? "While looking something up" : "",
    entry.by === "mission" && !step ? "As part of a task" : "",
    entry.dryRun ? "Only a trial, nothing was changed" : "",
  ].filter(Boolean);
  return { title, result: said.join(". "), tone };
}
