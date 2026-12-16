import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agenda } from "../src/core/agenda.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  MissionBoard,
  planMission,
  type DurableMission,
  type MissionDeps,
} from "../src/core/missionPlan.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { RoutineWatch } from "../src/core/routines.ts";
import { establishSealedSince } from "../src/core/sealedSince.ts";
import { CompiledSkillStore, type CompiledSkill } from "../src/core/skillCompiler.ts";

/**
 * Her lists (reminders, her agenda, missions and their step outputs, the habits she
 * noticed, compiled skills, the offline outbox) kept sealed when there is an
 * `EncryptedStore`, and the plain files an older version wrote moved in once.
 */

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function sealedDir(): Promise<{ dir: string; enc: EncryptedStore }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-sealed-lists-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return { dir, enc: new EncryptedStore({ dataDir: dir, key: randomBytes(32) }) };
}

/** Every file under `dir` that holds `canary`. */
function holding(dir: string, canary: string): string[] {
  const hits: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (readFileSync(full).includes(canary)) hits.push(full.slice(dir.length + 1));
    }
  };
  walk(dir);
  return hits;
}

const TOMORROW = new Date(Date.now() + 86_400_000);

describe("her lists, sealed", () => {
  it("reminders: kept as reminders.enc, and an older reminders.json moved in", async () => {
    const { dir, enc } = await sealedDir();
    const file = join(dir, "reminders.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        reminders: [
          {
            id: "old1",
            text: "LegacyReminderCanary",
            dueAt: TOMORROW.toISOString(),
            daily: false,
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    );
    const store = new ReminderStore(file, () => undefined, { encryptedStore: enc });
    cleanups.push(() => store.stop());
    await store.start();
    await store.add("Call the CanaryReminderDentist", TOMORROW);
    await store.flush();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, "reminders.enc"))).toBe(true);
    expect(holding(dir, "Canary")).toEqual([]);

    const again = new ReminderStore(file, () => undefined, { encryptedStore: enc });
    cleanups.push(() => again.stop());
    await again.start();
    expect(again.list().map((r) => r.text)).toEqual([
      "LegacyReminderCanary",
      "Call the CanaryReminderDentist",
    ]);
  });

  it("her agenda: kept as agenda.enc, and an older agenda.json moved in", async () => {
    const { dir, enc } = await sealedDir();
    const file = join(dir, "agenda.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "old1",
            title: "LegacyAgendaCanary",
            start: TOMORROW.toISOString(),
            end: null,
            allDay: false,
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    );
    const agenda = new Agenda({ file, sources: () => [], encryptedStore: enc });
    await agenda.add("CanaryAgendaBiopsy", TOMORROW, null, false);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, "agenda.enc"))).toBe(true);
    expect(holding(dir, "Canary")).toEqual([]);

    const again = new Agenda({ file, sources: () => [], encryptedStore: enc });
    const titles = (await again.between(new Date(), new Date(TOMORROW.getTime() + 3_600_000))).items
      .map((entry) => entry.title)
      .sort();
    expect(titles).toEqual(["CanaryAgendaBiopsy", "LegacyAgendaCanary"]);
  });

  it("noticed routines: kept as routines.enc, and an older routines.json moved in", async () => {
    const { dir, enc } = await sealedDir();
    const file = join(dir, "routines.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        seen: { old: { title: "LegacyRoutineCanary", at: [new Date().toISOString()] } },
        offered: [],
      }),
    );
    const routines = new RoutineWatch(file, { encryptedStore: enc });
    await routines.load();
    await routines.note("new", "Check the CanaryRoutinePayslip", new Date().toISOString());
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, "routines.enc"))).toBe(true);
    expect(holding(dir, "Canary")).toEqual([]);
    const text = (await enc.readEncrypted("routines.enc")).toString("utf8");
    expect(text).toContain("LegacyRoutineCanary");
    expect(text).toContain("CanaryRoutinePayslip");
  });

  it("the offline outbox: kept as offline-outbox.enc, and an older one moved in", async () => {
    const { dir, enc } = await sealedDir();
    const file = join(dir, "offline-outbox.json");
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "old1",
          idempotencyKey: "old",
          kind: "web_request",
          payload: { url: "https://example.invalid/LegacyOutboxCanary" },
          createdAt: new Date().toISOString(),
          attempts: 0,
        },
      ]),
    );
    const outbox = new OfflineCoordinator({ outboxFile: file, encryptedStore: enc });
    await outbox.enqueueDeferredJob({
      kind: "web_request",
      payload: { url: "https://example.invalid/CanaryOutboxClinic" },
    });
    expect(existsSync(file)).toBe(false);
    expect(holding(dir, "Canary")).toEqual([]);

    const again = new OfflineCoordinator({ outboxFile: file, encryptedStore: enc });
    expect((await again.listOutbox()).map((job) => job.payload["url"])).toEqual([
      "https://example.invalid/LegacyOutboxCanary",
      "https://example.invalid/CanaryOutboxClinic",
    ]);
  });

  it("compiled skills: kept as compiled-skills.enc", async () => {
    const { dir, enc } = await sealedDir();
    const file = join(dir, "compiled-skills.json");
    const at = new Date().toISOString();
    const skill: CompiledSkill = {
      id: "canary-skill",
      name: "CanarySkillPharmacy",
      slug: "canary-skill",
      description: "Orders the usual from the CanarySkillPharmacy",
      params: [],
      steps: [{ tool: "open_app", argsTemplate: { name: "CanarySkillArg" }, capability: "apps" }],
      requiredCapabilities: ["apps"],
      status: "proposed",
      verifiedRuns: 0,
      createdAt: at,
      updatedAt: at,
      ratifiedAt: null,
      driftReason: null,
      sayings: [],
    };
    const skills = new CompiledSkillStore(file, { encryptedStore: enc });
    await skills.load();
    await skills.propose(skill);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, "compiled-skills.enc"))).toBe(true);
    expect(holding(dir, "Canary")).toEqual([]);

    const again = new CompiledSkillStore(file, { encryptedStore: enc });
    await again.load();
    expect(again.get("canary-skill")?.name).toBe("CanarySkillPharmacy");
  });

  describe("missions", () => {
    function deps(file: string, enc: EncryptedStore, over: Partial<MissionDeps> = {}): MissionDeps {
      return {
        file,
        encryptedStore: enc,
        judge: () => Promise.resolve({ decision: "allow" }),
        fingerprint: (step) => `${step.where}:${step.command}`,
        run: () =>
          Promise.resolve({
            ok: true,
            output: "CanaryMissionOutput: 3 files",
            artifacts: [{ name: "report.txt", content: "CanaryMissionArtifact line" }],
          }),
        ask: () => Promise.resolve({ allowed: true, by: { from: "pc" } }),
        tell: () => undefined,
        lookAgainMs: 20,
        retryAfterMs: 20,
        ...over,
      };
    }

    function mission(title: string): DurableMission {
      const made = planMission(
        { title, steps: [{ title: "Look", command: "echo CanaryMissionCommand" }] },
        [],
        new Date(),
      );
      if ("problem" in made) throw new Error(made.problem);
      return made.mission;
    }

    async function until(what: () => boolean): Promise<void> {
      for (let waited = 0; waited < 400; waited += 1) {
        if (what()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("never happened");
    }

    it("keeps missions and each step's output sealed, readable again, and drops them together", async () => {
      const { dir, enc } = await sealedDir();
      const file = join(dir, "missions.json");
      const board = new MissionBoard(deps(file, enc));
      cleanups.push(() => board.dispose());
      await board.load();
      const added = await board.add(mission("CanaryMissionTitle"));
      await until(() => board.get(added.id)?.state === "completed");
      await board.whenSaved();
      await board.dispose();

      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(dir, "mission-artifacts"))).toBe(false);
      expect(holding(dir, "Canary")).toEqual([]);
      const sealedNames = readdirSync(dir).filter((n) => n.startsWith("mission-artifact."));
      expect(sealedNames).toHaveLength(2);

      const again = new MissionBoard(deps(file, enc));
      cleanups.push(() => again.dispose());
      await again.load();
      const kept = again.get(added.id);
      expect(kept?.title).toBe("CanaryMissionTitle");
      const texts = await Promise.all(
        (kept?.steps[0]?.artifacts ?? []).map((a) => again.readArtifact(added.id, a.id)),
      );
      expect(texts).toEqual(["CanaryMissionOutput: 3 files", "CanaryMissionArtifact line"]);
      await again.dispose();

      // A file name that steps outside the store is refused.
      const saved = JSON.parse((await enc.readEncrypted("missions.enc")).toString("utf8")) as {
        missions: DurableMission[];
      };
      const artifact = saved.missions[0]?.steps[0]?.artifacts?.[0];
      if (!artifact) throw new Error("expected a saved artifact");
      artifact.file = "../../etc/passwd";
      await enc.writeEncrypted("missions.enc", JSON.stringify(saved));
      const third = new MissionBoard(deps(file, enc));
      cleanups.push(() => third.dispose());
      await third.load();
      expect(await third.readArtifact(added.id, artifact.id)).toBeNull();
    });

    it("moves an older missions.json and its plain step outputs in, and seals an unreadable copy", async () => {
      const { dir, enc } = await sealedDir();
      const file = join(dir, "missions.json");
      // What an older version left: the missions and a step's output in plain files.
      const plain = new MissionBoard({ ...deps(file, enc), encryptedStore: undefined });
      await plain.load();
      const added = await plain.add(mission("LegacyMissionCanary"));
      await until(() => plain.get(added.id)?.state === "completed");
      await plain.whenSaved();
      await plain.dispose();
      expect(holding(dir, "Canary").sort()).toEqual(
        [
          "missions.json",
          ...readdirSync(join(dir, "mission-artifacts", added.id)).map((n) =>
            join("mission-artifacts", added.id, n),
          ),
        ].sort(),
      );

      const board = new MissionBoard(deps(file, enc));
      cleanups.push(() => board.dispose());
      await board.load();
      expect(board.get(added.id)?.title).toBe("LegacyMissionCanary");
      const texts = await Promise.all(
        (board.get(added.id)?.steps[0]?.artifacts ?? []).map((a) =>
          board.readArtifact(added.id, a.id),
        ),
      );
      expect(texts).toEqual(["CanaryMissionOutput: 3 files", "CanaryMissionArtifact line"]);
      await board.dispose();
      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(dir, "mission-artifacts"))).toBe(false);
      expect(holding(dir, "Canary")).toEqual([]);

      // A missions file part of which cannot be read: the copy kept of it is sealed too.
      await enc.writeEncrypted(
        "missions.enc",
        JSON.stringify({ version: 1, missions: [{ broken: "CanaryUnreadableMission" }] }),
      );
      const third = new MissionBoard(deps(file, enc));
      cleanups.push(() => third.dispose());
      await third.load();
      expect(existsSync(`${file}.bad`)).toBe(false);
      expect(existsSync(join(dir, "missions.json.bad.enc"))).toBe(false);
      // The file is kept aside when the board next writes, and the copy stays sealed.
      const damaged = readFileSync(join(dir, "missions.enc"));
      await third.add(mission("CanaryNewMission"));
      await third.whenSaved();
      await third.dispose();
      const aside = readdirSync(dir).filter((n) => n.startsWith("missions.enc.unopened-"));
      expect(aside).toHaveLength(1);
      expect(readFileSync(join(dir, aside[0] ?? "")).equals(damaged)).toBe(true);
      expect(holding(dir, "Canary")).toEqual([]);
    });

    it("keeps a missions file that does not open aside, and seals every plain step output", async () => {
      const { dir, enc } = await sealedDir();
      const file = join(dir, "missions.json");
      // Step output an older version kept for a mission the board no longer names.
      await mkdir(join(dir, "mission-artifacts", "m-orphan"), { recursive: true });
      await writeFile(join(dir, "mission-artifacts", "m-orphan", "output.txt"), "CanaryOrphanOut");
      // Her data was first sealed with it there: it is hers (`sealedSince.ts`).
      establishSealedSince(enc, { sealedBefore: false });
      // A full plain copy an older version's interrupted save left behind.
      await writeFile(`${file}.1a2b3c4d.tmp`, "CanaryStrayTemporary");
      // A sealed missions file that no longer opens.
      await enc.writeEncrypted("missions.enc", JSON.stringify({ version: 1, missions: [] }));
      const damaged = readFileSync(join(dir, "missions.enc"));
      damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 0xff;
      await writeFile(join(dir, "missions.enc"), damaged);

      const board = new MissionBoard(deps(file, enc));
      cleanups.push(() => board.dispose());
      await board.load();
      expect(board.list()).toEqual([]);
      const added = await board.add(mission("CanaryNewMission"));
      await until(() => board.get(added.id)?.state === "completed");
      await board.whenSaved();
      await board.dispose();

      // What did not open is kept, byte for byte, beside the new list.
      const aside = readdirSync(dir).filter((n) => n.startsWith("missions.enc.unopened-"));
      expect(aside).toHaveLength(1);
      expect(readFileSync(join(dir, aside[0] ?? "")).equals(damaged)).toBe(true);
      const saved = JSON.parse((await enc.readEncrypted("missions.enc")).toString("utf8")) as {
        missions: DurableMission[];
      };
      expect(saved.missions.map((m) => m.title)).toEqual(["CanaryNewMission"]);
      // The orphaned output is sealed, not lost; nothing is left in plain text.
      expect(
        (await enc.readEncrypted("mission-artifact.m-orphan.output.txt.enc")).toString("utf8"),
      ).toBe("CanaryOrphanOut");
      expect(existsSync(join(dir, "mission-artifacts"))).toBe(false);
      expect(existsSync(`${file}.1a2b3c4d.tmp`)).toBe(false);
      expect(holding(dir, "Canary")).toEqual([]);
    });
  });

  it("without a store each stays the plain file it was", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-plain-lists-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(dir, { recursive: true });
    const routines = new RoutineWatch(join(dir, "routines.json"));
    await routines.load();
    await routines.note("x", "PlainRoutine", new Date().toISOString());
    expect(statSync(join(dir, "routines.json")).isFile()).toBe(true);
    expect(holding(dir, "PlainRoutine")).toEqual(["routines.json"]);
  });
});
