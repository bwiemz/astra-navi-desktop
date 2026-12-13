import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { z } from "zod";
import { guarded, type ToolHost } from "./agentTools.ts";
import { hardenJsonSchema, validateToolArguments } from "./grammarGuard.ts";
import { TOOLS, type PolicyContext } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import { callOnlyLooks, type SavedTaskJournal } from "./savedTaskJournal.ts";
import {
  buildPreviewWorkflow,
  commandDeletes,
  deriveStepPreview,
  findDeleteHasUngroupedOr,
  formatPreviewSummary,
  pathBlankPlatforms,
  runPreviewListings,
  type PreviewSummaryItem,
} from "./savedTaskPreview.ts";
import {
  EXAMPLE_FULL_PATH,
  isFullPath,
  isWholeRootValue,
  OWN_MACHINE_TOOLS,
  SAVED_TASK_PARAM_PATTERN,
  withSavedTaskMarker,
} from "./savedTasks.ts";
import { defineChatSessionFunction } from "./toolFunction.ts";
import {
  FORBIDDEN_PARAM_NAMES,
  WorkflowSpecSchema,
  type WorkflowRecorder,
  type WorkflowSpec,
  type WorkflowStep,
} from "./workflowRecorder.ts";
import { describeWorkflowInvocation, type WorkflowRunner } from "./workflowRunner.ts";

/** Steps and blanks a saved task may have, and the longest any text in it may be. */
const MAX_STEPS = 60;
const MAX_BLANKS = 24;
const MAX_TEXT = 400;
const BLANK_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
/** The same spelling the runner fills in at run time. */
const BLANK_USE = /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g;
/** The same, for a yes-or-no test (no `g`, so no position is carried from one test to the next). */
const HAS_BLANK = /\{\{[a-zA-Z_][a-zA-Z0-9_]*\}\}/;
const FOREIGN_STEP_PREFIXES = ["workflow:", "skill:", "mcp:", "plugin:"];

const ArgValue = z.union([z.string(), z.number(), z.boolean()]);

export const SaveTaskDraftSchema = z.object({
  name: z.string(),
  description: z.string(),
  params: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(["string", "number", "boolean"]),
        description: z.string(),
        example: z.string().optional(),
      }),
    )
    .optional(),
  steps: z.array(z.object({ tool: z.string(), args: z.record(z.string(), ArgValue) })),
});
export type SaveTaskDraft = z.infer<typeof SaveTaskDraftSchema>;

/** Every string the draft holds, with a plain name for where it is. */
function draftStrings(draft: SaveTaskDraft): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [
    { where: "the name", text: draft.name },
    { where: "the description", text: draft.description },
  ];
  for (const p of draft.params ?? []) {
    out.push({ where: `the blank "${p.name}"`, text: p.description });
    if (p.example !== undefined)
      out.push({ where: `the example for "${p.name}"`, text: p.example });
  }
  draft.steps.forEach((s, i) => {
    for (const [key, value] of Object.entries(s.args)) {
      if (typeof value === "string") out.push({ where: `step ${i + 1} (${key})`, text: value });
    }
  });
  return out;
}

/**
 * Whether the blank at `at` is the entire content of a single-quoted span, as in
 * `'{{folder}}'`. Walks the shell's own quoting (backslash escapes outside single quotes,
 * double quotes, single quotes) so that `''{{x}}''`, `'/a/'{{x}}'/b'`, `"{{x}}"` and
 * `\'{{x}}'` are all refused: in each the filled-in text would sit outside single quotes,
 * where a space or a wildcard in it would split or widen the command.
 */
function isWholeSingleQuotedWord(command: string, at: number, length: number): boolean {
  let state: "none" | "single" | "double" = "none";
  let opened = -1;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (state === "single") {
      if (ch === "'") {
        if (opened === at - 1 && i === at + length) return true;
        state = "none";
      }
    } else if (ch === "\\") {
      i += 1;
    } else if (state === "double") {
      if (ch === '"') state = "none";
    } else if (ch === "'") {
      state = "single";
      opened = i;
    } else if (ch === '"') {
      state = "double";
    }
  }
  return false;
}

/**
 * Programs that run the command they are handed (or the words after them), whatever it is.
 * The review named the first nine; the rest also run what follows them, so a re-reading
 * program such as `ssh` could hide behind one (`nice ssh host ls '{{x}}'`).
 */
const RUNS_ANOTHER: ReadonlySet<string> = new Set([
  "eval",
  "xargs",
  "ssh",
  "sudo",
  "su",
  "env",
  "nohup",
  "timeout",
  "watch",
  "command",
  "exec",
  "nice",
  "ionice",
  "time",
  "stdbuf",
  "setsid",
  "doas",
  "pkexec",
  "runuser",
  "chroot",
  "flock",
  "parallel",
  "busybox",
  "builtin",
]);
/** Words of the shell's own that come before a command (`if sudo …`, `{ sudo …; }`). */
const BEFORE_A_COMMAND: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
  "{",
  "coproc",
]);
/** Shells, which run the text after `-c` as a new command line. */
const SHELLS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "mksh",
  "ash",
  "csh",
  "tcsh",
]);
/**
 * Interpreters that run code handed to them as an argument, by family (see `programFamily`),
 * and the start of the word that hands it over. The code may be glued on (`-e'…'`,
 * `--eval=…`), so only the start is matched, and only as far as the flag: that much is named
 * in a refusal, never the code.
 */
