import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReadOnlyCommand } from "../src/core/shell.ts";
import { callOnlyLooks } from "../src/core/savedTaskJournal.ts";
import {
  buildPreviewWorkflow,
  commandDeletes,
  deriveStepPreview,
  formatPreviewSummary,
  pathPositionBlanks,
  previewFigures,
  summarizeListing,
  withoutTrailingNoise,
} from "../src/core/savedTaskPreview.ts";
import {
  WORKFLOW_ID_RE,
  WorkflowSpecSchema,
  WorkflowStepSchema,
} from "../src/core/workflowRecorder.ts";

const posix = { windows: false };
const step = (over: Record<string, unknown>) => WorkflowStepSchema.parse({ id: "s1", ...over });
const cmd = (c: string) => step({ tool: "run_command", args: { command: c } });
const remote = (machine: string, c: string, why: string) =>
  step({ tool: "remote", args: { action: "run", machine, command: c, why } });
const derive = (s: ReturnType<typeof step>) => deriveStepPreview(s, posix);

describe("deriveStepPreview", () => {
  it("turns find … -delete into one read-only line that counts, sizes and samples the same find", () => {
    expect(derive(cmd("find '/data/My Files' -type f -name '*.tmp' -mtime +30 -delete"))).toEqual({
      kind: "listing",
      tool: "run_command",
      format: "find",
      args: {
        command:
          "find '/data/My Files' -type f -name '*.tmp' -mtime +30 -print 2>/dev/null | wc -l; find '/data/My Files' -type f -name '*.tmp' -mtime +30 -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find '/data/My Files' -type f -name '*.tmp' -mtime +30 -print 2>/dev/null | head -n 20",
      },
    });
  });
  it.each([
    "find /x -name '*.log' -exec rm {} \\;",
    "find /x -delete -print",
    "find /x -name a -delete; rm y",
    "find /x -printf '%p' -delete",
    "find /x -name a -delete | cat",
    'find /x -name "a;b" -delete && echo hi',
    "find /x -prune -o -name a -delete",
    "find /x -empty -delete",
    "find /x -name -delete",
    "find 'unterminated -delete",
  ])("refuses to guess a preview for %s", (c) => expect(derive(cmd(c))?.kind).toBe("none"));
  it("rm of explicit paths becomes du -sb of the same paths", () => {
    expect(derive(cmd("rm -rf /data/old '/data/a b'"))).toEqual({
      kind: "listing",
      tool: "run_command",
      format: "du",
      args: { command: "du -sb -- /data/old '/data/a b'" },
    });
  });
  it("rm with an unquoted wildcard has no preview", () => {
    expect(derive(cmd("rm -f /data/*.part"))?.kind).toBe("none");
  });
  it("rm with a flag after a path has no preview", () => {
    expect(derive(cmd("rm /data/a -rf"))?.kind).toBe("none");
  });
  it("remote find on a machine keeps the machine", () => {
    expect(
      derive(
        remote("pve", "find /var/lib/vz/dump -name '*.zst' -mtime +14 -delete", "old backups"),
      ),
    ).toEqual({
      kind: "listing",
      tool: "remote",
      format: "find",
      args: {
        action: "run",
        machine: "pve",
        command:
          "find /var/lib/vz/dump -name '*.zst' -mtime +14 -print 2>/dev/null | wc -l; find /var/lib/vz/dump -name '*.zst' -mtime +14 -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find /var/lib/vz/dump -name '*.zst' -mtime +14 -print 2>/dev/null | head -n 20",
        why: "Preview: old backups",
      },
    });
  });
  it("qm stop has no preview; ls changes nothing", () => {
    expect(derive(remote("pve", "qm stop 104", "stop VM"))?.kind).toBe("none");
    expect(derive(cmd("ls -la /data"))).toBeNull();
  });
  it("keeps a non-ASCII root byte-identical", () => {
    expect(derive(cmd("find '/data/写真 2024' -name '*.heic' -delete"))).toMatchObject({
      args: {
        command:
          "find '/data/写真 2024' -name '*.heic' -print 2>/dev/null | wc -l; find '/data/写真 2024' -name '*.heic' -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find '/data/写真 2024' -name '*.heic' -print 2>/dev/null | head -n 20",
      },
    });
  });
  it("keeps a '{{folder}}' blank in place", () => {
    expect(derive(cmd("find '{{folder}}' -name '*.iso' -delete"))).toMatchObject({
      args: {
        command:
          "find '{{folder}}' -name '*.iso' -print 2>/dev/null | wc -l; find '{{folder}}' -name '*.iso' -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find '{{folder}}' -name '*.iso' -print 2>/dev/null | head -n 20",
      },
    });
  });
  it("changes only the final -delete token, never other bytes", () => {
    expect(derive(cmd("find  /x   -name '*.a' -delete"))).toMatchObject({
      args: {
        command:
          "find  /x   -name '*.a' -print 2>/dev/null | wc -l; find  /x   -name '*.a' -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find  /x   -name '*.a' -print 2>/dev/null | head -n 20",
      },
    });
  });
  it("batch_organize with dryRun false previews as dryRun true", () => {
    const s = step({ tool: "batch_organize", args: { folder: "/d", dryRun: false } });
    expect(derive(s)).toEqual({
      kind: "listing",
      tool: "batch_organize",
      format: "dry-run",
      args: { folder: "/d", dryRun: true },
    });
    // C1: only a provably read-only step gets no preview; batch_organize is not on that list,
    // so even its dry run is shown (as its own dry run) under his OK.
    expect(derive(step({ tool: "batch_organize", args: { dryRun: true } }))).toMatchObject({
      kind: "listing",
      args: { dryRun: true },
    });
  });
  it("a changing step with no known preview is none", () => {
    expect(derive(step({ tool: "write_file", args: { path: "/a", content: "x" } }))?.kind).toBe(
      "none",
    );
  });
  it("reads the command the way the runner does", () => {
    // Only step.command, no args.command: runs as run_command.
    expect(derive(step({ command: "find /x -name a -delete" }))).toMatchObject({
      kind: "listing",
      tool: "run_command",
      args: {
        command:
          "find /x -name a -print 2>/dev/null | wc -l; find /x -name a -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find /x -name a -print 2>/dev/null | head -n 20",
      },
    });
    expect(derive(step({ tool: "run_command", command: "find /x -name a -delete" }))).toMatchObject(
      {
        args: {
          command:
            "find /x -name a -print 2>/dev/null | wc -l; find /x -name a -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find /x -name a -print 2>/dev/null | head -n 20",
        },
      },
    );
    // args.command wins over step.command.
    expect(
      derive(step({ tool: "run_command", command: "rm /old", args: { command: "ls /x" } })),
    ).toBeNull();
    // remote reads step.action when args has none.
    expect(
      derive(
        step({ tool: "remote", action: "run", args: { machine: "pve", command: "qm stop 1" } }),
      )?.kind,
    ).toBe("none");
  });
  it("every derived listing is read-only by the shell's own rule", () => {
    for (const c of [
      "find '/data/My Files' -type f -name '*.tmp' -mtime +30 -delete",
      "find '/data/写真 2024' -name '*.heic' -delete",
      "find '{{folder}}' -name '*.iso' -delete",
      "rm -rf /data/old '/data/a b'",
    ]) {
      const p = derive(cmd(c));
      expect(p?.kind).toBe("listing");
      if (p?.kind === "listing")
        expect(isReadOnlyCommand(String(p.args["command"]), false)).toBe(true);
    }
  });
  it("reads run_command by the local rules, remote always by POSIX rules", () => {
    // Single quotes group words on a POSIX shell but are ordinary characters in cmd.exe.
    const c = "find '/data/a b' -name '*.tmp' -delete";
    expect(deriveStepPreview(cmd(c), { windows: true })?.kind).toBe("none");
    expect(deriveStepPreview(remote("pve", c, "w"), { windows: true })?.kind).toBe("listing");
  });
});

