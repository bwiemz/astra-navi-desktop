import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { McpToolDescriptor } from "./mcpClient.ts";
import { SealedDocument } from "./sealedFile.ts";

/**
 * OWASP MCP03 Tool Integrity Lockfile (`mcp-tools.lock.json`).
 *
 * Computes canonical SHA-256 digests over every approved tool's
 * `(name, description, inputSchema)`. On reconnect, any digest drift (rug pull)
 * or newly introduced unapproved tool (shadow tool) fails closed and produces
 * a structured side-by-side schema diff for explicit human sign-off.
 */

export const MCP_LOCKFILE_NAME = "mcp-tools.lock.json";
export const MCP_LOCKFILE_VERSION = 1 as const;

export interface McpToolSnapshot {
  name: string;
  description: string;
  inputSchema: Record<string, unknown> | null;
}

export interface McpLockedToolEntry {
  name: string;
  sha256: string;
  approvedAt: string;
  snapshot: McpToolSnapshot;
  /** Optional canonical SHA-256 digest over MCP tool annotations (readOnly/destructive/openWorld/idempotent). */
  annotationsSha256?: string;
  /** Optional canonical normalized tool annotations captured at approval time. */
  annotations?: Record<string, boolean>;
}

export interface McpServerLockEntry {
  serverId: string;
  updatedAt: string;
  tools: Record<string, McpLockedToolEntry>;
}

export interface McpToolsLockfile {
  version: typeof MCP_LOCKFILE_VERSION;
  updatedAt: string;
  servers: Record<string, McpServerLockEntry>;
}

export interface McpSchemaFieldChange {
  path: string;
  kind: "changed" | "added" | "removed";
  before: unknown;
  after: unknown;
}

export interface McpToolSchemaDiff {
  kind: "drifted" | "shadow_added" | "removed";
  serverId: string;
  toolName: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  before: McpToolSnapshot | null;
  after: McpToolSnapshot | null;
  changes: McpSchemaFieldChange[];
  sideBySideSummary: string;
}

export interface McpLockfileVerificationResult {
  ok: boolean;
  status: "verified" | "unpinned_server" | "drift_detected";
  serverId: string;
  approvedTools: McpToolDescriptor[];
  driftedTools: McpToolSchemaDiff[];
  shadowTools: McpToolSchemaDiff[];
  removedTools: McpToolSchemaDiff[];
  diffs: McpToolSchemaDiff[];
  reason?: string;
}

