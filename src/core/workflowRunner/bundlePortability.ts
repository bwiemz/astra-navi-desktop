import {
  generateKeyPairSync,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, readFile, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { writeFileDurably } from "../durableFile.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import { assertExportTargetOutsideDataDir } from "../exportFiles.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import { isDarwinRootSystemSymlink } from "../riskRules.ts";
import {
  WorkflowSpecSchema,
  type WorkflowRecorder,
  type WorkflowSpec,
} from "../workflowRecorder.ts";
import {
  assertBundleClean,
  assertNoForbiddenKeys,
  canonicalBytes,
  formatSegmentedSha256,
  normalizeDigestHex,
  parseSigningKeyPair,
  restoreImportedDigests,
  scrubValueForExport,
  sha256Hex,
  validateWorkflowPatterns,
} from "./bundleSanitization.ts";
import {
  AstraWorkflowBundleSchema,
  signingKeyDocument,
  type AstraWorkflowBundle,
} from "./types.ts";

export interface BundlePortabilityContext {
  readonly dataDir?: string;
  readonly encryptedStore: EncryptedStore | null;
  readonly workspaceDir: string;
  readonly recorder: WorkflowRecorder;
  readonly trustedPublicKeysPem?: readonly string[];
  readonly getSigningKeyPair: () => { publicKeyPem: string; privateKeyPem: string } | undefined;
  readonly setSigningKeyPair: (pair: { publicKeyPem: string; privateKeyPem: string }) => void;
  readonly now: () => Date;
  readonly enqueueImport: <T>(task: () => Promise<T>) => Promise<T>;
}

export async function ensureSigningKeyPair(
  ctx: BundlePortabilityContext,
): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  const existing = ctx.getSigningKeyPair();
  if (existing) return existing;
  if (ctx.dataDir) {
    const keyPath = join(ctx.dataDir, "workflows", ".signing-key.json");
    if (ctx.encryptedStore) {
      // Sealed, and handed to Node from memory. The key an older version kept readable is
      // moved in once and deleted. A sealed key that does not open, or opens but holds no
      // key, throws here: a new one is never made over it.
      const document = signingKeyDocument(ctx.dataDir, ctx.encryptedStore);
      const text = await document.read();
      await rmdir(dirname(keyPath)).catch(() => undefined);
      const kept = parseSigningKeyPair(text, document.sealedName);
      if (kept) {
        ctx.setSigningKeyPair(kept);
        return kept;
      }
      const fresh = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const made = { publicKeyPem: fresh.publicKey, privateKeyPem: fresh.privateKey };
      await document.write(JSON.stringify(made));
      ctx.setSigningKeyPair(made);
      return made;
    }
    // Only a key file that is not there is made anew. One that cannot be read, or is read but
    // holds no key, throws here, as the sealed one does: it is never written over.
    let text: string | null = null;
    try {
      text = await readFile(keyPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const kept = parseSigningKeyPair(text, keyPath);
    if (kept) {
      ctx.setSigningKeyPair(kept);
      return kept;
    }
    const pair = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const made = { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
    ctx.setSigningKeyPair(made);
    await mkdir(join(ctx.dataDir, "workflows"), { recursive: true, mode: 0o700 });
    // A secret: owner-only, flushed, at a temporary name never written through a link, and
    // put in place by a rename tried again while Windows refuses it for a moment.
    await writeFileDurably(keyPath, JSON.stringify(made, null, 2));
    return made;
  }
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const made = { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
  ctx.setSigningKeyPair(made);
  return made;
}

export async function assertNoSymlinkPath(
  workspaceDir: string,
  targetPath: string,
  rawLabel: string,
  op: "export" | "import",
): Promise<void> {
  const leafStat = await lstat(targetPath).catch(() => null);
  if (leafStat?.isSymbolicLink()) {
    throw new Error(`Refused symlink workflow ${op} path "${rawLabel}".`);
  }
  const parentDir = dirname(targetPath);
  const wsNorm = resolve(workspaceDir);
  const relFromWs = relative(wsNorm, parentDir);
  const insideWs =
    relFromWs === "" || (!relFromWs.startsWith("..") && !isAbsolute(relFromWs));
  let checkBase: string;
  let checkRel: string;
  if (insideWs) {
    checkBase = wsNorm;
    checkRel = relFromWs;
  } else {
    checkBase = parse(parentDir).root;
    checkRel = relative(checkBase, parentDir);
  }
  if (checkRel && checkRel !== ".") {
    let cur = checkBase;
    for (const part of checkRel.split(/[/\\]/).filter(Boolean)) {
      if (part === ".") continue;
      cur = join(cur, part);
      const partStat = await lstat(cur).catch(() => null);
      if (partStat?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
        throw new Error(`Refused symlink ancestor in workflow ${op} path "${rawLabel}".`);
      }
    }
  }
}

export async function exportWorkflowBundle(
  ctx: BundlePortabilityContext,
  workflowId: string,
  outputPath?: string,
): Promise<string> {
  const workflow = await ctx.recorder.load(workflowId);
  if (!workflow) {
    throw new Error(`Unknown workflow "${workflowId}".`);
  }
  const cleanWorkflow = scrubValueForExport(workflow) as Record<string, unknown>;
  const digestSha256 = formatSegmentedSha256(sha256Hex(cleanWorkflow));
  const exportedAt = ctx.now().toISOString();
  const { publicKeyPem, privateKeyPem } = await ensureSigningKeyPair(ctx);
  const signedPayload = canonicalBytes({
    schema: "astra.workflow.v1",
    exportedAt,
    workflow: cleanWorkflow,
    digestSha256,
  });
  const signature = sign(null, signedPayload, privateKeyPem).toString("base64");
  const bundle: AstraWorkflowBundle = {
    schema: "astra.workflow.v1",
    exportedAt,
    workflow: cleanWorkflow,
    digestSha256,
    signerPublicKeyPem: publicKeyPem,
    signature,
  };
  const json = JSON.stringify(bundle, null, 2);
  if (outputPath) {
    const targetPath = isAbsolute(outputPath)
      ? resolve(outputPath)
      : resolve(ctx.workspaceDir, outputPath);
    await assertNoSymlinkPath(ctx.workspaceDir, targetPath, outputPath, "export");
    // A readable bundle is never written under the data folder, where only sealed files are.
    if (ctx.dataDir) await assertExportTargetOutsideDataDir(targetPath, ctx.dataDir);
    await mkdir(dirname(targetPath), { recursive: true });
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC;
    const fh = await openNoFollow(targetPath, flags, 0o600);
    try {
      await fh.writeFile(json, { encoding: "utf8" });
      await fh.chmod(0o600).catch(() => undefined);
    } finally {
      await fh.close();
    }
  }
  return json;
}

function renamedImport(spec: WorkflowSpec, takenSlugs: ReadonlySet<string>): WorkflowSpec {
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
  return WorkflowSpecSchema.parse({
    ...spec,
    id: `${spec.id.slice(0, 100)}-import-${suffix}`,
    slug: takenSlugs.has(spec.slug) ? `${spec.slug.slice(0, 64)}-import-${suffix}` : spec.slug,
  });
}

async function saveImported(
  recorder: WorkflowRecorder,
  spec: WorkflowSpec,
): Promise<WorkflowSpec> {
  let candidate = spec;
  for (let attempt = 0; ; attempt += 1) {
    // Listed afresh on every try: whatever took the id since may have taken the slug too.
    const takenSlugs = new Set((await recorder.list()).map((w) => w.slug));
    if (
      attempt > 0 ||
      takenSlugs.has(candidate.slug) ||
      (await recorder.load(candidate.id)) !== null
    ) {
      candidate = renamedImport(spec, takenSlugs);
    }
    try {
      await recorder.saveNew(candidate);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 4) throw err;
    }
  }
}

export async function importWorkflowBundle(
  ctx: BundlePortabilityContext,
  rawOrPath: string,
): Promise<WorkflowSpec> {
  const trimmed = rawOrPath.trim();
  let rawJson: string;
  if (trimmed.startsWith("{")) {
    rawJson = trimmed;
  } else {
    const targetPath = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(ctx.workspaceDir, trimmed);
    await assertNoSymlinkPath(ctx.workspaceDir, targetPath, trimmed, "import");
    const fh = await openNoFollow(targetPath, fsConstants.O_RDONLY);
    try {
      rawJson = await fh.readFile({ encoding: "utf8" });
    } finally {
      await fh.close();
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    throw new Error("Corrupted JSON in .astraworkflow.json bundle.");
  }

  assertNoForbiddenKeys(parsedJson, "bundle");

  const bundle = AstraWorkflowBundleSchema.parse(parsedJson);
  assertBundleClean(bundle.workflow, "workflow");

  const actualDigest = sha256Hex(bundle.workflow);
  const expectedBuf = Buffer.from(normalizeDigestHex(bundle.digestSha256), "hex");
  const actualBuf = Buffer.from(actualDigest, "hex");
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error("Workflow bundle SHA-256 digest mismatch.");
  }

  const signedPayload = canonicalBytes({
    schema: bundle.schema,
    exportedAt: bundle.exportedAt,
    workflow: bundle.workflow,
    digestSha256: bundle.digestSha256,
  });
  const sigBytes = Buffer.from(bundle.signature, "base64");
  const candidateKeys =
    ctx.trustedPublicKeysPem && ctx.trustedPublicKeysPem.length > 0
      ? ctx.trustedPublicKeysPem
      : [bundle.signerPublicKeyPem];
  const sigOk = candidateKeys.some((pub) => {
    try {
      return verify(null, signedPayload, pub, sigBytes);
    } catch {
      return false;
    }
  });
  if (!sigOk) {
    throw new Error("Workflow bundle Ed25519 signature verification failed.");
  }

  const restoredWorkflow = restoreImportedDigests(bundle.workflow) as Record<string, unknown>;
  // "A task he saved" is something he approved here, in a save prompt; a bundle from anywhere
  // else cannot carry that approval in, so its marker is dropped (see savedTasks.ts).
  delete restoredWorkflow["savedTask"];
  const validatedSpec = WorkflowSpecSchema.parse({
    ...restoredWorkflow,
    status: "proposed",
    imported: true,
    provenanceClass: "imported",
    untrusted: true,
    ratifiedAt: null,
    signature: bundle.signature,
  });
  validateWorkflowPatterns(validatedSpec);
  if (!ctx.dataDir) {
    return validatedSpec;
  }
  // An import never replaces a workflow already here (ratified or not): it takes a new id,
  // and a new slug when its slug is taken, so it cannot shadow a trusted `workflow:<slug>`
  // tool either. The file is created exclusively, so a race cannot overwrite one.
  return ctx.enqueueImport(() => saveImported(ctx.recorder, validatedSpec));
}

export async function ratifyWorkflowSpec(
  ctx: Pick<BundlePortabilityContext, "recorder" | "now">,
  workflowId: string,
): Promise<WorkflowSpec> {
  const existing = await ctx.recorder.load(workflowId);
  if (!existing) {
    throw new Error(`Unknown workflow "${workflowId}".`);
  }
  if (existing.status === "revoked") {
    throw new Error(`Workflow "${workflowId}" is revoked and cannot be ratified.`);
  }
  assertBundleClean(existing, "workflow");
  validateWorkflowPatterns(existing);
  const nowIso = ctx.now().toISOString();
  const updated: WorkflowSpec = {
    ...existing,
    status: "active",
    untrusted: false,
    ratifiedAt: nowIso,
    updatedAt: nowIso,
  };
  await ctx.recorder.save(updated);
  return updated;
}
