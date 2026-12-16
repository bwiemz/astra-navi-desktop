import { describe, expect, it, vi } from "vitest";
import type { gitLinesChanged } from "../src/core/gitReadOnly";
import { formatClock, pairEvidence, rolesOf } from "../src/core/theseTwo/pairEvidence";
import type { FileAnchor, LogAnchor, Mark } from "../src/core/theseTwo/types";
import { testLimit } from "./helpers/testLimit";

const at = (h: number, m: number): number => new Date(2026, 11, 15, h, m, 0).getTime();
const WARNED = at(16, 4);
const LOG_PATH = "/work/Shooter/Saved/Logs/Shooter.log";
const SRC_PATH = "/repo/Source/Shooter/MyActor.cpp";

const WARNING_TEXT =
  "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: MyActor.cpp(118): Accessed None reading Weapon";

function logMark(
  label: "A" | "B",
  over: Partial<Mark> = {},
  anchor?: Partial<LogAnchor> | null,
): Mark {
  const base: LogAnchor = {
    kind: "log",
    path: LOG_PATH,
    shownName: "Shooter.log",
    line: 10,
    lineHash: "h",
    occurrences: 1,
    loggedAt: "2026.12.15-16.04.33:123",
    loggedAtMs: WARNED,
    frame: 42,
    category: "LogShooter",
    verbosity: "Warning",
  };
  return {
    label,
    route: "ide",
    source: "Unreal log",
    text: WARNING_TEXT,
    takenAt: 0,
    windowRect: null,
    textRect: null,
    anchor: anchor === null ? null : { ...base, ...anchor },
    stale: null,
    ...over,
  };
}

function changeMark(
  label: "A" | "B",
  over: Partial<Mark> = {},
  anchor?: Partial<FileAnchor> | null,
): Mark {
  const base: FileAnchor = {
    kind: "file",
    path: SRC_PATH,
    shownPath: "Source/Shooter/MyActor.cpp",
    startLine: 110,
    endLine: 120,
    linesHash: "x",
    branch: "main",
    commit: null,
    uncommitted: false,
    unsaved: null,
    documentVersion: null,
    side: "new",
  };
  return {
    label,
    route: "ide",
    source: "VS Code",
    text: "Reload();",
    takenAt: 0,
    windowRect: null,
    textRect: null,
    anchor: anchor === null ? null : { ...base, ...anchor },
    stale: null,
    ...over,
  };
}

type Changed = Awaited<ReturnType<typeof gitLinesChanged>>;

function deps(changed: Changed, build: number | null = null) {
  const linesChanged = vi.fn(async () => changed) as unknown as typeof gitLinesChanged &
    ReturnType<typeof vi.fn>;
  const latestBuildAt = vi.fn(() => Promise.resolve(build));
  return { linesChanged, latestBuildAt };
}

const committed = (ms: number): Changed => ({ newestCommitAt: ms, uncommitted: false });
const texts = (lines: { tag: string; text: string }[], tag?: string): string[] =>
  lines.filter((l) => tag === undefined || l.tag === tag).map((l) => l.text);

describe("rolesOf", () => {
  it("roles follow each mark's kind, not the order marked", () => {
    const w = logMark("B");
    const c = changeMark("A");
    const r = rolesOf(c, w);
    expect(r?.warning.label).toBe("B");
    expect(r?.change.label).toBe("A");
    expect(rolesOf(w, c)?.warning.label).toBe("B");
  });

  it("reads kind from text when a mark has no anchor", () => {
    const w = logMark("A", {}, null);
    const c = changeMark(
      "B",
      { text: "--- a/x/MyActor.cpp\n+++ b/x/MyActor.cpp\n@@ -1,1 +1,2 @@\n+Reload();" },
      null,
    );
    expect(rolesOf(w, c)).not.toBeNull();
  });

  it("is null for two of a kind or for an unknown mark", () => {
    expect(rolesOf(logMark("A"), logMark("B"))).toBeNull();
    expect(rolesOf(changeMark("A"), changeMark("B"))).toBeNull();
    expect(rolesOf(changeMark("A"), changeMark("B", { text: "hello there" }, null))).toBeNull();
  });
});

