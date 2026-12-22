import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  BINARY_NON_TEXT_EXT_RE,
  extractMentionedFiles,
  FILE_PATH_TOKEN_SOURCE,
  PRONOUN_FILE_REF_RE,
  sanitizeRelativeWorkspacePath,
  stripWrappingQuotes,
} from "./missionConstraints.ts";

/**
 * Surgical Partial-Edit Parsing & Byte-Exact Application (`src/core/missionSurgicalEdits.ts`).
 *
 * Preserves every untouched line and line ending (LF/CRLF) byte-for-byte, supports contextual
 * single-line key matching (`contextKey`), refuses to overwrite binary assets or existing
 * source/config files without explicit full content, and separates read-source files from
 * report output destinations (`"Generate a report from Saved/Logs/MyGame.log"`).
 */

export type SurgicalFileEdit =
  | {
      readonly op: "write";
      readonly relativePath: string;
      readonly content: string;
    }
  | {
      readonly op: "replace_text";
      readonly relativePath: string;
      readonly find: string;
      readonly replace: string;
      readonly contextKey?: string;
      readonly all?: boolean;
    }
  | {
      readonly op: "replace_line";
      readonly relativePath: string;
      readonly lineNumber: number;
      readonly content: string;
      readonly expectedOld?: string;
    }
  | {
      readonly op: "append";
      readonly relativePath: string;
      readonly content: string;
    };

export interface ClauseEditResult {
  readonly edit?: SurgicalFileEdit;
  readonly editIntentOnly?: { readonly targetPath?: string; readonly instruction: string };
  readonly unspecifiedUpdate?: boolean;
  readonly readSourceFirst?: string;
}

const CONTEXT_FILLER_WORDS = new Set([
  "only", "the", "a", "an", "one", "value", "setting", "line", "version", "field",
  "property", "parameter", "param", "key", "entry", "token", "text", "string", "number",
  "flag", "in", "of", "on", "inside", "within", "for", "from", "to",
]);

const GENERATED_REPORT_NAME_RE =
  /(?:^|\/)(?:mission-report|report|summary|notes?|changelog|audit-report|research-summary|ue-build-report|unity-audit-report|final-report)[^/]*\.(?:md|txt)$/i;

/**
 * Applies a surgical file edit preserving every untouched line and line ending byte-for-byte.
 * Never fabricates or clobbers content when a target pattern, contextKey, or line is missing.
 */
