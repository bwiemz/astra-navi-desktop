import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  recommendHardwareTier,
  type HardwareProfile,
  type TierRecommendation,
} from "./hardwareTuner.ts";
import { LayeredSpriteRigManifestSchema } from "../shared/avatar2d.ts";
import { readVrmSummary } from "../shared/vrm.ts";
import { renameReplacing, tempPathBeside, writeFileDurably } from "./durableFile.ts";
import {
  MOE_WORKSTATION_MODELS,
  resolveBrain,
  type BrainChoice,
  type BrainModel,
  type ResolvedModel,
} from "./models.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import {
  fileMatchesPin,
  isWellFormedPin,
  PinnedDigestMismatchError,
  recordPinVerified,
} from "./pinnedDigest.ts";

/**
 * The character model is never read by the app in its raw form (.pmx and textures).
 * Importing a model packs every file into one encrypted bundle. At runtime a file is
 * decrypted only when the window asks for it, in memory, and handed over a private
 * in-app protocol. Nothing in the app's folders is a loose, copyable model file.
 *
 * What protects the bundle:
 * - The key is not in the app. It is derived from secret material the caller supplies
 *   (see `modelKey.ts`: a random per-install secret plus this computer's and this
 *   user's identity), so a bundle copied to another computer or another account cannot
 *   be opened there.
 * - Every file has its own key and nonce, and the list of files is encrypted too, so
 *   the bundle reveals neither names nor sizes of what is inside.
 * - Everything is authenticated: a bundle that was altered is rejected, not half-read.
 *
 * It remains a strong deterrent rather than DRM. The app must be able to open the
 * bundle to draw the character, so someone in full control of the computer it runs on
 * can, with enough effort, do what the app does.
 */

const MAGIC = Buffer.from("AICHAN02", "ascii");
const SALT_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
/** Deliberately slow, so guessing the key material is expensive. Costs about a fifth of a second. */
const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

const MODEL_EXTENSIONS = new Set([".pmx", ".pmd", ".vrm", ".glb", ".gltf", ".json"]);
const SINGLE_FILE_MODEL_EXTENSIONS = new Set([".vrm", ".glb"]);
const ASSET_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".bmp",
  ".tga",
  ".dds",
  ".gif",
  ".spa",
  ".sph",
  ".vmd",
  ".vpd",
]);
const MAX_BUNDLE_BYTES = 1024 * 1024 * 1024;
const MAX_BUNDLE_FILES = 3000;
const MAX_WALKED_FILES = 20_000;
const TOO_BIG =
  "That folder holds far more than one model. Put the model and its textures in a folder of their own and pick it there.";
const CANNOT_OPEN =
  "The packed model cannot be opened. It was made on a different computer or account, or the file is damaged. Import the model again.";

/** The name and the author's notes (credits, terms of use) stored inside the model file itself. */
export interface ModelInfo {
  name: string;
  comment: string;
}

interface FileEntry {
  offset: number;
  length: number;
  iv: string;
  tag: string;
}

interface BundleIndex {
  entry: string;
  files: Record<string, FileEntry>;
  info?: ModelInfo;
}

export interface ModelBundle {
  /** Short SHA-256 content identifier of the entry model file for per-model UI persistence. */
  hash?: string;
  info: ModelInfo | null;
  /** Path of the model file inside the bundle, with forward slashes. */
  entry: string;
  /** Decrypts one file. Looks it up the way a Windows-authored model expects: any slash, any letter case. */
  get(path: string): Buffer | undefined;
  fileCount: number;
}

function masterKey(keyMaterial: Buffer, salt: Buffer): Buffer {
  if (keyMaterial.length < 32) throw new Error("Model key material is too short.");
  return scryptSync(keyMaterial, salt, 32, SCRYPT);
}

function subKey(master: Buffer, salt: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, salt, purpose, 32));
}

function seal(
  key: Buffer,
  plain: Buffer,
  context: string,
): { iv: Buffer; tag: Buffer; data: Buffer } {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.concat([MAGIC, Buffer.from(context, "utf8")]));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
}

function unseal(key: Buffer, iv: Buffer, tag: Buffer, data: Buffer, context: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.concat([MAGIC, Buffer.from(context, "utf8")]));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function normalizePath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0 && part !== ".")
    .join("/")
    .normalize("NFC")
    .toLowerCase();
}

