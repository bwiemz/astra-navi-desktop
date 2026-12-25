import { createCipheriv, createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../../../src/core/archive.ts";
import { ConfigStore } from "../../../src/core/config.ts";
import type { Embedder } from "../../../src/core/embedder.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../../../src/core/encryptedStore.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  PROFILE_BACKUP_ENC_MAGIC,
  PROFILE_BACKUP_MAGIC,
} from "../../../src/core/profileBackup.ts";
import { HerStore } from "../../../src/core/store.ts";
import { assertFileMode, assertNoSecretsInOutput } from "../helpers/assertions.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";
import { settingsPageMarkup } from "../helpers/settingsPageMarkup.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

function makeMemoryKeyring(): {
  keyring: KeyringSecretBackend;
  secrets: Map<string, Buffer>;
  getSetCalls: () => number;
} {
  const secrets = new Map<string, Buffer>();
  let setCalls = 0;
  return {
    secrets,
    getSetCalls: () => setCalls,
    keyring: {
      getSecret: (keyId: string) => {
        const hit = secrets.get(keyId);
        return hit ? Buffer.from(hit) : null;
      },
      setSecret: (keyId: string, secret: Buffer) => {
        setCalls += 1;
        secrets.set(keyId, Buffer.from(secret));
      },
    },
  };
}

function sha256Buf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeStubEmbedder(): Embedder {
  return {
    async embed(texts) {
      return texts.map(() => Float32Array.from([0.5, 0.5, 0.5, 0.5]));
    },
  };
}