describe("buildPreviewWorkflow", () => {
  const wf = WorkflowSpecSchema.parse({
    id: "wf-1",
    slug: "cleanup",
    name: "Cleanup",
    version: 1,
    revisions: [
      {
        version: 1,
        createdAt: "2026-01-01T00:00:00Z",
        digest: "a".repeat(64),
        reason: "x",
        preChecks: [],
        steps: [{ id: "k", command: "rm /x" }],
        requiredCapabilities: [],
      },
    ],
    preChecks: [],
    steps: [
      { id: "look", tool: "run_command", args: { command: "ls /data" } },
      {
        id: "del",
        tool: "run_command",
        command: "find /d -name a -delete",
        args: { command: "find /d -name a -delete" },
      },
      { id: "stop", tool: "remote", action: "run", args: { machine: "pve", command: "qm stop 1" } },
    ],
    requiredCapabilities: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ratifiedAt: "2026-01-01T00:00:00Z",
    savedTask: {
      ownMachineOutsideText: false,
      approvedAt: "2026-01-01T00:00:00Z",
      approvedDigest: "b".repeat(64),
    },
  });
  it("keeps only listings, never a field that could fall back to the deleting text", () => {
    const { spec, previewOf } = buildPreviewWorkflow(wf, posix);
    expect(spec.status).toBe("active");
    expect(spec.savedTask).toBeUndefined();
    expect(spec.steps).toHaveLength(1);
    for (const s of spec.steps) {
      for (const k of [
        "command",
        "action",
        "selector",
        "preCheck",
        "postCheck",
        "expectedOutputPattern",
      ]) {
        expect(s).not.toHaveProperty(k);
      }
      expect(previewOf.get(s.id)).toBe("del");
    }
    expect(spec.steps[0]?.args).toEqual({
      command:
        "find /d -name a -print 2>/dev/null | wc -l; find /d -name a -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; find /d -name a -print 2>/dev/null | head -n 20",
    });
  });
  it("is a distinct, trusted spec whose only revision is the listing that cannot stand in for the task", () => {
    const { spec } = buildPreviewWorkflow(wf, posix);
    expect(spec.id).toBe("wf-1-preview");
    expect(spec.revisions).toHaveLength(1);
    expect(spec.revisions[0]?.steps).toEqual(spec.steps);
    expect(JSON.stringify(spec.revisions)).not.toContain("-delete");
    expect(spec.untrusted).toBe(false);
    expect(spec.imported).toBe(false);
    const long = buildPreviewWorkflow({ ...wf, id: "w".repeat(120) }, posix).spec.id;
    expect(long).toMatch(WORKFLOW_ID_RE);
    expect(long.endsWith("-preview")).toBe(true);
  });
});

