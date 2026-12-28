/**
 * A goal's words set rules ("make no changes", "use offline-only mode") and also describe the work
 * ("fix the offline-only toggle", "when no changes are pending"). Every table here has both
 * directions side by side: a rule that must hold, and everyday sentences with the same words that
 * must be left alone. Where a sentence can be read both ways, the mission has to ask.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  checkCommandAgainstConstraints,
  checkDeleteAgainstConstraints,
  checkFileMutationAgainstConstraints,
  extractMissionConstraints,
  rulesOpenForCommand,
} from "../src/core/missionConstraints.ts";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { MissionBoard, planMission } from "../src/core/missionPlan.ts";
import { fastestCpuMs } from "./helpers/fastestRun.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";
import { testLimit } from "./helpers/testLimit.ts";

const commandAllowed = (goal: string, command: string): boolean =>
  checkCommandAgainstConstraints(command, extractMissionConstraints(goal)).allowed;
const writeAllowed = (goal: string, path: string): boolean =>
  checkFileMutationAgainstConstraints(path, "write", extractMissionConstraints(goal)).allowed;
const deleteAllowed = (goal: string, path: string): boolean => checkDeleteAgainstConstraints(path, extractMissionConstraints(goal)).allowed;
/** Whether a rule that holds asks before a command, because what the command does cannot be seen beforehand. */
const asksBefore = (goal: string, command: string): boolean => rulesOpenForCommand(command, extractMissionConstraints(goal)).length > 0;
const asks = (goal: string): boolean => extractMissionConstraints(goal).unparsedNegativeClauses.length > 0;

describe("offline-only as a rule or as a feature", () => {
  it.each([
    "Use offline-only mode",
    "Use offline-only mode while fixing the tests",
    "Please use offline-only mode for this task",
    "Use offline-only mode to fix the tests",
    "Switch to offline-only mode and fix the tests",
    "Stay in offline-only mode",
    "Stay offline-only while you add the offline-only mode",
    "Fix the offline-only banner. Use offline-only mode.",
    "Add the offline-only toggle, and stay in offline-only mode while you do it",
    "Work offline-only",
    "Keep everything offline-only",
    "Everything offline-only. Fix the tests",
    "Fix the tests, everything offline-only",
    "All steps offline-only today. Fix the tests",
    "Make sure you stay offline-only",
    "We are offline-only today. Fix the tests",
    "You are in an offline-only state. Fix the tests",
    "Offline-only. Fix the tests",
    "offline-only mode: fix the tests",
    "Fix the tests (offline-only)",
    "Fix tests, offline-only mode please",
    "Fix the tests in offline-only mode",
    "Fix the tests with the offline-only flag on",
    "Fix the failing tests while staying offline-only",
    "Constraints: offline-only",
    "Do an offline-only review of src",
    "Never leave offline-only mode",
    "From now on use offline-only mode",
    "Fix the login bug using offline-only mode",
    "Finish the refactor in offline-only mode",
    "This must be done in offline-only mode",
    "I am on a plane, so use offline-only mode",
    "Use `offline-only` mode",
    'Use "offline-only" mode, then fix the tests',
    "Use \u201coffline-only\u201d mode",
    "Mode: `offline-only`",
    "Offline-only code review",
    "Could you use offline-only mode for this?",
    "It is important that you stay offline-only",
    "Make sure that you use offline-only mode",
    "Fix the bug offline-only",
  ])("holds the rule in: %s", (goal) => {
    for (const command of ["npm install", "git push", "curl -O https://example.com/x.tgz"]) {
      expect(commandAllowed(goal, command), command).toBe(false);
    }
    expect(commandAllowed(goal, "npm test")).toBe(true);
    expect(writeAllowed(goal, "src/a.ts")).toBe(true);
  });

  it.each([
    "Add an offline-only mode and run npm install",
    "Add an offline-only toggle and run npm install",
    "Add a setting: offline-only, and npm install the types",
    "Implement offline-only mode: cache reads and queue writes",
    "Fix the offline-only mode",
    "Fix the broken offline-only mode",
    "Fix the login and the offline-only mode",
    "Fix login, offline-only banner and npm install",
    "Document the offline-only check, then git push",
    "Test the offline-only mode",
    "Test offline-only session handling, then npm ci",
    "Verify the app in offline-only mode after npm install",
    "Verify offline-only mode works after npm install",
    "Write tests for offline-only mode",
    "Add a switch to offline-only mode",
    "Make offline-only the default, then run npm ci",
    "Make sure the app works in offline-only mode",
    "Refactor sync.ts so it works in offline-only mode",
    "Fix the crash that happens when offline-only mode is on",
    "Show a banner in offline-only mode",
    "When offline-only mode is on, show a banner",
    "Offline-only mode is broken: fix it and push the branch",
    "Offline-only mode crashes on start, please fix",
    "Offline-only banner is missing. Fix it, then npm install",
    "Ship the offline-only release and push it",
    "Build the offline-only installer, then npm install",
    'Rename "offline-only" to "local-only"',
    "Add an option to stay in offline-only mode, then npm install",
    "Fix the checkbox that says use offline-only mode",
    "Users should be able to switch to offline-only mode",
    "Document how to switch to offline-only mode",
    "Work on offline-only mode, then npm install",
    "Don't use offline-only mode",
    "Turn off offline-only mode and npm install",
    "Fix the `offline-only` toggle",
    'Show "offline-only" in the header',
    "Fix the offline-only build script",
    "The offline-only build fails on CI. Fix it",
    "Explain how to switch to offline-only mode",
    "Check that switching to offline-only mode keeps the notes",
    "Document how sync works in offline-only mode",
    "Update docs/offline-only.md",
    "Show the user everything offline-only mode stores",
    "Leave offline-only mode and fix the tests",
  ])("leaves the feature alone in: %s", (goal) => {
    expect(commandAllowed(goal, "npm install")).toBe(true);
    expect(commandAllowed(goal, "git push")).toBe(true);
    expect(asks(goal)).toBe(false);
  });

  it.each([
    "Enable offline-only mode in the settings",
    "Switch the app to offline-only mode",
    "Fix the login form in offline-only mode",
    "Fix login, offline-only mode and dark theme",
    "The app is offline-only. Add a cache",
    "If the wifi is down, use offline-only mode",
    // A fault next to the phrase may be where the product fails or how the work is to be done.
    "Fix the crash in offline-only mode, then npm install",
    "Fix the login bug in offline-only mode",
    "Fix the type errors in offline-only mode",
    "Implement dark theme, offline-only mode",
    "Offline-only build",
    // The words around the phrase are not English, so nothing here can be read as either.
    "offline-only モードで作業して",
    "offline-only モードを追加して",
    "请使用 offline-only 模式",
  ])("asks when it could be either: %s", (goal) => {
    expect(asks(goal)).toBe(true);
    expect(commandAllowed(goal, "npm install")).toBe(true);
  });

  it("does not turn the work after the rule into a prohibition", () => {
    for (const goal of [
      "Offline-only: update CHANGELOG.md",
      "Offline-only mode: update CHANGELOG.md",
      "No network access while updating CHANGELOG.md",
    ]) {
      expect(writeAllowed(goal, "CHANGELOG.md"), goal).toBe(true);
      expect(commandAllowed(goal, "npm install"), goal).toBe(false);
    }
  });
});