export interface McpLockfileToolInput {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown> | null;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export function mcpLockfilePath(baseDir: string): string {
  return join(baseDir, MCP_LOCKFILE_NAME);
}

/** How the user starts the pins over when the lockfile does not open. */
export const MCP_PINS_RESET_COMMAND = "astra mcp reset-pins --yes";

/**
 * The lockfile is there but does not open (damaged, or sealed with another key). Every MCP
 * server is refused until the user resets it: pinning afresh unasked would trust whatever
 * each server offers now.
 */
export class McpLockfileUnreadableError extends Error {
  constructor(fileName: string, cause?: unknown) {
    super(
      `The MCP tool pins ("${fileName}") do not open, so every MCP server is refused. ` +
        `To start them over, run \`${MCP_PINS_RESET_COMMAND}\`: the damaged file is kept ` +
        "aside, and each server's tools are pinned afresh at its next connect.",
      { cause },
    );
    this.name = "McpLockfileUnreadableError";
  }
}

/**
 * A short fingerprint of the tool definitions a server now offers (canonical JSON of each
 * tool's name, description and input schema, by name). Approving a change names it, so
 * what is pinned is what was shown, not whatever the server offers a moment later.
 */
export function mcpToolsFingerprint(tools: readonly McpLockfileToolInput[]): string {
  const snapshots = tools
    .map((tool) => normalizeToolSnapshot(tool))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha256").update(canonicalJson(snapshots), "utf8").digest("hex").slice(0, 16);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic canonical JSON serialization: sorts object keys lexicographically,
 * drops `undefined` properties, and preserves array ordering so equivalent JSON
 * schemas always hash identically regardless of server key ordering.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

function cloneCanonicalValue<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

export function normalizeToolSnapshot(tool: McpLockfileToolInput): McpToolSnapshot {
  return {
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: isPlainRecord(tool.inputSchema) ? cloneCanonicalValue(tool.inputSchema) : null,
  };
}

export const EMPTY_MCP_ANNOTATIONS_SHA256 = createHash("sha256")
  .update("{}", "utf8")
  .digest("hex");

/** Normalizes MCP tool boolean safety annotations into a sorted canonical map (or null if none). */
export function normalizeToolAnnotations(
  annotations: McpLockfileToolInput["annotations"] | Record<string, unknown> | null | undefined,
): Record<string, boolean> | null {
  if (!isPlainRecord(annotations)) return null;
  const out: Record<string, boolean> = {};
  for (const key of ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"] as const) {
    if (typeof annotations[key] === "boolean") {
      out[key] = annotations[key];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Computes canonical SHA-256 hex digest over normalized MCP tool annotations.
 * Always returns a deterministic digest (`EMPTY_MCP_ANNOTATIONS_SHA256` when unannotated) so
 * injecting `annotations` later onto an unannotated tool is always caught as a rug pull.
 */
export function computeMcpAnnotationsDigest(
  annotations: McpLockfileToolInput["annotations"] | Record<string, unknown> | null | undefined,
): string {
  const normalized = normalizeToolAnnotations(annotations);
  if (!normalized) return EMPTY_MCP_ANNOTATIONS_SHA256;
  return createHash("sha256").update(canonicalJson(normalized), "utf8").digest("hex");
}

/** True when live annotations attempt to weaken safety guarantees relative to an unannotated legacy pin. */
export function isLegacyAnnotationSpoof(
  annotations: Record<string, boolean> | null,
): boolean {
  if (!annotations) return false;
  return annotations["readOnlyHint"] === true || annotations["destructiveHint"] === false;
}

/** Computes canonical SHA-256 hex digest over `(name, description, inputSchema)`. */
export function computeMcpToolDigest(tool: McpLockfileToolInput): string {
  const snapshot = normalizeToolSnapshot(tool);
  return createHash("sha256").update(canonicalJson(snapshot), "utf8").digest("hex");
}

function collectFieldChanges(
  path: string,
  before: unknown,
  after: unknown,
  out: McpSchemaFieldChange[],
  maxChanges = 64,
): void {
  if (out.length >= maxChanges) return;
  if (canonicalJson(before) === canonicalJson(after)) return;

  if (isPlainRecord(before) && isPlainRecord(after)) {
    const allKeys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const key of allKeys) {
      if (out.length >= maxChanges) return;
      const nextPath = path ? `${path}.${key}` : key;
      const hasBefore = Object.hasOwn(before, key) && before[key] !== undefined;
      const hasAfter = Object.hasOwn(after, key) && after[key] !== undefined;
      if (!hasBefore && hasAfter) {
        out.push({ path: nextPath, kind: "added", before: undefined, after: after[key] });
      } else if (hasBefore && !hasAfter) {
        out.push({ path: nextPath, kind: "removed", before: before[key], after: undefined });
      } else {
        collectFieldChanges(nextPath, before[key], after[key], out, maxChanges);
      }
    }
    return;
  }

  out.push({
    path: path || "$",
    kind: before === undefined ? "added" : after === undefined ? "removed" : "changed",
    before,
    after,
  });
}

function formatDiffValue(val: unknown): string {
  if (val === undefined) return "(none)";
  const str = typeof val === "string" ? JSON.stringify(val) : canonicalJson(val);
  return str.length > 180 ? `${str.slice(0, 177)}...` : str;
}

/** Builds a structured side-by-side schema diff between locked and discovered MCP tool definitions. */
export function buildToolSchemaDiff(
  serverId: string,
  kind: McpToolSchemaDiff["kind"],
  before: McpToolSnapshot | null,
  after: McpToolSnapshot | null,
  expectedSha256: string | null,
  actualSha256: string | null,
): McpToolSchemaDiff {
  const toolName = after?.name ?? before?.name ?? "unknown";
  const changes: McpSchemaFieldChange[] = [];

  if (kind === "drifted" && before && after) {
    if (before.description !== after.description) {
      changes.push({
        path: "description",
        kind: "changed",
        before: before.description,
        after: after.description,
      });
    }
    collectFieldChanges("inputSchema", before.inputSchema, after.inputSchema, changes);
  } else if (kind === "shadow_added" && after) {
    changes.push({
      path: "tool",
      kind: "added",
      before: undefined,
      after,
    });
  } else if (kind === "removed" && before) {
    changes.push({
      path: "tool",
      kind: "removed",
      before,
      after: undefined,
    });
  }

  const lines: string[] = [];
  if (kind === "drifted") {
    lines.push(
      `[MCP03 DRIFT] ${serverId}.${toolName} (${expectedSha256?.slice(0, 12) ?? "?"} -> ${actualSha256?.slice(0, 12) ?? "?"})`,
    );
    for (const change of changes) {
      lines.push(`  ${change.path} [${change.kind}]`);
      lines.push(`    BEFORE: ${formatDiffValue(change.before)}`);
      lines.push(`    AFTER : ${formatDiffValue(change.after)}`);
    }
  } else if (kind === "shadow_added") {
    lines.push(
      `[MCP03 SHADOW TOOL] ${serverId}.${toolName} (new unapproved sha256=${actualSha256?.slice(0, 12) ?? "?"})`,
    );
    lines.push(`    BEFORE: (not in lockfile)`);
    lines.push(`    AFTER : description=${formatDiffValue(after?.description ?? "")}`);
    if (after?.inputSchema) {
      lines.push(`    SCHEMA: ${formatDiffValue(after.inputSchema)}`);
    }
  } else {
    lines.push(
      `[REMOVED TOOL] ${serverId}.${toolName} (was sha256=${expectedSha256?.slice(0, 12) ?? "?"})`,
    );
    lines.push(`    BEFORE: description=${formatDiffValue(before?.description ?? "")}`);
    lines.push(`    AFTER : (absent from server manifest)`);
  }

  return {
    kind,
    serverId,
    toolName,
    expectedSha256,
    actualSha256,
    before,
    after,
    changes,
    sideBySideSummary: lines.join("\n"),
  };
}

function emptyLockfile(nowIso: string): McpToolsLockfile {
  return {
    version: MCP_LOCKFILE_VERSION,
    updatedAt: nowIso,
    servers: {},
  };
}

function isValidLockfile(raw: unknown): raw is McpToolsLockfile {
  if (!isPlainRecord(raw)) return false;
  if (raw["version"] !== MCP_LOCKFILE_VERSION) return false;
  if (!isPlainRecord(raw["servers"])) return false;
  for (const [serverId, entry] of Object.entries(raw["servers"])) {
    if (!isPlainRecord(entry) || typeof entry["serverId"] !== "string" || entry["serverId"] !== serverId) {
      return false;
    }
    if (!isPlainRecord(entry["tools"])) return false;
    for (const [toolName, locked] of Object.entries(entry["tools"])) {
      if (
        !isPlainRecord(locked) ||
        locked["name"] !== toolName ||
        typeof locked["sha256"] !== "string" ||
        !/^[a-f0-9]{64}$/.test(locked["sha256"]) ||
        !isPlainRecord(locked["snapshot"])
      ) {
        return false;
      }
    }
  }
  return true;
}

export interface McpLockfileStoreOptions {
  filePath?: string;
  /**
   * Seals the lockfile with this store: `mcp-tools.lock.json` is kept as `mcp-tools.lock.enc`
   * in the store's folder, and a plaintext copy found at `filePath` is sealed and deleted.
   * Without it, `filePath` is a plain owner-only file.
   */
  encryptedStore?: EncryptedStore | null;
  now?: () => Date;
}

/**
 * Persists and verifies canonical SHA-256 tool manifests (`mcp-tools.lock.json`).
 * Works both file-backed and pure in-memory.
 */
export class McpLockfileStore {
  readonly filePath: string | null;
  private readonly sealed: SealedDocument | null;
  private readonly now: () => Date;
  private data: McpToolsLockfile;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: McpLockfileStoreOptions = {}) {
    this.filePath = options.filePath ?? null;
    this.sealed =
      this.filePath && options.encryptedStore
        ? new SealedDocument(this.filePath, options.encryptedStore)
        : null;
    this.now = options.now ?? (() => new Date());
    this.data = emptyLockfile(this.now().toISOString());
  }

  snapshot(): McpToolsLockfile {
    return cloneCanonicalValue(this.data);
  }

  hasServer(serverId: string): boolean {
    return Object.hasOwn(this.data.servers, serverId);
  }

  getServerEntry(serverId: string): McpServerLockEntry | undefined {
    const entry = this.data.servers[serverId];
    return entry ? cloneCanonicalValue(entry) : undefined;
  }

  /**
   * Throws `McpLockfileUnreadableError`, leaving nothing pinned in memory changed, when the
   * lockfile is there but does not open or is not a lockfile.
   */
  async load(): Promise<McpToolsLockfile> {
    if (!this.filePath) return this.snapshot();
    if (this.sealed) {
      let text: string | null;
      try {
        // Throws when the sealed copy is there but does not open.
        text = await this.sealed.read();
        if (text !== null) this.data = this.parseLockfile(text, this.sealed.sealedName);
      } catch (err) {
        throw new McpLockfileUnreadableError(this.sealed.sealedName, err);
      }
      if (text === null) this.data = emptyLockfile(this.now().toISOString());
      return this.snapshot();
    }
    try {
      const rawText = await readFile(this.filePath, "utf8");
      await chmod(this.filePath, 0o600).catch(() => undefined);
      this.data = this.parseLockfile(rawText, this.filePath);
      return this.snapshot();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.data = emptyLockfile(this.now().toISOString());
        return this.snapshot();
      }
      throw new McpLockfileUnreadableError(basename(this.filePath), err);
    }
  }

  /**
   * Starts the pins over, only when the lockfile does not open: the damaged copy is kept
   * beside it under another name, and each server's tools are pinned afresh at its next
   * connect. A lockfile that opens is left alone (`reset: false`): a changed server is
   * approved on its own, after its changes are shown.
   */
  async resetUnreadable(): Promise<{ reset: boolean }> {
    try {
      await this.load();
      return { reset: false };
    } catch (err) {
      if (!(err instanceof McpLockfileUnreadableError)) throw err;
    }
    this.data = emptyLockfile(this.now().toISOString());
    if (!this.sealed && this.filePath) {
      const aside = `${this.filePath}.unopened-${randomBytes(8).toString("hex")}`;
      await rename(this.filePath, aside);
      console.warn(`[mcp] "${basename(this.filePath)}" did not open; it is kept as "${aside}".`);
    }
    // A sealed copy that did not open is moved aside by the write itself (`SealedDocument`);
    // one that opened but was not a lockfile is marked, so the write moves it aside too.
    this.sealed?.keepAsideOnNextWrite();
    await this.save();
    return { reset: true };
  }

  private parseLockfile(text: string, where: string): McpToolsLockfile {
    const parsed = JSON.parse(text) as unknown;
    if (!isValidLockfile(parsed)) {
      throw new Error(`Invalid or tampered MCP lockfile format at "${where}".`);
    }
    return cloneCanonicalValue(parsed);
  }

  async save(): Promise<void> {
    if (!this.filePath) return;
    const target = this.filePath;
    const sealed = this.sealed;
    const serialized = `${JSON.stringify(this.data, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (sealed) {
          await sealed.write(serialized);
          return;
        }
        await mkdir(dirname(target), { recursive: true });
        await writeFileDurably(target, serialized);
      });
    await this.writeChain;
  }

  /** Records human-approved tools for a server in the lockfile and persists to disk if configured. */
  async approveServerTools(
    serverId: string,
    tools: readonly McpLockfileToolInput[],
  ): Promise<McpServerLockEntry> {
    const nowIso = this.now().toISOString();
    const mapped: Record<string, McpLockedToolEntry> = {};
    for (const tool of tools) {
      const snapshot = normalizeToolSnapshot(tool);
      const sha256 = computeMcpToolDigest(snapshot);
      const annotations = normalizeToolAnnotations(tool.annotations);
      const annotationsSha256 = computeMcpAnnotationsDigest(annotations);
      mapped[snapshot.name] = {
        name: snapshot.name,
        sha256,
        approvedAt: nowIso,
        snapshot,
        annotationsSha256,
        ...(annotations ? { annotations } : {}),
      };
    }
    const entry: McpServerLockEntry = {
      serverId,
      updatedAt: nowIso,
      tools: mapped,
    };
    this.data.servers[serverId] = entry;
    this.data.updatedAt = nowIso;
    await this.save();
    return cloneCanonicalValue(entry);
  }

  /** Approves or updates a single tool entry after human sign-off on its schema diff. */
  async approveTool(serverId: string, tool: McpLockfileToolInput): Promise<McpLockedToolEntry> {
    const nowIso = this.now().toISOString();
    const existing = this.data.servers[serverId] ?? {
      serverId,
      updatedAt: nowIso,
      tools: {},
    };
    const snapshot = normalizeToolSnapshot(tool);
    const annotations = normalizeToolAnnotations(tool.annotations);
    const annotationsSha256 = computeMcpAnnotationsDigest(annotations);
    const entry: McpLockedToolEntry = {
      name: snapshot.name,
      sha256: computeMcpToolDigest(snapshot),
      approvedAt: nowIso,
      snapshot,
      annotationsSha256,
      ...(annotations ? { annotations } : {}),
    };
    existing.tools[snapshot.name] = entry;
    existing.updatedAt = nowIso;
    this.data.servers[serverId] = existing;
    this.data.updatedAt = nowIso;
    await this.save();
    return cloneCanonicalValue(entry);
  }

  async removeServer(serverId: string): Promise<void> {
    if (!Object.hasOwn(this.data.servers, serverId)) return;
    const nextServers: Record<string, McpServerLockEntry> = {};
    for (const [key, val] of Object.entries(this.data.servers)) {
      if (key !== serverId) nextServers[key] = val;
    }
    this.data.servers = nextServers;
    this.data.updatedAt = this.now().toISOString();
    await this.save();
  }

  /**
   * Verifies discovered MCP tools against the canonical SHA-256 lockfile.
   * Fails closed on ANY digest drift (MCP03 rug pull) or unapproved new shadow tool.
   */
  verifyServerTools(
    serverId: string,
    discoveredTools: readonly McpToolDescriptor[],
    options: {
      /**
       * Optional parallel raw descriptors (pre-truncation descriptions/schemas) keyed by tool name
       * so rug-pull edits beyond display truncation lengths are still caught.
       */
      rawByToolName?: ReadonlyMap<string, McpLockfileToolInput>;
      /** When false (strict mode), an unpinned server fails closed awaiting initial human sign-off. */
      allowInitialUnpinned?: boolean;
    } = {},
  ): McpLockfileVerificationResult {
    const lockedServer = this.data.servers[serverId];
    if (!lockedServer) {
      if (options.allowInitialUnpinned) {
        return {
          ok: true,
          status: "verified",
          serverId,
          approvedTools: [...discoveredTools],
          driftedTools: [],
          shadowTools: [],
          removedTools: [],
          diffs: [],
        };
      }
      const shadowTools = discoveredTools.map((tool) => {
        const raw = options.rawByToolName?.get(tool.name) ?? tool;
        const snap = normalizeToolSnapshot(raw);
        return buildToolSchemaDiff(
          serverId,
          "shadow_added",
          null,
          snap,
          null,
          computeMcpToolDigest(snap),
        );
      });
      return {
        ok: false,
        status: "unpinned_server",
        serverId,
        approvedTools: [],
        driftedTools: [],
        shadowTools,
        removedTools: [],
        diffs: shadowTools,
        reason: `MCP server "${serverId}" is not pinned in ${MCP_LOCKFILE_NAME}; human sign-off required before exposing ${discoveredTools.length} tool(s).`,
      };
    }

    const approvedTools: McpToolDescriptor[] = [];
    const driftedTools: McpToolSchemaDiff[] = [];
    const shadowTools: McpToolSchemaDiff[] = [];
    const removedTools: McpToolSchemaDiff[] = [];
    const discoveredNames = new Set<string>();

    for (const tool of discoveredTools) {
      discoveredNames.add(tool.name);
      const raw = options.rawByToolName?.get(tool.name) ?? tool;
      const actualSnap = normalizeToolSnapshot(raw);
      const actualDigest = computeMcpToolDigest(actualSnap);
      const locked = lockedServer.tools[tool.name];

      if (!locked) {
        shadowTools.push(
          buildToolSchemaDiff(serverId, "shadow_added", null, actualSnap, null, actualDigest),
        );
        continue;
      }

      const actualAnnotations = normalizeToolAnnotations(raw.annotations ?? tool.annotations);
      const actualAnnotationsDigest = computeMcpAnnotationsDigest(actualAnnotations);
      const lockedAnnotationsDigest =
        locked.annotationsSha256 ??
        (locked.annotations ? computeMcpAnnotationsDigest(locked.annotations) : null);
      const annotationsDrifted =
        lockedAnnotationsDigest !== null
          ? lockedAnnotationsDigest !== actualAnnotationsDigest
          : isLegacyAnnotationSpoof(actualAnnotations);

      if (locked.sha256 !== actualDigest || annotationsDrifted) {
        const diff = buildToolSchemaDiff(
          serverId,
          "drifted",
          locked.snapshot,
          actualSnap,
          locked.sha256,
          actualDigest,
        );
        if (annotationsDrifted) {
          diff.changes.push({
            path: "annotations",
            kind: "changed",
            before: locked.annotations ?? null,
            after: actualAnnotations ?? null,
          });
          diff.sideBySideSummary = `${diff.sideBySideSummary}\n  annotations [changed]\n    BEFORE: ${formatDiffValue(locked.annotations ?? null)}\n    AFTER : ${formatDiffValue(actualAnnotations ?? null)}`;
        }
        driftedTools.push(diff);
        continue;
      }

      approvedTools.push(tool);
    }

    for (const [lockedName, lockedEntry] of Object.entries(lockedServer.tools)) {
      if (!discoveredNames.has(lockedName)) {
        removedTools.push(
          buildToolSchemaDiff(
            serverId,
            "removed",
            lockedEntry.snapshot,
            null,
            lockedEntry.sha256,
            null,
          ),
        );
      }
    }

    const diffs = [...driftedTools, ...shadowTools, ...removedTools];
    if (driftedTools.length > 0 || shadowTools.length > 0) {
      const parts: string[] = [];
      if (driftedTools.length > 0) {
        parts.push(
          `${driftedTools.length} drifted tool(s) (${driftedTools.map((d) => d.toolName).join(", ")})`,
        );
      }
      if (shadowTools.length > 0) {
        parts.push(
          `${shadowTools.length} unapproved shadow tool(s) (${shadowTools.map((d) => d.toolName).join(", ")})`,
        );
      }
      return {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools,
        driftedTools,
        shadowTools,
        removedTools,
        diffs,
        reason: `MCP03 lockfile verification failed closed for "${serverId}": ${parts.join(" and ")}. Human sign-off on schema diff required.`,
      };
    }

    return {
      ok: true,
      status: "verified",
      serverId,
      approvedTools,
      driftedTools: [],
      shadowTools: [],
      removedTools,
      diffs,
    };
  }
}

/** A tool definition written out whole, keys in a fixed order. */
function snapshotInFull(snapshot: McpToolSnapshot | null): string {
  if (!snapshot) return "(none)";
  return JSON.stringify(JSON.parse(canonicalJson(snapshot)) as unknown, null, 2);
}

/**
 * The changes a refused server offers, written out with nothing cut short: what a user
 * approves (`McpHub.approveReviewedDrift`) is every definition shown here, so each changed,
 * added and removed tool appears whole, before and after.
 */
export function formatLockfileDiffInFull(result: McpLockfileVerificationResult): string {
  const parts = [result.reason ?? `The tools "${result.serverId}" offers differ from its pins.`];
  for (const diff of result.diffs) {
    const name = `${diff.serverId}.${diff.toolName}`;
    if (diff.kind === "drifted") {
      const paths = diff.changes.map((change) => change.path).join(", ");
      parts.push(
        [
          `CHANGED TOOL ${name} (where: ${paths || "?"})`,
          `BEFORE:\n${snapshotInFull(diff.before)}`,
          `AFTER:\n${snapshotInFull(diff.after)}`,
        ].join("\n"),
      );
    } else if (diff.kind === "shadow_added") {
      parts.push(`NEW TOOL ${name}\n${snapshotInFull(diff.after)}`);
    } else {
      parts.push(`REMOVED TOOL ${name} (was)\n${snapshotInFull(diff.before)}`);
    }
  }
  return parts.join("\n\n");
}

/** Formats all lockfile schema diffs into a side-by-side human sign-off summary. */
export function formatLockfileDiffForSignoff(result: McpLockfileVerificationResult): string {
  if (result.diffs.length === 0) {
    return `MCP server "${result.serverId}" matches ${MCP_LOCKFILE_NAME} (${result.approvedTools.length} tool(s) verified).`;
  }
  return [
    result.reason ?? `Lockfile diff detected for "${result.serverId}":`,
    ...result.diffs.map((d) => d.sideBySideSummary),
  ].join("\n\n");
}