async function listFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(full);
      if (found.length > MAX_WALKED_FILES) throw new Error(TOO_BIG);
    }
  };
  await walk(root);
  return found;
}

function readPlainGlbModelInfo(data: Buffer): ModelInfo | null {
  try {
    if (data.length < 20) return null;
    const jsonLen = data.readUInt32LE(12);
    const jsonType = data.readUInt32LE(16);
    if (jsonType !== 0x4e4f534a || 20 + jsonLen > data.length) return null;
    const parsed = JSON.parse(data.subarray(20, 20 + jsonLen).toString("utf8")) as Record<string, unknown>;
    const scenes = Array.isArray(parsed["scenes"]) ? parsed["scenes"] : [];
    const defaultScene = typeof parsed["scene"] === "number" ? parsed["scene"] : 0;
    const sceneObj = scenes[defaultScene] as Record<string, unknown> | undefined;
    const meshes = Array.isArray(parsed["meshes"]) ? parsed["meshes"] : [];
    const meshObj = meshes[0] as Record<string, unknown> | undefined;
    const name =
      (typeof sceneObj?.["name"] === "string" && sceneObj["name"].trim()) ||
      (typeof meshObj?.["name"] === "string" && meshObj["name"].trim()) ||
      "glTF 2.0 Avatar";
    return { name: name.slice(0, 80), comment: "glTF 2.0 binary (.glb) avatar" };
  } catch {
    return null;
  }
}

/** Reads the name and comment from a PMX, VRM, GLB, GLTF, or 2D `rig.json` file header. Returns null otherwise. */
export function readModelInfo(data: Buffer): ModelInfo | null {
  if (data.toString("latin1", 0, 4) === "glTF") {
    const vrm = readVrmSummary(data);
    if (vrm) {
      return {
        name: vrm.name,
        comment: vrm.comment,
      };
    }
    return readPlainGlbModelInfo(data);
  }
  const firstByte = data.subarray(0, 64).toString("utf8").trimStart();
  if (firstByte.startsWith("{") && data.length <= 16 * 1024 * 1024) {
    try {
      const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      const rig2d = LayeredSpriteRigManifestSchema.safeParse(parsed);
      if (rig2d.success) {
        return {
          name: rig2d.data.name,
          comment: `Open 2D Layered-Sprite Rig (${rig2d.data.layers.length} layers, MIT open-core)`,
        };
      }
      const asset = parsed["asset"] as Record<string, unknown> | undefined;
      if (asset && typeof asset["version"] === "string" && asset["version"].startsWith("2.")) {
        const meshes = Array.isArray(parsed["meshes"]) ? parsed["meshes"] : [];
        const meshObj = meshes[0] as Record<string, unknown> | undefined;
        const name =
          (typeof meshObj?.["name"] === "string" && meshObj["name"].trim()) || "glTF 2.0 Avatar";
        return { name: name.slice(0, 80), comment: "glTF 2.0 (.gltf) avatar" };
      }
    } catch {
      return null;
    }
  }
  try {
    if (data.toString("latin1", 0, 4) !== "PMX ") return null;
    let offset = 8; // magic + version
    const globalCount = data.readUInt8(offset);
    const encoding = data.readUInt8(offset + 1) === 0 ? "utf16le" : "utf8";
    offset += 1 + globalCount;
    const text = (): string => {
      const length = data.readInt32LE(offset);
      offset += 4;
      if (length < 0 || offset + length > data.length) throw new RangeError("bad text length");
      const value = data.toString(encoding, offset, offset + length);
      offset += length;
      return value;
    };
    const localName = text();
    const universalName = text();
    const localComment = text();
    const universalComment = text();
    return {
      name: (localName || universalName).trim(),
      comment: (localComment || universalComment).replaceAll("\r\n", "\n").trim(),
    };
  } catch {
    return null; // a header this reader does not understand is not a reason to refuse the model
  }
}

export function isModelFile(path: string): boolean {
  return MODEL_EXTENSIONS.has(extname(path).toLowerCase());
}

