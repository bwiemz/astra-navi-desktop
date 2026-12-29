import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEngine } from "../src/core/engine.ts";
import { downloadModelResumable, resolveResumablePartPath } from "../src/core/modelBundle.ts";
import {
  BRAIN_MODELS,
  findCatalogEntry,
  resolveBrain,
  ROLLING_MODEL_CATALOG,
} from "../src/core/models.ts";
import {
  downloadPinnedFileWithRange,
  resolveStage2PrimaryArtifact,
  TwoStageOnboardingManager,
  type OnboardingModelArtifact,
  type TwoStageOnboardingSnapshot,
} from "../src/core/twoStageOnboarding.ts";

/**
 * Her brain can be fetched by the set-up (a small one first, the better one after it) and by
 * the engine (one file). Both write the same files, so they share a queue; and what the set-up
 * did not finish is taken up again on the next start. Over a real server on 127.0.0.1.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const digestOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function modelsFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-two-downloads-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

interface Served {
  readonly origin: string;
  /** Each request, as "name@first byte". */
  readonly asked: string[];
  sent: number;
}

/** Sends each file in small pieces, so that a second download has time to get in its way. */
async function serve(files: Readonly<Record<string, Buffer>>): Promise<Served> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const name = (request.url ?? "").slice(1);
    const bytes = files[name];
    if (!bytes) {
      response.writeHead(404).end();
      return;
    }
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    asked.push(`${name}@${from}`);
    response.writeHead(from > 0 ? 206 : 200, {
      "content-length": String(bytes.length - from),
      ...(from > 0
        ? { "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` }
        : {}),
    });
    const send = (at: number): void => {
      if (response.destroyed) return;
      if (at >= bytes.length) {
        response.end();
        return;
      }
      const piece = bytes.subarray(at, at + 32 * 1024);
      served.sent += piece.length;
      response.write(piece);
      setTimeout(send, 2, at + piece.length);
    };
    send(from);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  const served: Served = { origin: `http://127.0.0.1:${port}`, asked, sent: 0 };
  return served;
}

const artifact = (served: Served, id: string, bytes: Buffer): OnboardingModelArtifact => ({
  id,
  label: id,
  fileName: `${id}.gguf`,
  url: `${served.origin}/${id}`,
  sizeBytes: bytes.length,
  sha256: digestOf(bytes),
});

describe("two downloads of the same brain", () => {
  it("take turns: the file is fetched once, and both end with the right one", async () => {
    const bytes = randomBytes(1024 * 1024);
    const served = await serve({ standard: bytes });
    const wanted = artifact(served, "standard", bytes);
    const destPath = join(await modelsFolder(), wanted.fileName);
    const [first, second] = await Promise.all([
      downloadPinnedFileWithRange({ artifact: wanted, destPath, allowedOrigins: [served.origin] }),
      downloadModelResumable({
        url: wanted.url,
        destPath,
        expectedSizeBytes: bytes.length,
        expectedSha256: wanted.sha256 ?? "",
      }),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ path: destPath, bytes: bytes.length });
    expect(served.sent).toBe(bytes.length);
    expect((await readFile(destPath)).equals(bytes)).toBe(true);
    expect(await readdir(dirname(destPath))).not.toContain(`${wanted.fileName}.part`);
  });

  it("do not wait for each other when they are for different brains, nor for one that failed", async () => {
    const bytes = randomBytes(64 * 1024);
    const served = await serve({ standard: bytes, large: bytes });
    const dir = await modelsFolder();
    const get = (id: string, sha256 = digestOf(bytes)): Promise<unknown> =>
      downloadPinnedFileWithRange({
        artifact: { ...artifact(served, id, bytes), sha256 },
        destPath: join(dir, `${id}.gguf`),
        allowedOrigins: [served.origin],
      });
    const wrong = get("standard", "0".repeat(64));
    const again = get("standard");
    await expect(wrong).rejects.toThrow(/SHA-256|does not match/i);
    await expect(again).resolves.toMatchObject({ ok: true });
    await expect(get("large")).resolves.toMatchObject({ ok: true });
  });
});

