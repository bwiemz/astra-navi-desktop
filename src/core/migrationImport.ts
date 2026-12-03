import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import { McpServerConfigSchema, type McpServerConfig } from "./mcpClient.ts";
import { dataDir } from "./paths.ts";
import { sanitizePersonaText } from "./personaCard.ts";
import { canonical, isInside } from "./riskRules.ts";
import {
  AGENTSKILLS_RELATIVE_DIR,
  buildSecurityScanReport,
  parseSkillMd,
  scanMcpServerSecurity,
  scanTextSecurity,
  type SecurityScanFinding,
  type SecurityScanReport,
} from "./skillMdLoader.ts";

/**
 * OpenClaw & Hermes Migration Wizard (`astranavi import --from openclaw|hermes --dry-run`).
 *
 * Safely migrates `SOUL.md`, `MEMORY.md`, `SKILL.md` skills, and MCP server configs into
 * Astra Navi native formats while running the built-in OWASP MCP / ClawHavoc static security
 * scanner on every artifact BEFORE any imported skill or MCP server can activate.
 */

export type MigrationSourceKind = "openclaw" | "hermes";

export type ImportedMemoryKind = "profile" | "preference" | "project" | "fact" | "episode";

export interface ImportedSoulPersona {
  displayName: string;
  userAddress?: string;
  greetingStyle: string;
  traits: string[];
  bio: string;
  speakInThirdPerson: boolean;
  source: "custom";
  sourceName: string;
  originFile: string;
  untrusted: true;
}

export interface ImportedMemoryEntry {
  kind: ImportedMemoryKind;
  text: string;
  tags: string[];
  source: "imported";
  provenance: "imported";
  trust: "untrusted";
  tainted: true;
  classification: "local-only";
  originFile: string;
}

export interface QuarantinedMemoryEntry {
  originFile: string;
  line: number;
  redactedPreview: string;
  findings: SecurityScanFinding[];
}

export interface ImportedSkillArtifact {
  name: string;
  description: string;
  sourceDir: string;
  sourceFile: string;
  targetRelativePath: string;
  sha256: string;
  content: string;
  auxiliaryFiles: { relativePath: string; content: string }[];
  allowedTools: string[];
  tags: string[];
}

export interface BlockedSkillArtifact {
  name: string;
  sourceFile: string;
  reason: string;
  scanReport: SecurityScanReport;
}

export interface BlockedMcpServerArtifact {
  id: string;
  sourceFile: string;
  reason: string;
  scanReport: SecurityScanReport;
}

export interface MigrationImportOptions {
  from: MigrationSourceKind;
  /** Explicit source root directory (defaults to `~/.openclaw` or `~/.hermes`). */
  sourceDir?: string;
  /** Target Astra Navi data/workspace root for converted outputs (untouched on `dryRun: true`). */
  targetDir?: string;
  /** When true, performs full discovery, conversion, and security scanning with zero disk writes. */
  dryRun?: boolean;
  home?: string;
}

export interface MigrationImportReport {
  from: MigrationSourceKind;
  sourceDir: string;
  targetDir: string;
  dryRun: boolean;
  discoveredFiles: string[];
  soul: ImportedSoulPersona | null;
  blockedSoul: { originFile: string; scanReport: SecurityScanReport } | null;
  importedMemories: ImportedMemoryEntry[];
  quarantinedMemories: QuarantinedMemoryEntry[];
  importedSkills: ImportedSkillArtifact[];
  blockedSkills: BlockedSkillArtifact[];
  importedMcpServers: McpServerConfig[];
  blockedMcpServers: BlockedMcpServerArtifact[];
  plannedWrites: string[];
  writtenFiles: string[];
  securitySummary: SecurityScanReport;
}

const MAX_IMPORT_FILE_BYTES = 512 * 1024;

/** Resolves default OpenClaw or Hermes source roots when `--source` is omitted. */
export function defaultMigrationSourceCandidates(
  from: MigrationSourceKind,
  home = homedir(),
): string[] {
  if (from === "openclaw") {
    return [
      join(home, ".openclaw"),
      join(home, ".clawdbot"),
      join(home, ".moltbot"),
    ];
  }
  return [
    join(home, ".hermes"),
    join(home, ".hermes-agent"),
  ];
}

async function resolveSourceDir(options: MigrationImportOptions): Promise<string> {
  const home = options.home ?? homedir();
  if (options.sourceDir) {
    return resolve(options.sourceDir);
  }
  const candidates = defaultMigrationSourceCandidates(options.from, home);
  for (const cand of candidates) {
    const info = await stat(cand).catch(() => null);
    if (info?.isDirectory()) return cand;
  }
  return candidates[0] ?? join(home, `.${options.from}`);
}

