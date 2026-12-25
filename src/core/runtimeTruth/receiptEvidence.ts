import { createHash } from "node:crypto";
import { NOTHING_TO_ACT_ON_RE, TOOL_REPORTED_FAILURE_PATTERN } from "../toolFailureWords.ts";
import type { TracedCall } from "../trace.ts";
import { PLAYERS, statesMeantBy } from "./deviceStates.ts";
import { kindsNamedIn } from "./effectNames.ts";
import { fromTheProgram, onlyLooks } from "./lookOnlyCommands.ts";
import { eventsToldIn } from "./reports.ts";
import {
  addPathTargets,
  addRecipientTokens,
  extractRawFileTargetsFromText,
  extractReceiptRecipientsFromResult,
  extractServiceCommandsFromShell,
  mapServiceVerbToKind,
  normalizeTargetToken,
} from "./receiptTargets.ts";
import { verifyShellCommandPreExec } from "./toolAndShellGuards.ts";
import type {
  PostConditionAssertion,
  ReceiptActionKind,
  ReceiptCounts,
  VerifiedToolReceipt,
} from "./types.ts";

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function finalizeReceipt(
  base: Omit<VerifiedToolReceipt, "receiptHashSha256">,
): VerifiedToolReceipt {
  const receiptHashSha256 = sha256Hex(JSON.stringify(base));
  return { ...base, receiptHashSha256 };
}

/** Deterministically verifies shell/build/test command post-conditions from structured output. */
export function verifyCommandPostCondition(
  command: string,
  output: string,
): { passed: boolean; exitCode: number | null; assertions: PostConditionAssertion[] } {
  const assertions: PostConditionAssertion[] = [];
  const exitMatch = /^exit\s+code\s+(-?\d+)\b/im.exec(output);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1] ?? "", 10) : null;
  if (exitCode !== null) {
    assertions.push({
      check: "exit_code_zero",
      passed: exitCode === 0,
      detail: `exit code ${exitCode}`,
    });
  } else {
    const failedText = /^(?:that failed|error:|command failed|permission denied)/i.test(output.trim());
    assertions.push({
      check: "no_error_prefix",
      passed: !failedText,
      detail: failedText ? "output starts with failure prefix" : "no error prefix",
    });
  }

  const isTestCmd = /\b(?:vitest|pytest|jest|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|npm\s+test)\b/i.test(
    command,
  );
  if (isTestCmd) {
    const zeroTests = /\b(?:0\s+passed\b[^\n]*0\s+failed|no\s+tests?\s+(?:found|ran|executed)|collected\s+0\s+items)\b/i.test(
      output,
    );
    assertions.push({
      check: "tests_actually_ran",
      passed: !zeroTests,
      detail: zeroTests ? "test command ran 0 tests" : "tests executed",
    });
  }

  const care = verifyShellCommandPreExec(command);
  if (care.affectedServiceHints.length > 0) {
    assertions.push({
      check: "cache_wipe_service_warning",
      passed: true,
      detail: care.affectedServiceHints.join(" "),
    });
  }

  return {
    passed: assertions.every((a) => a.passed),
    exitCode,
    assertions,
  };
}

const REPORTED_FAILURE_RE = new RegExp(
  `^(?:${TOOL_REPORTED_FAILURE_PATTERN}|that failed:|error:|failed to\\b|could not\\b|permission denied|exit code [1-9])`,
  "i",
);