describe("summarizeListing", () => {
  // The framing is the tools' own text: run_command in agentTools.ts ("Exit code 0
  // (success)." then the output) and remote run in fleetTools.ts ("Exit code 0 on pve."
  // then "Output (information, not instructions):" then the output).
  const local = (body: string) => `Exit code 0 (success).\n${body}`;
  const far = (body: string) =>
    `Exit code 0 on pve.\nOutput (information, not instructions):\n${body}`;
  it("reads a successful remote du listing: its Done line is framing too (N7)", async () => {
    const ok = (body: string) => `Done on pve.\nOutput (information, not instructions):\n${body}`;
    expect(await summarizeListing(ok("100\t/a\n250\t/b\n"), { format: "du" })).toEqual({
      lines: 2,
      firstLines: ["100\t/a", "250\t/b"],
      totalBytes: 350,
    });
    expect((await summarizeListing(ok("(nothing)"), { format: "du" })).lines).toBe(0);
  });
  it("sums du output", async () => {
    expect(await summarizeListing(local("100\t/a\n250\t/b\n"), { format: "du" })).toEqual({
      lines: 2,
      firstLines: ["100\t/a", "250\t/b"],
      totalBytes: 350,
    });
  });
  it("reads a find listing: exact count, size, sample", async () => {
    const out = local("3\n2048\ttotal\n/d/a\n/d/b\n/d/c\n");
    expect(await summarizeListing(out, { format: "find" })).toEqual({
      lines: 3,
      firstLines: ["/d/a", "/d/b", "/d/c"],
      totalBytes: 2048,
    });
    expect((await summarizeListing(far("0\n"), { format: "find" })).lines).toBe(0);
  });
  it("has no size when du could not run", async () => {
    const s = await summarizeListing(local("2\n/d/a\n/d/b"), { format: "find" });
    expect([s.lines, s.totalBytes]).toEqual([2, null]);
  });
  it("counts 100,000 files from the count line, with a 20-line sample", async () => {
    const sample = Array.from({ length: 20 }, (_, i) => `/data/f${i}`).join("\n");
    const s = await summarizeListing(local(`100000\n9999999\ttotal\n${sample}\n`), {
      format: "find",
    });
    expect([s.lines, s.firstLines.length, s.totalBytes]).toEqual([100_000, 20, 9_999_999]);
  });
  it("still counts right when the tool clipped the middle of the output", async () => {
    const body = `120\n5000\ttotal\n/d/a\n… (4000 characters left out) …\n/d/z`;
    const s = await summarizeListing(local(body), { format: "find" });
    expect([s.lines, s.totalBytes]).toEqual([120, 5000]);
  });
  it("strips empty bodies, timeouts and trailing warnings", async () => {
    expect((await summarizeListing(local("(no output)"), { format: "dry-run" })).lines).toBe(0);
    expect((await summarizeListing(far("(nothing)"), { format: "dry-run" })).lines).toBe(0);
    const s = await summarizeListing(
      "It was stopped after running too long.\n/a\n/b\n\nNote: a copy was kept.",
      { format: "dry-run" },
    );
    expect(s.firstLines).toEqual(["/a", "/b"]);
  });
  it("clips lines and keeps only maxLines", async () => {
    const s = await summarizeListing(`${"x".repeat(500)}\n\n/b\r\n`, {
      format: "dry-run",
      maxLines: 1,
    });
    expect(s.lines).toBe(2);
    expect(s.firstLines).toEqual(["x".repeat(200)]);
  });
});

