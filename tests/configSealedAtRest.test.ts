import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/core/config.ts";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { rewriteArchive } from "./helpers/anprofArchive.ts";

/**
 * Her settings are sealed whole: after a start nothing under the data folder says how she
 * addresses the owner, what she is called, where the calendars are, which machines, MCP
 * servers, vault folders and LAN peers are set up, what a held persona said, where SearXNG
 * is, or what a plugin was connected with. Each test runs a real `AstraDaemon` on a temporary
 * data folder and then searches every byte under it.
 */

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "config-sealed-at-rest-passphrase";

const CANARY = {
  userAddress: "CanaryAddressSkipperVole",
  displayName: "CanaryNameHoneyBadger",
  calendarName: "CanaryCalendarPangolin",
  calendarPath: "/home/someone/calendars/CanaryCalendarPathTapir.ics",
  icalUrl: "https://127.0.0.1:9/private/CanaryIcalFeedGecko.ics",
  fleetName: "CanaryFleetBoxLoris",
  // A loopback address no test uses elsewhere: a canary that could never leave the machine.
  fleetHost: "127.83.71.52",
  fleetUser: "canaryfleetuserquoll",
  mcpCommand: "/opt/CanaryMcpCommandSerow/bin/server",
  mcpArg: "--vault=CanaryMcpArgTakin",
  mcpUrl: "http://127.0.0.1:9/CanaryMcpUrlDhole/mcp",
  mcpHeader: "Bearer CanaryMcpHeaderCivet",
  vaultRoot: "/home/someone/notes/CanaryVaultRootNumbat",
  peerLabel: "CanaryPeerLabelKinkajou",
  peerEndpoint: "http://127.0.0.1:9/CanaryPeerEndpointSaiga",
  personaName: "CanaryPersonaNameAyeAye",
  personaBio: "CanaryPersonaBioFossa was written in a SOUL.md",
  searxng: "http://127.0.0.1:9/CanarySearxngOkapi",
  pluginUrl: "http://127.0.0.1:9/CanaryPluginUrlTarsier",
  pluginToken: "CanaryPluginTokenBinturong0123456789",
  pluginList: "CanaryPluginListEntryZorilla",
  pluginDestination: "127.0.0.1:8123",
  brave: "CanaryBraveKeyMarkhor0123456789",
} as const;

const NEEDLES = Object.entries(CANARY)
  // A loopback host:port says nothing about the owner.
  .filter(([name]) => name !== "pluginDestination")
  .map(([, value]) => value);

type ConfigPatch = Partial<Config>;

function canaryPatch(current: Config): ConfigPatch {
  return {
    character: {
      ...current.character,
      userAddress: CANARY.userAddress,
      displayName: CANARY.displayName,
      source: "custom",
      wakeAliasMigrated: true,
    },
    agenda: {
      ...current.agenda,
      calendars: [
        { name: CANARY.calendarName, source: CANARY.calendarPath },
        { name: "Feed", source: CANARY.icalUrl },
      ],
    },
    fleet: {
      machines: [
        {
          id: "0123456789abcdef",
          name: CANARY.fleetName,
          host: CANARY.fleetHost,
          port: 22,
          user: CANARY.fleetUser,
          lookWithoutAsking: false,
        },
      ],
    },
    mcp: {
      servers: [
        {
          id: "canary-local",
          transport: "stdio",
          enabled: false,
          command: CANARY.mcpCommand,
          args: [CANARY.mcpArg],
          readOnlyAutoAllow: false,
        },
        {
          id: "canary-remote",
          transport: "http",
          enabled: false,
          url: CANARY.mcpUrl,
          headers: { Authorization: CANARY.mcpHeader },
          requireOAuth: false,
          readOnlyAutoAllow: false,
        },
      ],
    },
    wave2: {
      ...current.wave2,
      vaultRoots: [CANARY.vaultRoot],
      lanPeers: [
        {
          id: "canary-peer",
          label: CANARY.peerLabel,
          endpoint: CANARY.peerEndpoint,
          publicKeyPem: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----",
          pairedAt: "2026-12-04T10:00:00.000Z",
        },
      ],
      pluginConnections: {
        "home-assistant-mqtt": {
          destinations: [CANARY.pluginDestination],
          settings: {
            url: CANARY.pluginUrl,
            token: CANARY.pluginToken,
            rooms: [CANARY.pluginList],
            retries: 3,
          },
        },
      },
    },
    importedPersona: {
      from: "openclaw",
      importedAt: "2026-12-04T10:00:00.000Z",
      sourceName: "SOUL.md",
      displayName: CANARY.personaName,
      greetingStyle: "",
      traits: [],
      speakInThirdPerson: false,
      bio: CANARY.personaBio,
    },
    search: { ...current.search, searxngUrl: CANARY.searxng, braveApiKey: CANARY.brave },
  };
}

