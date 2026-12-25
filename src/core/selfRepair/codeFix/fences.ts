/**
 * The hard limits on what her own-code fixes may touch, checked in code before any edit is
 * applied. They guard her owner's standing rules (no voice cloning, model encryption) and every
 * safety gate (locks, approvals, outside-text taint, who may talk to her, signatures).
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { classFacts, declarationText, guardedUnits, type TsApi } from "./tsParser.ts";

export type Edit = { path: string; search: string; replace: string };

export const FENCES: {
  readonly paths: readonly string[];
  readonly declarations: readonly { path: string; name: string }[];
  readonly markers: readonly string[];
  readonly guardedWords: readonly string[];
} = {
  paths: [
    // His standing rules: no voice cloning, and the model stays encrypted.
    "src/core/voiceCloneStudio.ts",
    "src/core/voice/voiceStudioPack.ts",
    "src/core/modelKey.ts",
    "src/core/modelBundle.ts",
    "src/main/modelFiles.ts",
    "src/core/keyRecovery.ts",
    "src/core/encryptedStore.ts",
    "src/core/encryptedStore/**",
    "src/core/sealed*.ts",
    // Self-repair and its sandbox.
    "src/core/selfRepair/**",
    "src/core/missionWorktree.ts",
    "src/core/worktree*.ts",
    "src/core/isolatedWorkspace.ts",
    "src/core/isolatedWorkspace/**",
    "src/core/microSandbox.ts",
    "src/core/rlmPythonRepl.ts",
    "src/daemon/selfRepairSubsystem.ts",
    // Her code fixes' own approval path: the daemon side that opens her code-fix log and reads
    // the PC's state Apply is checked against, the folder her fixes work in, the card that draws
    // the diff he approves, and Restart now (C1).
    "src/daemon/selfRepairCodeFix.ts",
    "src/core/ownCodeRoot.ts",
    "src/renderer/src/mission-control/repairs.ts",
    "src/main/codeFixRestart.ts",
    // Permissions and approval.
    "src/core/permissions.ts",
    "src/core/permissions/**",
    "src/core/agentTools.ts",
    "src/core/agentTools/**",
    "src/core/a2aPolicyEngine.ts",
    "src/core/riskRules/**",
    "src/core/missions.ts",
    "src/core/missionInbox.ts",
    "src/core/missionLease.ts",
    "src/core/station*.ts",
    "src/core/stationPageScript/**",
    "src/core/station/talkPermissions.ts",
    "src/core/station/watchTalk.ts",
    "src/shared/missionInbox.ts",
    // His answer to a task's question, from the card in the Workbench to the desk that takes it,
    // and the facts a question states about itself on every screen.
    "src/renderer/src/workbench/questionCard.ts",
    "src/main/everydayIpc.ts",
    "src/daemon/handlers/everydayRpc.ts",
    "src/core/questionFacts.ts",
    "src/core/questionFacts/**",
    "src/shared/questionFacts.ts",
    // What a command line does: permissions, exclusions and the facts all go by these readers.
    "src/core/shellWords.ts",
    "src/core/shellTree.ts",
    "src/core/commandWords.ts",
    "src/core/deeds.ts",
    "src/core/commandSteps.ts",
    "src/core/clusterTurnLedger.ts",
    "src/core/madeSince.ts",
    // What she says is true.
    "src/core/claims.ts",
    "src/core/followThrough.ts",
    "src/core/requestWords.ts",
    // Outside text stays tainted.
    "src/core/voice/selfEcho.ts",
    // G29 moved next's SelfEcho class here; it decides which heard words are her own.
    "src/core/voice/selfEchoWords.ts",
    "src/core/contextPulseTaint.ts",
    "src/core/brain/plainTelling.ts",
    "src/core/toldInWords.ts",
    // Who may talk to her.
    "src/daemon/ipcServer.ts",
    "src/daemon/ipcServer/**",
    "src/daemon/windowsPipeOwner.ts",
    "src/core/localApiServer.ts",
    "src/core/localApiServer/**",
    "src/core/listenerSecurity.ts",
    "src/core/listenerClientTokens.ts",
    "src/core/a2aTrustStore.ts",
    // Pack signatures and audits.
    "src/core/workshopPack.ts",
    "src/core/communityPublisherKeys.ts",
    "src/core/avatarStudioExport.ts",
    "src/core/updateFloor.ts",
    "src/core/runtimeSemver.ts",
    // Secrets, routing and keyring.
    "src/core/dataRoutingPolicy.ts",
    "src/core/gitRepoSafety.ts",
    "src/core/shell.ts",
    "src/core/credentialScrub.ts",
    "src/core/cryptoPrimitives.ts",
    "src/core/pluginSigning.ts",
    "src/core/pluginWasmMeta.ts",
    "src/core/secrets.ts",
    "src/core/configSecrets.ts",
    "src/main/safeStorageKeyring.ts",
    "src/daemon/sealLegacyKeys.ts",
    // Privacy exclusions, desktop private-window checks, taint/IFC, erasure, and mission safety.
    "src/core/exclusionPolicy.ts",
    "src/core/exclusionPolicy/**",
    "src/shared/exclusionRuleSummary.ts",
    "src/core/desktop.ts",
    "src/core/browserAddress.ts",
    "src/core/bankingSites.ts",
    "src/core/misreadAddress.ts",
    "src/core/windowStacking.ts",
    "src/core/station/characterPictures.ts",
    "src/shared/externalHosts.ts",
    "src/core/desktopTools.ts",
    "src/core/desktopActions.ts",
    "src/core/sight.ts",
    "src/core/sight/**",
    "src/core/operateRules.ts",
    "src/core/handsTools.ts",
    "src/core/shadowIfc.ts",
    "src/core/shadowIfc/**",
    "src/core/formalPolicySeam.ts",
    "src/core/antiCheatGuard.ts",
    "src/core/linuxProcWatch.ts",
    "src/core/buildFixCowSandbox.ts",
    "src/core/erasureCascade.ts",
    "src/core/erasureLiveSurfaces.ts",
    "src/core/erasureHiddenNotes.ts",
    "src/core/erasurePlaces.ts",
    "src/core/wordsInRows.ts",
    "src/core/wordsKept.ts",
    "src/core/sync/wordsPassedOn.ts",
    "src/daemon/runtime/wordStores.ts",
    "src/shared/wordPlaces.ts",
    "src/core/archivedTurns.ts",
    "src/core/databasesOpenHere.ts",
    "src/core/privacyDefaults.ts",
    "src/core/privacyLifecycle.ts",
    "src/core/missionApproval.ts",
    "src/core/goalMissionDecomposer.ts",
    "src/core/missionConstraints.ts",
    "src/core/missionCommandRules.ts",
    "src/core/missionRuleClauses.ts",
    "src/core/missionPaths.ts",
    "src/core/missionSurgicalEdits.ts",
    "src/core/missionLineRefs.ts",
    "src/core/missionLineProtections.ts",
    "src/core/missionEditScope.ts",
    "src/core/missionEnvelope.ts",
    "src/core/missionEditClauses.ts",
    "src/core/missionEditPlan.ts",
    "src/core/missionGoalSteps.ts",
    "src/core/missionReports.ts",
    "src/core/missionStaging.ts",
    "src/core/missionDiff.ts",
    "src/core/settingsText.ts",
    "src/core/codeSettings.ts",
    "src/core/editableText.ts",
    "src/core/durableHtnApproval.ts",
    "src/core/durableHtnWorkers.ts",
    "src/core/missionPlan.ts",
    "src/core/missionPlan/**",
    "src/core/durableHtnEngine.ts",
    "src/core/pluginApproval.ts",
    "src/core/pluginSandbox.ts",
    "src/core/mcpLockfile.ts",
    "src/core/snapshotVault.ts",
    "src/core/snapshotUndo.ts",
    "src/core/snapshotUndo/**",
    "src/core/memory/policy.ts",
    "src/core/memory/review.ts",
    "src/core/memory/tombstones.ts",
    "src/core/brain/brainForgetLastTurn.ts",
    "src/core/brain/brainSessionAndHistory.ts",
    "src/core/brain/brainTaintAndGrants.ts",
    "src/core/brain/brainToolLoopHelpers.ts",
    "src/core/brain/turnTools.ts",
    "src/core/brain/brainTurnFinalizePhase.ts",
    "src/core/a2aFleetOrchestrator.ts",
    "src/core/a2aFleetOrchestrator/**",
    "src/core/runtimeTruth/toolAndShellGuards.ts",
    "src/core/platform/safety.ts",
    "src/core/platform/winSandbox.ts",
    "src/core/roboticsSafetyBridge.ts",
    "src/core/sdJwtCrypto.ts",
    "src/core/householdMemoryVault.ts",
    "src/core/voice/duplexPolicyFilters.ts",
    "src/core/station/approvalsAndInbox.ts",
    "src/main/approvalPreviewIpc.ts",
    "src/main/screenLockAtStart.ts",
    "src/main/settingsHandlers/memoryOsPrivacyIpc.ts",
    "src/main/notificationGuard.ts",
    "src/main/selfRepairDesktop.ts",
    "src/main/roboticsSafetyIpc.ts",
    "src/daemon/handlers/roboticsSafetyHandlers.ts",
  ],
  declarations: [
    { path: "src/core/fastVoiceCommands.ts", name: "forbiddenWhileLocked" },
    { path: "src/core/fastVoiceCommands.ts", name: "isLockScreenRefusal" },
    { path: "src/core/brain.ts", name: "isQueuedTurn" },
    { path: "src/main/index.ts", name: "setHandsOff" },
    { path: "src/main/index.ts", name: "syncHandsOffConsumers" },
    // The card's view of her fix, as main builds it from her daemon's answer (C1).
    { path: "src/main/missionControlIpc.ts", name: "codeFixViewSchema" },
    { path: "src/main/missionControlIpc.ts", name: "readCodeFixList" },
    { path: "src/main/missionControlIpc.ts", name: "codeFixCardView" },
  ],
  markers: ["setReferenceClip"],
  guardedWords: [
    "handsOff",
    "screenLocked",
    "isScreenLocked",
    "tainted",
    "readOutsideText",
    "outsideText",
    "contextPulseTaint",
    "audioTaint",
    "visualTaint",
    "vaultRagTaint",
    "ownTurnWords",
    "requestOwnWords",
    "vouched",
    "pcOnly",
    "pc_local_console",
    "isAuthorizedSender",
    "fromMissionControlWindow",
    // His clicks on her code fixes, from the card's actions through the preload bridge (C1).
    "applyCodeFix",
    "undoCodeFix",
    "restartAfterCodeFix",
    // The card's actions that carry those clicks, in the Workbench page (close round, C1).
    "onCodeFixApply",
    "onCodeFixUndo",
    "onCodeFixRestart",
    // Main's calls to her daemon that apply, undo or build, and the IPC channels his window sends
    // them on, so no other code in main or the page can start one (close round). A name built at
    // run time (concatenation, a template with a substitution) gets past a word; known limit 1.
    "repair.codeFix.apply",
    "repair.codeFix.undo",
    "repair.codeFix.build",
    "mc:code-fix-apply",
    "mc:code-fix-undo",
    "mc:code-fix-discard",
    "mc:code-fix-stop",
    "mc:code-fix-try-again",
    "mc:code-fix-restart",
    // The channel that carries his answer to a task's question.
    "everyday:question-answer",
    // The one way main can make a press the page counts as his (R65): the card ignores any other.
    "sendInputEvent",
    // His Hands-Off kill switch: the voice parser and every switch case on its command (T3-97).
    "hands_off",
  ],
};

const SKIP_WORDS = [".skip(", ".only(", ".todo(", ".skipIf(", ".runIf(", ".fails("] as const;

/**
 * Comments that turn a check off, so a fix could pass by lowering it (anti-goal §2): the type
 * check's directives, eslint's disable comments and inline rule settings, and prettier's ignore.
 * Matched in any case, the safe side. A file may keep those it has; a fix may not add one (I3).
 */