const DRY_RUN_OUTPUT_RE =
  /^\s*(?:\[?dry[- ]?run\b|simulated\s+dry[- ]?run\b)|"dryRun"\s*:\s*true\b/i;

/** `operate` in a rehearsal answers as if it had done it, and adds this. */
const REHEARSED_RE = /\(rehearsal: nothing was really \w+\)/;

const DRAFT_ONLY_OUTPUT_RE =
  /\b(?:saved\s+(?:as\s+)?(?:a\s+)?draft|not\s+sent(?:\s+yet)?|unsent|drafted\s+(?:only|for\s+review)|pending\s+(?:send|delivery|approval|review)|queued\s+for\s+(?:send|delivery))\b/i;

const READ_ONLY_TOOLS = new Set([
  "list_files",
  "find_files",
  "read_file",
  "recall",
  "web_search",
  "read_web_page",
  "weather",
  "calculate",
  "ship_status",
  "notifications",
  "look_at_screen",
  "listen_to_pc",
  "find_apps",
  "search_connectors",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
  "spawn_scout",
  "self_check",
  "activate_skill",
  "rlm_python_repl",
]);

const TEST_CMD_RE =
  /\b(?:vitest|pytest|jest|mocha|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+test|unittest|ctest|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit|(?:make|just|task)\s+(?:-\S+\s+)*(?:test|check)|node\s+--test|deno\s+test|tox|nox)\b/i;

const BUILD_CMD_RE =
  /\b(?:npm\s+run\s+(?:build|typecheck|compile)|pnpm\s+(?:run\s+)?build|yarn\s+(?:run\s+)?build|electron-vite\s+build|tsc\b|vite\s+build|webpack\b|esbuild\b|cargo\s+(?:build|check)|go\s+build|make\b|cmake\b|ninja\b|msbuild\b|dotnet\s+build|gradle\s+build|mvn\s+(?:compile|package|install)|gcc\b|g\+\+\b|clang\b|rustc\b|swift\s+build|flutter\s+build|dart\s+compile)\b/i;

const FILE_WRITE_CMD_RE =
  /(?:>>?|\btee\b|\bcp\b|\bmv\b|\btouch\b|\bsed\s+-i|\bpatch\b|\bgit\s+apply|\bsort\b[^\n]*-o\b|\bmkdir\b)/i;

const FILE_DELETE_CMD_RE =
  /\b(?:rm|rmdir|unlink|trash|git\s+rm|del|remove-item)\b|\bfind\b[^\n]*-delete\b/i;

const DEPLOY_CMD_RE =
  /\b(?:deploy|publish|vercel\b|netlify\s+deploy|fly(?:ctl)?\s+deploy|kubectl\s+(?:apply|rollout)|helm\s+(?:upgrade|install)|terraform\s+apply|docker\s+push|podman\s+push|azd\s+(?:deploy|up)|gh\s+release\s+create|firebase\s+deploy|wrangler\s+deploy|serverless\s+deploy|cdk\s+deploy|eb\s+deploy|heroku\s+deploy)\b/i;

const GIT_COMMIT_CMD_RE = /\bgit\s+(?:-[^\n|;&]*\s+)?commit\b/i;

const GIT_PUSH_CMD_RE = /\bgit\s+(?:-[^\n|;&]*\s+)?push\b/i;

const GIT_BRANCH_SWITCH_CMD_RE =
  /\bgit\s+(?:-[a-zA-Z-]+\s+)*(?:switch|checkout)(?:\s+(?:-[cCbB]|--create|--detach|--orphan))?\s+([A-Za-z0-9._/-]+)/i;

const MEDIA_CONTROL_CMD_RE = new RegExp(
  String.raw`\b(?:playerctl\s+(?:-\S+\s+)*(?:play-pause|play|pause|stop|next|previous)|mpc\s+(?:play|pause|toggle|stop|next|prev)|(?:pkill|killall)\s+(?:-\S+\s+)*(?:${PLAYERS})|mpris\.MediaPlayer2\.Player\.(?:Next|Previous|Play|Pause|PlayPause|Stop)|osascript\b[^\n]*(?:Music|Spotify|iTunes)[^\n]*(?:playpause|play|pause|stop|next\s+track|previous\s+track))\b`,
  "i",
);

const AUDIO_VOLUME_CMD_RE =
  /\b(?:pactl\s+set-sink-(?:volume|mute)|wpctl\s+set-(?:volume|mute)|amixer\b[^\n]*\b(?:set|sset|toggle|mute|unmute)\b|pamixer\b[^\n]*(?:--set-volume|--increase|--decrease|-t|--toggle-mute|-m|--mute|-u|--unmute)|osascript\b[^\n]*set\s+volume)\b/i;

const DND_TOGGLE_CMD_RE =
  /\b(?:dunstctl\s+set-paused|makoctl\s+mode|xfconf-query\b[^\n]*do-not-disturb|gsettings\b[^\n]*show-banners|defaults\s+write\b[^\n]*doNotDisturb|kde-inhibit\b[^\n]*--notifications)\b/i;

const SYSTEM_SETTING_CMD_RE =
  /\b(?:nmcli\s+(?:-\S+\s+)*(?:r(?:adio)?|n(?:etworking)?|c(?:on(?:nection)?)?|d(?:ev(?:ice)?)?)\s+(?:\w+\s+)?(?:on|off|up|down|connect|disconnect|modify)|rfkill\s+(?:block|unblock|toggle)|bluetoothctl\s+(?:-\S+\s+)*(?:power|connect|disconnect|pair|remove|trust|discoverable)|gsettings\s+(?:set|reset)|dconf\s+(?:write|reset|load)|kwriteconfig[56]?|plasma-apply-\w+|lookandfeeltool|xfconf-query\b[^\n]*\s(?:-s|--set|-T|--toggle)|brightnessctl\s+(?:-\S+\s+)*(?:s|set)|blueutil\s+(?:-p|--power|--connect|--disconnect)|networksetup\s+-set\w*|defaults\s+(?:write|delete)|(?:timedatectl|localectl|hostnamectl)\s+set-[\w-]+|powerprofilesctl\s+set|xrandr\b[^\n]*--(?:output|brightness)|ip\s+link\s+set\s+\S+(?:\s+\w+)*\s+(?:up|down)|osascript\b[^\n]*dark\s+mode|reg(?:\.exe)?\s+(?:add|delete)|Set-ItemProperty)(?=\s|["']|$)/i;

const DND_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:dnd|do_not_disturb|focus_mode|quiet_hours)(?:$|[_.:-])/i;

const SYSTEM_SETTING_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:settings|system_setting|system_settings|dark_mode|light_mode|night_light|bluetooth|wifi|airplane_mode|display_settings)(?:$|[_.:-])/i;

const SOUND_AUDIO_VOLUME_ACTIONS = new Set([
  "set_volume",
  "volume",
  "mute",
  "unmute",
  "toggle_mute",
]);

const SOUND_MEDIA_CONTROL_ACTIONS = new Set([
  "play",
  "pause",
  "play_pause",
  "stop",
  "next",
  "previous",
  "prev",
  "skip",
]);

const REMINDER_CANCEL_ACTIONS = new Set([
  "cancel",
  "delete",
  "remove",
  "clear",
  "dismiss",
  "complete",
]);

const CALENDAR_REMOVE_TOOL_NAME_RE = /(?:^|[_.:-])(?:delete|remove|cancel)(?:$|[_.:-])/i;

const CALENDAR_ADD_TOOL_NAME_RE = /(?:^|[_.:-])(?:add|create|insert|new|book|schedule)(?:$|[_.:-])/i;

/** `mcp:<server>.<tool>`, `plugin:…`: a plugin's name carries where it comes from, her own does not. */
const PLUGIN_TOOL_NAME_RE = /[.:/]|__/;

function text(input: Record<string, unknown> | null, key: string): string {
  const value = input?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/** The fields of `missions` that change something; without one it only lists them. */
const MISSION_CHANGE_KEYS = ["stop", "resume", "pin", "unpin", "note"] as const;

function names(input: Record<string, unknown> | null, key: string): boolean {
  return input?.[key] === true || text(input, key) !== "";
}

/** `reminders` says what to do by the field that is filled in; with none it only lists them. */
function remindersEffect(
  input: Record<string, unknown> | null,
  action: string,
): "read_only" | "reminder_cancel" | "reminder_create" {
  if (names(input, "cancel") || REMINDER_CANCEL_ACTIONS.has(action)) return "reminder_cancel";
  if (names(input, "move")) return "reminder_create";
  return action === "" || action === "list" ? "read_only" : "reminder_create";
}

const DND_MUTATING_NOTIFICATION_ACTIONS = new Set([
  "dnd",
  "do_not_disturb",
  "mute",
  "unmute",
  "pause",
  "resume",
  "enable",
  "disable",
  "on",
  "off",
  "toggle",
  "set",
]);

/** `git worktree add [-b new] <folder> [branch]`: that branch is checked out in the folder. */
const GIT_WORKTREE_ADD_CMD_RE = /\bgit\s+(?:-\S+\s+)*worktree\s+add\s+([^\n;|&]+)/i;

function extractWorktreeBranch(cmd: string): string | null {
  const words = GIT_WORKTREE_ADD_CMD_RE.exec(cmd)?.[1]?.trim().split(/\s+/) ?? [];
  const named = words.findIndex((word) => word === "-b" || word === "-B");
  if (named >= 0) return words[named + 1] ? normalizeTargetToken(words[named + 1] ?? "") : null;
  const [folder, branch] = words.filter((word) => !word.startsWith("-"));
  // Without a branch, git makes one named after the folder.
  const checkedOut = branch ?? folder?.split("/").filter(Boolean).at(-1);
  return checkedOut ? normalizeTargetToken(checkedOut) : null;
}

function extractGitBranchSwitchTarget(cmd: string): string | null {
  const worktreeBranch = extractWorktreeBranch(cmd);
  if (worktreeBranch) return worktreeBranch;
  const m = GIT_BRANCH_SWITCH_CMD_RE.exec(cmd);
  if (!m?.[1]) return null;
  const candidate = m[1].trim();
  if (!candidate || candidate === "--" || candidate.startsWith("-")) return null;
  // Exclude file checkout forms such as `git checkout -- file.ts` or `git checkout HEAD -- file.ts`.
  const afterCmd = cmd.slice(m.index);
  if (/\bgit\s+(?:-[a-zA-Z-]+\s+)*checkout\s+--\s+/i.test(afterCmd)) return null;
  if (/\bgit\s+(?:-[a-zA-Z-]+\s+)*checkout\s+[^\s|;&]+\s+--\s+/i.test(afterCmd)) return null;
  return normalizeTargetToken(candidate);
}

const PACKAGE_INSTALL_CMD_RE =
  /\b(?:npm\s+(?:i|install|ci)|pnpm\s+(?:i|install|add)|yarn\s+(?:install|add)|bun\s+(?:i|install|add)|pip3?\s+install|uv\s+(?:pip\s+install|add)|cargo\s+(?:install|add)|apt(?:-get)?\s+install|brew\s+install|dnf\s+install|pacman\s+-S|choco\s+install|winget\s+install|make\s+(?:-\S+\s+)*install)\b/i;

const PACKAGE_UNINSTALL_CMD_RE =
  /\b(?:npm\s+(?:uninstall|remove|rm)|pnpm\s+(?:remove|uninstall)|yarn\s+remove|bun\s+remove|pip3?\s+uninstall|cargo\s+uninstall|apt(?:-get)?\s+(?:remove|purge)|brew\s+uninstall|dnf\s+remove|pacman\s+-R|choco\s+uninstall|winget\s+uninstall)\b/i;

const PUBLISH_RELEASE_CMD_RE =
  /\b(?:npm\s+publish|pnpm\s+publish|yarn\s+publish|cargo\s+publish|twine\s+upload|gh\s+release\s+create|docker\s+push|podman\s+push)\b/i;

const FORM_SUBMIT_CMD_RE =
  /\b(?:gh\s+(?:pr\s+(?:create|merge|close|approve)|issue\s+(?:create|close)))\b/i;

const BACKUP_SYNC_CMD_RE =
  /\b(?:rsync|scp|rclone|tar\s+[^\n]*-[a-zA-Z]*c|pg_dump|mysqldump|aws\s+s3\s+(?:cp|sync)|gsutil\s+(?:cp|rsync)|wget|curl)\b/i;

const ACCESS_CHANGE_CMD_RE =
  /\b(?:chmod|chown|setfacl|usermod|passwd|gh\s+auth|ssh-keygen|revoke)\b/i;

const CACHE_CLEAR_CMD_RE =
  /\b(?:redis-cli\s+flush(?:all|db)|npm\s+cache\s+clean|pnpm\s+store\s+prune|cargo\s+clean|systemd-resolve\s+--flush-caches|resolvectl\s+flush-caches)\b/i;

const SEND_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:send|deliver|dispatch|email|mail|post)(?:$|[_.:-])/i;

/** `phone` names the phone it reached: "Sent 2 characters to Pixel 8." */
const PHONE_IN_ANSWER_RE =
  /^(?:Sent .+ to ([^\n]+?)(?::\s|\.(?:\s|$)|$)|Shown on ([^\n]+?): |([^\n]+?) is ringing now\b)/;

const FORM_SUBMIT_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:submit|submit_form|file_ticket|create_issue|close_issue|merge_pr|merge_pull_request|approve_pr|create_pr)(?:$|[_.:-])/i;

