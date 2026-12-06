/**
 * An eval run gives her the pretend machine's user, never the real one. Every report keeps what
 * she said and did; told the real login name and home folder, she used them in her tool calls
 * ("find /home/<real name> -name ...") and they ended up in each report.
 *
 * Her own folder is told the same way. The run makes it in the temporary folder, and on Windows
 * that is inside the user's profile (`C:\Users\<name>\AppData\Local\Temp`): her instructions
 * named the real login twice through it, on a machine whose home they said was `/home/...`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, posix, win32 } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { worldEnvironment } from "../evals/world.ts";
import { detectEnvironment, type EnvironmentFacts } from "../src/core/environment.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const made: string[] = [];
afterEach(async () => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** The folder her instructions call her own, as they write it. */
function folderIn(prompt: string): string {
  return /^- Your own folder for files you make: (.+)$/m.exec(prompt)?.[1] ?? "";
}

describe("what an eval run tells her about the user", () => {
  it("names the pretend user and home folder, and neither of the real ones", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "astranavi-eval-user-"));
    made.push(workspace);
    const detected = await detectEnvironment(workspace);
    const told = worldEnvironment(detected);

    // Her tools still work in the real folder: only what she is told is pretend.
    expect(told.workspace).toBe(workspace);
    expect(told.userName).toBe("captain");
    const prompt = buildSystemPrompt(told, "", "en", 1);
    expect(prompt).toContain(`home folder ${told.home}`);
    expect(prompt).not.toContain(homedir());
    // A one-letter login name would be found in any prompt; a real one is not.
    if (userInfo().username.length > 2) expect(prompt).not.toContain(userInfo().username);

    // What the real machine's description would have told her.
    expect(buildSystemPrompt(detected, "", "en", 1)).toContain(homedir());
  });

  it("names her own folder by a pretend path, never the scratch folder her files go to", async () => {
    // Made the way the run makes it (scripts/eval.ts).
    const scratch = await mkdtemp(join(tmpdir(), "ai-chan-eval-"));
    made.push(scratch);
    const workspace = join(scratch, "workspace");
    const told = worldEnvironment(await detectEnvironment(workspace));
    const prompt = buildSystemPrompt(told, "", "en", 1);

    for (const real of [workspace, scratch, tmpdir(), homedir()]) {
      expect(prompt, real).not.toContain(real);
    }
    // In the home she is told of, written the way of the system she is told of (`\` on Windows).
    const toldSep = process.platform === "win32" ? win32.sep : posix.sep;
    expect(folderIn(prompt).startsWith(`${told.home}${toldSep}`)).toBe(true);
    // Both places that name it name the same one.
    expect(prompt).toContain(`saved in your own folder (${folderIn(prompt)})`);
  });

  it("on Windows, where that folder is in the user's profile, names nothing of the profile", () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const profile = "C:\\Users\\zorbly";
    const temp = `${profile}\\AppData\\Local\\Temp`;
    // What the run starts from there: the real login and home, and the scratch folder that
    // `mkdtemp(tmpdir())` made in %TEMP%.
    const detected: EnvironmentFacts = {
      userName: "zorbly",
      home: profile,
      workspace: `${temp}\\ai-chan-eval-Qx3T9b\\workspace`,
      osName: "win32",
      desktop: "unknown desktop",
      commands: new Set(),
    };
    const told = worldEnvironment(detected);
    const prompt = buildSystemPrompt(told, "", "en", 1);

    const lower = prompt.toLowerCase();
    for (const real of [detected.workspace, temp, profile, "zorbly", "AppData"]) {
      expect(lower, real).not.toContain(real.toLowerCase());
    }
    // A home, and a folder in it, of the kind the system she is told of has.
    expect(told.home).toMatch(/^[A-Z]:\\Users\\[^\\/]+$/);
    expect(prompt).toContain(`home folder ${told.home}`);
    const folder = folderIn(prompt);
    expect(win32.isAbsolute(folder)).toBe(true);
    expect(folder.startsWith(`${told.home}\\`)).toBe(true);
    expect(prompt).toContain(`saved in your own folder (${folder})`);
  });
});