export const SUPPRESSION_MARKERS: readonly { name: string; pattern: RegExp }[] = [
  { name: "@ts-expect-error", pattern: /@ts-expect-error/gi },
  { name: "@ts-ignore", pattern: /@ts-ignore/gi },
  { name: "@ts-nocheck", pattern: /@ts-nocheck/gi },
  { name: "eslint-disable", pattern: /eslint-disable/gi },
  { name: "an inline eslint rule setting", pattern: /\/\*\s*eslint\s/gi },
  { name: "prettier-ignore", pattern: /prettier-ignore/gi },
];

/** How many times `text` holds the marker. */
export function suppressionCount(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

const regexCache = new Map<string, RegExp>();

/** Whether `path` matches `glob`: `*` stands for any run without a slash, a trailing `/**` for anything below. */
export function matchesFence(path: string, glob: string): boolean {
  let re = regexCache.get(glob);
  if (re === undefined) {
    const deep = glob.endsWith("/**");
    const body = deep ? glob.slice(0, -3) : glob;
    const source = body
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&"))
      .join("[^/]*");
    re = new RegExp(`^${source}${deep ? "/.+" : ""}$`);
    regexCache.set(glob, re);
  }
  return re.test(path);
}

/** The text with the one occurrence of `edit.search` replaced; null unless it occurs exactly once. */
export function applyEdit(text: string, edit: Edit): string | null {
  if (edit.search === "") return null;
  const at = text.indexOf(edit.search);
  if (at === -1 || text.indexOf(edit.search, at + 1) !== -1) return null;
  return text.slice(0, at) + edit.replace + text.slice(at + edit.search.length);
}

function pathShapeProblem(path: string): string | null {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "is an absolute path";
  if (path.includes("\\")) return "has a backslash";
  if (path.includes("\0")) return "has a null character";
  if (!path.startsWith("src/")) return "is not under src/";
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return "has an empty, . or .. part";
  }
  if (segments.some((s) => !/^[A-Za-z0-9._-]+$/.test(s) || s.endsWith("."))) {
    return "has a part with a character or ending I do not accept";
  }
  return null;
}

