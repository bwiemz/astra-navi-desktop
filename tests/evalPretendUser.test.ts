/**
 * An eval run gives her the pretend machine's user, never the real one. Every report keeps what
 * she said and did; told the real login name and home folder, she used them in her tool calls
 * ("find /home/<real name> -name ...") and they ended up in each report.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WORLD_USER, worldEnvironment } from "../evals/world.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("what an eval run tells her about the user", () => {
  it("names the pretend user and home folder, and neither of the real ones", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "astranavi-eval-user-"));
    made.push(workspace);
    const detected = await detectEnvironment(workspace);
    const told = worldEnvironment(detected);

    expect(told).toMatchObject({ ...WORLD_USER, workspace });
    const prompt = buildSystemPrompt(told, "", "en", 1);
    expect(prompt).toContain(WORLD_USER.home);
    expect(prompt).not.toContain(homedir());
    // A one-letter login name would be found in any prompt; a real one is not.
    if (userInfo().username.length > 2) expect(prompt).not.toContain(userInfo().username);

    // What the real machine's description would have told her.
    expect(buildSystemPrompt(detected, "", "en", 1)).toContain(homedir());
  });
});
