import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineWorker } from "../src/core/engine.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * The two readable files she writes outside the data folder, in her own folder in the user's
 * Documents: the Deck Log and research reports. Each is readable by this user alone (0600),
 * in folders she made closed to everyone else (0700), and holds no credential: they pass
 * through the secrets scrubber, which leaves ordinary words, dates and versions as they are.
 *
 * Windows has no POSIX modes (a file there stats as 0o666, or 0o444 when read-only), so the
 * modes are checked elsewhere only. There these files are as private as the folder they are
 * in: her own in Documents takes the access list of the user's profile, and nothing more is
 * set (see `POSIX_MODES`).
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

const SECRETS = [
  "hunter2-Blue",
  "ghp_abcdefghijklmnopqrstuvwx",
  "abcDEF123456",
  "sk-proj-abc123def456ghi789",
  "s3cretpw",
] as const;

const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

/** Whether this system keeps POSIX modes: not Windows, where a mode is only a read-only flag. */
const POSIX_MODES = process.platform !== "win32";

async function bootDaemon(root: string): Promise<{ daemon: AstraDaemon; workspace: string }> {
  // Not made beforehand: the daemon makes it, as on a first start.
  const workspace = join(root, "Documents", "Astra-Navi");
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { daemon, workspace };
}

describe("the Deck Log", () => {
  it("is written owner-only in a folder she made owner-only, with the credentials in an entry hidden", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-deck-log-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const { daemon, workspace } = await bootDaemon(root);
    const entry =
      "Rotated DB_PASSWORD=hunter2-Blue and GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx on 2026-12-05 for node 24.11.1, see https://me:s3cretpw@git.example.com/shop";
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      text.includes("deck log") ? [{ name: TOOLS.deckLog, params: { entry } }] : [],
    );

    await daemon.sendChat({ taskId: "default", text: "Put that in the deck log, please." });
    expect(toolResults).toContain("Logged.");

    const file = join(workspace, "deck-log.md");
    const written = await readFile(file, "utf8");
    for (const secret of SECRETS) expect(written).not.toContain(secret);
    expect(written).toContain(
      "Rotated DB_PASSWORD=[hidden] and GITHUB_TOKEN=[hidden] on 2026-12-05 for node 24.11.1, see https://me:[hidden]@git.example.com/shop",
    );
    if (POSIX_MODES) {
      expect(await modeOf(file)).toBe(0o600);
      expect(await modeOf(workspace)).toBe(0o700);
      expect(await modeOf(join(root, "Documents"))).toBe(0o700);
    }
  }, 60_000);

  it("closes a log an older version left readable, and is never written through a link", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-deck-log-old-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const { daemon, workspace } = await bootDaemon(root);
    const file = join(workspace, "deck-log.md");
    await writeFile(file, "- 2026-11-30 09:00  An older line\n", "utf8");
    await chmod(file, 0o644);
    let calls = 0;
    useScriptedLocalModel(daemon, (text) =>
      text.includes("deck log")
        ? [{ name: TOOLS.deckLog, params: { entry: `Line ${(calls += 1)}` } }]
        : [],
    );

    await daemon.sendChat({ taskId: "default", text: "Add it to the deck log." });
    expect(await readFile(file, "utf8")).toMatch(
      /^- 2026-11-30 09:00 {2}An older line\n- .* {2}Line 1\n$/,
    );
    if (POSIX_MODES) expect(await modeOf(file)).toBe(0o600);

    // A link put at its name (by a command she ran, say) is not written through.
    const elsewhere = join(root, "elsewhere.txt");
    await writeFile(elsewhere, "untouched\n", "utf8");
    await rm(file);
    await symlink(elsewhere, file);
    await daemon.sendChat({ taskId: "default", text: "Add that to the deck log too." });
    expect(await readFile(elsewhere, "utf8")).toBe("untouched\n");
  }, 60_000);
});

/** A worker standing in for the model: it answers each prompt with `report`. */
function scriptedWorker(report: string): EngineWorker {
  const session = {
    prompt: () => Promise.resolve(report),
    getChatHistory: () => [],
    setChatHistory: () => undefined,
    meter: () => ({ input: 0, output: 0, held: 0, size: 0, kept: 0 }),
  };
  return {
    session: session as unknown as EngineWorker["session"],
    signal: new AbortController().signal,
    close: () => Promise.resolve(),
  };
}

describe("a research report", () => {
  it("is written owner-only in a reports folder she made owner-only, with credentials hidden", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-research-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const { daemon, workspace } = await bootDaemon(root);
    useScriptedLocalModel(daemon, () => []);
    const report = [
      "## Answer",
      "Call https://api.example.com/v1/items?access_token=abcDEF123456&page=2 with the key sk-proj-abc123def456ghi789; it went live on 2026-12-05 in version 24.11.1 and costs $1,234.56.",
      "## What I found",
      "- The sample config sets DB_PASSWORD=hunter2-Blue (https://docs.example.org/setup)",
      "## Not sure about",
      "Nothing",
    ].join("\n");
    const engine = daemon.getEngine() as unknown as {
      openWorker: (instructions: string) => Promise<EngineWorker | null>;
    };
    engine.openWorker = () => Promise.resolve(scriptedWorker(report));
    const desk = daemon.getResearch();
    if (!desk) throw new Error("expected her research desk");

    const job = desk.start(
      "How do I call the items API with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwx set?",
      "Items API",
    );
    for (let waited = 0; job.state === "working" && waited < 400; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(job.state, job.summary).toBe("done");
    const file = job.reportFile ?? "";
    expect(file.startsWith(join(workspace, "reports"))).toBe(true);

    const written = await readFile(file, "utf8");
    for (const secret of SECRETS.slice(0, 4)) expect(written).not.toContain(secret);
    expect(written).toContain("?access_token=[hidden]&page=2");
    expect(written).toContain("DB_PASSWORD=[hidden]");
    expect(written).toContain("on 2026-12-05 in version 24.11.1 and costs $1,234.56.");
    expect(written).toContain("GITHUB_TOKEN=[hidden] set?");
    // What she tells the user it found comes from the same report, hidden the same way.
    for (const secret of SECRETS) expect(job.summary).not.toContain(secret);
    if (POSIX_MODES) {
      expect(await modeOf(file)).toBe(0o600);
      expect(await modeOf(join(workspace, "reports"))).toBe(0o700);
    }
  }, 60_000);
});
