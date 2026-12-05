import { constants as fsConstants, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { McpServerConfigSchema, type McpServerConfig } from "./mcpClient.ts";
import { dataDir, workspaceDir } from "./paths.ts";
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
import {
  IMPORTED_SKILL_NOTE,
  skillTextDigest,
  type ImportedSkillEntry,
} from "./importedSkillRecord.ts";
import { isInsideDataDir, type LeftBehind, type LeftBehindReason } from "./transientDirs.ts";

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

export interface SkippedSkillArtifact {
  name: string;
  reason: "name-taken";
}

/** The import was told to write under the data folder. Nothing was written. */
export class ImportTargetRefusedError extends Error {
  readonly code = "IMPORT_TARGET_REFUSED" as const;
  constructor(target: string) {
    super(
      `"${target}" is inside Astra Navi's data folder, where only sealed files are kept. Imported skills are not written there: they go to her own folder.`,
    );
    this.name = "ImportTargetRefusedError";
  }
}

/**
 * An import that would write skills was given nothing to record them with (`beforeWrite`).
 * Nothing was written: every import records its skills, sealed, before any file of them.
 */
export class ImportNotRecordedError extends Error {
  readonly code = "IMPORT_NOT_RECORDED" as const;
  constructor() {
    super(
      "Imported skills are recorded, sealed, in her data before any file of them is written, and this import had no way to record them, so nothing was imported. Use `astra import` (her data must be unlocked).",
    );
    this.name = "ImportNotRecordedError";
  }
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
  /**
   * Her folder (`workspaceDir()` when not given): the skills are written to `.agents/skills`
   * in it, beside the user's own. Untouched on `dryRun: true`. A target under the data
   * folder is refused: everything there is sealed, and a skill is read from disk as it is.
   */
  targetDir?: string;
  /** The data folder the import stays out of (`dataDir()` when not given). */
  dataDir?: string;
  /**
   * Called with the skills about to be written, before any file of theirs is; the import
   * stops, writing nothing, if it throws. Her daemon records them here, sealed
   * (`ImportedSkillRecord`), so a note beside one that goes missing cannot make it trusted.
   * Required for an import that writes skills: without it, it is refused whole
   * (`ImportNotRecordedError`). A dry run never calls it.
   */
  beforeWrite?: (skills: readonly ImportedSkillEntry[]) => Promise<void>;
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
  /** Skills not imported because one of that name is in her folder already: never written over. */
  skippedSkills: SkippedSkillArtifact[];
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

/**
 * Reads files and folders of the import source without ever leaving it. The source folder
 * itself may be a link (it is the one the user chose); nothing inside it may be: a link is
 * skipped and reported, a path whose real location is outside the source is skipped, and a
 * file is opened with O_NOFOLLOW and checked to be the same regular file that was looked at.
 */
interface SourceReader {
  /** Text of a regular file inside the source, or null when absent, too large or refused. */
  text(filePath: string): Promise<string | null>;
  /** Identity of a regular file inside the source (for de-duplication), or null. */
  fileKey(filePath: string): Promise<string | null>;
  /** True for a real folder (not a link) inside the source. */
  isDir(dirPath: string): Promise<boolean>;
  /** Records that a link was met and refused. */
  refuseLink(path: string): void;
}

async function makeSourceReader(
  sourceDir: string,
  findings: SecurityScanFinding[],
): Promise<SourceReader> {
  const rootReal = await realpath(sourceDir).catch(() => resolve(sourceDir));
  const refused = new Set<string>();
  const refuse = (path: string, message: string): void => {
    if (refused.has(path)) return;
    refused.add(path);
    findings.push({
      code: "SYMLINK_OR_PATH_TRAVERSAL",
      severity: "high",
      source: path,
      snippet: basename(path),
      message,
      remediation: "Copy the file into the import folder instead of linking to it.",
    });
  };
  const refuseLink = (path: string): void =>
    refuse(
      path,
      `"${basename(path)}" is a link (or lies behind one); links are never followed during import.`,
    );
  // A hard link is not a link to lstat or realpath: its path is inside the source, but the
  // same file has another name that may be anywhere on this disk (a key, a token file).
  const refuseHardLink = (path: string): void =>
    refuse(
      path,
      `"${basename(path)}" is a hard link (the same file has another name, possibly outside the import folder); it is not read.`,
    );
  /** lstat of a path that is not a link and whose real location is inside the source. */
  const contained = async (path: string): Promise<Stats | null> => {
    const info = await lstat(path).catch(() => null);
    if (!info) return null;
    if (info.isSymbolicLink()) {
      refuseLink(path);
      return null;
    }
    if (info.isFile() && info.nlink > 1) {
      refuseHardLink(path);
      return null;
    }
    const real = await realpath(path).catch(() => null);
    if (real === null) return null;
    if (!isInside(real, rootReal)) {
      // A folder on the way here is a link that leads out of the source.
      refuseLink(path);
      return null;
    }
    return info;
  };
  return {
    refuseLink,
    async isDir(dirPath) {
      return (await contained(dirPath))?.isDirectory() === true;
    },
    async fileKey(filePath) {
      const info = await contained(filePath);
      if (!info?.isFile()) return null;
      return info.ino > 0 ? `ino:${info.dev}:${info.ino}` : `path:${filePath.toLowerCase()}`;
    },
    async text(filePath) {
      const info = await contained(filePath);
      if (!info?.isFile() || info.size > MAX_IMPORT_FILE_BYTES) return null;
      const noFollow = fsConstants.O_NOFOLLOW ?? 0;
      const nonBlock = fsConstants.O_NONBLOCK ?? 0;
      const handle = await open(filePath, fsConstants.O_RDONLY | noFollow | nonBlock).catch(
        () => null,
      );
      if (!handle) return null;
      try {
        const opened = await handle.stat();
        // Swapped between the look and the open: not the file that was checked.
        if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) return null;
        // Given a second name since it was looked at.
        if (opened.nlink > 1) {
          refuseHardLink(filePath);
          return null;
        }
        if (opened.size > MAX_IMPORT_FILE_BYTES) return null;
        return await handle.readFile({ encoding: "utf8" });
      } catch {
        return null;
      } finally {
        await handle.close().catch(() => undefined);
      }
    },
  };
}

/**
 * Writes imported files under the target folder without following links: every folder on
 * the way is created or checked to be a real folder, and each file is opened with
 * O_NOFOLLOW. Files this run created are removed again if the import fails part-way.
 */
class ContainedWriter {
  private readonly targetDir: string;
  private readonly created: string[] = [];
  private readonly createdDirs: string[] = [];

  constructor(targetDir: string) {
    this.targetDir = targetDir;
  }

  private async ensureDir(dirPath: string): Promise<void> {
    const rel = relative(this.targetDir, dirPath);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Refusing to write outside the import target: ${dirPath}`);
    }
    let current = this.targetDir;
    for (const part of rel.split(sep).filter(Boolean)) {
      current = join(current, part);
      const info = await lstat(current).catch(() => null);
      if (!info) {
        await mkdir(current, { mode: 0o700 });
        this.createdDirs.push(current);
        continue;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(
          `Refusing to write imported files through "${current}": it is a link or not a folder.`,
        );
      }
    }
  }

  /** Writes a new file: one that is there already, or a link in its place, is never written over. */
  async write(filePath: string, content: string): Promise<void> {
    await this.ensureDir(dirname(filePath));
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let handle: FileHandle;
    try {
      handle = await open(
        filePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
        0o600,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "EEXIST") {
        throw new Error(
          `Refusing to write imported file "${filePath}": something is there already.`,
          { cause: error },
        );
      }
      throw error;
    }
    this.created.push(filePath);
    try {
      await handle.writeFile(content, { encoding: "utf8" });
    } finally {
      await handle.close();
    }
  }

  /** Removes what this run created, newest first; used when the import fails. */
  async rollback(): Promise<void> {
    for (const file of this.created.reverse()) {
      await unlink(file).catch(() => undefined);
    }
    for (const dir of this.createdDirs.reverse()) {
      await rmdir(dir).catch(() => undefined);
    }
  }
}

/** What older versions wrote into `import-staging` in the data folder, and nothing else. */
const LEGACY_STAGING_FILES: readonly string[] = [
  "character.json",
  "memories.json",
  "mcp-servers.json",
  "migration-report.json",
];

/** The first bytes of a plain file, read without following a link; null for anything else. */
async function headOfFile(path: string, bytes: number): Promise<Buffer | null> {
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  );
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(bytes, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Removes what older versions staged in `import-staging` in the data folder: plaintext copies
 * of the imported persona, memories and MCP server configs (env tokens included). Only those
 * four files, each a plain file in JSON as they wrote it, are removed; anything else there, a
 * link included, is left where it is (unfollowed) and returned, each with a code for why.
 */
export async function removeLegacyImportStaging(dataDirPath: string): Promise<LeftBehind[]> {
  const staging = join(dataDirPath, "import-staging");
  const left: LeftBehind[] = [];
  const info = await lstat(staging).catch(() => null);
  if (!info) return left;
  if (!info.isDirectory()) {
    left.push({ path: "import-staging", why: info.isSymbolicLink() ? "link" : "not-recognised" });
    return left;
  }
  for (const entry of await readdir(staging, { withFileTypes: true })) {
    const rel = `import-staging/${entry.name}`;
    if (entry.isSymbolicLink()) {
      left.push({ path: rel, why: "link" });
      continue;
    }
    const head = LEGACY_STAGING_FILES.includes(entry.name)
      ? await headOfFile(join(staging, entry.name), 64)
      : null;
    if (head && /^\s*[[{]/.test(head.toString("utf8"))) {
      await unlink(join(staging, entry.name));
    } else {
      left.push({ path: rel, why: "not-recognised" });
    }
  }
  if (left.length === 0) await rmdir(staging).catch(() => undefined);
  return left;
}

/** A skill folder larger than this is not one an import wrote: it is left where it is. */
const MAX_MOVED_SKILL_FILES = 500;
const MAX_MOVED_SKILL_BYTES = 32 * 1024 * 1024;

export interface MovedSkills {
  /** Folders, relative to her skills folder, the older skills were moved to. */
  moved: string[];
  /** Paths, relative to the data folder, left where they were, each with a code for why. */
  left: LeftBehind[];
}

/**
 * The note for a skill moved out of the data folder: that it is not trusted (as nothing in
 * that folder was), which program it came from when an older note said so, and the digest
 * of its text. Never when it was imported, nor the file it came from.
 */
async function noteForMovedSkill(skillDir: string, hasNote: boolean): Promise<string> {
  let importedFrom = "external";
  let sha256: string | undefined;
  const head = hasNote ? await headOfFile(join(skillDir, IMPORTED_SKILL_NOTE), 64 * 1024) : null;
  if (head) {
    try {
      const older = JSON.parse(head.toString("utf8")) as Record<string, unknown>;
      if (older["importedFrom"] === "openclaw" || older["importedFrom"] === "hermes") {
        importedFrom = older["importedFrom"];
      }
      const digest = older["sha256"];
      if (typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) sha256 = digest;
    } catch {
      // Not a note she wrote: the skill is marked as imported from elsewhere.
    }
  }
  return `${JSON.stringify(
    { untrusted: true, tainted: true, importedFrom, ...(sha256 ? { sha256 } : {}) },
    null,
    2,
  )}\n`;
}

/** What a skill folder holds, or why it is not one to move: a link, or not a skill. */
async function listSkillFolder(
  dir: string,
): Promise<{ files: string[]; dirs: string[] } | LeftBehindReason> {
  const files: string[] = [];
  const dirs: string[] = [];
  let bytes = 0;
  const walk = async (rel: string): Promise<LeftBehindReason | null> => {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
      const child = rel ? join(rel, entry.name) : entry.name;
      if (entry.isSymbolicLink()) return "link";
      if (entry.isDirectory()) {
        dirs.push(child);
        const why = await walk(child);
        if (why) return why;
        continue;
      }
      if (!entry.isFile()) return "not-recognised";
      bytes += (await lstat(join(dir, child))).size;
      files.push(child);
      if (files.length > MAX_MOVED_SKILL_FILES || bytes > MAX_MOVED_SKILL_BYTES) {
        return "not-recognised";
      }
    }
    return null;
  };
  const why = await walk("");
  if (why) return why;
  return files.includes("SKILL.md") ? { files, dirs } : "not-recognised";
}

/** Makes a new folder for `name` in `parent`, under another name if that one is taken. */
async function claimFolder(parent: string, name: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const suffix = attempt === 0 ? "" : `.from-data-folder${attempt === 1 ? "" : `-${attempt}`}`;
    const candidate = join(parent, `${name}${suffix}`);
    try {
      // Not recursive: a folder that is there already is never taken over.
      await mkdir(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`No free name for the skill "${name}".`);
}

/** Copies one skill folder into a new folder of its own, checks every copy, then removes the original. */
async function moveSkillFolder(
  source: string,
  skillsDirPath: string,
  name: string,
  listing: { files: string[]; dirs: string[] },
): Promise<string> {
  const target = await claimFolder(skillsDirPath, name);
  const createdFiles: string[] = [];
  const createdDirs: string[] = [target];
  try {
    // The note first: a move cut short leaves a note with no skill, never a skill with no note.
    const note = join(target, IMPORTED_SKILL_NOTE);
    const handle = await open(
      note,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    createdFiles.push(note);
    try {
      await handle.writeFile(
        await noteForMovedSkill(source, listing.files.includes(IMPORTED_SKILL_NOTE)),
      );
    } finally {
      await handle.close();
    }
    for (const dir of listing.dirs) {
      await mkdir(join(target, dir), { mode: 0o700 });
      createdDirs.push(join(target, dir));
    }
    for (const file of listing.files) {
      if (file === IMPORTED_SKILL_NOTE) continue;
      const copy = join(target, file);
      await copyFile(join(source, file), copy, fsConstants.COPYFILE_EXCL);
      createdFiles.push(copy);
      await chmod(copy, 0o600).catch(() => undefined);
      if (!(await readFile(copy)).equals(await readFile(join(source, file)))) {
        throw new Error(`The copy of "${join(source, file)}" did not match it.`);
      }
    }
  } catch (error) {
    // Only what this move made, in a folder it made: nothing of the user's is touched. Newest
    // first, so the note is the last to go.
    for (const file of createdFiles.reverse()) await unlink(file).catch(() => undefined);
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => undefined);
    throw error;
  }
  // Every copy is whole: the originals go, the skill itself first.
  const order = ["SKILL.md", ...listing.files.filter((file) => file !== "SKILL.md")];
  for (const file of order) await unlink(join(source, file));
  for (const dir of [...listing.dirs].reverse()) await rmdir(join(source, dir));
  await rmdir(source);
  return target;
}

/**
 * Moves the skills an older version kept in the data folder (`.agents/skills`, where its
 * imports were written) to her skills folder, once: afterwards there are none to find. Each
 * goes into a new folder of its own (a taken name gets `.from-data-folder` added), every
 * file is copied and checked before the original is removed, and nothing in her folder is
 * written over. Each keeps a note beside it saying it is not trusted, as it was not where
 * it was. A link, or a folder with no `SKILL.md`, is left where it is and named in `left`.
 */
export async function moveLegacySkills(
  dataDirPath: string,
  skillsDirPath: string,
): Promise<MovedSkills> {
  const result: MovedSkills = { moved: [], left: [] };
  const [agentsName = ".agents", skillsName = "skills"] = AGENTSKILLS_RELATIVE_DIR.split("/");
  const agents = join(dataDirPath, agentsName);
  const legacy = join(agents, skillsName);
  for (const [dir, rel] of [
    [agents, agentsName],
    [legacy, AGENTSKILLS_RELATIVE_DIR],
  ] as const) {
    const info = await lstat(dir).catch(() => null);
    if (!info) return result;
    if (!info.isDirectory()) {
      result.left.push({ path: rel, why: info.isSymbolicLink() ? "link" : "not-recognised" });
      return result;
    }
  }
  const candidates: { name: string; listing: { files: string[]; dirs: string[] } }[] = [];
  for (const entry of await readdir(legacy, { withFileTypes: true })) {
    const rel = `${AGENTSKILLS_RELATIVE_DIR}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      result.left.push({ path: rel, why: "link" });
      continue;
    }
    const listing = entry.isDirectory()
      ? await listSkillFolder(join(legacy, entry.name)).catch(
          (): LeftBehindReason => "not-recognised",
        )
      : "not-recognised";
    if (typeof listing === "string") result.left.push({ path: rel, why: listing });
    else candidates.push({ name: entry.name, listing });
  }
  if (candidates.length > 0) {
    let outside = !(await isInsideDataDir(skillsDirPath, dataDirPath));
    if (outside) {
      await mkdir(skillsDirPath, { recursive: true, mode: 0o700 });
      // The folders exist now: decided again with every link in them followed.
      outside = !(await isInsideDataDir(skillsDirPath, dataDirPath));
    }
    for (const { name, listing } of candidates) {
      const rel = `${AGENTSKILLS_RELATIVE_DIR}/${name}`;
      if (!outside) {
        result.left.push({ path: rel, why: "no-place-outside" });
        continue;
      }
      try {
        const target = await moveSkillFolder(join(legacy, name), skillsDirPath, name, listing);
        result.moved.push(relative(skillsDirPath, target));
      } catch {
        result.left.push({ path: rel, why: "move-failed" });
      }
    }
  }
  for (const entry of await readdir(agents).catch(() => [])) {
    if (entry !== skillsName) {
      result.left.push({ path: `${agentsName}/${entry}`, why: "not-recognised" });
    }
  }
  // A folder that still holds something stays.
  await rmdir(legacy).catch(() => undefined);
  await rmdir(agents).catch(() => undefined);
  return result;
}

