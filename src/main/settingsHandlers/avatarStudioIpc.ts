import { constants as fsConstants } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { ipcMain } from "electron";
import { openNoFollow } from "../../core/noFollowOpen.ts";
import { isNetworkPath } from "../../core/pathIdentity.ts";
import { dataDir as defaultDataDir } from "../../core/paths.ts";
import {
  AVATAR_STUDIO_EMOTES,
  AVATAR_STUDIO_EXPRESSIONS,
  AVATAR_STUDIO_IPC_CHANNELS,
  type AvatarStudioAutoMapResult,
  type AvatarStudioCortanaPreset,
  type AvatarStudioEmote,
  type AvatarStudioExportRequest,
  type AvatarStudioExportResultView,
  type AvatarStudioExpression,
  type AvatarStudioInspectRequest,
  type AvatarStudioMappingOverrides,
  type AvatarStudioStageYieldRequest,
  type AvatarStudioStageYieldState,
} from "../../shared/avatarStudioIpc.ts";
import type { Rig2dManifest } from "../../shared/rig2dSchema.ts";

/**
 * Phase 6 (`EM-9`): Guarded Electron Settings IPC handlers for Avatar Studio & 1-Click
 * Data-Only MIT `.anpack` Export.
 *
 * Security, Memory & Open-Core Invariants:
 * - Open-Core §4: 100% MIT Community FREE — ZERO supporter/paywall checks.
 * - Every IPC handler enforces `assertSettingsWindow(event)`.
 * - File/export/studio-activation handlers enforce `assertDataUnlocked(...)`.
 * - Export path confinement strictly refuses targets or symlink ancestors inside sealed `dataDir`.
 * - Uses LAZY dynamic `await import("../../core/avatarStudioExport.ts")` and
 *   `await import("../../core/avatarStudioMapper.ts")` so `electron-main` idle RSS stays `< 300 MiB`.
 * - `StageContextYieldController` guarantees main Stage 3D WebGL/WebGPU yield while Studio is
 *   active and automatic restoration on Studio close, unmount, window close, or renderer crash.
 */

const ALLOWED_INSPECT_EXTENSIONS: ReadonlySet<string> = new Set([".vrm", ".pmx", ".glb", ".json"]);
const MAX_INSPECT_FILE_BYTES = 128 * 1024 * 1024;
const DARWIN_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);

export interface StageContextYieldCallbacks {
  onYield?(req: { yield: true; reason: string; sessionId: string }): void;
  onRestore?(req: { yield: false; reason: string; sessionId: string | null }): void;
}

/**
 * Deterministic single-context VRAM yield lease coordinator for Avatar Studio (`EM-9` / §3A).
 * Ensures the main Stage yields its 3D WebGL/WebGPU context when any Avatar Studio 3D session
 * opens and automatically restores main Stage 3D when all sessions close or crash.
 */
export class StageContextYieldController {
  private readonly activeSessions = new Set<string>();
  private readonly callbacks: StageContextYieldCallbacks;
  private lastReason: string | null = null;
  private yielded = false;

  constructor(callbacks: StageContextYieldCallbacks = {}) {
    this.callbacks = callbacks;
  }

  acquire(sessionId: string, reason = "avatar-studio-open"): AvatarStudioStageYieldState {
    const cleanId = sessionId.trim().slice(0, 64) || "avatar-studio-default";
    const cleanReason = reason.trim().slice(0, 120) || "avatar-studio-open";
    const wasEmpty = this.activeSessions.size === 0;
    this.activeSessions.add(cleanId);
    this.lastReason = cleanReason;
    if (wasEmpty && !this.yielded) {
      this.yielded = true;
      this.callbacks.onYield?.({ yield: true, reason: cleanReason, sessionId: cleanId });
    }
    return this.getStatus();
  }

  release(sessionId: string, reason = "avatar-studio-close"): AvatarStudioStageYieldState {
    const cleanId = sessionId.trim().slice(0, 64) || "avatar-studio-default";
    const cleanReason = reason.trim().slice(0, 120) || "avatar-studio-close";
    this.activeSessions.delete(cleanId);
    if (this.activeSessions.size === 0 && this.yielded) {
      this.yielded = false;
      this.lastReason = null;
      this.callbacks.onRestore?.({ yield: false, reason: cleanReason, sessionId: cleanId });
    }
    return this.getStatus();
  }