const RUNS_CODE: ReadonlyMap<string, RegExp> = new Map([
  ["python", /^-[A-Za-z]*?c/],
  ["pypy", /^-[A-Za-z]*?c/],
  ["perl", /^-[A-Za-z]*?[eE]/],
  ["ruby", /^-[A-Za-z]*?[eE]/],
  ["node", /^(?:-[A-Za-z]*?[eEp]|--eval(?==|$)|--print(?==|$))/],
]);
/** The script a shell or interpreter is given: its first word that is not an option, if any. */
function scriptWord(args: readonly string[]): string | undefined {
  for (const [i, arg] of args.entries()) {
    if (arg === "--") return args[i + 1];
    if (arg === "-" || !arg.startsWith("-")) return arg;
  }
  return undefined;
}
/** A program's family: its name without a version (`python3.12`, `pypy3`), and `nodejs` as `node`. */
function programFamily(program: string): string {
  const family = /^([A-Za-z]+?)\d+(?:\.\d+)*$/.exec(program)?.[1] ?? program;
  return family === "nodejs" ? "node" : family;
}
/** `find` actions that run a program on what it found. */
const FIND_RUNS: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/**
 * The operator of a redirection at the start of a word (`>`, `2>>`, `2>&1`, `<<EOF`, `{fd}>`),
 * longest first, so that a word that is only the operator can be told from one with its target
 * attached.
 */
const REDIRECTION = /^(?:\d*|\{[A-Za-z_][A-Za-z0-9_]*\})(?:&>>|&>|>>|>&|>\||>|<<<|<<-|<<|<&|<>|<)/;

/** A word as the program gets it, and its start up to the first quote or escape. */
interface ShellWord {
  text: string;
  /** Only here can `>` or `<` be a redirection: a quoted one is an ordinary character. */
  bare: string;
}

/**
 * The words of each simple command in a line, as the shell would hand them on: quotes and
 * escapes taken off, split at an unquoted `;`, `|`, `&`, `(`, `)`, backtick or line break, and
 * a word ended where an unquoted `>` or `<` starts a redirection (`sudo>/dev/null`). An
 * `&` right after a bare `>` or `<`, or a `|` right after a bare `>`, is part of a redirection
 * (`2>&1`, `<&3`, `>|`) and splits nothing. An `&` before `>` still splits: bash reads `x &>y`
 * as a redirection, but a POSIX sh runs `x` in the background and `>y …` as a command of its
 * own, so both are looked at. Only for finding which programs a line starts; it runs nothing.
 */