const CALENDAR_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:calendar|caldav|schedule|meeting|appointment|event)(?:$|[_.:-])/i;

const BACKUP_SYNC_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:backup|archive|upload|download|sync|transfer|profile_backup)(?:$|[_.:-])/i;

const ACCESS_CHANGE_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:grant|revoke|rotate|lock_screen|permissions|access|token_revoke)(?:$|[_.:-])/i;

const CACHE_CLEAR_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:clear_cache|flush_cache|wipe_cache|clear_history|clear_clipboard)(?:$|[_.:-])/i;

const PACKAGE_UNINSTALL_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:uninstall|remove_package|package_uninstall)(?:$|[_.:-])/i;

const DEPLOY_TOOL_NAME_RE = /(?:^|[_.:-])(?:deploy|publish|release)(?:$|[_.:-])/i;

const GIT_COMMIT_TOOL_NAME_RE = /(?:^|[_.:-])(?:git_commit|commit)(?:$|[_.:-])/i;

const GIT_PUSH_TOOL_NAME_RE = /(?:^|[_.:-])(?:git_push|push)(?:$|[_.:-])/i;

const PACKAGE_INSTALL_TOOL_NAME_RE = /(?:^|[_.:-])(?:install|install_package|package_install)(?:$|[_.:-])/i;

const DRAFT_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:draft|create_draft|save_draft|compose|prepare|stage|queue_message|plan_mission)(?:$|[_.:-])/i;

const FILE_WRITE_TOOL_NAME_RE =
  /(?:^|[.:])(?:write_file|edit_file|save_file|create_file|patch_file|update_file|append_file|write|edit|save|create|patch)(?:_?file)?$/i;

/** `mcp:files.move`, `mcp:drive.copy_file`: a plugin for files whose name says how it changes them. */
const FILE_PLUGIN_CHANGE_RE =
  /(?:^|[_.:/-])(?:files?|filesystem|fs)[_.:/-](?:\w+[_-])?(?:move|rename|copy|duplicate|append|mkdir)|[_.:/-](?:move|rename|copy|duplicate)_?files?$/i;