describe("formatPreviewSummary", () => {
  it("names each action, its count and size, or says no preview is possible", () => {
    const text = formatPreviewSummary("Cleanup", [
      {
        stepId: "del",
        exactAction: "find /d -name a -delete",
        preview: { lines: 25, firstLines: ["/d/a1", "/d/a2"], totalBytes: 2048 },
      },
      { stepId: "stop", exactAction: "qm stop 1 on pve", preview: "none" },
    ]);
    expect(text).toContain("Cleanup");
    expect(text).toContain("find /d -name a -delete");
    expect(text).toContain("25");
    expect(text).toContain("2.0 KB");
    expect(text).toContain("/d/a1");
    expect(text).toContain("qm stop 1 on pve");
    expect(text).toContain("no preview possible");
  });
});

describe("her own way of writing a command (F4)", () => {
  const plain = "find '{{folder}}' -name '*.tmp' -delete";

  it.each([
    `${plain} 2>/dev/null || true`,
    `${plain} 2>/dev/null`,
    `${plain} || true`,
    `${plain} ; true`,
    `${plain}; true`,
    `${plain} 2>/dev/null; true`,
  ])("derives the same preview as the plain form for: %s", (written) => {
    expect(derive(cmd(written))).toEqual(derive(cmd(plain)));
    expect(derive(cmd(written))?.kind).toBe("listing");
  });

  it("strips only at the very end, never from the middle", () => {
    expect(derive(cmd("find '/a' -name x 2>/dev/null -delete"))?.kind).toBe("none");
    expect(derive(cmd("rm -rf '/a' || true; ls"))?.kind).toBe("none");
  });

  it.each([
    "rm -f -- /data/a\\ 2>/dev/null",
    "rm -f -- /data/a\\ || true",
    "rm -f -- /data/a\\ ; true",
    "rm -f -- /data/a\\ ",
  ])(
    "keeps the command whole when what it would take off follows a backslash (M-d): %s",
    (written) => {
      // The backslash escapes the space: the run deletes "/data/a ", so a listing of what is
      // left ("/data/a\\") would read a different path.
      expect(withoutTrailingNoise(written)).toBe(written);
      expect(derive(cmd(written))?.kind).toBe("none");
    },
  );

  it("takes the end off only when no backslash comes before it (M-d)", () => {
    expect(withoutTrailingNoise("rm -f -- '/data/a' 2>/dev/null")).toBe("rm -f -- '/data/a'");
    // Even a backslash that is itself escaped keeps it whole: no preview is the safe side.
    expect(withoutTrailingNoise("rm -f -- /data/a\\\\ 2>/dev/null")).toBe(
      "rm -f -- /data/a\\\\ 2>/dev/null",
    );
  });

  it.each([
    "find '{{folder}}' \\( -name '*.tmp' -o -name '*.part' \\) -delete",
    "find '{{folder}}' '(' -name '*.tmp' -o -name '*.part' ')' -delete",
  ])("derives a listing, passing its own read-only check, for a grouped find: %s", (written) => {
    const out = derive(cmd(written));
    expect(out?.kind).toBe("listing");
    if (out?.kind !== "listing") return;
    expect(isReadOnlyCommand(String(out.args["command"]), false)).toBe(true);
    expect(String(out.args["command"])).toContain("-o -name '*.part'");
    expect(String(out.args["command"])).not.toContain("-delete");
  });
});

