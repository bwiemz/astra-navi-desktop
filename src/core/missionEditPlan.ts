import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { decodeTextFile, MAX_EDITABLE_FILE_BYTES } from "./editableText.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { sha256Text } from "./missionDiff.ts";
import type { LineSpan } from "./missionLineRefs.ts";
import { extractValuesFromSourceText, MAX_REPORT_KEYS } from "./missionReports.ts";
import {
  applySurgicalEditToText,
  firstBrokenLine,
  type ReportLineKind,
  type ReportLineSelection,
  type SurgicalFileEdit,
} from "./missionSurgicalEdits.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { isPrivatePath, isSensitivePath } from "./riskRules/pathRiskRules.ts";

/**
 * What a mission step would write (`src/core/missionEditPlan.ts`).
 *
 * The approval card and the worker both call `planEdits`, so the change a person approves is the
 * change that is made. Planning only reads; it never writes.
 */

export type FileText = { readonly ok: true; readonly text: string | null } | { readonly ok: false; readonly error: string };

/** The files a plan may look at. A missing file reads as null. */
export interface MissionFiles {
  /** A key that is the same for two spellings of one file. */
  identify(relativePath: string): string;
  readTarget(relativePath: string): FileText;
  readSource(relativePath: string): FileText;
}

export interface PlannedChange {
  readonly relativePath: string;
  /** Null when the step creates the file. */
  readonly beforeText: string | null;
  readonly afterText: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly edits: readonly SurgicalFileEdit[];
  /** Files whose text goes into this one. */
  readonly sourcePaths: readonly string[];
  /** What the reader of the approval card should know. */
  readonly notes: readonly string[];
}

