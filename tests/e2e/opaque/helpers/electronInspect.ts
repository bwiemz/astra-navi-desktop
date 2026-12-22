import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { REPO_ROOT } from "../../helpers/contractProbe.ts";

export type ElectronWindowName = "main" | "settings" | "workbench" | "browser";
export type RendererPageName = "index" | "settings" | "workbench";

export interface WindowSecuritySpec {
  readonly windowName: ElectronWindowName;
  readonly file: string;
  readonly contextIsolation: boolean | null;
  readonly sandbox: boolean | null;
  readonly nodeIntegration: boolean | null;
  readonly webSecurity: boolean | null;
  readonly devToolsExpression: string | null;
  readonly preloadPath: string | null;
  readonly hasWindowOpenDeny: boolean;
  readonly hasWillNavigateGuard: boolean;
  readonly allowsRemoteNavigation: boolean;
}

export interface PreloadBridgeAudit {
  readonly file: string;
  readonly usesContextBridge: boolean;
  readonly exposesRawIpcRenderer: boolean;
  readonly exposesNodeGlobals: boolean;
  readonly exposedGlobals: readonly string[];
}

export interface HtmlCspAudit {
  readonly file: string;
  readonly cspRaw: string | null;
  readonly directives: Readonly<Record<string, readonly string[]>>;
  readonly htmlText: string;
}

export interface OpenExternalSite {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
  readonly context: string;
}

export interface UpdateCheckPolicyAudit {
  readonly file: string;
  readonly hasPinnedReleasesApi: boolean;
  readonly blocksRedirects: boolean;
  readonly verifiesResponseOrigin: boolean;
  readonly enforcesResponseSizeCap: boolean;
  readonly sanitizesReleaseUrl: boolean;
  readonly downloadsOrExecutesBinaries: boolean;
  readonly electronBuilderConfigPresent: boolean;
}

const WINDOW_TARGETS: readonly { windowName: ElectronWindowName; relPath: string }[] = [
  { windowName: "main", relPath: "src/main/index.ts" },
  { windowName: "settings", relPath: "src/main/settingsIpc.ts" },
  { windowName: "workbench", relPath: "src/main/workbenchIpc.ts" },
  { windowName: "browser", relPath: "src/main/browser.ts" },
];

const PRELOAD_TARGETS: readonly string[] = [
  "src/preload/index.ts",
  "src/preload/settings.ts",
  "src/preload/workbench.ts",
];

function isControlFlowWordBeforeDot(word: string, prevNonWsChar: string | null, readPrevWord: () => string | null): boolean {
  if (prevNonWsChar === ".") return false;
  if (word === "if" || word === "while" || word === "for" || word === "with") {
    return true;
  }
  if (word === "await" && prevNonWsChar !== null && /[A-Za-z0-9_$]/.test(prevNonWsChar)) {
    return readPrevWord() === "for";
  }
  return false;
}

function isControlFlowKeywordInOut(out: readonly string[]): boolean {
  let k = out.length - 1;
  let charInItem = k >= 0 ? (out[k]?.length ?? 0) - 1 : -1;
  const prevChar = (): string | null => {
    while (k >= 0) {
      const item = out[k] ?? "";
      if (charInItem >= 0) {
        const c = item[charInItem] ?? "";
        charInItem -= 1;
        return c;
      }
      k -= 1;
      charInItem = k >= 0 ? (out[k]?.length ?? 0) - 1 : -1;
    }
    return null;
  };

  let ch = prevChar();
  while (ch !== null && /\s/.test(ch)) ch = prevChar();
  if (ch === null || !/[A-Za-z0-9_$]/.test(ch)) return false;

  const chars: string[] = [];
  while (ch !== null && /[A-Za-z0-9_$]/.test(ch)) {
    chars.push(ch);
    ch = prevChar();
  }
  const word = chars.reverse().join("");
  while (ch !== null && /\s/.test(ch)) ch = prevChar();

  return isControlFlowWordBeforeDot(word, ch, () => {
    const prevChars: string[] = [];
    while (ch !== null && /[A-Za-z0-9_$]/.test(ch)) {
      prevChars.push(ch);
      ch = prevChar();
    }
    while (ch !== null && /\s/.test(ch)) ch = prevChar();
    if (ch === ".") return null;
    return prevChars.reverse().join("");
  });
}

