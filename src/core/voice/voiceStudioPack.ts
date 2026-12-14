import { createHash, sign } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "../durableFile.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { scrubAudioBuffer } from "../omniAudioInput.ts";
import { dataDir as defaultDataDir } from "../paths.ts";
import { isInsideDataDir } from "../transientDirs.ts";
import {
  analyzeVoiceReferenceClip,
  DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  encodePcm16Wav,
  padTrailingSilence,
  type VoiceReferenceQualityReport,
} from "../voiceCloneStudio.ts";
import {
  auditWorkshopPackDirectory,
  buildWorkshopPackSigningPayload,
  FORBIDDEN_CODE_EXTENSIONS,
  WORKSHOP_PACK_SIGNATURE_FILE,
  type AuditWorkshopPackOptions,
  type WorkshopPackAuditResult,
  type WorkshopPackFileDigest,
  type WorkshopPackManifest,
} from "../workshopPack.ts";

/**
 * `VO-7`: Consent-Gated `.anpack` Voice Studio Pack Builder & Validator.
 *
 * Security & privacy invariants:
 * - Explicit speaker consent attestation (`SpeakerConsentAttestationSchema`) is MANDATORY
 *   both when building AND when validating any Voice Studio `.anpack` directory.
 * - Strictly data-only (`dataOnly: true`, `kind: "voice"`): zero `.svg`, zero executable code,
 *   zero symlinks/hardlinks, zero embedded `<svg` / `<script` / executable magic payloads.
 * - ZERO plaintext synchronous file writes — every file is persisted durably via `writeFileDurably()`.
 * - Compatible with `T-6a` `auditWorkshopPack()` and Ed25519 `manifest.sig` whole-pack signing.
 */

export const VOICE_STUDIO_PACK_SCHEMA_VERSION = 1 as const;
export const VOICE_STUDIO_CONSENT_FILE = "consent-attestation.json";
export const VOICE_STUDIO_PROFILE_FILE = "voice-profile.json";
export const VOICE_STUDIO_REF_WAV_FILE = "voice-ref.wav";
export const VOICE_STUDIO_REF_TXT_FILE = "voice-ref.txt";

const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const SpeakerConsentAttestationSchema = z.object({
  schemaVersion: z.literal(1),
  consentConfirmed: z.literal(true),
  noImpersonationConfirmed: z.literal(true),
  speakerRole: z.enum(["self", "authorized-voice-actor", "synthetic-design"]),
  speakerName: z.string().trim().min(1).max(80),
  attestedBy: z.string().trim().min(1).max(80),
  attestedAtIso: z.string().datetime(),
  statement: z.string().trim().min(20).max(600),
});
export type SpeakerConsentAttestation = z.infer<typeof SpeakerConsentAttestationSchema>;

export const VoiceStudioProfileSchema = z.object({
  schemaVersion: z.literal(1),
  targetEngine: z.enum(["pocket-tts", "kokoro-82m", "qwen3-tts-0.6b", "qwen3-tts-1.7b"]),
  languages: z.array(z.enum(["en", "ja", "zh"])).min(1).max(3),
  defaultSpeed: z.number().min(0.5).max(2.0).default(1.0),
  xVectorOnly: z.boolean().default(false),
  voiceDesignPrompt: z.string().max(400).optional(),
  hasReferenceClip: z.boolean(),
  referenceWavEntry: z.literal(VOICE_STUDIO_REF_WAV_FILE).optional(),
  referenceTextEntry: z.literal(VOICE_STUDIO_REF_TXT_FILE).optional(),
  consentAttestationEntry: z.literal(VOICE_STUDIO_CONSENT_FILE),
});
export type VoiceStudioProfile = z.infer<typeof VoiceStudioProfileSchema>;

