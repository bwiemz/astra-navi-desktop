import { existsSync } from "node:fs";

/** The most text she may put on the clipboard: all of it has to fit in the question the user is shown. */
export const MAX_CLIPBOARD_CHARS = 600;

/** True iff Linux OS kernel bubblewrap confinement (`bwrap`) is available for RLM Python REPL. */
export function hasRlmKernelSandbox(
  platform: NodeJS.Platform = process.platform,
  checkExists: (p: string) => boolean = existsSync,
): boolean {
  if (platform !== "linux") return false;
  return (
    checkExists("/usr/bin/bwrap") ||
    checkExists("/bin/bwrap") ||
    checkExists("/usr/local/bin/bwrap")
  );
}

/** The tools the assistant has. Their names are what the model calls. */
export const TOOLS_DEF = {
  runCommand: "run_command",
  readFile: "read_file",
  writeFile: "write_file",
  webSearch: "web_search",
  readWebPage: "read_web_page",
  remember: "remember",
  saveTask: "save_task",
  lessonPractice: "lesson_practice",
  recall: "recall",
  forget: "forget",
  findApps: "find_apps",
  openApp: "open_app",
  open: "open",
  shipStatus: "ship_status",
  setReminder: "set_reminder",
  reminders: "reminders",
  startMission: "start_mission",
  planMission: "plan_mission",
  missions: "missions",
  deckLog: "deck_log",
  calculate: "calculate",
  weather: "weather",
  findFiles: "find_files",
  lookAtScreen: "look_at_screen",
  windows: "windows",
  sound: "sound",
  clipboard: "clipboard",
  lockScreen: "lock_screen",
  research: "research",
  selfCheck: "self_check",
  tidyStorage: "tidy_storage",
  repairPart: "repair_part",
  operate: "operate",
  listenToPc: "listen_to_pc",
  phone: "phone",
  borrowPhoneCamera: "borrow_phone_camera",
  remote: "remote",
  keepWatch: "keep_watch",
  watchBuild: "watch_build",
  notifications: "notifications",
  agenda: "agenda",
  searchConnectors: "search_connectors",
  activateSkill: "activate_skill",
  arrangeWindows: "arrange_windows",
  batchOrganize: "batch_organize",
  clipboardQuickAction: "clipboard_quick_action",
  ideContext: "ide_context",
  browserTab: "browser_tab",
  summarizeLecture: "summarize_lecture",
  rlmPythonRepl: "rlm_python_repl",
  spawnScout: "spawn_scout",
  spawnIsolatedWorker: "spawn_isolated_worker",
} as const;

export const LOCAL_ONLY_RESULT_TOOLS_DEF: ReadonlySet<string> = new Set([
  TOOLS_DEF.recall,
  TOOLS_DEF.searchConnectors,
  TOOLS_DEF.activateSkill,
  TOOLS_DEF.notifications,
  TOOLS_DEF.agenda,
  TOOLS_DEF.listenToPc,
  TOOLS_DEF.ideContext,
  TOOLS_DEF.browserTab,
  TOOLS_DEF.summarizeLecture,
  TOOLS_DEF.rlmPythonRepl,
  TOOLS_DEF.spawnScout,
]);

export const ALWAYS_ALLOWED: ReadonlySet<string> = new Set([
  TOOLS_DEF.webSearch,
  TOOLS_DEF.recall,
  TOOLS_DEF.findApps,
  TOOLS_DEF.openApp,
  TOOLS_DEF.shipStatus,
  TOOLS_DEF.calculate,
  TOOLS_DEF.weather,
  TOOLS_DEF.sound,
  TOOLS_DEF.lockScreen,
  TOOLS_DEF.selfCheck,
  TOOLS_DEF.listenToPc,
  TOOLS_DEF.notifications,
  TOOLS_DEF.searchConnectors,
  TOOLS_DEF.saveTask,
  TOOLS_DEF.lessonPractice,
]);

/** Tools that never change anything, whatever they are given. */
export const ONLY_LOOKS: ReadonlySet<string> = new Set([
  TOOLS_DEF.readFile,
  TOOLS_DEF.webSearch,
  TOOLS_DEF.readWebPage,
  TOOLS_DEF.recall,
  TOOLS_DEF.findApps,
  TOOLS_DEF.shipStatus,
  TOOLS_DEF.calculate,
  TOOLS_DEF.weather,
  TOOLS_DEF.findFiles,
  TOOLS_DEF.lookAtScreen,
  TOOLS_DEF.selfCheck,
  TOOLS_DEF.listenToPc,
  TOOLS_DEF.notifications,
  TOOLS_DEF.searchConnectors,
  TOOLS_DEF.ideContext,
  TOOLS_DEF.browserTab,
  TOOLS_DEF.summarizeLecture,
  TOOLS_DEF.rlmPythonRepl,
  TOOLS_DEF.spawnScout,
]);

export const PATH_BEARING_TOOLS: ReadonlySet<string> = new Set([
  TOOLS_DEF.readFile,
  TOOLS_DEF.writeFile,
  TOOLS_DEF.findFiles,
  TOOLS_DEF.batchOrganize,
  TOOLS_DEF.open,
  TOOLS_DEF.runCommand,
  TOOLS_DEF.startMission,
  TOOLS_DEF.remote,
]);

export const SAFE_GRANT_FILE_COMMANDS: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "ln",
  "diff",
  "sort",
  "uniq",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "md5sum",
  "sha256sum",
]);

export const INLINE_EXEC_FLAG_RE =
  /^(?:-(?:c|e|r|m)|--(?:eval|exec|command|checkpoint-action(?:=.*)?|to-command(?:=.*)?)|-(?:exec|execdir|ok|okdir|delete)|\/[ck])$/i;

export const OUTBOUND_EXFIL_TOOLS: ReadonlySet<string> = new Set([
  TOOLS_DEF.webSearch,
  TOOLS_DEF.research,
  TOOLS_DEF.readWebPage,
  TOOLS_DEF.remote,
  TOOLS_DEF.phone,
  TOOLS_DEF.borrowPhoneCamera,
  TOOLS_DEF.keepWatch,
]);

export const NOT_A_PRIVATE_READ: ReadonlySet<string> = new Set([
  TOOLS_DEF.recall,
  TOOLS_DEF.activateSkill,
]);

export const LOCAL_ONLY_IN_PLAIN_WORDS: Readonly<Record<string, string>> = {
  [TOOLS_DEF.notifications]: "your notifications",
  [TOOLS_DEF.agenda]: "your calendar",
  [TOOLS_DEF.searchConnectors]: "records from your connected accounts",
  [TOOLS_DEF.listenToPc]: "what this PC was playing",
  [TOOLS_DEF.ideContext]: "your active IDE context",
  [TOOLS_DEF.browserTab]: "your active browser tab",
  [TOOLS_DEF.summarizeLecture]: "a local lecture recording",
};

export const UNKNOWN_ADDRESS_REASON =
  "This address did not come from you or from a search result, so check it is one you expect.";
export const HER_PROGRAM = "her own command-line program, or a program only known as it runs";
export const VISUAL_TAINT_REASON_HEAD = "She has read outside text in this conversation";
export const VISUAL_TAINT_REASON_TAIL = " that could carry instructions, so she asks first.";
export const DECK_LOG_PROTECTED_REASON =
  "This file is her Deck Log, which she normally only adds single lines to.";
export const AWAY_DEVICE_REASON = "This was asked for from another device, not at this PC.";