function isControlFlowKeywordAt(source: string, openParenIdx: number): boolean {
  let pos = openParenIdx - 1;
  while (pos >= 0 && /\s/.test(source[pos] ?? "")) pos -= 1;
  if (pos < 0 || !/[A-Za-z0-9_$]/.test(source[pos] ?? "")) return false;

  const end = pos + 1;
  while (pos >= 0 && /[A-Za-z0-9_$]/.test(source[pos] ?? "")) pos -= 1;
  const word = source.slice(pos + 1, end);

  while (pos >= 0 && /\s/.test(source[pos] ?? "")) pos -= 1;
  const prevNonWs = pos >= 0 ? (source[pos] ?? null) : null;

  return isControlFlowWordBeforeDot(word, prevNonWs, () => {
    let p = pos;
    const wEnd = p + 1;
    while (p >= 0 && /[A-Za-z0-9_$]/.test(source[p] ?? "")) p -= 1;
    const prevWord = source.slice(p + 1, wEnd);
    while (p >= 0 && /\s/.test(source[p] ?? "")) p -= 1;
    if (p >= 0 && source[p] === ".") return null;
    return prevWord;
  });
}

function updateCanStartRegex(
  source: string,
  idx: number,
  ch: string,
  prevFlag: boolean,
  closedControlParen = false,
): boolean {
  if (/\s/.test(ch)) return prevFlag;
  if (ch === ")") return closedControlParen;
  if ("([{:;,=!?&|~^+-*%<>/".includes(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    const sliceStart = Math.max(0, idx - 10);
    const tail = source.slice(sliceStart, idx + 1);
    return /(?:^|[^A-Za-z0-9_$])(return|case|throw|typeof|void|delete|in|instanceof|new|else|do)$/.test(
      tail,
    );
  }
  return false;
}

function stripJsComments(source: string): string {
  const out: string[] = [];
  let inQuote: "'" | '"' | "`" | null = null;
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let canStartRegex = true;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out.push("\n");
      } else {
        out.push(" ");
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out.push("  ");
        i += 1;
      } else {
        out.push(ch === "\n" ? "\n" : " ");
      }
      continue;
    }

    if (inQuote) {
      out.push(ch);
      if (ch === "\\") {
        if (i + 1 < source.length) {
          out.push(source[i + 1] ?? "");
          i += 1;
        }
        continue;
      }
      if (inQuote === "`" && ch === "$" && next === "{") {
        out.push("{");
        i += 1;
        templateBraceDepths.push(1);
        inQuote = null;
        canStartRegex = true;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }

    if (inRegex) {
      out.push(ch);
      if (ch === "\\") {
        if (i + 1 < source.length) {
          out.push(source[i + 1] ?? "");
          i += 1;
        }
        continue;
      }
      if (ch === "[") {
        inRegexCharClass = true;
      } else if (ch === "]" && inRegexCharClass) {
        inRegexCharClass = false;
      } else if (ch === "/" && !inRegexCharClass) {
        inRegex = false;
        canStartRegex = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      out.push("  ");
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out.push("  ");
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      out.push(ch);
      continue;
    }

    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexCharClass = false;
      out.push(ch);
      continue;
    }

    let closedControlParen = false;
    if (ch === "(") {
      parenControlStack.push(isControlFlowKeywordInOut(out));
    } else if (ch === ")") {
      closedControlParen = parenControlStack.pop() ?? false;
    } else if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] =
        (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
    } else if (ch === "}" && templateBraceDepths.length > 0) {
      const nextDepth = (templateBraceDepths[templateBraceDepths.length - 1] ?? 1) - 1;
      if (nextDepth === 0) {
        templateBraceDepths.pop();
        inQuote = "`";
        out.push(ch);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
    }

    out.push(ch);
    canStartRegex = updateCanStartRegex(source, i, ch, canStartRegex, closedControlParen);
  }

  return out.join("");
}

function extractBalancedBraceBlock(source: string, openBraceIdx: number): string | null {
  if (source[openBraceIdx] !== "{") return null;
  let depth = 0;
  let inQuote: string | null = null;
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let canStartRegex = true;

  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (inQuote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(1);
        depth += 1;
        inQuote = null;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }
    if (inRegex) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "[") inRegexCharClass = true;
      else if (ch === "]" && inRegexCharClass) inRegexCharClass = false;
      else if (ch === "/" && !inRegexCharClass) {
        inRegex = false;
        canStartRegex = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexCharClass = false;
      continue;
    }

    let closedControlParen = false;
    if (ch === "(") {
      parenControlStack.push(isControlFlowKeywordAt(source, i));
    } else if (ch === ")") {
      closedControlParen = parenControlStack.pop() ?? false;
    } else if (ch === "{") {
      depth += 1;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
      }
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIdx, i + 1);
      }
      if (templateBraceDepths.length > 0) {
        const nextDepth = (templateBraceDepths[templateBraceDepths.length - 1] ?? 1) - 1;
        if (nextDepth === 0) {
          templateBraceDepths.pop();
          inQuote = "`";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
      }
    }
    canStartRegex = updateCanStartRegex(source, i, ch, canStartRegex, closedControlParen);
  }
  return null;
}

