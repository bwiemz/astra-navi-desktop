import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { TOOLS } from "./permissions.ts";
import type { SavedTaskJournal } from "./savedTaskJournal.ts";
import { computeWorkflowDigest, type WorkflowSpec } from "./workflowRecorder.ts";
import { languageOfMessage } from "./writtenIn.ts";

/** The marker a saved task carries (the schema lives with the workflow spec). */
export type SavedTaskMarker = NonNullable<WorkflowSpec["savedTask"]>;

/**
 * What a blank value may look like when a saved task is re-run: one line with no quote,
 * backtick, `$`, `;`, `&`, `|`, `<`, `>`, backslash or line break. Blanks go into shell
 * commands, so anything that could end the quoted text is refused. No length is written in
 * the pattern: the runner's regex checker refuses a repeat range above 64, so `{1,200}`
 * would make every run of a saved task fail before it started.
 */
export const SAVED_TASK_PARAM_PATTERN = "^[^'\"`$;&|<>\\\\\\r\\n]+$";

/**
 * Whether a blank's value is a whole drive or folder root: `/`, `\`, `.`, `..`, or a drive
 * letter with or without its slash, however it is spelled (`//`, `/.`, `/home/..`, `./`,
 * `../`, and on Windows `C:/.`, `C:\..` or `.\`). A saved `find` filled in with one would act
 * on the whole system, and the pattern above lets all of these through (or would, but for the
 * backslash).
 */
export function isWholeRootValue(value: string, windows = process.platform === "win32"): boolean {
  const v = value.trim();
  if (v === "") return false;
  if (v === "/" || v === "\\" || v === "." || v === ".." || /^[A-Za-z]:[\\/]?$/.test(v)) {
    return true;
  }
  const rootish = (n: string): boolean => n === "/" || n === "." || n === "..";
  // `normalize` keeps a separator at the end (`./`, `../`): it is taken off before comparing,
  // from after the root only, so `/` and `C:\` stay themselves.
  const p = posix.normalize(v);
  const pRoot = p.startsWith("/") ? "/" : "";
  if (rootish(pRoot + p.slice(pRoot.length).replace(/(?<!\/)\/+$/, ""))) return true;
  if (!windows) return false;
  const n = win32.normalize(v);
  const { root } = win32.parse(n);
  const trimmed = root + n.slice(root.length).replace(/(?<![\\/])[\\/]+$/, "");
  return rootish(trimmed) || trimmed === root;
}

/**
 * Whether a path is written in full: from `/`; and, only where the command runs under
 * Windows rules (`windows`), from a drive (`C:\`, `C:/`) or `\\`. On Linux, and on any remote
 * machine, `C:/x` is a relative path. `~` is not: inside the single quotes a blank sits in, the shell does not expand it,
 * and a relative path would mean the daemon's own folder, not the one he meant. Not trimmed:
 * a leading space inside the quotes makes the path relative.
 */
export function isFullPath(value: string, windows = false): boolean {
  return windows ? /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value) : value.startsWith("/");
}

/** The example of a full path used in the messages that ask for one: the Downloads folder in his home. */
export function exampleFullPath(): string {
  return join(homedir(), "Downloads");
}

/** The reason given when a blank is filled in with one. */
export const rootBlankReason = (blank: string): string =>
  `the value for "${blank}" is a whole drive or folder root, which a saved task won't act on.`;

/**
 * Tools whose text comes from his own machines (his files, his commands, his other
 * computers). Outside text from these may be saved: he wrote or owns all of it.
 */
export const OWN_MACHINE_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.runCommand,
  TOOLS.findFiles,
  TOOLS.readFile,
  TOOLS.batchOrganize,
  TOOLS.remote,
]);

/**
 * How many worked calls on his own machines make `save_task` worth putting on offer even
 * when he has not said "save": about 400 tokens of every turn's window are spent on it.
 */
export const OWN_MACHINE_CALLS_THAT_OFFER_SAVE = 2;

/** Whether this conversation holds enough worked own-machine calls to put `save_task` on offer. */
export function hasWorkedOnOwnMachine(journal: SavedTaskJournal): boolean {
  return (
    journal.entries().filter((e) => e.ok && OWN_MACHINE_TOOLS.has(e.tool)).length >=
    OWN_MACHINE_CALLS_THAT_OFFER_SAVE
  );
}

/**
 * Tools whose text may have been written by someone else (web pages, messages, what is on
 * screen or in a lecture, the clipboard, his phone). A task that read from these is never
 * marked as own-machine.
 */
export const FOREIGN_TEXT_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.webSearch,
  TOOLS.readWebPage,
  TOOLS.research,
  TOOLS.notifications,
  TOOLS.lookAtScreen,
  TOOLS.listenToPc,
  TOOLS.browserTab,
  TOOLS.searchConnectors,
  TOOLS.summarizeLecture,
  TOOLS.activateSkill,
  TOOLS.clipboard,
  TOOLS.clipboardQuickAction,
  TOOLS.ideContext,
  TOOLS.phone,
  TOOLS.borrowPhoneCamera,
  TOOLS.agenda,
]);