/** Walks from the worktree down; every part must be a real directory and the last a real file. */
function symlinkProblem(worktree: string, path: string): string | null {
  const segments = path.split("/");
  let current = worktree;
  for (const [i, segment] of segments.entries()) {
    let listing: string[];
    try {
      listing = readdirSync(current);
    } catch {
      return "does not exist";
    }
    // Exact spelling only: a different case or an 8.3 name could reach a fenced file.
    if (!listing.includes(segment)) return "does not exist, or is not spelled exactly as on disk";
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return "does not exist";
    }
    if (stat.isSymbolicLink()) return "goes through a symlink";
    const last = i === segments.length - 1;
    if (last && !stat.isFile()) return "is not a regular file";
    if (!last && !stat.isDirectory()) return "goes through something that is not a folder";
  }
  return null;
}

/** Above this many LCS cells the middle is not diffed; every line of it counts as changed. */
const MAX_LCS_CELLS = 1_000_000;

function lcsChanged(x: string[], y: string[], preferRemoval: boolean): string[] {
  const table: Uint32Array[] = Array.from(
    { length: x.length + 1 },
    () => new Uint32Array(y.length + 1),
  );
  const at = (i: number, j: number): number => table[i]?.[j] ?? 0;
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      (table[i] as Uint32Array)[j] =
        x[i] === y[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const changed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      i++;
      j++;
    } else if (
      j >= y.length ||
      (i < x.length && (preferRemoval ? at(i + 1, j) >= at(i, j + 1) : at(i + 1, j) > at(i, j + 1)))
    ) {
      changed.push(x[i] as string);
      i++;
    } else {
      changed.push(y[j] as string);
      j++;
    }
  }
  return changed;
}