/*
 * Bundle layout:
 *   MAGIC (8) | salt (32) | index iv (12) | index tag (16) | index length (4, LE) |
 *   encrypted index | encrypted files, back to back
 * The index (JSON) maps each normalised path to where its encrypted bytes sit and the
 * nonce and tag needed to open them.
 */
const HEADER_LENGTH = MAGIC.length + SALT_LENGTH + IV_LENGTH + TAG_LENGTH + 4;

async function collectModelAssets(
  modelPath: string,
): Promise<{ root: string; resolvedModel: string; wanted: string[]; total: number }> {
  const resolvedModel = resolve(modelPath);
  const root = dirname(resolvedModel);
  const ext = extname(resolvedModel).toLowerCase();
  // Single-file `.vrm` and `.glb` avatars embed geometry/textures; do not walk sibling files.
  if (SINGLE_FILE_MODEL_EXTENSIONS.has(ext)) {
    const total = (await stat(resolvedModel)).size;
    if (total > MAX_BUNDLE_BYTES) throw new Error(TOO_BIG);
    return { root, resolvedModel, wanted: [resolvedModel], total };
  }
  // `.gltf`: validate JSON and pack the `.gltf` plus any declared local relative buffer/image URIs (skipping `data:` URIs).
  if (ext === ".gltf") {
    const raw = await readFile(resolvedModel, "utf8");
    let parsedGltf: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        throw new Error("invalid");
      }
      parsedGltf = obj as Record<string, unknown>;
    } catch {
      throw new Error(`"${modelPath}" is not a valid glTF 2.0 JSON file.`);
    }
    const relRefs = new Set<string>();
    const collectUri = (uri: unknown): void => {
      if (typeof uri !== "string") return;
      const trimmed = uri.trim();
      if (!trimmed || trimmed.startsWith("data:")) return;
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        throw new Error(`glTF external remote URI "${trimmed}" is not allowed.`);
      }
      const decoded = decodeURIComponent(trimmed).replace(/\\/g, "/");
      relRefs.add(decoded);
    };
    const buffers = Array.isArray(parsedGltf["buffers"]) ? parsedGltf["buffers"] : [];
    for (const buf of buffers) {
      if (buf && typeof buf === "object") collectUri((buf as Record<string, unknown>)["uri"]);
    }
    const images = Array.isArray(parsedGltf["images"]) ? parsedGltf["images"] : [];
    for (const img of images) {
      if (img && typeof img === "object") collectUri((img as Record<string, unknown>)["uri"]);
    }
    const wanted: string[] = [resolvedModel];
    for (const rel of relRefs) {
      const full = resolve(root, rel);
      if (!full.startsWith(root + sep)) {
        throw new Error(`glTF asset "${rel}" escapes the model directory.`);
      }
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`glTF asset "${rel}" must be a regular local file.`);
      }
      wanted.push(full);
    }
    if (wanted.length > MAX_BUNDLE_FILES) throw new Error(TOO_BIG);
    let total = 0;
    for (const file of wanted) {
      total += (await stat(file)).size;
      if (total > MAX_BUNDLE_BYTES) throw new Error(TOO_BIG);
    }
    return { root, resolvedModel, wanted, total };
  }
  // Open 2D layered-sprite `rig.json`: validate manifest schema and pack ONLY declared local sprite assets.
  if (ext === ".json") {
    const raw = await readFile(resolvedModel, "utf8");
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new Error(`"${modelPath}" is not a valid 2D rig.json manifest (invalid JSON).`);
    }
    const validated = LayeredSpriteRigManifestSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `"${modelPath}" is not a valid 2D layered-sprite rig.json manifest: ${validated.error.issues[0]?.message ?? "schema mismatch"}`,
      );
    }
    const manifest = validated.data;
    const relAssets = new Set<string>();
    for (const layer of manifest.layers) relAssets.add(layer.asset);
    for (const v of Object.values(manifest.visemeAssets)) if (v) relAssets.add(v);
    if (manifest.blinkEyeAsset) relAssets.add(manifest.blinkEyeAsset);
    for (const m of Object.values(manifest.moodOverlays)) if (m) relAssets.add(m);

    const wanted: string[] = [resolvedModel];
    for (const rel of relAssets) {
      const full = resolve(root, rel);
      if (!full.startsWith(root + sep)) {
        throw new Error(`2D rig asset "${rel}" escapes the rig directory.`);
      }
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`2D rig asset "${rel}" must be a regular local file.`);
      }
      wanted.push(full);
    }
    if (wanted.length > MAX_BUNDLE_FILES) throw new Error(TOO_BIG);
    let total = 0;
    for (const file of wanted) {
      total += (await stat(file)).size;
      if (total > MAX_BUNDLE_BYTES) throw new Error(TOO_BIG);
    }
    return { root, resolvedModel, wanted, total };
  }
  // Only the chosen model plus the assets it can reference; other models in the folder stay out.
  const wanted = (await listFiles(root)).filter(
    (file) => file === resolvedModel || ASSET_EXTENSIONS.has(extname(file).toLowerCase()),
  );
  // Measure before reading anything, so a model picked from a huge folder fails fast.
  if (wanted.length > MAX_BUNDLE_FILES) throw new Error(TOO_BIG);
  let total = 0;
  for (const file of wanted) {
    total += (await stat(file)).size;
    if (total > MAX_BUNDLE_BYTES) throw new Error(TOO_BIG);
  }
  return { root, resolvedModel, wanted, total };
}