describe("the set-up's two brains after the app was closed", () => {
  it("are paused where they stood, with nothing fetched or written, and go on when told to", async () => {
    const small = randomBytes(64 * 1024);
    const better = randomBytes(512 * 1024);
    const served = await serve({ small, standard: better });
    const modelsDir = await modelsFolder();
    const input = {
      stage1Artifact: artifact(served, "small", small),
      stage2Artifact: artifact(served, "standard", better),
      primaryTier: "standard",
    };
    await writeFile(join(modelsDir, "small.gguf"), small);
    await writeFile(
      resolveResumablePartPath(join(modelsDir, "standard.gguf")),
      better.subarray(0, 200 * 1024),
    );
    const before = await readdir(modelsDir);

    const told: TwoStageOnboardingSnapshot[] = [];
    const activated: string[] = [];
    const manager = new TwoStageOnboardingManager({
      modelsDir,
      allowedOrigins: [served.origin],
      onProgress: (snapshot) => told.push(snapshot),
      onActivateModel: ({ id }) => void activated.push(id),
    });
    const left = await manager.restore(input, true);
    expect(left).toMatchObject({
      state: "paused",
      stage1: { phase: "ready" },
      stage2: { phase: "paused", receivedBytes: 200 * 1024, totalBytes: better.length },
    });
    expect(served.asked).toEqual([]);
    expect(await readdir(modelsDir)).toEqual(before);

    const done = await manager.resume();
    expect(done.state).toBe("complete");
    expect(served.asked).toEqual([`standard@${200 * 1024}`]);
    expect(activated.at(-1)).toBe("standard");
    expect((await readFile(join(modelsDir, "standard.gguf"))).equals(better)).toBe(true);
    // Told now and then, not for each piece that came in; the end is told in any case.
    expect(told.at(-1)?.state).toBe("complete");
    const pieces = (better.length - 200 * 1024) / (32 * 1024);
    expect(told.filter((now) => now.stage2?.phase === "downloading").length).toBeLessThan(pieces);
  });

  it("are left alone when a download was started while the disk was read", async () => {
    const bytes = randomBytes(64 * 1024);
    const served = await serve({ small: bytes, standard: bytes });
    const manager = new TwoStageOnboardingManager({
      modelsDir: await modelsFolder(),
      allowedOrigins: [served.origin],
    });
    const input = {
      stage1Artifact: artifact(served, "small", bytes),
      stage2Artifact: artifact(served, "standard", bytes),
    };
    const restoring = manager.restore(input, false);
    const running = manager.start(input);
    expect((await restoring).state).not.toBe("paused");
    expect((await running).state).toBe("complete");
  });

  it("go on after a pause that is still ending, and stay stopped after a cancel", async () => {
    const small = randomBytes(32 * 1024);
    const better = randomBytes(2 * 1024 * 1024);
    const served = await serve({ small, standard: better });
    const input = {
      stage1Artifact: artifact(served, "small", small),
      stage2Artifact: artifact(served, "standard", better),
    };
    const manager = new TwoStageOnboardingManager({
      modelsDir: await modelsFolder(),
      allowedOrigins: [served.origin],
    });
    const run = manager.start(input);
    const isComing = (): boolean => (manager.getSnapshot().stage2?.receivedBytes ?? 0) > 0;
    while (!isComing()) await new Promise((turn) => setTimeout(turn, 2));
    expect(manager.pause().state).toBe("paused");
    // Pressed at once, before the stopped run has ended.
    const on = await manager.resume();
    await run;
    expect(on.state).toBe("complete");

    const other = new TwoStageOnboardingManager({
      modelsDir: await modelsFolder(),
      allowedOrigins: [served.origin],
    });
    const given = other.start(input);
    while ((other.getSnapshot().stage2?.receivedBytes ?? 0) === 0) {
      await new Promise((turn) => setTimeout(turn, 2));
    }
    expect(other.cancel().state).toBe("cancelled");
    await given;
    expect(other.getSnapshot().state).toBe("cancelled");
  });

  /** The small one is on this PC and is checked again first, which takes its time. */
  async function whileTheSmallOneIsChecked(): Promise<{
    served: Served;
    manager: TwoStageOnboardingManager;
    activated: string[];
    run: Promise<TwoStageOnboardingSnapshot>;
  }> {
    const small = randomBytes(8 * 1024 * 1024);
    const better = randomBytes(256 * 1024);
    const served = await serve({ small, standard: better });
    const modelsDir = await modelsFolder();
    await writeFile(join(modelsDir, "small.gguf"), small);
    const activated: string[] = [];
    const manager = new TwoStageOnboardingManager({
      modelsDir,
      allowedOrigins: [served.origin],
      onActivateModel: ({ id }) => void activated.push(id),
    });
    const run = manager.start({
      stage1Artifact: artifact(served, "small", small),
      stage2Artifact: artifact(served, "standard", better),
    });
    return { served, manager, activated, run };
  }

  it.each(["cancel", "pause"] as const)(
    "fetch nothing after pause, go on and %s, however quickly they were pressed",
    async (last) => {
      const { served, manager, activated, run } = await whileTheSmallOneIsChecked();
      expect(manager.pause().state).toBe("paused");
      const goingOn = manager.resume();
      // Said at once, not when the stopped run has ended.
      expect(manager.getSnapshot()).toMatchObject({
        state: "stage1-downloading",
        stage1: { phase: "downloading" },
      });
      const ended = last === "cancel" ? "cancelled" : "paused";
      expect(manager[last]().state).toBe(ended);
      await run;
      expect((await goingOn).state).toBe(ended);
      expect(manager.getSnapshot()).toMatchObject({ state: ended, stage1: { phase: ended } });
      expect(served.asked).toEqual([]);
      expect(activated).toEqual([]);

      // And a press after that is a yes again.
      expect((await manager.resume()).state).toBe("complete");
      expect(served.asked).toEqual(["standard@0"]);
      expect(activated).toEqual(["small", "standard"]);
    },
  );

  it("are given up, not paused, when Cancel comes right after Pause", async () => {
    const { manager, run } = await whileTheSmallOneIsChecked();
    manager.pause();
    manager.cancel();
    await run;
    expect(manager.getSnapshot()).toMatchObject({
      state: "cancelled",
      stage1: { phase: "cancelled" },
      stage2: { phase: "cancelled" },
    });
  });

  it("begin no second download that was paused while the small one was put to use", async () => {
    const bytes = randomBytes(64 * 1024);
    const served = await serve({ small: bytes, standard: bytes });
    const manager = new TwoStageOnboardingManager({
      modelsDir: await modelsFolder(),
      allowedOrigins: [served.origin],
      onActivateModel: ({ id }) => {
        if (id === "small") manager.pause();
      },
    });
    const end = await manager.start({
      stage1Artifact: artifact(served, "small", bytes),
      stage2Artifact: artifact(served, "standard", bytes),
    });
    expect(end).toMatchObject({ state: "paused", stage1: { phase: "ready" } });
    expect(end.stage2?.phase).not.toBe("downloading");
    expect(served.asked).toEqual(["small@0"]);
  });
});

