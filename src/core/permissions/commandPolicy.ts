import { readFile, stat } from "node:fs/promises";
import { aboutSize, HELPER_MODELS, helperModelSizeMb } from "../helperModels.ts";
import { isNetworkPath, withLinkMemo } from "../pathIdentity.ts";
import {
  ANOTHER_MACHINE_REASON,
  BROAD_REASON,
  classifyCommand,
  CMD_SEVERAL_COMMANDS_NOTE,
  cmdLauncherIn,
  cmdLauncherReason,
  cmdRunsSeveralCommands,
  commandReachesAnotherMachine,
  DANGEROUS_REASON,
  GIT_CONTROL_REASON,
  gitHooksNamed,
  gitProgramInLine,
  gitProgramReason,
  OWN_CLI_REASON,
  OWN_CLI_UNKNOWN_REASON,
  plantedProgramReason,
  programInItsFolder,
  runsOwnCli,
  SENSITIVE_REASON,
  touchesGitControl,
} from "../riskRules.ts";
import { gitRunsProgramIn, isReadOnlyCommand } from "../shell.ts";
import { compareText } from "../textDiff.ts";
import { checkToolCallExclusions, ExclusionBlockedError } from "./exclusionCheck.ts";
import {
  HER_PROGRAM,
  TOOLS_DEF,
  VISUAL_TAINT_REASON_HEAD,
  VISUAL_TAINT_REASON_TAIL,
} from "./toolsAndSets.ts";
import type { CommandEffect, CommandJudgment, PolicyContext, RequestSummary, Verdict } from "./types.ts";

/** A question that is put every time and never answered by an earlier yes. */
export function askEveryTime(reason: string, unseenProgram?: string): Verdict {
  return {
    decision: "ask",
    sensitive: true,
    rememberable: false,
    reason,
    commandRisk: "sensitive",
    ...(unseenProgram ? { unseenProgram } : {}),
  };
}

/** For a path on another machine, or one that leads there. */
export function onAnotherMachine(): Verdict {
  return { decision: "ask", sensitive: true, rememberable: false, reason: ANOTHER_MACHINE_REASON };
}

/** Whether a command only looks, the one way every part of the app decides it. */
export async function judgeCommand(
  command: string,
  context: PolicyContext,
): Promise<CommandJudgment> {
  const own = await runsOwnCli(command, context.workspace);
  const lookingWords = isReadOnlyCommand(command);
  const gitProgram = lookingWords
    ? await gitRunsProgramIn(command, context.workspace)
    : await gitProgramInLine(command, context);
  const planted = await programInItsFolder(command, context);
  const launcher = cmdLauncherIn(command, context);
  const onlyLooks =
    lookingWords &&
    gitProgram === null &&
    planted === null &&
    launcher === null &&
    own !== "program" &&
    own !== "unknown";
  return { own, onlyLooks, gitProgram, planted, launcher };
}

/** What a command may change, judged as the permission rules judge it. */
export async function commandEffectImpl(
  command: string,
  context: PolicyContext,
): Promise<CommandEffect> {
  const { own, onlyLooks, gitProgram, planted, launcher } = await withLinkMemo(() =>
    judgeCommand(command, context),
  );
  return {
    onlyLooks,
    unseenProgram:
      gitProgram ??
      (planted !== null
        ? `a program in its own folder (${planted})`
        : launcher !== null
          ? `the program cmd.exe's ${launcher} runs`
          : own === "program" || own === "unknown"
            ? HER_PROGRAM
            : null),
  };
}

/** The verdict on a command, and any repository git hooks named. */
export async function commandVerdict(command: string, context: PolicyContext): Promise<Verdict> {
  const ruled = await commandRuleVerdict(command, context);
  if (ruled.decision !== "ask") return ruled;
  const verdict =
    ruled.rememberable !== false && cmdRunsSeveralCommands(command, context)
      ? { ...ruled, rememberable: false, reason: `${ruled.reason}\n${CMD_SEVERAL_COMMANDS_NOTE}` }
      : ruled;
  const hooks = await gitHooksNamed(command, context);
  if (hooks.length === 0) return verdict;
  return {
    ...verdict,
    reason: `${verdict.reason}\nThis repository has git hooks, programs git runs by itself on some commands: ${hooks.join(", ")}.`,
  };
}