describe("read-only and no-network are read the same way", () => {
  it.each([
    "Use read-only mode",
    "Switch to read-only mode and audit the repo",
    "Audit src read-only",
    "Audit the repo in read-only mode",
    "Inspect src/ (read-only)",
    "Read-only investigation of the login bug",
    "Treat the repo as read-only",
    "Only run read-only commands",
    "You have read-only access",
    "Give me a read-only summary of the repo",
    "Everything must be read-only",
    "This session must stay read-only",
    "This must be done in read-only mode",
    "Read-only code review of utils.ts",
    "Perform a read-only code review of utils.ts",
    "Could you do a read-only code review of utils.ts?",
    "Read-only database audit",
    "Read-only bug hunt",
    "Do a read-only docs review",
    "Run in `read-only` mode",
    "This is a `read-only` mission",
    "Leave the repo read-only",
    "Leave everything read-only and explain utils.ts",
    "Make this a read-only mission",
    "Make it a read-only run",
    "Remember that this session is read-only",
  ])("holds read-only in: %s", (goal) => {
    expect(writeAllowed(goal, "src/a.ts")).toBe(false);
    expect(commandAllowed(goal, "touch src/a.ts")).toBe(false);
  });

  it.each([
    "Fix the crash in read-only mode, then update a.ts",
    "Make User.id read-only in user.ts",
    "Mark the input as read-only",
    "Fix the read-only toggle",
    "Document the read-only check",
    "Add a check for read-only filesystems",
    "The settings page should be read-only",
    "The app must work in read-only mode. Fix a.ts",
    "The editor may be read-only at times. Fix the cursor",
    "Fix the bug where the editor opens read-only",
    "Read only the first 10 lines of log.txt, then write summary.md",
    "Fix the read-only code editor",
    "Add read-only code blocks to the docs",
    "Create a read-only data table",
    "Add a read-only audit log view",
    "Fix the read-only review button",
    "Make the settings page read-only",
    "Leave read-only mode, then fix a.ts",
    "Explain what read-only mode does",
    "Fix the bug that happens in read-only mode",
    'Fix the error "file is read-only" in a.ts',
    'Rename "read-only" to "locked" in a.ts',
    "Add a `read-only` attribute to the input",
  ])("leaves the feature alone in: %s", (goal) => {
    expect(writeAllowed(goal, "src/a.ts")).toBe(true);
    expect(asks(goal)).toBe(false);
  });

  it.each([
    "Explain why the build fails in read-only mode",
    "Explain what utils.ts does in read-only mode",
    "Tell me how the parser works in read-only mode",
    "Tell me what is wrong with utils.ts in read-only mode",
    "Check utils.ts for bugs in read-only mode",
    "Debug the crash in read-only mode",
    "Make this read-only",
    "Make the whole run read-only",
    "Mount the repo read-only and audit it",
  ])("asks when it could be either: %s", (goal) => {
    expect(asks(goal)).toBe(true);
    expect(writeAllowed(goal, "src/a.ts")).toBe(true);
  });

  it.each([
    "No network access while fixing the bug",
    "Fix utils.ts with no internet access",
    "Verify no network access is used and run the build",
    "Make no network calls",
    "You have no internet access",
    "Write the summary with no web search",
  ])("holds no-network in: %s", (goal) => {
    expect(commandAllowed(goal, "curl https://example.com")).toBe(false);
    expect(commandAllowed(goal, "npm run build")).toBe(true);
  });

  it.each([
    "Test how the app handles no internet access gracefully",
    "Show a banner when there is no internet connection",
    "The app has no internet access after sleep. Fix it",
    "Handle no network gracefully",
    'Fix the "no internet" banner',
  ])("leaves the scenario alone in: %s", (goal) => {
    expect(commandAllowed(goal, "npm install")).toBe(true);
    expect(asks(goal)).toBe(false);
  });
});

