import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The imported character model is packed with a key made from a secret kept sealed in
 * `model-key.enc`. When that secret is missing the model cannot be opened: the app has to
 * say so (import it again), not quietly show the default model in its place. And when two
 * of her programs make the secret at the same moment, both must end up with the one on
 * disk, or a model packed with the other would never open again.
 *
 * Electron is replaced by a recorder of the error boxes the app shows.
 */

const electronFake = vi.hoisted(() => ({ errors: [] as string[] }));

vi.mock("electron", () => ({
  dialog: {
    showErrorBox: (title: string, message: string) => {
      electronFake.errors.push(`${title}: ${message}`);
    },
    showMessageBox: vi.fn(),
    showOpenDialog: vi.fn(),
  },
  net: { fetch: vi.fn() },
  protocol: { handle: vi.fn() },
}));

import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { openModelBundle, packModel } from "../src/core/modelBundle.ts";
import { SEALED_MODEL_KEY_FILE, sealedModelKeyMaterial } from "../src/core/modelKey.ts";
import { createModelFiles } from "../src/main/modelFiles.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const dirs: string[] = [];

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  electronFake.errors.length = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

interface Rig {
  dataDir: string;
  store: EncryptedStore;
  keyring: KeyringSecretBackend;
  imported: string;
  defaultModel: string;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-model-key-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // The app finds the model's files through her data folder.
  process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
  await mkdir(join(root, "imported"));
  await mkdir(join(root, "default"));
  const imported = join(root, "imported", "Imported.pmx");
  const defaultModel = join(root, "default", "Default.pmx");
  await writeFile(imported, "Not a model: the one the user imported.");
  await writeFile(defaultModel, "Not a model: the one that ships with the app.");
  const keyring = memoryKeyring();
  const store = new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
  store.verifyKeyAccess();
  return { dataDir, store, keyring, imported, defaultModel };
}

function modelFilesFor(rig: Rig): ReturnType<typeof createModelFiles> {
  return createModelFiles({
    scheme: "astranavi",
    appOrigin: "astranavi://app",
    rendererDir: join(rig.dataDir, "no-renderer"),
    sendToWindow: () => undefined,
    appState: () => ({}) as never,
    defaultModelPath: rig.defaultModel,
    encryptedStore: () => rig.store,
  });
}

describe("the imported model's key", () => {
  it("a model whose key is missing is reported, not replaced by the default model", async () => {
    const rig = await makeRig();
    const files = modelFilesFor(rig);
    const imported = await files.importModelFile(rig.imported);
    expect(imported.ok).toBe(true);
    expect(files.bundle()?.entry).toBe("Imported.pmx");
    const bundle = join(rig.dataDir, "model.astranavi");
    const bundleBytes = readFileSync(bundle);

    // The sealed secret is gone (removed by hand, or lost with a folder set aside).
    await rm(join(rig.dataDir, SEALED_MODEL_KEY_FILE));
    await files.loadModelBundle();

    expect(electronFake.errors.join("\n")).toMatch(/key is missing.*import it again/i);
    expect(files.bundle()?.entry ?? null).not.toBe("Default.pmx");
    expect(files.bundle()).toBeNull();
    // The bundle is left as it is: only importing again replaces it.
    expect(readFileSync(bundle).equals(bundleBytes)).toBe(true);
    expect(existsSync(join(rig.dataDir, SEALED_MODEL_KEY_FILE))).toBe(false);

    // Importing again makes a new key and replaces the bundle, as the message says.
    expect((await files.importModelFile(rig.imported)).ok).toBe(true);
    expect(files.bundle()?.entry).toBe("Imported.pmx");
  }, 60_000);

  it("with no model ever imported, the default model is shown and nothing is reported", async () => {
    const rig = await makeRig();
    const files = modelFilesFor(rig);
    await files.loadModelBundle();
    expect(electronFake.errors).toEqual([]);
    expect(files.bundle()?.entry).toBe("Default.pmx");
  }, 60_000);

  it("two programs making the secret at once both end up with the one on disk", async () => {
    const rig = await makeRig();
    // The app and the CLI (or the background service), each with its own store.
    const other = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const legacy = join(rig.dataDir, "model.key");
    const [mine, theirs] = await Promise.all([
      sealedModelKeyMaterial(rig.store, legacy, true),
      sealedModelKeyMaterial(other, legacy, true),
    ]);
    if (!mine || !theirs) throw new Error("No key material was made.");
    expect(mine.equals(theirs)).toBe(true);
    const onDisk = await sealedModelKeyMaterial(rig.store, legacy, false);
    expect(onDisk?.equals(mine)).toBe(true);

    // So a model packed by either opens for both.
    const packed = join(rig.dataDir, "model.astranavi");
    await packModel(rig.imported, packed, theirs);
    expect((await openModelBundle(packed, mine))?.entry).toBe("Imported.pmx");
  }, 60_000);
});