/**
 * Packs a model file and everything beside it (textures, motions, or 2D rig sprite layers) into an encrypted bundle.
 * @param modelPath Path to the .pmx / .pmd / .vrm / .glb / .gltf / 2D rig.json file.
 * @param keyMaterial Secret bytes the key is derived from. The same bytes are needed to open it.
 */
export async function packModel(
  modelPath: string,
  bundlePath: string,
  keyMaterial: Buffer,
): Promise<{ files: number; bytes: number }> {
  if (!isModelFile(modelPath)) {
    throw new Error(
      `"${modelPath}" is not a .pmx, .pmd, .vrm, .glb, .gltf, or 2D rig.json model file.`,
    );
  }
  const resolvedModel = resolve(modelPath);
  const info = await stat(resolvedModel);
  if (!info.isFile()) throw new Error(`"${modelPath}" is not a file.`);

  const { root, wanted, total } = await collectModelAssets(resolvedModel);

  const salt = randomBytes(SALT_LENGTH);
  const master = masterKey(keyMaterial, salt);
  const index: BundleIndex = { entry: relative(root, resolvedModel).split(sep).join("/"), files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;

  for (const file of wanted) {
    const plain = await readFile(file);
    if (file === resolvedModel) {
      const modelInfo = readModelInfo(plain);
      if (modelInfo) index.info = modelInfo;
    }
    const name = normalizePath(relative(root, file));
    const sealed = seal(subKey(master, salt, `file:${name}`), plain, name);
    index.files[name] = {
      offset,
      length: sealed.data.length,
      iv: sealed.iv.toString("base64"),
      tag: sealed.tag.toString("base64"),
    };
    chunks.push(sealed.data);
    offset += sealed.data.length;
  }

  const sealedIndex = seal(
    subKey(master, salt, "index"),
    Buffer.from(JSON.stringify(index), "utf8"),
    "index",
  );
  const indexLength = Buffer.alloc(4);
  indexLength.writeUInt32LE(sealedIndex.data.length);

  await mkdir(dirname(bundlePath), { recursive: true });
  await writeFileDurably(
    bundlePath,
    Buffer.concat([
      MAGIC,
      salt,
      sealedIndex.iv,
      sealedIndex.tag,
      indexLength,
      sealedIndex.data,
      ...chunks,
    ]),
  );
  return { files: chunks.length, bytes: total };
}

/** Opens a bundle. Returns null when no model has been imported yet. */
export async function openModelBundle(
  bundlePath: string,
  keyMaterial: Buffer,
): Promise<ModelBundle | null> {
  let raw: Buffer;
  try {
    raw = await readFile(bundlePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (raw.length < HEADER_LENGTH || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error(
      "The packed model is from an older version of the app or is not a model bundle. Import the model again.",
    );
  }
  let cursor = MAGIC.length;
  const salt = raw.subarray(cursor, (cursor += SALT_LENGTH));
  const indexIv = raw.subarray(cursor, (cursor += IV_LENGTH));
  const indexTag = raw.subarray(cursor, (cursor += TAG_LENGTH));
  const indexLength = raw.readUInt32LE(cursor);
  cursor += 4;
  if (cursor + indexLength > raw.length) throw new Error(CANNOT_OPEN);

  const master = masterKey(keyMaterial, salt);
  let index: BundleIndex;
  try {
    const plain = unseal(
      subKey(master, salt, "index"),
      indexIv,
      indexTag,
      raw.subarray(cursor, cursor + indexLength),
      "index",
    );
    index = JSON.parse(plain.toString("utf8")) as BundleIndex;
  } catch {
    throw new Error(CANNOT_OPEN);
  }
  const body = raw.subarray(cursor + indexLength);

  const entryKey = normalizePath(index.entry);
  const entryMeta = index.files[entryKey];
  let hash = createHash("sha256").update(index.entry).digest("hex").slice(0, 16);
  if (entryMeta) {
    try {
      const entryPlain = unseal(
        subKey(master, salt, `file:${entryKey}`),
        Buffer.from(entryMeta.iv, "base64"),
        Buffer.from(entryMeta.tag, "base64"),
        body.subarray(entryMeta.offset, entryMeta.offset + entryMeta.length),
        entryKey,
      );
      hash = createHash("sha256").update(entryPlain).digest("hex").slice(0, 16);
    } catch {
      // Fallback hash above keeps bundle loading intact if get() handles error reporting.
    }
  }

  return {
    hash,
    info: index.info ?? null,
    entry: index.entry,
    fileCount: Object.keys(index.files).length,
    get(path: string): Buffer | undefined {
      const name = normalizePath(path);
      const entry = index.files[name];
      if (!entry) return undefined;
      try {
        return unseal(
          subKey(master, salt, `file:${name}`),
          Buffer.from(entry.iv, "base64"),
          Buffer.from(entry.tag, "base64"),
          body.subarray(entry.offset, entry.offset + entry.length),
          name,
        );
      } catch {
        console.error(`[model] "${name}" failed its integrity check and was not served.`);
        return undefined;
      }
    },
  };
}

/**
 * Opens an unencrypted distributable character model folder (e.g. a bundled custom asset)
 * as a `ModelBundle` compatible with `serveModelFile`. Returns null if missing or invalid.
 */
export async function openLooseModelFolder(modelPath: string): Promise<ModelBundle | null> {
  if (!isModelFile(modelPath)) return null;
  const resolvedModel = resolve(modelPath);
  let stats;
  try {
    stats = await stat(resolvedModel);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stats.isFile()) return null;

  const { root, wanted } = await collectModelAssets(resolvedModel);
  const files = new Map<string, Buffer>();
  let info: ModelInfo | null = null;

  let hash = createHash("sha256").update(resolvedModel).digest("hex").slice(0, 16);
  for (const file of wanted) {
    const plain = await readFile(file);
    if (file === resolvedModel) {
      info = readModelInfo(plain);
      hash = createHash("sha256").update(plain).digest("hex").slice(0, 16);
    }
    files.set(normalizePath(relative(root, file)), plain);
  }

  return {
    hash,
    info,
    entry: relative(root, resolvedModel).split(sep).join("/"),
    fileCount: files.size,
    get(path: string): Buffer | undefined {
      return files.get(normalizePath(path));
    },
  };
}

/**
 * Combines hardware profiling with GGUF model resolution so first-launch setup and runtime
 * step-downs share a single KV-cache, quantization, and dense-vs-MoE selection path.
 */
export function selectModelForHardware(
  profile: HardwareProfile,
  preferred: BrainChoice,
  modelsDir: string,
): { model: ResolvedModel; recommendation: TierRecommendation } {
  const tierPref: "auto" | BrainModel["id"] =
    preferred === "auto" ||
    preferred === "small" ||
    preferred === "standard" ||
    preferred === "large" ||
    preferred === "xl"
      ? preferred
      : "auto";
  const recommendation = recommendHardwareTier(profile, tierPref);

  if (preferred !== "auto" && !(preferred in { small: 1, standard: 1, large: 1, xl: 1 })) {
    return {
      model: resolveBrain(preferred, modelsDir, profile.totalVramBytes),
      recommendation,
    };
  }

  if (recommendation.tier === "xl" && recommendation.architecture === "moe") {
    const moe = MOE_WORKSTATION_MODELS.xlMoe;
    return {
      model: {
        label: moe.label,
        path: join(modelsDir, moe.fileName),
        download: moe,
      },
      recommendation,
    };
  }

  return {
    model: resolveBrain(recommendation.tier, modelsDir, profile.totalVramBytes),
    recommendation,
  };
}

export interface ResumableDownloadOptions {
  url: string;
  destPath: string;
  expectedSizeBytes?: number;
  /**
   * The SHA-256 the publisher lists for the file. Required: a file is moved into place only
   * when its bytes match, including a download resumed from a `.part` left by an earlier run.
   */
  expectedSha256: string;
  signal?: AbortSignal;
  /** Whether aborting deletes `.part` (default: false so intermittent dropouts can resume). */
  cleanupPartialOnAbort?: boolean;
  skipDiskCheck?: boolean;
  headroomRatio?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: { received: number; total: number }) => void;
}

/** Computes percentage, MB/s throughput, and remaining ETA seconds for a model download. */
export function computeDownloadStats(input: {
  received: number;
  total: number;
  bytesPerSec: number;
}): { percent: number; mbPerSec: number; etaSeconds: number | null } {
  const received = Math.max(0, Number.isFinite(input.received) ? input.received : 0);
  const total = Math.max(0, Number.isFinite(input.total) ? input.total : 0);
  const bytesPerSec = Math.max(0, Number.isFinite(input.bytesPerSec) ? input.bytesPerSec : 0);
  const percent = total > 0 ? Math.max(0, Math.min(100, (received / total) * 100)) : 0;
  const mbPerSec = bytesPerSec / 1e6;
  const remaining = Math.max(0, total - received);
  const etaSeconds =
    total > 0 && remaining === 0
      ? 0
      : bytesPerSec >= 1024 && remaining > 0
        ? Math.ceil(remaining / bytesPerSec)
        : null;
  return { percent, mbPerSec, etaSeconds };
}

/**
 * Checks free disk space in `dir` without throwing so onboarding UI can display
 * available vs required space side-by-side.
 */
export async function probeDiskSpace(
  dir: string,
  requiredBytes: number,
  headroomRatio = 1.1,
): Promise<{ availableBytes: number; requiredBytes: number; enough: boolean }> {
  const neededBytes = Math.max(0, Math.ceil(requiredBytes * headroomRatio));
  let probeDir = resolve(dir);
  while (true) {
    try {
      const info = await statfs(probeDir);
      const availableBytes = Number(info.bavail) * Number(info.bsize);
      return {
        availableBytes,
        requiredBytes: neededBytes,
        enough: neededBytes === 0 || availableBytes >= neededBytes,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(probeDir);
        if (parent === probeDir) break;
        probeDir = parent;
        continue;
      }
      return { availableBytes: 0, requiredBytes: neededBytes, enough: neededBytes === 0 };
    }
  }
  return { availableBytes: 0, requiredBytes: neededBytes, enough: neededBytes === 0 };
}

/**
 * Verifies free disk space in `dir` (or its nearest existing ancestor) before starting a
 * multi-gigabyte model download. Throws with a clear GB shortfall when insufficient.
 */
export async function checkFreeDiskSpace(
  dir: string,
  requiredBytes: number,
  headroomRatio = 1.1,
): Promise<{ availableBytes: number; requiredBytes: number }> {
  const neededBytes = Math.max(0, Math.ceil(requiredBytes * headroomRatio));
  let probeDir = resolve(dir);
  while (true) {
    try {
      const info = await statfs(probeDir);
      const availableBytes = Number(info.bavail) * Number(info.bsize);
      if (neededBytes > 0 && availableBytes < neededBytes) {
        const gib = 1024 ** 3;
        throw new Error(
          `Insufficient disk space in ${probeDir}: ${(availableBytes / gib).toFixed(2)} GB free, need ${(neededBytes / gib).toFixed(2)} GB (including headroom).`,
        );
      }
      return { availableBytes, requiredBytes: neededBytes };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(probeDir);
        if (parent === probeDir) break;
        probeDir = parent;
        continue;
      }
      throw error;
    }
  }
  return { availableBytes: 0, requiredBytes: neededBytes };
}

/** A download's file, opened again to add what the server sends after what it holds. */
const APPEND_TO_PART = fsConstants.O_WRONLY | fsConstants.O_APPEND;
/** A download's file, made new. */
const NEW_PART = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;

/**
 * A new, empty file for a download, at `partPath`, where a download stopped part way is kept so
 * that a later run resumes it. It is made at a random name beside it, exclusively and never
 * through a link (0600), and then given that name, which replaces what was there (an earlier
 * download, or a link, never written through); Windows holding the name for a moment is waited
 * out. The open file is written on after the rename.
 */
async function newPartFile(partPath: string): Promise<FileHandle> {
  const madeAt = tempPathBeside(partPath);
  const handle = await openNoFollow(madeAt, NEW_PART, 0o600);
  try {
    await renameReplacing(madeAt, partPath);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(madeAt, { force: true }).catch(() => undefined);
    throw error;
  }
  return handle;
}

/**
 * Returns the canonical resumable partial-download path beside `destPath`.
 * Always open via `openResumablePartFile` so new files are created at a random
 * exclusive temp path and renamed into place without ever following symlinks.
 */
export function resolveResumablePartPath(destPath: string): string {
  return `${destPath}.part`;
}

/**
 * Opens a resumable download `.part` file safely without following symlinks:
 * - When `append === true`, opens the existing file with `openNoFollow(partPath, APPEND_TO_PART)`.
 * - When `append === false`, creates a fresh `0o600` file at a random temp path via
 *   `openNoFollow(..., O_CREAT | O_EXCL)` and atomically replaces `partPath` via `renameReplacing`.
 */
export async function openResumablePartFile(
  partPath: string,
  append: boolean,
): Promise<FileHandle> {
  return append ? openNoFollow(partPath, APPEND_TO_PART) : newPartFile(partPath);
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const slash = header.lastIndexOf("/");
  if (slash === -1) return 0;
  const parsed = Number(header.slice(slash + 1));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const downloadQueues = new Map<string, Promise<void>>();

/**
 * One download at a time for each file, whoever asks for it: two that write the same `.part`
 * spoil it, and both then fail their checksum. Who comes second waits, and finds the finished
 * file or goes on where the first one stopped.
 */
export async function withDownloadTurn<T>(destPath: string, work: () => Promise<T>): Promise<T> {
  const queueKey = resolve(destPath);
  const previous = downloadQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = previous.then(() => current);
  downloadQueues.set(queueKey, chained);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (downloadQueues.get(queueKey) === chained) {
      downloadQueues.delete(queueKey);
    }
  }
}

/**
 * Downloads large GGUF model files into `<destPath>.part` with HTTP `Range` resume,
 * free-space pre-checks, `AbortSignal` support, SHA-256 verification, and corrupt-file cleanup.
 *
 * The finished file, whether downloaded in one go or resumed, is moved to `destPath` only
 * when its SHA-256 matches `expectedSha256`; otherwise the download is deleted and this throws.
 * Concurrent calls targeting the same `destPath` are serialized so they never corrupt `.part`.
 */
export function downloadModelResumable(
  options: ResumableDownloadOptions,
): Promise<{ path: string; bytes: number; resumed: boolean }> {
  return withDownloadTurn(options.destPath, () => downloadModelResumableLocked(options));
}

async function downloadModelResumableLocked(
  options: ResumableDownloadOptions,
): Promise<{ path: string; bytes: number; resumed: boolean }> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  const expected = String(options.expectedSha256 ?? "");
  const pin = { sha256: expected.trim().toLowerCase() };
  const label = basename(options.destPath);
  if (!isWellFormedPin(pin)) {
    throw new Error(
      `Refusing to download ${label}: it has no pinned SHA-256 to check the download against.`,
    );
  }
  // If an earlier concurrent download already verified and placed the exact pinned file, reuse it.
  try {
    const existingDest = await lstat(options.destPath);
    if (existingDest.isFile()) {
      const check = await fileMatchesPin(options.destPath, pin);
      if (check.ok) {
        return { path: options.destPath, bytes: existingDest.size, resumed: true };
      }
    }
  } catch {
    // Destination does not exist yet; proceed with download.
  }
  const destDir = dirname(options.destPath);
  await mkdir(destDir, { recursive: true });
  const partPath = `${options.destPath}.part`;
  const fetchFn = options.fetchImpl ?? fetch;
  const verifyAndPlace = async (): Promise<void> => {
    const check = await fileMatchesPin(partPath, pin);
    if (!check.ok) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw new PinnedDigestMismatchError(`The download of ${label}`, pin, check.actual, true);
    }
    await renameReplacing(partPath, options.destPath);
    await recordPinVerified(options.destPath, pin);
  };

  let existingBytes = 0;
  try {
    // Only a file at the name is resumed: a link there is replaced, never followed.
    const info = await lstat(partPath);
    if (info.isFile()) existingBytes = info.size;
  } catch {
    existingBytes = 0;
  }

  if (!options.skipDiskCheck && options.expectedSizeBytes && options.expectedSizeBytes > existingBytes) {
    await checkFreeDiskSpace(
      destDir,
      options.expectedSizeBytes - existingBytes,
      options.headroomRatio ?? 1.1,
    );
  }

  const issueRequest = (offset: number): Promise<Response> =>
    fetchFn(options.url, {
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : undefined,
      signal: options.signal,
    });

  let response = await issueRequest(existingBytes);
  if (response.status === 416 && existingBytes > 0) {
    if (options.expectedSizeBytes && existingBytes >= options.expectedSizeBytes * 0.98) {
      // The server has nothing past what an earlier run left: that file is checked in full.
      await response.body?.cancel().catch(() => undefined);
      await verifyAndPlace();
      return { path: options.destPath, bytes: existingBytes, resumed: true };
    }
    await response.body?.cancel().catch(() => undefined);
    await rm(partPath, { force: true });
    existingBytes = 0;
    response = await issueRequest(0);
  }

  if (!response.ok) {
    if (response.status === 404 || response.status === 410) {
      await rm(partPath, { force: true });
    }
    throw new Error(`Model download failed with HTTP ${response.status} (${options.url}).`);
  }

  const append = existingBytes > 0 && response.status === 206;
  if (!append) existingBytes = 0;

  const contentLength = Number(response.headers.get("content-length") ?? "0") || 0;
  const totalBytes =
    parseContentRangeTotal(response.headers.get("content-range")) ||
    (contentLength > 0 ? existingBytes + contentLength : options.expectedSizeBytes ?? 0);

  let received = existingBytes;
  options.onProgress?.({ received, total: totalBytes });

  let handle: FileHandle;
  try {
    // Resumed: the file at the name, never through a link put there since it was looked at.
    handle = append ? await openNoFollow(partPath, APPEND_TO_PART) : await newPartFile(partPath);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await handle.write(value);
          received += value.byteLength;
          options.onProgress?.({ received, total: totalBytes });
        }
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > 0) {
        await handle.write(buf);
        received += buf.byteLength;
        options.onProgress?.({ received, total: totalBytes });
      }
    }
    // On the disk before it is checked and moved into place: a model checked once is not
    // hashed again while its size and time are unchanged.
    await handle.sync();
  } catch (error) {
    // Flush written bytes so transient network failures resume cleanly on retry.
    await handle.sync().catch(() => undefined);
    await handle.close().catch(() => undefined);
    const abortRequestedCleanup =
      Boolean(options.signal?.aborted) && options.cleanupPartialOnAbort === true;
    if (abortRequestedCleanup || received === 0) {
      await rm(partPath, { force: true }).catch(() => undefined);
    }
    throw error;
  }
  await handle.close();

  if (options.expectedSizeBytes && received < options.expectedSizeBytes * 0.98) {
    if (received === 0) {
      await rm(partPath, { force: true }).catch(() => undefined);
      throw new Error(
        `Downloaded model file appears incomplete (${received} bytes < expected ${options.expectedSizeBytes} bytes); empty partial file removed.`,
      );
    }
    throw new Error(
      `Downloaded model file ended early (${received} bytes < expected ${options.expectedSizeBytes} bytes); partial progress preserved for resume.`,
    );
  }

  await verifyAndPlace();
  return { path: options.destPath, bytes: received, resumed: append };
}
