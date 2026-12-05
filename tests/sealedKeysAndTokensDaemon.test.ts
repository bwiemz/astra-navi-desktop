import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DaemonIpcClient,
  legacyDaemonTokenFile,
  resolveDaemonSocketPath,
  resolveDaemonTokenFile,
} from "../src/daemon/ipcServer.ts";
import {
  boot,
  canaryNeedles,
  cleanUp,
  closers,
  dirs,
  expectEverythingBack,
  findReadable,
  LEGACY_NAMES,
  listFiles,
  memoryKeyring,
  sealedNames,
  useEverything,
} from "./helpers/sealedKeysRig.ts";

/**
 * "Nothing under the data folder is readable" for the keys, tokens and small state files:
 * a real `AstraDaemon` on a temporary data folder uses each feature that keeps one (an
 * exclusion rule, a recorded workflow and the key its exports are signed with, a paired
 * Station device and its sign-in, her SSH key for another machine and that machine's
 * identity, the daemon's session token, the A2A replay nonces, the search count), and then
 * every file under the data folder is searched for what was put in.
 */

afterEach(cleanUp);

describe("keys, tokens and small state files under the data folder (through AstraDaemon)", () => {
  it("keeps exclusions, workflows and their signing key, Station pairing, SSH keys, A2A nonces and the search count sealed, and the session token out of the data folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-sealed-keys-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const keyring = memoryKeyring();

    const first = await boot(dataDir, root, keyring, true);
    const used = await useEverything(first.daemon);

    // The session token: the CLI's client finds it and is let in with it.
    const tokenFile = resolveDaemonTokenFile(dataDir);
    const client = new DaemonIpcClient({
      socketPath: resolveDaemonSocketPath(dataDir),
      tokenFile,
    });
    closers.push(() => client.close());
    const listed = (await client.call("workflow.list", {})) as { workflows: { id: string }[] };
    expect(listed.workflows.map((w) => w.id)).toContain(used.workflowId);
    await client.close();
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    const needles = [...canaryNeedles(used), token];
    const whileOpen = findReadable(dataDir, needles);
    expect(whileOpen, "readable under the data folder while she runs").toEqual([]);
    expect(tokenFile.startsWith(dataDir)).toBe(false);
    expect(listFiles(dataDir).filter((file) => /daemon\.token/.test(file))).toEqual([]);

    await first.daemon.stop();
    expect(existsSync(tokenFile), "the session token is deleted when she stops").toBe(false);
    expect(findReadable(dataDir, needles), "readable after she stops").toEqual([]);

    // What holds them now, and none of the files an older version wrote.
    for (const name of sealedNames(used, dataDir)) {
      expect(existsSync(join(dataDir, name)), name).toBe(true);
    }
    for (const name of LEGACY_NAMES) {
      expect(existsSync(join(dataDir, name)), name).toBe(false);
    }

    // Started again with the same key, she has all of it back.
    const second = await boot(dataDir, root, keyring, true);
    await expectEverythingBack(second.daemon, used);

    // A new session, a new token, and the old one is no use.
    const secondToken = readFileSync(resolveDaemonTokenFile(dataDir), "utf8").trim();
    expect(secondToken).toMatch(/^[0-9a-f]{64}$/);
    expect(secondToken).not.toBe(token);
    const stale = new DaemonIpcClient({
      socketPath: resolveDaemonSocketPath(dataDir),
      token,
    });
    closers.push(() => stale.close());
    await expect(stale.call("workflow.list", {})).rejects.toThrow();

    expect(findReadable(dataDir, [...needles, secondToken]), "readable after a restart").toEqual(
      [],
    );
  }, 120_000);

  it("gives two daemons on two data folders a token file each, and deletes the token an older version left in the data folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-two-tokens-"));
    dirs.push(root);
    const dataA = join(root, "a");
    const dataB = join(root, "b");
    // What an older version left behind in A: its token, readable in the data folder.
    const oldToken = "c".repeat(64);
    await mkdir(dataA, { recursive: true, mode: 0o700 });
    await writeFile(legacyDaemonTokenFile(dataA), `${oldToken}\n`, { mode: 0o600 });

    const a = await boot(dataA, root, memoryKeyring(), true);
    const b = await boot(dataB, root, memoryKeyring(), true);
    expect(existsSync(legacyDaemonTokenFile(dataA)), "the older token file").toBe(false);
    const fileA = resolveDaemonTokenFile(dataA);
    const fileB = resolveDaemonTokenFile(dataB);
    expect(fileA).not.toBe(fileB);
    for (const file of [fileA, fileB]) {
      expect(file.startsWith(root), `${file} is outside both data folders`).toBe(false);
    }
    const tokenA = readFileSync(fileA, "utf8").trim();
    const tokenB = readFileSync(fileB, "utf8").trim();
    expect(tokenA).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenB).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([tokenA, tokenB, oldToken]).size).toBe(3);

    // Each lets in a client with its own token, and not with the other's or the old one.
    const tries: [string, string, boolean][] = [
      [dataA, tokenA, true],
      [dataB, tokenB, true],
      [dataA, tokenB, false],
      [dataB, tokenA, false],
      [dataA, oldToken, false],
    ];
    for (const [dataDir, token, letIn] of tries) {
      const client = new DaemonIpcClient({ socketPath: resolveDaemonSocketPath(dataDir), token });
      closers.push(() => client.close());
      const answer = client.call<{ dataDir: string }>("status");
      if (letIn) expect((await answer).dataDir).toBe(dataDir);
      else await expect(answer).rejects.toThrow();
      await client.close();
    }

    // One stopping takes its own token with it and leaves the other's.
    await a.daemon.stop();
    expect(existsSync(fileA)).toBe(false);
    expect(readFileSync(fileB, "utf8").trim()).toBe(tokenB);
    await b.daemon.stop();
    expect(existsSync(fileB)).toBe(false);
  }, 60_000);

  it("without a runtime folder keeps the token in a folder of the user's own under the temporary folder, and a client from a session that has one still finds it", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-token-fallback-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    const sessionRuntime = process.env["XDG_RUNTIME_DIR"];
    const sessionDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    // The daemon's session names no runtime folder (as on macOS and Windows, or a Linux
    // session started without one).
    delete process.env["XDG_RUNTIME_DIR"];
    try {
      const { daemon } = await boot(dataDir, root, memoryKeyring(), true);
      const written = resolveDaemonTokenFile(dataDir);
      expect(written.startsWith(join(tmpdir(), "astra-navi-runtime"))).toBe(true);
      expect(written.startsWith(dataDir)).toBe(false);
      if (process.platform !== "win32") {
        expect(statSync(written).mode & 0o777).toBe(0o600);
        // Every folder of hers on the way to it is closed to other users.
        for (let dir = dirname(written); dir !== tmpdir(); dir = dirname(dir)) {
          expect(statSync(dir).mode & 0o777, dir).toBe(0o700);
        }
      }

      // The CLI's client, with nothing told to it but which data folder, from a session
      // that does name a runtime folder.
      if (sessionRuntime !== undefined) process.env["XDG_RUNTIME_DIR"] = sessionRuntime;
      process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
      const client = new DaemonIpcClient();
      closers.push(() => client.close());
      expect((await client.call<{ dataDir: string }>("status")).dataDir).toBe(dataDir);
      await client.close();

      delete process.env["XDG_RUNTIME_DIR"];
      await daemon.stop();
      expect(existsSync(written)).toBe(false);
    } finally {
      if (sessionRuntime === undefined) delete process.env["XDG_RUNTIME_DIR"];
      else process.env["XDG_RUNTIME_DIR"] = sessionRuntime;
      if (sessionDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
      else process.env["ASTRA_NAVI_DATA_DIR"] = sessionDataDir;
    }
  }, 60_000);
});
