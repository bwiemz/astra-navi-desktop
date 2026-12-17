import { describe, expect, it } from "vitest";
import { onBranch } from "../src/core/buildWatchPolicy.ts";
import {
  buildName,
  errorSignature,
  formatDuration,
  storyLine,
  whenWords,
} from "../src/core/stories.ts";
import { isPlaceholderBranch } from "../src/shared/branchPlaceholder.ts";

const NOW = new Date("2026-12-16T12:00:00Z");

describe("errorSignature", () => {
  it("same error at another line has the same signature", () => {
    const a = errorSignature({ file: "Inv.cpp", text: "C2065 'Foo': undeclared identifier (142)" });
    const b = errorSignature({ file: "Inv.cpp", text: "C2065 'Foo': undeclared identifier (9)" });
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("same error under another absolute path has the same signature", () => {
    const a = errorSignature({
      file: "C:\\One\\Source\\Inv.cpp",
      text: "cannot open C:\\One\\Source\\Inv.h",
    });
    const b = errorSignature({
      file: "D:/Two/Source/Inv.cpp",
      text: "cannot open D:/Two/Source/Inv.h",
    });
    expect(a).toBe(b);
  });

  it("run numbers in the message don't change the signature", () => {
    const a = errorSignature({ file: "a.cpp", text: "build 12 failed after 340 ms" });
    const b = errorSignature({ file: "a.cpp", text: "build 13 failed after 91 ms" });
    expect(a).toBe(b);
  });

  it("TS2304 'Foo' and 'Bar' in the same file differ", () => {
    const a = errorSignature({ file: "a.ts", text: "TS2304 Cannot find name 'Foo'" });
    const b = errorSignature({ file: "a.ts", text: "TS2304 Cannot find name 'Bar'" });
    expect(a).not.toBe(b);
  });

  it("same message in another file differs", () => {
    const a = errorSignature({ file: "a.cpp", text: "C2065 'Foo': undeclared identifier" });
    const b = errorSignature({ file: "b.cpp", text: "C2065 'Foo': undeclared identifier" });
    expect(a).not.toBe(b);
  });

  it("uses item.code when the text has none", () => {
    const sig = errorSignature({
      code: "C2065",
      file: "Inventory.cpp",
      text: "'FInventorySlot': undeclared identifier",
    });
    expect(sig?.startsWith("C2065|inventory.cpp|")).toBe(true);
  });

  it("signature without code keeps quoted identifiers", () => {
    const sig = errorSignature({ file: "a.cpp", text: "no member named 'Bar' in `Baz`" });
    const other = errorSignature({ file: "a.cpp", text: "no member named 'Qux' in `Baz`" });
    expect(sig).toContain("bar");
    expect(sig).toContain("baz");
    expect(sig?.startsWith("|a.cpp|")).toBe(true);
    expect(sig).not.toBe(other);
  });

  it("an empty code falls back to the code in the text", () => {
    const sig = errorSignature({ code: "", text: "TS2304: Cannot find name 'Foo'", file: "a.ts" });
    expect(sig?.startsWith("TS2304|a.ts|")).toBe(true);
  });

  it("a quoted path is kept as its base name", () => {
    const a = errorSignature({
      file: "a.cpp",
      text: "fatal error C1083: Cannot open include file: 'C:\\a\\b\\Foo.h'",
    });
    const b = errorSignature({
      file: "a.cpp",
      text: "fatal error C1083: Cannot open include file: 'D:\\other\\Foo.h'",
    });
    const c = errorSignature({
      file: "a.cpp",
      text: "fatal error C1083: Cannot open include file: '/home/u/p/Foo.h'",
    });
    expect(a).toContain("foo.h");
    expect(a).toBe(b);
    expect(a).toBe(c);
  });

  // R70b, pins errorSignature in stories.ts: a quoted token holding a separator drops its trailing
  // separators, then keeps its base name, case-folded; one made only of separators stays as it is.
  it("a quoted token ending in a separator keeps its last name, case-folded", () => {
    const op = errorSignature({ file: "a.cpp", text: "no match for 'operator/'" });
    const src = errorSignature({ file: "a.cpp", text: "cannot open 'src/'" });
    expect(op).toBe("|a.cpp|no match for operator");
    expect(src).toBe("|a.cpp|cannot open src");
    expect(errorSignature({ file: "a.cpp", text: "cannot open 'lib\\'" })).toBe(
      "|a.cpp|cannot open lib",
    );
    expect(errorSignature({ file: "a.cpp", text: "cannot open 'lib/'" })).not.toBe(src);
    expect(errorSignature({ file: "a.cpp", text: "cannot open 'SRC/'" })).toBe(src);
    expect(errorSignature({ file: "a.cpp", text: "cannot open 'Source/Orbit/Foo.h'" })).toBe(
      "|a.cpp|cannot open foo.h",
    );
    expect(errorSignature({ file: "a.cpp", text: "cannot open '/'" })).toBe("|a.cpp|cannot open /");
  });

  // R70b: no absolute path is stored but match.root (spec :209), so a quoted folder keeps only
  // its last name, and the same error under another prefix has the same signature (spec :174).
  it("a quoted absolute folder keeps only its last name", () => {
    const windows = errorSignature({
      file: "a.cpp",
      text: "cannot write 'C:\\Users\\Mary\\Proj\\Intermediate\\'",
    });
    const posix = errorSignature({ file: "a.cpp", text: "cannot write '/home/x/proj/src/'" });
    expect(windows).toBe("|a.cpp|cannot write intermediate");
    expect(posix).toBe("|a.cpp|cannot write src");
    for (const parent of ["users", "mary", "home"]) {
      expect(windows).not.toContain(parent);
      expect(posix).not.toContain(parent);
    }
  });

  it("the same error quoting a folder under another prefix has the same signature", () => {
    const a = errorSignature({
      file: "a.cpp",
      text: "cannot write 'C:\\a\\Proj\\Intermediate\\'",
    });
    const b = errorSignature({ file: "a.cpp", text: "cannot write '/b/Proj/Intermediate/'" });
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("all-empty item gives null", () => {
    expect(errorSignature({ text: "" })).toBeNull();
    expect(errorSignature({ text: "  42  " })).toBeNull();
  });
});

describe("the callback line", () => {
  const base = {
    savedAt: "2026-12-15T12:00:00Z",
    evidence: { branch: "feat/ui" },
    hard: { redForMs: 40 * 60_000 },
  };

  it("line with fix words quotes them", () => {
    expect(storyLine({ ...base, fix: "forward-declared X" }, NOW)).toBe(
      `You've hit this before (Dec 15, feat/ui). What got it passing, in your words: "forward-declared X"`,
    );
  });

  it("line without fix says it wasn't recorded and lists no steps", () => {
    const line = storyLine({ ...base, fix: null }, NOW);
    expect(line).toContain("What fixed it wasn't recorded.");
    expect(line).toContain("it passed 40 minutes later");
    expect(line).not.toMatch(/because|fixed by|switched/);
  });

  // R68, pins storyLine in stories.ts: a branch the watch didn't know is never said as a name.
  it("a placeholder branch is left out of the line, with fix words and without", () => {
    for (const branch of ["-", "unknown", "historical_mismatch"]) {
      const story = { ...base, evidence: { branch } };
      expect(storyLine({ ...story, fix: "forward-declared X" }, NOW)).toBe(
        `You've hit this before (Dec 15). What got it passing, in your words: "forward-declared X"`,
      );
      expect(storyLine({ ...story, fix: null }, NOW)).toBe(
        "You've hit this before (Dec 15): it passed 40 minutes later. What fixed it wasn't recorded.",
      );
    }
  });

  it("a real branch keeps the line as it was", () => {
    expect(storyLine({ ...base, fix: null }, NOW)).toBe(
      "You've hit this before (Dec 15, feat/ui): it passed 40 minutes later. What fixed it wasn't recorded.",
    );
  });
});

describe("isPlaceholderBranch (R68)", () => {
  it('is exactly "-", "unknown" and "historical_mismatch"', () => {
    for (const branch of ["-", "unknown", "historical_mismatch"]) {
      expect(isPlaceholderBranch(branch)).toBe(true);
    }
    for (const branch of ["main", "feat/ui", "Unknown", "--", "unknown-fix", ""]) {
      expect(isPlaceholderBranch(branch)).toBe(false);
    }
  });

  it("onBranch says nothing for a placeholder and names a real branch", () => {
    for (const branch of ["-", "unknown", "historical_mismatch"]) expect(onBranch(branch)).toBe("");
    expect(onBranch("main")).toBe(" on main");
  });
});

describe("formatDuration", () => {
  it("rounds to whole minutes, hours or days", () => {
    expect(formatDuration(10_000)).toBe("a minute");
    expect(formatDuration(60_000)).toBe("1 minute");
    expect(formatDuration(40 * 60_000)).toBe("40 minutes");
    expect(formatDuration(60 * 60_000)).toBe("1 hour");
    expect(formatDuration(2 * 3_600_000)).toBe("2 hours");
    expect(formatDuration(24 * 3_600_000)).toBe("1 day");
    expect(formatDuration(3 * 86_400_000)).toBe("3 days");
  });
});

describe("whenWords", () => {
  it("names the project and target", () => {
    expect(whenWords("Resonant", "Editor")).toContain("Resonant");
  });

  // R75, pins whenWords' use of buildName in stories.ts.
  it("does not say the project's name twice", () => {
    expect(whenWords("Orbit", "OrbitEditor")).toBe(
      "When the Orbit Editor build fails with one of these errors again. The branch and the toolchain don't matter.",
    );
    expect(whenWords("Orbit", "Orbit")).toBe(
      "When the Orbit build fails with one of these errors again. The branch and the toolchain don't matter.",
    );
  });
});

describe("buildName (R75)", () => {
  it("drops a leading project name from the target, case-insensitive", () => {
    expect(buildName("Orbit", "OrbitEditor")).toBe("Orbit Editor");
    expect(buildName("Orbit", "orbitServer")).toBe("Orbit Server");
    expect(buildName("orbit", "OrbitEditor")).toBe("orbit Editor");
  });

  it("a target equal to the project is the project alone", () => {
    expect(buildName("Orbit", "Orbit")).toBe("Orbit");
    expect(buildName("Orbit", "ORBIT")).toBe("Orbit");
  });

  it("a target without the prefix stays as it is", () => {
    expect(buildName("Orbit", "Editor")).toBe("Orbit Editor");
    expect(buildName("Orbit", "ShaderCompileWorker")).toBe("Orbit ShaderCompileWorker");
  });

  // R75b, pins buildName's word boundary in stories.ts: the project's name is dropped only where
  // the target's next word starts (an uppercase letter, a digit, or one -, _ or space).
  it("drops the project's name only at a word boundary", () => {
    expect(whenWords("Orbit", "OrbitEditor")).toContain("the Orbit Editor build");
    expect(whenWords("Orbit", "Orbit")).toContain("the Orbit build");
    expect(buildName("Orbit", "OrbitEditor")).toBe("Orbit Editor");
    expect(buildName("Orbit", "Orbit2Server")).toBe("Orbit 2Server");
    expect(buildName("Orbit", "Orbit-Server")).toBe("Orbit Server");
    expect(buildName("Orbit", "Orbit_Server")).toBe("Orbit Server");
    expect(buildName("Orbit", "Orbit Server")).toBe("Orbit Server");
    expect(buildName("Orbit", "Orbit")).toBe("Orbit");
  });

  it("keeps the whole target when the project's name ends mid-word: Orbital", () => {
    expect(buildName("Orbit", "Orbital")).toBe("Orbit Orbital");
    expect(whenWords("Orbit", "Orbital")).toContain("the Orbit Orbital build");
  });

  it("keeps the whole target when it is all lowercase: orbiteditor", () => {
    expect(buildName("Orbit", "orbiteditor")).toBe("Orbit orbiteditor");
    expect(whenWords("Orbit", "orbiteditor")).toContain("the Orbit orbiteditor build");
  });

  it("keeps the whole target when a separator has nothing after it", () => {
    expect(buildName("Orbit", "Orbit-")).toBe("Orbit Orbit-");
  });
});
