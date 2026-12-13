import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { Fleet, type HostKeys, type Machine } from "../src/core/fleet.ts";
import { findSshTools, requireSshd, shouldRunRealSsh } from "./helpers/sshd.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Her SSH keys kept sealed, against a real SSH server on this computer: `ssh` is a program of
 * the system's and reads its key from a file, so these tests look at where that file is, who
 * can read it, and that it is gone when the call ends. The server is this user's own, on
 * 127.0.0.1 only, as in tests/fleet.test.ts (it has one of its own here, so that the sign-ins
 * these tests make do not count against that file's with the server).
 */

const sshTools = findSshTools();
const runRealSsh = shouldRunRealSsh(sshTools);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe.skipIf(!runRealSsh)("reaching a real machine over SSH with her keys sealed", () => {
  let base = "";
  let server: ChildProcess | null = null;
  let machine: Machine;
  let hostKeys: HostKeys;
  let keysFile = "";
  const dataDirs: string[] = [];

  beforeAll(async () => {
    // Here, not at the top: in CI a missing server fails these tests instead of skipping them.
    const sshd = requireSshd(sshTools);
    base = await mkdtemp(join(tmpdir(), "aichan-sealed-fleet-"));
    const home = join(base, "home");
    await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    await mkdir(join(base, "files"));
    keysFile = join(home, ".ssh", "authorized_keys");
    await promisify(execFile)("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(base, "hostkey"),
    ]);
    const port = await freePort();
    await writeFile(
      join(base, "sshd_config"),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(base, "hostkey")}`,
        `PidFile ${join(base, "pid")}`,
        `AuthorizedKeysFile ${keysFile}`,
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `SetEnv HOME=${home}`,
        "LogLevel ERROR",
        "",
      ].join("\n"),
    );
    // Run as this user, not root: the server can sign in only this user, which is the point.
    server = spawn(sshd, ["-D", "-e", "-f", join(base, "sshd_config")], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    const said: { text: string; ended: string | null } = { text: "", ended: null };
    server.stderr?.on("data", (chunk: Buffer) => {
      said.text = `${said.text}${chunk.toString("utf8")}`.slice(-4000);
    });
    server.on("exit", (code, signal) => {
      said.ended = `exited (${signal ?? `code ${String(code)}`})`;
    });
    machine = {
      id: Fleet.newId(),
      name: "testbox",
      host: "127.0.0.1",
      port,
      user: userInfo().username,
      lookWithoutAsking: true,
    };
    // Asked once, and the answer used by every test: each asking is three connections that
    // sign nobody in, which a recent sshd holds against the address they came from.
    const asker = new Fleet({ dir: join(base, "asker"), machines: () => [machine] });
    let found: HostKeys | null = null;
    for (let attempt = 0; attempt < 100 && !found && said.ended === null; attempt++) {
      found = await asker.hostKeys(machine).catch(() => null);
      if (!found) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!found) {
      throw new Error(
        `The test SSH server (${sshd}) did not answer${said.ended ? `; it ${said.ended}` : ""}: ${
          said.text.trim() || "(it printed nothing)"
        }`,
      );
    }
    hostKeys = found;
  }, testLimit(30_000));

  afterEach(async () => {
    while (dataDirs.length > 0) {
      const dir = dataDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    server?.kill();
    await rm(base, { recursive: true, force: true });
  });

  /** A data folder with a key of its own, and a machine id nothing else has used. */
  async function sealedRig(): Promise<{ dataDir: string; enc: EncryptedStore; box: Machine }> {
    const dataDir = await mkdtemp(join(tmpdir(), "aichan-sealed-fleet-data-"));
    dataDirs.push(dataDir);
    return {
      dataDir,
      enc: new EncryptedStore({ dataDir, key: randomBytes(32) }),
      box: { ...machine, id: Fleet.newId() },
    };
  }

  it("hands ssh her key in a private folder outside the data folder, only while it runs", async () => {
    const { dataDir, enc, box } = await sealedRig();
    const sealed = new Fleet({
      dir: join(dataDir, "fleet"),
      encryptedStore: enc,
      machines: () => [box],
    });
    const key = await sealed.publicKey(box.id);
    expect(key).toMatch(/^ssh-ed25519 \S+ ai-chan@/);
    expect((await sealed.canSignIn(box)).why).toContain("fingerprint has not been confirmed");
    await sealed.trust(box.id, hostKeys);
    await writeFile(keysFile, `${key}\n`, { mode: 0o600 });
    expect(await sealed.canSignIn(box)).toEqual({ ok: true, why: "" });

    // The far side here is this same computer, so a command run there can look at the
    // folder ssh was given its files in, while ssh is still running.
    const scratch = Fleet.scratchFor(enc);
    expect(scratch.path.startsWith(dataDir)).toBe(false);
    if (scratch.ramBacked) {
      expect(scratch.path.startsWith(`${process.env["XDG_RUNTIME_DIR"] ?? "\0"}/`)).toBe(true);
    }
    const seen = await sealed.run(box, `ls -lR '${scratch.path}'`);
    expect(seen.code).toBe(0);
    const files = seen.output.split("\n").filter((line) => line.startsWith("-"));
    expect(files.map((line) => line.split(/\s+/).at(-1)).sort()).toEqual(["key", "known_hosts"]);
    for (const line of files) expect(line.slice(0, 10)).toBe("-rw-------");
    // ...and that folder is gone once the call has ended.
    expect(existsSync(scratch.path)).toBe(false);

    const note = join(base, "files", "sealed-note.txt");
    await sealed.writeFile(box, note, "her keys are sealed\n");
    expect(await sealed.readFile(box, note)).toBe("her keys are sealed\n");
    expect(existsSync(scratch.path)).toBe(false);

    // In the data folder there is one sealed file for the machine, and no key to read.
    expect(await readdir(dataDir)).toEqual([`fleet-${box.id}.enc`]);
    const kept = await readFile(join(dataDir, `fleet-${box.id}.enc`), "utf8");
    expect(kept).not.toContain("PRIVATE KEY");
    expect(kept).not.toContain(key.split(" ")[1]);

    // A different machine answering at the same address is still refused.
    await sealed.trust(box.id, {
      fingerprints: ["ED25519 SHA256:other"],
      lines: [
        `[127.0.0.1]:${box.port} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE`,
      ],
    });
    expect((await sealed.canSignIn(box)).why).toContain(
      "not the one whose fingerprint was confirmed",
    );
    await sealed.trust(box.id, hostKeys);

    // Forgotten: her key is taken off the machine, and the sealed file deleted.
    expect(await sealed.forget(box)).toEqual({ removedThere: true });
    expect(await readFile(keysFile, "utf8")).toBe("");
    expect(await readdir(dataDir)).toEqual([]);
  });

  it("takes over the readable keys an older version kept for a machine, seals them, and still signs in", async () => {
    const { dataDir, enc, box } = await sealedRig();
    const older = new Fleet({ dir: join(dataDir, "fleet"), machines: () => [box] });
    const key = await older.publicKey(box.id);
    await older.trust(box.id, hostKeys);
    await writeFile(keysFile, `${key}\n`, { mode: 0o600 });
    expect(await older.canSignIn(box)).toEqual({ ok: true, why: "" });
    const readable = await readFile(join(dataDir, "fleet", box.id, "key"), "utf8");
    expect(readable).toContain("PRIVATE KEY");

    const sealed = new Fleet({
      dir: join(dataDir, "fleet"),
      encryptedStore: enc,
      machines: () => [box],
    });
    await sealed.sealLegacy();
    // With the note, made as they were found, that they were hers (crossed off now).
    expect((await readdir(dataDir)).sort()).toEqual([`fleet-${box.id}.enc`, "sealed-since.enc"]);
    expect(await sealed.publicKey(box.id)).toBe(key);
    expect(await sealed.isTrusted(box.id)).toBe(true);
    expect(await sealed.canSignIn(box)).toEqual({ ok: true, why: "" });
  });

  it("works out the public half of a key an older version kept without it, and never makes a new key over it", async () => {
    const { dataDir, enc, box } = await sealedRig();
    const older = new Fleet({ dir: join(dataDir, "fleet"), machines: () => [box] });
    const key = await older.publicKey(box.id);
    await older.trust(box.id, hostKeys);
    await writeFile(keysFile, `${key}\n`, { mode: 0o600 });
    await rm(join(dataDir, "fleet", box.id, "key.pub"));

    const sealed = new Fleet({
      dir: join(dataDir, "fleet"),
      encryptedStore: enc,
      machines: () => [box],
    });
    const worked = await sealed.publicKey(box.id);
    expect(worked.split(" ").slice(0, 2)).toEqual(key.split(" ").slice(0, 2));
    // The machine lets in the key it always did: no new one was made.
    expect(await sealed.canSignIn(box)).toEqual({ ok: true, why: "" });
    expect(await sealed.publicKey(box.id)).toBe(worked);
    expect((await readdir(dataDir)).sort()).toEqual([`fleet-${box.id}.enc`, "sealed-since.enc"]);
    expect(existsSync(Fleet.scratchFor(enc).path)).toBe(false);
  });

  it("writes the program SSH asks the password with outside the data folder, for that call only", async () => {
    const { dataDir, enc, box } = await sealedRig();
    const scratch = Fleet.scratchFor(enc);
    const seenFile = join(base, "askpass-seen.txt");
    // Stands in for ssh asking for a password: it checks what it was told to ask with, and
    // then runs the command as the far side would.
    const fakeSsh = join(base, "fake-ssh.sh");
    await writeFile(
      fakeSsh,
      `#!/bin/sh
set -e
[ "$SSH_ASKPASS_REQUIRE" = "force" ]
[ -x "$SSH_ASKPASS" ]
case "$SSH_ASKPASS" in
  "${scratch.path}"/*/askpass.sh) ;;
  *) exit 3 ;;
esac
ls -l "$SSH_ASKPASS" > "${seenFile}"
shift $(( $# - 1 ))
HOME="${join(base, "home")}" exec sh -c "$1"
`,
      { mode: 0o700 },
    );
    await writeFile(keysFile, "", { mode: 0o600 });
    const options = { dir: join(dataDir, "fleet"), encryptedStore: enc, machines: () => [box] };
    const sealed = new Fleet(options);
    await sealed.trust(box.id, hostKeys);
    await new Fleet({ ...options, programs: { ssh: fakeSsh } }).installKeyWithPassword(box);

    expect((await readFile(seenFile, "utf8")).slice(0, 10)).toBe("-rwx------");
    expect(existsSync(scratch.path)).toBe(false);
    expect(await readdir(dataDir)).toEqual([`fleet-${box.id}.enc`]);
    // Her key was let in: the real ssh now signs in with it.
    expect(await sealed.canSignIn(box)).toEqual({ ok: true, why: "" });
  });
});