describe("the better one of the two", () => {
  it("can be a brain of the catalogue, under the name it was asked for", () => {
    const entry = ROLLING_MODEL_CATALOG[0];
    if (!entry) throw new Error("the catalogue is empty");
    const chosen = resolveStage2PrimaryArtifact(entry.presetId, null);
    expect(chosen).toMatchObject({
      id: entry.presetId,
      url: entry.model.url,
      sha256: entry.model.sha256,
    });
    expect(findCatalogEntry("no-such-brain")).toBeNull();
    expect(resolveStage2PrimaryArtifact("large", null).id).toBe("large");
  });
});

describe("the room a brain needs", () => {
  it("counts only what is still to come of a download that was begun", async () => {
    const modelsDir = await modelsFolder();
    const engine = new LocalEngine({
      modelsDir,
      choice: "small",
      contextSize: 2048,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    cleanups.push(() => engine.dispose());
    const whole = await engine.checkDiskSpaceFor("small");
    expect(whole).toMatchObject({ alreadyDownloaded: false });

    const { path } = resolveBrain("small", modelsDir, null);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(resolveResumablePartPath(path), Buffer.alloc(3_000_000));
    const rest = await engine.checkDiskSpaceFor("small");
    expect(rest.alreadyDownloaded).toBe(false);
    expect(whole.requiredBytes).toBeGreaterThanOrEqual(BRAIN_MODELS.small.sizeBytes);
    expect(whole.requiredBytes - rest.requiredBytes).toBeGreaterThanOrEqual(3_000_000);
    expect(whole.leftToFetch).toBeUndefined();
    expect(rest.leftToFetch).toBe(BRAIN_MODELS.small.sizeBytes - 3_000_000);
  });
});