/** What `canaryPatch` set, as it must read back after any restart, restore or key change. */
function expectCanarySettings(config: Config): void {
  expect(config.character.userAddress).toBe(CANARY.userAddress);
  expect(config.character.displayName).toBe(CANARY.displayName);
  expect(config.agenda.calendars).toEqual([
    { name: CANARY.calendarName, source: CANARY.calendarPath },
    { name: "Feed", source: CANARY.icalUrl },
  ]);
  expect(config.fleet.machines.map((m) => [m.name, m.host, m.user])).toEqual([
    [CANARY.fleetName, CANARY.fleetHost, CANARY.fleetUser],
  ]);
  expect(config.mcp.servers.map((s) => [s.id, s.command ?? s.url])).toEqual([
    ["canary-local", CANARY.mcpCommand],
    ["canary-remote", CANARY.mcpUrl],
  ]);
  expect(config.mcp.servers[0]?.args).toEqual([CANARY.mcpArg]);
  expect(config.mcp.servers[1]?.headers).toEqual({ Authorization: CANARY.mcpHeader });
  expect(config.wave2.vaultRoots).toEqual([CANARY.vaultRoot]);
  expect(config.wave2.lanPeers.map((p) => [p.label, p.endpoint])).toEqual([
    [CANARY.peerLabel, CANARY.peerEndpoint],
  ]);
  expect(config.wave2.pluginConnections["home-assistant-mqtt"]).toEqual({
    destinations: [CANARY.pluginDestination],
    settings: {
      url: CANARY.pluginUrl,
      token: CANARY.pluginToken,
      rooms: [CANARY.pluginList],
      retries: 3,
    },
  });
  expect(config.importedPersona?.displayName).toBe(CANARY.personaName);
  expect(config.importedPersona?.bio).toBe(CANARY.personaBio);
  expect(config.search.searxngUrl).toBe(CANARY.searxng);
  expect(config.search.braveApiKey).toBe(CANARY.brave);
}

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
/** Everything the daemons of one test printed through `console`. */
const printed: string[] = [];

beforeEach(() => {
  printed.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      printed.push(format(...args));
    });
  }
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  // No start, take-in, rejection, restore or key change may print a setting's value: every
  // value these tests set is a canary (the lower-case ids, such as "canary-peer", are not).
  expect(
    printed.filter(
      (line) => /Canary[A-Z]/.test(line) || NEEDLES.some((value) => line.includes(value)),
    ),
  ).toEqual([]);
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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

type Unlock = { passphrase: string } | { keyring: KeyringSecretBackend };

function makeDaemon(dataDir: string, unlock: Unlock): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(dataDir, "..", "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...("passphrase" in unlock
      ? { encryptionPassphrase: unlock.passphrase }
      : { keyring: unlock.keyring, secretBackend: PROBE }),
  });
  daemons.push(daemon);
  return daemon;
}

async function boot(dataDir: string, unlock: Unlock): Promise<AstraDaemon> {
  const daemon = makeDaemon(dataDir, unlock);
  await daemon.start();
  return daemon;
}