export function applySurgicalEditToText(
  existing: string | null,
  edit: SurgicalFileEdit,
): { readonly ok: true; readonly nextContent: string; readonly changed: boolean } | { readonly ok: false; readonly error: string } {
  if (edit.op === "write") {
    return { ok: true, nextContent: edit.content, changed: existing !== edit.content };
  }
  if (edit.op === "replace_text") {
    if (existing === null) {
      return { ok: false, error: `Cannot replace text in missing file "${edit.relativePath}".` };
    }
    if (!edit.find) {
      return { ok: false, error: `Refused empty find pattern for replace_text on "${edit.relativePath}".` };
    }
    if (edit.contextKey && edit.contextKey.trim().length > 0) {
      const ctxKey = edit.contextKey;
      const tokens = existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
      let matchedAny = false;
      const nextTokens = tokens.map((rawLine) => {
        if (matchedAny && !edit.all) return rawLine;
        if (rawLine.includes(ctxKey) && rawLine.includes(edit.find)) {
          matchedAny = true;
          return edit.all
            ? rawLine.split(edit.find).join(edit.replace)
            : rawLine.replace(edit.find, () => edit.replace);
        }
        return rawLine;
      });
      if (!matchedAny) {
        return {
          ok: false,
          error: `Target text "${edit.find.slice(0, 80)}" near "${ctxKey.slice(0, 80)}" not found in "${edit.relativePath}"; file left untouched.`,
        };
      }
      const nextContent = nextTokens.join("");
      return { ok: true, nextContent, changed: nextContent !== existing };
    }
    if (!existing.includes(edit.find)) {
      return {
        ok: false,
        error: `Target text "${edit.find.slice(0, 80)}" not found in "${edit.relativePath}"; file left untouched.`,
      };
    }
    const nextContent = edit.all
      ? existing.split(edit.find).join(edit.replace)
      : existing.replace(edit.find, () => edit.replace);
    return { ok: true, nextContent, changed: nextContent !== existing };
  }
  if (edit.op === "replace_line") {
    if (existing === null) {
      return { ok: false, error: `Cannot replace line ${edit.lineNumber} in missing file "${edit.relativePath}".` };
    }
    if (!Number.isInteger(edit.lineNumber) || edit.lineNumber < 1) {
      return { ok: false, error: `Invalid line number ${String(edit.lineNumber)} for "${edit.relativePath}".` };
    }
    const tokens = existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
    if (edit.lineNumber > tokens.length) {
      return {
        ok: false,
        error: `Line ${edit.lineNumber} out of range for "${edit.relativePath}" (${tokens.length} line(s)); file left untouched.`,
      };
    }
    const rawLine = tokens[edit.lineNumber - 1] ?? "";
    const eol = rawLine.endsWith("\r\n") ? "\r\n" : rawLine.endsWith("\n") ? "\n" : "";
    const body = rawLine.slice(0, rawLine.length - eol.length);
    let nextBody = edit.content;
    if (edit.expectedOld !== undefined) {
      if (body === edit.expectedOld) {
        nextBody = edit.content;
      } else if (body.includes(edit.expectedOld)) {
        nextBody = body.replace(edit.expectedOld, () => edit.content);
      } else {
        return {
          ok: false,
          error: `Line ${edit.lineNumber} of "${edit.relativePath}" did not contain expected "${edit.expectedOld.slice(0, 80)}"; file left untouched.`,
        };
      }
    }
    tokens[edit.lineNumber - 1] = `${nextBody}${eol}`;
    const nextContent = tokens.join("");
    return { ok: true, nextContent, changed: nextContent !== existing };
  }
  // edit.op === "append"
  if (existing === null || existing.length === 0) {
    const nextContent = edit.content.endsWith("\n") || edit.content.endsWith("\r\n")
      ? edit.content
      : `${edit.content}\n`;
    return { ok: true, nextContent, changed: true };
  }
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix = existing.endsWith("\n") ? existing : `${existing}${eol}`;
  const suffix = edit.content.endsWith("\n") || edit.content.endsWith("\r\n")
    ? edit.content
    : `${edit.content}${eol}`;
  return { ok: true, nextContent: `${prefix}${suffix}`, changed: true };
}

function extractContextKeyBeforeFrom(clause: string, find: string): string | undefined {
  const m = /\b(?:change|changing|update|updating|set|setting|modify|modifying|edit|editing)\s+(.+?)\s+from\b/i.exec(clause);
  if (!m?.[1]) return undefined;
  const rawTokens = m[1]
    .replace(new RegExp(`(^|[\\s"'\`(])${FILE_PATH_TOKEN_SOURCE}(?=$|[\\s"'\`),;:!?]|\\.(?=$|[\\s"'\`),;:!?]))`, "gi"), "$1 ")
    .split(/\s+/)
    // Anchored negative lookbehind guarantees linear time (tests/hostTrailingDotsLinear.test.ts).
    .map((t) => stripWrappingQuotes(t.replace(/(?<![.,;:!?])[,;:]+$/, "").trim()))
    .filter(Boolean);
  const meaningful = rawTokens.filter((tok) => {
    const lower = tok.toLowerCase();
    return tok.length >= 2 && !CONTEXT_FILLER_WORDS.has(lower) && !tok.includes("=");
  });
  const candidate = meaningful[meaningful.length - 1];
  if (!candidate) return undefined;
  if (find.includes(candidate)) return undefined;
  if (/^[a-zA-Z0-9_.:-]+$/.test(candidate)) return candidate;
  return undefined;
}

