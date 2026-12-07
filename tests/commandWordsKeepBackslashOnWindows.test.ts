/**
 * On Windows her commands run in cmd.exe, where a backslash is a path separator kept as
 * written. Several rules read a command's words by a POSIX shell's rules, which take it for an
 * escape: there `rmdir /s /q C:\Windows` wiped `C:Windows`, a name in her folder, so it was
 * not dangerous, while the same line with the path in double quotes was; and reading
 * `C:\Users\<name>\.ssh\id_rsa` was not a private read. The same file must get the same
 * verdict however it is quoted, where cmd.exe names the same file. Here `node:path` is Windows'
 * and so is the platform, as on a Windows PC.
 */
import type * as NodePath from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const realPlatform = vi.hoisted(() => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  return descriptor;
});

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import { buildActionPreview, toolVerdict, TOOLS } from "../src/core/permissions.ts";
import { classifyCommand, classifyToolSequenceRole } from "../src/core/riskRules.ts";

beforeEach(() => {
  vi.stubEnv("PATH", "C:\\Windows\\System32");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

/** Nothing here exists: the rules name these paths without finding them. */
const CONTEXT = { workspace: "C:\\Users\\tester\\ws", home: "C:\\Users\\tester" };

describe("a command's words on Windows keep their backslashes", () => {
  it("stands in Windows' node:path and platform", () => {
    expect(sep).toBe("\\");
    expect(process.platform).toBe("win32");
  });

  it("takes a wipe of a system or home folder for dangerous however the path is quoted", async () => {
    for (const path of ["C:\\Windows", "C:\\Users", "C:\\Users\\tester"]) {
      for (const command of [`rmdir /s /q ${path}`, `del /s /q ${path}`, `rm -rf ${path}`]) {
        expect(await classifyCommand(command, CONTEXT), command).toBe("dangerous");
        const quoted = command.replace(path, `"${path}"`);
        expect(await classifyCommand(quoted, CONTEXT), quoted).toBe("dangerous");
      }
    }
    // cmd.exe takes `'` for no quote: a stray one hides nothing from it, so none from the rules.
    for (const command of [
      "rmdir /s /q 'a C:\\Windows",
      "rmdir /s /q 'a C:/Windows",
      "del /s /q 'a' C:\\Users\\tester",
    ]) {
      expect(await classifyCommand(command, CONTEXT), command).toBe("dangerous");
    }
    // Her own folder's contents are hers to clear.
    expect(await classifyCommand("rmdir /s /q C:\\Users\\tester\\ws\\build", CONTEXT)).not.toBe(
      "dangerous",
    );
  });

  it("puts such a wipe every time, quoted or not", async () => {
    for (const command of ["rmdir /s /q C:\\Windows", 'rmdir /s /q "C:\\Windows"']) {
      expect(
        await toolVerdict(TOOLS.runCommand, { command, why: "t" }, CONTEXT),
        command,
      ).toMatchObject({ decision: "ask", rememberable: false, commandRisk: "dangerous" });
    }
  });

  it("takes reading a key by its Windows path for a private read, quoted or not", () => {
    for (const command of [
      "type C:\\Users\\tester\\.ssh\\id_rsa",
      'type "C:\\Users\\tester\\.ssh\\id_rsa"',
      "type C:/Users/tester/.ssh/id_rsa",
      "type 'x C:\\Users\\tester\\.ssh\\id_rsa",
    ]) {
      expect(
        classifyToolSequenceRole("run_command", { command }, { context: CONTEXT }),
        command,
      ).toMatchObject({ role: "private_read", sensitive: true });
    }
  });
});

describe("how far a command reaches, on Windows", () => {
  it("is judged in every reading of its words, as its risk is", () => {
    // cmd.exe hands `'` on as it is, and Git's setsid and env read it as a quote: to them this
    // names `/`, and runs `rm -rf /` there.
    const preview = buildActionPreview(TOOLS.runCommand, {
      command: "setsid -w env -iS'rm -rf /'",
    });
    expect(preview.irreversible).toBe(true);
    expect(preview.blastRadius).toBe("system_wide");
    // What it shows stays the words as cmd.exe hands them on.
    expect(preview.targets).toEqual(["/'"]);
  });
});
