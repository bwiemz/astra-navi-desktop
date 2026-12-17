import { describe, expect, it } from "vitest";
import { findIdeWindow, ideFamilyMatches } from "../src/core/ideWindowMatch.ts";
import { layoutOf, pwin } from "./helpers/presenceWindows.ts";

const none = (): boolean => false;
const client = (ide: string, workspaces: string[], lastSeenAt = "2026-12-12T10:00:00Z") => ({
  ide,
  workspaces,
  lastSeenAt,
});

describe("ideFamilyMatches", () => {
  it("matches the VS Code family, any case and reverse-DNS form", () => {
    for (const cls of [
      "code",
      "Code",
      "code-oss",
      "codium",
      "VSCodium",
      "cursor",
      "code-insiders",
    ]) {
      expect(ideFamilyMatches("vscode", cls)).toBe(true);
    }
    expect(ideFamilyMatches("vscode", "com.visualstudio.code")).toBe(true);
    expect(ideFamilyMatches("vscode", "firefox")).toBe(false);
    expect(ideFamilyMatches("vscode", "barcode")).toBe(false);
  });

  it("matches JetBrains and Android Studio windows", () => {
    expect(ideFamilyMatches("jetbrains-rider", "jetbrains-rider")).toBe(true);
    expect(ideFamilyMatches("jetbrains-idea", "jetbrains-webstorm")).toBe(true);
    expect(ideFamilyMatches("android-studio", "android-studio")).toBe(true);
    expect(ideFamilyMatches("jetbrains-rider", "code")).toBe(false);
  });

  it("never matches neovim or unknown", () => {
    expect(ideFamilyMatches("neovim", "code")).toBe(false);
    expect(ideFamilyMatches("unknown", "code")).toBe(false);
  });
});

describe("findIdeWindow", () => {
  const a = pwin({ id: "a", app: "code", title: "other - Code", order: 5 });
  const b = pwin({ id: "b", app: "code", title: "x.ts - AI Chan - Code", order: 1 });

  it("prefers the window whose title names the workspace folder", () => {
    const got = findIdeWindow(
      layoutOf(a, b),
      [client("vscode", ["/p/AI Chan"])],
      "/p/AI Chan/src/x.ts",
      none,
    );
    expect(got?.id).toBe("b");
  });

  it("returns null for a path outside every workspace", () => {
    expect(
      findIdeWindow(layoutOf(a, b), [client("vscode", ["/p/AI Chan"])], "/elsewhere/x.ts", none),
    ).toBeNull();
  });

  it("does not match a sibling folder that shares a prefix", () => {
    expect(
      findIdeWindow(layoutOf(a, b), [client("vscode", ["/p/AI Chan"])], "/p/AI Chan2/x", none),
    ).toBeNull();
  });

  it("uses the most recently seen client when there is no path", () => {
    const rider = pwin({ id: "r", app: "jetbrains-rider" });
    const got = findIdeWindow(
      layoutOf(a, rider),
      [
        client("vscode", ["/p/one"], "2026-12-12T09:00:00Z"),
        client("jetbrains-rider", ["/p/two"], "2026-12-12T11:00:00Z"),
      ],
      null,
      none,
    );
    expect(got?.id).toBe("r");
  });

  it("falls back to active, then the window highest in the pile", () => {
    const c = pwin({ id: "c", app: "code", order: 9 });
    const d = pwin({ id: "d", app: "code", order: 2, active: true });
    expect(findIdeWindow(layoutOf(c, d), [client("vscode", ["/p"])], null, none)?.id).toBe("d");
    expect(
      findIdeWindow(layoutOf(c, { ...d, active: false }), [client("vscode", ["/p"])], null, none)
        ?.id,
    ).toBe("c");
  });

  it("matches the longest workspace", () => {
    const outer = pwin({ id: "o", app: "jetbrains-idea" });
    const inner = pwin({ id: "i", app: "code" });
    const got = findIdeWindow(
      layoutOf(outer, inner),
      [client("jetbrains-idea", ["/p"]), client("vscode", ["/p/deep"])],
      "/p/deep/f.ts",
      none,
    );
    expect(got?.id).toBe("i");
  });

  it("skips excluded and minimized windows", () => {
    expect(
      findIdeWindow(layoutOf(a, b), [client("vscode", ["/p"])], "/p/x", (w) => w.id === "b")?.id,
    ).toBe("a");
    expect(
      findIdeWindow(layoutOf({ ...a, minimized: true }), [client("vscode", ["/p"])], "/p/x", none),
    ).toBeNull();
  });

  it("finds nothing for neovim", () => {
    expect(findIdeWindow(layoutOf(a), [client("neovim", ["/p"])], "/p/x", none)).toBeNull();
  });
});

describe("findIdeWindow on Windows paths", () => {
  it("matches a lowercase-drive workspace to an uppercase-drive path, and not a sibling", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const w = pwin({ id: "w", app: "code", title: "AI Chan - Code" });
      const c = [client("vscode", ["c:\\p\\AI Chan"])];
      expect(findIdeWindow(layoutOf(w), c, "C:\\p\\AI Chan\\src\\x.ts", none)?.id).toBe("w");
      expect(findIdeWindow(layoutOf(w), c, "C:\\p\\AI Chan2\\x.ts", none)).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });
});
