import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { STAND_IN_SAMPLE_RATE, standInPcm, standInVoice } from "./helpers/standInVoice.ts";

/**
 * `astra say` against a real `AstraDaemon` over its real IPC socket, and by itself with no
 * daemon to ask. The Kokoro model is never loaded: a stand-in takes its place.
 */

const SAMPLE_RATE = STAND_IN_SAMPLE_RATE;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("astra say", () => {
  it("astra say writes her speech to a WAV file through the running daemon and by itself, never over another file, and says why when her voice is off", async () => {
    const dir = await tempDir("astra-daemon-voice-cli-");
    const socketPath = join(dir, "voice.sock");
    const tokenFile = join(dir, "voice.token");
    let whileSpeaking: () => void = () => undefined;
    const stand = standInVoice({ onSaid: () => whileSpeaking() });
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
      voiceOverrides: { loadEngine: stand.loadEngine },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const cli = async (
      args: string[],
      deps: Parameters<typeof runCli>[1] = {},
    ): Promise<{ code: number; out: string; err: string }> => {
      let out = "";
      let err = "";
      const code = await runCli(args, {
        stdout: { write: (s) => void (out += s) },
        stderr: { write: (s) => void (err += s) },
        createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
        ...deps,
      });
      return { code, out, err };
    };

    const target = join(dir, "hello.wav");
    const said = await cli(["say", "Hello there.", "--out", target, "--json"]);
    expect(said.err).toBe("");
    expect(said.code).toBe(0);
    expect(JSON.parse(said.out)).toEqual({
      via: "daemon",
      path: target,
      voice: "af_heart",
      sampleRate: SAMPLE_RATE,
      channels: 1,
      bitsPerSample: 16,
      seconds: 0.5,
    });
    const wav = await readFile(target);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // one channel
    expect(wav.readUInt32LE(24)).toBe(SAMPLE_RATE);
    expect(wav.readUInt32LE(28)).toBe(SAMPLE_RATE * 2);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(24_000);
    expect(wav.subarray(44).equals(standInPcm(12_000))).toBe(true);
    if (process.platform !== "win32") expect((await stat(target)).mode & 0o777).toBe(0o600);

    // The same file again: refused before she speaks, and left as it was.
    const clausesSoFar = stand.said.length;
    const again = await cli(["say", "Something else.", "--out", target]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/already exists, and it is not written over/);
    expect(stand.said).toHaveLength(clausesSoFar);
    expect((await readFile(target)).equals(wav)).toBe(true);

    // A file that appears there while she is speaking is not written over either.
    const raced = join(dir, "raced.wav");
    whileSpeaking = () => writeFileSync(raced, "someone else's file");
    const late = await cli(["say", "Hello.", "--out", raced]);
    whileSpeaking = () => undefined;
    expect(late.code).toBe(1);
    expect(late.err).toMatch(/EEXIST/);
    expect(await readFile(raced, "utf8")).toBe("someone else's file");

    // Another of her voices by name; one that is not hers is refused and no file is left.
    const bright = join(dir, "bright.wav");
    const named = await cli(["say", "Good morning.", "--out", bright, "--voice", "bright"]);
    expect(named.code).toBe(0);
    expect(named.out).toMatch(/^Spoke 0\.5 s in the voice "bright" to /);
    expect(stand.said.at(-1)?.voice).toBe("af_bella");
    const stranger = join(dir, "stranger.wav");
    const refused = await cli(["say", "Hello.", "--out", stranger, "--voice", "somebody"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/"somebody" is not one of her voices/);
    expect(existsSync(stranger)).toBe(false);
    expect((await cli(["say", "Hello."])).err).toMatch(
      /^Usage: astra say <text> --out <file\.wav>/,
    );
    expect(stand.loads).toBe(1);

    // Her voice off: the command fails with the reason and writes nothing.
    const cfg = daemon.getConfigStore();
    await cfg.update({ voice: { ...cfg.value.voice, speak: "never" } });
    const off = join(dir, "off.wav");
    const silent = await cli(["say", "Hello.", "--out", off]);
    expect(silent.code).toBe(1);
    expect(silent.err).toMatch(/Her voice is switched off/);
    expect(existsSync(off)).toBe(false);

    // With no daemon to ask, the command speaks by itself and frees the voice when done.
    const alone = standInVoice();
    const aloneDir = await tempDir("astra-daemon-voice-alone-");
    const byItself = join(aloneDir, "alone.wav");
    const solo = await cli(["say", "On my own.", "--out", byItself, "--json", "--standalone"], {
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: aloneDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          voiceOverrides: { loadEngine: alone.loadEngine },
        }),
    });
    expect(solo.err).toBe("");
    expect(JSON.parse(solo.out)).toMatchObject({ via: "standalone", path: byItself, seconds: 0.5 });
    expect((await readFile(byItself)).subarray(44).equals(standInPcm(12_000))).toBe(true);
    expect(alone.loads).toBe(1);
    expect(alone.disposed).toBe(1);
  }, 60_000);
});
