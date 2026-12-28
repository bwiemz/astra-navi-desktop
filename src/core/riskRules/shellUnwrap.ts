import {
  FALLBACK_DATA_VALUE_FLAGS,
  FALLBACK_DESTRUCTIVE_VERBS,
  FALLBACK_EGRESS_VERBS,
  NON_EXEC_DATA_CMDS,
  resolveLongFlagKind,
  SHELL_INTERPRETER_CMDS,
  SHELL_ZERO_ARG_LONG_FLAGS,
  SQL_CLIENT_CMDS,
  WRAPPER_SPECS,
  type ShellToken,
  type WrapperSpec,
} from "./shared.ts";

export function splitRawShellDelimiters(command: string, splitPipe: boolean): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += ch + (command[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const prev = i > 0 ? (command[i - 1] ?? "") : "";
    if (ch === "#" && (i === 0 || /[\s;|&(\n]/.test(prev))) {
      while (i < command.length && command[i] !== "\n") {
        i += 1;
      }
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (splitPipe) {
      if (
        ch === ";" ||
        ch === "\n" ||
        ch === "|" ||
        (ch === "&" && prev !== ">" && next !== ">")
      ) {
        if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
          i += 1;
        }
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    } else {
      if (
        ch === ";" ||
        ch === "\n" ||
        (ch === "|" && next === "|") ||
        (ch === "&" && prev !== ">" && next !== ">")
      ) {
        if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
          i += 1;
        }
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

export function splitRawShellSegments(command: string): string[] {
  return splitRawShellDelimiters(command, true);
}

export function splitRawShellChains(command: string): string[] {
  return splitRawShellDelimiters(command, false);
}

export function splitRawPipelineStages(chain: string): string[] {
  const stages: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i] ?? "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < chain.length) {
      cur += ch + (chain[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const next = i + 1 < chain.length ? (chain[i + 1] ?? "") : "";
    if (ch === "|" && next !== "|") {
      if (cur.trim()) stages.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

/**
 * A segment's words. `windows`: as cmd.exe hands them to a Windows program, where a backslash is
 * a path separator kept as written (`C:\Windows`), never an escape, and `'` is an ordinary
 * character; only double quotes group, and are taken off as the program takes them off.
 * Otherwise by a POSIX shell's rules.
 */
export function parseShellTokens(segment: string, windows = false): ShellToken[] {
  const tokens: ShellToken[] = [];
  let cur = "";
  let inWord = false;
  let wasQuoted = false;
  let i = 0;

  const flush = (): void => {
    if (inWord) {
      tokens.push({ value: cur, wasQuoted });
      cur = "";
      inWord = false;
      wasQuoted = false;
    }
  };

  while (i < segment.length) {
    const ch = segment[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "'" && !windows) {
      wasQuoted = true;
      inWord = true;
      const close = segment.indexOf("'", i + 1);
      if (close === -1) {
        cur += segment.slice(i + 1);
        break;
      }
      cur += segment.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      wasQuoted = true;
      inWord = true;
      i += 1;
      while (i < segment.length) {
        const inner = segment[i] ?? "";
        if (inner === '"') {
          i += 1;
          break;
        }
        if (inner === "\\" && i + 1 < segment.length && !windows) {
          const esc = segment[i + 1] ?? "";
          if ('"\\$`'.includes(esc)) {
            cur += esc;
            i += 2;
            continue;
          }
          if (esc === "\n") {
            i += 2;
            continue;
          }
          cur += `\\${esc}`;
          i += 2;
          continue;
        }
        cur += inner;
        i += 1;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length && !windows) {
      wasQuoted = true;
      inWord = true;
      const esc = segment[i + 1] ?? "";
      if (esc !== "\n") cur += esc;
      i += 2;
      continue;
    }
    cur += ch;
    inWord = true;
    i += 1;
  }
  flush();
  return tokens;
}

/**
 * Every reading of a segment's words that the rules judge. A POSIX shell takes a backslash for
 * an escape and `'` for a quote; on Windows her commands run in cmd.exe, which takes neither
 * (`C:\Windows` read the POSIX way is `C:Windows`, a name in her folder; a stray `'` there joins
 * the rest of the line into one word). There both readings are given, the POSIX one still for a
 * script handed on to a POSIX shell (or a Cygwin or MSYS2 program, which takes `'` off), so a
 * rule that finds a risk in either finds it.
 */
export function shellTokenReadings(segment: string): ShellToken[][] {
  const posixTokens = parseShellTokens(segment);
  if (process.platform !== "win32" || !/[\\']/.test(segment)) return [posixTokens];
  const cmdTokens = parseShellTokens(segment, true);
  const same =
    cmdTokens.length === posixTokens.length &&
    cmdTokens.every((token, index) => token.value === posixTokens[index]?.value);
  return same ? [posixTokens] : [posixTokens, cmdTokens];
}

export function renderNormalizedTokens(tokens: readonly ShellToken[]): string {
  if (tokens.length === 0) return "";
  const first = tokens[0]?.value ?? "";
  const verb = /\s/.test(first) ? first : first.replace(/^.*[/\\]/, "");
  const verbLower = verb.toLowerCase();
  const preserveLiterals = SQL_CLIENT_CMDS.has(verbLower);
  const parts: string[] = [verb];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (preserveLiterals) {
      parts.push(tok.value === "" ? '""' : tok.value);
      continue;
    }
    if (tok.value === "" || /\s/.test(tok.value)) {
      const eqMatch = /^(--?[A-Za-z0-9_-]+)=/.exec(tok.value);
      if (eqMatch?.[1]) {
        parts.push(`${eqMatch[1]}=<quoted>`);
      } else {
        parts.push("<quoted>");
      }
      continue;
    }
    parts.push(tok.value);
  }
  return parts.join(" ");
}

export type WrapperParseResult =
  | { kind: "env_split"; splitStr: string; trailing: ShellToken[] }
  | { kind: "script"; scriptStr: string }
  | { kind: "script_and_tokens"; scriptStr: string; remaining: ShellToken[] }
  | { kind: "skip_cmd" }
  | { kind: "tokens"; remaining: ShellToken[]; stoppedEarly: boolean };

export function parseWrapperInvocation(spec: WrapperSpec, tokens: readonly ShellToken[]): WrapperParseResult {
  let idx = 1;
  const seenFlags = new Set<string>();
  let optionsEnded = false;
  let stoppedEarly = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    const val = tok.value;

    if (!optionsEnded && val === "--") {
      optionsEnded = true;
      idx += 1;
      if (spec.doubleDashEndsWrapper !== false) break;
      continue;
    }
    if (!optionsEnded && spec.allowsBareDash && val === "-") {
      seenFlags.add("-");
      idx += 1;
      continue;
    }
    if (!optionsEnded && spec.allowsNumericNice && /^[+-]\d+$/.test(val)) {
      idx += 1;
      continue;
    }
    if (!optionsEnded && val.startsWith("--")) {
      const eqIdx = val.indexOf("=");
      const longFlag = eqIdx >= 0 ? val.slice(0, eqIdx) : val;
      const resolved = resolveLongFlagKind(spec, longFlag);
      if (!resolved) {
        stoppedEarly = true;
        break;
      }
      seenFlags.add(resolved.matchedFull);
      if (resolved.type === "split") {
        const splitStr = eqIdx >= 0 ? val.slice(eqIdx + 1) : (tokens[idx + 1]?.value ?? "");
        const trailing = tokens.slice(eqIdx >= 0 ? idx + 1 : idx + 2);
        return { kind: "env_split", splitStr, trailing };
      }
      if (resolved.type === "script") {
        const scriptStr = eqIdx >= 0 ? val.slice(eqIdx + 1) : (tokens[idx + 1]?.value ?? "");
        return { kind: "script", scriptStr };
      }
      if (resolved.type === "required") {
        idx += eqIdx >= 0 ? 1 : 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (!optionsEnded && val.startsWith("-") && val.length > 1) {
      let consumedAll = false;
      for (let fi = 1; fi < val.length; fi += 1) {
        const ch = val[fi] ?? "";
        if (spec.shortSplit?.includes(ch)) {
          const inline = val.slice(fi + 1);
          const splitStr = inline.length > 0 ? inline : (tokens[idx + 1]?.value ?? "");
          const trailing = tokens.slice(inline.length > 0 ? idx + 1 : idx + 2);
          return { kind: "env_split", splitStr, trailing };
        }
        if (spec.shortScript?.includes(ch)) {
          const inline = val.slice(fi + 1);
          const scriptStr = inline.length > 0 ? inline : (tokens[idx + 1]?.value ?? "");
          return { kind: "script", scriptStr };
        }
        if (spec.shortVal.includes(ch)) {
          idx += fi === val.length - 1 ? 2 : 1;
          consumedAll = true;
          break;
        }
        if (spec.shortOptVal?.includes(ch)) {
          idx += 1;
          consumedAll = true;
          break;
        }
        if (spec.shortBool.includes(ch)) {
          seenFlags.add(`-${ch}`);
          continue;
        }
        stoppedEarly = true;
        break;
      }
      if (stoppedEarly) break;
      if (!consumedAll) idx += 1;
      continue;
    }
    if (!optionsEnded && spec.allowsEnvAssignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
      idx += 1;
      continue;
    }
    if (spec.positionalBeforeCmd) {
      const decision = spec.positionalBeforeCmd(seenFlags, val, tokens[idx + 1]?.value);
      if (decision === "skip_cmd") return { kind: "skip_cmd" };
      if (decision === "consume") {
        idx += 1;
        continue;
      }
      if (decision === "consume_and_done") {
        idx += 1;
        break;
      }
    }
    break;
  }

  const remaining = tokens.slice(idx);
  if (spec.joinRemainingAsShellScript?.(seenFlags, remaining) && remaining.length > 0) {
    return {
      kind: "script_and_tokens",
      scriptStr: remaining.map((t) => t.value).join(" "),
      remaining,
    };
  }
  return { kind: "tokens", remaining, stoppedEarly };
}

export function extractShellInterpreterScript(
  verb: string,
  tokens: readonly ShellToken[],
): string | null {
  let idx = 1;
  let sawDashC = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    const val = tok.value;
    if (val === "--") {
      idx += 1;
      break;
    }
    if (
      val === "-o" ||
      val === "+o" ||
      val === "-O" ||
      val === "+O" ||
      val === "--rcfile" ||
      val === "--init-file"
    ) {
      idx += 2;
      continue;
    }
    if (
      val.startsWith("-o") ||
      val.startsWith("+o") ||
      val.startsWith("-O") ||
      val.startsWith("+O") ||
      val.startsWith("--rcfile=") ||
      val.startsWith("--init-file=")
    ) {
      idx += 1;
      continue;
    }
    if (val === "--command" || (verb === "pwsh" && /^-c(?:ommand)?$/i.test(val))) {
      return tokens[idx + 1]?.value ?? null;
    }
    if (val.startsWith("--command=")) {
      return val.slice("--command=".length);
    }
    if (verb === "pwsh") {
      const pwshCmdMatch = /^-(?:c(?:ommand)?|-command)[:=](.+)$/i.exec(val);
      if (pwshCmdMatch?.[1]) {
        return pwshCmdMatch[1];
      }
      const lower = val.toLowerCase();
      if (/^--?(?:noprofile|nop|noninteractive|noni|nologo|nol|noexit|noe|sta|mta)$/.test(lower)) {
        idx += 1;
        continue;
      }
      if (
        /^--?(?:executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|wd|settingsfile)$/.test(
          lower,
        )
      ) {
        idx += 2;
        continue;
      }
      if (
        /^--?(?:executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|wd|settingsfile)[:=]/.test(
          lower,
        )
      ) {
        idx += 1;
        continue;
      }
    }
    if (SHELL_ZERO_ARG_LONG_FLAGS.has(val)) {
      idx += 1;
      continue;
    }
    if ((val.startsWith("-") || val.startsWith("+")) && !val.startsWith("--") && val.length > 1) {
      if (val.startsWith("-") && val.slice(1).includes("c")) {
        sawDashC = true;
      }
      idx += 1;
      continue;
    }
    break;
  }
  if (!sawDashC) return null;
  return tokens[idx]?.value ?? null;
}

export interface UnwrappedSegmentResult {
  rendered: string[];
  innermostTokenLists: ShellToken[][];
  allTokenLists: ShellToken[][];
  /** The scripts the segment hands to a shell or `eval`, without those that are inside them. */
  nestedScripts: string[];
}

export function unwrapShellTokens(tokens: readonly ShellToken[], depth = 0): UnwrappedSegmentResult {
  if (tokens.length === 0)
    return { rendered: [], innermostTokenLists: [], allTokenLists: [], nestedScripts: [] };

  let startIdx = 0;
  while (
    startIdx + 1 < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[startIdx]?.value ?? "")
  ) {
    startIdx += 1;
  }
  const cur = startIdx > 0 ? tokens.slice(startIdx) : [...tokens];
  const rendered: string[] = [];
  const currentRendered = renderNormalizedTokens(cur);
  if (currentRendered) rendered.push(currentRendered);

  if (depth >= 8) {
    return { rendered, innermostTokenLists: [cur], allTokenLists: [cur], nestedScripts: [] };
  }

  const firstVal = cur[0]?.value ?? "";
  const verb = firstVal.replace(/^.*[/\\]/, "").toLowerCase();
  const nestedInnermost: ShellToken[][] = [];
  const allTokenLists: ShellToken[][] = [cur];
  const nestedScripts: string[] = [];

  const mergeInner = (sub: UnwrappedSegmentResult): void => {
    for (const line of sub.rendered) rendered.push(line);
    for (const tl of sub.innermostTokenLists) nestedInnermost.push(tl);
    for (const tl of sub.allTokenLists) allTokenLists.push(tl);
  };
  const mergeResult = (sub: UnwrappedSegmentResult): void => {
    mergeInner(sub);
    for (const s of sub.nestedScripts) nestedScripts.push(s);
  };

  const recurseScript = (scriptText: string): void => {
    nestedScripts.push(scriptText);
    for (const rawSeg of splitRawShellSegments(scriptText)) {
      for (const subTokens of shellTokenReadings(rawSeg)) {
        if (subTokens.length > 0) {
          mergeInner(unwrapShellTokens(subTokens, depth + 1));
        }
      }
    }
  };

  if (verb === "eval") {
    let idx = 1;
    if (cur[idx]?.value === "--") idx += 1;
    const scriptText = cur
      .slice(idx)
      .map((t) => t.value)
      .join(" ");
    if (scriptText.trim()) recurseScript(scriptText);
    return {
      rendered: [...new Set(rendered)],
      innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
      allTokenLists,
      nestedScripts,
    };
  }

  if (SHELL_INTERPRETER_CMDS.has(verb)) {
    const scriptText = extractShellInterpreterScript(verb, cur);
    if (scriptText !== null) {
      recurseScript(scriptText);
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
  }

  const spec = WRAPPER_SPECS.get(verb);
  let needStructuralFallback = false;

  if (spec) {
    const parsed = parseWrapperInvocation(spec, cur);
    if (parsed.kind === "env_split") {
      const splitTokens = parseShellTokens(parsed.splitStr);
      const spliced: ShellToken[] = [
        { value: "env", wasQuoted: false },
        ...splitTokens,
        ...parsed.trailing,
      ];
      mergeResult(unwrapShellTokens(spliced, depth + 1));
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.kind === "script" || parsed.kind === "script_and_tokens") {
      recurseScript(parsed.scriptStr);
      if (parsed.kind === "script_and_tokens" && parsed.remaining.length > 0) {
        mergeResult(unwrapShellTokens(parsed.remaining, depth + 1));
      }
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.kind === "skip_cmd") {
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.stoppedEarly) {
      needStructuralFallback = true;
    } else if (parsed.remaining.length > 0) {
      mergeResult(unwrapShellTokens(parsed.remaining, depth + 1));
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
  } else if (verb === "find") {
    for (let i = 1; i < cur.length; i += 1) {
      const arg = cur[i]?.value ?? "";
      if (/^-(?:exec|execdir|ok|okdir)$/i.test(arg)) {
        let end = i + 1;
        while (end < cur.length && cur[end]?.value !== ";" && cur[end]?.value !== "+") {
          end += 1;
        }
        const sub = cur.slice(i + 1, end);
        if (sub.length > 0) {
          const subVerb = (sub[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
          if (
            WRAPPER_SPECS.has(subVerb) ||
            SHELL_INTERPRETER_CMDS.has(subVerb) ||
            subVerb === "eval" ||
            FALLBACK_DESTRUCTIVE_VERBS.has(subVerb) ||
            subVerb.startsWith("mkfs.") ||
            FALLBACK_EGRESS_VERBS.has(subVerb)
          ) {
            mergeResult(unwrapShellTokens(sub, depth + 1));
          }
        }
        i = end;
      }
    }
  } else if (!NON_EXEC_DATA_CMDS.has(verb)) {
    needStructuralFallback = true;
  }

  // Structural fallback (oscillation guard): discovers embedded wrappers, shell -c, or
  // path-prefixed destructive executables behind unknown prefixes or unexpected flags.
  if (needStructuralFallback && !NON_EXEC_DATA_CMDS.has(verb)) {
    let matchedFallback = false;
    for (let i = 1; i < cur.length; i += 1) {
      const tok = cur[i];
      if (!tok || /\s/.test(tok.value)) continue;
      const subVerb = tok.value.replace(/^.*[/\\]/, "").toLowerCase();
      if (
        WRAPPER_SPECS.has(subVerb) ||
        SHELL_INTERPRETER_CMDS.has(subVerb) ||
        subVerb === "eval"
      ) {
        mergeResult(unwrapShellTokens(cur.slice(i), depth + 1));
        matchedFallback = true;
        break;
      }
    }
    if (!matchedFallback && !SHELL_INTERPRETER_CMDS.has(verb)) {
      for (let i = 1; i < cur.length; i += 1) {
        const tok = cur[i];
        if (!tok || /\s/.test(tok.value)) continue;
        const prevVal = cur[i - 1]?.value ?? "";
        const prevIsDataFlag =
          prevVal !== "--" &&
          FALLBACK_DATA_VALUE_FLAGS.has(prevVal.startsWith("--") ? prevVal.toLowerCase() : prevVal);
        if (tok.wasQuoted && !tok.value.startsWith("/") && i > 1 && !spec && prevIsDataFlag) continue;
        const subVerb = tok.value.replace(/^.*[/\\]/, "").toLowerCase();
        if (
          FALLBACK_DESTRUCTIVE_VERBS.has(subVerb) ||
          subVerb.startsWith("mkfs.") ||
          FALLBACK_EGRESS_VERBS.has(subVerb)
        ) {
          mergeResult(unwrapShellTokens(cur.slice(i), depth + 1));
          break;
        }
      }
    }
  }

  return {
    rendered: [...new Set(rendered)],
    innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
    allTokenLists,
    nestedScripts,
  };
}

/** How deep scripts within scripts are followed. */
const MAX_SCRIPT_DEPTH = 16;

/** How much of the scripts within a line is still followed, in characters; 0 when not all was. */
export class ScriptBudget {
  left = 256 * 1024;
}

/**
 * The pipelines of a line, wrappers unwrapped, those of each script it hands to a shell in front
 * of its own. They come one at a time, an empty one ahead of each script, so that whoever judges
 * a long line can stop in between.
 */
export function* unwrappedPipelines(
  rawCommand: string,
  budget: ScriptBudget,
  depth = 0,
): Generator<ShellToken[][][]> {
  budget.left = depth === MAX_SCRIPT_DEPTH ? 0 : Math.max(0, budget.left - rawCommand.length);
  if (budget.left === 0) return;
  for (const rawChain of splitRawShellChains(rawCommand)) {
    const stageTokenGroups: ShellToken[][][] = [];
    for (const rawStage of splitRawPipelineStages(rawChain)) {
      // Each reading's token lists are variants of the one stage.
      const valid: ShellToken[][] = [];
      const scripts = new Set<string>();
      for (const tokens of shellTokenReadings(rawStage)) {
        if (tokens.length === 0) continue;
        const res = unwrapShellTokens(tokens, 0);
        valid.push(...res.allTokenLists.filter((tl) => tl.length > 0));
        for (const script of res.nestedScripts) scripts.add(script);
      }
      for (const script of scripts) {
        yield [];
        yield* unwrappedPipelines(script, budget, depth + 1);
      }
      if (valid.length > 0) stageTokenGroups.push(valid);
    }
    if (stageTokenGroups.length > 0) yield stageTokenGroups;
  }
}

/**
 * The commands of a line, wrappers unwrapped, in every reading the rules judge
 * (`shellTokenReadings`); `asRun`: only in the reading of the system it runs on (cmd.exe's on
 * Windows), for showing what a command names rather than judging it.
 */
export function extractUnwrappedTokenLists(rawCommand: string, asRun = false): ShellToken[][] {
  const lists: ShellToken[][] = [];
  for (const rawSeg of splitRawShellSegments(rawCommand)) {
    const readings = asRun
      ? [parseShellTokens(rawSeg, process.platform === "win32")]
      : shellTokenReadings(rawSeg);
    for (const tokens of readings) {
      if (tokens.length === 0) continue;
      const res = unwrapShellTokens(tokens, 0);
      for (const tl of res.innermostTokenLists) {
        if (tl.length > 0) lists.push(tl);
      }
    }
  }
  return lists;
}

export function normalizeShellForPreview(rawCommand: string): string[] {
  const out = new Set<string>();
  const perSegCombined: string[] = [];
  for (const rawSeg of splitRawShellSegments(rawCommand)) {
    for (const [reading, tokens] of shellTokenReadings(rawSeg).entries()) {
      if (tokens.length === 0) continue;
      const res = unwrapShellTokens(tokens, 0);
      for (const line of res.rendered) out.add(line);
      const deepest = res.innermostTokenLists[0];
      // The segments joined into one line below are all of the first reading.
      if (deepest && reading === 0) {
        const deepestLine = renderNormalizedTokens(deepest);
        if (deepestLine) perSegCombined.push(deepestLine);
      }
    }
  }
  if (perSegCombined.length > 1) {
    out.add(perSegCombined.join(" ; "));
  }
  return [...out];
}
