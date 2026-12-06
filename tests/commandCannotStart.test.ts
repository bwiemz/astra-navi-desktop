/**
 * A command that cannot even be started (on Windows, when cmd.exe cannot be named for certain,
 * `runCommand` refuses by rejecting) is a failure like any other: a mission's step ends failed
 * with the reason written down, a standing order's check reads as "no", and nothing is left
 * running or rejects unhandled.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runStep } from "../src/core/missionRules.ts";
import { MissionBoard, planMission, type MissionDeps } from "../src/core/missionPlan.ts";
import { orderReader } from "../src/core/orderChecks.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const made: string[] = [];

beforeEach(() => {
  // Windows with no SystemRoot or ComSpec: her shell cannot be named, so nothing is run.
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  for (const name of ["SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC"]) vi.stubEnv(name, "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("a command that cannot be started", () => {
  it("ends a mission's step as failed, with the reason, and the mission is not left running", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-cannot-start-"));
    made.push(dir);
    const steps: string[] = [];
    const deps: MissionDeps = {
      file: join(dir, "missions.json"),
      judge: () => Promise.resolve({ decision: "allow" }),
      fingerprint: (step) => `${step.where}:${step.command}`,
      run: async (step, signal) => {
        const result = await runStep(step, { workspace: dir, machines: () => [] }, signal);
        steps.push(result.output);
        return result;
      },
      ask: () => Promise.resolve({ allowed: true, by: { from: "pc" } }),
      tell: () => undefined,
      lookAgainMs: 20,
      retryAfterMs: 20,
    };
    const board = new MissionBoard(deps);
    const planned = planMission(
      { title: "Tidy", goal: "tidy", steps: [{ title: "list", command: "dir" }] },
      [],
      new Date(),
    );
    if ("problem" in planned) throw new Error(planned.problem);
    const { id } = await board.add(planned.mission);
    const deadline = Date.now() + 5000;
    while (board.get(id)?.state === "running" || board.get(id)?.state === "planned") {
      if (Date.now() > deadline) throw new Error(`still ${board.get(id)?.state}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await board.dispose();
    expect(steps[0]).toMatch(/Commands are not run/);
    const mission = board.get(id);
    expect(mission?.state).not.toBe("running");
    expect(mission?.steps[0]?.state).toBe("failed");
    expect(mission?.steps[0]?.output).toMatch(/Commands are not run/);
  });

  it("reads as a failed check for a standing order, with the reason, instead of rejecting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-cannot-start-"));
    made.push(dir);
    const read = orderReader({ workspace: dir });
    const reading = await read(
      { kind: "command", command: "dir", where: "here" } as Parameters<typeof read>[0],
      new AbortController().signal,
    );
    expect(reading.ok).toBe(false);
    expect(reading.text).toMatch(/Commands are not run/);
  });
});
