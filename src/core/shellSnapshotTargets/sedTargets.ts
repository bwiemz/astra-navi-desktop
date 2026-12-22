function isSafeSedInPlaceScript(script: string): boolean {
  if (!script || !script.trim()) return false;
  const n = script.length;
  let i = 0;
  let braceDepth = 0;
  let commandCount = 0;

  const skipSpaces = (): void => {
    while (i < n && (script[i] === " " || script[i] === "\t")) {
      i += 1;
    }
  };

  const skipDelimitedRegex = (delim: string): boolean => {
    let inBracket = false;
    let bracketStart = -1;
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === "\n" || ch === "\r") return false;
      if (inBracket) {
        if (ch === "[" && (script[i + 1] === ":" || script[i + 1] === "." || script[i + 1] === "=")) {
          const marker = script[i + 1];
          i += 2;
          let closedPosix = false;
          while (i < n) {
            const subCh = script[i] ?? "";
            if (subCh === "\n" || subCh === "\r") return false;
            if (subCh === marker && script[i + 1] === "]") {
              i += 2;
              closedPosix = true;
              break;
            }
            i += 1;
          }
          if (!closedPosix) return false;
          continue;
        }
        const minCloseIdx = bracketStart + (script[bracketStart + 1] === "^" ? 2 : 1);
        if (ch === "]" && i > minCloseIdx) {
          inBracket = false;
        }
        i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= n) return false;
        i += 2;
        continue;
      }
      if (ch === delim) {
        i += 1;
        return true;
      }
      if (ch === "[") {
        inBracket = true;
        bracketStart = i;
      }
      i += 1;
    }
    return false;
  };

  const skipDelimitedReplacement = (delim: string): boolean => {
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === "\\") {
        if (i + 1 >= n) return false;
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") return false;
      if (ch === delim) {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  };

  const consumeOneAddress = (): true | null | false => {
    skipSpaces();
    if (i >= n) return null;
    const ch = script[i] ?? "";
    if (ch === "$") {
      i += 1;
      return true;
    }
    if (ch >= "0" && ch <= "9") {
      while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
      if (script[i] === "~" && (script[i + 1] ?? "") >= "0" && (script[i + 1] ?? "") <= "9") {
        i += 1;
        while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
      }
      return true;
    }
    if (ch === "/") {
      i += 1;
      if (!skipDelimitedRegex("/")) return false;
      while (i < n && (script[i] === "I" || script[i] === "M")) i += 1;
      return true;
    }
    if (ch === "\\") {
      const delim = script[i + 1];
      if (!delim || delim === "\n" || delim === "\r") return false;
      i += 2;
      if (!skipDelimitedRegex(delim)) return false;
      while (i < n && (script[i] === "I" || script[i] === "M")) i += 1;
      return true;
    }
    return null;
  };

  const atCommandBoundary = (): boolean => {
    skipSpaces();
    if (i >= n) return true;
    const ch = script[i] ?? "";
    return ch === ";" || ch === "\n" || ch === "\r" || ch === "}" || ch === "#";
  };

  while (i < n) {
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === " " || ch === "\t" || ch === ";" || ch === "\n" || ch === "\r") {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= n) break;
    if (script[i] === "#") {
      while (i < n && script[i] !== "\n" && script[i] !== "\r") i += 1;
      continue;
    }
    if (script[i] === "}") {
      if (braceDepth <= 0) return false;
      braceDepth -= 1;
      i += 1;
      continue;
    }

    const addr1 = consumeOneAddress();
    if (addr1 === false) return false;
    if (addr1 === true) {
      skipSpaces();
      if (script[i] === ",") {
        i += 1;
        skipSpaces();
        if (
          (script[i] === "+" || script[i] === "~") &&
          (script[i + 1] ?? "") >= "0" &&
          (script[i + 1] ?? "") <= "9"
        ) {
          i += 1;
          while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
        } else {
          const addr2 = consumeOneAddress();
          if (addr2 !== true) return false;
        }
      }
    }
    skipSpaces();
    while (i < n && script[i] === "!") {
      i += 1;
      skipSpaces();
    }
    if (i >= n) return false;

    const cmd = script[i] ?? "";
    if (cmd === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (cmd === "s") {
      i += 1;
      const delim = script[i];
      if (!delim || delim === "\n" || delim === "\r" || delim === "\\") return false;
      i += 1;
      if (!skipDelimitedRegex(delim)) return false;
      if (!skipDelimitedReplacement(delim)) return false;
      while (i < n && /[gpImMi0-9]/.test(script[i] ?? "")) {
        i += 1;
      }
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    if (cmd === "y") {
      i += 1;
      const delim = script[i];
      if (!delim || delim === "\n" || delim === "\r" || delim === "\\") return false;
      i += 1;
      if (!skipDelimitedReplacement(delim)) return false;
      if (!skipDelimitedReplacement(delim)) return false;
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    if ("dDpPgGhHnNx=z".includes(cmd)) {
      i += 1;
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    return false;
  }

  return braceDepth === 0 && commandCount > 0;
}

export function extractSedInPlaceTargets(args: readonly string[]): {
  determinable: boolean;
  targets: { path: string; includeIfMissing: boolean }[];
  reason?: string;
} {
  const fileArgs: string[] = [];
  const scripts: string[] = [];
  let hasInPlace = false;
  let inPlaceSuffix = "";
  let hasExplicitScriptFlag = false;
  let pastDoubleDash = false;
  let skippedInlineScript = false;

  const isValidBackupSuffix = (suffix: string): boolean => {
    if (!suffix) return true;
    return (
      !suffix.includes("/") &&
      !suffix.includes("\\") &&
      !suffix.includes("..") &&
      !suffix.includes("=") &&
      !/[\r\n]/.test(suffix)
    );
  };

  // Pre-scan args up to `--` to detect -e/--expression/-f/--file anywhere before `--`.
  // If any positional operand precedes -e/--expression, fail closed because GNU sed and
  // BSD sed diverge on positional-before-`-e` option parsing (GNU edits the positional!).
  let seenPositionalBeforeScriptFlag = false;
  let preHasExplicitScriptFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg.startsWith("-") && arg !== "-") {
      if (
        arg === "-f" ||
        arg === "--file" ||
        arg.startsWith("--file=") ||
        (!arg.startsWith("--") && /^-[nErszucb]*f/.test(arg))
      ) {
        return {
          determinable: false,
          targets: [],
          reason: "sed -f external script files cannot be deterministically snapshotted",
        };
      }
      if (!arg.startsWith("--")) {
        const bundleInPlace = /^-([nErszucb]*)i(.*)$/.exec(arg);
        if (bundleInPlace) {
          if (bundleInPlace[2] === "f") {
            return {
              determinable: false,
              targets: [],
              reason: "sed -f external script files cannot be deterministically snapshotted",
            };
          }
          continue;
        }
      }
      if (
        arg === "-e" ||
        arg === "--expression" ||
        arg.startsWith("--expression=") ||
        (!arg.startsWith("--") && /^-[nErszucb]*e/.test(arg))
      ) {
        if (seenPositionalBeforeScriptFlag) {
          return {
            determinable: false,
            targets: [],
            reason: "sed positional operand precedes -e/--expression; option parsing is ambiguous",
          };
        }
        preHasExplicitScriptFlag = true;
        if (arg === "-e" || arg === "--expression" || /^-[nErszucb]*e$/.test(arg)) {
          i += 1;
        }
        continue;
      }
      if (arg === "-l" || arg === "--line-length") {
        i += 1;
        continue;
      }
      continue;
    }
    if (!preHasExplicitScriptFlag) {
      seenPositionalBeforeScriptFlag = true;
    }
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!pastDoubleDash && arg === "--") {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-i") {
        // Guard against BSD `sed -i ''` vs GNU `sed -i` ambiguity
        if (args[i + 1] === "") {
          return { determinable: false, targets: [], reason: "sed -i '' backup suffix form is ambiguous" };
        }
        hasInPlace = true;
        continue;
      }
      if (arg === "--in-place") {
        hasInPlace = true;
        continue;
      }
      if (arg.startsWith("--in-place=")) {
        const suffix = arg.slice("--in-place=".length);
        if (!isValidBackupSuffix(suffix)) {
          return { determinable: false, targets: [], reason: `sed backup suffix "${suffix}" is unsafe` };
        }
        hasInPlace = true;
        inPlaceSuffix = suffix;
        continue;
      }
      if (arg === "-f" || arg === "--file" || arg.startsWith("--file=")) {
        return {
          determinable: false,
          targets: [],
          reason: "sed -f external script files cannot be deterministically snapshotted",
        };
      }
      if (arg === "-e" || arg === "--expression") {
        if (i + 1 >= args.length) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
        }
        hasExplicitScriptFlag = true;
        scripts.push(args[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=")) {
        const val = arg.slice("--expression=".length);
        if (!val) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
        }
        hasExplicitScriptFlag = true;
        scripts.push(val);
        continue;
      }
      if (arg === "-l" || arg === "--line-length") {
        if (i + 1 >= args.length) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing value` };
        }
        i += 1;
        continue;
      }
      if (/^--line-length=\d+$/.test(arg)) {
        continue;
      }
      if (
        [
          "--quiet",
          "--silent",
          "--regexp-extended",
          "--separate",
          "--null-data",
          "--unbuffered",
          "--posix",
          "--sandbox",
          "--binary",
          "--copy",
          "--follow-symlinks",
        ].includes(arg)
      ) {
        continue;
      }
      if (!arg.startsWith("--")) {
        if (/^-[nErszucb]*f/.test(arg)) {
          return {
            determinable: false,
            targets: [],
            reason: "sed -f external script files cannot be deterministically snapshotted",
          };
        }
        const bundleInPlace = /^-([nErszucb]*)i(.*)$/.exec(arg);
        if (bundleInPlace) {
          const suffix = bundleInPlace[2] ?? "";
          if (suffix === "f" || !isValidBackupSuffix(suffix)) {
            return { determinable: false, targets: [], reason: `sed backup suffix "${suffix}" is unsafe` };
          }
          if (!suffix && args[i + 1] === "") {
            return { determinable: false, targets: [], reason: "sed -i '' backup suffix form is ambiguous" };
          }
          hasInPlace = true;
          inPlaceSuffix = suffix;
          continue;
        }
        if (/^-[nErszucb]+$/.test(arg)) {
          continue;
        }
        if (/^-[nErszucb]*e$/.test(arg)) {
          if (i + 1 >= args.length) {
            return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
          }
          hasExplicitScriptFlag = true;
          scripts.push(args[i + 1] ?? "");
          i += 1;
          continue;
        }
        const attachedExpr = /^-[nErszucb]*e(.+)$/.exec(arg);
        if (attachedExpr) {
          hasExplicitScriptFlag = true;
          scripts.push(attachedExpr[1] ?? "");
          continue;
        }
      }
      return { determinable: false, targets: [], reason: `sed flag "${arg}" is unsupported for snapshotting` };
    }
    if (!hasExplicitScriptFlag && !skippedInlineScript) {
      skippedInlineScript = true;
      scripts.push(arg);
      continue;
    }
    fileArgs.push(arg);
  }
  if (!hasInPlace) {
    return { determinable: false, targets: [], reason: "non-in-place sed may write via script commands" };
  }
  if (scripts.length === 0 || scripts.some((s) => !isSafeSedInPlaceScript(s))) {
    return {
      determinable: false,
      targets: [],
      reason: "sed -i script may write files, read external files, or execute commands",
    };
  }
  if (fileArgs.length === 0) {
    return { determinable: false, targets: [], reason: "sed -i target files could not be determined" };
  }
  const targets: { path: string; includeIfMissing: boolean }[] = [];
  for (const file of fileArgs) {
    targets.push({ path: file, includeIfMissing: false });
    if (inPlaceSuffix) {
      targets.push({ path: `${file}${inPlaceSuffix}`, includeIfMissing: true });
    }
  }
  return { determinable: true, targets };
}
