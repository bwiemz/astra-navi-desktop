import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { MASKED_SECRET } from "../src/core/configSecrets.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { CANONICAL_BANKING_DOMAINS } from "../src/core/privacyDefaults.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * Her settings are sealed on disk, so no editor can open them. `astra config` shows and
 * changes them: through a running daemon, or by starting one of its own.
 */

const PASSPHRASE = "config-cli-passphrase";
const BRAVE = "CanaryCliBraveKeyGoral0123456789";
const HEADER = "Bearer CanaryCliMcpHeaderKudu";
const ADDRESS = "CanaryCliAddressPudu";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function tempDataDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "astra-config-cli-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return join(root, "data");
}

/** `typed` is what arrives on standard input: what the user typed or piped in. */
type Cli = (args: string[], typed?: string) => Promise<{ code: number; out: string; err: string }>;

function cliWith(
  deps: Pick<Parameters<typeof runCli>[1] & object, "createClient" | "createDaemon">,
): Cli {
  return async (args, typed) => {
    let out = "";
    let err = "";
    const code = await runCli(args, {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: (s: string) => void (err += s) },
      stdin: Object.assign(Readable.from(typed === undefined ? [] : [typed]), { isTTY: false }),
      ...deps,
    });
    return { code, out, err };
  };
}

/** The CLI with no daemon running: each command starts one on `dataDir` and stops it. */
function standaloneCli(dataDir: string, passphrase = PASSPHRASE): Cli {
  return cliWith({
    createClient: () =>
      new DaemonIpcClient({
        socketPath: join(dataDir, "no-daemon.sock"),
        tokenFile: join(dataDir, "no-daemon.token"),
      }),
    createDaemon: () =>
      new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: join(dataDir, "..", "workspace"),
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: passphrase,
      }),
  });
}

/**
 * Writes `config.json` and notes it as hers, as the first start after an older version notes
 * the plain files it left (`sealedSince.ts`): only such a file is ever read.
 */
async function placeHers(dataDir: string, text: string): Promise<void> {
  await writeFile(join(dataDir, "config.json"), text);
  noteRestoredPlainFiles(new EncryptedStore({ dataDir, passphrase: PASSPHRASE }), [
    { name: "config.json", bytes: Buffer.from(text) },
  ]);
}

