import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 93,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: { showItemInFolder: vi.fn() },
  };
});

import { runImportCli } from "../scripts/import-agent.ts";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ImportedSkillRecord, skillTextDigest } from "../src/core/importedSkillRecord.ts";
import { runAgentMigration } from "../src/core/migrationImport.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";

/**
 * Every import records each skill, sealed, in her record of imported skills before it writes
 * any file of it, or is refused whole: through her daemon (already shown elsewhere), through
 * `astra import --target <folder>`, through the settings window when it has no daemon to hand
 * the import to, and through the developer script. Otherwise a skill imported that way whose
 * note is lost would load as the user's own.
 */

const RECORD = "skill-provenance.enc";
const NOTE = ".astra-import-meta.json";
const PASSPHRASE = "import-recorded-first-pass";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

beforeEach(() => {
  invokeHandlers.clear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (daemons.length > 0) await daemons.pop()?.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  skills: string;
  /** A folder named with `--target`: not her own. */
  elsewhere: string;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-import-recorded-"));
  tempDirs.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  setEnv("HOME", home);
  const workspace = join(root, "Documents", "Astra-Navi");
  const dataDir = join(root, "data");
  setEnv("ASTRA_NAVI_DATA_DIR", dataDir);
  setEnv("ASTRA_NAVI_WORKSPACE", workspace);
  return {
    root,
    dataDir,
    workspace,
    skills: join(workspace, ".agents", "skills"),
    elsewhere: join(root, "elsewhere"),
  };
}

function newDaemon(rig: Rig, passphrase = PASSPHRASE): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
  daemons.push(daemon);
  return daemon;
}

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  await daemon.start();
  return daemon;
}

async function stop(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

function skillText(name: string): string {
  return `---\nname: ${name}\ndescription: Imported ${name}\n---\nImported ${name} in the body.\n`;
}

async function otherAssistant(rig: Rig, name: string): Promise<string> {
  const source = join(rig.root, "openclaw");
  await mkdir(join(source, "skills", name), { recursive: true });
  await writeFile(join(source, "skills", name, "SKILL.md"), skillText(name));
  return source;
}

/** For each write of the record naming `folder`: whether the skill's folder existed then. */
function watchRecordWrites(folder: string, skillsDir: string): boolean[] {
  const seen: boolean[] = [];
  const write = EncryptedStore.prototype.writeEncrypted;
  vi.spyOn(EncryptedStore.prototype, "writeEncrypted").mockImplementation(function (
    this: EncryptedStore,
    name: string,
    plaintext: Buffer | string,
  ) {
    if (name === RECORD && plaintext.toString().includes(folder)) {
      seen.push(existsSync(join(skillsDir, folder)));
    }
    return write.call(this, name, plaintext);
  });
  return seen;
}

async function recorded(rig: Rig, folder: string): Promise<boolean> {
  const record = await ImportedSkillRecord.open(
    new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE }),
  );
  return !record.damaged && record.isImported(folder, skillTextDigest("not its text"));
}

async function trustOf(daemon: AstraDaemon): Promise<Record<string, boolean>> {
  const seen: Record<string, boolean> = {};
  for (const skill of await daemon.listSkills()) seen[skill.name] = !skill.untrusted;
  return seen;
}

async function cli(
  rig: Rig,
  args: string[],
  passphrase = PASSPHRASE,
): Promise<{ code: number; stderr: string }> {
  let stderr = "";
  const code = await runCli(args, {
    stdout: { write: () => undefined },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    createDaemon: () => newDaemon(rig, passphrase),
  });
  return { code, stderr };
}

async function filesUnder(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, { recursive: true })).map(String).sort();
}

describe("astra import --target <folder>", () => {
  it("records each skill, through her daemon, before any file of it is written", async () => {
    const rig = await makeRig();
    await stop(await boot(rig));
    const source = await otherAssistant(rig, "cli-target");
    const targetSkills = join(rig.elsewhere, ".agents", "skills");
    const seen = watchRecordWrites("cli-target", targetSkills);

    const run = await cli(rig, [
      "import",
      "--from",
      "openclaw",
      "--source",
      source,
      "--target",
      rig.elsewhere,
      "--standalone",
    ]);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(existsSync(join(targetSkills, "cli-target", "SKILL.md"))).toBe(true);
    expect(seen).toEqual([false]);
    vi.restoreAllMocks();
    expect(await recorded(rig, "cli-target")).toBe(true);

    // Moved into her folder later without its note: still imported.
    await cp(join(targetSkills, "cli-target"), join(rig.skills, "cli-target"), {
      recursive: true,
    });
    await rm(join(rig.skills, "cli-target", NOTE));
    expect(await trustOf(await boot(rig))).toEqual({ "cli-target": false });
  }, 120_000);

  it("is refused whole, writing nothing, when her data is locked or the record does not open", async () => {
    const rig = await makeRig();
    await stop(await boot(rig));
    const source = await otherAssistant(rig, "cli-refused");
    const args = [
      "import",
      "--from",
      "openclaw",
      "--source",
      source,
      "--target",
      rig.elsewhere,
      "--standalone",
    ];

    // Locked: the wrong passphrase.
    const locked = await cli(rig, args, "not-the-passphrase");
    expect(locked.code).toBe(1);
    expect(await filesUnder(rig.elsewhere)).toEqual([]);

    // Unlocked, but what is sealed under the record's name is not a record: it does not open.
    await new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE }).writeEncrypted(
      RECORD,
      "not a record",
    );
    const unopened = await cli(rig, args);
    expect(unopened.code).toBe(1);
    expect(unopened.stderr).toMatch(/nothing was imported/i);
    // Not even the folder it names.
    expect(existsSync(rig.elsewhere)).toBe(false);
  }, 120_000);

  it("her daemon's skills.recordImported takes only plain folder names and digests", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const rpc = daemon.getRegisteredRpcHandler("skills.recordImported");
    if (!rpc) throw new Error("skills.recordImported is not registered");
    const call = (skills: unknown): Promise<unknown> =>
      Promise.resolve(rpc({ skills }, { emitEvent: () => undefined }));
    for (const bad of [
      [{ folder: "../outside", sha256: null }],
      [{ folder: "a/b", sha256: null }],
      [{ folder: "ok", sha256: "not-hex" }],
      "not a list",
    ]) {
      await expect(call(bad)).rejects.toThrow();
    }
    await call([{ folder: "by-rpc", sha256: "a".repeat(64) }]);
    await stop(daemon);
    expect(await recorded(rig, "by-rpc")).toBe(true);
  }, 120_000);
});