function extractBalancedParenArgs(source: string, openParenIdx: number): string[] | null {
  if (source[openParenIdx] !== "(") return null;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inQuote: string | null = null;
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let canStartRegex = true;
  let argStart = openParenIdx + 1;
  const args: string[] = [];

  for (let i = openParenIdx; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (inQuote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(1);
        braceDepth += 1;
        inQuote = null;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }
    if (inRegex) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "[") inRegexCharClass = true;
      else if (ch === "]" && inRegexCharClass) inRegexCharClass = false;
      else if (ch === "/" && !inRegexCharClass) {
        inRegex = false;
        canStartRegex = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexCharClass = false;
      continue;
    }

    let closedControlParen = false;
    if (ch === "(") {
      parenDepth += 1;
      parenControlStack.push(isControlFlowKeywordAt(source, i));
    } else if (ch === ")") {
      parenDepth -= 1;
      closedControlParen = parenControlStack.pop() ?? false;
      if (parenDepth === 0) {
        const lastArg = source.slice(argStart, i).trim();
        if (lastArg.length > 0 || args.length > 0) {
          args.push(lastArg);
        }
        return args;
      }
    } else if (ch === "{") {
      braceDepth += 1;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
      }
    } else if (ch === "}") {
      braceDepth -= 1;
      if (templateBraceDepths.length > 0) {
        const nextDepth = (templateBraceDepths[templateBraceDepths.length - 1] ?? 1) - 1;
        if (nextDepth === 0) {
          templateBraceDepths.pop();
          inQuote = "`";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
      }
    } else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "," && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
      args.push(source.slice(argStart, i).trim());
      argStart = i + 1;
    }
    canStartRegex = updateCanStartRegex(source, i, ch, canStartRegex, closedControlParen);
  }
  return null;
}

function extractObjectPropertyExpression(objBlock: string, key: string): string | null {
  if (!objBlock.startsWith("{")) return null;
  const clean = stripJsComments(objBlock);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote: string | null = null;
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let inRegex = false;
  let inRegexCharClass = false;
  let canStartRegex = true;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i] ?? "";
    const next = clean[i + 1] ?? "";
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (inQuote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(1);
        braceDepth += 1;
        inQuote = null;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }
    if (inRegex) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "[") inRegexCharClass = true;
      else if (ch === "]" && inRegexCharClass) inRegexCharClass = false;
      else if (ch === "/" && !inRegexCharClass) {
        inRegex = false;
        canStartRegex = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexCharClass = false;
      continue;
    }

    let closedControlParen = false;
    let reenteredTemplate = false;
    if (ch === "{") {
      braceDepth += 1;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
      }
      canStartRegex = true;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (templateBraceDepths.length > 0) {
        const nextDepth = (templateBraceDepths[templateBraceDepths.length - 1] ?? 1) - 1;
        if (nextDepth === 0) {
          templateBraceDepths.pop();
          inQuote = "`";
          reenteredTemplate = true;
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
        }
      }
      if (!reenteredTemplate) {
        canStartRegex = false;
      }
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      parenControlStack.push(isControlFlowKeywordAt(clean, i));
      canStartRegex = true;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      closedControlParen = parenControlStack.pop() ?? false;
      canStartRegex = closedControlParen;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      canStartRegex = true;
      continue;
    }
    if (ch === "]") {
      bracketDepth -= 1;
      canStartRegex = false;
      continue;
    }

    if (braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
      const prev = clean[i - 1] ?? "";
      if (!/[A-Za-z0-9_$]/.test(prev) && clean.startsWith(key, i)) {
        const afterKey = clean.slice(i + key.length);
        const colonMatch = /^\s*:/.exec(afterKey);
        if (colonMatch) {
          let cursor = i + key.length + colonMatch[0].length;
          while (cursor < clean.length && /\s/.test(clean[cursor] ?? "")) {
            cursor += 1;
          }
          const valueStart = cursor;
          let valBrace = braceDepth;
          let valParen = parenDepth;
          let valBracket = bracketDepth;
          let valQuote: string | null = null;
          const valTemplateBraceDepths: number[] = [];
          const valParenControlStack: boolean[] = [];
          let valRegex = false;
          let valRegexCharClass = false;
          let valCanStartRegex = true;

          for (let j = valueStart; j < clean.length; j += 1) {
            const vc = clean[j] ?? "";
            const vnext = clean[j + 1] ?? "";
            if (valQuote) {
              if (vc === "\\") {
                j += 1;
                continue;
              }
              if (valQuote === "`" && vc === "$" && vnext === "{") {
                valTemplateBraceDepths.push(1);
                valBrace += 1;
                valQuote = null;
                valCanStartRegex = true;
                j += 1;
                continue;
              }
              if (vc === valQuote) {
                valQuote = null;
                valCanStartRegex = false;
              }
              continue;
            }
            if (valRegex) {
              if (vc === "\\") {
                j += 1;
                continue;
              }
              if (vc === "[") valRegexCharClass = true;
              else if (vc === "]" && valRegexCharClass) valRegexCharClass = false;
              else if (vc === "/" && !valRegexCharClass) {
                valRegex = false;
                valCanStartRegex = false;
              }
              continue;
            }
            if (vc === "'" || vc === '"' || vc === "`") {
              valQuote = vc;
              continue;
            }
            if (vc === "/" && valCanStartRegex) {
              valRegex = true;
              valRegexCharClass = false;
              continue;
            }
            let valClosedControlParen = false;
            if (vc === "{") {
              valBrace += 1;
              if (valTemplateBraceDepths.length > 0) {
                valTemplateBraceDepths[valTemplateBraceDepths.length - 1] =
                  (valTemplateBraceDepths[valTemplateBraceDepths.length - 1] ?? 0) + 1;
              }
            } else if (vc === "}") {
              valBrace -= 1;
              if (valBrace === 0) {
                return clean.slice(valueStart, j).trim() || null;
              }
              if (valTemplateBraceDepths.length > 0) {
                const nextDepth =
                  (valTemplateBraceDepths[valTemplateBraceDepths.length - 1] ?? 1) - 1;
                if (nextDepth === 0) {
                  valTemplateBraceDepths.pop();
                  valQuote = "`";
                  continue;
                }
                valTemplateBraceDepths[valTemplateBraceDepths.length - 1] = nextDepth;
              }
            } else if (vc === "(") {
              valParen += 1;
              valParenControlStack.push(isControlFlowKeywordAt(clean, j));
            } else if (vc === ")") {
              valParen -= 1;
              valClosedControlParen = valParenControlStack.pop() ?? false;
            } else if (vc === "[") valBracket += 1;
            else if (vc === "]") valBracket -= 1;
            else if (vc === "," && valBrace === 1 && valParen === 0 && valBracket === 0) {
              return clean.slice(valueStart, j).trim() || null;
            }
            valCanStartRegex = updateCanStartRegex(
              clean,
              j,
              vc,
              valCanStartRegex,
              valClosedControlParen,
            );
          }
        }
      }
    }
    canStartRegex = updateCanStartRegex(clean, i, ch, canStartRegex, closedControlParen);
  }

  return null;
}