function filesHolding(dir: string, value: string): string[] {
  const hits: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && readFileSync(full).includes(Buffer.from(value))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

describe("astra config", () => {
  it("shows the settings with secrets hidden, gets one, and sets one after checking it", async () => {
    const dataDir = await tempDataDir();
    const cli = standaloneCli(dataDir);

    expect(
      (await cli(["config", "set", "character.userAddress", JSON.stringify(ADDRESS)])).code,
    ).toBe(0);
    expect((await cli(["config", "set", "search.braveApiKey", "--stdin"], `${BRAVE}\n`)).code).toBe(
      0,
    );
    const servers = [
      {
        id: "notes",
        transport: "http",
        enabled: false,
        url: "http://127.0.0.1:9/mcp",
        headers: { Authorization: HEADER },
        requireOAuth: false,
      },
    ];
    const setServers = await cli(["config", "set", "mcp.servers", JSON.stringify(servers)]);
    expect(setServers.code).toBe(0);
    // What is echoed back after a set hides the secret just set.
    expect(setServers.out).not.toContain(HEADER);
    expect(setServers.out).toContain("next time");

    // Each command was a daemon of its own: what was set is sealed, and read back by the next.
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    for (const value of [ADDRESS, BRAVE, HEADER]) expect(filesHolding(dataDir, value)).toEqual([]);

    const shown = await cli(["config", "show"]);
    expect(shown.code).toBe(0);
    expect(shown.out).not.toContain(BRAVE);
    expect(shown.out).not.toContain(HEADER);
    const view = JSON.parse(shown.out) as {
      character: { userAddress: string };
      search: { braveApiKey: string | null };
      mcp: { servers: { url: string; headers: Record<string, string> }[] };
      providers: { openai: { apiKey: string } };
    };
    expect(view.character.userAddress).toBe(ADDRESS);
    expect(view.search.braveApiKey).toBe(MASKED_SECRET);
    expect(view.mcp.servers[0]?.headers).toEqual({ Authorization: MASKED_SECRET });
    expect(view.mcp.servers[0]?.url).toBe("http://127.0.0.1:9/mcp");
    // A key that is not set shows as not set.
    expect(view.providers.openai.apiKey).toBe("");

    const withSecrets = await cli(["config", "show", "--show-secrets"]);
    expect(withSecrets.out).toContain(BRAVE);
    expect(withSecrets.out).toContain(HEADER);

    expect((await cli(["config", "get", "character.userAddress"])).out.trim()).toBe(
      JSON.stringify(ADDRESS),
    );
    expect((await cli(["config", "get", "search.braveApiKey"])).out.trim()).toBe(
      JSON.stringify(MASKED_SECRET),
    );
    expect((await cli(["config", "get", "--show-secrets", "search.braveApiKey"])).out.trim()).toBe(
      JSON.stringify(BRAVE),
    );
    expect(JSON.parse((await cli(["config", "get", "search", "--json"])).out)).toEqual({
      path: "search",
      value: { searxngUrl: null, braveApiKey: MASKED_SECRET, braveMonthlyLimit: 1000 },
    });
    const missing = await cli(["config", "get", "search.nothing"]);
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain('no setting "search.nothing"');
  }, 120_000);

  it("takes a key from standard input, and refuses one given as an argument, where other programs and the shell's history would see it", async () => {
    const dataDir = await tempDataDir();
    const cli = standaloneCli(dataDir);

    // As an argument: refused before anything is saved, for every setting that is a secret.
    for (const path of [
      "search.braveApiKey",
      "providers.openai.apiKey",
      "inference.apiKey",
      "listeners.localApi.bearerToken",
    ]) {
      const refused = await cli(["config", "set", path, JSON.stringify(BRAVE)]);
      expect(refused.code, path).not.toBe(0);
      expect(refused.err, path).toMatch(/--stdin/);
      expect(refused.err, path).not.toContain(BRAVE);
    }
    expect((await cli(["config", "get", "search.braveApiKey", "--show-secrets"])).out.trim()).toBe(
      "null",
    );

    // From standard input: saved as typed, without the line end, and never echoed.
    const saved = await cli(["config", "set", "search.braveApiKey", "--stdin"], `${BRAVE}\r\n`);
    expect(saved.code).toBe(0);
    expect(saved.out + saved.err).not.toContain(BRAVE);
    expect((await cli(["config", "get", "search.braveApiKey", "--show-secrets"])).out.trim()).toBe(
      JSON.stringify(BRAVE),
    );

    // A whole value as JSON from standard input, for settings that hold tokens inside them.
    const servers = [
      {
        id: "notes",
        transport: "http",
        enabled: false,
        url: "http://127.0.0.1:9/mcp",
        headers: { Authorization: HEADER },
      },
    ];
    const piped = await cli(
      ["config", "set", "mcp.servers", "--json-stdin"],
      JSON.stringify(servers),
    );
    expect(piped.code).toBe(0);
    expect(piped.out + piped.err).not.toContain(HEADER);

    // Nothing typed, both ways of giving a value at once, and JSON that is not JSON.
    for (const [args, typed, why] of [
      [["config", "set", "search.braveApiKey", "--stdin"], "", /Nothing arrived on standard input/],
      [["config", "set", "search.braveApiKey", '"x"', "--stdin"], "y", /Usage: astra config set/],
      [["config", "set", "mcp.servers", "--json-stdin"], "not json", /must be JSON/],
    ] as const) {
      const res = await cli([...args], typed);
      expect(res.code, args.join(" ")).not.toBe(0);
      expect(res.err, args.join(" ")).toMatch(why);
    }

    // Clearing a key says nothing secret, so it may be an argument.
    expect((await cli(["config", "set", "search.braveApiKey", "null"])).code).toBe(0);
    expect((await cli(["config", "get", "search.braveApiKey", "--show-secrets"])).out.trim()).toBe(
      "null",
    );
  }, 120_000);

  it("refuses a value the settings would not take, and says why, saving nothing", async () => {
    const dataDir = await tempDataDir();
    const cli = standaloneCli(dataDir);
    expect((await cli(["config", "set", "contextSize", "8192"])).code).toBe(0);

    for (const [args, why] of [
      [["config", "set", "contextSize", '"huge"'], /not a valid value/],
      [["config", "set", "contextSize", "12"], /not a valid value/],
      [["config", "set", "character.userAddress", "Skipper"], /must be JSON/],
      [["config", "set", "character.nickname", '"Skip"'], /no setting/],
      [["config", "set", "listeners.a2a.host", '"0.0.0.0"'], /not a valid value/],
      [["config", "set", "agenda.calendars", '[{"name":"Bad","source":"ftp://x"}]'], /dropped/],
      [["config", "set", "contextSize"], /Usage: astra config set/],
      [["config", "frobnicate"], /Usage: astra config/],
    ] as const) {
      const res = await cli([...args]);
      expect(res.code, args.join(" ")).not.toBe(0);
      expect(res.err, args.join(" ")).toMatch(why);
    }
    expect((await cli(["config", "get", "contextSize"])).out.trim()).toBe("8192");
    expect((await cli(["config", "get", "listeners.a2a.host"])).out.trim()).toBe('"127.0.0.1"');
  }, 120_000);

  it("changes a running daemon's settings through its socket, applied at once and sealed", async () => {
    const dataDir = await tempDataDir();
    const socketPath = join(dataDir, "config-cli.sock");
    const tokenFile = join(dataDir, "config-cli.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(dataDir, "..", "workspace"),
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
      encryptionPassphrase: PASSPHRASE,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const cli = cliWith({
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
      createDaemon: () => {
        throw new Error("the CLI must reach the running daemon, not start its own");
      },
    });

    expect(daemon.getOfflineCoordinator()?.getState().forcedOffline).toBe(false);
    const set = await cli(["config", "set", "offline.forced", "true"]);
    expect(set.code).toBe(0);
    expect(set.out).toContain("at once");
    // The running daemon took it: its config, and the part of it that acts on the setting.
    expect(daemon.getConfigStore().value.offline.forced).toBe(true);
    expect(daemon.getOfflineCoordinator()?.getState()).toMatchObject({
      forcedOffline: true,
      mode: "offline_reduced",
    });

    await cli(["config", "set", "search.braveApiKey", "--stdin"], BRAVE);
    expect(daemon.getConfigStore().value.search.braveApiKey).toBe(BRAVE);
    expect((await cli(["config", "get", "search.braveApiKey"])).out.trim()).toBe(
      JSON.stringify(MASKED_SECRET),
    );
    expect((await cli(["config", "show", "--show-secrets"])).out).toContain(BRAVE);
    expect(filesHolding(dataDir, BRAVE)).toEqual([]);

    const refused = await cli(["config", "set", "contextSize", "12"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/not a valid value/);
    expect(daemon.getConfigStore().value.contextSize).toBe(16384);
  }, 120_000);

  it("says which config.json was set aside and why, and prints its text only when asked", async () => {
    const dataDir = await tempDataDir();
    const cli = standaloneCli(dataDir);
    expect((await cli(["config", "rejected"])).out).toContain(
      "No settings file has been set aside",
    );

    const bad = JSON.stringify({
      contextSize: "huge",
      character: { userAddress: ADDRESS },
      search: { braveApiKey: BRAVE },
    });
    await placeHers(dataDir, bad);
    const rejected = await cli(["config", "rejected"]);
    expect(rejected.code).toBe(0);
    expect(rejected.out).toContain("config.json");
    expect(rejected.out).toContain("contextSize");
    // The file can hold keys and tokens, so its text is not printed unless asked for.
    expect(rejected.out).not.toContain(BRAVE);
    expect(rejected.out).not.toContain(ADDRESS);
    expect(rejected.out).toContain("--show-secrets");
    expect((await cli(["config", "rejected", "--json"])).out).not.toContain(BRAVE);
    expect((await cli(["config", "rejected", "--show-secrets"])).out).toContain(bad);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    for (const value of [ADDRESS, BRAVE]) expect(filesHolding(dataDir, value)).toEqual([]);
    // None of it was used.
    expect((await cli(["config", "get", "character.userAddress"])).out.trim()).toBe('"Captain"');

    // A file that is not JSON: the reason says where, without quoting what is around it.
    await placeHers(dataDir, `{"search":{"braveApiKey":"${BRAVE}" oops}}`);
    const torn = await cli(["config", "rejected"]);
    expect(torn.out).toContain("not JSON");
    expect(torn.out).not.toContain(BRAVE.slice(-8));
    expect(torn.out).not.toContain("oops");
  }, 120_000);

  it("says her data is locked instead of showing or saving anything", async () => {
    const dataDir = await tempDataDir();
    await standaloneCli(dataDir)([
      "config",
      "set",
      "character.userAddress",
      JSON.stringify(ADDRESS),
    ]);
    const sealed = readFileSync(join(dataDir, "config.enc"));

    const locked = standaloneCli(dataDir, "not-the-passphrase");
    for (const args of [
      ["config", "show"],
      ["config", "get", "character.userAddress"],
      ["config", "set", "handsOff", "true"],
    ]) {
      const res = await locked(args);
      expect(res.code, args.join(" ")).not.toBe(0);
      expect(res.out).toBe("");
      expect(res.err).toMatch(/passphrase|recover/i);
    }
    expect(readFileSync(join(dataDir, "config.enc")).equals(sealed)).toBe(true);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
  }, 120_000);
});

describe("astra exclusions", () => {
  it("lists the user's rules first and the built-in ones in a few lines, all names with --json", async () => {
    const cli = standaloneCli(await tempDataDir());
    expect((await cli(["exclusions", "list"])).out).toMatch(/^Your rules:\n {2}none\n/);

    const added = await cli(["exclusions", "add", "--url", "diary.example.org", "--reason", "mine"]);
    expect(added.out).toMatch(/^Added:\n {2}\S+ {2}urls: diary\.example\.org \(mine\)\n$/);

    const { out } = await cli(["exclusions", "list"]);
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBeLessThan(12);
    expect(lines[1]).toContain("diary.example.org");
    expect(out).toContain("window titles: private browsing");
    expect(out).toMatch(/Built in, always on.*\n(?:.*\n)*.*chase\.com.* and \d+ more/);

    const all = JSON.parse((await cli(["exclusions", "list", "--json"])).out) as {
      rules: { id: string; urls: string[]; locked: boolean; reason?: string }[];
    };
    const own = all.rules.find((rule) => !rule.locked);
    expect(own?.urls).toEqual(["diary.example.org"]);
    const banks = all.rules.find((rule) => rule.id === "locked-default-banking-sites");
    expect(banks?.urls).toEqual([...CANONICAL_BANKING_DOMAINS]);
    expect(banks?.reason).toMatch(/In a browser, the pages of over a thousand more banks/);

    const id = own?.id ?? "";
    expect(lines[1]).toContain(id);
    expect((await cli(["exclusions", "remove", id])).out).toBe(`Removed "${id}".\n`);
    const again = await cli(["exclusions", "remove", id]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("not found");
  }, 120_000);
});