async function readBoundedTextIfExists(filePath: string): Promise<string | null> {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile() || info.size > MAX_IMPORT_FILE_BYTES) return null;
  return readFile(filePath, "utf8").catch(() => null);
}

// ---------- SOUL.md -> Astra Character Persona ----------

function stripHtmlCommentsPreservingLines(raw: string): string {
  return raw.replace(/<!--[\s\S]*?(?:-->|$)/g, (block) => block.replace(/[^\r\n]/g, ""));
}

function parseSoulMarkdown(
  rawSoul: string,
  from: MigrationSourceKind,
  originFile: string,
  identityText?: string | null,
  userText?: string | null,
): ImportedSoulPersona {
  const cleanSoul = stripHtmlCommentsPreservingLines(rawSoul);
  const cleanIdentity = identityText ? stripHtmlCommentsPreservingLines(identityText) : "";
  const cleanUser = userText ? stripHtmlCommentsPreservingLines(userText) : "";
  const combinedHeader = `${cleanIdentity}\n${cleanSoul}`;
  const nameMatch =
    /^(?:[-*]\s*)?(?:\*\*)?(?:name|persona|assistant|identity)(?:\*\*)?\s*:\s*(.+)$/im.exec(
      combinedHeader,
    ) ?? /^#\s+(?:SOUL(?:\.md)?\s*[-:—]\s*)?(.+)$/im.exec(cleanSoul);
  const rawName = nameMatch?.[1]?.trim() ?? "";
  const cleanedName =
    rawName && !/^(?:soul|identity|persona|system)$/i.test(rawName)
      ? sanitizePersonaText(rawName, 40)
      : from === "openclaw"
        ? "OpenClaw Companion"
        : "Hermes Companion";

  const userAddrMatch =
    /^(?:[-*]\s*)?(?:\*\*)?(?:user\s*address|call\s*(?:me|user)|address\s*as|preferred\s*name)(?:\*\*)?\s*:\s*(.+)$/im.exec(
      `${cleanUser}\n${cleanSoul}`,
    );
  const userAddress = userAddrMatch?.[1]
    ? sanitizePersonaText(userAddrMatch[1], 40)
    : undefined;

  const greetingMatch =
    /^(?:[-*]\s*)?(?:\*\*)?(?:greeting|greeting\s*style|tone)(?:\*\*)?\s*:\s*(.+)$/im.exec(cleanSoul);
  const greetingStyle = greetingMatch?.[1] ? sanitizePersonaText(greetingMatch[1], 160) : "";

  const traits: string[] = [];
  for (const line of cleanSoul.split(/\r?\n/)) {
    const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
    if (!bullet?.[1]) continue;
    const item = sanitizePersonaText(bullet[1].replace(/\*\*/g, ""), 160);
    if (item.length >= 3 && !traits.includes(item) && traits.length < 8) {
      traits.push(item);
    }
  }

  const paragraphLines = cleanSoul
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#") && !/^[-*•]\s+/.test(l));
  const bio = sanitizePersonaText(paragraphLines.join(" "), 800);
  const speakInThirdPerson = /\bthird[- ]person\b/i.test(cleanSoul);

  return {
    displayName: cleanedName,
    ...(userAddress ? { userAddress } : {}),
    greetingStyle,
    traits,
    bio,
    speakInThirdPerson,
    source: "custom",
    sourceName: `${from}-soul`,
    originFile,
    untrusted: true,
  };
}

// ---------- MEMORY.md -> Astra Memory Entries ----------

function inferMemoryKind(sectionHeading: string, text: string): ImportedMemoryKind {
  const h = sectionHeading.toLowerCase();
  if (/prefer|style|like|dislike|habit/.test(h)) return "preference";
  if (/project|repo|work|build|roadmap|code/.test(h)) return "project";
  if (/profile|about|identity|user|bio/.test(h)) return "profile";
  if (/episode|log|history|journal|session|event|timeline/.test(h)) return "episode";
  if (/\b(?:i prefer|prefers?|likes?|dislikes?|favorite|favourite)\b/i.test(text)) {
    return "preference";
  }
  if (/\b(?:working on|project|repository|building)\b/i.test(text)) return "project";
  return "fact";
}