function storeFor(dataDir: string, unlock: Unlock): EncryptedStore {
  return new EncryptedStore(
    "passphrase" in unlock
      ? { dataDir, passphrase: unlock.passphrase }
      : { dataDir, keyring: unlock.keyring, secretBackend: PROBE },
  );
}

/**
 * Notes the `config.json` now in `dataDir` as hers, as the first start after an older version
 * that sealed nothing notes the plain files it left (`sealedSince.ts`): only such a file is
 * ever taken in. (The tests here start a daemon first, to make her key.)
 */
async function asLeftByAnOlderVersion(dataDir: string, unlock: Unlock): Promise<void> {
  const bytes = await readFile(join(dataDir, "config.json"));
  noteRestoredPlainFiles(storeFor(dataDir, unlock), [{ name: "config.json", bytes }]);
}

/** A data folder a daemon has run on with every canary set, stopped again. */
async function seededDataDir(prefix: string, unlock: Unlock): Promise<string> {
  const dataDir = join(await makeTempDir(prefix), "data");
  const daemon = await boot(dataDir, unlock);
  const config = daemon.getConfigStore();
  await config.update(canaryPatch(config.value));
  await daemon.stop();
  return dataDir;
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/** Every canary found anywhere under `dir`, as "file: canary". */
function findCanaries(dir: string, values: readonly string[] = NEEDLES): string[] {
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    const buf = readFileSync(file);
    for (const value of values) {
      const escaped = JSON.stringify(value).slice(1, -1);
      if (
        buf.includes(Buffer.from(value, "utf8")) ||
        buf.includes(Buffer.from(value, "utf16le")) ||
        buf.includes(Buffer.from(escaped, "utf8"))
      ) {
        hits.push(`${file.slice(dir.length + 1)}: ${value}`);
      }
    }
  }
  return hits;
}