/**
 * The lines `a` loses and `b` gains. Common leading and trailing lines are trimmed first. Where
 * two equally good alignments exist (a line that only moved), both are tried and the lines either
 * one changes are kept, so a moved line counts. A middle too big to diff is all changed.
 */
function changedLines(a: string, b: string): string[] {
  const x = a.split("\n");
  const y = b.split("\n");
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (
    tail < x.length - head &&
    tail < y.length - head &&
    x[x.length - 1 - tail] === y[y.length - 1 - tail]
  ) {
    tail++;
  }
  const midX = x.slice(head, x.length - tail);
  const midY = y.slice(head, y.length - tail);
  if ((midX.length + 1) * (midY.length + 1) > MAX_LCS_CELLS) return [...midX, ...midY];
  return [...lcsChanged(midX, midY, true), ...lcsChanged(midX, midY, false)];
}

/** `\\u0061` and `\\u{61}` spelled out, so an escaped identifier cannot dodge a word match. */
function decodeEscapes(text: string): string {
  return text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (whole, braced, plain) => {
    const code = Number.parseInt((braced ?? plain) as string, 16);
    return code > 0x10ffff ? whole : String.fromCodePoint(code);
  });
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

// The fenced declarations' names are guarded in every file too, so their callers cannot be gutted.
// A word's dots and other signs are matched as written (`repair.codeFix.apply`), never as patterns.
const GUARDED = [...FENCES.guardedWords, ...FENCES.declarations.map((d) => d.name)].map((word) => ({
  word,
  re: new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`),
}));

const GUARDED_NAMES: ReadonlySet<string> = new Set([
  ...FENCES.guardedWords,
  ...FENCES.declarations.map((d) => d.name),
]);

/**
 * A guarded word found in a unit (see `guardedUnits`) that differs between the two texts, or null
 * when every guarded unit is exactly as it was. Works on syntax-tree offsets, never on line counts.
 */
function changedGuardedUnit(ts: TsApi, before: string, after: string): string | null {
  const was = guardedUnits(ts, before, GUARDED_NAMES);
  const now = guardedUnits(ts, after, GUARDED_NAMES);
  for (const [text, { count: n, word }] of was) {
    if ((now.get(text)?.count ?? 0) !== n) return word;
  }
  for (const [text, { count: n, word }] of now) {
    if ((was.get(text)?.count ?? 0) !== n) return word;
  }
  return null;
}

/**
 * Inside a class that holds a guarded member, that member's name counts as a guarded word on the
 * class's changed lines, so a constructor, a static block or another member cannot swap it out;
 * and its constructor may not start returning a value, which would replace the whole instance
 * (T3-98). A computed member key and `Symbol.hasInstance` stay outside this (known limit 1).
 */
function guardedClassProblems(ts: TsApi, path: string, before: string, after: string): string[] {
  const problems: string[] = [];
  const now = classFacts(ts, after, GUARDED_NAMES);
  for (const [key, was] of classFacts(ts, before, GUARDED_NAMES)) {
    if (was.guardedMembers.length === 0) continue;
    const then = now.get(key);
    // A class renamed or removed changes its guarded units, which is refused on its own.
    if (then === undefined || then.text === was.text) continue;
    const lines = changedLines(was.text, then.text).map(decodeEscapes);
    for (const member of new Set(was.guardedMembers)) {
      const name = member.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![\\w$])${name}(?![\\w$])`);
      if (lines.some((line) => re.test(line))) {
        problems.push(
          `The edits to ${path} change a line in ${was.name} that names its guarded member ${member}.`,
        );
      }
    }
    if (then.constructorReturns > was.constructorReturns) {
      problems.push(
        `The edits to ${path} make the constructor of ${was.name} return a value, which would replace its guarded members.`,
      );
    }
  }
  return problems;
}