function parseMemoryMarkdown(
  rawMemory: string,
  from: MigrationSourceKind,
  originFile: string,
): {
  imported: ImportedMemoryEntry[];
  quarantined: QuarantinedMemoryEntry[];
} {
  const imported: ImportedMemoryEntry[] = [];
  const quarantined: QuarantinedMemoryEntry[] = [];

  // Extract and scan every HTML comment block (including multi-line and unclosed comments)
  // before line-by-line parsing so split-line prompt injections cannot evade single-line scanning
  // and comment text is never imported into memory entries.
  const commentRe = /<!--[\s\S]*?(?:-->|$)/g;
  let commentMatch: RegExpExecArray | null;
  while ((commentMatch = commentRe.exec(rawMemory)) !== null) {
    const block = commentMatch[0];
    const startLine = 1 + (rawMemory.slice(0, commentMatch.index).match(/\r?\n/g)?.length ?? 0);
    const scan = scanTextSecurity(block, `${originFile}:${startLine}`);
    if (!scan.safe) {
      const adjustedFindings = scan.findings.map((f) => ({
        ...f,
        line: f.line !== undefined ? startLine + f.line - 1 : startLine,
      }));
      quarantined.push({
        originFile,
        line: startLine,
        redactedPreview:
          adjustedFindings.map((f) => `${f.code}: ${f.snippet}`).join("; ").slice(0, 180) ||
          "[redacted]",
        findings: adjustedFindings,
      });
    }
  }

  const strippedMemory = stripHtmlCommentsPreservingLines(rawMemory);
  let section = "General";
  const lines = strippedMemory.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      section = sanitizePersonaText(headingMatch[1], 48) || "General";
      continue;
    }

    const bulletMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    const candidate = bulletMatch?.[1] ?? trimmed;
    if (candidate.length < 3) continue;

    const scan = scanTextSecurity(rawLine, `${originFile}:${i + 1}`);
    if (!scan.safe) {
      quarantined.push({
        originFile,
        line: i + 1,
        redactedPreview:
          scan.findings.map((f) => `${f.code}: ${f.snippet}`).join("; ").slice(0, 180) ||
          "[redacted]",
        findings: scan.findings,
      });
      continue;
    }

    const cleanText = sanitizePersonaText(candidate.replace(/\*\*/g, ""), 500);
    if (cleanText.length < 3) continue;
    const sectionTag = section.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    imported.push({
      kind: inferMemoryKind(section, cleanText),
      text: cleanText,
      tags: [...new Set([from, "imported", ...(sectionTag && sectionTag !== "general" ? [sectionTag] : [])])],
      source: "imported",
      provenance: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      originFile,
    });
  }

  return { imported, quarantined };
}

// ---------- MCP Config Parsing (JSON + minimal YAML for Hermes) ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeServerId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  return cleaned || "imported-mcp";
}

function parseSimpleYamlMcpServers(rawYaml: string): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  const lines = rawYaml.split(/\r?\n/);
  let inMcpBlock = false;
  let mcpIndent = -1;
  let currentId: string | null = null;
  let serverIndent = -1;
  let nestedKey: "args" | "env" | "headers" | null = null;

  const stripQuotes = (s: string): string => {
    const t = s.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inMcpBlock) {
      if (/^(?:mcp_servers|mcpServers)\s*:\s*$/.test(trimmed)) {
        inMcpBlock = true;
        mcpIndent = indent;
      }
      continue;
    }

    if (indent <= mcpIndent) {
      inMcpBlock = false;
      currentId = null;
      nestedKey = null;
      continue;
    }

    if (currentId === null || indent <= serverIndent) {
      const idMatch = /^([A-Za-z0-9_.-]+)\s*:\s*$/.exec(trimmed);
      if (idMatch?.[1]) {
        currentId = idMatch[1];
        serverIndent = indent;
        nestedKey = null;
        servers[currentId] = {};
      }
      continue;
    }

    const entry = servers[currentId];
    if (!entry) continue;

    if (nestedKey === "args" && trimmed.startsWith("- ")) {
      const arr = Array.isArray(entry["args"]) ? (entry["args"] as string[]) : [];
      arr.push(stripQuotes(trimmed.slice(2)));
      entry["args"] = arr;
      continue;
    }

    if ((nestedKey === "env" || nestedKey === "headers") && indent > serverIndent + 2) {
      const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(trimmed);
      if (kv?.[1]) {
        const rec = isRecord(entry[nestedKey]) ? (entry[nestedKey] as Record<string, string>) : {};
        rec[kv[1]] = stripQuotes(kv[2] ?? "");
        entry[nestedKey] = rec;
        continue;
      }
    }

    nestedKey = null;
    const fieldMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!fieldMatch?.[1]) continue;
    const key = fieldMatch[1];
    const val = fieldMatch[2]?.trim() ?? "";

    if (key === "args") {
      if (val.startsWith("[") && val.endsWith("]")) {
        entry["args"] = val
          .slice(1, -1)
          .split(",")
          .map((item) => stripQuotes(item))
          .filter(Boolean);
      } else {
        entry["args"] = [];
        nestedKey = "args";
      }
    } else if (key === "env" || key === "headers") {
      entry[key] = {};
      nestedKey = key;
    } else if (key === "command" || key === "url" || key === "cwd" || key === "transport" || key === "name") {
      entry[key] = stripQuotes(val);
    }
  }

  return servers;
}

