import { describe, expect, it } from "vitest";
import {
  capDetail,
  detailFromDiagnostic,
  detailFromTestFailure,
  detailFromUnrealError,
} from "../src/core/detailItems.ts";
import type { IdeDiagnostic } from "../src/core/ideBridge.ts";
import { parseUnrealBuildLog, type UnrealBuildError } from "../src/core/unrealBuildWatch.ts";
import { cardHoldsError, type DetailItem } from "../src/shared/ipc.ts";

function unrealError(over: Partial<UnrealBuildError> = {}): UnrealBuildError {
  return {
    file: "C:\\Proj\\Source\\Inv.cpp",
    relativeFile: "Source/Inv.cpp",
    line: 142,
    column: 7,
    message: "use of undeclared identifier 'Foo'",
    phase: "Compile",
    inProject: true,
    rawLine: "",
    ...over,
  };
}

function diag(over: Partial<IdeDiagnostic> = {}): IdeDiagnostic {
  return {
    file: "/p/a.ts",
    line: 3,
    column: 1,
    endLine: 3,
    endColumn: 5,
    severity: "error",
    message: "boom",
    ...over,
  };
}

describe("detail items", () => {
  it("an Unreal error keeps its words, its project file and its absolute path", () => {
    const item = detailFromUnrealError(unrealError(), "C:\\Proj");
    expect(item).toMatchObject({
      source: "build",
      file: "Source/Inv.cpp",
      line: 142,
      column: 7,
      text: "use of undeclared identifier 'Foo'",
      severity: "error",
      openPath: "C:\\Proj\\Source\\Inv.cpp",
      root: "C:\\Proj",
    });
  });

  it("an Unreal error with no file has no file and no path", () => {
    const item = detailFromUnrealError(unrealError({ file: "", relativeFile: undefined }));
    expect(item.file).toBeUndefined();
    expect(item.openPath).toBeUndefined();
    expect(item.root).toBeUndefined();
  });

  it("text is cleaned and capped", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
    const item = detailFromUnrealError(
      unrealError({ message: `key ${secret} bad \u202Eevil ${"x".repeat(700)}` }),
    );
    expect(item.text).not.toContain(secret);
    expect(item.text).not.toContain("\u202E");
    expect(item.text.length).toBeLessThanOrEqual(500);
  });

  // BiDi and zero-width characters from a log, an IDE or a plugin would spoof the name on the card.
  const SPOOF = "\u202E\u200B";

  it("an Unreal error's shown file is cleaned; its open path stays raw", () => {
    const raw = `C:\\Proj\\Source\\In${SPOOF}v.cpp`;
    const item = detailFromUnrealError(
      unrealError({ file: raw, relativeFile: `Source/In${SPOOF}v.cpp\r\n\t` }),
    );
    expect(item.file).toBe("Source/Inv.cpp");
    expect(item.openPath).toBe(raw);
    const named = detailFromUnrealError(unrealError({ file: raw, relativeFile: undefined }));
    expect(named.file).toBe("Inv.cpp");
    expect(named.openPath).toBe(raw);
  });

  it("an IDE error's shown file is cleaned; its open path stays raw", () => {
    const raw = `/home/u/proj/src/a${SPOOF}.ts`;
    const item = detailFromDiagnostic(diag({ file: raw }), ["/home/u/proj"]);
    expect(item?.file).toBe("src/a.ts");
    expect(item?.openPath).toBe(raw);
    expect(detailFromDiagnostic(diag({ file: `src/a${SPOOF}\t.ts` }))?.file).toBe("src/a.ts");
  });

  it("a test failure's shown file is cleaned; its open path stays raw", () => {
    const raw = `/p/a${SPOOF}.test.ts`;
    const item = detailFromTestFailure({ name: "t", file: raw, line: 2, message: "m" });
    expect(item.file).toBe("a.test.ts");
    expect(item.openPath).toBe(raw);
  });

  it("only IDE errors make items", () => {
    expect(detailFromDiagnostic(diag({ severity: "warning" }))).toBeNull();
    expect(detailFromDiagnostic(diag({ severity: "info" }))).toBeNull();
    expect(detailFromDiagnostic(diag())).toMatchObject({
      source: "diagnostics",
      file: "a.ts",
      line: 3,
      column: 1,
      text: "boom",
      severity: "error",
      openPath: "/p/a.ts",
    });
  });

  it("a file under a root shows its root-relative path, the longest root winning", () => {
    const d = diag({ file: "/home/u/proj/src/a.ts" });
    expect(detailFromDiagnostic(d, ["/home/u/proj"])).toMatchObject({
      file: "src/a.ts",
      openPath: "/home/u/proj/src/a.ts",
    });
    expect(detailFromDiagnostic(d, ["/home/u", "/home/u/proj/"])?.file).toBe("src/a.ts");
    const f = detailFromTestFailure({ name: "t", file: "/home/u/proj/t/a.test.ts", message: "m" }, [
      "/home/u/proj",
    ]);
    expect(f.file).toBe("t/a.test.ts");
  });

  it("a file outside every root, or with no roots, shows only its name", () => {
    const d = diag({ file: "/home/u/other/src/a.ts" });
    expect(detailFromDiagnostic(d, ["/home/u/proj"])).toMatchObject({
      file: "a.ts",
      openPath: "/home/u/other/src/a.ts",
    });
    expect(detailFromDiagnostic(d)?.file).toBe("a.ts");
    expect(detailFromDiagnostic(diag({ file: "/home/u/projx/a.ts" }), ["/home/u/proj"])?.file).toBe(
      "a.ts",
    );
  });

  it("a relative file stays as given and has no open path", () => {
    const item = detailFromDiagnostic(diag({ file: "src/a.ts" }), ["/p"]);
    expect(item?.file).toBe("src/a.ts");
    expect(item?.openPath).toBeUndefined();
  });

  it("a Windows path under a Windows root", () => {
    const item = detailFromDiagnostic(diag({ file: "C:\\Users\\Me\\proj\\src\\a.ts" }), [
      "c:\\users\\me\\proj",
    ]);
    expect(item).toMatchObject({
      file: "src/a.ts",
      openPath: "C:\\Users\\Me\\proj\\src\\a.ts",
    });
    expect(detailFromDiagnostic(diag({ file: "C:\\Users\\Me\\x\\a.ts" }))?.file).toBe("a.ts");
  });

  it("a test failure with no file", () => {
    const item = detailFromTestFailure({ name: "adds", message: "expected 3, got 4" });
    expect(item.source).toBe("tests");
    expect(item.file).toBeUndefined();
    expect(item.openPath).toBeUndefined();
    expect(item.text).toContain("expected 3, got 4");
  });

  it("a test failure with a file and line keeps them", () => {
    const item = detailFromTestFailure({
      name: "adds",
      file: "/p/a.test.ts",
      line: 9,
      message: "nope",
    });
    expect(item).toMatchObject({ file: "a.test.ts", line: 9, openPath: "/p/a.test.ts" });
  });

  it("an MSVC location keeps its file and line", () => {
    const parsed = parseUnrealBuildLog("C:\\Proj\\Source\\Inv.cpp(142): error C2065: 'Foo'", {
      projectDir: "C:\\Proj",
    });
    const first = parsed.firstError;
    expect(first).not.toBeNull();
    const item = detailFromUnrealError(first as UnrealBuildError);
    expect(item.file).toMatch(/Inv\.cpp$/);
    expect(item.line).toBe(142);
  });

  it("capped at 5, errors first, duplicates once", () => {
    const mk = (n: number, severity: "error" | "warning"): DetailItem => ({
      source: "build",
      file: "a.cpp",
      line: n,
      text: `t${n}`,
      severity,
    });
    const items = [
      mk(1, "warning"),
      mk(2, "warning"),
      mk(3, "error"),
      mk(3, "error"),
      mk(4, "error"),
      mk(5, "error"),
      mk(6, "error"),
      mk(7, "error"),
    ];
    const { items: out, more } = capDetail(items);
    expect(out).toHaveLength(5);
    expect(out.every((i) => i.severity === "error")).toBe(true);
    expect(out.map((i) => i.line)).toEqual([3, 4, 5, 6, 7]);
    expect(more).toBe(2);
  });

  it("small lists pass through with nothing more", () => {
    expect(capDetail([])).toEqual({ items: [], more: 0 });
  });

  it("detailFromUnrealError copies the error code", () => {
    expect(detailFromUnrealError(unrealError({ code: "C2065" })).code).toBe("C2065");
    expect(detailFromUnrealError(unrealError())).not.toHaveProperty("code");
  });

  it("a card of resolved items holds no error", () => {
    const item: DetailItem = { source: "build", text: "x", severity: "error", resolved: true };
    expect(cardHoldsError([item])).toBe(false);
    expect(cardHoldsError([item, { source: "build", text: "y", severity: "error" }])).toBe(true);
  });

  // R78, pins capDetail's rank in detailItems.ts: resolved items rank after held errors and
  // warnings, so a green-again card's fixed items never push a current error into `more`.
  it("a fixed item never pushes a held error or a warning off the card", () => {
    const fixed = (n: number): DetailItem => ({
      source: "build",
      file: "a.cpp",
      line: n,
      text: `fixed ${n}`,
      severity: "error",
      resolved: true,
    });
    const held: DetailItem = { source: "build", file: "b.cpp", line: 1, text: "held" };
    const warning: DetailItem = { ...held, text: "warned", severity: "warning" };
    const five = [1, 2, 3, 4, 5].map(fixed);

    const { items, more } = capDetail([...five, held]);
    expect(items).toEqual([held, ...five.slice(0, 4)]);
    expect(more).toBe(1);

    const withWarning = capDetail([...five, warning, held]);
    expect(withWarning.items).toEqual([held, warning, ...five.slice(0, 3)]);
    expect(withWarning.more).toBe(2);

    // A card of fixed items only keeps their order.
    expect(capDetail(five)).toEqual({ items: five, more: 0 });
  });
});
