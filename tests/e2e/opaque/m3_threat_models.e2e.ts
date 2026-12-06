import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

async function readRepoDoc(relPath: string): Promise<string> {
  return readFile(resolve(REPO_ROOT, relPath), "utf8");
}

function readClaimsOrFail(): Promise<string> {
  const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
  expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);
  return readFile(claimsPath, "utf8");
}

const DOC_NEGATION_RE =
  /\b(?:disabled|rejected|refused|removed|blocked|disallowed|forbidden|prohibited|denied|eliminated|deprecated|unsupported|omitted|disallows?|rejects?|refuses?|blocks?|forbids?|prohibits?|denies?|removes?|disables?|omits?|rejecting|refusing|blocking|disabling|forbidding|prohibiting|disallowing|fails?[- ]closed|(?:is|are|stays?|remains?|kept|turned|switched|defaults?\s+to|defaulting\s+to)\s+off|off\s+by\s+default|(?:no\s+longer|never|not|does\s+not|doesn't|cannot|can't|won't|will\s+not)(?:\s+\w+){0,4}\s+(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|triggers?|submits?|routes?|binds?|starts?|runs?|has|have|supported|allowed|enabled|exposed|permitted|available|accepted|handled|served|provided|offered|executed|implemented)|strictly\s+read-only|read-only\s+only)\b/i;

const DOC_LEADING_NO_RE =
  /(?:^|[\s(])no\s+(?:stale\s+claims\s+of\s+|(?:support|route|routes|endpoint|endpoints|handler|handlers)\s+for\s+|longer\s+(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|runs?)\s+|(?:plain[- ]?http|unauthenticated|write\s+routes?|task\s+submission|workflow\s+triggers?|workflow\s+execution)\b)/i;

const DOC_CLAUSE_PREDICATE_RE =
  /\b(?:is|are|was|were|supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|submits?|enabled|disabled|removed|rejected|blocked|denied|deprecated|unsupported|omitted|disallows?|rejects?|refuses?|blocks?|forbids?|prohibits?|denies?|removes?|disables?|omits?|fails?)\b|(?<!\/)(?<!\bworkflow\s)\b(?:triggers?|runs?)\b|(?:is|are|stays?|remains?|kept|turned|switched|defaults?\s+to|defaulting\s+to)\s+off\b|\boff\s+by\s+default\b/i;

const DOC_AFFIRMATIVE_RE =
  /\b(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|submits?|active|live|enabled|implemented|supported|allowed|exposed|available)\b|(?<!\/)(?<!\bworkflow\s)\b(?:triggers?|runs?)\b/i;

const DOC_CONTRAST_SEP_RE = /^(?:,\s*|\s+)\b(?:whereas|but|while|however)\b(?:,\s*|\s+)/i;

function splitMajorDocSegments(line: string): string[] {
  const segments: string[] = [];
  let parenDepth = 0;
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "`" && (inBacktick || line.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth !== 0) continue;

    if (
      i > segStart &&
      (line[i - 1] === "." || line[i - 1] === "!" || line[i - 1] === "?") &&
      /\s/.test(ch ?? "")
    ) {
      segments.push(line.slice(segStart, i));
      let next = i + 1;
      while (next < line.length && /\s/.test(line[next] ?? "")) next += 1;
      segStart = next;
      i = next - 1;
      continue;
    }

    if (ch === ";" && (i + 1 === line.length || /\s/.test(line[i + 1] ?? ""))) {
      segments.push(line.slice(segStart, i));
      let next = i + 1;
      while (next < line.length && /\s/.test(line[next] ?? "")) next += 1;
      segStart = next;
      i = next - 1;
      continue;
    }

    if (ch === "," || /\s/.test(ch ?? "")) {
      const contrastMatch = DOC_CONTRAST_SEP_RE.exec(line.slice(i));
      if (contrastMatch) {
        segments.push(line.slice(segStart, i));
        const next = i + contrastMatch[0].length;
        segStart = next;
        i = next - 1;
      }
    }
  }

  segments.push(line.slice(segStart));
  return segments;
}

function splitCommaSplices(segment: string): string[] {
  const clauses: string[] = [];
  let parenDepth = 0;
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "`" && (inBacktick || segment.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && ch === ",") {
      const left = segment.slice(segStart, i);
      const right = segment.slice(i + 1);
      if (DOC_CLAUSE_PREDICATE_RE.test(left) && DOC_CLAUSE_PREDICATE_RE.test(right)) {
        clauses.push(left);
        segStart = i + 1;
      }
    }
  }

  clauses.push(segment.slice(segStart));
  return clauses;
}

function splitDocClauses(line: string): string[] {
  const clauses: string[] = [];
  for (const segment of splitMajorDocSegments(line)) {
    for (const part of splitCommaSplices(segment)) {
      const trimmed = part.trim();
      if (trimmed) clauses.push(trimmed);
    }
  }
  return clauses;
}

function splitMarkdownTableCells(trimmedLine: string): string[] {
  const inner = trimmedLine.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "`" && (inBacktick || inner.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (!inBacktick && ch === "|") {
      cells.push(inner.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }

  cells.push(inner.slice(segStart).trim());
  return cells;
}

function unfoldDocProseLines(content: string): string[] {
  const rawLines = content.split(/\r?\n/);
  const logicalLines: string[] = [];
  let yamlBlock: { indent: number; lines: string[] } | null = null;
  let proseBuffer: string[] = [];

  const flushProse = (): void => {
    if (proseBuffer.length > 0) {
      logicalLines.push(proseBuffer.join(" "));
      proseBuffer = [];
    }
  };

  const flushYamlLines = (): void => {
    if (yamlBlock && yamlBlock.lines.length > 0) {
      logicalLines.push(yamlBlock.lines.join(" "));
      yamlBlock.lines = [];
    }
  };

  for (const rawLine of rawLines) {
    const normalized = rawLine.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    const indent = /^( *)/.exec(normalized)?.[1]?.length ?? 0;
    const trimmed = normalized.trim();

    if (yamlBlock) {
      if (trimmed === "") {
        flushYamlLines();
        logicalLines.push("");
        continue;
      }
      if (indent > yamlBlock.indent) {
        yamlBlock.lines.push(trimmed);
        continue;
      }
      flushYamlLines();
      yamlBlock = null;
    }

    if (/^[A-Za-z0-9_.-]+:\s*[>|][+-]?\d*\s*$/.test(trimmed)) {
      flushProse();
      logicalLines.push(normalized);
      yamlBlock = { indent, lines: [] };
      continue;
    }

    const isStructuredOrBreak =
      trimmed === "" ||
      trimmed.startsWith("|") ||
      trimmed.startsWith(">") ||
      trimmed.startsWith("```") ||
      /^#{1,6}\s/.test(trimmed) ||
      /^( *)(?:[-*+]|\d+[.)])\s+/.test(normalized) ||
      /^[A-Za-z0-9_.-]+:(?:\s|$)/.test(trimmed);

    if (isStructuredOrBreak) {
      flushProse();
      logicalLines.push(normalized);
      continue;
    }

    proseBuffer.push(trimmed);
  }

  flushYamlLines();
  flushProse();
  return logicalLines;
}

function findPositiveDocClaims(content: string, claimPattern: RegExp): string[] {
  const positives: string[] = [];
  let negatedListState: { headerIndent: number; seenItem: boolean } | null = null;

  for (const rawLine of unfoldDocProseLines(content)) {
    const normalizedLine = rawLine.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    const trimmed = normalizedLine.trim();

    if (trimmed === "") {
      if (negatedListState?.seenItem) {
        negatedListState = null;
      }
      continue;
    }

    if (trimmed.startsWith("|")) {
      negatedListState = null;
      const cells = splitMarkdownTableCells(trimmed);
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === "")) {
        continue;
      }
      for (let cellIdx = 0; cellIdx < cells.length; cellIdx += 1) {
        const cell = cells[cellIdx] ?? "";
        const rowNegatedElsewhere = cells.some(
          (other, idx) =>
            idx !== cellIdx && (DOC_NEGATION_RE.test(other) || DOC_LEADING_NO_RE.test(other)),
        );
        for (const clause of splitDocClauses(cell)) {
          if (!claimPattern.test(clause)) continue;
          if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
          if (!DOC_AFFIRMATIVE_RE.test(clause) && rowNegatedElsewhere) continue;
          positives.push(clause);
        }
      }
      continue;
    }

    const bulletMatch = /^( *)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(normalizedLine);
    if (bulletMatch) {
      const bulletIndent = bulletMatch[1]?.length ?? 0;
      const bulletBody = bulletMatch[2] ?? "";
      const underNegatedHeader =
        negatedListState !== null && bulletIndent > negatedListState.headerIndent;

      if (underNegatedHeader && negatedListState) {
        negatedListState = { headerIndent: negatedListState.headerIndent, seenItem: true };
      }

      for (const clause of splitDocClauses(rawLine)) {
        if (!claimPattern.test(clause)) continue;
        if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
        if (underNegatedHeader && !DOC_AFFIRMATIVE_RE.test(clause)) continue;
        positives.push(clause);
      }

      if (/:\s*(?:\*{1,2}|_{1,2})?\s*$/.test(trimmed)) {
        if (DOC_NEGATION_RE.test(bulletBody) || DOC_LEADING_NO_RE.test(bulletBody)) {
          negatedListState = { headerIndent: bulletIndent, seenItem: false };
        } else {
          negatedListState = null;
        }
      } else if (!underNegatedHeader) {
        negatedListState = null;
      }
      continue;
    }

    negatedListState = null;
    for (const clause of splitDocClauses(rawLine)) {
      if (!claimPattern.test(clause)) continue;
      if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
      positives.push(clause);
    }

    if (
      /:\s*(?:\*{1,2}|_{1,2})?\s*$/.test(trimmed) &&
      (DOC_NEGATION_RE.test(trimmed) || DOC_LEADING_NO_RE.test(trimmed))
    ) {
      negatedListState = { headerIndent: -1, seenItem: false };
    }
  }

  return positives;
}