export interface BuildVoiceStudioAnpackOptions {
  /** Target output directory for the unpacked `.anpack` voice pack. */
  packDir: string;
  id: string;
  name: string;
  version?: string;
  author: string;
  license?: string;
  description?: string;
  targetEngine: VoiceStudioProfile["targetEngine"];
  languages?: VoiceStudioProfile["languages"];
  defaultSpeed?: number;
  xVectorOnly?: boolean;
  voiceDesignPrompt?: string;
  /** Mandatory explicit speaker consent attestation. */
  consent: SpeakerConsentAttestation;
  /** Optional 4–16 s PCM float32 speaker reference clip (quality-gated + 0.5 s silence padded). */
  referenceSamples?: Float32Array;
  referenceSampleRate?: number;
  referenceTranscript?: string;
  trailingSilenceSec?: number;
  /** Optional Ed25519 PKCS#8 private key PEM for whole-pack `manifest.sig` signing. */
  privateKeyPem?: string;
  /** When true, zeroes `referenceSamples` after encoding `voice-ref.wav` (default `true`). */
  scrubReferenceAfterBuild?: boolean;
  /** Optional sealed `dataDir` path; writing a plaintext `.anpack` inside `dataDir` is strictly refused. */
  dataDir?: string;
}

export interface BuildVoiceStudioAnpackResult {
  ok: true;
  packDir: string;
  manifest: WorkshopPackManifest;
  profile: VoiceStudioProfile;
  consent: SpeakerConsentAttestation;
  quality: VoiceReferenceQualityReport | null;
  signed: boolean;
  filesWritten: string[];
  audit: WorkshopPackAuditResult;
}

export interface VoiceStudioValidationResult {
  ok: boolean;
  packDir: string;
  violations: string[];
  manifest: WorkshopPackManifest | null;
  profile: VoiceStudioProfile | null;
  consent: SpeakerConsentAttestation | null;
  audit: WorkshopPackAuditResult;
}

const EMBEDDED_SVG_OR_SCRIPT_RE = /<(?:svg|script)\b/i;

/**
 * True when `bytes` are one base64 Ed25519 signature (64 bytes) with only whitespace around it: the
 * rule `workshopPack.ts` reads `manifest.sig` by, so the two audits never disagree about the file.
 */
function isOneEd25519SignatureText(bytes: Buffer): boolean {
  const text = bytes.toString("utf8").trim();
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text) && Buffer.from(text, "base64").byteLength === 64;
}

function hasForbiddenBinaryMagic(buf: Buffer): string | null {
  if (buf.byteLength >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return "ELF executable header";
  }
  if (buf.byteLength >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return "PE/MZ executable header";
  }
  if (buf.byteLength >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
    return "WebAssembly binary module";
  }
  if (buf.byteLength >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
    return "shebang executable script (#!)";
  }
  return null;
}

async function readRegularFileNoFollow(filePath: string): Promise<Buffer> {
  const fh = await openNoFollow(filePath, fsConstants.O_RDONLY);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) {
      throw new Error("Voice Studio pack entry must be a single-link regular file.");
    }
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function scanPackFilesRecursively(
  rootDir: string,
  currentDir: string,
  out: { rel: string; full: string }[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const rel = relative(rootDir, full).split("\\").join("/");
    if (entry.isDirectory()) {
      await scanPackFilesRecursively(rootDir, full, out);
    } else {
      out.push({ rel, full });
    }
  }
}

/**
 * Validates speaker consent attestation strictly, throwing a clear error on any missing/false field.
 */
export function assertValidSpeakerConsent(raw: unknown): SpeakerConsentAttestation {
  const parsed = SpeakerConsentAttestationSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((i) => `${i.path.join(".") || "consent"}: ${i.message}`)
      .join("; ");
    throw new Error(`Explicit speaker consent attestation failed validation: ${summary}`);
  }
  return parsed.data;
}

const DARWIN_SYSTEM_ROOT_SYMLINKS: ReadonlySet<string> = new Set(["/var", "/tmp", "/etc"]);