/**
 * What he approved, as one fingerprint: the steps and checks (the workflow digest) plus the
 * rules for each blank. The workflow digest leaves the blanks' patterns out, yet the pattern
 * is what keeps shell syntax out of a blank at run time, so loosening one must make an
 * approved task stale.
 */
function savedTaskDigest(wf: WorkflowSpec): string {
  const blanks = wf.params.map((p) => ({
    name: p.name,
    type: p.type,
    required: p.required,
    pattern: p.pattern ?? null,
  }));
  return createHash("sha256")
    .update(`${computeWorkflowDigest(wf)}\n${JSON.stringify(blanks)}`)
    .digest("hex");
}

/**
 * Marks a ratified workflow as a task he approved in full, bound to the exact steps he
 * saw: the digest is taken now, so a later edit makes the marker stale.
 */
export function withSavedTaskMarker(
  wf: WorkflowSpec,
  ownMachineOutsideText: boolean,
): WorkflowSpec {
  if (!wf.ratifiedAt) {
    throw new Error("A task can be marked as saved only after he has approved it.");
  }
  return {
    ...wf,
    savedTask: {
      ownMachineOutsideText,
      approvedAt: wf.ratifiedAt,
      approvedDigest: savedTaskDigest(wf),
    },
  };
}

/**
 * Whether this is a task he saved here and it is still exactly what he approved: it carries
 * the marker, was not brought in from elsewhere, and its approval time and steps are the
 * ones the marker was taken over. Only then is she told "a task he saved", does it run
 * through the look-first path, and do its own-machine reads count as his. The digest is not
 * keyed, so it catches an edit, not a forgery; a marker can only come from a save prompt,
 * since import drops it.
 */
export function isSavedTask(wf: WorkflowSpec): boolean {
  const marker = wf.savedTask;
  return (
    marker !== undefined &&
    wf.imported !== true &&
    wf.provenanceClass !== "imported" &&
    wf.ratifiedAt === marker.approvedAt &&
    savedTaskDigest(wf) === marker.approvedDigest
  );
}

/**
 * Whether she may offer this workflow as a tool. One carrying a marker that no longer
 * holds (edited by hand after he approved it, or brought in from elsewhere) stays out
 * altogether. An outside-tainted one stays out unless it is a saved task whose outside text
 * came only from his own machines.
 */
export function isOfferableWorkflow(wf: WorkflowSpec): boolean {
  if (wf.status !== "active" || wf.untrusted === true) return false;
  if (wf.imported === true && !wf.ratifiedAt) return false;
  if (wf.savedTask !== undefined && !isSavedTask(wf)) return false;
  if (wf.provenanceClass !== "outside_tainted") return true;
  return isSavedTask(wf) && wf.savedTask?.ownMachineOutsideText === true;
}

/**
 * Whether the reply just given should end with an offer to save what she did. Once per
 * request, only after at least three calls that worked and at least one that changed
 * something, never after she ran a saved task, skill or `save_task` itself, and never when
 * any of it rested on text from outside his own machines.
 */
export function shouldOfferSave(journal: SavedTaskJournal): boolean {
  if (journal.offeredForRequest()) return false;
  const worked = journal.sinceLastRequest().filter((e) => e.ok);
  if (worked.length < 3 || !worked.some((e) => e.changed)) return false;
  const rerun = worked.some(
    (e) =>
      e.tool === TOOLS.saveTask || e.tool.startsWith("workflow:") || e.tool.startsWith("skill:"),
  );
  return !rerun && journal.foreignTaintSources().length === 0;
}

/** Her offer, in the language the conversation is in. */
export const SAVE_OFFER_LINES: Readonly<
  Record<"en" | "ja" | "zh" | "de" | "fr" | "es", string>
> = {
  en: "Did I get that right? If so, I can save it so next time it's one step.",
  ja: "これで合っていましたか？よければ保存して、次からはワンステップでできるようにします。",
  zh: "我做得对吗？如果对，我可以把它保存下来，下次一步就能完成。",
  de: "Hat das so gepasst? Dann kann ich es speichern, und beim nächsten Mal ist es ein einziger Schritt.",
  fr: "Est-ce que c'était bien ça ? Si oui, je peux l'enregistrer, et la prochaine fois ce sera fait en une étape.",
  es: "¿Lo he hecho bien? Si es así, puedo guardarlo para que la próxima vez sea un solo paso.",
};

/**
 * The offer for the language she is set to. Set to English, she answers in the language he writes
 * in, so her reply tells which it is. English for any she has no line for.
 */
export function saveOfferLine(language: string, reply = ""): string {
  if (language === "ja" || language === "zh") return SAVE_OFFER_LINES[language];
  const written = languageOfMessage(reply, "en");
  return written !== null && written in SAVE_OFFER_LINES
    ? SAVE_OFFER_LINES[written as keyof typeof SAVE_OFFER_LINES]
    : SAVE_OFFER_LINES.en;
}