  releaseAll(reason = "avatar-studio-cleanup"): AvatarStudioStageYieldState {
    const cleanReason = reason.trim().slice(0, 120) || "avatar-studio-cleanup";
    const hadYield = this.yielded || this.activeSessions.size > 0;
    this.activeSessions.clear();
    this.lastReason = null;
    if (hadYield) {
      this.yielded = false;
      this.callbacks.onRestore?.({ yield: false, reason: cleanReason, sessionId: null });
    }
    return this.getStatus();
  }

  getStatus(): AvatarStudioStageYieldState {
    return {
      active: this.activeSessions.size > 0,
      mainStageYielded: this.yielded,
      activeSessions: [...this.activeSessions],
      reason: this.lastReason,
    };
  }
}

export interface AvatarStudioIpcDeps {
  assertSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void;
  assertDataUnlocked(actionLabel: string): void;
  dataDir?(): string;
  bundledRootDir?(): string;
  stageContextYield?: StageContextYieldController;
  onStageContextYieldChanged?(req: { yield: boolean; reason: string }): void;
  /** Optional test injection hooks for IPC handler overrides. */
  inspectSource?(req: AvatarStudioInspectRequest): Promise<AvatarStudioAutoMapResult>;
  exportAnpack?(req: AvatarStudioExportRequest): Promise<AvatarStudioExportResultView>;
  validateAnpack?(packDir: string): Promise<AvatarStudioExportResultView>;
}