describe("pairEvidence name rules", () => {
  it("returns nothing when either mark is missing", async () => {
    const d = deps(committed(0));
    expect(await pairEvidence(null, changeMark("B"), d)).toEqual([]);
    expect(await pairEvidence(logMark("A"), null, d)).toEqual([]);
    expect(d.linesChanged).not.toHaveBeenCalled();
  });

  it("names the file (for), as a whole token, by basename only", async () => {
    const out = await pairEvidence(logMark("A"), changeMark("B"), deps(committed(at(15, 50))));
    const hit = out.find((l) => l.tag === "for" && l.text.includes("MyActor.cpp"));
    expect(hit).toBeDefined();
    expect(hit?.text).toContain("A");
    expect(hit?.text).toContain("B");
    for (const l of out) expect(l.text).not.toContain("/repo");
    const slash = logMark("A", { text: "LogX: Warning: see /Source/Shooter/MyActor.cpp:118" });
    const out2 = await pairEvidence(slash, changeMark("B"), deps(committed(at(15, 50))));
    expect(texts(out2, "for").some((t) => t.includes("MyActor.cpp"))).toBe(true);
    const out3 = await pairEvidence(
      logMark("A", { text: "LogX: Warning: NotMyActor.cpp(3) failed" }),
      changeMark("B"),
      deps(committed(at(15, 50))),
    );
    expect(texts(out3, "for").some((t) => t.includes("is in MyActor.cpp"))).toBe(false);
  });

  it("lists shared identifiers of 4+ characters, at most 5, first appearance order, no stoplist words", async () => {
    const change = changeMark("B", {
      text: [
        "+const void return Weapon abc;",
        "+Alpha Bravo Charlie Delta Echo Foxtrot weapon",
        "+nullptr TEXT Warning LogShooter MyActor",
      ].join("\n"),
    });
    const warning = logMark("A", {
      text: "LogShooter: Warning: Weapon Alpha Bravo Charlie Delta Echo Foxtrot const nullptr abc",
    });
    const out = await pairEvidence(warning, change, deps(committed(at(15, 50))));
    const line = out.find((l) => l.tag === "for" && l.text.includes("Weapon"));
    expect(line?.text).toContain("Weapon, Alpha, Bravo, Charlie, Delta");
    expect(line?.text).not.toContain("Echo");
    expect(line?.text).not.toMatch(/const|nullptr|abc|weapon,|MyActor|LogShooter/);
  });

  it("strips diff markers and headers before taking identifiers", async () => {
    const diff = [
      "diff --git a/Source/Zeta.cpp b/Source/Zeta.cpp",
      "--- a/Source/Zeta.cpp",
      "+++ b/Source/Zeta.cpp",
      "@@ -1,1 +1,2 @@",
      "+Quartz();",
    ].join("\n");
    const out = await pairEvidence(
      logMark("A", { text: "LogX: Warning: Quartz failed" }, null),
      changeMark("B", { text: diff }, null),
      deps(committed(0)),
    );
    expect(texts(out, "for").some((t) => t.includes("Quartz"))).toBe(true);
  });

  it("is case-sensitive for identifiers", async () => {
    const out = await pairEvidence(
      logMark("A", { text: "LogX: Warning: weapon missing" }),
      changeMark("B", { text: "Weapon->Fire();" }),
      deps(committed(at(15, 50))),
    );
    expect(texts(out, "for").some((t) => t.includes("Weapon"))).toBe(false);
  });

  it("takes no identifier from inside a number: 0xDEADBEEF is not DEADBEEF or xDEADBEEF (M9)", async () => {
    const out = await pairEvidence(
      logMark("A", { text: "LogX: Warning: bad pointer 0xDEADBEEF in 9Gizmo1234" }),
      changeMark("B", { text: "Ptr = 0xDEADBEEF; Code = 7Gizmo1234; xDEADBEEF(); Gizmo1234();" }),
      deps(committed(at(15, 50))),
    );
    const names = texts(out, "for").join(" ");
    expect(names).not.toMatch(/DEADBEEF|Gizmo1234/);
    // The same names standing on their own are shared.
    const own = await pairEvidence(
      logMark("A", { text: "LogX: Warning: xDEADBEEF failed in Gizmo1234" }),
      changeMark("B", { text: "xDEADBEEF(); Gizmo1234();" }),
      deps(committed(at(15, 50))),
    );
    expect(texts(own, "for").join(" ")).toMatch(/xDEADBEEF, Gizmo1234/);
  });

  it("counts a log category used in the change (for)", async () => {
    const out = await pairEvidence(
      logMark("A", { text: "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: odd" }),
      changeMark("B", { text: 'UE_LOG(LogShooter, Warning, TEXT("x"));' }),
      deps(committed(at(15, 50))),
    );
    expect(texts(out, "for").some((t) => t.includes("LogShooter"))).toBe(true);
  });

  it("gives a weak against when no name is shared", async () => {
    const out = await pairEvidence(
      logMark("A", { text: "LogOther: Warning: Gizmo broke" }, { category: "LogOther" }),
      changeMark("B", { text: "Reload();" }),
      deps(committed(at(15, 50))),
    );
    const against = out.filter((l) => l.tag === "against");
    expect(against).toHaveLength(1);
    expect(against[0]?.text).toMatch(/weak/i);
    expect(out.some((l) => l.tag === "for")).toBe(false);
  });
});