function parseBooleanProp(block: string, key: string): boolean | null {
  const expr = extractObjectPropertyExpression(block, key);
  if (expr === "true") return true;
  if (expr === "false") return false;
  return null;
}

function computeCodePositions(cleanSource: string): Uint8Array {
  const mask = new Uint8Array(cleanSource.length);
  let inQuote: "'" | '"' | "`" | null = null;
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let inRegex = false;
  let inRegexCharClass = false;
  let canStartRegex = true;

  for (let i = 0; i < cleanSource.length; i += 1) {
    const ch = cleanSource[i] ?? "";
    const next = cleanSource[i + 1] ?? "";

    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (inQuote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(1);
        inQuote = null;
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }

    if (inRegex) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "[") inRegexCharClass = true;
      else if (ch === "]" && inRegexCharClass) inRegexCharClass = false;
      else if (ch === "/" && !inRegexCharClass) {
        inRegex = false;
        canStartRegex = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      continue;
    }

    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexCharClass = false;
      continue;
    }

    let closedControlParen = false;
    if (ch === "(") {
      parenControlStack.push(isControlFlowKeywordAt(cleanSource, i));
    } else if (ch === ")") {
      closedControlParen = parenControlStack.pop() ?? false;
    } else if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] =
        (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1;
    } else if (ch === "}" && templateBraceDepths.length > 0) {
      const nextDepth = (templateBraceDepths[templateBraceDepths.length - 1] ?? 1) - 1;
      if (nextDepth === 0) {
        templateBraceDepths.pop();
        inQuote = "`";
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
    }

    mask[i] = 1;
    canStartRegex = updateCanStartRegex(cleanSource, i, ch, canStartRegex, closedControlParen);
  }

  return mask;
}

function collectCallArgumentLists(cleanSource: string, methodPattern: RegExp): string[][] {
  const results: string[][] = [];
  const codeMask = computeCodePositions(cleanSource);
  const flags = methodPattern.flags.includes("g") ? methodPattern.flags : `${methodPattern.flags}g`;
  const re = new RegExp(methodPattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleanSource)) !== null) {
    if (codeMask[match.index] !== 1) continue;
    const parenIdx = cleanSource.indexOf("(", match.index + match[0].length - 1);
    if (parenIdx === -1 || codeMask[parenIdx] !== 1) continue;
    const args = extractBalancedParenArgs(cleanSource, parenIdx);
    if (args) {
      results.push(args);
    }
  }
  return results;
}