function simpleCommands(line: string): ShellWord[][] {
  const commands: ShellWord[][] = [];
  let words: ShellWord[] = [];
  let word = "";
  let bare = "";
  let quoted = false;
  /** The last character added outside quotes and escapes, or "" when anything else came since. */
  let lastBare = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  const endWord = (): void => {
    if (inWord) words.push({ text: word, bare });
    word = "";
    bare = "";
    quoted = false;
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    const after = lastBare;
    lastBare = "";
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) word += line[++i] ?? "";
      else if (ch === '"') quote = null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      inWord = true;
    } else if (ch === "\\" && i + 1 < line.length) {
      word += line[++i] ?? "";
      quoted = true;
      inWord = true;
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if ((ch === "&" && (after === ">" || after === "<")) || (ch === "|" && after === ">")) {
      word += ch;
      if (!quoted) bare += ch;
      lastBare = ch;
    } else if (
      (ch === ">" || ch === "<") &&
      inWord &&
      (quoted || !/^(?:\d*|\{[A-Za-z_][A-Za-z0-9_]*\})[<>]*$/.test(bare))
    ) {
      // An unquoted `>` or `<` ends the word before it and starts a redirection, as the shell
      // reads `sudo>/dev/null`. Bare digits or `{fd}` just before it are the redirection's own
      // (`2>`), and so is the rest of its operator (`>>`, `<>`).
      endWord();
      word = ch;
      bare = ch;
      lastBare = ch;
      inWord = true;
    } else if (";|&()`\n\r".includes(ch)) {
      endCommand();
    } else {
      word += ch;
      if (!quoted) bare += ch;
      lastBare = ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/**
 * The program in a command line that runs another command, as it is named in a refusal
 * ("sudo", "bash -c", "find -exec"), or null. Such a program re-reads or hands on the words
 * it is given (`ssh` joins them into a remote command line, `xargs` splits its input at
 * spaces, a shell runs the text after `-c` or the text on its input), so single quotes no
 * longer keep a blank's value to one word. Read where a program stands: first in each simple
 * command, after any `NAME=value`, redirection (`2>/dev/null`, `> log`) and the shell's own
 * words such as `if` or `{`, by the last part of its path. A program named by a variable
 * (`$SHELL`) could be any of them, so it counts as one.
 */
function commandThatRunsAnother(command: string): string | null {
  for (const commandWords of simpleCommands(command)) {
    let at = 0;
    while (at < commandWords.length) {
      const { text, bare } = commandWords[at] ?? { text: "", bare: "" };
      const redirection = REDIRECTION.exec(bare)?.[0];
      if (redirection !== undefined) {
        // A word that is only the operator (`>`, `2>`, `<<`) takes the next word as its target.
        at += redirection === text ? 2 : 1;
      } else if (BEFORE_A_COMMAND.has(text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
        at += 1;
      } else {
        break;
      }
    }
    const words = commandWords.map((w) => w.text);
    const programWord = words[at] ?? "";
    if (programWord.startsWith("$")) return programWord;
    const program = programWord.split("/").pop() ?? "";
    const rest = words.slice(at + 1);
    // fish alone takes its code glued to the flag (`-c'…'`, `--command=…`): a POSIX shell
    // reads `-cfoo` as more option letters.
    const runsText = (w: string): boolean =>
      program === "fish"
        ? /^(?:-[A-Za-z]*?c|--command(?:=|$))/.test(w)
        : w === "--command" || /^-[A-Za-z]*c[A-Za-z]*$/.test(w);
    if (program === "su") return rest.some(runsText) ? "su -c" : "su";
    if (RUNS_ANOTHER.has(program)) return program;
    if (SHELLS.has(program) && rest.some(runsText)) return `${program} -c`;
    // `-s`: the shell reads its script from its input (`echo '…' | sh -s '{{x}}'`).
    if (SHELLS.has(program) && rest.some((w) => /^-[A-Za-z]*s[A-Za-z]*$/.test(w))) {
      return `${program} -s`;
    }
    const codeFlag = RUNS_CODE.get(programFamily(program));
    const flag =
      codeFlag === undefined
        ? undefined
        : rest.map((w) => codeFlag.exec(w)?.[0]).find((f) => f !== undefined);
    if (flag !== undefined) return `${program} ${flag}`;
    // With no script file, or `-` or `/dev/stdin` for one, a shell or interpreter runs the text
    // on its input (`echo … | sh`). A named script file is a script, not text it runs.
    if (SHELLS.has(program) || codeFlag !== undefined) {
      const script = scriptWord(rest);
      if (script === undefined) return program;
      if (script === "-" || script === "/dev/stdin") return `${program} ${script}`;
    }
    if (program === "find") {
      const action = rest.find((w) => FIND_RUNS.has(w));
      if (action !== undefined) return `find ${action}`;
    }
  }
  return null;
}

/** What came in as an event, by the kind the journal records (`event:<kind>`), in plain words. */
const EVENT_KINDS: Readonly<Record<string, string>> = {
  text: "a message or a job's output",
  screen: "a picture of the screen",
  audio: "sound",
  file: "a file dropped in",
  browser: "a web page",
  helper: "what a background helper read",
};

/**
 * The sources of foreign text as he may read them. The journal keeps internal tokens:
 * `unattributed:<latch>` for a latch with no tool to blame (after a restart, for one) and
 * `event:<kind>` for something that came in while no tool ran (a notification). Those stay
 * in the journal and are told in plain words here. Tools keep their names.
 */
function plainSources(sources: readonly string[]): string {
  const named = sources.flatMap((s) => {
    if (s.startsWith("unattributed:")) return [];
    if (!s.startsWith("event:")) return [s];
    const words = EVENT_KINDS[s.slice("event:".length)];
    return [words ? `something that came in (${words})` : "something that came in"];
  });
  const parts = [...new Set(named)];
  if (sources.some((s) => s.startsWith("unattributed:"))) {
    parts.push(
      "something earlier in this conversation whose source I can't trace (for example, from before a restart)",
    );
  }
  return parts.join(", ");
}

/**
 * Checks a draft before anything is built. Each refusal is a plain reason she can act on:
 * correct the draft, or tell him she could not save it. The tool-and-machine check is a
 * sanity bound, not proof (a command can run anything); the real safeguard is that he reads
 * every exact command before saying yes.
 */
export function checkSaveDraft(
  draft: SaveTaskDraft,
  journal: SavedTaskJournal,
  existingNames: readonly string[],
  options: { windows?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  const sources = journal.foreignTaintSources();
  if (sources.length > 0) {
    return refuse(
      `this conversation read text from outside your own machines (${plainSources(sources)}), so it can't be saved here. Do it again in a fresh conversation and save it then.`,
    );
  }
  const name = draft.name.trim();
  if (existingNames.some((n) => n.trim().toLowerCase() === name.toLowerCase())) {
    return refuse(`a task named "${name}" is already saved. Pick a different name.`);
  }
  if (name.length < 1 || name.length > 120) {
    return refuse("the name must be 1 to 120 characters.");
  }
  if (draft.description.length > 400) {
    return refuse("the description is longer than 400 characters. Make it shorter.");
  }
  if (draft.steps.length === 0 || draft.steps.length > MAX_STEPS) {
    return refuse(
      `a saved task needs 1 to ${MAX_STEPS} steps, and this has ${draft.steps.length}.`,
    );
  }

  const used = journal.entries().filter((e) => e.ok);
  for (const [i, step] of draft.steps.entries()) {
    // What a step is, and where it runs, is part of what he approves: a blank may fill in a
    // command or a path, never the tool, the action or the machine. Of a remote step only the
    // command and the path may vary. Checked first, so the reason is this one.
    const fixedKey = [
      ...(HAS_BLANK.test(step.tool) ? ["tool"] : []),
      ...Object.entries(step.args).flatMap(([key, value]) =>
        typeof value === "string" &&
        HAS_BLANK.test(value) &&
        (key === "action" ||
          key === "machine" ||
          (step.tool === TOOLS.remote && key !== "command" && key !== "path"))
          ? [key]
          : [],
      ),
    ][0];
    if (fixedKey !== undefined) {
      return refuse(
        `step ${i + 1} uses a blank for "${fixedKey}", which a saved task can't vary. Write the value itself.`,
      );
    }
    const label = `step ${i + 1} (${step.tool})`;
    if (
      FOREIGN_STEP_PREFIXES.some((p) => step.tool.startsWith(p)) ||
      step.tool === TOOLS.saveTask
    ) {
      return refuse(`${label} is not a kind of action a saved task can repeat.`);
    }
    if (!used.some((e) => e.tool === step.tool)) {
      return refuse(
        `${label} uses "${step.tool}", which was not used successfully in this conversation, so it can't be part of the saved task.`,
      );
    }
    const machine = step.args["machine"];
    if (
      step.tool === TOOLS.remote &&
      typeof machine === "string" &&
      !used.some((e) => e.tool === TOOLS.remote && e.args["machine"] === machine)
    ) {
      return refuse(
        `${label} is on the machine "${machine}", which was not used successfully in this conversation.`,
      );
    }
  }

  const blanks = draft.params ?? [];
  if (blanks.length > MAX_BLANKS) {
    return refuse(
      `a saved task can have at most ${MAX_BLANKS} blanks, and this has ${blanks.length}.`,
    );
  }
  const squash = (text: string): string => text.toLowerCase().replace(/[\s_-]+/g, "");
  if (blanks.some((p) => squash(p.name) === squash(name))) {
    return refuse(
      `the name "${name}" is a blank's name. Name the job the way he would ask for it, like "Tidy Downloads".`,
    );
  }
  const declared = new Set<string>();
  for (const p of blanks) {
    if (!BLANK_NAME.test(p.name) || p.name.length > 60 || FORBIDDEN_PARAM_NAMES.has(p.name)) {
      return refuse(
        `"${p.name}" is not a usable blank name. Use letters, digits and underscores, starting with a letter.`,
      );
    }
    if (declared.has(p.name)) return refuse(`the blank "${p.name}" is declared twice.`);
    if (p.description.length < 1 || p.description.length > 200) {
      return refuse(`the description of the blank "${p.name}" must be 1 to 200 characters.`);
    }
    declared.add(p.name);
  }
  const usedBlanks = new Set<string>();
  const windows = options.windows ?? process.platform === "win32";
  // Kept until the deletion check below has run, so a deletion in such a form hears the reason
  // that says how to write it instead; anything that check lets through is refused with this.
  let runsAnother: string | null = null;
  for (const [i, step] of draft.steps.entries()) {
    for (const [key, value] of Object.entries(step.args)) {
      if (typeof value !== "string") continue;
      for (const m of value.matchAll(BLANK_USE)) {
        const blank = m[1] ?? "";
        usedBlanks.add(blank);
        if (!declared.has(blank)) {
          return refuse(
            `step ${i + 1} uses {{${blank}}}, which is not one of the declared blanks.`,
          );
        }
        const isCommand =
          key === "command" && (step.tool === TOOLS.runCommand || step.tool === TOOLS.remote);
        // A local command on Windows runs in cmd.exe, where ' is an ordinary character: a value
        // with a space would split, and %NAME% or ^ in it would expand or escape. Until blanks
        // are quoted the Windows way, none goes inside one. A remote command runs in POSIX sh.
        if (isCommand && step.tool === TOOLS.runCommand && windows) {
          return refuse(
            "on Windows a blank can't be used inside a command yet, so this step can't vary. Write the value itself.",
          );
        }
        const runner: string | null =
          isCommand && runsAnother === null ? commandThatRunsAnother(value) : null;
        if (runner !== null) {
          runsAnother = `step ${i + 1} puts a blank inside a command that runs another command (${runner}), where quotes don't protect it.`;
        }
        const at = m.index;
        if (isCommand && !isWholeSingleQuotedWord(value, at, m[0].length)) {
          return refuse(
            `step ${i + 1} must write the blank inside single quotes, as '{{${blank}}}', so what is filled in cannot change the command. To add to it, put the extra part outside the quotes: '{{${blank}}}'/sub, not '{{${blank}}}/sub'.`,
          );
        }
      }
    }
  }
  for (const blank of declared) {
    if (!usedBlanks.has(blank))
      return refuse(`the blank "${blank}" is declared but no step uses it.`);
  }

  for (const [i, step] of draft.steps.entries()) {
    const command = step.args["command"];
    const runsCommand =
      typeof command === "string" &&
      (step.tool === TOOLS.runCommand ||
        (step.tool === TOOLS.remote && step.args["action"] === "run"));
    if (!runsCommand) continue;
    if (findDeleteHasUngroupedOr(command)) {
      return refuse(
        `step ${i + 1}'s find uses -o without \\( … \\) around the tests, so -delete would apply only to the last one. Put the tests inside \\( … \\).`,
      );
    }
    const asStep: WorkflowStep = {
      id: `draft-${i + 1}`,
      tier: "os_api",
      tool: step.tool,
      args: step.args,
      capability: "workflow.step",
    };
    // A blank that starts a path is used inside single quotes, where `~` and a relative
    // folder would mean something else (the daemon's own folder), so its example must be full.
    for (const [name, windowsOk] of pathBlankPlatforms([asStep], options.windows)) {
      const example = blanks.find((p) => p.name === name && p.type === "string")?.example;
      if (example !== undefined && !isFullPath(example, windowsOk)) {
        return refuse(`the example for "${name}" must be a full path, like ${EXAMPLE_FULL_PATH}.`);
      }
    }
    if (
      commandDeletes(command) &&
      deriveStepPreview(asStep, { windows: options.windows })?.kind === "none"
    ) {
      return refuse(
        `step ${i + 1} deletes files in a form I can't preview. Write it as one plain command, find '<folder>' <tests> -delete, or rm -- '<path>' …, with no pipes, ";" or "&&", so the preview can count what it would remove.`,
      );
    }
  }
  if (runsAnother !== null) return refuse(runsAnother);

  for (const { where, text } of draftStrings(draft)) {
    if (text.length > MAX_TEXT) {
      return refuse(
        `${where} is longer than ${MAX_TEXT} characters, and saving would cut it. Make it shorter.`,
      );
    }
    if (withoutSecrets(text) !== text) {
      return refuse(
        `${where} contains what looks like a secret (a key, token or password), which can't be saved.`,
      );
    }
  }
  return { ok: true };
}

export interface SaveTaskToolDeps {
  /** Read at the moment of the call, never kept: a latch may have turned on since. */
  journal: () => SavedTaskJournal;
  recorder: WorkflowRecorder;
  runner: WorkflowRunner;
  policyContext: () => PolicyContext;
  /** The `params` JSON schema of a tool she can call, or undefined if there is no such tool. */
  toolParams: (tool: string) => unknown;
  /** Whether a local command runs under Windows rules (default: this PC). A remote one never does. */
  windows?: boolean;
  /**
   * Whether anyone could answer the save prompt (default: the host has someone to ask). Her
   * `ask` answers no at once when nobody can, and that no is not his.
   */
  canAsk?: () => boolean;
}

/**
 * Required arguments a tool's own handler fills in when they are absent, so a draft may
 * leave them out. Read from the handlers: `run_command` shows `input.why || "Running a
 * command"`. Every other required argument of an own-machine tool (`remote.action`,
 * `read_file.path`) is used as given, and a draft without it would fail on every re-run.
 */
const TOOL_FILLS_ITSELF: Readonly<Record<string, ReadonlySet<string>>> = {
  [TOOLS.runCommand]: new Set(["why"]),
};

/**
 * Whether each step's arguments fit that tool's own parameter schema, with every `{{blank}}`
 * filled by its example (or a stand-in of its declared type), as text, the way the runner
 * fills it. Without this a draft can carry a key the tool ignores or a number where text
 * belongs, and only fail when it is re-run.
 */
export function checkStepArguments(
  draft: SaveTaskDraft,
  toolParams: (tool: string) => unknown,
): { ok: true } | { ok: false; reason: string } {
  const blanks = new Map((draft.params ?? []).map((p) => [p.name, p]));
  const standIn = (name: string): string | number | boolean => {
    const p = blanks.get(name);
    if (p?.type === "number") {
      const n = Number(p.example);
      return p.example !== undefined && p.example.trim() !== "" && Number.isFinite(n) ? n : 1;
    }
    if (p?.type === "boolean") return p.example === "false" ? false : true;
    return p?.example ?? "x";
  };
  // Always as text, even a whole-value blank of a number type: that is how the runner fills
  // it, so a step that needs a number there would fail on every run.
  const fill = (value: string | number | boolean): string | number | boolean =>
    typeof value === "string"
      ? value.replace(BLANK_USE, (_m, name: string) => String(standIn(name)))
      : value;
  for (const [i, step] of draft.steps.entries()) {
    const params = toolParams(step.tool);
    if (params === undefined) {
      return {
        ok: false,
        reason: `step ${i + 1} uses "${step.tool}", which I can't check, so it can't be saved.`,
      };
    }
    const filled = Object.fromEntries(Object.entries(step.args).map(([k, v]) => [k, fill(v)]));
    const result = validateToolArguments(hardenJsonSchema(params), filled);
    for (const error of result.errors) {
      const m = /^params\.([^:]+): (.*)$/.exec(error);
      const key = m?.[1] ?? "";
      const what = m?.[2] ?? error;
      if (what.startsWith("required parameter is missing")) {
        // Only an argument the tool's own handler fills in when it is absent may be left out.
        if (TOOL_FILLS_ITSELF[step.tool]?.has(key)) continue;
        return {
          ok: false,
          reason: `step ${i + 1} (${step.tool}) is missing "${key}", which ${step.tool} needs.`,
        };
      }
      if (what.startsWith("unknown parameter")) {
        return {
          ok: false,
          reason: `step ${i + 1} (${step.tool}) has an argument "${key}" that ${step.tool} doesn't take.`,
        };
      }
      const expected = /^expected ([a-z|]+),/.exec(what)?.[1];
      return {
        ok: false,
        reason: expected
          ? `step ${i + 1} (${step.tool}): "${key}" must be ${expected === "integer" || expected === "array" || expected === "object" ? "an" : "a"} ${expected}.`
          : `step ${i + 1} (${step.tool}): "${key}" is not an allowed value (${what}).`,
      };
    }
  }
  return { ok: true };
}

/** Which of his own machines' tools produced text in this conversation, e.g. "run_command, remote on pve". */
function ownMachineSources(journal: SavedTaskJournal): string {
  const names = new Set<string>();
  for (const e of journal.entries()) {
    if (!e.ok || !OWN_MACHINE_TOOLS.has(e.tool)) continue;
    const machine = e.args["machine"];
    names.add(
      e.tool === TOOLS.remote && typeof machine === "string" ? `remote on ${machine}` : e.tool,
    );
  }
  return names.size > 0 ? [...names].join(", ") : "your own machines";
}

type BlankValue = string | number | boolean;

/** The value each blank takes for the preview, or the name of the first blank with no usable one. */
function exampleValues(
  draft: SaveTaskDraft,
): { values: Record<string, BlankValue> } | { missing: string } {
  const values: Record<string, BlankValue> = {};
  const pattern = new RegExp(SAVED_TASK_PARAM_PATTERN);
  for (const p of draft.params ?? []) {
    const raw = p.example;
    if (raw === undefined) return { missing: p.name };
    if (p.type === "string") {
      // A root as the example would make the save-time listing read a whole drive.
      if (raw.length > 200 || !pattern.test(raw) || isWholeRootValue(raw)) {
        return { missing: p.name };
      }
      values[p.name] = raw;
    } else if (p.type === "number") {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n)) return { missing: p.name };
      values[p.name] = n;
    } else {
      if (raw !== "true" && raw !== "false") return { missing: p.name };
      values[p.name] = raw === "true";
    }
  }
  return { values };
}

function buildSpec(draft: SaveTaskDraft, base: WorkflowSpec): WorkflowSpec {
  const blanks = draft.params ?? [];
  const params = blanks.map((p) => ({
    name: p.name,
    type: p.type,
    description: p.description,
    required: true,
    ...(p.type === "string" ? { pattern: SAVED_TASK_PARAM_PATTERN } : {}),
    // Kept so the tool she calls later can show what the blank looked like this time.
    ...(p.example !== undefined ? { example: p.example } : {}),
  }));
  const properties = Object.fromEntries(
    params.map((p) => [
      p.name,
      {
        type: p.type,
        description: p.description,
        ...(p.pattern ? { pattern: p.pattern } : {}),
      },
    ]),
  );
  return WorkflowSpecSchema.parse({
    ...base,
    params,
    paramsSchema: { type: "object", properties, required: params.map((p) => p.name) },
    status: "proposed",
    untrusted: true,
    ratifiedAt: null,
  });
}

/** What he is shown for the rules today, and the exact actions, as plain text. */
async function describeForApproval(
  deps: SaveTaskToolDeps,
  draft: SaveTaskDraft,
  wf: WorkflowSpec,
): Promise<string> {
  const lines: string[] = [];
  if (draft.description) lines.push(draft.description, "");
  lines.push("Once saved, it will be offered as a task from now on.", "");

  const blanks = draft.params ?? [];
  if (blanks.length > 0) {
    lines.push("Blanks (filled in each time):");
    for (const p of blanks) {
      lines.push(
        `- ${p.name} (${p.type}): ${p.description}${p.example !== undefined ? ` - this time: ${p.example}` : ""}`,
      );
    }
    lines.push("");
  }

  const examples = exampleValues(draft);
  const values = "values" in examples ? examples.values : {};
  // Without an example for every blank the exact text is the template; say so.
  const exact = await deps.runner
    .previewSpec(wf, values, { policyContext: deps.policyContext })
    .catch(() => null);
  lines.push("Exact steps:");
  wf.steps.forEach((s, i) => {
    const p = exact?.steps[i];
    // The template keeps every field (the machine too) with {{blank}} left in.
    const text =
      p?.ok && p.exactAction
        ? p.exactAction
        : describeWorkflowInvocation({ tool: s.tool ?? "", input: s.args });
    lines.push(
      `${i + 1}. ${text}${p && !p.ok && p.reason ? ` (could not be checked: ${p.reason})` : ""}`,
    );
  });
  lines.push("");

  if ("missing" in examples) {
    lines.push(`preview not run: no usable example for ${examples.missing}`);
  } else {
    lines.push(...(await runListings(deps, wf, values)));
  }
  return lines.join("\n");
}

/** Runs the read-only listings the gate allows without asking, and says what each found. */
async function runListings(
  deps: SaveTaskToolDeps,
  wf: WorkflowSpec,
  values: Record<string, BlankValue>,
): Promise<string[]> {
  const windows = deps.windows ?? process.platform === "win32";
  const original = await deps.runner
    .previewSpec(wf, values, { policyContext: deps.policyContext })
    .catch(() => null);
  // Judged on what each step would run with this time's values filled in, as at run time: a
  // step only looks when that is provably read-only (`callOnlyLooks`). One that could not be
  // planned may change something.
  const onlyLooks = new Set(
    (original?.steps ?? []).flatMap((p) =>
      p.ok && p.invocation && callOnlyLooks(p.invocation.tool, p.invocation.input, { windows })
        ? [p.stepId]
        : [],
    ),
  );
  const changing = wf.steps.filter((s) => !onlyLooks.has(s.id));
  if (changing.length === 0) return ["Nothing in it changes anything."];
  const changingIds = new Set(changing.map((s) => s.id));
  const { spec, previewOf } = buildPreviewWorkflow(wf, { windows });
  const listed = new Set(previewOf.values());
  const notes: string[] = [];
  const items: PreviewSummaryItem[] = [];
  const exactOf = new Map<string, string>();
  original?.steps.forEach((p) => {
    if (p.exactAction) exactOf.set(p.stepId, p.exactAction);
  });
  // A step that may change something and has no listing is shown with "no preview possible".
  for (const s of changing) {
    if (!listed.has(s.id)) {
      items.push({
        stepId: s.id,
        exactAction: exactOf.get(s.id) ?? s.tool ?? s.id,
        preview: "none",
      });
    }
  }
  if (spec.steps.length > 0) {
    const asks = await deps.runner
      .previewSpec(spec, values, { policyContext: deps.policyContext })
      .catch(() => null);
    const outcomes = await runPreviewListings({
      runner: deps.runner,
      task: wf,
      preview: { spec, previewOf },
      params: values,
      policyContext: deps.policyContext,
      approveStep: async () => false,
    });
    for (const [idx, outcome] of outcomes.entries()) {
      if (!changingIds.has(outcome.taskStepId)) continue;
      const exactAction = exactOf.get(outcome.taskStepId) ?? outcome.taskStepId;
      if (asks?.steps[idx]?.decision === "ask") {
        notes.push(`${exactAction}: not run: looking there needs your OK`);
      } else if (!outcome.ok) {
        notes.push(`${exactAction}: the preview failed (${outcome.reason})`);
      } else {
        items.push({ stepId: outcome.taskStepId, exactAction, preview: outcome.summary });
      }
    }
  }
  const out: string[] = [];
  if (items.length > 0) out.push(formatPreviewSummary(wf.name, items));
  const ranAll = items.filter((i) => i.preview !== "none");
  if (ranAll.length > 0 && ranAll.every((i) => i.preview !== "none" && i.preview.lines === 0)) {
    out.push("nothing matches now (expected right after doing it)");
  }
  out.push(...notes);
  // A step that could not be checked might still change something; never say it does not.
  if (original === null || original.steps.some((p) => !p.ok)) {
    out.push("Some steps could not be checked, so read each command.");
  }
  return out;
}

/**
 * `save_task`: she drafts the steps of a task he just confirmed went right as rules with
 * blanks; code checks the draft, saves it as a proposed workflow, shows him what the rules
 * select today, and asks once. Only his yes saves and ratifies it.
 */
export function createSaveTaskTool(
  host: ToolHost,
  deps: SaveTaskToolDeps,
): ChatSessionModelFunctions {
  return {
    [TOOLS.saveTask]: defineChatSessionFunction({
      description:
        "Save the steps you just did as a task he can ask for again, but only after he has confirmed it went right. Write the steps as rules with blanks (one find ... -delete, not 400 single deletes), using {{blank}} for what changes each time, and always inside single quotes in a command: '{{folder}}'. Give each blank an example, the value used this time. He is shown every exact action and asked once.",
      params: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              'What the job is, the way he would ask for it (e.g. "Tidy Downloads"); never a blank\'s name.',
          },
          description: {
            type: "string",
            description: "What it does, in his words, so you can recognise 'do that again'.",
          },
          params: {
            type: "array",
            description: "The blanks: what changes from one run to the next.",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                type: { enum: ["string", "number", "boolean"] },
                description: { type: "string" },
                example: { type: "string", description: "The value used this time." },
              },
              required: ["name", "type", "description"],
            },
          },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tool: { type: "string" },
                args: {
                  type: "object",
                  description: "The tool's arguments, with {{blank}} where it varies.",
                  // Without this the grammar admits only `{}`: node-llama-cpp reads a missing
                  // additionalProperties as "no keys allowed". Same values as `ArgValue` (node-llama-cpp spells a union oneOf, not anyOf).
                  additionalProperties: {
                    oneOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
                  },
                },
              },
              required: ["tool", "args"],
            },
          },
        },
        required: ["name", "description", "steps"],
      },
      handler: guarded<unknown>(
        host,
        TOOLS.saveTask,
        () => "Saving a task",
        async (raw) => {
          const parsed = SaveTaskDraftSchema.safeParse(raw);
          if (!parsed.success) {
            return `That failed: the draft is not complete (${parsed.error.issues[0]?.message ?? "bad shape"}). Give name, description, params and steps with tool and args.`;
          }
          const draft = parsed.data;
          // Read now, not earlier: a latch may have turned on since this tool was built.
          const journal = deps.journal();
          const existing = (await deps.recorder.list()).map((w) => w.name);
          const checked = checkSaveDraft(draft, journal, existing, { windows: deps.windows });
          if (!checked.ok) return `That failed: ${checked.reason}`;
          const argsChecked = checkStepArguments(draft, deps.toolParams);
          if (!argsChecked.ok) return `That failed: ${argsChecked.reason}`;

          const name = draft.name.trim();
          const outsideText = journal.anyOutsideText();
          // A command step with no why would show him the runner's internal id; give it a plain one.
          const steps = draft.steps.map((s) =>
            (s.tool === TOOLS.runCommand || s.tool === TOOLS.remote) && !s.args["why"]
              ? { ...s, args: { ...s.args, why: `Part of the saved task "${name}".` } }
              : s,
          );
          const compiled = await deps.recorder.compileLiveTraceToWorkflow(
            { name, description: draft.description, mode: "agent_run" },
            steps.map((s) => ({
              tool: s.tool,
              args: s.args,
              ok: true,
              readOutsideText: outsideText,
            })),
          );
          if (compiled.recordedSteps !== draft.steps.length) {
            return "That failed: some steps cannot be part of a saved task (the recorder skips them), so nothing was saved.";
          }
          const changedArgs = compiled.spec.steps.findIndex((s, i) =>
            Object.entries(steps[i]?.args ?? {}).some(([k, v]) => s.args[k] !== v),
          );
          if (changedArgs >= 0) {
            return `That failed: step ${changedArgs + 1} would have been changed in saving (something was cut or hidden), so nothing was saved.`;
          }
          const proposed = buildSpec(draft, compiled.spec);
          try {
            await deps.recorder.saveNew(proposed);
          } catch (err) {
            return `That failed: ${err instanceof Error ? err.message : String(err)}`;
          }

          let saved = false;
          try {
            const detail = await describeForApproval(deps, draft, proposed);
            const outsideLine = outsideText
              ? `\n\nIt read output from: ${ownMachineSources(journal)}.`
              : "";
            const yes = await host.ask({
              title: `Save "${name}" as a task?`,
              detail: `${detail}${outsideLine}`,
              note: null,
              sensitive: false,
              rememberable: false,
              risk: "modify",
            });
            if (!yes) {
              const canAsk = deps.canAsk ?? ((): boolean => !host.nobodyToAsk);
              return canAsk()
                ? "Not saved: the user said no."
                : "Not saved: nobody could answer at the PC.";
            }
            const updated = await deps.runner.ratifyWorkflow(proposed.id);
            const marked = withSavedTaskMarker(
              updated,
              updated.provenanceClass === "outside_tainted",
            );
            await deps.recorder.save(marked);
            saved = true;
            return `Saved "${name}". Next time, ask for it and I'll run it, showing what it would change first.`;
          } catch (err) {
            return `That failed: ${err instanceof Error ? err.message : String(err)}`;
          } finally {
            // Nothing stays half-saved: a no, an error or a failed ratification removes it.
            if (!saved) await deps.runner.removeWorkflow(proposed.id).catch(() => false);
          }
        },
      ),
    }),
  } as ChatSessionModelFunctions;
}