describe("pairEvidence time rules", () => {
  it("neutral when the lines were committed after the warning: a commit's time is not when it was built (R75)", async () => {
    const d = deps(committed(at(16, 10)), at(16, 1));
    const out = await pairEvidence(logMark("A"), changeMark("B"), d);
    expect(texts(out, "neutral")).toContain(
      `B's lines were committed ${formatClock(at(16, 10))}, after A was logged at ${formatClock(WARNED)}; git can't tell when they were built, so this doesn't rule it out`,
    );
    // Nothing about the times speaks against it, and no build is claimed either way.
    expect(out.filter((l) => l.tag === "against")).toEqual([]);
    expect(out.some((l) => l.text.includes("couldn't have had it"))).toBe(false);
    expect(d.latestBuildAt).not.toHaveBeenCalled();
  });

  it(
    "for when committed before and a build sits between, in the spec's wording",
    async () => {
      const d = deps(committed(at(15, 50)), at(16, 1));
      const out = await pairEvidence(logMark("A"), changeMark("B"), d);
      expect(texts(out, "for")).toContain(
        `B changed ${formatClock(at(15, 50))}, built ${formatClock(at(16, 1))}, warning ${formatClock(WARNED)}`,
      );
      expect(d.latestBuildAt).toHaveBeenCalledWith("/work/Shooter");
      expect(d.linesChanged).toHaveBeenCalledWith("/repo/Source/Shooter", SRC_PATH, 110, 120);
    },
    testLimit(60_000),
  );

  it("neutral when committed before with no build seen between", async () => {
    for (const build of [null, at(15, 0), at(16, 30)]) {
      const out = await pairEvidence(
        logMark("A"),
        changeMark("B"),
        deps(committed(at(15, 50)), build),
      );
      expect(texts(out, "neutral").join("|")).toContain(
        "it was there before the warning, but I can't see a build that took it in",
      );
      expect(out.some((l) => l.tag === "against" && l.text.includes("couldn't"))).toBe(false);
    }
  });

  it("an equal time counts as before, not after", async () => {
    const out = await pairEvidence(logMark("A"), changeMark("B"), deps(committed(WARNED)));
    expect(out.some((l) => l.text.includes("couldn't have had it"))).toBe(false);
    expect(texts(out, "neutral").join("|")).toContain("can't see a build");
  });

  it("no build seen when the log is not under Saved/Logs", async () => {
    const d = deps(committed(at(15, 50)), at(16, 1));
    const out = await pairEvidence(
      logMark("A", {}, { path: "/tmp/Shooter.log" }),
      changeMark("B"),
      d,
    );
    expect(d.latestBuildAt).not.toHaveBeenCalled();
    expect(texts(out, "neutral").join("|")).toContain("can't see a build");
  });

  it("neutral when some lines are not committed yet, and for removed lines without asking git", async () => {
    const out = await pairEvidence(
      logMark("A"),
      changeMark("B"),
      deps({ newestCommitAt: at(15, 0), uncommitted: true }),
    );
    expect(texts(out, "neutral").join("|")).toMatch(/aren't committed yet/);
    const d = deps(committed(at(15, 0)));
    const removed = await pairEvidence(logMark("A"), changeMark("B", {}, { side: "removed" }), d);
    expect(d.linesChanged).not.toHaveBeenCalled();
    expect(texts(removed, "neutral").join("|")).toMatch(/aren't committed yet/);
  });

  it("neutral when the commit time is unknown", async () => {
    const out = await pairEvidence(
      logMark("A"),
      changeMark("B"),
      deps({ newestCommitAt: null, uncommitted: false }),
    );
    expect(texts(out, "neutral").join("|")).toMatch(/commit time is unknown/);
  });

  it("neutral, saying why, when a mark is stale, unanchored or the warning has no time", async () => {
    const stale = await pairEvidence(
      logMark("A"),
      changeMark("B", { stale: { moved: { from: 3, to: 9 } } }),
      deps(committed(at(15, 50))),
    );
    expect(texts(stale, "neutral").join("|")).toContain("B has moved since it was marked");
    const loose = await pairEvidence(logMark("A", {}, null), changeMark("B"), deps(committed(0)));
    expect(texts(loose, "neutral").join("|")).toContain("A isn't anchored to a log file");
    const noTime = await pairEvidence(
      logMark("A", {}, { loggedAtMs: null }),
      changeMark("B"),
      deps(committed(0)),
    );
    expect(texts(noTime, "neutral").join("|")).toContain("the warning has no time");
  });

  it("two of the same kind give neutral time lines", async () => {
    const older = logMark("A", {}, { loggedAtMs: at(15, 0) });
    const newer = logMark("B", {}, { loggedAtMs: at(16, 0) });
    const out = await pairEvidence(older, newer, deps(committed(0)));
    expect(texts(out, "neutral")).toContain(
      `A is older than B (A ${formatClock(at(15, 0))}, B ${formatClock(at(16, 0))})`,
    );
    const rev = await pairEvidence(
      logMark("A", {}, { loggedAtMs: at(16, 0) }),
      logMark("B", {}, { loggedAtMs: at(15, 0) }),
      deps(committed(0)),
    );
    expect(texts(rev, "neutral").join("|")).toContain("B is older than A");

    const d = deps(committed(at(14, 0)));
    const two = await pairEvidence(
      changeMark("A"),
      changeMark("B", {}, { path: "/repo/Source/Other.cpp" }),
      d,
    );
    expect(d.linesChanged).toHaveBeenCalledTimes(2);
    expect(texts(two, "neutral").join("|")).toMatch(/A and B/);

    const missing = await pairEvidence(
      older,
      logMark("B", {}, { loggedAtMs: null }),
      deps(committed(0)),
    );
    expect(texts(missing, "neutral").join("|")).toMatch(/B has no time/);
  });

  it("two of a kind run the name rules both ways", async () => {
    const a = changeMark("A", { text: "// see Other.cpp" });
    const b = changeMark(
      "B",
      { text: "see MyActor.cpp and Other.cpp" },
      { path: "/repo/Source/Other.cpp" },
    );
    const out = await pairEvidence(a, b, deps(committed(at(14, 0))));
    const fileLines = texts(out, "for").filter((t) => /MyActor\.cpp|Other\.cpp/.test(t));
    expect(fileLines).toHaveLength(2);
  });

  it(
    "puts name rules before time lines",
    async () => {
      const out = await pairEvidence(
        logMark("A"),
        changeMark("B"),
        deps(committed(at(15, 50)), at(16, 1)),
      );
      const firstTime = out.findIndex((l) => /built|build|committed/.test(l.text));
      const lastName = out.map((l) => /is in MyActor\.cpp/.test(l.text)).lastIndexOf(true);
      expect(lastName).toBeGreaterThanOrEqual(0);
      expect(lastName).toBeLessThan(firstTime);
    },
    testLimit(60_000),
  );
});