async function commandRuleVerdict(command: string, context: PolicyContext): Promise<Verdict> {
  const commandRisk = await classifyCommand(command, context);
  const strongest = (verdict: Verdict): Verdict =>
    commandRisk === "dangerous" && verdict.decision === "ask"
      ? { ...verdict, commandRisk, reason: `${DANGEROUS_REASON}\n${verdict.reason}` }
      : verdict;
  if (commandReachesAnotherMachine(command, context)) {
    return strongest(askEveryTime(ANOTHER_MACHINE_REASON));
  }
  const { own, onlyLooks, gitProgram, planted, launcher } = await judgeCommand(command, context);
  if (own === "program") return strongest(askEveryTime(OWN_CLI_REASON, HER_PROGRAM));
  if (planted !== null) {
    return strongest(
      askEveryTime(plantedProgramReason(planted), `a program in its own folder (${planted})`),
    );
  }
  if (launcher !== null) {
    return strongest(
      askEveryTime(cmdLauncherReason(launcher), `the program cmd.exe's ${launcher} runs`),
    );
  }
  if (own === "code" && !onlyLooks) return strongest(askEveryTime(OWN_CLI_REASON));
  if (commandRisk === "sensitive") return askEveryTime(SENSITIVE_REASON);
  if (commandRisk !== "dangerous") {
    if (own === "unknown") return askEveryTime(OWN_CLI_UNKNOWN_REASON, HER_PROGRAM);
    if (!onlyLooks && (await touchesGitControl(command, context))) {
      return askEveryTime(GIT_CONTROL_REASON);
    }
    if (gitProgram !== null) {
      return askEveryTime(
        gitProgramReason(gitProgram),
        `what its git settings name (${gitProgram})`,
      );
    }
  }
  switch (commandRisk) {
    case "broad":
      return { decision: "ask", sensitive: true, reason: BROAD_REASON, commandRisk };
    case "dangerous":
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: DANGEROUS_REASON,
        commandRisk,
      };
    case "opaque":
      return {
        decision: "ask",
        sensitive: false,
        reason:
          "This command works out file names as it runs, so it is not clear up front what it will touch.",
        commandRisk,
      };
    case "plain":
      if (onlyLooks) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "This command can change things on your computer.",
        commandRisk,
      };
  }
}

/**
 * True when this command, run by her directly, would need no question; null when only the
 * folders it reads could not all be looked at within `patienceMs`.
 */
export async function runsWithoutAskingImpl(
  command: string,
  context: PolicyContext,
  patienceMs?: number,
): Promise<boolean | null> {
  const keeps = await keepsToPrivacyRules(command, context, patienceMs);
  if (keeps === false) return false;
  const { decision } = await withLinkMemo(() => commandVerdict(command, context));
  return decision === "allow" ? keeps : false;
}

/** False for a command the user's own privacy rules refuse, or want asked about; null: not known. */
async function keepsToPrivacyRules(
  command: string,
  context: PolicyContext,
  patienceMs?: number,
): Promise<boolean | null> {
  try {
    const input = { command };
    const doubt = await checkToolCallExclusions(TOOLS_DEF.runCommand, input, context, patienceMs);
    return doubt === null ? true : doubt.unfinished ? null : false;
  } catch (error) {
    if (error instanceof ExclusionBlockedError) return false;
    throw error;
  }
}

/** What the user is told before she looks at the screen. */
export function lookReason(pictureModel: "here" | "not-allowed" | "to-download"): string {
  const sees = "She will see everything on your screen right now.";
  const name = HELPER_MODELS.florence2.name;
  const size = `${aboutSize(helperModelSizeMb("florence2"))} from Hugging Face`;
  if (pictureModel === "not-allowed") {
    return `${sees} Nothing leaves this computer, and nothing is downloaded. Her picture model (${name}) is not on this computer, so she will read the text on the screen but may not be able to describe what it shows. You can allow its one-time download (${size}) in Settings under "Helper models".`;
  }
  if (pictureModel === "to-download") {
    return `${sees} What she sees stays on this computer. Her picture model (${name}) is not on this computer yet: you allowed its download, so it is fetched first (${size}).`;
  }
  return `${sees} Nothing leaves this computer.`;
}

export function visualTaintReason(context: PolicyContext, actionDesc: string): string {
  const src = context.visualTaintSource ? ` (${context.visualTaintSource})` : "";
  return `${VISUAL_TAINT_REASON_HEAD}${src}${VISUAL_TAINT_REASON_TAIL} Confirm before ${actionDesc}.`;
}

/** How a write is shown to the user: where, and what changes in the file. */
export async function saveSummary(target: string, content: string): Promise<RequestSummary> {
  let diffText: string | null = null;
  let diffNote: string | null = `${content.length} characters.`;
  if (isNetworkPath(target)) return { title: "Save this file?", detail: target, note: diffNote };
  try {
    const info = await stat(target).catch(() => null);
    if (info?.isFile() && info.size <= 200_000) {
      const prevBytes = await readFile(target);
      if (!prevBytes.includes(0)) {
        const cmp = compareText(prevBytes.toString("utf8"), content, {
          context: 2,
          maxLines: 60,
        });
        diffText = cmp.same ? "(no line changes)" : cmp.text;
        diffNote = cmp.same
          ? `Same contents as current file (${content.length} characters).`
          : `${content.length} characters (+${cmp.added} / -${cmp.removed} lines vs existing file).`;
      }
    } else if (!info) {
      const cmp = compareText("", content, { context: 2, maxLines: 40 });
      diffText = cmp.text;
      diffNote = `New file (${content.length} characters, ${cmp.added} line${cmp.added === 1 ? "" : "s"}).`;
    }
  } catch {
    // Diff preview is best-effort; fallback note above suffices.
  }
  return {
    title: "Save this file?",
    detail: target,
    note: diffNote,
    ...(diffText !== null ? { diff: diffText } : {}),
  };
}