export type EditPlan =
  | {
      readonly ok: true;
      /** One entry per file that would get different text. */
      readonly changes: readonly PlannedChange[];
      /** Files that already are the way the step wants them. */
      readonly unchanged: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

/** The state of one file before and after an approved step. */
export interface ApprovedChange {
  readonly relativePath: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
}

export function openMissionFiles(options: {
  readonly root: string;
  /** Absolute, real path of a file inside the mission's folders; throws for any other. */
  readonly resolvePath: (path: string) => string;
  readonly exclusionPolicy?: ExclusionPolicy;
}): MissionFiles {
  const { root, exclusionPolicy } = options;
  const absolute = (path: string): string => (isAbsolute(path) ? path : join(root, path));
  const realRoot = ((): string => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  /** The path as named and the file it leads to: a link must not make an excluded file readable. */
  const spellings = (path: string): string[] => {
    const named = resolve(absolute(path));
    return [...new Set([named, options.resolvePath(named)])];
  };
  const read = (path: string, spelled: readonly string[]): FileText => {
    const file = spelled[spelled.length - 1] ?? "";
    try {
      const info = statSync(file);
      if (info.isDirectory()) return { ok: false, error: `"${path}" is a folder, not a file.` };
      if (!info.isFile()) return { ok: false, error: `"${path}" is not an ordinary file, so I left it alone.` };
      if (info.size > MAX_EDITABLE_FILE_BYTES) return decodeTextFile(new Uint8Array(MAX_EDITABLE_FILE_BYTES + 1), path);
      return decodeTextFile(readFileSync(file), path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { ok: true, text: null };
      return { ok: false, error: `I could not open "${path}" (${code ?? "unknown error"}).` };
    }
  };
  const kept = (spelled: readonly string[]): boolean =>
    spelled.some((p) => isNetworkPath(p) || exclusionPolicy?.isExcluded({ path: p }) === true);
  return {
    identify: (path) => options.resolvePath(resolve(absolute(path))),
    readTarget: (path) => {
      const spelled = spellings(path);
      return kept(spelled)
        ? { ok: false, error: `"${path}" is on the list of files Astra does not open, so I left it alone.` }
        : read(path, spelled);
    },
    readSource: (path) => {
      const spelled = spellings(path);
      if (kept(spelled)) {
        return { ok: false, error: `"${path}" is on the list of files Astra does not open, so I did not read it and wrote no report.` };
      }
      // The report is a new, ordinary file: what a private file holds must not end up in it.
      if (spelled.some((p) => NAMES_SECRETS_RE.test(p.replace(/^.*[/\\]/, "")) || isSensitivePath(p) || isPrivatePath(p, { workspace: realRoot }))) {
        return { ok: false, error: `"${path}" looks like a file with passwords, keys or private data, so I did not read it and wrote no report.` };
      }
      return read(path, spelled);
    },
  };
}

/** "Chrome Passwords.csv", "api_keys.txt", "my-secret.txt": files whose name says what must not get into a report. */
const NAMES_SECRETS_RE =
  /(?:^|[^a-z])(?:(?:passwords|passwd|passphrases|passw\u00f6rter|secrets|credentials|creds|(?:api|access|private|ssh)[ _-]?keys|(?:recovery|backup|security|2fa|otp|login)[ _-]?codes?|(?:wallet|recovery|backup|crypto)[ _-]?(?:seeds?|phrases?|words|keys?|mnemonics?)|seed[ _-]?(?:phrases?|words)|logins)(?:[^a-z]|$)|(?:password|passwort|passphrase|pw|pins?|secret|credential|keys|(?:api|access|private|ssh|secret)[ _-]?key)\.(?:txt|md|csv|tsv|json|ya?ml|toml|ini|cfg|conf|log|env|xml)$)/i;

/** Works out the text every file of a step would have afterwards, or why the step can't be done. */
export function planEdits(
  edits: readonly SurgicalFileEdit[],
  files: MissionFiles,
): EditPlan {
  interface Draft {
    readonly relativePath: string;
    readonly before: string | null;
    text: string | null;
    readonly edits: SurgicalFileEdit[];
    readonly sources: Set<string>;
    readonly notes: string[];
  }
  const drafts = new Map<string, Draft>();
  for (const edit of edits) {
    const name = edit.relativePath;
    const id = files.identify(name);
    let draft = drafts.get(id);
    if (!draft) {
      const now = files.readTarget(name);
      if (!now.ok) return now;
      draft = { relativePath: name, before: now.text, text: now.text, edits: [], sources: new Set(), notes: [] };
      drafts.set(id, draft);
    }
    if (edit.op === "extract_report") {
      if (!edit.sourcePath) return { ok: false, error: `Nothing says what to report on, so I did not write "${name}".` };
      const source = files.readSource(edit.sourcePath);
      if (!source.ok) return source;
      const text = drafts.get(files.identify(edit.sourcePath))?.text ?? source.text;
      if (text === null) return { ok: false, error: `I could not find "${edit.sourcePath}", so there is nothing to report on; no report was written.` };
      const report = extractValuesFromSourceText(text, edit.sourcePath, name, edit.extractKeys, edit.extractPattern, edit.select);
      if (!report.ok) return report;
      draft.sources.add(edit.sourcePath);
      draft.notes.push(...report.notes);
      const broken = firstBrokenLine(draft.text, report.content, edit.keepLines ?? []);
      if (broken > 0) {
        return { ok: false, error: `This would change line ${broken} of "${name}", which you asked me to leave alone; file left untouched.` };
      }
      draft.text = report.content;
    } else {
      const next = applySurgicalEditToText(draft.text, edit);
      if (!next.ok) return next;
      draft.text = next.nextContent;
      draft.notes.push(...(next.notes ?? []));
    }
    draft.edits.push(edit);
  }

  const changes: PlannedChange[] = [];
  const unchanged: string[] = [];
  for (const draft of drafts.values()) {
    if (draft.text === null || draft.text === draft.before) {
      unchanged.push(draft.relativePath);
      continue;
    }
    changes.push({
      relativePath: draft.relativePath,
      beforeText: draft.before,
      afterText: draft.text,
      beforeSha256: draft.before === null ? null : sha256Text(draft.before),
      afterSha256: sha256Text(draft.text),
      edits: draft.edits,
      sourcePaths: [...draft.sources],
      notes: draft.notes,
    });
  }
  return { ok: true, changes, unchanged };
}

/** True when a plan makes exactly the changes that were approved. */
export function isApprovedPlan(changes: readonly ApprovedChange[], approved: readonly ApprovedChange[]): boolean {
  return (
    changes.length === approved.length &&
    approved.every((a) =>
      changes.some((c) => c.relativePath === a.relativePath && c.beforeSha256 === a.beforeSha256 && c.afterSha256 === a.afterSha256),
    )
  );
}

/** True when every approved file already has the approved text, as after a restart in mid-step. */
export function isAlreadyApplied(approved: readonly ApprovedChange[], files: MissionFiles): boolean {
  return (
    approved.length > 0 &&
    approved.every((a) => {
      const now = files.readTarget(a.relativePath);
      return now.ok && now.text !== null && sha256Text(now.text) === a.afterSha256;
    })
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isLineNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
const isSpan = (v: unknown): v is LineSpan => Array.isArray(v) && v.length === 2 && isLineNumber(v[0]) && isLineNumber(v[1]) && v[1] >= v[0];
const isSpans = (v: unknown): v is LineSpan[] => Array.isArray(v) && v.length > 0 && v.every(isSpan);
const isKind = (v: unknown): v is ReportLineKind => v === "lines" || v === "errors" || v === "warnings" || v === "failures" || v === "todos";

const MAX_EDIT_PATH_CHARS = 240;

export type EditSpecs = { readonly ok: true; readonly edits: readonly SurgicalFileEdit[] } | { readonly ok: false; readonly error: string };

/**
 * Reads the edits stored with a step. One that is not understood fails the step: carrying out the
 * others would do something else than what was planned.
 */
export function readEditSpecs(raw: unknown): EditSpecs {
  if (raw === undefined || raw === null) return { ok: true, edits: [] };
  const bad = (why: string): EditSpecs => ({ ok: false, error: `I could not read what this step should change (${why}), so I left everything alone.` });
  if (!Array.isArray(raw)) return bad("no list of edits");
  const edits: SurgicalFileEdit[] = [];
  for (const rec of raw as readonly unknown[]) {
    if (!isRecord(rec)) return bad("an edit without details");
    const named = rec["relativePath"] ?? rec["path"];
    const relativePath = typeof named === "string" ? named.trim() : "";
    if (!relativePath || relativePath.length > MAX_EDIT_PATH_CHARS) return bad("no usable file name");
    const op = rec["op"] ?? "write";
    const text = (key: string): string | undefined => (typeof rec[key] === "string" ? rec[key] : undefined);
    const content = text("content");
    const keep = isSpans(rec["keepLines"]) ? { keepLines: rec["keepLines"] } : {};
    for (const [key, valid] of [["lineNumber", isLineNumber], ["lineRange", isSpan], ["lineSpans", isSpans], ["keepLines", isSpans]] as const) {
      if (rec[key] !== undefined && !valid(rec[key])) return bad(`${key} of "${relativePath}"`);
    }
    const lines = {
      ...(isLineNumber(rec["lineNumber"]) ? { lineNumber: rec["lineNumber"] } : {}),
      ...(isSpan(rec["lineRange"]) ? { lineRange: rec["lineRange"] } : {}),
      ...(isSpans(rec["lineSpans"]) ? { lineSpans: rec["lineSpans"] } : {}),
      ...keep,
    };
    if (op === "replace_text") {
      const find = text("find");
      const replace = text("replace");
      const contextKey = text("contextKey")?.trim();
      if (find === undefined || replace === undefined) return bad(`what to replace in "${relativePath}"`);
      edits.push({
        op,
        relativePath,
        find,
        replace,
        ...(contextKey ? { contextKey } : {}),
        ...(rec["first"] === true ? { first: true } : {}),
        ...(rec["whole"] === true ? { whole: true } : {}),
        ...(rec["orSetting"] === true ? { orSetting: true } : {}),
        ...(rec["quoted"] === true ? { quoted: true } : {}),
        ...(text("asksWhich") ? { asksWhich: text("asksWhich") } : {}),
        ...lines,
      });
    } else if (op === "set_value") {
      const key = text("key");
      const value = text("value");
      if (value === undefined) return bad(`the new value in "${relativePath}"`);
      edits.push({ op, relativePath, ...(key ? { key } : {}), value, ...(rec["quoted"] === true ? { quoted: true } : {}), ...lines });
    } else if (op === "replace_line") {
      const expectedOld = text("expectedOld");
      if (!isLineNumber(rec["lineNumber"]) || content === undefined) return bad(`the line to replace in "${relativePath}"`);
      edits.push({ op, relativePath, lineNumber: rec["lineNumber"], content, ...(expectedOld !== undefined ? { expectedOld } : {}), ...keep });
    } else if (op === "extract_report") {
      const keys = Array.isArray(rec["extractKeys"])
        ? rec["extractKeys"].filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        : [];
      if (keys.length > MAX_REPORT_KEYS) return bad(`more than ${MAX_REPORT_KEYS} things for "${relativePath}"`);
      const sourcePath = text("sourcePath")?.trim();
      const extractPattern = text("extractPattern")?.trim();
      const select = readSelection(rec["select"]);
      if (rec["select"] !== undefined && !select) return bad(`which lines go into "${relativePath}"`);
      edits.push({
        op,
        relativePath,
        ...(sourcePath ? { sourcePath } : {}),
        ...(keys.length > 0 ? { extractKeys: keys } : {}),
        ...(extractPattern ? { extractPattern } : {}),
        ...(select ? { select } : {}),
        instruction: text("instruction")?.slice(0, 400) ?? "",
        ...keep,
      });
    } else if ((op === "append" || op === "write") && content !== undefined) {
      edits.push(op === "append" ? { op, relativePath, content } : { op, relativePath, content, ...keep });
    } else {
      return bad(op === "delete" ? `deleting "${relativePath}" is not something a mission does` : `"${String(op).slice(0, 40)}" for "${relativePath}"`);
    }
  }
  return { ok: true, edits };
}

function readSelection(raw: unknown): ReportLineSelection | readonly ReportLineSelection[] | undefined {
  if (Array.isArray(raw)) {
    const all = (raw as readonly unknown[]).slice(0, MAX_REPORT_KEYS).map(readOneSelection);
    return all.length > 0 && all.every((s) => s !== undefined) ? all : undefined;
  }
  return readOneSelection(raw);
}

function readOneSelection(raw: unknown): ReportLineSelection | undefined {
  if (!isRecord(raw) || !Array.isArray(raw["kinds"])) return undefined;
  const kinds = raw["kinds"].filter(isKind);
  if (kinds.length === 0) return undefined;
  return {
    kinds,
    ...(raw["end"] === "first" || raw["end"] === "last" ? { end: raw["end"] } : {}),
    ...(isLineNumber(raw["count"]) ? { count: raw["count"] } : {}),
    ...(isSpans(raw["spans"]) ? { spans: raw["spans"] } : {}),
  };
}