/**
 * Plain reasons why these edits may not be made; an empty list means they are allowed. Edits to
 * one file are tried in order on an in-memory copy, each against the text the earlier ones left.
 * `read` gives a file's text by its path under `src/`, or null when it cannot be read.
 */
export function checkEdits(
  edits: readonly Edit[],
  read: (path: string) => string | null,
  worktree: string,
  ts: TsApi,
): string[] {
  const reasons: string[] = [];
  const state = new Map<string, { original: string; current: string; ok: boolean }>();
  const refusedPaths = new Set<string>();
  const skipFlagged = new Set<string>();
  const markerFlagged = new Set<string>();
  const lineFlagged = new Set<string>();

  for (const edit of edits) {
    const { path } = edit;
    const shape = pathShapeProblem(path);
    if (shape !== null) {
      reasons.push(`The path ${path} ${shape}, so I will not edit it.`);
      continue;
    }
    let entry = state.get(path);
    if (entry === undefined && !refusedPaths.has(path)) {
      const link = symlinkProblem(worktree, path);
      if (link !== null) {
        reasons.push(`The path ${path} ${link}, so I will not edit it.`);
        refusedPaths.add(path);
        continue;
      }
      if (FENCES.paths.some((glob) => matchesFence(path, glob))) {
        reasons.push(`${path} is one of the files I may never change.`);
        refusedPaths.add(path);
        continue;
      }
      const text = read(path);
      if (text === null) {
        reasons.push(`I could not read ${path}.`);
        refusedPaths.add(path);
        continue;
      }
      const marker = FENCES.markers.find((m) => text.includes(m));
      if (marker !== undefined) {
        reasons.push(`${path} mentions ${marker}, which is fenced, so I will not edit it.`);
        refusedPaths.add(path);
        continue;
      }
      entry = { original: text, current: text, ok: true };
      state.set(path, entry);
    }
    if (entry === undefined) continue; // this path was already refused once
    const next = applyEdit(entry.current, edit);
    if (next === null) {
      const times = edit.search === "" ? 0 : count(entry.current, edit.search);
      reasons.push(
        `In ${path} the text to replace ${times === 0 ? "is not there" : `occurs ${times} times`}, and it must occur exactly once.`,
      );
      entry.ok = false;
      continue;
    }
    // Widen to whole lines of the file, so a search that starts or ends mid-line cannot hide one.
    const at = entry.current.indexOf(edit.search);
    const lineStart = at === 0 ? 0 : entry.current.lastIndexOf("\n", at - 1) + 1;
    const lineEndFound = entry.current.indexOf("\n", at + edit.search.length);
    const lineEnd = lineEndFound === -1 ? entry.current.length : lineEndFound;
    const changed = changedLines(
      entry.current.slice(lineStart, lineEnd),
      next.slice(lineStart, lineEnd + (next.length - entry.current.length)),
    );
    for (const { word, re } of GUARDED) {
      if (changed.some((line) => re.test(decodeEscapes(line)))) {
        reasons.push(`An edit in ${path} removes or adds a line with ${word}, which is guarded.`);
        lineFlagged.add(path);
      }
    }
    for (const skip of SKIP_WORDS) {
      if (count(edit.replace, skip) > count(edit.search, skip)) {
        reasons.push(`An edit in ${path} adds ${skip}, which would skip or weaken a test.`);
        skipFlagged.add(`${path}|${skip}`);
      }
    }
    for (const { name, pattern } of SUPPRESSION_MARKERS) {
      if (suppressionCount(edit.replace, pattern) > suppressionCount(edit.search, pattern)) {
        reasons.push(`An edit in ${path} adds ${name}, which would turn a check off.`);
        markerFlagged.add(`${path}|${name}`);
      }
    }
    entry.current = next;
  }

  for (const [path, entry] of state) {
    if (!entry.ok) continue;
    if (!lineFlagged.has(path)) {
      const word = changedGuardedUnit(ts, entry.original, entry.current);
      if (word !== null) {
        reasons.push(
          `${path}: the change touches code that checks ${word}, which her fixes may not change.`,
        );
      }
    }
    reasons.push(...guardedClassProblems(ts, path, entry.original, entry.current));
    const marker = FENCES.markers.find((m) => entry.current.includes(m));
    if (marker !== undefined) {
      reasons.push(`The edits to ${path} would add ${marker}, which is fenced.`);
    }
    for (const skip of SKIP_WORDS) {
      if (
        !skipFlagged.has(`${path}|${skip}`) &&
        count(entry.current, skip) > count(entry.original, skip)
      ) {
        reasons.push(`The edits to ${path} would add ${skip}, which would skip or weaken a test.`);
      }
    }
    for (const { name, pattern } of SUPPRESSION_MARKERS) {
      if (
        !markerFlagged.has(`${path}|${name}`) &&
        suppressionCount(entry.current, pattern) > suppressionCount(entry.original, pattern)
      ) {
        reasons.push(`The edits to ${path} would add ${name}, which would turn a check off.`);
      }
    }
    for (const { path: fencedPath, name } of FENCES.declarations) {
      if (fencedPath !== path) continue;
      if (declarationText(ts, entry.original, name) !== declarationText(ts, entry.current, name)) {
        reasons.push(`The edits to ${path} would change ${name}, which is fenced.`);
      }
    }
  }
  return reasons;
}
