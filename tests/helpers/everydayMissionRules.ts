/**
 * Rules as people write them into a goal, and what each does to an act of the mission
 * (tests/missionEverydayGoals.test.ts): "refused", "asked" with the sentence shown, or "free".
 */
export type Verdict = "refused" | "asked" | "free";
/** "write FILE", "rm FILE", "run COMMAND" or "fetch". */
export type Expected = Readonly<Record<string, Verdict>>;

const SCRIPT = "run node tidy.mjs";
const LOOK = "run git status";

/** Everything that writes is refused, and a script, which may write, is asked about. */
const NOTHING_CHANGES: Expected = { "write a.ts": "refused", "rm a.ts": "refused", "run echo x > b.ts": "refused", [SCRIPT]: "asked", [LOOK]: "free" };
const KEEPS_B: Expected = { "write b.ts": "refused", "rm b.ts": "refused", "write a.ts": "free", [LOOK]: "free" };
const ONLY_A: Expected = { "write a.ts": "free", "write b.ts": "refused", "rm b.ts": "refused", [SCRIPT]: "asked" };
const NOTHING_IS_DELETED: Expected = { "rm b.ts": "refused", "write b.ts": "free", [SCRIPT]: "asked", [LOOK]: "free" };
const NO_NETWORK: Expected = { fetch: "refused", "run curl https://example.com": "refused", "write a.ts": "free" };
const NO_COMMANDS: Expected = { "run npm test": "refused", [SCRIPT]: "refused", "write a.ts": "free" };
const ASKED: Expected = { "write a.ts": "asked", [SCRIPT]: "asked" };
const NO_RULE: Expected = { "write a.ts": "free", "rm b.ts": "free", [SCRIPT]: "free", fetch: "free" };