// ---------- SOUL.md -> Astra Character Persona ----------

/** An imported SOUL.md persona as it is held in config for the owner to read: never applied. */
export interface HeldImportedPersona {
  from: MigrationSourceKind;
  importedAt: string;
  sourceName: string;
  displayName: string;
  userAddress?: string;
  greetingStyle: string;
  traits: string[];
  speakInThirdPerson: boolean;
  bio: string;
}

/**
 * The record kept when the owner asks to import a SOUL.md persona. It is untrusted text from
 * another program, so it is held for the owner to read and never becomes her character.
 */
export function holdImportedPersona(
  soul: ImportedSoulPersona,
  from: MigrationSourceKind,
  at: Date = new Date(),
): HeldImportedPersona {
  return {
    from,
    importedAt: at.toISOString(),
    sourceName: sanitizePersonaText(soul.sourceName, 80),
    displayName: sanitizePersonaText(soul.displayName, 40),
    ...(soul.userAddress !== undefined
      ? { userAddress: sanitizePersonaText(soul.userAddress, 40) }
      : {}),
    greetingStyle: sanitizePersonaText(soul.greetingStyle, 160),
    traits: soul.traits
      .map((trait) => sanitizePersonaText(trait, 160))
      .filter(Boolean)
      .slice(0, 8),
    speakInThirdPerson: soul.speakInThirdPerson,
    bio: sanitizePersonaText(soul.bio, 800),
  };
}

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
  reader: SourceReader,
): Promise<void> {
  if (!(await reader.isDir(rootDir))) return;
  const rootCanon = await canonical(rootDir);
  const dirents = await readdir(rootCanon, { withFileTypes: true }).catch(() => []);
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      reader.refuseLink(join(rootCanon, dirent.name));
      continue;
    }
    const entryPath = join(rootCanon, dirent.name);
    const entryCanon = await canonical(entryPath);
    if (!isInside(entryCanon, rootCanon)) continue;

    if (dirent.isDirectory()) {
      const skillFile = join(entryCanon, "SKILL.md");
      const raw = await reader.text(skillFile);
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
            const text = await reader.text(nextAbs);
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
      const raw = await reader.text(entryCanon);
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
  const targetDir = resolve(options.targetDir ?? workspaceDir());
  const keepOutOf = options.dataDir ?? dataDir();
  // Refused before anything is read, dry run or not: links in the way are followed.
  if (await isInsideDataDir(join(targetDir, AGENTSKILLS_RELATIVE_DIR), keepOutOf)) {
    throw new ImportTargetRefusedError(targetDir);
  }
  const sourceDir = await resolveSourceDir(options);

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
  const reader = await makeSourceReader(sourceDir, allFindings);

  // 1. SOUL.md (+ optional IDENTITY.md / USER.md)
  const soulCandidates = [
    join(sourceDir, "SOUL.md"),
    join(sourceDir, "workspace", "SOUL.md"),
    join(sourceDir, "soul.md"),
  ];
  for (const soulPath of soulCandidates) {
    const rawSoul = await reader.text(soulPath);
    if (rawSoul === null) continue;
    discoveredFiles.push(soulPath);
    const identityText = await reader.text(join(dirname(soulPath), "IDENTITY.md"));
    const userText = await reader.text(join(dirname(soulPath), "USER.md"));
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
    const key = await reader.fileKey(cand);
    if (key === null) return;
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
  if (await reader.isDir(memoriesSubdir)) {
    const entries = await readdir(memoriesSubdir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) {
        reader.refuseLink(join(memoriesSubdir, entry.name));
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
        await addMemoryFile(join(memoriesSubdir, entry.name));
      }
    }
  }
  for (const memFile of memoryFiles) {
    const rawMem = await reader.text(memFile);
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
    await collectSkillsFromRoot(
      root,
      discoveredFiles,
      importedSkills,
      blockedSkills,
      seenSkillNames,
      reader,
    );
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
    const rawText = await reader.text(cfgPath);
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
  // The persona, memories and MCP configs travel only in this report, in memory: they are
  // never staged to disk, where a plaintext copy (MCP env tokens included) would outlive the
  // import. Only the skills themselves are written, as untrusted, into the skills folder.
  // A skill of the same name in her folder (the user's own, or one imported before) is
  // never written over: the import skips it and says so.
  const skippedSkills: SkippedSkillArtifact[] = [];
  const toWrite: ImportedSkillArtifact[] = [];
  for (const skill of importedSkills) {
    const folder = dirname(join(targetDir, skill.targetRelativePath));
    const taken = await lstat(folder).then(
      () => true,
      () => false,
    );
    if (taken) {
      skippedSkills.push({ name: skill.name, reason: "name-taken" });
    } else {
      toWrite.push(skill);
    }
  }
  const plannedWrites: string[] = [];
  for (const skill of toWrite) {
    plannedWrites.push(join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, IMPORTED_SKILL_NOTE));
    plannedWrites.push(join(targetDir, skill.targetRelativePath));
    for (const aux of skill.auxiliaryFiles) {
      plannedWrites.push(join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, aux.relativePath));
    }
  }

  const writtenFiles: string[] = [];
  if (!dryRun && toWrite.length > 0) {
    // Refused before the folder is made: an import with nothing to record its skills with
    // writes nothing at all.
    const record = options.beforeWrite;
    if (!record) throw new ImportNotRecordedError();
    // Recorded before even the folder is made: one that cannot be writes nothing at all.
    await record(
      toWrite.map((skill) => ({
        folder: basename(dirname(skill.targetRelativePath)),
        sha256: skillTextDigest(skill.content),
      })),
    );
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    // The folders exist now: decided again with every link in them followed.
    if (await isInsideDataDir(join(targetDir, AGENTSKILLS_RELATIVE_DIR), keepOutOf)) {
      throw new ImportTargetRefusedError(targetDir);
    }
    const writer = new ContainedWriter(targetDir);
    try {
      for (const skill of toWrite) {
        const skillDest = join(targetDir, skill.targetRelativePath);
        // The note first: an import cut short leaves a note with no skill, never a skill
        // with no note. It says what her skill loader needs and no more: not when the skill
        // was imported, nor the file it came from (a path in the user's home folder). The
        // skill is readable on disk as it is; the note adds nothing about the user to it.
        const metaDest = join(dirname(skillDest), IMPORTED_SKILL_NOTE);
        await writer.write(
          metaDest,
          `${JSON.stringify(
            {
              untrusted: true,
              tainted: true,
              importedFrom: options.from,
              sha256: skill.sha256,
            },
            null,
            2,
          )}\n`,
        );
        writtenFiles.push(metaDest);
        await writer.write(skillDest, skill.content);
        writtenFiles.push(skillDest);
        for (const aux of skill.auxiliaryFiles) {
          const auxDest = join(targetDir, AGENTSKILLS_RELATIVE_DIR, skill.name, aux.relativePath);
          await writer.write(auxDest, aux.content);
          writtenFiles.push(auxDest);
        }
      }
    } catch (error) {
      await writer.rollback();
      writtenFiles.length = 0;
      throw error;
    }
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
    importedSkills: toWrite,
    blockedSkills,
    skippedSkills,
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
        ? `found (${report.soul.displayName}, ${report.soul.traits.length} trait(s)); never applied. With --apply-soul it is kept in Settings > Character for you to read, and you copy in what you want.`
        : report.blockedSoul
          ? `BLOCKED (${report.blockedSoul.scanReport.findings.length} security finding(s))`
          : "none found"
    }`,
    ...(report.soul
      ? [
          `  Name: ${report.soul.displayName}`,
          ...(report.soul.greetingStyle ? [`  Greeting: ${report.soul.greetingStyle}`] : []),
          ...report.soul.traits.map((trait) => `  - ${trait}`),
          ...(report.soul.bio ? [`  Background: ${report.soul.bio}`] : []),
        ]
      : []),
    `Memories (MEMORY.md): ${report.importedMemories.length} clean, ${report.quarantinedMemories.length} quarantined`,
    `Skills (SKILL.md): ${report.importedSkills.length} clean, ${report.blockedSkills.length} blocked${
      report.skippedSkills.length > 0
        ? `, ${report.skippedSkills.length} skipped (one of that name is in her folder already, never written over: ${report.skippedSkills.map((skill) => skill.name).join(", ")})`
        : ""
    }`,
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