function extractListenerThreatBlock(securityMd: string, listenerPatterns: readonly RegExp[]): string | null {
  // Split SECURITY.md into heading sections (`## ...`, `### ...`, `#### ...`)
  const headingMatches = [...securityMd.matchAll(/^#{2,4}\s+.*$/gm)];
  for (let i = 0; i < headingMatches.length; i += 1) {
    const match = headingMatches[i];
    if (!match || match.index === undefined) continue;
    const headingLine = match[0];
    if (!listenerPatterns.some((re) => re.test(headingLine))) continue;
    const startIdx = match.index;
    const headingLevel = (/^(#+)/.exec(headingLine)?.[1] ?? "###").length;
    let endIdx = securityMd.length;
    for (let j = i + 1; j < headingMatches.length; j += 1) {
      const next = headingMatches[j];
      if (!next || next.index === undefined) continue;
      const nextLevel = (/^(#+)/.exec(next[0])?.[1] ?? "###").length;
      if (nextLevel <= headingLevel) {
        endIdx = next.index;
        break;
      }
    }
    return securityMd.slice(startIdx, endIdx);
  }
  return null;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F15: Per-Listener Threat Models & Claims Ledger", () => {
  it("[Tier 1][F15] SECURITY.md documents a dedicated threat model for LocalApiServer", async () => {
    await makeIsolatedEnv("f15-t1-tm-localapi");
    const securityMd = await readRepoDoc("SECURITY.md");

    const block = extractListenerThreatBlock(securityMd, [/LocalApiServer/i, /Local API/i]);
    expect(block, "SECURITY.md must include a dedicated LocalApiServer threat model section").not.toBeNull();
    const text = block ?? "";
    expect(text).toMatch(/127\.0\.0\.1|::1|loopback/i);
    expect(text).toMatch(/off by default|disabled by default|opt-?in/i);
    expect(text).toMatch(/bearer/i);
    expect(text).toMatch(/Host/i);
    expect(text).toMatch(/Origin/i);
    expect(text).toMatch(/scope/i);
    expect(text).toMatch(/read-only/i);
    expect(text).toMatch(/rate\s*limit|429|body/i);
  });

  it("[Tier 1][F15] SECURITY.md documents a dedicated threat model for McpServer", async () => {
    await makeIsolatedEnv("f15-t1-tm-mcp");
    const securityMd = await readRepoDoc("SECURITY.md");

    const block = extractListenerThreatBlock(securityMd, [/McpServer/i, /Outbound MCP Server/i]);
    expect(block, "SECURITY.md must include a dedicated McpServer threat model section").not.toBeNull();
    const text = block ?? "";
    expect(text).toMatch(/127\.0\.0\.1|::1|loopback|stdio/i);
    expect(text).toMatch(/off by default|disabled by default|opt-?in/i);
    expect(text).toMatch(/bearer/i);
    expect(text).toMatch(/Host/i);
    expect(text).toMatch(/Origin/i);
    expect(text).toMatch(/scope|Mcp-Session-Id/i);
    expect(text).toMatch(/read-only|handsOff|taint/i);
    expect(text).toMatch(/rate\s*limit|429/i);
  });

  it("[Tier 1][F15] SECURITY.md documents a dedicated threat model for A2aTransport", async () => {
    await makeIsolatedEnv("f15-t1-tm-a2a");
    const securityMd = await readRepoDoc("SECURITY.md");

    const block = extractListenerThreatBlock(securityMd, [/A2aTransport/i, /A2A.*Transport/i, /A2A Listener/i]);
    expect(block, "SECURITY.md must include a dedicated A2aTransport threat model section").not.toBeNull();
    const text = block ?? "";
    expect(text).toMatch(/LAN/i);
    expect(text).toMatch(/off by default|disabled by default|opt-?in/i);
    expect(text).toMatch(/mTLS/i);
    expect(text).toMatch(/bearer/i);
    expect(text).toMatch(/Ed25519|nonce|replay/i);
    expect(text).toMatch(/http:|plain\s*http|HTTPS/i);
    expect(text).toMatch(/timeout|connection|response|payload/i);
  });

  it("[Tier 1][F15] SECURITY.md documents a dedicated threat model for WyomingBridgeServer", async () => {
    await makeIsolatedEnv("f15-t1-tm-wyoming");
    const securityMd = await readRepoDoc("SECURITY.md");

    const block = extractListenerThreatBlock(securityMd, [/WyomingBridgeServer/i, /Wyoming/i]);
    expect(block, "SECURITY.md must include a dedicated WyomingBridgeServer threat model section").not.toBeNull();
    const text = block ?? "";
    expect(text).toMatch(/LAN|loopback/i);
    expect(text).toMatch(/off by default|disabled by default|opt-?in/i);
    expect(text).toMatch(/auth|token/i);
    expect(text).toMatch(/ASR|TTS|satellite|transcribe|synthesize/i);
    expect(text).toMatch(/timeout|connection|frame|response|size/i);
  });

  it("[Tier 1][F15] docs/CLAIMS.md exists and verifies all M3 listener claims with code and test references", async () => {
    await makeIsolatedEnv("f15-t1-claims-m3");
    const claimsMd = await readClaimsOrFail();

    expect(claimsMd).toMatch(/LocalApiServer|localApiServer\.ts/i);
    expect(claimsMd).toMatch(/McpServer|mcpServer\.ts/i);
    expect(claimsMd).toMatch(/A2aTransport|a2aTransport\.ts/i);
    expect(claimsMd).toMatch(/WyomingBridgeServer|wyoming\.ts/i);
    expect(claimsMd).toMatch(/read-only/i);
    expect(claimsMd).toMatch(/Host|Origin/i);
    expect(claimsMd).toMatch(/scoped\s*token|scope/i);
    expect(claimsMd).toMatch(/rate\s*limit/i);
    expect(claimsMd).toMatch(/mTLS/i);
    expect(claimsMd).toMatch(/threat\s*model/i);
  });

  it("[Tier 2][F15] Every listener threat model in SECURITY.md covers reachability, authentication, and capabilities/caps", async () => {
    await makeIsolatedEnv("f15-t2-tm-completeness");
    const securityMd = await readRepoDoc("SECURITY.md");

    const listeners: Array<{ name: string; patterns: readonly RegExp[] }> = [
      { name: "LocalApiServer", patterns: [/LocalApiServer/i, /Local API/i] },
      { name: "McpServer", patterns: [/McpServer/i, /Outbound MCP Server/i] },
      { name: "A2aTransport", patterns: [/A2aTransport/i, /A2A.*Transport/i, /A2A Listener/i] },
      { name: "WyomingBridgeServer", patterns: [/WyomingBridgeServer/i, /Wyoming/i] },
    ];

    const distinctBlocks = new Set<string>();
    for (const listener of listeners) {
      const block = extractListenerThreatBlock(securityMd, listener.patterns);
      expect(block, `Missing threat model section for ${listener.name}`).not.toBeNull();
      const text = block ?? "";
      distinctBlocks.add(text);

      // (a) Who can reach it (reachability / bind / opt-in)
      expect(text, `${listener.name} threat model must state reachability`).toMatch(
        /reachab|who can reach|bind|loopback|LAN|127\.0\.0\.1/i,
      );
      // (b) How they authenticate
      expect(text, `${listener.name} threat model must state authentication`).toMatch(
        /authenticat|bearer|mTLS|token|Ed25519|Host|Origin/i,
      );
      // (c) What they can do (capabilities & resource/rate/size/timeout caps)
      expect(text, `${listener.name} threat model must state capabilities & limits`).toMatch(
        /capabilit|what.*can do|read-only|rate\s*limit|timeout|connection|payload|response|ASR|TTS/i,
      );
    }

    // All 4 must have their own dedicated sections rather than sharing a single collapsed block
    expect(distinctBlocks.size).toBe(4);
  });

  it("[Tier 2][F15] No stale claims of write, task submission, workflow execution, or run_command on LocalApiServer across docs", async () => {
    await makeIsolatedEnv("f15-t2-no-stale-localapi-writes");

    const openApiRaw = await readRepoDoc("docs/api/openapi.yaml");
    const openApiPathsIdx = openApiRaw.indexOf("\npaths:");
    const openApiHeader = openApiPathsIdx >= 0 ? openApiRaw.slice(0, openApiPathsIdx) : openApiRaw;
    const openApiPaths = openApiPathsIdx >= 0 ? openApiRaw.slice(openApiPathsIdx) : "";

    // Structural check on openapi.yaml paths: no mutating routes/operations
    expect(openApiPaths).not.toMatch(/\/v1\/workflows\/\{[^}]+\}\/run:/);
    expect(openApiPaths).not.toMatch(/\/v1\/(?:run_command|operate):/);
    expect(openApiPaths).not.toMatch(/operationId:\s*(createTask|runWorkflow)\b/);
    const tasksBlock = /\/v1\/tasks:\n([\s\S]*?)(?=\n {2}\/v1\/|\ncomponents:|$)/.exec(openApiPaths);
    expect(tasksBlock?.[1] ?? "").not.toMatch(/^\s{4}post:/m);

    const docsToCheck = [
      { path: "SECURITY.md", content: await readRepoDoc("SECURITY.md") },
      { path: "docs/api/openapi.yaml", content: openApiHeader },
      { path: "docs/OPEN_SPEC.md", content: await readRepoDoc("docs/OPEN_SPEC.md") },
      { path: "README.md", content: await readRepoDoc("README.md") },
      {
        path: "docs/CLAIMS.md",
        // Exclude verbatim unit-test title citations (`tests/... :: "..."`) such as F02/dryRun
        // run_command tests so only actual product claims in docs/CLAIMS.md are evaluated.
        content: (await readClaimsOrFail()).replace(/`tests\/[^`]+`\s*::\s*"[^"]*"/g, ""),
      },
    ];

    const forbiddenPositiveClaims: Array<{ label: string; pattern: RegExp }> = [
      { label: "POST /v1/tasks", pattern: /POST\s+\/v1\/tasks\b/ },
      { label: "POST /v1/workflows/:id/run", pattern: /POST\s+\/v1\/workflows\/(?::id|\{id\})\/run\b/ },
      { label: "workflow triggers", pattern: /workflow triggers/i },
      { label: "task inspection and submission", pattern: /task inspection and submission/i },
      { label: "workflow listing and execution", pattern: /workflow listing and execution/i },
      { label: "run_command", pattern: /\brun_command\b/ },
    ];

    for (const doc of docsToCheck) {
      for (const check of forbiddenPositiveClaims) {
        expect(
          findPositiveDocClaims(doc.content, check.pattern),
          `${doc.path} must not actively claim ${check.label}`,
        ).toEqual([]);
      }
    }
  });

  it("[Tier 2][F15] No stale claims of plain-HTTP A2A or unauthenticated Wyoming across docs", async () => {
    await makeIsolatedEnv("f15-t2-no-stale-http-a2a-unauth-wyoming");

    const securityMd = await readRepoDoc("SECURITY.md");
    const openSpecMd = await readRepoDoc("docs/OPEN_SPEC.md");
    const readmeMd = await readRepoDoc("README.md");
    const privacyMd = await readRepoDoc("PRIVACY.md");
    const claimsMd = await readClaimsOrFail();

    expect(findPositiveDocClaims(openSpecMd, /loopback\/LAN HTTP/i)).toEqual([]);
    expect(findPositiveDocClaims(openSpecMd, /Supports.*\bHTTP\b.*mTLS/i)).toEqual([]);

    for (const [name, content] of [
      ["SECURITY.md", securityMd],
      ["docs/OPEN_SPEC.md", openSpecMd],
      ["README.md", readmeMd],
      ["PRIVACY.md", privacyMd],
      ["docs/CLAIMS.md", claimsMd],
    ] as const) {
      expect(
        findPositiveDocClaims(content, /unauthenticated\s+wyoming|wyoming.*without\s+auth/i),
        `${name} must not actively claim unauthenticated Wyoming`,
      ).toEqual([]);
      expect(
        findPositiveDocClaims(content, /plain[- ]?http\s+a2a|a2a\s+over\s+plain\s+http/i),
        `${name} must not actively claim plain-HTTP A2A`,
      ).toEqual([]);
    }
  });

  it("[Tier 2][F15] docs/api/openapi.yaml matches SECURITY.md and strictly read-only LocalApiServer contract", async () => {
    await makeIsolatedEnv("f15-t2-openapi-alignment");
    const openApiYaml = await readRepoDoc("docs/api/openapi.yaml");

    expect(openApiYaml).toMatch(/securitySchemes:\s*\n\s+bearerAuth:\s*\n\s+type:\s*http\s*\n\s+scheme:\s*bearer/);
    expect(openApiYaml).toContain('"401":');
    expect(openApiYaml).toContain('"403":');
    expect(openApiYaml).toContain('"413":');
    expect(openApiYaml).toContain('"429":');

    // Inspect every path and HTTP method in docs/api/openapi.yaml
    const pathsSectionMatch = /\npaths:\n([\s\S]*?)\ncomponents:/.exec(openApiYaml);
    expect(pathsSectionMatch?.[1]).toBeTruthy();
    const pathsBlock = pathsSectionMatch?.[1] ?? "";

    const pathLines = [...pathsBlock.matchAll(/^ {2}(\/v1\/[^:\s]+):\n([\s\S]*?)(?=^ {2}\/v1\/|$)/gm)];
    const documentedRoutes = new Map<string, string[]>();
    for (const match of pathLines) {
      const routePath = match[1] ?? "";
      const routeBody = match[2] ?? "";
      const methods = [...routeBody.matchAll(/^ {4}(get|post|put|patch|delete|options|head):/gm)].map(
        (m) => m[1] ?? "",
      );
      documentedRoutes.set(routePath, methods);
    }

    expect(documentedRoutes.get("/v1/health")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/events")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/memory")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/memory/{id}")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/memory/search")).toEqual(["post"]);
    expect(documentedRoutes.get("/v1/tasks")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/workflows")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/mcp")).toEqual(["get"]);
    expect(documentedRoutes.get("/v1/a2a")).toEqual(["get"]);
    expect(documentedRoutes.has("/v1/workflows/{id}/run")).toBe(false);
    expect(documentedRoutes.size).toBe(9);
  });

  it("[Tier 2][F15] docs/CLAIMS.md cites existing M3 code and test paths and marks zero M3 claims as planned or unverified", async () => {
    await makeIsolatedEnv("f15-t2-claims-paths-verified");
    const claimsMd = await readClaimsOrFail();

    const lines = claimsMd.split(/\r?\n/);
    const m3Lines = lines.filter(
      (line) =>
        line.trim().startsWith("|") &&
        /(localApiServer|mcpServer|a2aTransport|wyoming|Local API|Wyoming|mTLS|Host\/Origin|threat model|m3_)/i.test(
          line,
        ),
    );
    expect(m3Lines.length).toBeGreaterThan(0);

    let citedPathsCount = 0;
    let citedM3Test = false;
    for (const row of m3Lines) {
      // Status words in the row's own text; a code span (`//TODO`, quoted as an example of
      // content) is not one.
      const prose = row.replace(/`[^`]*`/g, "");
      expect(prose, `M3 claim row must not be planned/unverified: ${row}`).not.toMatch(
        /\b(planned|unverified|pending|todo)\b/i,
      );
      const pathMatches = [
        ...row.matchAll(/\b((?:src|plugins|tests|docs)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+|(?:README|PRIVACY|SECURITY)\.md)\b/g),
      ];
      for (const m of pathMatches) {
        const rel = m[1];
        if (!rel) continue;
        citedPathsCount += 1;
        expect(existsSync(resolve(REPO_ROOT, rel)), `Cited path does not exist: ${rel}`).toBe(true);
        if (rel.startsWith("tests/") && /m3_|localApi|mcpServer|a2a|wyoming/i.test(rel)) {
          citedM3Test = true;
        }
      }
    }
    expect(citedPathsCount).toBeGreaterThan(0);
    expect(citedM3Test).toBe(true);
  });
});