function extractRawMcpEntriesFromJson(
  parsed: unknown,
): { id: string; raw: Record<string, unknown> }[] {
  const entries: { id: string; raw: Record<string, unknown> }[] = [];
  if (!isRecord(parsed)) return entries;

  const pushMap = (mapObj: unknown): void => {
    if (!isRecord(mapObj)) return;
    for (const [id, val] of Object.entries(mapObj)) {
      if (isRecord(val)) entries.push({ id, raw: val });
    }
  };

  pushMap(parsed["mcpServers"]);
  pushMap(parsed["mcp_servers"]);

  if (isRecord(parsed["mcp"])) {
    const mcp = parsed["mcp"];
    if (Array.isArray(mcp["servers"])) {
      for (const item of mcp["servers"]) {
        if (isRecord(item) && typeof item["id"] === "string") {
          entries.push({ id: item["id"], raw: item });
        }
      }
    } else {
      pushMap(mcp["servers"]);
    }
  }

  if (isRecord(parsed["plugins"]) && isRecord(parsed["plugins"]["mcpServers"])) {
    pushMap(parsed["plugins"]["mcpServers"]);
  }

  return entries;
}

function normalizeRawMcpEntry(
  rawId: string,
  raw: Record<string, unknown>,
): { id: string; candidate: Record<string, unknown> } {
  const id = sanitizeServerId(rawId);
  const hasUrl = typeof raw["url"] === "string" && raw["url"].trim().length > 0;
  const transport =
    raw["transport"] === "http" || raw["transport"] === "sse" || (hasUrl && !raw["command"])
      ? "http"
      : "stdio";

  const candidate: Record<string, unknown> = {
    id,
    name: typeof raw["name"] === "string" && raw["name"].trim() ? raw["name"].trim().slice(0, 80) : id,
    transport,
    // Imported MCP servers NEVER auto-enable or get blanket read-only allow until human sign-off.
    enabled: false,
    readOnlyAutoAllow: false,
  };

  if (transport === "stdio") {
    if (typeof raw["command"] === "string") candidate["command"] = raw["command"].trim();
    if (Array.isArray(raw["args"])) {
      candidate["args"] = raw["args"].filter((a): a is string => typeof a === "string");
    }
    if (typeof raw["cwd"] === "string" && raw["cwd"].trim()) candidate["cwd"] = raw["cwd"].trim();
    if (isRecord(raw["env"])) {
      const envOut: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw["env"])) {
        if (typeof v === "string") envOut[k] = v;
      }
      if (Object.keys(envOut).length > 0) candidate["env"] = envOut;
    }
  } else {
    if (typeof raw["url"] === "string") candidate["url"] = raw["url"].trim();
    if (isRecord(raw["headers"])) {
      const hdrOut: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw["headers"])) {
        if (typeof v === "string") hdrOut[k] = v;
      }
      if (Object.keys(hdrOut).length > 0) candidate["headers"] = hdrOut;
    }
    if (isRecord(raw["oauth"])) {
      candidate["oauth"] = raw["oauth"];
    }
  }

  return { id, candidate };
}

// ---------- Skills Discovery & Scanning ----------