/** Each file's bytes by its path under `dir`, to show that nothing was written. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(dir).map((file) => [file.slice(dir.length + 1), readFileSync(file).toString("hex")]),
  );
}

describe("her settings are sealed whole, with nothing readable under the data folder", () => {
  it("keeps every personal setting and a plugin's token across a restart with no readable copy on disk", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const dataDir = await seededDataDir("astra-config-sealed-", unlock);

    // (b) Stopped: no file under the data folder holds any of them, and there is no config.json.
    expect(findCanaries(dataDir)).toEqual([]);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    expect(existsSync(join(dataDir, "config.enc"))).toBe(true);
    expect(existsSync(join(dataDir, "config-secrets.enc"))).toBe(false);

    // (a) Started again, they are what she runs on.
    const again = await boot(dataDir, unlock);
    expectCanarySettings(again.getConfigStore().value);
    // Running: still nothing readable, and a later change is sealed too.
    await again.getConfigStore().update({ handsOff: true });
    expect(findCanaries(dataDir)).toEqual([]);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    await again.stop();

    const third = await boot(dataDir, unlock);
    expect(third.getConfigStore().value.handsOff).toBe(true);
    expectCanarySettings(third.getConfigStore().value);
  }, 60_000);

  it("leaves a config.json dropped once her settings are sealed where it is, unread, and names it", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const dataDir = await seededDataDir("astra-config-dropped-", unlock);
    const dropped = "CanaryDroppedAnthropicKeyCoati0123";
    // What it would do: send her words to a cloud model with a key someone else chose.
    const droppedText = JSON.stringify({
      providers: { anthropic: { enabled: true, apiKey: dropped } },
      character: { userAddress: "CanaryDroppedAddressGenet" },
      search: { braveApiKey: null },
    });
    await writeFile(join(dataDir, "config.json"), droppedText);

    const daemon = await boot(dataDir, unlock);
    const config = daemon.getConfigStore().value;
    expect(config.providers.anthropic.enabled).toBe(false);
    expect(config.providers.anthropic.apiKey).not.toBe(dropped);
    expectCanarySettings(config);
    expect(daemon.getLegacyLeftBehind()).toContainEqual({
      path: "config.json",
      why: "not-recognised",
    });
    await daemon.stop();
    expect(await readFile(join(dataDir, "config.json"), "utf8")).toBe(droppedText);
    // Nothing of it went into what she keeps sealed, and her own settings are still unreadable.
    expect(findCanaries(dataDir, NEEDLES)).toEqual([]);
    expect(storeFor(dataDir, unlock).readEncryptedSync("config.enc").toString()).not.toContain(
      dropped,
    );
    // Her settings are changed in Settings or with `astra config set` instead.
    const again = await boot(dataDir, unlock);
    expect(again.getConfigStore().value.providers.anthropic.apiKey).not.toBe(dropped);
  }, 60_000);

  it("keeps an older version's config.json that is not valid sealed aside, removes the readable file, and changes no setting", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const dataDir = await seededDataDir("astra-config-rejected-", unlock);
    const bad = JSON.stringify({
      character: { userAddress: "CanaryRejectedAddressTenrec" },
      contextSize: "CanaryRejectedNotANumberDrill",
    });
    await writeFile(join(dataDir, "config.json"), bad);
    await asLeftByAnOlderVersion(dataDir, unlock);
    const notJson = '{ "character": { "userAddress": "CanaryRejectedTornFileServal" ';

    const daemon = await boot(dataDir, unlock);
    // The rule for a bad file is unchanged: it is not used. Nothing of it was merged.
    expectCanarySettings(daemon.getConfigStore().value);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    // It was not thrown away: it is kept sealed, with why, for `astra config rejected`.
    const kept = await daemon.rejectedConfig({ showText: true });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.text).toBe(bad);
    expect(kept[0]?.why).toMatch(/contextSize/);
    expect(existsSync(join(dataDir, "config-rejected.enc"))).toBe(true);
    await daemon.stop();

    // A second bad file (not JSON at all) is kept beside the first.
    await writeFile(join(dataDir, "config.json"), notJson);
    await asLeftByAnOlderVersion(dataDir, unlock);
    const again = await boot(dataDir, unlock);
    expectCanarySettings(again.getConfigStore().value);
    expect((await again.rejectedConfig({ showText: true })).map((r) => r.text)).toEqual([
      bad,
      notJson,
    ]);
    // Asked for without the text, it gives none of it: not in the reason either.
    expect(JSON.stringify(await again.rejectedConfig())).not.toMatch(/Canary/);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    expect(
      findCanaries(dataDir, [
        ...NEEDLES,
        "CanaryRejectedAddressTenrec",
        "CanaryRejectedNotANumberDrill",
        "CanaryRejectedTornFileServal",
      ]),
    ).toEqual([]);
  }, 60_000);

  it("moves an older version's config.json and config-secrets.enc into the sealed settings once, losing nothing", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const root = await makeTempDir("astra-config-migrate-");
    const dataDir = join(root, "data");
    // A start makes the key; then the two files are written as the older version left them:
    // config.json with its tokens blanked, and the tokens sealed apart by their paths.
    await (await boot(dataDir, unlock)).stop();
    await rm(join(dataDir, "config.enc"), { force: true });
    const full = {
      ...canaryPatch((await boot(join(root, "scratch"), unlock)).getConfigStore().value),
      firstMetAt: "2026-01-02T03:04:05.000Z",
      offline: { autoDetect: true },
    } as Record<string, unknown>;
    const legacy = structuredClone(full) as {
      search: { braveApiKey: string | null };
      mcp: { servers: { headers?: Record<string, string> }[] };
      wave2: { pluginConnections: Record<string, { settings: Record<string, unknown> }> };
    };
    legacy.search.braveApiKey = null;
    if (legacy.mcp.servers[1]?.headers) legacy.mcp.servers[1].headers["Authorization"] = "";
    const plugin = legacy.wave2.pluginConnections["home-assistant-mqtt"];
    if (plugin) {
      plugin.settings["url"] = "";
      plugin.settings["token"] = "";
    }
    await writeFile(join(dataDir, "config.json"), JSON.stringify(legacy, null, 2));
    await asLeftByAnOlderVersion(dataDir, unlock);
    storeFor(dataDir, unlock).writeEncryptedSync(
      "config-secrets.enc",
      JSON.stringify({
        version: 1,
        values: {
          "search.braveApiKey": CANARY.brave,
          "mcp.servers.@canary-remote.headers.Authorization": CANARY.mcpHeader,
          "wave2.pluginConnections.home-assistant-mqtt.settings.url": CANARY.pluginUrl,
          "wave2.pluginConnections.home-assistant-mqtt.settings.token": CANARY.pluginToken,
        },
      }),
    );
    // The older layout did leave these readable: the test would be empty otherwise.
    expect(findCanaries(dataDir)).not.toEqual([]);

    const daemon = await boot(dataDir, unlock);
    const config = daemon.getConfigStore().value;
    expectCanarySettings(config);
    expect(config.firstMetAt).toBe("2026-01-02T03:04:05.000Z");
    // The one-time changes an older file gets on load still happen.
    expect(config.offline.autoDetect).toBe(false);
    expect(config.offline.autoDetectDefaultOff).toBe(true);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    expect(existsSync(join(dataDir, "config-secrets.enc"))).toBe(false);
    expect(existsSync(join(dataDir, "config.enc"))).toBe(true);
    expect(findCanaries(dataDir)).toEqual([]);
    await daemon.stop();

    const sealedOnce = await readFile(join(dataDir, "config.enc"));
    const again = await boot(dataDir, unlock);
    expectCanarySettings(again.getConfigStore().value);
    await again.stop();
    // Nothing is migrated a second time: the sealed settings were not rewritten.
    expect((await readFile(join(dataDir, "config.enc"))).equals(sealedOnce)).toBe(true);
  }, 90_000);

  it("runs on built-in defaults when her data is locked, refuses changes, and writes nothing", async () => {
    const dataDir = await seededDataDir("astra-config-locked-", { passphrase: PASSPHRASE });
    // A config.json dropped while locked is not read then, nor once she is unlocked.
    const waiting = JSON.stringify({ character: { displayName: "CanaryLockedDropQuokka" } });
    await writeFile(join(dataDir, "config.json"), waiting);
    const before = snapshot(dataDir);

    const locked = makeDaemon(dataDir, { passphrase: "not-the-passphrase" });
    await expect(locked.start()).rejects.toThrow(KeyUnavailableError);
    const config = locked.getConfigStore();
    // Built-in defaults: nothing of the owner's is shown, and nothing is taken from the file.
    expect(config.value.character.userAddress).toBe("Captain");
    expect(config.value.character.displayName).toBe("");
    expect(config.value.fleet.machines).toEqual([]);
    expect(config.value.search.searxngUrl).toBeNull();
    expect(config.value.handsOff).toBe(false);
    // Settings opened from the locked window cannot save: defaults never replace what is sealed.
    await expect(config.update({ handsOff: true })).rejects.toThrow(/locked/i);
    await expect(
      config.update({ search: { ...config.value.search, braveApiKey: "CanaryTypedWhileLocked" } }),
    ).rejects.toThrow(/locked/i);
    expect(config.value.handsOff).toBe(false);
    await locked.stop();
    expect(snapshot(dataDir)).toEqual(before);

    // Unlocked again, everything is there, and the dropped file is left as it is, named.
    const again = await boot(dataDir, { passphrase: PASSPHRASE });
    expect(again.getConfigStore().value.character.displayName).toBe(CANARY.displayName);
    expect(again.getConfigStore().value.character.userAddress).toBe(CANARY.userAddress);
    expect(again.getConfigStore().value.search.braveApiKey).toBe(CANARY.brave);
    expect(again.getLegacyLeftBehind()).toContainEqual({
      path: "config.json",
      why: "not-recognised",
    });
    expect(await readFile(join(dataDir, "config.json"), "utf8")).toBe(waiting);
  }, 60_000);

  it("carries the settings through an export and a restore on another machine's keyring", async () => {
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    const dirA = await seededDataDir("astra-config-backup-a-", { keyring: keyringA });
    const dirB = join(await makeTempDir("astra-config-backup-b-"), "data");
    // Machine B has settings of its own, which the restore replaces and keeps a copy of.
    const b0 = await boot(dirB, { keyring: keyringB });
    await b0.getConfigStore().update({
      character: { ...b0.getConfigStore().value.character, displayName: "CanaryMachineBNameIbis" },
    });
    await b0.stop();

    const archive = join(dirB, "..", "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: "backup-passphrase-for-config",
      encryptedStore: storeFor(dirA, { keyring: keyringA }),
    });
    expect(summary.files.map((f) => f.name)).toContain("config.enc");
    expect(summary.files.map((f) => f.name)).not.toContain("config.json");
    // The archive is encrypted: none of the settings can be read from it.
    expect(
      findCanaries(join(dirB, ".."), NEEDLES).filter((hit) => hit.startsWith("profile")),
    ).toEqual([]);

    const encB = storeFor(dirB, { keyring: keyringB });
    encB.verifyKeyAccess();
    const restored = await importProfileBackup(archive, dirB, {
      passphrase: "backup-passphrase-for-config",
      targetEncryptedStore: encB,
    });
    expect(restored.restoredFiles).toContain("config.enc");
    // The copy kept from before the restore is B's sealed settings, not a readable file:
    // sealed once more with this computer's key for such copies, under a name of its own.
    const snapshotDir = restored.backupSnapshotDir ?? "";
    expect(readdirSync(snapshotDir).filter((name) => !name.endsWith(".copy.enc"))).toEqual([]);
    const keptSettings = await readPreRestoreBackupFile(encB, snapshotDir, "config.enc");
    expect(encB.unseal(keptSettings.toString("utf8"), "config.enc").toString("utf8")).toContain(
      "CanaryMachineBNameIbis",
    );

    const b = await boot(dirB, { keyring: keyringB });
    expectCanarySettings(b.getConfigStore().value);
    await b.stop();
    expect(existsSync(join(dirB, "config.json"))).toBe(false);
    expect(findCanaries(dirB, [...NEEDLES, "CanaryMachineBNameIbis"])).toEqual([]);
  }, 90_000);

  it("restores an older version's backup (config.json and config-secrets.enc) in place of the sealed settings", async () => {
    const keyring = memoryKeyring();
    const unlock = { keyring };
    const root = await makeTempDir("astra-config-old-backup-");
    const oldDir = join(root, "old", "data");
    const dataDir = join(root, "new", "data");
    // The older machine's folder, as that version left it.
    await (await boot(oldDir, unlock)).stop();
    await rm(join(oldDir, "config.enc"), { force: true });
    const oldConfig = JSON.stringify({
      character: { userAddress: "CanaryOldBackupAddressPika", wakeAliasMigrated: true },
      search: { braveApiKey: null },
      offline: { autoDetectDefaultOff: true },
    });
    storeFor(oldDir, unlock).writeEncryptedSync(
      "config-secrets.enc",
      JSON.stringify({ version: 1, values: { "search.braveApiKey": "CanaryOldBackupBraveKey01" } }),
    );
    const archive = join(root, "old.anprof");
    await exportProfileBackup(oldDir, archive, {
      passphrase: "old-backup-passphrase",
      encryptedStore: storeFor(oldDir, unlock),
    });
    // That version's backups held its readable config.json (this one's never hold one).
    await rewriteArchive(archive, "old-backup-passphrase", (files) => {
      files.set("config.json", Buffer.from(oldConfig));
      return files;
    });
    await rm(join(root, "old"), { recursive: true, force: true });

    // This machine has sealed settings of its own. A restore replaces them; it does not mix.
    const mine = await boot(dataDir, unlock);
    await mine.getConfigStore().update(canaryPatch(mine.getConfigStore().value));
    await mine.stop();
    const enc = storeFor(dataDir, unlock);
    enc.verifyKeyAccess();
    await importProfileBackup(archive, dataDir, {
      passphrase: "old-backup-passphrase",
      targetEncryptedStore: enc,
    });

    const daemon = await boot(dataDir, unlock);
    const config = daemon.getConfigStore().value;
    expect(config.character.userAddress).toBe("CanaryOldBackupAddressPika");
    expect(config.search.braveApiKey).toBe("CanaryOldBackupBraveKey01");
    // Nothing of the settings that were here before the restore is mixed in.
    expect(config.character.displayName).toBe("");
    expect(config.fleet.machines).toEqual([]);
    expect(config.search.searxngUrl).toBeNull();
    await daemon.stop();
    for (const name of ["config.json", "config-secrets.enc"]) {
      expect(existsSync(join(dataDir, name))).toBe(false);
    }
    // The copies kept from before the restore hold the old settings sealed, none readable.
    expect(
      findCanaries(dataDir, [
        ...NEEDLES,
        "CanaryOldBackupAddressPika",
        "CanaryOldBackupBraveKey01",
      ]),
    ).toEqual([]);
  }, 90_000);

  it("seals a readable config.json an older restore left in pre-restore-backups", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const dataDir = await seededDataDir("astra-config-snapshots-", unlock);
    const older = join(dataDir, "pre-restore-backups", "2026-11-01T10-00-00-000Z");
    const newer = join(dataDir, "pre-restore-backups", "2026-11-20T10-00-00-000Z");
    await mkdir(older, { recursive: true });
    await mkdir(newer, { recursive: true });
    const olderText = JSON.stringify({ character: { userAddress: "CanarySnapshotAddressCoypu" } });
    const newerText = JSON.stringify({ character: { displayName: "CanarySnapshotNameDegu" } });
    await writeFile(join(older, "config.json"), olderText);
    await writeFile(join(newer, "config.json"), newerText);
    // A snapshot that already holds sealed settings keeps them; the readable one goes beside.
    const enc = storeFor(dataDir, unlock);
    const sealedThen = await readFile(join(dataDir, "config.enc"));
    await writeFile(join(newer, "config.enc"), sealedThen);

    const daemon = await boot(dataDir, unlock);
    expectCanarySettings(daemon.getConfigStore().value);
    await daemon.stop();
    // The folders no longer say when each restore was, and nothing in them is readable.
    const root = join(dataDir, "pre-restore-backups");
    const folders = readdirSync(root);
    expect(folders).toHaveLength(2);
    for (const folder of folders) expect(folder).toMatch(/^r-[0-9a-f]{32}$/);
    expect(
      findCanaries(dataDir, [...NEEDLES, "CanarySnapshotAddressCoypu", "CanarySnapshotNameDegu"]),
    ).toEqual([]);
    // Each is still there, as a sealed copy that opens to what the file was.
    const kept = new Map<string, string>();
    for (const folder of folders) {
      const dir = join(root, folder);
      const text = (await readPreRestoreBackupFile(enc, dir, "config.json")).toString("utf8");
      kept.set(text, dir);
    }
    expect([...kept.keys()].sort()).toEqual([newerText, olderText].sort());
    const newerDir = kept.get(newerText) ?? "";
    expect(readdirSync(kept.get(olderText) ?? "")).toEqual(["config.json.copy.enc"]);
    expect(readdirSync(newerDir).sort()).toEqual(["config.enc.copy.enc", "config.json.copy.enc"]);
    // The sealed settings that snapshot already held are kept beside it, byte for byte.
    expect((await readPreRestoreBackupFile(enc, newerDir, "config.enc")).equals(sealedThen)).toBe(
      true,
    );
  }, 60_000);

  it("opens the sealed settings after a passphrase change and after recovery with the recovery key", async () => {
    const keyringA = memoryKeyring();
    const dataDir = join(await makeTempDir("astra-config-rekey-"), "data");
    const first = await boot(dataDir, { keyring: keyringA });
    await first.getConfigStore().update(canaryPatch(first.getConfigStore().value));
    const recoveryKey = first.getEncryptedStore()?.takePendingRecoveryKey() ?? "";
    expect(first.getEncryptedStore()?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
    await first.stop();

    // Another machine's keyring cannot open them: locked, on defaults, nothing written.
    const keyringB = memoryKeyring();
    const before = snapshot(dataDir);
    const locked = makeDaemon(dataDir, { keyring: keyringB });
    await expect(locked.start()).rejects.toThrow(KeyUnavailableError);
    expect(locked.getConfigStore().value.character.userAddress).toBe("Captain");
    await locked.stop();
    expect(snapshot(dataDir)).toEqual(before);

    // The recovery key binds the folder to the new keyring; the settings open with it.
    await recoverEncryptedStoreAccess({
      dataDir,
      recoveryKey,
      keyring: keyringB,
      secretBackend: PROBE,
    });
    const recovered = await boot(dataDir, { keyring: keyringB });
    expectCanarySettings(recovered.getConfigStore().value);
    await recovered.stop();
    expect(findCanaries(dataDir)).toEqual([]);

    // A key change re-seals them with everything else.
    const sealedBefore = await readFile(join(dataDir, "config.enc"));
    await storeFor(dataDir, { keyring: keyringB }).rotateKey("a-new-passphrase-for-config");
    expect((await readFile(join(dataDir, "config.enc"))).equals(sealedBefore)).toBe(false);
    const rekeyed = await boot(dataDir, { passphrase: "a-new-passphrase-for-config" });
    expectCanarySettings(rekeyed.getConfigStore().value);
    await rekeyed.stop();
    expect(findCanaries(dataDir)).toEqual([]);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
  }, 120_000);

  it("still starts when the file of set-aside settings is damaged, and moves it aside unread", async () => {
    const unlock = { passphrase: PASSPHRASE };
    const dataDir = await seededDataDir("astra-config-rejected-damaged-", unlock);
    await writeFile(join(dataDir, "config.json"), JSON.stringify({ contextSize: "huge" }));
    await asLeftByAnOlderVersion(dataDir, unlock);
    const first = await boot(dataDir, unlock);
    await first.stop();

    // The sealed bytes no longer match their check: it cannot be opened with any key.
    const file = join(dataDir, "config-rejected.enc");
    const text = await readFile(file, "utf8");
    const sealedBytes = [...text.matchAll(/"([A-Za-z0-9+/=]{24,})"/g)]
      .map((match) => match[1] ?? "")
      .sort((a, b) => b.length - a.length)[0];
    if (!sealedBytes) throw new Error("config-rejected.enc holds nothing to damage");
    const swapped = sealedBytes.startsWith("QUFB") ? "enp6" : "QUFB";
    const damaged = text.replace(sealedBytes, `${swapped}${sealedBytes.slice(4)}`);
    await writeFile(file, damaged);

    // It holds nothing she runs on, so it must not stop her start, nor her settings.
    const daemon = await boot(dataDir, unlock);
    expectCanarySettings(daemon.getConfigStore().value);
    expect(await daemon.rejectedConfig()).toEqual([]);
    expect(readdirSync(dataDir)).not.toContain("config-rejected.enc");
    // Kept, in a folder of its own that no start and no key change reads.
    const asideDir = join(dataDir, "config-rejected-unopened");
    const aside = readdirSync(asideDir);
    expect(aside).toHaveLength(1);
    expect(await readFile(join(asideDir, aside[0] ?? ""), "utf8")).toBe(damaged);
    await daemon.stop();

    // The next file that is not valid is kept in a new one, and a key change still works.
    await writeFile(join(dataDir, "config.json"), JSON.stringify({ contextSize: "vast" }));
    await asLeftByAnOlderVersion(dataDir, unlock);
    const again = await boot(dataDir, unlock);
    expect(await again.rejectedConfig()).toHaveLength(1);
    await again.stop();
    await storeFor(dataDir, unlock).rotateKey("a-second-passphrase-for-config");
    const rekeyed = await boot(dataDir, { passphrase: "a-second-passphrase-for-config" });
    expectCanarySettings(rekeyed.getConfigStore().value);
    expect(await rekeyed.rejectedConfig()).toHaveLength(1);
  }, 120_000);
});