async function readSafeLocalAvatarFile(rawPath: string): Promise<{ bytes: Buffer; filename: string }> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Avatar file path is required.");
  }
  if (isNetworkPath(trimmed, "win32") || isNetworkPath(trimmed)) {
    throw new Error("Refused network or UNC avatar file path.");
  }
  const resolved = resolve(trimmed);
  const ext = extname(resolved).toLowerCase();
  if (!ALLOWED_INSPECT_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported avatar source extension "${ext || "(none)"}" — expected .vrm, .pmx, .glb, or .json.`,
    );
  }
  let cur = resolved;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info?.isSymbolicLink()) {
      const isDarwinSystemRoot =
        process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
      if (!isDarwinSystemRoot) {
        throw new Error(`Refused symlink avatar source path "${cur}".`);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const fh = await openNoFollow(resolved, fsConstants.O_RDONLY);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) {
      throw new Error("Avatar source must be a single-link regular file.");
    }
    if (st.size > MAX_INSPECT_FILE_BYTES) {
      throw new Error("Avatar source exceeds 128 MB inspection limit.");
    }
    const bytes = await fh.readFile();
    return { bytes, filename: basename(resolved) };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function sanitizeStringRecord(raw: unknown, maxEntries = 128): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "string" && v.trim()) {
      out[k.slice(0, 64)] = v.trim().slice(0, 120);
      count += 1;
    }
  }
  return out;
}

function sanitizeBoolRecord(raw: unknown, maxEntries = 128): Record<string, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "boolean") {
      out[k.slice(0, 96)] = v;
      count += 1;
    }
  }
  return out;
}

function sanitizeOverrides(raw: unknown): AvatarStudioMappingOverrides | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const parseNullable = (obj: unknown): Record<string, string | null> | undefined => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (v === null) out[k.slice(0, 64)] = null;
      else if (typeof v === "string") out[k.slice(0, 64)] = v.trim().slice(0, 120);
    }
    return out;
  };
  return {
    ...(rec["bones"] ? { bones: parseNullable(rec["bones"]) } : {}),
    ...(rec["arkit52"] ? { arkit52: parseNullable(rec["arkit52"]) } : {}),
    ...(rec["visemes"] ? { visemes: parseNullable(rec["visemes"]) } : {}),
    ...(rec["expressions"] ? { expressions: parseNullable(rec["expressions"]) } : {}),
  };
}

/**
 * Registers all guarded Phase 6 Avatar Studio IPC handlers on `ipcMain` and returns the
 * live `StageContextYieldController` so window lifecycle hooks (`closed` / `render-process-gone`)
 * can guarantee main Stage 3D restoration.
 */
export function registerAvatarStudioIpc(
  deps: AvatarStudioIpcDeps,
): { stageContextYield: StageContextYieldController } {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const stageContextYield =
    deps.stageContextYield ??
    new StageContextYieldController({
      onYield: ({ reason }) => {
        deps.onStageContextYieldChanged?.({ yield: true, reason });
      },
      onRestore: ({ reason }) => {
        deps.onStageContextYieldChanged?.({ yield: false, reason });
      },
    });

  ipcMain.handle(
    AVATAR_STUDIO_IPC_CHANNELS.setStageContextYield,
    async (event, raw?: unknown): Promise<AvatarStudioStageYieldState> => {
      assertSettingsWindow(event);
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const req: AvatarStudioStageYieldRequest = {
        active: rec["active"] === true,
        sessionId:
          typeof rec["sessionId"] === "string" && rec["sessionId"].trim()
            ? rec["sessionId"].trim().slice(0, 64)
            : "avatar-studio-default",
        ...(typeof rec["reason"] === "string" && rec["reason"].trim()
          ? { reason: rec["reason"].trim().slice(0, 120) }
          : {}),
      };
      if (req.active) {
        assertDataUnlocked("opening Avatar Studio 3D viewport");
        return stageContextYield.acquire(req.sessionId, req.reason);
      }
      return stageContextYield.release(req.sessionId, req.reason);
    },
  );

  ipcMain.handle(
    AVATAR_STUDIO_IPC_CHANNELS.getStageContextYieldStatus,
    async (event): Promise<AvatarStudioStageYieldState> => {
      assertSettingsWindow(event);
      return stageContextYield.getStatus();
    },
  );

  ipcMain.handle(
    AVATAR_STUDIO_IPC_CHANNELS.inspectSource,
    async (event, raw?: unknown): Promise<AvatarStudioAutoMapResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("inspecting an avatar in Avatar Studio");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const overrides = sanitizeOverrides(rec["overrides"]);
      const filePath =
        typeof rec["filePath"] === "string" ? rec["filePath"].trim().slice(0, 500) : "";
      const descriptorRaw =
        rec["descriptor"] && typeof rec["descriptor"] === "object"
          ? (rec["descriptor"] as Record<string, unknown>)
          : undefined;

      if (deps.inspectSource) {
        return deps.inspectSource({
          ...(filePath ? { filePath } : {}),
          ...(descriptorRaw
            ? { descriptor: descriptorRaw as AvatarStudioInspectRequest["descriptor"] }
            : {}),
          ...(overrides ? { overrides } : {}),
        });
      }

      const { autoMapAvatarDescriptor, autoMapAvatarFromBytes } = await import(
        "../../core/avatarStudioMapper.ts"
      );

      if (filePath) {
        const { bytes, filename } = await readSafeLocalAvatarFile(filePath);
        return autoMapAvatarFromBytes(bytes, {
          filename,
          rig2dSource: "third-party-anpack",
          overrides,
        });
      }

      if (descriptorRaw) {
        const fmt = descriptorRaw["format"];
        const format =
          fmt === "vrm" || fmt === "pmx" || fmt === "glb" || fmt === "rig2d" ? fmt : "glb";
        const asStrings = (val: unknown): string[] =>
          Array.isArray(val)
            ? val.filter((v): v is string => typeof v === "string").slice(0, 512)
            : [];
        return autoMapAvatarDescriptor({
          format,
          ...(typeof descriptorRaw["name"] === "string"
            ? { name: descriptorRaw["name"].slice(0, 80) }
            : {}),
          boneNames: asStrings(descriptorRaw["boneNames"]),
          morphNames: asStrings(descriptorRaw["morphNames"]),
          materialNames: asStrings(descriptorRaw["materialNames"]),
          meshNames: asStrings(descriptorRaw["meshNames"]),
          ...(typeof descriptorRaw["triangleCount"] === "number"
            ? { triangleCount: descriptorRaw["triangleCount"] }
            : {}),
          ...(typeof descriptorRaw["textureMemoryMb"] === "number"
            ? { textureMemoryMb: descriptorRaw["textureMemoryMb"] }
            : {}),
          ...(typeof descriptorRaw["springChainCount"] === "number"
            ? { springChainCount: descriptorRaw["springChainCount"] }
            : {}),
          ...(descriptorRaw["rig2dManifest"] !== undefined
            ? { rig2dManifest: descriptorRaw["rig2dManifest"] }
            : {}),
          rig2dSource:
            descriptorRaw["rig2dSource"] === "bundled-internal"
              ? "bundled-internal"
              : "third-party-anpack",
          overrides,
        });
      }

      throw new Error("Provide either a local filePath or an inline descriptor to inspect.");
    },
  );

  ipcMain.handle(
    AVATAR_STUDIO_IPC_CHANNELS.exportAnpack,
    async (event, raw?: unknown): Promise<AvatarStudioExportResultView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("exporting an Avatar Studio .anpack");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const outDir = typeof rec["outDir"] === "string" ? rec["outDir"].trim().slice(0, 500) : "";
      const mode = rec["mode"] === "2d" ? "2d" : "3d";
      const id = typeof rec["id"] === "string" ? rec["id"].trim().slice(0, 64) : "";
      const name = typeof rec["name"] === "string" ? rec["name"].trim().slice(0, 64) : "";
      const author = typeof rec["author"] === "string" ? rec["author"].trim().slice(0, 64) : "";
      const license =
        typeof rec["license"] === "string" && rec["license"].trim()
          ? rec["license"].trim().slice(0, 64)
          : "MIT";
      const version =
        typeof rec["version"] === "string" && rec["version"].trim()
          ? rec["version"].trim().slice(0, 32)
          : "1.0.0";
      const description =
        typeof rec["description"] === "string" ? rec["description"].trim().slice(0, 400) : "";

      if (!outDir) {
        return {
          ok: false,
          outDir: "",
          packId: id || null,
          mode,
          entryFile: null,
          filesWritten: [],
          rasterizedSprites: [],
          violations: ["outDir is required for Avatar Studio .anpack export."],
          message: "Enter a local folder path outside Astra's data folder before exporting.",
        };
      }

      try {
        const { assertSafeAvatarStudioExportDir, exportAvatarStudioAnpack } = await import(
          "../../core/avatarStudioExport.ts"
        );
        const sealedDataDir = deps.dataDir?.() ?? defaultDataDir();
        const safeOutDir = await assertSafeAvatarStudioExportDir(outDir, sealedDataDir);

        const mappingRec =
          rec["mapping"] && typeof rec["mapping"] === "object"
            ? (rec["mapping"] as Record<string, unknown>)
            : {};
        const mapping = {
          bones: sanitizeStringRecord(mappingRec["bones"]),
          arkit52: sanitizeStringRecord(mappingRec["arkit52"]),
          visemes: sanitizeStringRecord(mappingRec["visemes"]),
          expressions: sanitizeStringRecord(mappingRec["expressions"]),
        };
        const outfitToggles = sanitizeBoolRecord(rec["outfitToggles"]);
        const cortanaHologram =
          rec["cortanaHologram"] && typeof rec["cortanaHologram"] === "object"
            ? (rec["cortanaHologram"] as Partial<AvatarStudioCortanaPreset>)
            : undefined;
        const defaultExpression =
          typeof rec["defaultExpression"] === "string" &&
          (AVATAR_STUDIO_EXPRESSIONS as readonly string[]).includes(rec["defaultExpression"])
            ? (rec["defaultExpression"] as AvatarStudioExpression)
            : "neutral";
        const emotePresets = Array.isArray(rec["emotePresets"])
          ? rec["emotePresets"].filter(
              (e): e is AvatarStudioEmote =>
                typeof e === "string" && (AVATAR_STUDIO_EMOTES as readonly string[]).includes(e),
            )
          : undefined;

        const reqPayload: AvatarStudioExportRequest = {
          outDir: safeOutDir,
          mode,
          id,
          name,
          version,
          author,
          license,
          description,
          ...(typeof rec["sourceModelPath"] === "string" && rec["sourceModelPath"].trim()
            ? { sourceModelPath: rec["sourceModelPath"].trim().slice(0, 500) }
            : {}),
          ...(rec["rig2dManifest"] && typeof rec["rig2dManifest"] === "object"
            ? { rig2dManifest: rec["rig2dManifest"] as Rig2dManifest }
            : {}),
          ...(rec["useBundledSample2dRig"] === true ? { useBundledSample2dRig: true } : {}),
          mapping,
          outfitToggles,
          ...(cortanaHologram ? { cortanaHologram: cortanaHologram as AvatarStudioCortanaPreset } : {}),
          defaultExpression,
          ...(emotePresets ? { emotePresets } : {}),
        };

        if (deps.exportAnpack) {
          return deps.exportAnpack(reqPayload);
        }

        const spriteLayers: Record<string, { kind: "raster"; bytes: Uint8Array }> = {};
        if (
          rec["rasterSpritesBase64"] &&
          typeof rec["rasterSpritesBase64"] === "object" &&
          !Array.isArray(rec["rasterSpritesBase64"])
        ) {
          for (const [rel, b64] of Object.entries(
            rec["rasterSpritesBase64"] as Record<string, unknown>,
          )) {
            if (typeof b64 !== "string") continue;
            spriteLayers[rel] = {
              kind: "raster",
              bytes: Buffer.from(b64, "base64"),
            };
          }
        }

        const built = await exportAvatarStudioAnpack({
          outDir: safeOutDir,
          mode,
          id,
          name,
          version,
          author,
          license,
          description,
          sourceModelPath: reqPayload.sourceModelPath,
          rig2dManifest: reqPayload.rig2dManifest,
          ...(Object.keys(spriteLayers).length > 0 ? { spriteLayers } : {}),
          useBundledSample2dRig: reqPayload.useBundledSample2dRig,
          bundledRootDir: deps.bundledRootDir?.(),
          mapping,
          outfitToggles,
          cortanaHologram,
          defaultExpression,
          emotePresets,
          dataDir: sealedDataDir,
        });

        return {
          ok: true,
          outDir: built.outDir,
          packId: built.manifest.id,
          mode: built.mode,
          entryFile: built.manifest.entryFile,
          filesWritten: built.filesWritten,
          rasterizedSprites: built.rasterizedSprites,
          violations: [],
          message: `Exported MIT data-only ${built.mode.toUpperCase()} .anpack "${built.manifest.name}" (${built.filesWritten.length} files, 0 .svg).`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          outDir,
          packId: id || null,
          mode,
          entryFile: null,
          filesWritten: [],
          rasterizedSprites: [],
          violations: [msg],
          message: msg,
        };
      }
    },
  );

  ipcMain.handle(
    AVATAR_STUDIO_IPC_CHANNELS.validateAnpack,
    async (event, raw?: unknown): Promise<AvatarStudioExportResultView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("validating an Avatar Studio .anpack");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const packDir = typeof rec["packDir"] === "string" ? rec["packDir"].trim().slice(0, 500) : "";
      if (!packDir) {
        return {
          ok: false,
          outDir: "",
          packId: null,
          mode: null,
          entryFile: null,
          filesWritten: [],
          rasterizedSprites: [],
          violations: ["packDir is required to validate an Avatar Studio .anpack."],
          message: "Specify an .anpack directory to audit.",
        };
      }
      if (deps.validateAnpack) return deps.validateAnpack(packDir);
      const { validateAvatarStudioAnpack } = await import("../../core/avatarStudioExport.ts");
      const res = await validateAvatarStudioAnpack(packDir);
      return {
        ok: res.ok,
        outDir: res.packDir,
        packId: res.manifest?.id ?? null,
        mode: res.mode,
        entryFile: res.manifest?.entryFile ?? null,
        filesWritten: [],
        rasterizedSprites: [],
        violations: res.violations,
        message: res.ok
          ? `Validated data-only MIT Avatar Studio .anpack "${res.manifest?.name ?? packDir}" (${res.mode ?? "avatar"}).`
          : `Avatar Studio .anpack audit failed (${res.violations.length} violation(s)).`,
      };
    },
  );

  return { stageContextYield };
}