/**
 * Verifies that `rawPackDir` is a safe local folder strictly OUTSIDE Astra's sealed `dataDir`
 * and does not traverse any symlink ancestor (`zeroPlaintextDataDir` / BLOCKER-7).
 */
export async function assertSafeVoiceStudioPackDir(
  rawPackDir: string,
  sealedDataDir?: string,
): Promise<string> {
  const trimmed = rawPackDir.trim();
  if (!trimmed) {
    throw new Error("Voice Studio .anpack folder path is required.");
  }
  const resolvedPackDir = resolve(trimmed);
  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());

  if (await isInsideDataDir(resolvedPackDir, effectiveDataDir)) {
    throw new Error(
      "Refused to write a plain Voice Studio .anpack inside Astra's sealed data folder. Choose a folder outside dataDir.",
    );
  }

  // Reject any symlink at target or any existing ancestor directory (preventing symlink escapes into dataDir).
  let cur = resolvedPackDir;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info?.isSymbolicLink()) {
      const isDarwinSystemRoot =
        process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
      if (!isDarwinSystemRoot) {
        throw new Error(
          "Refused symlink target or symlink ancestor directory when writing Voice Studio .anpack.",
        );
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return resolvedPackDir;
}

/**
 * Builds a strictly data-only, consent-gated `.anpack` Voice Studio directory using durable
 * atomic writes (`writeFileDurably`), optional quality-gated
 * reference audio, and optional Ed25519 signing, then self-audits before returning.
 */
export async function buildVoiceStudioAnpack(
  options: BuildVoiceStudioAnpackOptions,
): Promise<BuildVoiceStudioAnpackResult> {
  const packDir = await assertSafeVoiceStudioPackDir(options.packDir, options.dataDir);
  const consent = assertValidSpeakerConsent(options.consent);

  const id = options.id.trim();
  if (!SAFE_PACK_ID_RE.test(id)) {
    throw new Error(
      `Invalid Voice Studio pack id "${id}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/.`,
    );
  }
  const name = options.name.trim();
  const author = options.author.trim();
  if (!name || name.length > 64) {
    throw new Error("Voice Studio pack name must be 1–64 characters.");
  }
  if (!author || author.length > 64) {
    throw new Error("Voice Studio pack author must be 1–64 characters.");
  }

  let quality: VoiceReferenceQualityReport | null = null;
  let wavBytes: Buffer | null = null;
  let cleanTranscript = "";

  if (options.referenceSamples) {
    const sr = options.referenceSampleRate ?? 24_000;
    quality = analyzeVoiceReferenceClip(options.referenceSamples, sr);
    if (!quality.ok) {
      throw new Error(`Voice Studio reference audio failed quality gate: ${quality.issues.join("; ")}`);
    }
    const padded = padTrailingSilence(
      options.referenceSamples,
      sr,
      options.trailingSilenceSec ?? DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
    );
    wavBytes = encodePcm16Wav(padded, sr);
    padded.fill(0);
    if (options.scrubReferenceAfterBuild !== false) {
      scrubAudioBuffer(options.referenceSamples);
    }
    cleanTranscript = options.xVectorOnly
      ? ""
      : (options.referenceTranscript ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
  }

  const profile: VoiceStudioProfile = VoiceStudioProfileSchema.parse({
    schemaVersion: VOICE_STUDIO_PACK_SCHEMA_VERSION,
    targetEngine: options.targetEngine,
    languages: options.languages ?? ["en"],
    defaultSpeed: options.defaultSpeed ?? 1.0,
    xVectorOnly: options.xVectorOnly === true,
    ...(options.voiceDesignPrompt?.trim()
      ? { voiceDesignPrompt: options.voiceDesignPrompt.trim().slice(0, 400) }
      : {}),
    hasReferenceClip: wavBytes !== null,
    ...(wavBytes !== null
      ? {
          referenceWavEntry: VOICE_STUDIO_REF_WAV_FILE,
          referenceTextEntry: VOICE_STUDIO_REF_TXT_FILE,
        }
      : {}),
    consentAttestationEntry: VOICE_STUDIO_CONSENT_FILE,
  });

  const manifest: WorkshopPackManifest = {
    schemaVersion: 1,
    id,
    name,
    kind: "voice",
    version: options.version?.trim() || "1.0.0",
    author,
    license: options.license?.trim() || "MIT",
    dataOnly: true,
    description: (options.description ?? "").trim().slice(0, 400),
    entryFile: VOICE_STUDIO_PROFILE_FILE,
  };

  await mkdir(packDir, { recursive: true, mode: 0o700 });

  const fileMap: Array<{ rel: string; bytes: Buffer }> = [
    {
      rel: "manifest.json",
      bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    },
    {
      rel: VOICE_STUDIO_CONSENT_FILE,
      bytes: Buffer.from(`${JSON.stringify(consent, null, 2)}\n`, "utf8"),
    },
    {
      rel: VOICE_STUDIO_PROFILE_FILE,
      bytes: Buffer.from(`${JSON.stringify(profile, null, 2)}\n`, "utf8"),
    },
  ];
  if (wavBytes) {
    fileMap.push({ rel: VOICE_STUDIO_REF_WAV_FILE, bytes: wavBytes });
    fileMap.push({ rel: VOICE_STUDIO_REF_TXT_FILE, bytes: Buffer.from(cleanTranscript, "utf8") });
  }

  // Persist every pack file durably via writeFileDurably (atomic no-follow durable saves).
  for (const entry of fileMap) {
    await writeFileDurably(join(packDir, entry.rel), entry.bytes, 0o600);
  }

  const filesWritten = fileMap.map((f) => f.rel);
  let signed = false;
  if (options.privateKeyPem?.trim()) {
    const digests: WorkshopPackFileDigest[] = fileMap.map((f) => ({
      path: f.rel,
      sha256: createHash("sha256").update(f.bytes).digest("hex"),
      size: f.bytes.byteLength,
    }));
    const payload = buildWorkshopPackSigningPayload(digests);
    const sigBase64 = sign(null, payload, options.privateKeyPem).toString("base64");
    await writeFileDurably(
      join(packDir, WORKSHOP_PACK_SIGNATURE_FILE),
      Buffer.from(`${sigBase64}\n`, "utf8"),
      0o600,
    );
    filesWritten.push(WORKSHOP_PACK_SIGNATURE_FILE);
    signed = true;
  }

  const validation = await validateVoiceStudioAnpack(packDir);
  if (!validation.ok) {
    throw new Error(`Voice Studio .anpack self-audit failed: ${validation.violations.join("; ")}`);
  }

  return {
    ok: true,
    packDir,
    manifest,
    profile,
    consent,
    quality,
    signed,
    filesWritten,
    audit: validation.audit,
  };
}

/**
 * Strictly validates an unpacked `.anpack` Voice Studio directory:
 * 1. Runs `T-6a` `auditWorkshopPack()` (data-only allowlist, no symlinks/hardlinks, Ed25519 sig).
 * 2. Enforces `manifest.kind === "voice"` and `manifest.dataOnly === true`.
 * 3. Rejects any `.svg` or forbidden executable file extension OR embedded `<svg`/`<script`/binary magic.
 * 4. Enforces mandatory valid `consent-attestation.json` (`SpeakerConsentAttestationSchema`) and
 *    `voice-profile.json` (`VoiceStudioProfileSchema`).
 */
export async function validateVoiceStudioAnpack(
  packDir: string,
  auditOptions: AuditWorkshopPackOptions = {},
): Promise<VoiceStudioValidationResult> {
  const resolvedDir = resolve(packDir);
  const audit = await auditWorkshopPackDirectory(resolvedDir, auditOptions);
  const violations: string[] = [...audit.violations];

  if (audit.manifest && audit.manifest.kind !== "voice") {
    violations.push(`Voice Studio .anpack must have kind "voice" (got "${audit.manifest.kind}").`);
  }

  // Explicitly scan every file in packDir for forbidden .svg / executable extensions and active content.
  const discovered: { rel: string; full: string }[] = [];
  try {
    await scanPackFilesRecursively(resolvedDir, resolvedDir, discovered);
  } catch (err) {
    violations.push(
      `Failed scanning Voice Studio pack directory: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  for (const item of discovered) {
    const ext = extname(item.rel).toLowerCase();
    if (ext === ".svg") {
      violations.push(`Forbidden SVG asset "${item.rel}" rejected in Voice Studio .anpack.`);
      continue;
    }
    if (item.rel !== WORKSHOP_PACK_SIGNATURE_FILE && FORBIDDEN_CODE_EXTENSIONS.has(ext)) {
      violations.push(`Forbidden executable/code file "${item.rel}" rejected in Voice Studio .anpack.`);
      continue;
    }
    try {
      const bytes = await readRegularFileNoFollow(item.full);
      if (item.rel === WORKSHOP_PACK_SIGNATURE_FILE) {
        // Base64 text, so the program check below would refuse 1 good signature in 4,096: "MZ" is two
        // base64 letters. Held to a signature's shape instead, which no program or script has.
        if (!isOneEd25519SignatureText(bytes)) {
          violations.push(`Signature file "${item.rel}" is not one base64 Ed25519 signature.`);
        }
        continue;
      }
      const magicHit = hasForbiddenBinaryMagic(bytes);
      if (magicHit) {
        violations.push(`Forbidden binary payload (${magicHit}) detected in "${item.rel}".`);
      }
      if (ext === ".json" || ext === ".txt" || ext === ".md") {
        const text = bytes.toString("utf8");
        if (EMBEDDED_SVG_OR_SCRIPT_RE.test(text)) {
          violations.push(`Forbidden embedded <svg> or <script> markup detected in "${item.rel}".`);
        }
      }
    } catch (err) {
      violations.push(
        `Could not inspect "${item.rel}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Mandatory speaker consent attestation check.
  let consent: SpeakerConsentAttestation | null = null;
  try {
    const rawConsent = await readRegularFileNoFollow(join(resolvedDir, VOICE_STUDIO_CONSENT_FILE));
    const parsedJson = JSON.parse(rawConsent.toString("utf8")) as unknown;
    const checked = SpeakerConsentAttestationSchema.safeParse(parsedJson);
    if (!checked.success) {
      violations.push(
        `Invalid ${VOICE_STUDIO_CONSENT_FILE}: ${checked.error.issues.map((i) => i.message).join("; ")}`,
      );
    } else {
      consent = checked.data;
    }
  } catch {
    violations.push(
      `Missing or unreadable required speaker consent file "${VOICE_STUDIO_CONSENT_FILE}".`,
    );
  }

  // Mandatory voice-profile.json schema check.
  let profile: VoiceStudioProfile | null = null;
  try {
    const rawProfile = await readRegularFileNoFollow(join(resolvedDir, VOICE_STUDIO_PROFILE_FILE));
    const parsedJson = JSON.parse(rawProfile.toString("utf8")) as unknown;
    const checked = VoiceStudioProfileSchema.safeParse(parsedJson);
    if (!checked.success) {
      violations.push(
        `Invalid ${VOICE_STUDIO_PROFILE_FILE}: ${checked.error.issues.map((i) => i.message).join("; ")}`,
      );
    } else {
      profile = checked.data;
    }
  } catch {
    violations.push(`Missing or unreadable required voice profile "${VOICE_STUDIO_PROFILE_FILE}".`);
  }

  const dedupedViolations = [...new Set(violations)];
  return {
    ok: audit.ok && dedupedViolations.length === 0 && consent !== null && profile !== null,
    packDir: resolvedDir,
    violations: dedupedViolations,
    manifest: audit.manifest,
    profile,
    consent,
    audit,
  };
}