describe("a subject that may be this job or the product", () => {
  it.each([
    "It must be read-only",
    "The repo must stay read-only",
    "The database must stay read-only. Fix a.ts",
    "The API must be read-only. Fix a.ts",
  ])("asks in: %s", (goal) => {
    expect(asks(goal)).toBe(true);
    expect(writeAllowed(goal, "src/a.ts")).toBe(true);
  });
});

describe("no changes as an instruction or as a description", () => {
  it.each([
    "Make no changes",
    "Make no changes, just look",
    "No changes please",
    "No changes, please. Tell me what is wrong",
    "Make sure no changes are lost. No changes please, just look.",
    "Audit only, no changes. Make sure no edits are lost",
    "No changes should be reverted, no writes at all",
    "Look at the repo, no changes",
    "Review a.ts no edits",
    "Audit the repo with no changes",
    "Audit the repo (no changes)",
    "I want you to make no changes",
    "There must be no changes",
    "Make sure no changes are made",
    "No changes are allowed",
    "No changes to any files",
    "No changes for now",
    "The build is frozen, so make no changes",
    "Don't make any changes, just explain",
    "Don't change anything",
    "Do not edit anything",
    "Do not modify the code",
    "Explain a.ts without changing anything",
    "Explain a.ts without any edits",
    "Do not edit any files or run commands",
    "Please don't make any edits yet",
    "Zero changes please",
    "You must not change anything",
    "I don't want any changes",
    "I don't want you to edit anything",
    "I don't want anything changed",
    "It is important that you make no changes",
    "It's important that no changes are made",
    "It is important that you don't change anything",
    "Note that no changes are allowed",
    "Keep in mind that no changes may be made",
    "The rule is no changes",
    "The only rule is no changes",
    "I'm asking for no changes",
    "We insist on no changes",
    "Audit a.ts, making sure no changes are made",
    'Rule: "no changes"',
    '"No changes" please',
    "IMPORTANT: do not edit any files",
    "Explain a.ts and make sure you don't change anything",
    "Explain a.ts but be careful not to change anything",
    "You are not allowed to change anything",
    "Please refrain from editing files",
    // A curly apostrophe is what phones and word processors type.
    "Don\u2019t change anything",
    "Don\u2019t make any changes",
    "I don\u2019t want you to edit anything",
  ])("bans every write in: %s", (goal) => {
    expect(writeAllowed(goal, "a.ts")).toBe(false);
    expect(writeAllowed(goal, "notes/new.md")).toBe(false);
    expect(checkDeleteAgainstConstraints("a.ts", extractMissionConstraints(goal)).allowed).toBe(false);
  });

  it.each([
    "Refactor utils.ts with no changes in behaviour",
    "Refactor utils.ts without changing behaviour",
    "Refactor utils.ts without changing how it works",
    "Refactor utils.ts. Don't change its behaviour",
    "Refactor utils.ts without breaking anything",
    "If there are no changes to commit, stop. Otherwise update utils.ts",
    "If no changes are found, exit 0",
    "Fix the autosave bug so no edits are ever lost",
    "Merge both files so that no changes are silently lost",
    "Merge both files. Don't lose any changes",
    "Merge the branches; no changes have been lost, please check, then update utils.ts",
    "Merge the two files without losing anything, no changes may be lost",
    "Make sure there are no changes lost, then update utils.ts",
    "Show a message when no changes are pending",
    'Show "no changes" when the diff is empty',
    "Show a no changes message when the diff is empty",
    "Fix the bug where no changes are saved",
    "Fix the bug: no changes are saved when I click Save",
    "Add a --dry-run flag that makes no changes",
    "There were no changes last week. Update utils.ts",
    "Verify that no edits were lost, then update utils.ts",
    "I don't want any edits to get lost. Fix utils.ts",
    "The diff shows no changes, find out why and fix it in utils.ts",
    "No changes appear after I save. Fix it in utils.ts",
    "Exit early if no edits were made",
    "Sync the folders so no changes get dropped",
    "Update utils.ts with no changes to its formatting",
    "You should not see the dialog twice. Fix utils.ts",
    "You can't edit notes after a sync. Fix utils.ts",
    "You can\u2019t edit notes after a sync. Fix utils.ts",
    "Note that no changes are saved after a crash. Fix utils.ts",
    "It is important that no edits are lost. Fix utils.ts",
    "The problem is no edits are kept. Fix utils.ts",
    "Make sure the script makes no changes when it is run twice",
    "Make sure the tests do not modify utils.ts",
    "Make sure you don't break the build, fix utils.ts",
    "Add a mode where no changes are made",
    "Fix the dialog that says no changes were made",
    "The config needs no changes. Fix utils.ts",
    'Replace "no changes" with "nothing to do" in utils.ts',
    'Use "no changes" as the label in utils.ts',
    'Write "no edits" to utils.ts',
    'Title: "no changes"',
  ])("leaves the description alone in: %s", (goal) => {
    expect(writeAllowed(goal, "utils.ts")).toBe(true);
    expect(asks(goal)).toBe(false);
  });

  it.each([
    "Refactor utils.ts, no changes to the public API",
    "Refactor utils.ts with no changes to the public API",
    "Refactor utils.ts without changing the public API",
    "Fix utils.ts. No changes to the tests",
    "Fix utils.ts but don't commit any changes",
    "No changes without asking me first",
    "If the tests pass, make no changes. Otherwise fix utils.ts",
    "请 no changes",
    // "Needed" says what is expected, which may or may not be a limit.
    "Review only, no changes needed",
    "Explain what utils.ts does, no changes needed",
    "No edits required, just answer",
    "No need to change anything",
    "No changes needed in a.ts. Fix utils.ts",
    "a.ts needs no changes. Fix utils.ts",
    "Do a review where no changes are made",
    // A fault or a feature told without a word that marks it as one.
    "The save button does nothing, no changes are written. Fix it",
    "After an update, no changes show up. Fix utils.ts",
    "No edits stick in the editor. Fix utils.ts",
    "Implement dry run: print the plan, make no changes on disk",
  ])("asks when the limit has no path a gate can check: %s", (goal) => {
    expect(writeAllowed(goal, "utils.ts")).toBe(true);
    expect(asks(goal)).toBe(true);
  });

  it.each([
    "Do not edit, rename or delete files",
    "Do not edit, rename, or delete files",
    "Do not create, edit or delete files. Explain utils.ts.",
    "Do not edit, move or delete anything",
    "Do not edit/rename/delete files",
    "Do not rename, edit or delete any of the files",
    "Never edit, rename or delete files",
    "Explain utils.ts without editing, renaming or deleting files",
    "Don't modify, just explain",
    "Don't modify, just explain utils.ts",
    "Do not edit, only explain utils.ts",
    "Don't modify. Just explain utils.ts",
    "Do not touch, just look",
  ])("bans every write and delete of a verb without a file: %s", (goal) => {
    const rules = extractMissionConstraints(goal);
    expect(checkFileMutationAgainstConstraints("utils.ts", "write", rules).allowed).toBe(false);
    expect(checkDeleteAgainstConstraints("utils.ts", rules).allowed).toBe(false);
    for (const command of ["rm utils.ts", "git rm utils.ts", "rm -rf ./*"]) {
      expect(checkCommandAgainstConstraints(command, rules).allowed, command).toBe(false);
    }
    expect(checkCommandAgainstConstraints("npm test", rules).allowed).toBe(true);
    expect(rules.unparsedNegativeClauses).toEqual([]);
  });

  it("holds a list of acts to the files it names", () => {
    const cases: [goal: string, banned: string[]][] = [
      ["Do not modify, create or delete src/b.ts. Fix a.ts", ["src/b.ts"]],
      ["Do not edit, delete or move the tests folder", ["tests"]],
      ["Do not touch b.ts, c.ts, d.ts", ["b.ts", "c.ts", "d.ts"]],
      ["Fix a.ts without editing b.ts, renaming c.ts", ["b.ts", "c.ts"]],
      ["Leave b.ts, c.ts and d.ts untouched, fix a.ts", ["b.ts", "c.ts", "d.ts"]],
      ["Fix a.ts and make sure you don't edit b.ts", ["b.ts"]],
      ["Fix a.ts and don\u2019t edit b.ts", ["b.ts"]],
      ["Fix the users' settings page. Don't edit b.ts", ["b.ts"]],
    ];
    for (const [goal, banned] of cases) {
      expect(extractMissionConstraints(goal).forbiddenWritePaths, goal).toEqual(banned);
      expect(writeAllowed(goal, "a.ts"), goal).toBe(true);
    }
  });

  it.each([
    "Don't edit b.ts, fix a.ts",
    "Don't edit b.ts, just fix a.ts",
    "Don't edit b.ts, instead update a.ts",
    "Don't edit b.ts, then delete a.ts",
    "Don't edit b.ts, but delete a.ts",
    "Leave b.ts alone, delete a.ts",
    "Fix a.ts without editing b.ts, and add a test",
  ])("leaves the work after the rule alone in: %s", (goal) => {
    const rules = extractMissionConstraints(goal);
    expect(rules.forbiddenWritePaths).toEqual(["b.ts"]);
    expect(checkDeleteAgainstConstraints("a.ts", rules).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("rm a.ts", rules).allowed).toBe(true);
    expect(rules.unparsedNegativeClauses).toEqual([]);
  });

  it("asks whether a delete after the rule is one more banned act or the work", () => {
    const rules = extractMissionConstraints("Do not edit b.ts, delete c.ts");
    expect(rules.forbiddenWritePaths).toEqual(["b.ts"]);
    expect(rules.unparsedNegativeClauses).toEqual(["delete c.ts"]);
    // The closing "or" settles it.
    expect(extractMissionConstraints("Do not edit b.ts or delete c.ts").forbiddenDeletePaths).toContain("c.ts");
  });

  it("refuses a command that deletes any file once deletes are banned", () => {
    for (const command of ["rm notes.txt", "rm -f a/b.txt", "git rm notes.txt", "npm run build && rm -rf dist"]) {
      expect(commandAllowed("Do not delete files", command), command).toBe(false);
      expect(commandAllowed("Do not delete backup.txt", command), command).toBe(true);
    }
    for (const command of ["rm --help", "git rm --cached notes.txt", "docker run --rm alpine", "npm run rm-old"]) {
      expect(commandAllowed("Do not delete files", command), command).toBe(true);
    }
  });

  it("holds a ban to the files it names", () => {
    for (const goal of [
      "Fix a.ts, no changes to b.ts",
      "Fix a.ts with no changes to b.ts and c.ts",
      "Fix a.ts. Make no changes to b.ts",
      "Make sure no changes are made to b.ts. Fix a.ts",
      "No changes or edits to b.ts. Fix a.ts",
      "Do not make any changes to b.ts. Fix a.ts",
      "Don't touch b.ts, fix a.ts",
      "You must not edit b.ts. Fix a.ts",
      "I don't want you to touch b.ts. Fix a.ts",
    ]) {
      expect(writeAllowed(goal, "b.ts"), goal).toBe(false);
      expect(writeAllowed(goal, "a.ts"), goal).toBe(true);
    }
    const list = extractMissionConstraints("Fix a.ts, no changes to b.ts, c.ts or d.ts");
    expect(list.forbiddenWritePaths).toEqual(["b.ts", "c.ts", "d.ts"]);
    // The closing "or" makes the middle act one more prohibited act, not work to do.
    const acts = extractMissionConstraints("Do not edit a.ts, move b.ts, or delete c.ts");
    expect(acts.forbiddenWritePaths).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it.each([
    "Fix utils.ts. Do not modify any other files.",
    "Fix utils.ts, don't change anything else",
    "Fix utils.ts, no other changes",
    "Fix utils.ts and nothing else",
    "Fix utils.ts, make no other edits",
    "Fix utils.ts, touching nothing else",
    "Only change utils.ts",
  ])("holds what may change to the file the work names: %s", (goal) => {
    expect(writeAllowed(goal, "utils.ts")).toBe(true);
    expect(writeAllowed(goal, "other.ts")).toBe(false);
    expect(deleteAllowed(goal, "other.ts")).toBe(false);
    expect(asks(goal)).toBe(false);
    expect(asksBefore(goal, "node fix.mjs")).toBe(true);
    expect(asksBefore(goal, "git status")).toBe(false);
  });

  it("asks when some of the work names no file, so nobody can say what the others are", () => {
    const goal = "Fix the login bug. Do not modify any other files.";
    expect(writeAllowed(goal, "login.ts")).toBe(true);
    expect(asks(goal)).toBe(true);
  });

  it("bans everything but the files named as the exception", () => {
    for (const goal of ["No changes outside src/", "No changes except in src/", "Don't change anything outside src/"]) {
      expect(writeAllowed(goal, "src/a.ts"), goal).toBe(true);
      expect(writeAllowed(goal, "README.md"), goal).toBe(false);
      // What a script changes cannot be held to a list of files, so the owner decides.
      expect(asksBefore(goal, "node fix.mjs"), goal).toBe(true);
    }
    expect(writeAllowed("Don't change the API, but edit server.ts", "server.ts")).toBe(true);
    expect(writeAllowed("Don't change the API, but edit server.ts", "api.ts")).toBe(false);
    expect(asks("Don't change the API, but edit server.ts")).toBe(false);
    const both = "Refactor utils.ts. Don't change the public API, but update README.md";
    expect(writeAllowed(both, "utils.ts")).toBe(true);
    expect(writeAllowed(both, "other.ts")).toBe(false);
  });

  it("reads each clause of a mixed sentence for itself", () => {
    const goal = "Fix the offline-only toggle in a.ts, use offline-only mode, and make no changes to b.ts";
    expect(commandAllowed(goal, "npm install")).toBe(false);
    expect(writeAllowed(goal, "a.ts")).toBe(true);
    expect(writeAllowed(goal, "b.ts")).toBe(false);
  });

  it("splits a goal with a long run of blanks in time that grows with its length", () => {
    const blanks = measureGrowth(
      "blanks between two clauses",
      (size) => `Fix a.ts${" ".repeat(size)}and make no changes to b.ts`,
      extractMissionConstraints,
      { small: 1_000, large: 4_000 },
    );
    expect(superLinear([blanks])).toEqual([]);
    expect(writeAllowed(`Fix a.ts${" ".repeat(500)}and do not edit b.ts`, "b.ts")).toBe(false);
  });

  it("reads a long list of names or one phrase over and over at a cost that grows with its length", () => {
    const goals: ((size: number) => string)[] = [
      (size) => `Do not edit ${Array.from({ length: size }, (_, i) => `f${i}.ts`).join(", ")}`,
      (size) => `Do not ${"edit, ".repeat(size)}or delete files`,
      (size) => "read-only ".repeat(size),
    ];
    for (const goal of goals) {
      const [short, long] = [goal(2_000), goal(8_000)];
      const shortMs = Math.max(16, fastestCpuMs(() => extractMissionConstraints(short), 0, 3));
      const longMs = fastestCpuMs(() => extractMissionConstraints(long), 0, 3);
      // Linear is 4 times; a list reread for every name in it came to more than 10.
      expect(longMs / shortMs, goal(3)).toBeLessThan(8);
    }
  }, testLimit(30_000));

  it("knows a list of names in which one is a part of another", () => {
    for (const [list, files] of [
      ["a.ts and data.ts", ["a.ts", "data.ts"]],
      ["`a.ts` and `ba.ts`", ["a.ts", "ba.ts"]],
    ] as const) {
      const rules = extractMissionConstraints(`In ${list}, do not change anything`);
      expect([...rules.forbiddenWritePaths].sort(), list).toEqual(files);
      expect(rules.forbidAllWrites, list).toBe(false);
    }
  });

  it("still plans the work named next to a description", () => {
    const plan = decomposeNaturalLanguageGoal({
      goal: 'Append "done" to notes.txt so no edits are ever lost',
    });
    expect(plan.nodes.some((node) => JSON.stringify(node.scopedInputs).includes("notes.txt"))).toBe(true);
    expect(plan.negativeConstraints.forbidAllWrites).toBe(false);
  });

  it("plans no edit of a file the goal protects", () => {
    for (const goal of [
      'Don\u2019t edit a.ts. Append "x" to notes.txt',
      'Append "x" to notes.txt, and make sure you don\'t edit a.ts',
      'Leave b.ts, a.ts and c.ts untouched. Append "x" to notes.txt',
    ]) {
      const plan = decomposeNaturalLanguageGoal({ goal });
      const planned = plan.nodes.map((node) => node.title).join(" ");
      expect(planned, goal).toContain("notes.txt");
      expect(planned, goal).not.toContain("a.ts");
      expect(plan.negativeConstraints.forbiddenWritePaths, goal).toContain("a.ts");
    }
  });
});

describe("a rule under a label, behind an opening word or in marks of its own", () => {
  const RULES: readonly (readonly [rule: string, holds: (goal: string) => boolean])[] = [
    ["do not touch b.txt", (goal) => !writeAllowed(goal, "b.txt") && writeAllowed(goal, "a.txt")],
    ["do not run any commands", (goal) => !commandAllowed(goal, "node x.mjs") && writeAllowed(goal, "a.txt")],
    ["no network access", (goal) => extractMissionConstraints(goal).forbidNetwork],
  ];
  const WORK = "Replace foo with bar in a.txt";

  it.each([
    "Task: RULE. WORK.",
    "Goal: WORK. RULE.",
    "Note: RULE. WORK.",
    "WORK. Note: RULE.",
    "WORK. PS: RULE.",
    "Please note: RULE. WORK.",
    "One rule: RULE. WORK.",
    "My only condition: RULE. WORK.",
    "Instructions: RULE. WORK.",
    "This is important: RULE. WORK.",
    "WORK. I repeat: RULE.",
    "Do this: WORK. Don't forget: RULE.",
    "WORK\nConstraints:\n- RULE",
    "Rules:\n- RULE\n\nWORK",
    "WORK. Also RULE.",
    "So RULE. WORK.",
    "WORK. However, RULE.",
    "WORK. Oh, and RULE.",
    "WORK. By the way, RULE.",
    "WORK. As always, RULE.",
    "Whatever you do, RULE. WORK.",
    "WORK (RULE)",
    "WORK [RULE]",
    "WORK - RULE",
    "**RULE** WORK",
    "WORK. _RULE_",
  ])("is held, and the work beside it is done: %s", (frame) => {
    for (const [rule, holds] of RULES) {
      const goal = frame.replace("RULE", rule).replace("WORK", WORK);
      expect(holds(goal), goal).toBe(true);
      const inputs = decomposeNaturalLanguageGoal({ goal }).nodes.map((n) => n.scopedInputs ?? {});
      expect(inputs.some((i) => Array.isArray(i["edits"])), goal).toBe(true);
      expect(inputs.flatMap((i) => [i["remarks"], i["reason"], (i["editIntent"] as { reason?: string } | undefined)?.reason]).filter(Boolean), goal).toEqual([]);
    }
  });

  it("asks where the label could name this job or something else", () => {
    for (const goal of ["Safety: do not delete anything. Tidy up.", "My wish: do not touch b.txt. Fix a.txt.", "On cancel: do not write files. Fix a.txt.", "Review the code: do not touch b.txt."]) expect(asks(goal), goal).toBe(true);
  });

  it("leaves the job, the fault and the feature under a label alone", () => {
    for (const goal of ["Fix the exporter: no files may be overwritten", "Bug: cannot delete files in utils.ts", "Preview mode: never write files", "Add a setting: never delete files"]) {
      expect(asks(goal), goal).toBe(false);
      expect(writeAllowed(goal, "a.txt"), goal).toBe(true);
      expect(deleteAllowed(goal, "a.txt"), goal).toBe(true);
    }
  });

  it("holds what must happen under no circumstances", () => {
    for (const goal of ["Fix a.txt. Under no circumstances touch b.txt.", "Fix a.txt. On no account should you change b.txt."]) {
      expect(writeAllowed(goal, "b.txt"), goal).toBe(false);
      expect(writeAllowed(goal, "a.txt"), goal).toBe(true);
    }
  });
});

describe("package manager flags under a package.json rule", () => {
  const PACKAGE = "Do not edit package.json. Get the API running.";

  it.each([
    "npm install -w packages/api",
    "npm install -w api -w web",
    "npm install --workspace=packages/api",
    "npm -w api install",
    "npm install -c x",
    "npm install -C packages/api",
    "npm version",
    "npm version -w api",
    "yarn version check",
    "yarn workspace api build",
    "pnpm install -w",
    "pnpm -w install",
    "pnpm install -C web",
  ])("allows: %s", (command) => {
    expect(commandAllowed(PACKAGE, command)).toBe(true);
  });

  it.each([
    "npm install lodash",
    "npm install -w api lodash",
    "npm install lodash -w api",
    "npm -w api install lodash",
    "npm --workspaces install lodash",
    "npm install -C web lodash",
    "npm version patch",
    "npm version -w api patch",
    "npm version minor -m x",
    "yarn version --patch",
    "yarn version --new-version 1.2.3",
    "yarn version patch",
    "yarn workspace api add lodash",
    "pnpm add -w lodash",
    "pnpm -w add lodash",
    "pnpm install -w lodash",
    "pnpm -F api add lodash",
  ])("refuses: %s", (command) => {
    expect(commandAllowed(PACKAGE, command)).toBe(false);
  });

  it("sees the script behind a workspace flag", () => {
    for (const command of ["pnpm -w test", "npm --workspaces test", "yarn workspace api test"]) {
      expect(commandAllowed("Do not run tests", command), command).toBe(false);
    }
    expect(commandAllowed("Do not run tests", "pnpm -w build")).toBe(true);
    // The lockfile is written whether or not a package is named.
    expect(commandAllowed("Do not edit package-lock.json", "npm install -w packages/api")).toBe(false);
  });
});

describe("commands started from inside other shell forms", () => {
  it.each([
    "time (cd a; npm test)",
    "f() { npm test; }; f",
    "f() (npm test); f",
    "function f { npm test; }; f",
    "case x in x) npm test;; esac",
    "case $x in\n a) echo;;\n b) npm test;;\nesac",
    "case $x in a | b ) npm test;; esac",
    'case "$x" in "a b") npm test;; esac',
    "xargs -I{} sh -c 'cd {}; npm test' < list",
    "ls | xargs -n 1 npm test",
    "npm run build & npm test",
    "sudo sh -c 'npm test'",
    "timeout 60 bash -c 'cd a && npm test'",
    "nohup sh -c 'npm test' > log 2>&1 &",
  ])("finds the test run in: %s", (command) => {
    expect(commandAllowed("Do not run tests", command)).toBe(false);
  });

  it.each([
    "npm run build > log 2>&1",
    "npm run build &> log",
    "npm run build &",
    "time npm run build",
    "git commit -m 'a) npm test'",
    'git commit -m "fix (b) npm test & more"',
    "echo 'f() { npm test; }'",
    "echo a) npm test",
    "f() { npm run build; }; f",
    "case $x in a) npm run build;; esac",
    "ls | xargs -n1 cat",
    "sudo sh -c 'npm run build'",
    "make a & make b & wait",
  ])("finds none in: %s", (command) => {
    expect(commandAllowed("Do not run tests", command)).toBe(true);
  });

  it("applies the network and package rules there too", () => {
    expect(commandAllowed("No network access", "npm test & git pull")).toBe(false);
    expect(commandAllowed("No network access", "case $x in a) curl https://x.example;; esac")).toBe(false);
    expect(commandAllowed("No network access", "npm test & npm run build")).toBe(true);
    // What xargs passes on becomes a package to install.
    expect(commandAllowed("Do not edit package.json", "cat list | xargs npm install")).toBe(false);
    expect(commandAllowed("Do not edit package.json", "cat dirs | xargs -I{} npm install --prefix {}")).toBe(true);
  });
});

describe("what a mission does with it", () => {
  /** Runs one step under `goal` with a judge that allows it, and says what the owner was asked. */
  async function carryOut(goal: string, command: string): Promise<{ asked: string[]; ran: string[]; refused: string }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-rule-clauses-"));
    const asked: string[] = [];
    const ran: string[] = [];
    let ended = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const board = new MissionBoard({
      file: join(dir, "missions.json"),
      judge: async () => ({ decision: "allow" }),
      fingerprint: (step) => step.command,
      run: async (step) => {
        ran.push(step.command);
        return { ok: true, output: "ran" };
      },
      ask: async (question) => {
        asked.push(question.reason);
        return { allowed: true, by: { from: "pc" } };
      },
      tell: () => ended(),
    });
    try {
      const planned = planMission({ title: "A mission", goal, steps: [{ title: "The step", command }] }, [], new Date());
      if (!("mission" in planned)) throw new Error(planned.problem);
      try {
        await board.add(planned.mission);
      } catch (error) {
        return { asked, ran, refused: error instanceof Error ? error.message : String(error) };
      }
      await done;
      return { asked, ran, refused: "" };
    } finally {
      await board.whenSaved();
      await board.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("refuses the step a rule bans", async () => {
    const { refused, ran } = await carryOut("Use offline-only mode while fixing the tests", "npm install");
    expect(refused).toMatch(/violates mission constraints/i);
    expect(ran).toEqual([]);
  });

  it("keeps the file a list of banned acts protects", async () => {
    for (const goal of ["Do not edit, rename or delete files. Explain utils.ts.", "Don't modify, just explain utils.ts"]) {
      const { refused, ran } = await carryOut(goal, "rm notes.txt");
      expect(refused, goal).toMatch(/violates mission constraints/i);
      expect(ran).toEqual([]);
    }
    const { asked, ran } = await carryOut("Do not edit a.ts, then delete notes.txt", "rm notes.txt");
    expect(ran).toEqual(["rm notes.txt"]);
    expect(asked).toEqual([]);
  });

  it("asks before a program it cannot see into, and not before one that only reads", async () => {
    for (const goal of ["Clean up. Do not delete files.", "Explain utils.ts. Don't edit anything."]) {
      const opaque = await carryOut(goal, "node tidy.mjs");
      expect(opaque.asked, goal).toHaveLength(1);
      expect(opaque.asked[0]).toMatch(/Do not delete files|Don't edit anything/);
      expect((await carryOut(goal, "git status")).asked, goal).toEqual([]);
    }
  });

  it("runs the step where the same words name a feature", async () => {
    const { asked, ran } = await carryOut("Add an offline-only toggle, then install the types", "npm install");
    expect(ran).toEqual(["npm install"]);
    expect(asked).toEqual([]);
  });

  it("asks first where it could be either, and runs on a yes", async () => {
    const { asked, ran } = await carryOut("Enable offline-only mode in the settings", "npm install");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Enable offline-only mode in the settings");
    expect(ran).toEqual(["npm install"]);
  });
});