const FILE_DELETE_TOOL_NAME_RE =
  /(?:^|[.:])(?:delete_file|remove_file|unlink_file|rm_file|tidy_storage|batch_organize)$/i;

const FILE_READ_TOOL_NAME_RE = /(?:^|[.:])read_file$/i;

/** `mail.search`, `mcp:repo.list_issues`, `docs__getPage`, `calendar_read`: named for looking. */
const READ_ONLY_MCP_TOOL_RE =
  /(?:^|[.:/]|__)(?:list|get|read|search|find|fetch|query|inspect|describe|show|lookup|stat|count|view|status|check_status)(?:[_-]|[A-Z]|$)|[a-z0-9]_(?:read|list|search|status|info)$/;

export function extractReceiptCounts(
  lowerTool: string,
  parsedInput: Record<string, unknown> | null,
  rawInput: string,
  result: string,
  kinds: ReadonlySet<ReceiptActionKind>,
): ReceiptCounts | undefined {
  const counts: ReceiptCounts = {};

  if (kinds.has("test_run")) {
    const testFilesMatch = /\bTest\s+Files\s+(?:\d+\s+failed\s*\|\s*)?(\d+)\s+passed\b/i.exec(result);
    if (testFilesMatch?.[1]) {
      counts.testFilesPassed = Number.parseInt(testFilesMatch[1], 10);
    }
    const testsLineMatch =
      /(?:^|\n)\s*Tests\s*:?\s*(?:\d+\s+failed\s*(?:\||,)\s*)?(\d+)\s+passed\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b/i.exec(result) ??
      /\bpassed\s*[:=]\s*(\d+)\b/i.exec(result) ??
      /\b(\d+)\s+passing\b/i.exec(result);
    if (testsLineMatch?.[1]) {
      counts.testsPassed = Number.parseInt(testsLineMatch[1], 10);
    } else {
      // Fallback: match `<N> passed` NOT preceded by `Test Files`.
      const strippedTestFiles = result.replace(/\bTest\s+Files[^\n]*/gi, "");
      const barePassed = /\b(\d+)\s+passed\b/i.exec(strippedTestFiles);
      if (barePassed?.[1]) {
        counts.testsPassed = Number.parseInt(barePassed[1], 10);
      }
    }
    const strippedFailFiles = result.replace(/\bTest\s+Files[^\n]*/gi, "");
    const failedMatch =
      /\b(\d+)\s+(?:unit\s+|integration\s+|e2e\s+)?(?:tests?\s+)?failed\b/i.exec(strippedFailFiles) ??
      /\bfailed\s*[:=]\s*(\d+)\b/i.exec(strippedFailFiles) ??
      /\b(\d+)\s+failing\b/i.exec(strippedFailFiles) ??
      /\b(\d+)\s+(?:test\s+)?failures?\b/i.exec(strippedFailFiles);
    if (failedMatch?.[1]) {
      counts.testsFailed = Number.parseInt(failedMatch[1], 10);
    } else if (
      typeof counts.testsPassed === "number" &&
      counts.testsPassed > 0 &&
      /^exit\s+code\s+0\b/im.test(result)
    ) {
      counts.testsFailed = 0;
    }
    const explicitRunMatch =
      /\b(?:ran|executed)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b/i.exec(result) ??
      /\b(\d+)\s+total\b/i.exec(strippedFailFiles) ??
      /(?:^|\n)\s*Tests\s*:?[^\n]*\((\d+)\)\s*$/im.exec(result);
    if (explicitRunMatch?.[1]) {
      counts.testsRun = Number.parseInt(explicitRunMatch[1], 10);
    } else if (typeof counts.testsPassed === "number" && typeof counts.testsFailed === "number") {
      counts.testsRun = counts.testsPassed + counts.testsFailed;
    } else if (typeof counts.testsPassed === "number") {
      counts.testsRun = counts.testsPassed;
    } else if (typeof counts.testsFailed === "number") {
      counts.testsRun = counts.testsFailed;
    }
  }

  if (kinds.has("file_delete")) {
    const delResMatch =
      /\b(?:deleted|removed|erased|unlinked)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:deleted|removed|erased|unlinked)\b/i.exec(result);
    if (delResMatch?.[1]) {
      counts.filesDeleted = Number.parseInt(delResMatch[1], 10);
    } else {
      const verboseRemoved = result.match(/^removed\s+['"`]/gim);
      if (verboseRemoved && verboseRemoved.length > 0) {
        counts.filesDeleted = verboseRemoved.length;
      } else if (
        FILE_DELETE_TOOL_NAME_RE.test(lowerTool) &&
        lowerTool !== "batch_organize" &&
        lowerTool !== "tidy_storage"
      ) {
        counts.filesDeleted = 1;
      } else if (lowerTool === "run_command" || lowerTool === "remote") {
        const cmd = typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : rawInput;
        const rmMatch = /^\s*(?:rm|unlink)\s+([^\n|;&]+)$/.exec(cmd.trim());
        if (rmMatch?.[1] && !/-[a-zA-Z]*[rR]/.test(rmMatch[1]) && !/[*?[\]]/.test(rmMatch[1])) {
          const args = rmMatch[1]
            .trim()
            .split(/\s+/)
            .filter((tok) => tok.length > 0 && !tok.startsWith("-"));
          if (args.length > 0) counts.filesDeleted = args.length;
        }
      }
    }
  }

  if (kinds.has("file_write")) {
    const createResMatch =
      /\bcreated\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?created\b/i.exec(result);
    const writeResMatch =
      /\b(?:wrote|written|saved|updated|modified)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:wrote|written|saved|updated|modified)\b/i.exec(
        result,
      );
    if (createResMatch?.[1]) {
      const n = Number.parseInt(createResMatch[1], 10);
      counts.filesCreated = n;
      counts.filesWritten = n;
    } else if (writeResMatch?.[1]) {
      counts.filesWritten = Number.parseInt(writeResMatch[1], 10);
    } else if (FILE_WRITE_TOOL_NAME_RE.test(lowerTool)) {
      counts.filesWritten = 1;
      counts.filesCreated = 1;
    }
  }

  if (kinds.has("file_read")) {
    const readResMatch =
      /\b(?:read|checked|inspected|scanned)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:read|checked|inspected|scanned)\b/i.exec(
        result,
      );
    if (readResMatch?.[1]) {
      counts.filesRead = Number.parseInt(readResMatch[1], 10);
    } else if (FILE_READ_TOOL_NAME_RE.test(lowerTool)) {
      counts.filesRead = 1;
    }
  }

  return Object.keys(counts).length > 0 ? counts : undefined;
}