function settingsController(
  config: ConfigStore,
  enc: EncryptedStore | null,
): ReturnType<typeof createSettingsController> {
  return createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => null,
    memoryStore: () => null,
    archive: () => null,
    traces: new TraceKeeper(10),
    noticeWatch: () => null,
    initiative: () => null,
    reach: () => null,
    searchBudget: () => null,
    designedVoices: () => [],
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    chooseLanguage: () => undefined,
    chooseVoice: () => undefined,
    setHandsOff: async () => undefined,
    forgetConversations: async () => undefined,
    showLearned: async () => undefined,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
    encryptedStore: () => enc,
  });
}

async function applyInSettings(
  rig: Rig,
  enc: EncryptedStore | null,
  source: string,
): Promise<{ ok: boolean; error?: string }> {
  await mkdir(rig.dataDir, { recursive: true });
  const controller = settingsController(new ConfigStore(join(rig.dataDir, "config.json")), enc);
  controller.openSettings();
  controller.registerSettingsIpc();
  const apply = invokeHandlers.get("settings:apply-migration");
  if (!apply) throw new Error("expected the settings apply handler");
  return (await apply({ sender: mockWebContents }, { from: "openclaw", sourceDir: source })) as {
    ok: boolean;
    error?: string;
  };
}

describe("the settings window's own import (no daemon to hand it to)", () => {
  it("records each skill before any file of it is written", async () => {
    const rig = await makeRig();
    await stop(await boot(rig));
    const source = await otherAssistant(rig, "settings-import");
    const seen = watchRecordWrites("settings-import", rig.skills);
    const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE });
    enc.verifyKeyAccess();

    const result = await applyInSettings(rig, enc, source);
    expect(result).toMatchObject({ ok: true });
    expect(existsSync(join(rig.skills, "settings-import", "SKILL.md"))).toBe(true);
    expect(seen).toEqual([false]);
    vi.restoreAllMocks();
    expect(await recorded(rig, "settings-import")).toBe(true);
  }, 120_000);

  it("is refused whole, writing nothing, while her data is locked", async () => {
    const rig = await makeRig();
    const source = await otherAssistant(rig, "settings-locked");
    const result = await applyInSettings(rig, null, source);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/nothing was imported/i);
    expect(await filesUnder(rig.workspace)).toEqual([]);
  }, 120_000);

  it("is refused whole, writing nothing, when her record is gone (only her start can tell lost from never made)", async () => {
    const rig = await makeRig();
    await stop(await boot(rig));
    // Kept, then lost: written here, it would hold only this import and hide the loss.
    await rm(join(rig.dataDir, RECORD));
    const before = await filesUnder(rig.workspace);
    const source = await otherAssistant(rig, "settings-lost");
    const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE });
    enc.verifyKeyAccess();

    const result = await applyInSettings(rig, enc, source);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/nothing was imported/i);
    expect(await filesUnder(rig.workspace)).toEqual(before);
    expect(existsSync(join(rig.dataDir, RECORD))).toBe(false);
  }, 120_000);
});

describe("imports with nothing to record their skills with", () => {
  it("are refused before anything is written, the developer script included", async () => {
    const rig = await makeRig();
    const source = await otherAssistant(rig, "unrecorded");

    await expect(
      runAgentMigration({ from: "openclaw", sourceDir: source, targetDir: rig.elsewhere }),
    ).rejects.toMatchObject({ code: "IMPORT_NOT_RECORDED" });
    expect(existsSync(rig.elsewhere)).toBe(false);

    const err: string[] = [];
    const code = await runImportCli(
      ["import", "--from", "openclaw", "--source", source, "--target", rig.elsewhere],
      { stdout: () => undefined, stderr: (line) => err.push(line) },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("astra import");
    expect(existsSync(rig.elsewhere)).toBe(false);
  }, 120_000);
});