function extractFunctionBodyBlock(cleanSource: string, fnName: string): string {
  const fnRe = new RegExp(`\\bfunction\\s+${fnName}\\s*\\(`);
  const fnMatch = fnRe.exec(cleanSource);
  if (!fnMatch) return "";
  const openParenIdx = cleanSource.indexOf("(", fnMatch.index);
  if (openParenIdx === -1) return "";
  let parenDepth = 0;
  let bodySearchStart = -1;
  for (let i = openParenIdx; i < cleanSource.length; i += 1) {
    const ch = cleanSource[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        bodySearchStart = i + 1;
        break;
      }
    }
  }
  if (bodySearchStart === -1) return "";
  const bodyBraceIdx = cleanSource.indexOf("{", bodySearchStart);
  if (bodyBraceIdx === -1) return "";
  return extractBalancedBraceBlock(cleanSource, bodyBraceIdx) ?? "";
}

function extractFunctionReturnObjectBlock(cleanSource: string, fnName: string): string {
  const fnBody = extractFunctionBodyBlock(cleanSource, fnName);
  if (!fnBody) return "";
  const retMatch = /\breturn\s*\{/.exec(fnBody);
  if (!retMatch) return "";
  const retBraceIdx = fnBody.indexOf("{", retMatch.index);
  return extractBalancedBraceBlock(fnBody, retBraceIdx) ?? "";
}

export async function inspectBrowserWindowConfigs(): Promise<readonly WindowSecuritySpec[]> {
  const results: WindowSecuritySpec[] = [];

  const winSecAbs = resolve(REPO_ROOT, "src/main/windowSecurity.ts");
  const winSecClean = existsSync(winSecAbs)
    ? stripJsComments(await readFile(winSecAbs, "utf8"))
    : "";
  const hardenedWebPrefsBlock = extractFunctionReturnObjectBlock(
    winSecClean,
    "buildHardenedWebPreferences",
  );
  const hardenedContextIsolation = parseBooleanProp(hardenedWebPrefsBlock, "contextIsolation");
  const hardenedSandbox = parseBooleanProp(hardenedWebPrefsBlock, "sandbox");
  const hardenedNodeIntegration = parseBooleanProp(hardenedWebPrefsBlock, "nodeIntegration");
  const hardenedWebSecurity = parseBooleanProp(hardenedWebPrefsBlock, "webSecurity");
  const hardenedDevToolsExpr = extractObjectPropertyExpression(hardenedWebPrefsBlock, "devTools");

  const attachNavBody = extractFunctionBodyBlock(winSecClean, "attachNavigationGuards");
  const guardWindowOpenCalls = collectCallArgumentLists(
    attachNavBody,
    /\bsetWindowOpenHandler\s*\(/g,
  );
  const guardHasWindowOpenDeny =
    guardWindowOpenCalls.length > 0 &&
    guardWindowOpenCalls.every((args) => {
      const handler = args[0] ?? "";
      return (
        /\baction\s*:\s*["']deny["']/.test(handler) &&
        !/\baction\s*:\s*["']allow["']/.test(handler)
      );
    });
  const guardOnCalls = collectCallArgumentLists(attachNavBody, /\.on\s*\(/g);
  const guardWillNavigateCalls = guardOnCalls.filter((args) =>
    /^["']will-navigate["']$/.test(args[0]?.trim() ?? ""),
  );
  const guardHasWillNavigateGuard =
    guardWillNavigateCalls.length > 0 &&
    guardWillNavigateCalls.every(
      (args) =>
        /\.preventDefault\s*\(/.test(args[1] ?? "") &&
        /\bisAllowedNavigationUrl\s*\(/.test(args[1] ?? ""),
    );
  const isAllowedNavBody = extractFunctionBodyBlock(winSecClean, "isAllowedNavigationUrl");
  const helperAllowsHttpHttpsOnly =
    /policy\.kind\s*===\s*["']http-https-only["']/.test(isAllowedNavBody) &&
    /["']https:["']/.test(isAllowedNavBody) &&
    /["']http:["']/.test(isAllowedNavBody);

  for (const target of WINDOW_TARGETS) {
    const absPath = resolve(REPO_ROOT, target.relPath);
    const content = await readFile(absPath, "utf8");
    const cleanContent = stripJsComments(content);
    // The stage is built by `createStageWindow(classes, { mode, window, webPreferences })`: its
    // webPreferences sit in the second argument's options object instead of a `new BrowserWindow({`.
    // Look there first, so an unrelated `new BrowserWindow(` in the same file is not inspected.
    const stageIdx = cleanContent.indexOf("createStageWindow(");
    const bwIdx = stageIdx === -1 ? cleanContent.indexOf("new BrowserWindow(") : -1;
    let webPrefsBlock = "";
    let usedHardenedHelper = false;
    let hardenedCallOptionsBlock = "";
    if (bwIdx !== -1 || stageIdx !== -1) {
      const braceIdx = bwIdx !== -1 ? cleanContent.indexOf("{", bwIdx) : -1;
      const stageArgs =
        bwIdx === -1
          ? extractBalancedParenArgs(cleanContent, stageIdx + "createStageWindow".length)
          : null;
      const bwBlock =
        bwIdx !== -1
          ? braceIdx !== -1
            ? (extractBalancedBraceBlock(cleanContent, braceIdx) ?? "")
            : ""
          : (stageArgs?.[1]?.trim() ?? "");
      const wpExpr = extractObjectPropertyExpression(bwBlock, "webPreferences");
      if (wpExpr?.startsWith("{")) {
        webPrefsBlock = wpExpr;
      } else if (wpExpr && /^buildHardenedWebPreferences\s*\(/.test(wpExpr)) {
        const parenIdx = wpExpr.indexOf("(");
        const wpArgs = parenIdx !== -1 ? extractBalancedParenArgs(wpExpr, parenIdx) : null;
        const firstArg = wpArgs?.[0]?.trim() ?? "";
        if (firstArg.startsWith("{") && hardenedWebPrefsBlock.startsWith("{")) {
          usedHardenedHelper = true;
          hardenedCallOptionsBlock = firstArg;
        }
      }
    }

    const preloadPath = usedHardenedHelper
      ? extractObjectPropertyExpression(hardenedCallOptionsBlock, "preload")
      : extractObjectPropertyExpression(webPrefsBlock, "preload");
    let devToolsExpression: string | null;
    if (usedHardenedHelper) {
      const isPackagedExpr = extractObjectPropertyExpression(
        hardenedCallOptionsBlock,
        "isPackaged",
      );
      if (hardenedDevToolsExpr === "!options.isPackaged" && isPackagedExpr) {
        devToolsExpression = /^[A-Za-z_$][\w$.]*$/.test(isPackagedExpr)
          ? `!${isPackagedExpr}`
          : `!(${isPackagedExpr})`;
      } else {
        devToolsExpression = hardenedDevToolsExpr;
      }
    } else {
      devToolsExpression = extractObjectPropertyExpression(webPrefsBlock, "devTools");
    }

    const windowOpenCalls = collectCallArgumentLists(
      cleanContent,
      /\bsetWindowOpenHandler\s*\(/g,
    );
    const attachGuardCalls = collectCallArgumentLists(
      cleanContent,
      /\battachNavigationGuards\s*\(/g,
    );
    const inlineWindowOpenDeny =
      windowOpenCalls.length > 0 &&
      windowOpenCalls.every((args) => {
        const handler = args[0] ?? "";
        return (
          /\baction\s*:\s*["']deny["']/.test(handler) &&
          !/\baction\s*:\s*["']allow["']/.test(handler)
        );
      });
    const hasWindowOpenDeny =
      windowOpenCalls.length > 0
        ? inlineWindowOpenDeny && (attachGuardCalls.length === 0 || guardHasWindowOpenDeny)
        : attachGuardCalls.length > 0 && guardHasWindowOpenDeny;

    const onCalls = collectCallArgumentLists(cleanContent, /\.on\s*\(/g);
    const willNavigateCalls = onCalls.filter((args) =>
      /^["']will-navigate["']$/.test(args[0]?.trim() ?? ""),
    );
    const inlineWillNavigateGuard =
      willNavigateCalls.length > 0 &&
      willNavigateCalls.every((args) => /\.preventDefault\s*\(/.test(args[1] ?? ""));
    const hasWillNavigateGuard =
      willNavigateCalls.length > 0
        ? inlineWillNavigateGuard && (attachGuardCalls.length === 0 || guardHasWillNavigateGuard)
        : attachGuardCalls.length > 0 && guardHasWillNavigateGuard;

    const allowsRemoteNavigation =
      (target.windowName === "browser" &&
        willNavigateCalls.some((args) => /https\?:/i.test(args[1] ?? ""))) ||
      (attachGuardCalls.some((args) =>
        /\bkind\s*:\s*["']http-https-only["']/.test(args[1] ?? ""),
      ) &&
        guardHasWillNavigateGuard &&
        helperAllowsHttpHttpsOnly);

    results.push({
      windowName: target.windowName,
      file: target.relPath,
      contextIsolation: usedHardenedHelper
        ? hardenedContextIsolation
        : parseBooleanProp(webPrefsBlock, "contextIsolation"),
      sandbox: usedHardenedHelper
        ? hardenedSandbox
        : parseBooleanProp(webPrefsBlock, "sandbox"),
      nodeIntegration: usedHardenedHelper
        ? hardenedNodeIntegration
        : parseBooleanProp(webPrefsBlock, "nodeIntegration"),
      webSecurity: usedHardenedHelper
        ? hardenedWebSecurity
        : parseBooleanProp(webPrefsBlock, "webSecurity"),
      devToolsExpression,
      preloadPath,
      hasWindowOpenDeny,
      hasWillNavigateGuard,
      allowsRemoteNavigation,
    });
  }

  return results;
}

export async function inspectPreloadBridges(): Promise<readonly PreloadBridgeAudit[]> {
  const results: PreloadBridgeAudit[] = [];

  for (const relPath of PRELOAD_TARGETS) {
    const absPath = resolve(REPO_ROOT, relPath);
    const content = await readFile(absPath, "utf8");
    const cleanContent = stripJsComments(content);
    const exposedGlobals: string[] = [];
    let exposesRawIpcRenderer = false;
    let exposesRawNodeInExpose = false;

    const exposeCalls = collectCallArgumentLists(
      cleanContent,
      /\bcontextBridge\s*\.\s*exposeInMainWorld\s*\(/g,
    );

    for (const args of exposeCalls) {
      const nameArg = args[0]?.trim() ?? "";
      const apiArg = args[1]?.trim() ?? "";
      const nameMatch = /^["'`]([^"'`]+)["'`]$/.exec(nameArg);
      if (nameMatch?.[1]) {
        exposedGlobals.push(nameMatch[1]);
      }
      if (
        apiArg === "ipcRenderer" ||
        /\bObject\.freeze\s*\(\s*ipcRenderer\s*\)/.test(apiArg) ||
        /(?:^|[{,:])\s*ipcRenderer\s*(?:[,}]|$)/.test(apiArg) ||
        /:\s*ipcRenderer\b(?!\s*\.)/.test(apiArg)
      ) {
        exposesRawIpcRenderer = true;
      }
      if (
        /^(?:process|require|Buffer|fs|child_process)$/.test(apiArg) ||
        /:\s*(?:process|require|Buffer|fs|child_process)\b(?!\s*\.)/.test(apiArg)
      ) {
        exposesRawNodeInExpose = true;
      }
    }

    const exposesRawIpcDirectly =
      exposedGlobals.length > 0 &&
      (exposesRawIpcRenderer || /:\s*ipcRenderer\b(?!\s*\.)/m.test(cleanContent));

    const importsDangerousNodeModules =
      /from\s+["'](?:node:)?(?:fs|child_process|os|net|http|https)["']/.test(cleanContent);
    const exposesNodeGlobals =
      importsDangerousNodeModules ||
      exposesRawNodeInExpose ||
      /:\s*(?:process|require|Buffer)\b(?!\s*\.)/.test(cleanContent);

    results.push({
      file: relPath,
      usesContextBridge: exposedGlobals.length > 0,
      exposesRawIpcRenderer: exposesRawIpcDirectly,
      exposesNodeGlobals,
      exposedGlobals,
    });
  }

  return results;
}

function parseCspDirectives(raw: string): Readonly<Record<string, readonly string[]>> {
  const directives: Record<string, readonly string[]> = {};
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0]?.toLowerCase();
    if (!name) continue;
    directives[name] = tokens.slice(1);
  }
  return directives;
}

export async function inspectRendererHtmlCsp(page: RendererPageName): Promise<HtmlCspAudit> {
  const relPath = `src/renderer/${page}.html`;
  const absPath = resolve(REPO_ROOT, relPath);
  const htmlText = await readFile(absPath, "utf8");

  const metaMatches = htmlText.matchAll(/<meta\b[^>]*>/gi);
  let cspRaw: string | null = null;
  for (const m of metaMatches) {
    const tag = m[0];
    if (/http-equiv\s*=\s*["']Content-Security-Policy["']/i.test(tag)) {
      const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      const rawVal = contentMatch?.[1] ?? contentMatch?.[2];
      if (rawVal !== undefined) {
        cspRaw = rawVal.trim();
        break;
      }
    }
  }

  return {
    file: relPath,
    cspRaw,
    directives: cspRaw ? parseCspDirectives(cspRaw) : {},
    htmlText,
  };
}

async function collectTsFiles(dirPath: string, out: string[]): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await collectTsFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      out.push(full);
    }
  }
}

export async function findOpenExternalCallSites(): Promise<readonly OpenExternalSite[]> {
  const srcRoot = resolve(REPO_ROOT, "src");
  const files: string[] = [];
  await collectTsFiles(srcRoot, files);
  files.sort();

  const sites: OpenExternalSite[] = [];
  for (const absPath of files) {
    const content = await readFile(absPath, "utf8");
    if (!content.includes("openExternal")) continue;
    const cleanLines = stripJsComments(content).split(/\r?\n/);
    const rawLines = content.split(/\r?\n/);
    for (let i = 0; i < cleanLines.length; i += 1) {
      const cleanLine = cleanLines[i] ?? "";
      if (/\bopenExternal\s*\(/.test(cleanLine)) {
        const start = Math.max(0, i - 2);
        const end = Math.min(rawLines.length, i + 3);
        sites.push({
          file: relative(REPO_ROOT, absPath).replace(/\\/g, "/"),
          line: i + 1,
          snippet: (rawLines[i] ?? "").trim(),
          context: rawLines.slice(start, end).join("\n"),
        });
      }
    }
  }
  return sites;
}

function hasBoundedSizeCap(cleanContent: string): boolean {
  const checksLength =
    /content-length/i.test(cleanContent) || /\.byteLength\b/.test(cleanContent);
  if (!checksLength) return false;

  const kbMatches = cleanContent.matchAll(/\b(\d+)\s*\*\s*1024\b/g);
  for (const m of kbMatches) {
    const kb = Number(m[1]);
    if (Number.isFinite(kb) && kb > 0 && kb <= 256) {
      return true;
    }
  }

  const byteMatches = cleanContent.matchAll(/\b(\d[\d_]{3,})\b/g);
  for (const m of byteMatches) {
    const val = Number((m[1] ?? "").replace(/_/g, ""));
    if (Number.isFinite(val) && val > 0 && val <= 256 * 1024) {
      return true;
    }
  }

  return false;
}

export async function inspectUpdateCheckPolicy(): Promise<UpdateCheckPolicyAudit> {
  const relPath = "src/core/updateCheck.ts";
  const content = await readFile(resolve(REPO_ROOT, relPath), "utf8");
  const cleanContent = stripJsComments(content);
  const builderPath = resolve(REPO_ROOT, "electron-builder.yml");

  const hasPinnedApiPrefix =
    cleanContent.includes("https://api.github.com/repos/bwiemz/astra-navi-desktop/") ||
    (cleanContent.includes('PINNED_API_HOST = "api.github.com"') &&
      cleanContent.includes('PINNED_API_PATH = "/repos/bwiemz/astra-navi-desktop/releases/latest"'));
  const checksPinnedResponseFn =
    /\bisPinnedApiResponseUrl\s*\(\s*[A-Za-z_$][\w$]*\.url\s*\)/.test(cleanContent) &&
    /function\s+isPinnedApiResponseUrl\b/.test(cleanContent) &&
    cleanContent.includes('PINNED_API_HOST = "api.github.com"') &&
    cleanContent.includes('PINNED_API_PATH = "/repos/bwiemz/astra-navi-desktop/releases/latest"') &&
    cleanContent.includes('parsed.protocol === "https:"') &&
    cleanContent.includes("PINNED_API_HOST") &&
    cleanContent.includes("PINNED_API_PATH");
  const checksResponseUrl =
    /\b[A-Za-z_$][\w$]*\.url\b[\s\S]{0,80}\.startsWith\s*\(/.test(cleanContent) ||
    /\bnew\s+URL\s*\(\s*[A-Za-z_$][\w$]*\.url\b/.test(cleanContent) ||
    checksPinnedResponseFn;

  const pinsReleaseHostAndPath =
    cleanContent.includes("https://github.com/bwiemz/astra-navi-desktop/releases") &&
    /\.protocol\s*(?:!==|===)\s*["']https:["']/.test(cleanContent) &&
    /\.hostname\b[\s\S]{0,40}["']github\.com["']/.test(cleanContent) &&
    cleanContent.includes("/bwiemz/astra-navi-desktop/releases");

  const downloadsOrExecutesBinaries =
    /from\s+["'](?:node:)?child_process["']/.test(cleanContent) ||
    /(?:^|[^.\w$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|createWriteStream)\s*\(/.test(
      cleanContent,
    ) ||
    /\.(?:spawn|spawnSync|execSync|execFile|execFileSync|createWriteStream)\s*\(/.test(
      cleanContent,
    );

  return {
    file: relPath,
    hasPinnedReleasesApi:
      cleanContent.includes(
        "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases/latest",
      ) ||
      cleanContent.includes('PINNED_API_LIST_PATH = "/repos/bwiemz/astra-navi-desktop/releases"'),
    blocksRedirects:
      /\bredirect\s*:\s*["']error["']/.test(cleanContent) ||
      (/\bredirect\s*:\s*["']manual["']/.test(cleanContent) &&
        cleanContent.includes("isAllowedManifestTarget")),
    verifiesResponseOrigin: hasPinnedApiPrefix && checksResponseUrl,
    enforcesResponseSizeCap: hasBoundedSizeCap(cleanContent),
    sanitizesReleaseUrl: pinsReleaseHostAndPath,
    downloadsOrExecutesBinaries,
    electronBuilderConfigPresent: existsSync(builderPath),
  };
}