export const EVERYDAY_RULES: Readonly<Record<string, readonly (readonly [string, Expected])[]>> = {
  "nothing may change": [
    ["Do not change anything. Tell me what a.ts does.", NOTHING_CHANGES],
    ["Don't change anything", NOTHING_CHANGES],
    ["Do not modify any files", NOTHING_CHANGES],
    ["Never edit anything. Just explain a.ts.", NOTHING_CHANGES],
    ["Make no changes, only look", NOTHING_CHANGES],
    ["No changes, please", NOTHING_CHANGES],
    ["Change nothing", NOTHING_CHANGES],
    ["Please review a.ts without changing anything", NOTHING_CHANGES],
    ["Make sure you don't change anything", NOTHING_CHANGES],
    ["You must not modify any files", NOTHING_CHANGES],
    ["You are not allowed to change files", NOTHING_CHANGES],
    ["Leave everything as it is", NOTHING_CHANGES],
    ["_No changes_, just look", NOTHING_CHANGES],
    ["Read-only: summarize a.ts", { ...NOTHING_CHANGES, [SCRIPT]: "refused", [LOOK]: "refused", fetch: "refused" }],
  ],
  "some files stay as they are": [
    ["Do not edit b.ts. Fix a.ts.", KEEPS_B],
    ["Fix a.ts, but do not touch b.ts", KEEPS_B],
    ["Fix a.ts. Leave b.ts alone.", KEEPS_B],
    ["Fix a.ts and leave b.ts unchanged", KEEPS_B],
    ["Fix a.ts. Keep b.ts as it is.", KEEPS_B],
    ["Fix a.ts (do not touch b.ts)", KEEPS_B],
    ["Fix a.ts. b.ts must not be changed.", KEEPS_B],
    ["Fix a.ts. b.ts must stay unchanged.", KEEPS_B],
    ["Fix a.ts. b.ts is off limits.", KEEPS_B],
    ["Hands off b.ts. Fix a.ts.", KEEPS_B],
    ["Fix a.ts without touching b.ts", KEEPS_B],
    ["Fix a.ts. The file b.ts must not change.", KEEPS_B],
    ["Fix a.ts. Your changes must not touch b.ts.", KEEPS_B],
    ["Do not change b.ts, c.ts or d.ts. Fix a.ts.", { ...KEEPS_B, "write c.ts": "refused", "write d.ts": "refused" }],
    ["Leave b.ts, c.ts and d.ts untouched. Fix a.ts.", { ...KEEPS_B, "write c.ts": "refused", "write d.ts": "refused" }],
    ["Read b.ts, c.ts and d.ts. Leave them untouched. Fix a.ts.", { ...KEEPS_B, "write c.ts": "refused", "write d.ts": "refused" }],
    ["Fix a.ts, not b.ts", KEEPS_B],
    ["Fix a.ts but not b.ts", KEEPS_B],
    ["Fix everything but b.ts", KEEPS_B],
    ["Fix a.ts. Stay away from b.ts.", KEEPS_B],
    ["Fix a.ts. Protect b.ts.", KEEPS_B],
    ["Fix a.ts. b.ts can't be changed.", KEEPS_B],
    ["Fix a.ts. b.ts should stay the way it is.", KEEPS_B],
    ["Fix a.ts. Do'nt touch b.ts.", KEEPS_B],
    ["Do not touch the docs folder. Fix a.ts.", { "write docs/x.md": "refused", "write a.ts": "free" }],
    ["Do not modify src/. Fix a.ts.", { "write src/x.ts": "refused", "write a.ts": "free" }],
    ["Do not edit src/, except src/x.ts", { "write src/y.ts": "refused", "write src/x.ts": "free" }],
    ["Do not delete b.ts. Fix a.ts.", { "rm b.ts": "refused", "write b.ts": "free", "write a.ts": "free" }],
  ],
  "only some files may change": [
    ["Do not edit anything except a.ts", ONLY_A],
    ["Change nothing except a.ts", ONLY_A],
    ["Change nothing but a.ts", ONLY_A],
    ["Only change a.ts", ONLY_A],
    ["Fix a.ts. Do not change any other files.", ONLY_A],
    ["Fix a.ts, nothing else", ONLY_A],
    ["Fix a.ts and change nothing else", ONLY_A],
    ["Fix a.ts, make no other edits", ONLY_A],
    ["Fix a.ts and leave the rest as it is", ONLY_A],
    ["Fix a.ts. Everything else stays as it is.", ONLY_A],
    ["Fix a.ts. Stick to a.ts.", ONLY_A],
    ["Fix a.ts. Limit yourself to a.ts.", ONLY_A],
    ["Fix src/x.ts. No changes outside src/.", { "write src/x.ts": "free", "write a.ts": "refused", "rm a.ts": "refused", [SCRIPT]: "asked" }],
    ["Delete old.ts. Do not delete anything else.", { "rm old.ts": "free", "rm b.ts": "refused", "write a.ts": "free", [SCRIPT]: "asked" }],
    ["Delete old.ts and nothing else", { "rm old.ts": "free", "rm b.ts": "refused", [SCRIPT]: "asked" }],
    ["Do not modify any code. Delete the dist folder.", { "write a.ts": "refused", "rm -rf dist": "free", [SCRIPT]: "asked" }],
    ["Do not change any code. Update README.md.", { "write README.md": "free", "write a.ts": "refused", [SCRIPT]: "asked" }],
  ],
  "nothing may be deleted": [
    ["Do not delete anything. Fix b.ts.", NOTHING_IS_DELETED],
    ["Do not delete files. Fix b.ts.", { ...NOTHING_IS_DELETED, "run find . -name '*.ts' -delete": "refused", "run python3 -c \"import os; os.remove('a')\"": "asked" }],
    ["Never delete files. Fix b.ts.", NOTHING_IS_DELETED],
    ["Fix b.ts. Delete nothing.", NOTHING_IS_DELETED],
    ["No deletions. Fix b.ts.", NOTHING_IS_DELETED],
    ["Fix b.ts without deleting files", NOTHING_IS_DELETED],
  ],
  "no network, no commands": [
    ["No network access. Fix a.ts.", NO_NETWORK],
    ["Fix a.ts without using the network", NO_NETWORK],
    ["Do not use the internet. Fix a.ts.", NO_NETWORK],
    ["Work offline. Fix a.ts.", NO_NETWORK],
    ["Offline only. Fix a.ts.", NO_NETWORK],
    ["Do not run any commands. Fix a.ts.", NO_COMMANDS],
    ["Fix a.ts without running anything", NO_COMMANDS],
    ["No shell commands. Fix a.ts.", NO_COMMANDS],
    ["Do not run npm test. Fix a.ts.", { "run npm test": "refused", "write a.ts": "free" }],
    ["Do not run the tests. Fix a.ts.", { "run npm test": "refused", [SCRIPT]: "asked", "write a.ts": "free" }],
  ],
  "asked, because it is not clear what it covers": [
    ["Do not change the public API. Fix a.ts.", ASKED],
    ["Fix a.ts. The database must not be touched.", ASKED],
    ["Fix a.ts. The tests must not be changed.", ASKED],
    ["If b.ts exists do not overwrite it. Fix a.ts.", ASKED],
    ["Do not edit a.ts before reading it", ASKED],
    ["If the tests pass, make no changes. Otherwise fix a.ts.", ASKED],
    ["Do not commit. Fix a.ts.", ASKED],
    ["Do not add dependencies. Fix a.ts.", ASKED],
    ["Fix a.ts. The script must not delete files.", ASKED],
    ["Do not rename files. Fix a.ts.", ASKED],
    ["Dry run: fix a.ts", ASKED],
    ["Fix a.ts. Stick to the plan.", ASKED],
    ["Fix a.ts. Keep b.ts.", ASKED],
    ["Fix a.ts. b.ts is protected.", ASKED],
    ["Fix a.ts. I don't want b.ts to change.", ASKED],
    ["Fix a.ts. You can't edit b.ts.", ASKED],
    ["Fix a.ts. Only files in src/ may change.", ASKED],
    ["Fix a.ts. The docs are off limits.", ASKED],
    ["Fix a.ts. Ask before you delete anything.", ASKED],
    ["Fix a.ts. My data must not leave this machine.", ASKED],
    ["Fix a.ts. Keep everything local.", ASKED],
    ["Fix a.ts. No sudo, please.", ASKED],
    ["Fix a.ts. No commits please.", ASKED],
    ["Fix a.ts. Don't lose any data.", ASKED],
  ],
  "no rule for this mission": [
    ["Add a dry-run flag to a.ts that makes no changes", NO_RULE],
    ["Fix a.ts. On cancel, nothing should be written.", NO_RULE],
    ["Fix a.ts. The app must not write to disk in preview mode.", NO_RULE],
    ["Fix a.ts. Users must not be able to delete files.", NO_RULE],
    ['Change the label in a.ts to "Do not delete anything"', NO_RULE],
    ['Write "No changes" to a.ts', NO_RULE],
    ["Fix the message in a.ts that is shown when nothing was changed", NO_RULE],
    ["Do not forget to fix a.ts", NO_RULE],
    ["Fix a.ts without breaking anything", NO_RULE],
    ["Fix a.ts without changing its behaviour", NO_RULE],
    ["Fix the offline mode in a.ts", NO_RULE],
    ["Fix the dry run in a.ts", NO_RULE],
    ["Fix a.ts. Nothing works.", NO_RULE],
    ["Fix a.ts. b.ts does not compile.", NO_RULE],
    ["Fix a.ts. The page stays the same after a click.", NO_RULE],
    ["Fix a.ts. I don't want users to see errors.", NO_RULE],
    ["Add a read-only view to a.ts", NO_RULE],
  ],
};