function extractSettingsIpcHandlerBody(source: string, channel: string): string {
  const escaped = channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startMatch = new RegExp(`ipcMain\\.handle\\(\\s*["']${escaped}["']`).exec(source);
  if (!startMatch) return "";
  const start = startMatch.index;
  const rest = source.slice(start + startMatch[0].length);
  const nextHandler = /\n\s*ipcMain\.handle\(/.exec(rest);
  const endOfRegister = /\n\s*\}\s*\n\s*return\s*\{/.exec(rest);
  const candidates = [nextHandler?.index, endOfRegister?.index].filter(
    (v): v is number => typeof v === "number" && v >= 0,
  );
  const len = candidates.length > 0 ? Math.min(...candidates) : rest.length;
  return source.slice(start, start + startMatch[0].length + len);
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Extracts top-level call arguments for `fnName(...)` inside `handlerBody`,
 * tracking balanced `(...)`, `[...]`, `{...}`, comments, and string/template literals
 * so nested calls such as `dataDir()` or `getPassphrase()` are preserved intact.
 */
function extractCallArgs(handlerBody: string, fnName: string): string[] | null {
  type ScanMode = "code" | "single" | "double" | "template" | "line_comment" | "block_comment";
  let mode: ScanMode = "code";
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  let callOpenParen = -1;
  for (let i = 0; i < handlerBody.length; i++) {
    const ch = handlerBody[i];
    const next = handlerBody[i + 1];

    if (mode === "line_comment") {
      if (ch === "\n") mode = "code";
      continue;
    }
    if (mode === "block_comment") {
      if (ch === "*" && next === "/") {
        mode = "code";
        i++;
      }
      continue;
    }
    if (mode === "single") {
      if (ch === "\\") {
        i++;
      } else if (ch === "'") {
        mode = "code";
      }
      continue;
    }
    if (mode === "double") {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        mode = "code";
      }
      continue;
    }
    if (mode === "template") {
      if (ch === "\\") {
        i++;
      } else if (ch === "$" && next === "{") {
        braceDepth++;
        templateBraceDepths.push(braceDepth);
        mode = "code";
        i++;
      } else if (ch === "`") {
        mode = "code";
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      mode = "line_comment";
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      mode = "block_comment";
      i++;
      continue;
    }
    if (ch === "'") {
      mode = "single";
      continue;
    }
    if (ch === '"') {
      mode = "double";
      continue;
    }
    if (ch === "`") {
      mode = "template";
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      continue;
    }
    if (ch === "}") {
      const topTemplateDepth = templateBraceDepths[templateBraceDepths.length - 1];
      if (topTemplateDepth !== undefined && braceDepth === topTemplateDepth) {
        templateBraceDepths.pop();
        braceDepth--;
        mode = "template";
      } else if (braceDepth > 0) {
        braceDepth--;
      }
      continue;
    }

    if (
      handlerBody.startsWith(fnName, i) &&
      !isIdentChar(handlerBody[i - 1]) &&
      !isIdentChar(handlerBody[i + fnName.length])
    ) {
      let j = i + fnName.length;
      while (j < handlerBody.length && /\s/.test(handlerBody[j] ?? "")) {
        j++;
      }
      if (handlerBody[j] === "(") {
        callOpenParen = j;
        break;
      }
    }
  }

  if (callOpenParen < 0) return null;

  const args: string[] = [];
  let parenDepth = 1;
  let bracketDepth = 0;
  braceDepth = 0;
  templateBraceDepths.length = 0;
  mode = "code";
  let argStart = callOpenParen + 1;

  for (let i = callOpenParen + 1; i < handlerBody.length; i++) {
    const ch = handlerBody[i];
    const next = handlerBody[i + 1];

    if (mode === "line_comment") {
      if (ch === "\n") mode = "code";
      continue;
    }
    if (mode === "block_comment") {
      if (ch === "*" && next === "/") {
        mode = "code";
        i++;
      }
      continue;
    }
    if (mode === "single") {
      if (ch === "\\") {
        i++;
      } else if (ch === "'") {
        mode = "code";
      }
      continue;
    }
    if (mode === "double") {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        mode = "code";
      }
      continue;
    }
    if (mode === "template") {
      if (ch === "\\") {
        i++;
      } else if (ch === "$" && next === "{") {
        braceDepth++;
        templateBraceDepths.push(braceDepth);
        mode = "code";
        i++;
      } else if (ch === "`") {
        mode = "code";
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      mode = "line_comment";
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      mode = "block_comment";
      i++;
      continue;
    }
    if (ch === "'") {
      mode = "single";
      continue;
    }
    if (ch === '"') {
      mode = "double";
      continue;
    }
    if (ch === "`") {
      mode = "template";
      continue;
    }

    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        const lastArg = handlerBody.slice(argStart, i).trim();
        if (lastArg.length > 0) {
          args.push(lastArg);
        }
        return args;
      }
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]") {
      bracketDepth--;
    } else if (ch === "{") {
      braceDepth++;
    } else if (ch === "}") {
      const topTemplateDepth = templateBraceDepths[templateBraceDepths.length - 1];
      if (topTemplateDepth !== undefined && braceDepth === topTemplateDepth) {
        templateBraceDepths.pop();
        braceDepth--;
        mode = "template";
      } else {
        braceDepth--;
      }
    } else if (ch === "," && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      args.push(handlerBody.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }

  return null;
}

function craftEncryptedAnprof(
  files: readonly { name: string; content: string; sha256Override?: string }[],
  passphrase: string,
): Buffer {
  const payload = {
    magic: PROFILE_BACKUP_MAGIC,
    version: 1 as const,
    exportedAt: "2026-12-02T12:00:00.000Z",
    files: files.map((f) => {
      const raw = Buffer.from(f.content, "utf8");
      return {
        name: f.name,
        sha256: f.sha256Override ?? sha256Buf(raw),
        bytes: raw.length,
        dataBase64: raw.toString("base64"),
      };
    }),
  };
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(PROFILE_BACKUP_ENC_MAGIC, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = JSON.stringify({
    magic: PROFILE_BACKUP_ENC_MAGIC,
    version: 1 as const,
    alg: "aes-256-gcm" as const,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
  return gzipSync(Buffer.from(envelope, "utf8"), { level: 6 });
}

async function seedEncryptedProfileDir(
  dir: string,
  enc: EncryptedStore,
  noteText: string,
): Promise<void> {
  const cfg = new ConfigStore(join(dir, "config.json"));
  await cfg.load();
  await cfg.update({ brain: "standard", onboardingComplete: true });

  const store = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
  try {
    const memory = new MemoryStore(join(dir, "memory.json"), store, { encryptedStore: enc });
    await memory.load();
    await memory.save({
      kind: "fact",
      text: noteText,
      pinned: true,
      provenanceClass: "owner_direct",
    });
    store.settle();
  } finally {
    store.close();
  }
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F12: Encrypted .anprof Exports & Key-Loss Recovery", () => {
  // F12-T1-01
  it("[Tier 1][F12] exportProfileBackup with passphrase writes a gzipped AES-256-GCM archive with PROFILE_BACKUP_ENC_MAGIC and 0o600 permissions", async () => {
    const env = await makeIsolatedEnv("f12-t1-01");
    const srcDir = join(env.tmpDir, "src-profile");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });

    const storePass = "store-at-rest-pass-1";
    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: storePass });
    await seedEncryptedProfileDir(srcDir, enc, `Profile export note ${randomUUID()}`);

    const archivePath = join(env.tmpDir, "backup.anprof");
    const summary = await exportProfileBackup(srcDir, archivePath, {
      passphrase: "anprof-export-passphrase-strong-1",
    });
    expect(summary.version).toBe(1);
    expect(summary.files.some((f) => f.name === "memory.enc")).toBe(true);
    expect(summary.files.some((f) => f.name === "her.db")).toBe(true);

    await assertFileMode(archivePath, 0o600);
    const compressed = await readFile(archivePath);
    const outer = JSON.parse(gunzipSync(compressed).toString("utf8")) as Record<string, unknown>;
    expect(outer["magic"]).toBe(PROFILE_BACKUP_ENC_MAGIC);
    expect(outer["version"]).toBe(1);
    expect(outer["alg"]).toBe("aes-256-gcm");
    expect(typeof outer["salt"]).toBe("string");
    expect(typeof outer["iv"]).toBe("string");
    expect(typeof outer["tag"]).toBe("string");
    expect(typeof outer["ciphertext"]).toBe("string");
  });

  // F12-T1-02
  it("[Tier 1][F12] inspectProfileBackup verifies SHA-256 integrity and returns accurate file manifest and totalBytes", async () => {
    const env = await makeIsolatedEnv("f12-t1-02");
    const srcDir = join(env.tmpDir, "src-inspect");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });

    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "inspect-store-pass" });
    await seedEncryptedProfileDir(srcDir, enc, `Inspect manifest note ${randomUUID()}`);

    const archivePath = join(env.tmpDir, "inspect.anprof");
    const backupPass = "inspect-archive-passphrase-2";
    const exported = await exportProfileBackup(srcDir, archivePath, { passphrase: backupPass });

    const inspected = await inspectProfileBackup(archivePath, { passphrase: backupPass });
    expect(inspected.version).toBe(1);
    expect(inspected.exportedAt).toBe(exported.exportedAt);
    expect(inspected.files).toEqual(exported.files);
    expect(inspected.totalBytes).toBe(
      inspected.files.reduce((sum, entry) => sum + entry.bytes, 0),
    );
    for (const file of inspected.files) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(inspected.files.map((f) => f.name)).toEqual(
      expect.arrayContaining(["memory.enc", "her.db"]),
    );
    // Only the names she writes today: beside her sealed data, a plain config.json is not one.
    expect(inspected.files.map((f) => f.name)).not.toContain("config.json");
  });

  // F12-T1-03
  it("[Tier 1][F12] importProfileBackup atomically restores encrypted profile with pre-restore-backups snapshot and decryptable stores", async () => {
    const env = await makeIsolatedEnv("f12-t1-03");
    const srcDir = join(env.tmpDir, "src-restore");
    const dstDir = join(env.tmpDir, "dst-restore");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });
    await mkdir(dstDir, { recursive: true, mode: 0o700 });

    const storePass = "restore-store-pass-3";
    const noteText = `Restored encrypted memory ${randomUUID()}`;
    const encSrc = new EncryptedStore({ dataDir: srcDir, passphrase: storePass });
    await seedEncryptedProfileDir(srcDir, encSrc, noteText);

    const archivePath = join(env.tmpDir, "restore.anprof");
    const backupPass = "restore-archive-pass-3";
    await exportProfileBackup(srcDir, archivePath, { passphrase: backupPass });

    // Seed prior profile in dstDir to verify pre-restore-backups snapshot creation
    const prevCfg = new ConfigStore(join(dstDir, "config.json"));
    await prevCfg.load();
    await prevCfg.update({ brain: "large" });

    const result = await importProfileBackup(archivePath, dstDir, { passphrase: backupPass });
    expect(result.restoredFiles).toEqual(expect.arrayContaining(["memory.enc", "her.db"]));
    // The plain config.json beside the sealed data was not hers, so the backup does not hold it.
    expect(result.restoredFiles).not.toContain("config.json");
    expect(result.backupSnapshotDir).not.toBeNull();
    const snapshotCfgPath = join(result.backupSnapshotDir ?? "", "config.json");
    expect(existsSync(snapshotCfgPath)).toBe(true);
    const snapCfg = JSON.parse(await readFile(snapshotCfgPath, "utf8")) as { brain: string };
    expect(snapCfg.brain).toBe("large");

    await assertFileMode(join(dstDir, "memory.enc"), 0o600);
    await assertFileMode(join(dstDir, "her.db"), 0o600);

    const encDst = new EncryptedStore({ dataDir: dstDir, passphrase: storePass });
    const storeDst = new HerStore(join(dstDir, "her.db"), { encryptedStore: encDst });
    try {
      const memDst = new MemoryStore(join(dstDir, "memory.json"), storeDst, {
        encryptedStore: encDst,
      });
      await memDst.load();
      expect(memDst.all()).toHaveLength(1);
      expect(memDst.all()[0]?.text).toBe(noteText);
    } finally {
      storeDst.close();
    }
  });

  // F12-T1-04
  it("[Tier 1][F12] raw .anprof archive bytes contain zero plaintext memory text, conversation turns, or config secrets", async () => {
    const env = await makeIsolatedEnv("f12-t1-04");
    const srcDir = join(env.tmpDir, "src-secrets");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });

    const noteCanary = `ANPROF_MEM_CANARY_${randomUUID()}`;
    const apiSecret = "sk-anprof-secret-token-99999999999999";
    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "secret-scan-store-pass" });
    await seedEncryptedProfileDir(srcDir, enc, noteCanary);

    const cfg = new ConfigStore(join(srcDir, "config.json"));
    await cfg.load();
    await cfg.update({
      providers: {
        ...cfg.value.providers,
        openai: {
          ...cfg.value.providers.openai,
          apiKey: apiSecret,
        },
      },
    });

    const archivePath = join(env.tmpDir, "sealed.anprof");
    await exportProfileBackup(srcDir, archivePath, {
      passphrase: "anprof-outer-passphrase-strong-4",
    });

    const rawBytes = await readFile(archivePath);
    const outerJsonText = gunzipSync(rawBytes).toString("utf8");
    expect(rawBytes.includes(Buffer.from(noteCanary, "utf8"))).toBe(false);
    expect(rawBytes.includes(Buffer.from(apiSecret, "utf8"))).toBe(false);
    expect(outerJsonText).not.toContain(noteCanary);
    expect(outerJsonText).not.toContain(apiSecret);
    assertNoSecretsInOutput(outerJsonText, [noteCanary, apiSecret]);
  });

  // F12-T1-05
  it("[Tier 1][F12] user-facing key-loss recovery flow recovers profile after OS keyring loss and exposes passphrase-encrypted .anprof and recovery UI/IPC/CLI", async () => {
    const env = await makeIsolatedEnv("f12-t1-05");
    const srcDir = join(env.tmpDir, "keyring-src");
    const recoveredDir = join(env.tmpDir, "keyring-recovered");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });
    await mkdir(recoveredDir, { recursive: true, mode: 0o700 });

    const ringA = makeMemoryKeyring();
    const encA = new EncryptedStore({
      dataDir: srcDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ringA.keyring,
    });
    const noteText = `Recoverable keyring memory ${randomUUID()}`;
    const recoveryPass = "user-recovery-passphrase-5";

    const cfgA = new ConfigStore(join(srcDir, "config.json"));
    await cfgA.load();
    await cfgA.update({ brain: "standard", onboardingComplete: true });

    const storeA = new HerStore(join(srcDir, "her.db"), { encryptedStore: encA });
    try {
      const memA = new MemoryStore(join(srcDir, "memory.json"), storeA, { encryptedStore: encA });
      await memA.load();
      await memA.save({
        kind: "fact",
        text: noteText,
        pinned: true,
        provenanceClass: "owner_direct",
      });
      storeA.settle();

      // Legitimate pre-loss recovery preparation: re-key encrypted stores to user recovery passphrase before keyring loss
      await encA.rotateKey(recoveryPass, { store: storeA });
    } finally {
      storeA.close();
    }

    // Export passphrase-protected .anprof before keyring loss
    const recoveryArchive = join(env.tmpDir, "recovery.anprof");
    await exportProfileBackup(srcDir, recoveryArchive, { passphrase: recoveryPass });

    // Simulate OS keyring loss and restore onto clean profile with fresh keyring
    ringA.secrets.clear();
    expect(ringA.secrets.size).toBe(0);
    const ringB = makeMemoryKeyring();
    expect(ringB.secrets.size).toBe(0);
    await importProfileBackup(recoveryArchive, recoveredDir, { passphrase: recoveryPass });

    // Restored profile MUST decrypt noteText using recovery passphrase after keyring loss
    let decryptError: unknown = null;
    let recoveredTexts: string[] = [];
    const encRecovered = new EncryptedStore({
      dataDir: recoveredDir,
      passphrase: recoveryPass,
    });
    const storeRecovered = new HerStore(join(recoveredDir, "her.db"), {
      encryptedStore: encRecovered,
    });
    try {
      const memRecovered = new MemoryStore(join(recoveredDir, "memory.json"), storeRecovered, {
        encryptedStore: encRecovered,
      });
      await memRecovered.load();
      recoveredTexts = memRecovered.all().map((m) => m.text);
    } catch (err) {
      decryptError = err;
    } finally {
      storeRecovered.close();
    }
    expect(decryptError).toBeNull();
    expect(recoveredTexts).toContain(noteText);

    const [settingsIpc, settingsHtml, cliIndex] = await Promise.all([
      readFile(resolve(REPO_ROOT, "src", "main", "settingsIpc.ts"), "utf8"),
      settingsPageMarkup(REPO_ROOT),
      readFile(resolve(REPO_ROOT, "src", "cli", "index.ts"), "utf8"),
    ]);

    // Settings IPC MUST pass passphrase inside each scoped handler (export, inspect, import)
    const exportHandler = extractSettingsIpcHandlerBody(settingsIpc, "settings:export-profile");
    expect(exportHandler.length).toBeGreaterThan(0);
    const exportArgs = extractCallArgs(exportHandler, "exportProfileBackup");
    expect(exportArgs).not.toBeNull();
    expect(exportArgs?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(exportArgs?.[2] ?? "").toMatch(/\bpassphrase\b/i);

    const importHandler = extractSettingsIpcHandlerBody(settingsIpc, "settings:import-profile");
    expect(importHandler.length).toBeGreaterThan(0);
    const inspectArgs = extractCallArgs(importHandler, "inspectProfileBackup");
    if (inspectArgs !== null) {
      expect(inspectArgs.length).toBeGreaterThanOrEqual(2);
      expect(inspectArgs[1] ?? "").toMatch(/\bpassphrase\b/i);
    }
    const importArgs = extractCallArgs(importHandler, "importProfileBackup");
    expect(importArgs).not.toBeNull();
    expect(importArgs?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(importArgs?.[2] ?? "").toMatch(/\bpassphrase\b/i);

    // User-facing key/profile/passphrase recovery surface MUST exist in IPC, Settings UI control, or CLI command
    const hasRecoveryIpc =
      /ipcMain\.handle\(\s*["']settings:[^"']*(?:recover|recovery|rekey|key-loss)[^"']*["']/.test(
        settingsIpc,
      );
    const hasRecoveryUi =
      /<(?:button|input|a|label)\b[^>]*(?:id|name)=["'][^"']*(?:recover|recovery|rekey|key-loss|recovery-passphrase)[^"']*["']/i.test(
        settingsHtml,
      ) ||
      /<button\b[^>]*>[^<]*(?:recover|recovery|key[\s-]loss|lost\s+key)[^<]*<\/button>/i.test(
        settingsHtml,
      );
    const hasRecoveryCli =
      /\b(?:cmd|sub)\s*===\s*["'](?:recover|recovery|rekey)["']/.test(cliIndex) ||
      /["'][^"']*\bastra\b[^"']*\b(?:recover|recovery|rekey)\b[^"']*["']/i.test(cliIndex);
    expect(hasRecoveryIpc || hasRecoveryUi || hasRecoveryCli).toBe(true);
  });

  // F12-T2-01
  it("[Tier 2][F12] exportProfileBackup without a passphrase or with an empty passphrase rejects", async () => {
    const env = await makeIsolatedEnv("f12-t2-01");
    const srcDir = join(env.tmpDir, "src-no-pass");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });
    await writeFile(join(srcDir, "config.json"), JSON.stringify({ brain: "standard" }), {
      mode: 0o600,
    });

    await expect(
      exportProfileBackup(srcDir, join(env.tmpDir, "omitted-pass.anprof")),
    ).rejects.toThrow(/passphrase/i);

    await expect(
      exportProfileBackup(srcDir, join(env.tmpDir, "empty-pass.anprof"), { passphrase: "" }),
    ).rejects.toThrow(/passphrase/i);
  });

  // F12-T2-02
  it("[Tier 2][F12] inspectProfileBackup and importProfileBackup with wrong or missing passphrase fail closed before mutating targetDataDir or creating pre-restore-backups", async () => {
    const env = await makeIsolatedEnv("f12-t2-02");
    const srcDir = join(env.tmpDir, "src-wrong-pass");
    const targetDir = join(env.tmpDir, "target-wrong-pass");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });
    await mkdir(targetDir, { recursive: true, mode: 0o700 });

    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "src-store-pass" });
    await seedEncryptedProfileDir(srcDir, enc, "Protected profile note");

    const archivePath = join(env.tmpDir, "protected.anprof");
    await exportProfileBackup(srcDir, archivePath, { passphrase: "correct-backup-pass" });

    const sentinelPath = join(targetDir, "config.json");
    const sentinelBody = JSON.stringify({ sentinel: "untouched-v2", brain: "large" });
    await writeFile(sentinelPath, sentinelBody, { mode: 0o600 });

    await expect(
      inspectProfileBackup(archivePath, { passphrase: "wrong-backup-pass" }),
    ).rejects.toThrow();
    await expect(inspectProfileBackup(archivePath)).rejects.toThrow(/passphrase/i);
    await expect(
      importProfileBackup(archivePath, targetDir, { passphrase: "wrong-backup-pass" }),
    ).rejects.toThrow();
    await expect(importProfileBackup(archivePath, targetDir)).rejects.toThrow(/passphrase/i);

    expect(await readFile(sentinelPath, "utf8")).toBe(sentinelBody);
    expect(existsSync(join(targetDir, "pre-restore-backups"))).toBe(false);
  });

  // F12-T2-03
  it("[Tier 2][F12] tampered .anprof ciphertext, GCM auth tag, gzip payload, or inner file SHA-256 digest is rejected without modifying targetDataDir", async () => {
    const env = await makeIsolatedEnv("f12-t2-03");
    const srcDir = join(env.tmpDir, "src-tamper");
    const targetDir = join(env.tmpDir, "target-tamper");
    await mkdir(srcDir, { recursive: true, mode: 0o700 });
    await mkdir(targetDir, { recursive: true, mode: 0o700 });

    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "tamper-store-pass" });
    await seedEncryptedProfileDir(srcDir, enc, "Tamper test fact");
    const backupPass = "tamper-archive-pass";

    const archivePath = join(env.tmpDir, "valid.anprof");
    await exportProfileBackup(srcDir, archivePath, { passphrase: backupPass });

    const sentinelPath = join(targetDir, "config.json");
    await writeFile(sentinelPath, '{"keep":true}', { mode: 0o600 });

    // 1. Corrupt compressed gzip bytes
    const rawCompressed = Buffer.from(await readFile(archivePath));
    const badGzipPath = join(env.tmpDir, "bad-gzip.anprof");
    const flippedGzip = Buffer.from(rawCompressed);
    flippedGzip[flippedGzip.length - 4] = (flippedGzip[flippedGzip.length - 4] ?? 0) ^ 0xff;
    await writeFile(badGzipPath, flippedGzip);
    await expect(
      importProfileBackup(badGzipPath, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow();

    // 2. Flip GCM auth tag inside outer envelope
    const outerJson = JSON.parse(gunzipSync(rawCompressed).toString("utf8")) as {
      magic: string;
      version: number;
      alg: string;
      salt: string;
      iv: string;
      tag: string;
      ciphertext: string;
    };
    const badTagBuf = Buffer.from(outerJson.tag, "base64");
    badTagBuf[0] = (badTagBuf[0] ?? 0) ^ 0xff;
    const badTagPath = join(env.tmpDir, "bad-tag.anprof");
    await writeFile(
      badTagPath,
      gzipSync(Buffer.from(JSON.stringify({ ...outerJson, tag: badTagBuf.toString("base64") }))),
    );
    await expect(
      importProfileBackup(badTagPath, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow();

    // 3. Flip ciphertext byte inside outer envelope
    const badCtBuf = Buffer.from(outerJson.ciphertext, "base64");
    badCtBuf[0] = (badCtBuf[0] ?? 0) ^ 0x01;
    const badCtPath = join(env.tmpDir, "bad-ct.anprof");
    await writeFile(
      badCtPath,
      gzipSync(
        Buffer.from(JSON.stringify({ ...outerJson, ciphertext: badCtBuf.toString("base64") })),
      ),
    );
    await expect(
      importProfileBackup(badCtPath, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow();

    // 4. Inner file SHA-256 digest mismatch inside valid encrypted envelope
    const badDigestPath = join(env.tmpDir, "bad-digest.anprof");
    await writeFile(
      badDigestPath,
      craftEncryptedAnprof(
        [{ name: "config.json", content: '{"brain":"small"}', sha256Override: "0".repeat(64) }],
        backupPass,
      ),
    );
    await expect(
      importProfileBackup(badDigestPath, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow(/integrity/i);

    expect(await readFile(sentinelPath, "utf8")).toBe('{"keep":true}');
    expect(existsSync(join(targetDir, "pre-restore-backups"))).toBe(false);
  });

  // F12-T2-04
  it("[Tier 2][F12] Zip-Slip traversal, duplicate entries, non-allowlisted filenames, and symlinked archive or target files are rejected", async () => {
    const env = await makeIsolatedEnv("f12-t2-04");
    const targetDir = join(env.tmpDir, "zipslip-target");
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const backupPass = "zipslip-pass-strong";

    // 1. Path traversal / Zip-Slip & unsupported filenames
    for (const badName of ["../escape.json", "/etc/passwd", "sub/config.json", "evil.sh"]) {
      const badArchive = join(env.tmpDir, `bad-${badName.replace(/[^a-z0-9]/gi, "_")}.anprof`);
      await writeFile(
        badArchive,
        craftEncryptedAnprof([{ name: badName, content: "malicious" }], backupPass),
      );
      await expect(
        importProfileBackup(badArchive, targetDir, { passphrase: backupPass }),
      ).rejects.toThrow(/unsafe or unsupported/i);
    }
    expect(existsSync(join(env.tmpDir, "escape.json"))).toBe(false);

    // 2. Duplicate entry rejection
    const dupArchive = join(env.tmpDir, "dup.anprof");
    await writeFile(
      dupArchive,
      craftEncryptedAnprof(
        [
          { name: "config.json", content: '{"brain":"small"}' },
          { name: "config.json", content: '{"brain":"large"}' },
        ],
        backupPass,
      ),
    );
    await expect(
      importProfileBackup(dupArchive, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow(/duplicate/i);

    // 3. Symlinked archive rejected
    const validArchive = join(env.tmpDir, "good.anprof");
    await writeFile(
      validArchive,
      craftEncryptedAnprof([{ name: "config.json", content: '{"brain":"standard"}' }], backupPass),
    );
    const symArchive = join(env.tmpDir, "sym.anprof");
    await symlink(validArchive, symArchive);
    await expect(
      importProfileBackup(symArchive, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow(/symlink/i);

    // 4. Symlinked target file inside targetDir rejected before overwrite
    const outsideTarget = join(env.tmpDir, "outside-do-not-touch.json");
    await writeFile(outsideTarget, '{"outside":true}', { mode: 0o600 });
    await symlink(outsideTarget, join(targetDir, "config.json"));
    await expect(
      importProfileBackup(validArchive, targetDir, { passphrase: backupPass }),
    ).rejects.toThrow(/symlink|unsafe restore path/i);
    expect(await readFile(outsideTarget, "utf8")).toBe('{"outside":true}');
  });

  // F12-T2-05
  it("[Tier 2][F12] wrong recovery passphrase or locked keyring on encrypted dataDir fails closed without wiping or overwriting existing ciphertext or calling setSecret", async () => {
    const env = await makeIsolatedEnv("f12-t2-05");
    const ringA = makeMemoryKeyring();
    const encA = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ringA.keyring,
    });
    const noteText = `Unwiped recovery note ${randomUUID()}`;
    await seedEncryptedProfileDir(env.dataDir, encA, noteText);

    const embedder = makeStubEmbedder();
    const arcJsonl = join(env.dataDir, "conversations.jsonl");
    const arcA = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encA,
    });
    await arcA.load();
    await arcA.add({
      at: "2026-12-02T12:15:00.000Z",
      said: "Owner recovery turn prompt",
      reply: "Owner recovery turn preserved",
      outside: false,
    });

    const memEncPath = join(env.dataDir, "memory.enc");
    const convEncPath = join(env.dataDir, "conversations.enc");
    const dbPath = join(env.dataDir, "her.db");
    const preMemHash = sha256Buf(await readFile(memEncPath));
    const preConvHash = sha256Buf(await readFile(convEncPath));
    const preDbHash = sha256Buf(await readFile(dbPath));

    // 1. Locked/lost OS keyring attempt must fail closed and never call setSecret
    const lockedRing = makeMemoryKeyring();
    const encLocked = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: lockedRing.keyring,
    });
    await expect(encLocked.readEncrypted("memory.enc")).rejects.toThrow();
    const memLocked = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: encLocked,
    });
    await expect(memLocked.load()).rejects.toThrow();
    const arcLocked = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encLocked,
    });
    await expect(arcLocked.load()).rejects.toThrow();
    expect(lockedRing.getSetCalls()).toBe(0);

    // 2. Wrong recovery passphrase attempt must fail closed
    const wrongRecoveryEnc = new EncryptedStore({
      dataDir: env.dataDir,
      passphrase: "wrong-recovery-passphrase-attempt",
    });
    await expect(wrongRecoveryEnc.readEncrypted("memory.enc")).rejects.toThrow();
    const wrongMem = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: wrongRecoveryEnc,
    });
    await expect(wrongMem.load()).rejects.toThrow();
    const wrongArc = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: wrongRecoveryEnc,
    });
    await expect(wrongArc.load()).rejects.toThrow();

    // Existing ciphertext files on disk must be byte-for-byte untouched
    expect(sha256Buf(await readFile(memEncPath))).toBe(preMemHash);
    expect(sha256Buf(await readFile(convEncPath))).toBe(preConvHash);
    expect(sha256Buf(await readFile(dbPath))).toBe(preDbHash);

    // Original owner keyring must still decrypt both stores intact
    const memOwner = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: encA,
    });
    await memOwner.load();
    expect(memOwner.all().some((m) => m.text === noteText)).toBe(true);
    const arcOwner = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encA,
    });
    await arcOwner.load();
    expect(arcOwner.latest(5).some((t) => t.reply === "Owner recovery turn preserved")).toBe(true);
  });
});