export function parseSurgicalEditFromClause(
  clause: string,
  goalSnippet: string,
  workspaceRoot: string | undefined,
  lastMentionedFiles: readonly string[],
): ClauseEditResult | null {
  const filesInClause = extractMentionedFiles(clause);
  const resolvedFile =
    filesInClause[0] ?? (PRONOUN_FILE_REF_RE.test(clause) ? lastMentionedFiles[0] : undefined);

  // 1. Line N explicit update: "Update demo.txt line 2 from X to Y"
  const lineFromToRe = new RegExp(
    `(?:(?:${FILE_PATH_TOKEN_SOURCE})\\s+)?line\\s+(\\d+)(?:\\s+(?:in|of)\\s+(?:${FILE_PATH_TOKEN_SOURCE}))?\\s+from\\s+["'\`]?([^"'\`\\n]+?)["'\`]?\\s+to\\s+["'\`]?([^"'\`\\n]+?)["'\`]?(?=\\s+(?:in|of)\\s+${FILE_PATH_TOKEN_SOURCE}|\\s+(?:and|while|without|preserving|preserve|leaving)\\b|$)`,
    "i",
  );
  const lineFromTo = lineFromToRe.exec(clause);
  if (lineFromTo && resolvedFile) {
    const lineNumber = Number.parseInt(lineFromTo[1] ?? "", 10);
    const expectedOld = stripWrappingQuotes(lineFromTo[2] ?? "");
    const content = stripWrappingQuotes(lineFromTo[3] ?? "");
    if (Number.isInteger(lineNumber) && lineNumber >= 1 && expectedOld && content) {
      return {
        edit: { op: "replace_line", relativePath: resolvedFile, lineNumber, expectedOld, content },
      };
    }
  }

  // 2. "Set/Change/Update line N in <file> to <content>"
  const lineToRe = new RegExp(
    `\\b(?:set|setting|change|changing|update|updating|replace|replacing)\\s+line\\s+(\\d+)(?:\\s+(?:in|of)\\s+["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?)?\\s+(?:to|with)\\s+["'\`]?([^"'\`\\n]+?)["'\`]?(?=\\s+(?:in|of)\\s+${FILE_PATH_TOKEN_SOURCE}|\\s+(?:and|while|without|preserving|preserve|leaving)\\b|$)`,
    "i",
  );
  const lineTo = lineToRe.exec(clause);
  if (lineTo && (lineTo[2] || resolvedFile)) {
    const lineNumber = Number.parseInt(lineTo[1] ?? "", 10);
    const rel = sanitizeRelativeWorkspacePath(lineTo[2] ?? resolvedFile ?? "");
    const content = stripWrappingQuotes(lineTo[3] ?? "");
    if (rel && Number.isInteger(lineNumber) && lineNumber >= 1 && content) {
      return { edit: { op: "replace_line", relativePath: rel, lineNumber, content } };
    }
  }

  // 3. Parenthesized or colon arrow mapping: "(MODE=staging -> MODE=verified)"
  const arrowRe = /\(\s*([^()\n]+?)\s*(?:->|→)\s*([^()\n]+?)\s*\)|:\s*([^\s"'`\n]+(?:=[^\s"'`\n]*)?)\s*(?:->|→)\s*([^\s"'`\n]+(?:=[^\s"'`\n]*)?)/;
  const arrow = arrowRe.exec(clause);
  if (arrow && resolvedFile && /\b(?:change|changing|replace|replacing|update|updating|edit|editing|modify|modifying|set|setting|swap|swapping|patch|patching)\b/i.test(clause)) {
    const find = stripWrappingQuotes((arrow[1] ?? arrow[3] ?? "").trim());
    const replace = stripWrappingQuotes((arrow[2] ?? arrow[4] ?? "").trim());
    if (find && replace) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }

  // 4. "Replace [token|text] <old> with <new> [in <file>]"
  const replaceWithRe =
    /\b(?:replace|replacing|swap|swapping|substitute|substituting)\s+(?:(?:the\s+)?(?:token|text|string|value|word|line)\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))\s+with\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))/i;
  const replaceWith = replaceWithRe.exec(clause);
  if (replaceWith && resolvedFile) {
    const find = replaceWith[1] ?? replaceWith[2] ?? replaceWith[3] ?? replaceWith[4] ?? "";
    const replace = replaceWith[5] ?? replaceWith[6] ?? replaceWith[7] ?? replaceWith[8] ?? "";
    if (find && replace !== undefined) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }

  // 5a. Spaced or tight key=value replacement: "Change moveSpeed = 5f to moveSpeed = 8f in ..."
  const kvSpacedToRe =
    /\b(?:change|changing|update|updating|set|setting|modify|modifying)\s+(?:only\s+)?([a-zA-Z0-9_.-]+\s*=\s*[^\s"'`\n,;]+)\s+to\s+([a-zA-Z0-9_.-]+\s*=\s*[^\s"'`\n,;]+)/i;
  const kvSpaced = kvSpacedToRe.exec(clause);
  if (kvSpaced && resolvedFile) {
    const find = (kvSpaced[1] ?? "").trim();
    const replace = (kvSpaced[2] ?? "").trim();
    if (find && replace) {
      return { edit: { op: "replace_text", relativePath: resolvedFile, find, replace } };
    }
  }

  // 5b. Contextual "Change/Update <key> from <old> to <new> in <file>"
  const fromToRe =
    /\bfrom\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))\s+to\s+(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'\n]+))/i;
  const fromTo = fromToRe.exec(clause);
  if (fromTo && resolvedFile && /\b(?:change|changing|update|updating|edit|editing|modify|modifying|replace|replacing|set|setting|patch|patching)\b/i.test(clause)) {
    const find = fromTo[1] ?? fromTo[2] ?? fromTo[3] ?? fromTo[4] ?? "";
    const replace = fromTo[5] ?? fromTo[6] ?? fromTo[7] ?? fromTo[8] ?? "";
    if (find && replace) {
      const contextKey = extractContextKeyBeforeFrom(clause, find);
      return {
        edit: {
          op: "replace_text",
          relativePath: resolvedFile,
          find,
          replace,
          ...(contextKey ? { contextKey } : {}),
        },
      };
    }
  }

  // 6. "Append [one line] [<content>] to <file>" / "Add line <content> to <file>"
  if (/\b(?:append|appending|add\s+(?:a|one)\s+line)\b/i.test(clause) && resolvedFile) {
    const quotedContent = /["'`]([^"'`\n]{1,400})["'`]/.exec(clause)?.[1];
    const colonContent = /:\s*([^\n]{1,400})$/.exec(clause)?.[1]?.trim();
    const content = quotedContent ?? colonContent ?? `Appended entry: ${goalSnippet}`;
    return { edit: { op: "append", relativePath: resolvedFile, content } };
  }

  // 7. Explicit full-file write/create/save/generate/produce/output/record/document/export (clobber-safe!)
  if (/\b(?:write|writing|create|creating|save|saving|generate|generating|produce|output|record|document|export)\b/i.test(clause)) {
    const explicitContentMatch =
      /\b(?:with(?:\s+content|\s+text)?|containing|saying)\s+["']([^"'\n]{1,400})["']/i.exec(clause);
    const explicitContent = explicitContentMatch?.[1]?.trim();

    const destMatch =
      new RegExp(`\\b(?:to|into|as)\\s+["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?`, "i").exec(clause) ??
      new RegExp(
        `\\b(?:write|writing|create|creating|save|saving|generate|generating|produce|output|export)\\s+(?:a\\s+|an\\s+|the\\s+)?(?:(?:report|summary|file|notes?|changelog|manifest|log)\\s+)?(?:to\\s+|into\\s+|as\\s+)?["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?`,
        "i",
      ).exec(clause);
    const sourceMatch = new RegExp(`\\b(?:of|from|about|for)\\s+["'\`]?(${FILE_PATH_TOKEN_SOURCE})["'\`]?`, "i").exec(clause);
    const destFileRaw = destMatch?.[1] ? sanitizeRelativeWorkspacePath(destMatch[1]) : null;
    const sourceFileRaw = sourceMatch?.[1] ? sanitizeRelativeWorkspacePath(sourceMatch[1]) : null;
    const isDocumentVerb = /\bdocument\b/i.test(clause) && !/\b(?:write|create|save|generate|produce|output|export)\b/i.test(clause);

    // "Document Assets/Scripts/PlayerController.cs" must NEVER overwrite the code file!
    if (isDocumentVerb && !explicitContent && (!destFileRaw || destFileRaw === sourceFileRaw)) {
      return {
        editIntentOnly: {
          ...(resolvedFile ? { targetPath: resolvedFile } : {}),
          instruction: clause.slice(0, 200),
        },
      };
    }

    // "Generate a report from Saved/Logs/MyGame.log" / "Write a summary of demo.txt"
    // Source file is READ, report goes to mission-report.md — NEVER clobber the source file!
    if (
      sourceFileRaw &&
      (!destFileRaw || destFileRaw.toLowerCase() === sourceFileRaw.toLowerCase()) &&
      /\b(?:report|summary|note|changelog|document|analysis|diagnosis|log)\b/i.test(clause)
    ) {
      return {
        readSourceFirst: sourceFileRaw,
        edit: {
          op: "write",
          relativePath: "mission-report.md",
          content: explicitContent ?? `# Mission Report\n\nSource: ${sourceFileRaw}\nObjective: ${goalSnippet}\n`,
        },
      };
    }

    const destFile = destFileRaw ?? (sourceFileRaw ? null : resolvedFile ?? null);
    if (destFile) {
      // Never synthesize text writes into binary 3D/media/engine assets.
      if (BINARY_NON_TEXT_EXT_RE.test(destFile)) {
        return {
          editIntentOnly: {
            targetPath: destFile,
            instruction: clause.slice(0, 200),
          },
        };
      }
      // Never silently overwrite an existing non-report code/config file with `# Mission Output:`.
      if (
        !explicitContent &&
        workspaceRoot &&
        existsSync(join(workspaceRoot, destFile)) &&
        !GENERATED_REPORT_NAME_RE.test(destFile)
      ) {
        return {
          unspecifiedUpdate: true,
          editIntentOnly: {
            targetPath: destFile,
            instruction: clause.slice(0, 200),
          },
        };
      }
      const content =
        explicitContent ??
        `# Mission Output: ${destFile}\n\nGoal: ${goalSnippet}\nStatus: Generated by verified mission plan.\n`;
      return {
        ...(sourceFileRaw && sourceFileRaw.toLowerCase() !== destFile.toLowerCase()
          ? { readSourceFirst: sourceFileRaw }
          : {}),
        edit: { op: "write", relativePath: destFile, content },
      };
    }
    if (/\b(?:report|summary|note|changelog|document|log)\b/i.test(clause)) {
      const defaultReport = "mission-report.md";
      return {
        ...(sourceFileRaw ? { readSourceFirst: sourceFileRaw } : {}),
        edit: {
          op: "write",
          relativePath: defaultReport,
          content: explicitContent ?? `# Mission Report\n\nObjective: ${goalSnippet}\n`,
        },
      };
    }
    return null;
  }

  // 8. "Update <file>" with no find/replace and no explicit content -> NEVER synthesize fake overwrite/append!
  if (/\b(?:update|updating)\b/i.test(clause) && resolvedFile) {
    const explicitContent =
      /\b(?:with(?:\s+content|\s+text)?|containing|saying)\s+["']([^"'\n]{1,400})["']/i.exec(clause)?.[1]?.trim();
    if (explicitContent) {
      if (BINARY_NON_TEXT_EXT_RE.test(resolvedFile)) {
        return {
          editIntentOnly: { targetPath: resolvedFile, instruction: clause.slice(0, 200) },
        };
      }
      return { edit: { op: "write", relativePath: resolvedFile, content: explicitContent } };
    }
    return {
      unspecifiedUpdate: true,
      editIntentOnly: {
        targetPath: resolvedFile,
        instruction: clause.slice(0, 200),
      },
    };
  }

  // 9. Partial edit / replace intent WITHOUT explicit find/replace spec -> NEVER overwrite the whole file!
  if (/\b(?:replace|replacing|change|changing|modify|modifying|patch|patching|swap|swapping|substitute|substituting|edit|editing|make\s+.*\s+(?:cleaner|better|neater|tidier))\b/i.test(clause)) {
    return {
      editIntentOnly: {
        ...(resolvedFile ? { targetPath: resolvedFile } : {}),
        instruction: clause.slice(0, 200),
      },
    };
  }

  return null;
}