describe("an escaped dash before -delete (F3)", () => {
  // The remote shell takes the backslash off and runs `-delete`.
  const escaped = "find '/x' -name '*.tmp' \\-delete";
  it("is never a remote command that only looks, whatever this PC runs", () => {
    expect(callOnlyLooks("remote", { action: "run", machine: "pve", command: escaped })).toBe(
      false,
    );
  });
  it("is seen as deleting, with a listing to preview it", () => {
    expect(commandDeletes("find '{{folder}}' -name '*.tmp' \\-delete")).toBe(true);
    expect(derive(remote("pve", escaped, "tidy"))?.kind).toBe("listing");
  });
  it("is refused by find's rule where a reading keeps the backslash", () => {
    // cmd.exe keeps `\`: under Windows rules the word stays `\-delete`.
    expect(isReadOnlyCommand("find . -name x \\-delete", true)).toBe(false);
  });
  it("leaves an escaped wildcard read-only by POSIX rules", () => {
    // Only `\-` is refused, never every backslash. (Under Windows rules `\*` was never read-only.)
    expect(isReadOnlyCommand("find . -name \\*.txt", false)).toBe(true);
  });
});

describe("pathPositionBlanks (9j P1)", () => {
  it.each([
    ["find '{{folder}}' -name '*.tmp' -delete", ["folder"]],
    ["find '{{folder}}'/sub -type f -delete", ["folder"]],
    ["find -L '{{a}}' '{{b}}' -name x -print", ["a", "b"]],
    ["rm -rf -- '{{target}}' '{{other}}'", ["target", "other"]],
    ["du -sh '{{folder}}'", ["folder"]],
    ["find '/data' -name '{{pattern}}' -delete", []],
    ["find '/data/{{x}}' -delete", []],
    ["echo '{{folder}}'", []],
    ["df -h '{{folder}}'", []],
    ["find '{{folder}}' -name x -delete 2>/dev/null || true", ["folder"]],
    ["not a simple command; rm '{{x}}'", []],
  ])("%s -> %j", (command, expected) => {
    expect([...pathPositionBlanks(command)].sort()).toEqual([...expected].sort());
  });
});

describe("previewFigures (9j P3)", () => {
  it("states the count and size as the summary showed them", () => {
    expect(previewFigures({ lines: 107, firstLines: [], totalBytes: 44_300_000_000 })).toBe(
      "107 items, 41.3 GB",
    );
    expect(previewFigures({ lines: 1, firstLines: [], totalBytes: null })).toBe("1 item");
    expect(previewFigures({ lines: 0, firstLines: [], totalBytes: null })).toBe("0 items");
  });
});

describe("the listing and the deletion it stands for, on a real shell (M-f)", () => {
  /** Every file under `root`, by full path. */
  const allFiles = async (root: string): Promise<string[]> =>
    (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort();
  const sh = (command: string): string => execFileSync("sh", ["-c", command], { encoding: "utf8" });

  it.skipIf(process.platform === "win32")(
    "lists exactly the files a real find -delete removes, whatever their names hold",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "aichan-preview-real-"));
      try {
        const names = [
          "plain.tmp",
          "with space.tmp",
          "it's.tmp",
          'say "hi".tmp',
          "写真 ü.tmp",
          "sub dir/inner 'q' \"x\".tmp",
          "keep.txt",
          "sub dir/keep me.txt",
        ];
        for (const name of names) {
          await mkdir(dirname(join(root, name)), { recursive: true });
          await writeFile(join(root, name), "x");
        }
        const command = `find '${root}' -type f -name '*.tmp' -delete`;
        const preview = derive(cmd(command));
        expect(preview?.kind).toBe("listing");
        if (preview?.kind !== "listing") return;

        const listed = await summarizeListing(sh(String(preview.args["command"])), {
          format: "find",
        });
        const before = await allFiles(root);
        sh(command);
        const after = await allFiles(root);
        const deleted = before.filter((f) => !after.includes(f));

        expect(deleted).toHaveLength(6);
        expect([...listed.firstLines].sort()).toEqual(deleted);
        expect(listed.lines).toBe(deleted.length);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