async function collectSkillsFromRoot(
  rootDir: string,
  discoveredFiles: string[],
  importedSkills: ImportedSkillArtifact[],
  blockedSkills: BlockedSkillArtifact[],
  seenNames: Set<string>,
): Promise<void> {
  const rootInfo = await stat(rootDir).catch(() => null);
  if (!rootInfo?.isDirectory()) return;
  const rootCanon = await canonical(rootDir);
  const dirents = await readdir(rootCanon, { withFileTypes: true }).catch(() => []);
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const entryPath = join(rootCanon, dirent.name);
    const entryCanon = await canonical(entryPath);
    if (!isInside(entryCanon, rootCanon)) continue;

    if (dirent.isDirectory()) {
      const skillFile = join(entryCanon, "SKILL.md");
      const raw = await readBoundedTextIfExists(skillFile);
      if (raw === null) continue;
      discoveredFiles.push(skillFile);

      const parsed = parseSkillMd(raw, skillFile);
      const skillName = (parsed.frontmatter.name || dirent.name)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-|-$/g, "") || dirent.name.toLowerCase();
      if (seenNames.has(skillName)) continue;
      seenNames.add(skillName);

      // Scan auxiliary scripts/references inside the skill directory too so hidden droppers can't slip in!
      const extraFindings: SecurityScanFinding[] = [...parsed.scanReport.findings];
      const auxFiles: { relativePath: string; content: string }[] = [];
      const queue = [""];
      while (queue.length > 0 && auxFiles.length < 32) {
        const rel = queue.shift();
        if (rel === undefined) break;
        const abs = rel ? join(entryCanon, rel) : entryCanon;
        const children = await readdir(abs, { withFileTypes: true }).catch(() => []);
        children.sort((a, b) => a.name.localeCompare(b.name));
        for (const child of children) {
          if (child.isSymbolicLink()) {
            extraFindings.push({
              code: "SYMLINK_OR_PATH_TRAVERSAL",
              severity: "critical",
              source: join(abs, child.name),
              snippet: child.name,
              message: `Skill "${skillName}" contains a symlink ("${child.name}"), which is blocked during import.`,
              remediation: "Remove symlinks from imported skill folders.",
            });
            continue;
          }
          const nextRel = rel ? posix.join(rel, child.name) : child.name;
          const nextAbs = join(abs, child.name);
          if (!isInside(nextAbs, entryCanon)) continue;
          if (child.isDirectory()) {
            queue.push(nextRel);
          } else if (child.isFile() && nextRel !== "SKILL.md") {
            const text = await readBoundedTextIfExists(nextAbs);
            if (text !== null) {
              const auxScan = scanTextSecurity(text, `${skillFile}:${nextRel}`);
              extraFindings.push(...auxScan.findings);
              auxFiles.push({ relativePath: nextRel, content: text });
            }
          }
        }
      }

      const combinedScan = buildSecurityScanReport(extraFindings);
      if (combinedScan.blocked) {
        blockedSkills.push({
          name: skillName,
          sourceFile: skillFile,
          reason: `Skill "${skillName}" blocked by OWASP MCP / ClawHavoc static scanner (${combinedScan.counts.critical} critical, ${combinedScan.counts.high} high finding(s)).`,
          scanReport: combinedScan,
        });
        continue;
      }

      importedSkills.push({
        name: skillName,
        description: parsed.frontmatter.description || `Imported skill ${skillName}`,
        sourceDir: entryCanon,
        sourceFile: skillFile,
        targetRelativePath: posix.join(AGENTSKILLS_RELATIVE_DIR, skillName, "SKILL.md"),
        sha256: parsed.sha256,
        content: raw,
        auxiliaryFiles: auxFiles,
        allowedTools: parsed.frontmatter.allowedTools,
        tags: parsed.frontmatter.tags,
      });
    } else if (dirent.isFile() && extname(dirent.name).toLowerCase() === ".md") {
      // Single-file legacy markdown skill -> wrap cleanly into `agentskills.io` `SKILL.md` format.
      const raw = await readBoundedTextIfExists(entryCanon);
      if (raw === null) continue;
      discoveredFiles.push(entryCanon);
      const parsed = parseSkillMd(raw, entryCanon);
      const baseSlug = basename(dirent.name, ".md")
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-|-$/g, "") || "skill";
      if (seenNames.has(baseSlug)) continue;
      seenNames.add(baseSlug);

      if (parsed.scanReport.blocked) {
        blockedSkills.push({
          name: baseSlug,
          sourceFile: entryCanon,
          reason: `Skill "${baseSlug}" blocked by OWASP MCP / ClawHavoc static scanner.`,
          scanReport: parsed.scanReport,
        });
        continue;
      }

      const hasFrontmatter = /^---\r?\n/.test(raw.replace(/^\uFEFF/, ""));
      const converted = hasFrontmatter
        ? raw
        : `---\nname: ${baseSlug}\ndescription: ${JSON.stringify(parsed.frontmatter.description || `Imported skill ${baseSlug}`)}\n---\n\n${raw.trim()}\n`;

      importedSkills.push({
        name: baseSlug,
        description: parsed.frontmatter.description || `Imported skill ${baseSlug}`,
        sourceDir: dirname(entryCanon),
        sourceFile: entryCanon,
        targetRelativePath: posix.join(AGENTSKILLS_RELATIVE_DIR, baseSlug, "SKILL.md"),
        sha256: parsed.sha256,
        content: converted,
        auxiliaryFiles: [],
        allowedTools: parsed.frontmatter.allowedTools,
        tags: parsed.frontmatter.tags,
      });
    }
  }
}

