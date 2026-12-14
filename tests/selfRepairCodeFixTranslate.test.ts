import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translateFault, translateFrame } from "../src/core/selfRepair/codeFix/translate.ts";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "code-fix-translate-"));
  await mkdir(join(root, "src/core"), { recursive: true });
  await mkdir(join(root, "out/main"), { recursive: true });
  await writeFile(join(root, "src/core/a.ts"), "export const a = 1;\n");
  await writeFile(join(root, "out/main/index.js"), "var a = 1;\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A one-segment map: generated 1:1 is `source` line 12 (0-based 11). */
async function writeMap(source: string): Promise<void> {
  await writeFile(
    join(root, "out/main/index.js.map"),
    JSON.stringify({ version: 3, sources: [source], names: [], mappings: "AAWA" }),
  );
}

const bundle = (): { path: string; line: number; column: number } => ({
  path: join(root, "out/main/index.js"),
  line: 1,
  column: 1,
});

describe("translateFrame", () => {
  it("a bundle frame maps to its src line", async () => {
    await writeMap("../../src/core/a.ts");
    expect(translateFrame(bundle(), root)).toBe("src/core/a.ts:12");
  });

  it("a src frame is used as it is", () => {
    const frame = { path: join(root, "src/core/a.ts"), line: 7, column: 3 };
    expect(translateFrame(frame, root)).toBe("src/core/a.ts:7");
  });

  it("a frame mapping into node_modules gives null", async () => {
    await writeMap("../../node_modules/zod/index.js");
    expect(translateFrame(bundle(), root)).toBeNull();
  });

  it("a missing map gives null", () => {
    expect(translateFrame(bundle(), root)).toBeNull();
  });

  it("a corrupt map gives null", async () => {
    await writeFile(join(root, "out/main/index.js.map"), "{ not json");
    expect(translateFrame(bundle(), root)).toBeNull();
  });

  it("a frame outside src and out gives null", () => {
    expect(translateFrame({ path: "/elsewhere/x.js", line: 1, column: 1 }, root)).toBeNull();
  });
});

describe("translateFault", () => {
  it("drops callers that do not translate and keeps the order of the rest", async () => {
    await writeMap("../../src/core/a.ts");
    const src = (line: number): { path: string; line: number; column: number } => ({
      path: join(root, "src/core/a.ts"),
      line,
      column: 1,
    });
    const result = translateFault(
      {
        top: bundle(),
        callers: [src(3), { path: "/elsewhere/x.js", line: 1, column: 1 }, src(9)],
      },
      root,
    );
    expect(result).toEqual({
      topFrame: "src/core/a.ts:12",
      callers: ["src/core/a.ts:3", "src/core/a.ts:9"],
    });
  });

  it("is null when the top frame does not translate", () => {
    expect(translateFault({ top: bundle(), callers: [] }, root)).toBeNull();
  });
});

describe("build config", () => {
  it("electron.vite main build writes hidden maps and keeps typescript external", async () => {
    const config = await readFile(join(import.meta.dirname, "../electron.vite.config.ts"), "utf8");
    expect(config).toContain('sourcemap: "hidden"');
    expect(config).toMatch(/external:\s*\[[^\]]*"typescript"/);
    const builder = await readFile(join(import.meta.dirname, "../electron-builder.yml"), "utf8");
    expect(builder).toContain('"!out/**/*.map"');
  });
});