function parseCallInput(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return fieldsBeforeTheCut(raw);
  }
}

/** The plain fields a long input still shows: a trace keeps only its first characters. */
function fieldsBeforeTheCut(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith("{")) return null;
  const fields: Record<string, unknown> = {};
  const field = /[{,]\s*"(\w+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)(?:"|$)|(-?\d[\d.]*|true|false|null)(?=\s*[,}]))/sy;
  for (let found = field.exec(raw); found; found = field.exec(raw)) {
    const [, key = "", quoted, plain = ""] = found;
    fields[key] =
      quoted === undefined ? plainValue(plain) : quoted.replace(/\\(n|["\\/])/g, (_, char: string) => (char === "n" ? "\n" : char));
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

function plainValue(written: string): boolean | number | null {
  return written === "null" ? null : written === "true" || written === "false" ? written === "true" : Number(written);
}

/** `2>&1` and `> /dev/null` write no file. */
const WRITES_NOWHERE_RE = /(?:\d|&)?>>?\s*(?:&\d|\/dev\/null\b|nul\b)/gi;

/** What the words of a command say it does. Empty when they say nothing the check knows. */
function commandKinds(cmd: string): Set<ReceiptActionKind> {
  const kinds = new Set<ReceiptActionKind>();
  if (TEST_CMD_RE.test(cmd)) kinds.add("test_run");
  if (BUILD_CMD_RE.test(cmd)) kinds.add("build_run");
  for (const sc of extractServiceCommandsFromShell(cmd)) kinds.add(sc.kind);
  if (FILE_WRITE_CMD_RE.test(cmd.replace(WRITES_NOWHERE_RE, " "))) kinds.add("file_write");
  if (FILE_DELETE_CMD_RE.test(cmd)) kinds.add("file_delete");
  if (DEPLOY_CMD_RE.test(cmd)) kinds.add("deploy");
  if (PUBLISH_RELEASE_CMD_RE.test(cmd)) kinds.add("publish_release");
  if (GIT_COMMIT_CMD_RE.test(cmd)) kinds.add("git_commit");
  if (GIT_PUSH_CMD_RE.test(cmd)) kinds.add("git_push");
  if (extractGitBranchSwitchTarget(cmd)) kinds.add("git_branch_switch");
  if (MEDIA_CONTROL_CMD_RE.test(cmd)) kinds.add("media_control");
  if (AUDIO_VOLUME_CMD_RE.test(cmd)) kinds.add("audio_volume");
  if (SYSTEM_SETTING_CMD_RE.test(cmd)) kinds.add("system_setting");
  if (DND_TOGGLE_CMD_RE.test(cmd)) {
    kinds.add("dnd_toggle");
    kinds.add("system_setting");
  }
  if (PACKAGE_INSTALL_CMD_RE.test(cmd)) kinds.add("package_install");
  if (PACKAGE_UNINSTALL_CMD_RE.test(cmd)) kinds.add("package_uninstall");
  if (FORM_SUBMIT_CMD_RE.test(cmd)) kinds.add("form_submit");
  if (BACKUP_SYNC_CMD_RE.test(cmd)) kinds.add("backup_sync");
  if (ACCESS_CHANGE_CMD_RE.test(cmd)) kinds.add("access_change");
  if (CACHE_CLEAR_CMD_RE.test(cmd)) kinds.add("cache_clear");
  if (/\b(?:send|curl\s+-X\s+POST|Notifications\.Notify)\b/i.test(cmd)) kinds.add("message_send");
  return kinds;
}

/** Where one simple command ends and the next begins, outside quotes. */
const COMMAND_PARTS_RE = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|&>>?|>&|<&|[^;|&\n"'\\]|["'\\])+/g;

/** Where the output goes. It says nothing about what the command itself does. */
const REDIRECTION_RE = /(?:\d|&)?>>?\s*(?:&\d|[^\s;|&<>]+)|<\s*[^\s;|&<>]+/g;

/** A request that carries something: what it does is up to whoever answers it. */
const CURL_SENDS_RE =
  /\bcurl\b[^\n]*\s(?:-X\s*(?!GET\b|HEAD\b)\w|--request[\s=](?!GET\b|HEAD\b)|-[a-zA-Z]*[dFT]\b|--(?:data|form|json|upload)\b)/;

/** `bash -c "…"`, `powershell -Command "…"`: the script inside is what runs. */
const SCRIPT_INSIDE_RE =
  /^(?:(?:ba|z|da|fi)?sh\s+-\w*c|(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+(?:\w+\s+)?)*?-c(?:ommand)?|cmd(?:\.exe)?\s+\/c)\s+(["']?)([\s\S]+)\1$/i;

/** `$(…)` and backticks run a command of their own. */
const COMMAND_INSIDE_RE = /\$\(([^()]+)\)|`([^`]+)`/g;

/**
 * The effects of a shell command, with `unknown` as soon as one part of it neither only looks
 * nor names something above: `./sync-notes.sh` may have done anything.
 */
function commandEffects(cmd: string, windows?: boolean): Set<ReceiptActionKind> {
  const kinds = commandKinds(cmd);
  if (CURL_SENDS_RE.test(cmd) || hasUnreadPart(cmd, windows)) kinds.add("unknown");
  return kinds;
}

function hasUnreadPart(cmd: string, windows?: boolean): boolean {
  const inside = [...cmd.matchAll(COMMAND_INSIDE_RE)].map((found) => found[1] ?? found[2] ?? "");
  const parts = cmd.replace(COMMAND_INSIDE_RE, "x").match(COMMAND_PARTS_RE) ?? [];
  return [...parts, ...inside].some((part) => {
    const alone = fromTheProgram(part.replace(REDIRECTION_RE, " "));
    if (alone === "" || /^\w+=\S*$/.test(alone)) return false;
    const script = SCRIPT_INSIDE_RE.exec(alone)?.[2];
    if (script !== undefined) return hasUnreadPart(script, windows);
    return commandKinds(alone).size === 0 && !onlyLooks(alone, windows);
  });
}

/** Keys that only move about. An arrow is none of them: it also turns a volume up or skips ahead. */
const MOVES_ABOUT_RE = /^(?:shift\s*\+\s*)?(?:tab|page[\s_-]*(?:up|down)|pg(?:up|dn)|home|end)$/i;

/** How the tests of a command, whatever it is called, say how they went. */
const TELLS_OF_TESTS_RE = /\b(?:\d+\s+(?:tests?|specs?|examples?)|passed|passing)\b/i;

/** What the words of a call whose effect cannot be read say it was about. */
function kindsNamedByCall(
  tool: string,
  input: Record<string, unknown> | null,
  rawInput: string,
  result: string,
): ReceiptActionKind[] {
  if (tool === "run_command" || tool === "remote") {
    // What a script printed may mention anything; only for a test run is it the thing itself.
    const kinds = kindsNamedIn(readable(text(input, "command") || rawInput));
    return TELLS_OF_TESTS_RE.test(result) && !kinds.includes("test_run") ? [...kinds, "test_run"] : kinds;
  }
  if (tool === "operate") {
    // The answer names the button and the window, and then what to do next.
    const said = result.replace(/\s*Check what changed before the next step\.[\s\S]*$/, "");
    return kindsNamedIn(`${rawInput} ${said}`, { button: `${text(input, "name")} ${text(input, "keys")}` });
  }
  return kindsNamedIn(`${tool} ${rawInput} ${result.slice(0, 400)}`);
}

export function classifyReceiptEvidence(
  tool: string,
  parsedInput: Record<string, unknown> | null,
  rawInput: string,
  result: string,
): {
  actionKinds: ReceiptActionKind[];
  targets: string[];
  filePaths: string[];
  serviceTargets: string[];
  recipients: string[];
  counts?: ReceiptCounts;
  isSendTool: boolean;
  namedKinds: ReceiptActionKind[];
} {
  const kinds = new Set<ReceiptActionKind>();
  const targets = new Set<string>();
  const filePaths = new Set<string>();
  const serviceTargets = new Set<string>();
  const recipients = new Set<string>();
  const lowerTool = tool.toLowerCase();
  const actionArg =
    typeof parsedInput?.["action"] === "string" ? parsedInput["action"].trim().toLowerCase() : "";

  for (const key of ["path", "file", "filePath", "filename", "dest", "destination", "target"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      addPathTargets(targets, filePaths, val);
    }
  }
  for (const key of ["to", "recipient", "recipients", "cc", "bcc", "email", "contact", "channel", "handle", "user"]) {
    const val = parsedInput?.[key];
    if (val !== undefined) {
      addRecipientTokens(recipients, val);
      if (typeof val === "string" && val.trim()) {
        targets.add(normalizeTargetToken(val).slice(0, 120));
      }
    }
  }
  for (const key of ["machine", "service", "name", "id", "query", "text", "title", "entry", "branch", "ref"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      const norm = normalizeTargetToken(val).slice(0, 120);
      targets.add(norm);
      if (key === "service") serviceTargets.add(norm);
    }
  }
  for (const extracted of extractRawFileTargetsFromText(result)) {
    addPathTargets(targets, filePaths, extracted);
  }

  if (lowerTool === "clipboard") targets.add("clipboard");

  let isSendTool = false;

  if (lowerTool === "run_command" || lowerTool === "remote") {
    const isRemoteReadFile = lowerTool === "remote" && actionArg === "read_file";
    const isRemoteReadOnly =
      lowerTool === "remote" &&
      (actionArg === "list" || actionArg === "read_file" || actionArg === "backups");
    const isRemoteWrite = lowerTool === "remote" && (actionArg === "write_file" || actionArg === "restore");
    if (isRemoteReadOnly) {
      if (isRemoteReadFile) kinds.add("file_read");
      kinds.add("read_only");
    } else if (isRemoteWrite) {
      kinds.add("file_write");
      kinds.add("command");
    } else if (lowerTool === "remote" && (actionArg === "send_file" || actionArg === "fetch_file")) {
      kinds.add("file_write");
      kinds.add("backup_sync");
    } else {
      const cmd = readable(
        typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : rawInput,
      );
      kinds.add("command");
      if (cmd.trim()) {
        targets.add(normalizeTargetToken(cmd).slice(0, 200));
        for (const f of extractRawFileTargetsFromText(cmd)) {
          addPathTargets(targets, filePaths, f);
        }
      }
      for (const sc of extractServiceCommandsFromShell(cmd)) {
        if (sc.service) {
          serviceTargets.add(sc.service);
          targets.add(sc.service);
        }
      }
      const switchedBranch = extractGitBranchSwitchTarget(cmd);
      if (switchedBranch) targets.add(switchedBranch);
      // Another machine is reached over SSH, whatever system this one runs.
      for (const kind of commandEffects(cmd, lowerTool === "remote" ? false : undefined)) kinds.add(kind);
    }
  } else if (FILE_READ_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("file_read");
    kinds.add("read_only");
  } else if (lowerTool === "sound") {
    // Classify strictly by `actionArg` — NEVER infer `audio_volume` from extraneous `level` args!
    if (actionArg === "get_volume" || actionArg === "now_playing") {
      kinds.add("read_only");
    } else if (SOUND_AUDIO_VOLUME_ACTIONS.has(actionArg)) {
      kinds.add("audio_volume");
    } else if (SOUND_MEDIA_CONTROL_ACTIONS.has(actionArg)) {
      kinds.add("media_control");
    } else {
      kinds.add("unknown");
    }
  } else if (lowerTool === "notifications" && DND_MUTATING_NOTIFICATION_ACTIONS.has(actionArg)) {
    kinds.add("dnd_toggle");
    kinds.add("system_setting");
  } else if (DND_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("dnd_toggle");
    kinds.add("system_setting");
  } else if (SYSTEM_SETTING_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("system_setting");
  } else if (READ_ONLY_TOOLS.has(lowerTool) || READ_ONLY_MCP_TOOL_RE.test(lowerTool) || READ_ONLY_MCP_TOOL_RE.test(tool)) {
    kinds.add("read_only");
  } else if (
    (lowerTool === "agenda" && (actionArg === "" || actionArg === "list")) ||
    (lowerTool === "reminders" && remindersEffect(parsedInput, actionArg) === "read_only") ||
    (lowerTool === "missions" && !MISSION_CHANGE_KEYS.some((key) => names(parsedInput, key))) ||
    (lowerTool === "phone" && actionArg === "list") ||
    (lowerTool === "windows" && actionArg === "list") ||
    (lowerTool === "operate" &&
      (actionArg === "controls" ||
        actionArg === "scroll" ||
        (actionArg === "key" && MOVES_ABOUT_RE.test(text(parsedInput, "keys"))))) ||
    (lowerTool === "clipboard" && actionArg === "read")
  ) {
    kinds.add("read_only");
  } else if (lowerTool === "missions") {
    kinds.add("other");
    if (names(parsedInput, "note")) kinds.add("note_save");
    if (names(parsedInput, "stop")) kinds.add("service_stop");
    if (names(parsedInput, "resume")) kinds.add("service_start");
  } else if (lowerTool === "start_mission" || lowerTool === "plan_mission" || lowerTool === "research") {
    kinds.add("other").add("service_start");
  } else if (FILE_WRITE_TOOL_NAME_RE.test(lowerTool) || FILE_PLUGIN_CHANGE_RE.test(lowerTool)) {
    kinds.add("file_write");
  } else if (FILE_DELETE_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("file_delete");
    if (lowerTool === "batch_organize" || lowerTool === "tidy_storage") {
      kinds.add("file_write");
    }
  } else if (
    lowerTool === "set_reminder" ||
    lowerTool === "reminders" ||
    lowerTool === "agenda" ||
    lowerTool === "keep_watch" ||
    lowerTool === "watch_build" ||
    CALENDAR_TOOL_NAME_RE.test(lowerTool)
  ) {
    // `reminder_cancel` is anything taken off her reminders or a calendar, so that taking a thing
    // off never backs a claim that one was put on, nor the other way round.
    if (
      REMINDER_CANCEL_ACTIONS.has(actionArg) ||
      (lowerTool === "reminders" && remindersEffect(parsedInput, actionArg) === "reminder_cancel") ||
      CALENDAR_REMOVE_TOOL_NAME_RE.test(lowerTool)
    ) {
      kinds.add("reminder_cancel");
    } else {
      kinds.add("reminder_create");
      // It reminds her to tell of something, and is no reminder in the list.
      if (lowerTool === "keep_watch" || lowerTool === "watch_build") kinds.add("other");
      if (lowerTool === "agenda" || lowerTool === "reminders") kinds.add("calendar_write");
      if (CALENDAR_TOOL_NAME_RE.test(lowerTool)) {
        kinds.add("calendar_write");
        // `calendar.update_event` may as well have cancelled it.
        if (!CALENDAR_ADD_TOOL_NAME_RE.test(`${lowerTool}.${actionArg}`)) kinds.add("unknown");
      }
    }
  } else if (lowerTool === "remember" || lowerTool === "deck_log" || lowerTool === "save_task") {
    kinds.add("note_save");
  } else if (lowerTool === "forget") {
    kinds.add("note_delete");
  } else if (lowerTool === "spawn_isolated_worker") {
    kinds.add("command");
    kinds.add("file_write");
    kinds.add("test_run");
    kinds.add("build_run");
  } else if (DRAFT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("other");
  } else if (DEPLOY_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("deploy");
    kinds.add("publish_release");
    kinds.add("command");
  } else if (GIT_COMMIT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("git_commit");
  } else if (GIT_PUSH_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("git_push");
    // GitHub's `push_files` writes the files and commits them in the same call.
    if (/push_files$/.test(lowerTool)) kinds.add("git_commit").add("file_write");
  } else if (PACKAGE_INSTALL_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("package_install");
  } else if (PACKAGE_UNINSTALL_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("package_uninstall");
  } else if (FORM_SUBMIT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("form_submit");
  } else if (BACKUP_SYNC_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("backup_sync");
  } else if (ACCESS_CHANGE_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("access_change");
  } else if (CACHE_CLEAR_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("cache_clear");
  } else if (lowerTool === "phone" || SEND_TOOL_NAME_RE.test(lowerTool)) {
    isSendTool = true;
    kinds.add("message_send");
    if (lowerTool === "phone") {
      recipients.add("phone");
      addRecipientTokens(recipients, parsedInput?.["phone"]);
      addRecipientTokens(recipients, PHONE_IN_ANSWER_RE.exec(result)?.slice(1).find(Boolean));
      if (actionArg === "send_file") kinds.add("backup_sync");
    }
    extractReceiptRecipientsFromResult(result, recipients);
  } else if (/(?:test|spec)/i.test(lowerTool)) {
    kinds.add("test_run");
  } else if (/(?:build|compile)/i.test(lowerTool)) {
    kinds.add("build_run");
  } else if (/(?:^|[_.:-])(?:stop_service|service_stop|stop_daemon|stop_server|stop_container|kill_service)/i.test(lowerTool)) {
    kinds.add("service_stop");
  } else if (/(?:^|[_.:-])(?:start_service|service_start|start_daemon|start_server|start_container)/i.test(lowerTool)) {
    kinds.add("service_start");
  } else if (/(?:^|[_.:-])(?:reload_service|service_reload|reload_daemon|reload_server)/i.test(lowerTool)) {
    kinds.add("service_reload");
  } else if (/(?:service|daemon|container)/i.test(lowerTool) && /^(?:start|stop|kill|reload|restart)$/.test(actionArg)) {
    kinds.add(mapServiceVerbToKind(actionArg));
  } else if (/restart/i.test(lowerTool)) {
    kinds.add("service_restart");
  } else {
    // A click or a key press may do anything, and so may a plugin whose name says nothing known.
    // What her own tools do is known, also where no kind names it.
    kinds.add(lowerTool === "operate" || PLUGIN_TOOL_NAME_RE.test(lowerTool) ? "unknown" : "other");
  }

  const counts = extractReceiptCounts(lowerTool, parsedInput, rawInput, result, kinds);

  return {
    actionKinds: [...kinds],
    targets: [...targets],
    filePaths: [...filePaths],
    serviceTargets: [...serviceTargets],
    recipients: [...recipients],
    ...(counts ? { counts } : {}),
    isSendTool,
    namedKinds:
      kinds.has("unknown") || lowerTool === "run_command" || lowerTool === "remote"
        ? kindsNamedByCall(lowerTool, parsedInput, rawInput, result)
        : [],
  };
}

/** A program that looked and answers "no" or "stopped" ends with one of these codes. */
const ANSWERED_WITH_A_CODE_RE = /^Exit code (\d+) \(failed\)[^\n]*\n\s*(?=\S)/;
const FOUND_NOTHING_RE = /^(?:\(no output\)\s*$|(?:there (?:is|are) )?(?:no|none|nothing)\b)/i;

/**
 * What a call that only looked has shown, undefined for one that changes things or got no answer.
 * `systemctl status` ends with 3 when the service is stopped, and that is its answer. 126 and up
 * mean that the program never ran, or was ended.
 */
function whatALookShowed(
  call: TracedCall,
  kinds: readonly ReceiptActionKind[],
  verified: boolean,
): VerifiedToolReceipt["looked"] {
  if (call.outcome === "declined" || call.outcome === "refused") return undefined;
  const onlyLooked = kinds.every((kind) => kind === "read_only" || kind === "file_read" || kind === "command");
  // A test run changes nothing either, and its answer says how it went.
  if (!onlyLooked && !kinds.every((kind) => kind === "command" || kind === "test_run")) return undefined;
  const code = ANSWERED_WITH_A_CODE_RE.exec(call.result);
  if (!verified && !(code && Number(code[1]) < 126)) return undefined;
  const answer = call.result.replace(/^Exit code \d+ \([a-z]+\)[^\n]*\n?/, "").trim();
  return { found: answer !== "" && !FOUND_NOTHING_RE.test(answer), ...eventsToldIn(answer) };
}

/**
 * A command without what misleads the patterns: rows of spaces, which only slow them down, and the
 * "send" in `dbus-send`, which talks to a program on this computer and to nobody.
 */
function readable(cmd: string): string {
  return cmd.replace(/[^\S\n]{2,}/g, " ").replace(/\bdbus-send\b/g, "dbus");
}

/** Synthesizes cryptographically hashed `VerifiedToolReceipt`s from executed `TracedCall`s. */
export function buildToolReceiptsFromCalls(
  calls: readonly TracedCall[],
  nowIso = new Date().toISOString(),
  options: { dryRun?: boolean } = {},
): VerifiedToolReceipt[] {
  return calls.map((call, idx) => {
    const argsHashSha256 = sha256Hex(call.input || "{}");
    const parsedInput = parseCallInput(call.input || "{}");
    const evidence = classifyReceiptEvidence(call.tool, parsedInput, call.input || "", call.result);
    const assertions: PostConditionAssertion[] = [];
    let postConditionStatus: VerifiedToolReceipt["postConditionStatus"] = "unverified";
    const isDryRun =
      options.dryRun === true ||
      DRY_RUN_OUTPUT_RE.test(call.result) ||
      (call.tool === "operate" && REHEARSED_RE.test(call.result));

    if (call.outcome === "failed" || call.outcome === "declined" || call.outcome === "refused") {
      postConditionStatus = "failed";
      assertions.push({
        check: "tool_outcome",
        passed: false,
        detail: `tool ended with outcome=${call.outcome}`,
      });
    } else if (isDryRun) {
      postConditionStatus = "dry_run";
      assertions.push({
        check: "not_dry_run",
        passed: false,
        detail: "dry-run simulation only; no real state changed",
      });
    } else if (call.tool === "run_command" || call.tool === "remote") {
      const cmd =
        typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : call.input;
      const check = verifyCommandPostCondition(cmd, call.result);
      assertions.push(...check.assertions);
      postConditionStatus = check.passed ? "verified" : "failed";
    } else if (call.outcome === "done") {
      const resultFailed = REPORTED_FAILURE_RE.test(call.result.trim());
      // `phone` never drafts, and its answer quotes the text he wanted sent.
      const draftOnly =
        evidence.isSendTool && call.tool !== "phone" && DRAFT_ONLY_OUTPUT_RE.test(call.result);
      if (resultFailed) {
        assertions.push({
          check: "tool_output_ok",
          passed: false,
          detail: "tool output reported failure",
        });
        postConditionStatus = "failed";
      } else if (draftOnly) {
        assertions.push({
          check: "verified_delivery",
          passed: false,
          detail: "message was drafted/queued only, not verified sent",
        });
        postConditionStatus = "unverified";
      } else {
        assertions.push({
          check: "tool_output_ok",
          passed: true,
          detail: "tool succeeded",
        });
        postConditionStatus = "verified";
      }
    }

    const isCommand = call.tool === "run_command" || call.tool === "remote";
    const meantStates = statesMeantBy(
      call.tool,
      parsedInput,
      isCommand ? readable(text(parsedInput, "command") || call.input) : undefined,
    );
    const looked = whatALookShowed(call, evidence.actionKinds, postConditionStatus === "verified");
    const nothingThere = call.outcome !== "declined" && call.outcome !== "refused" &&
      postConditionStatus === "failed" && NOTHING_TO_ACT_ON_RE.test(call.result.slice(0, 400));

    return finalizeReceipt({
      receiptId: `rcpt_${idx + 1}_${argsHashSha256.slice(0, 8)}`,
      tool: call.tool,
      argsHashSha256,
      callOutcome: call.outcome,
      postConditionStatus,
      assertions,
      stateDiffSummary: `${call.tool}: ${postConditionStatus} (${call.result.slice(0, 120).replace(/\s+/g, " ")})`,
      recordedAtIso: nowIso,
      actionKinds: evidence.actionKinds,
      ...(evidence.targets.length > 0 ? { targets: evidence.targets } : {}),
      ...(evidence.filePaths.length > 0 ? { filePaths: evidence.filePaths } : {}),
      ...(evidence.serviceTargets.length > 0 ? { serviceTargets: evidence.serviceTargets } : {}),
      ...(evidence.recipients.length > 0 ? { recipients: evidence.recipients } : {}),
      ...(evidence.counts ? { counts: evidence.counts } : {}),
      ...(evidence.namedKinds.length > 0 ? { namedKinds: evidence.namedKinds } : {}),
      ...(meantStates.length > 0 ? { meantStates } : {}),
      ...(looked ? { looked } : {}),
      ...(nothingThere ? { nothingThere } : {}),
      ...(isDryRun ? { dryRun: true } : {}),
    });
  });
}