/**
 * Runs the OpenClaw / Hermes migration wizard.
 * In `--dry-run` mode (`dryRun: true`), touches ZERO files on disk while returning the
 * complete conversion plan and OWASP MCP / ClawHavoc security scan report.
 */
export async function runAgentMigration(
  options: MigrationImportOptions,
): Promise<MigrationImportReport> {
  const dryRun = options.dryRun === true;
  const sourceDir = await resolveSourceDir(options);
  const targetDir = resolve(options.targetDir ?? dataDir());

  const discoveredFiles: string[] = [];
  const allFindings: SecurityScanFinding[] = [];
  let soul: ImportedSoulPersona | null = null;
  let blockedSoul: { originFile: string; scanReport: SecurityScanReport } | null = null;
  const importedMemories: ImportedMemoryEntry[] = [];
  const quarantinedMemories: QuarantinedMemoryEntry[] = [];
  const importedSkills: ImportedSkillArtifact[] = [];
  const blockedSkills: BlockedSkillArtifact[] = [];
  const importedMcpServers: McpServerConfig[] = [];
  const blockedMcpServers: BlockedMcpServerArtifact[] = [];

  // 1. SOUL.md (+ optional IDENTITY.md / USER.md)
  const soulCandidates = [
    join(sourceDir, "SOUL.md"),
    join(sourceDir, "workspace", "SOUL.md"),
    join(sourceDir, "soul.md"),
  ];
  for (const soulPath of soulCandidates) {
    const rawSoul = await readBoundedTextIfExists(soulPath);
    if (rawSoul === null) continue;
    discoveredFiles.push(soulPath);
    const identityText = await readBoundedTextIfExists(join(dirname(soulPath), "IDENTITY.md"));
    const userText = await readBoundedTextIfExists(join(dirname(soulPath), "USER.md"));
    if (identityText !== null) discoveredFiles.push(join(dirname(soulPath), "IDENTITY.md"));
    if (userText !== null) discoveredFiles.push(join(dirname(soulPath), "USER.md"));

    const scan = scanTextSecurity(
      [rawSoul, identityText ?? "", userText ?? ""].filter(Boolean).join("\n"),
      soulPath,
    );
    allFindings.push(...scan.findings);
    if (scan.blocked) {
      blockedSoul = { originFile: soulPath, scanReport: scan };
    } else {
      soul = parseSoulMarkdown(rawSoul, options.from, soulPath, identityText, userText);
    }
    break;
  }

  // 2. MEMORY.md (+ optional Hermes `memories/*.md`)
  // Deduplicate by filesystem device/inode (and lowercased realpath fallback) so
  // case-insensitive APFS (macOS) and NTFS (Windows) do not double-import MEMORY.md and memory.md.
  const memoryFiles: string[] = [];
  const seenMemoryFileKeys = new Set<string>();
  const addMemoryFile = async (cand: string): Promise<void> => {
    const info = await stat(cand, { bigint: true }).catch(() => null);
    if (!info?.isFile()) return;
    const key =
      info.ino > 0n
        ? `ino:${info.dev.toString()}:${info.ino.toString()}`
        : `path:${cand.toLowerCase()}`;
    if (seenMemoryFileKeys.has(key)) return;
    seenMemoryFileKeys.add(key);
    memoryFiles.push(cand);
  };
  for (const cand of [
    join(sourceDir, "MEMORY.md"),
    join(sourceDir, "workspace", "MEMORY.md"),
    join(sourceDir, "memory.md"),
  ]) {
    await addMemoryFile(cand);
  }
  const memoriesSubdir = join(sourceDir, "memories");
  const memoriesSubInfo = await stat(memoriesSubdir).catch(() => null);
  if (memoriesSubInfo?.isDirectory()) {
    const entries = await readdir(memoriesSubdir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isSymbolicLink() && entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
        await addMemoryFile(join(memoriesSubdir, entry.name));
      }
    }
  }
  for (const memFile of memoryFiles) {
    const rawMem = await readBoundedTextIfExists(memFile);
    if (rawMem === null) continue;
    discoveredFiles.push(memFile);
    const parsed = parseMemoryMarkdown(rawMem, options.from, memFile);
    importedMemories.push(...parsed.imported);
    quarantinedMemories.push(...parsed.quarantined);
    for (const q of parsed.quarantined) {
      allFindings.push(...q.findings);
    }
  }

  // 3. Skills (`skills/`, `workspace/skills/`, `.agents/skills/`)
  const seenSkillNames = new Set<string>();
  const skillRoots = [
    join(sourceDir, AGENTSKILLS_RELATIVE_DIR),
    join(sourceDir, "skills"),
    join(sourceDir, "workspace", AGENTSKILLS_RELATIVE_DIR),
    join(sourceDir, "workspace", "skills"),
  ];
  for (const root of skillRoots) {
    await collectSkillsFromRoot(root, discoveredFiles, importedSkills, blockedSkills, seenSkillNames);
  }
  for (const blocked of blockedSkills) {
    allFindings.push(...blocked.scanReport.findings);
  }

  // 4. MCP Configs (JSON + YAML)
  const mcpConfigCandidates =
    options.from === "openclaw"
      ? [
          join(sourceDir, "openclaw.json"),
          join(sourceDir, "mcp.json"),
          join(sourceDir, "config.json"),
          join(sourceDir, "workspace", "mcp.json"),
        ]
      : [
          join(sourceDir, "config.yaml"),
          join(sourceDir, "config.yml"),
          join(sourceDir, "mcp_servers.json"),
          join(sourceDir, "mcp.json"),
          join(sourceDir, "config.json"),
        ];

  const seenServerIds = new Set<string>();
  for (const cfgPath of mcpConfigCandidates) {
    const rawText = await readBoundedTextIfExists(cfgPath);
    if (rawText === null) continue;
    discoveredFiles.push(cfgPath);
    const ext = extname(cfgPath).toLowerCase();
    let rawEntries: { id: string; raw: Record<string, unknown> }[];

    if (ext === ".yaml" || ext === ".yml") {
      const yamlMap = parseSimpleYamlMcpServers(rawText);
      rawEntries = Object.entries(yamlMap).map(([id, raw]) => ({ id, raw }));
    } else {
      try {
        const parsedJson = JSON.parse(rawText) as unknown;
        rawEntries = extractRawMcpEntriesFromJson(parsedJson);
      } catch {
        continue;
      }
    }

    for (const entry of rawEntries) {
      const { id, candidate } = normalizeRawMcpEntry(entry.id, entry.raw);
      if (seenServerIds.has(id)) continue;
      seenServerIds.add(id);

      const scan = scanMcpServerSecurity(id, candidate, cfgPath);
      allFindings.push(...scan.findings);
      if (scan.blocked) {
        blockedMcpServers.push({
          id,
          sourceFile: cfgPath,
          reason: `MCP server "${id}" blocked before activation (${scan.counts.critical} critical, ${scan.counts.high} high finding(s)).`,
          scanReport: scan,
        });
        continue;
      }

      const validated = McpServerConfigSchema.safeParse(candidate);
      if (!validated.success) {
        const fallbackReport = buildSecurityScanReport([
          {
            code: "INSECURE_MCP_CONFIG",
            severity: "high",
            source: `${cfgPath}#mcp:${id}`,
            snippet: id,
            message: validated.error.issues[0]?.message ?? "Invalid MCP server config.",
            remediation: "Correct the MCP server configuration before importing.",
          },
        ]);
        allFindings.push(...fallbackReport.findings);
        blockedMcpServers.push({
          id,
          sourceFile: cfgPath,
          reason: fallbackReport.findings[0]?.message ?? "Invalid MCP server config.",
          scanReport: fallbackReport,
        });
        continue;
      }
      importedMcpServers.push(validated.data);
    }
  }

  const securitySummary = buildSecurityScanReport(allFindings);
  const stagingDir = join(targetDir, "import-staging");
  const plannedWrites: string[] = [];
  if (soul) plannedWrites.push(join(stagingDir, "character.json"));
  if (importedMemories.length > 0) plannedWrites.push(join(stagingDir, "memories.json"));
  if (importedMcpServers.length > 0) plannedWrites.push(join(stagingDir, "mcp-servers.json"));
  for (const skill of importedSkills) {
    plannedWrites.push(join(targetDir, skill.targetRelativePath));
    plannedWrites.push(join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, ".astra-import-meta.json"));
    for (const aux of skill.auxiliaryFiles) {
      plannedWrites.push(join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, aux.relativePath));
    }
  }
  plannedWrites.push(join(stagingDir, "migration-report.json"));

  const writtenFiles: string[] = [];
  if (!dryRun) {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    if (soul) {
      const charPath = join(stagingDir, "character.json");
      await writeFile(charPath, `${JSON.stringify(soul, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      writtenFiles.push(charPath);
    }
    if (importedMemories.length > 0) {
      const memPath = join(stagingDir, "memories.json");
      await writeFile(memPath, `${JSON.stringify(importedMemories, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      writtenFiles.push(memPath);
    }
    if (importedMcpServers.length > 0) {
      const mcpPath = join(stagingDir, "mcp-servers.json");
      await writeFile(mcpPath, `${JSON.stringify({ servers: importedMcpServers }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      writtenFiles.push(mcpPath);
    }
    const importedAt = new Date().toISOString();
    for (const skill of importedSkills) {
      const skillDest = join(targetDir, skill.targetRelativePath);
      await mkdir(dirname(skillDest), { recursive: true, mode: 0o700 });
      await writeFile(skillDest, skill.content, { encoding: "utf8", mode: 0o600 });
      writtenFiles.push(skillDest);
      const metaDest = join(dirname(skillDest), ".astra-import-meta.json");
      await writeFile(
        metaDest,
        `${JSON.stringify(
          {
            untrusted: true,
            tainted: true,
            importedFrom: options.from,
            originFile: skill.sourceFile,
            sha256: skill.sha256,
            importedAt,
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      writtenFiles.push(metaDest);
      for (const aux of skill.auxiliaryFiles) {
        const auxDest = join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, aux.relativePath);
        await mkdir(dirname(auxDest), { recursive: true, mode: 0o700 });
        await writeFile(auxDest, aux.content, { encoding: "utf8", mode: 0o600 });
        writtenFiles.push(auxDest);
      }
    }
    const reportPath = join(stagingDir, "migration-report.json");
    const redactedReport = {
      from: options.from,
      sourceDir,
      targetDir,
      dryRun: false,
      soulImported: soul !== null,
      soulBlocked: blockedSoul !== null,
      importedMemoryCount: importedMemories.length,
      quarantinedMemoryCount: quarantinedMemories.length,
      importedSkills: importedSkills.map((s) => s.name),
      blockedSkills: blockedSkills.map((s) => ({ name: s.name, reason: s.reason })),
      importedMcpServers: importedMcpServers.map((s) => ({
        id: s.id,
        transport: s.transport,
        enabled: s.enabled,
        readOnlyAutoAllow: s.readOnlyAutoAllow,
      })),
      blockedMcpServers: blockedMcpServers.map((s) => ({ id: s.id, reason: s.reason })),
      securitySummary,
    };
    await writeFile(reportPath, `${JSON.stringify(redactedReport, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    writtenFiles.push(reportPath);
  }

  return {
    from: options.from,
    sourceDir,
    targetDir,
    dryRun,
    discoveredFiles,
    soul,
    blockedSoul,
    importedMemories,
    quarantinedMemories,
    importedSkills,
    blockedSkills,
    importedMcpServers,
    blockedMcpServers,
    plannedWrites,
    writtenFiles,
    securitySummary,
  };
}

/** Formats a clear CLI report for `astranavi import --from openclaw|hermes [--dry-run]`. */
export function formatMigrationReport(report: MigrationImportReport): string {
  const lines: string[] = [
    `Astra Navi Migration Wizard (${report.from}${report.dryRun ? " --dry-run" : ""})`,
    `Source: ${report.sourceDir}`,
    `Target: ${report.targetDir}`,
    `Discovered files: ${report.discoveredFiles.length}`,
    "",
    `Persona (SOUL.md): ${
      report.soul
        ? `ready (${report.soul.displayName}, ${report.soul.traits.length} trait(s))`
        : report.blockedSoul
          ? `BLOCKED (${report.blockedSoul.scanReport.findings.length} security finding(s))`
          : "none found"
    }`,
    `Memories (MEMORY.md): ${report.importedMemories.length} clean, ${report.quarantinedMemories.length} quarantined`,
    `Skills (SKILL.md): ${report.importedSkills.length} clean, ${report.blockedSkills.length} blocked`,
    `MCP servers: ${report.importedMcpServers.length} clean (staged disabled), ${report.blockedMcpServers.length} blocked`,
    `Security scan: ${report.securitySummary.safe ? "CLEAN" : "FINDINGS BLOCKED"} (critical=${report.securitySummary.counts.critical}, high=${report.securitySummary.counts.high}, warning=${report.securitySummary.counts.warning})`,
  ];

  if (report.securitySummary.findings.length > 0) {
    lines.push("", "Blocked / Flagged Security Findings:");
    for (const finding of report.securitySummary.findings) {
      const loc = finding.line ? `:${finding.line}` : "";
      lines.push(
        `  - [${finding.severity.toUpperCase()} ${finding.code}] ${finding.source}${loc}: ${finding.message}`,
      );
      lines.push(`    Snippet: ${finding.snippet}`);
    }
  }

  if (report.dryRun) {
    lines.push("", `Dry-run complete: 0 files written (${report.plannedWrites.length} file(s) planned).`);
  } else {
    lines.push("", `Import complete: ${report.writtenFiles.length} file(s) written.`);
  }

  return lines.join("\n");
}
