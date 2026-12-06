/**
 * What one verdict on a command costs on Windows, in lookups. A Windows CI runner's PATH has
 * some fifty folders, many deep in the home folder; a verdict that walked each of them, link
 * by link, for every word of every command took over five seconds there. A verdict looks only
 * at what the command can reach: the folders a program it names is found in, not every PATH
 * folder, and each folder's way is walked once.
 *
 * Every function of `node:fs` and `node:fs/promises` is counted while one verdict is made,
 * with the platform forced to Windows and a PATH of fifty nested folders.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const watch = vi.hoisted(() => {
  const state = { on: false, calls: 0 };
  const wrapModule = (real: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(real)) {
      if (key === "default") continue;
      if (typeof value === "function" && /^[a-z]/.test(key)) {
        const fn = value as (...args: unknown[]) => unknown;
        const wrapped = function (this: unknown, ...args: unknown[]): unknown {
          if (state.on) state.calls += 1;
          return Reflect.apply(fn, this, args);
        };
        for (const prop of Reflect.ownKeys(fn)) {
          if (prop === "length" || prop === "name" || prop === "prototype") continue;
          const descriptor = Object.getOwnPropertyDescriptor(fn, prop);
          if (descriptor) Object.defineProperty(wrapped, prop, descriptor);
        }
        if (typeof (fn as unknown as { native?: unknown }).native === "function") {
          const native = (fn as unknown as { native: (...args: unknown[]) => unknown }).native;
          Object.defineProperty(wrapped, "native", {
            value: (...args: unknown[]) => {
              if (state.on) state.calls += 1;
              return native(...args);
            },
          });
        }
        out[key] = wrapped;
      } else {
        out[key] = value;
      }
    }
    if (typeof real["promises"] === "object" && real["promises"] !== null) {
      out["promises"] = wrapModule(real["promises"] as Record<string, unknown>);
    }
    out["default"] = out;
    return out;
  };
  return { state, wrapModule };
});

vi.mock("node:fs", async (importOriginal) =>
  watch.wrapModule(await importOriginal<Record<string, unknown>>()),
);
vi.mock("node:fs/promises", async (importOriginal) =>
  watch.wrapModule(await importOriginal<Record<string, unknown>>()),
);

const { toolVerdict, TOOLS } = await import("../src/core/permissions.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let root = "";
let workspace = "";
let searchPath = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "astra-verdict-cost-"));
  workspace = join(root, "ws");
  mkdirSync(workspace);
  // Fifty PATH folders, each eight folders deep, as a Windows runner's PATH has them.
  const folders: string[] = [];
  for (let n = 0; n < 50; n += 1) {
    const folder = join(root, "Users", "runner", "AppData", "Local", "Programs", `tool${n}`, "bin");
    mkdirSync(folder, { recursive: true });
    folders.push(folder);
  }
  searchPath = folders.join(";");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.stubEnv("PATH", searchPath);
  vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

async function lookupsFor(command: string): Promise<number> {
  const context = { workspace, home: join(root, "Users", "runner") };
  watch.state.calls = 0;
  watch.state.on = true;
  try {
    await toolVerdict(TOOLS.runCommand, { command }, context);
  } finally {
    watch.state.on = false;
  }
  return watch.state.calls;
}

describe("one verdict on a command, on Windows with fifty folders on PATH", () => {
  it("looks up a bounded number of names, not every PATH folder link by link", async () => {
    for (const command of ["git status", "dir /b", "git log -n 5", "Get-ChildItem -Path ./src"]) {
      const lookups = await lookupsFor(command);
      expect({ command, lookups }).toEqual({ command, lookups: expect.any(Number) });
      expect({ command, bounded: lookups <= 400 }).toEqual({ command, bounded: true });
    }
  });

  it("walks the folders on the way to her folder and to each word once, however many rules ask", async () => {
    // Every rule (private places, another machine, her own program, a planted one) asks for the
    // true name of her folder and of each word; each word here names a file that is not there,
    // so each such question walks every folder on the way to it. Once per verdict that is a few
    // lookups a word; asked again by every rule it was 167, 640 and 833 lookups for these lines
    // on a Linux machine standing in Windows, more where the temporary folder is deeper.
    // `astra` is known by its name, so no PATH folder is listed for it; the other two list them.
    for (const [command, most] of [
      ["astra skills own ./my-skill --yes", 100],
      ["del a.txt b.txt c.txt d.txt e.txt f.txt g.txt h.txt", 400],
      ["cp a.txt b.txt c.txt d.txt e.txt f.txt g.txt h.txt", 400],
    ] as const) {
      const lookups = await lookupsFor(command);
      expect({ command, lookups }).toEqual({ command, lookups: expect.any(Number) });
      expect({ command, bounded: lookups <= most }).toEqual({ command, bounded: true });
    }
  });
});
