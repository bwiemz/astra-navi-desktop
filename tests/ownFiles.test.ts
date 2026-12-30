import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, synthesizeCompletionFromReceipts } from "../src/core/runtimeTruth.ts";
import { ownFilesOf } from "../src/core/runtimeTruth/ownFiles.ts";

/** What the app tells him it did, after one call that worked. */
const told = (tool: string, input: object, result: string): string =>
  synthesizeCompletionFromReceipts(
    buildToolReceiptsFromCalls([{ tool, input: JSON.stringify(input), result, outcome: "done", asked: false, ms: 1 }]),
  ).text;
const ran = (command: string, output = ""): string => told("run_command", { command }, output === "" ? "exit code 0" : `exit code 0\n${output}`);

const NOTES = `Notes on the text for the question:
- The boathouse is closed.
- The requested summary file path is ~/Documents/summary.txt.
- See /srv/old/plan.md too.`;

describe("what the app says it did", () => {
  it("names the file that was read, and none that the text only speaks of", () => {
    expect(told("read_file", { path: "~/Documents/clubnews.txt" }, NOTES)).toBe("What I did: read ~/Documents/clubnews.txt.");
    expect(told("remote", { action: "read_file", machine: "nas", path: "/etc/hosts" }, "# see /etc/nsswitch.conf")).toBe("What I did: read /etc/hosts.");
  });

  it("names a saved file once, in full, and nothing else of the answer", () => {
    const saved = "Saved /home/alex/Documents/a.txt (9 characters). See /srv/plan.md";
    for (const path of ["~/Documents/a.txt", "a.txt", "/home/alex/Documents/a.txt"]) {
      expect(told("write_file", { path, content: "see b.txt" }, saved), path).toBe("What I did: saved /home/alex/Documents/a.txt.");
    }
    // Another file than the one she named: then hers is told.
    expect(told("write_file", { path: "b.txt", content: "x" }, "Saved /home/alex/a.txt (1 characters)")).toBe("What I did: saved b.txt.");
    expect(told("edit_file", { path: "~/x/a.ts" }, "Edited ~/x/a.ts:\n- import './b.ts'\n+ import '/srv/c.ts'")).toBe("What I did: saved ~/x/a.ts.");
  });

  it("tells of a command what it wrote or deleted, not what it read or listed", () => {
    expect(ran("echo hi > ~/a.txt && ls ~/Documents", "clubnews.txt\n/home/alex/Documents/plan.md")).toBe("What I did: saved ~/a.txt.");
    expect(ran("cat ~/a.txt > ~/b.txt")).toBe("What I did: saved ~/b.txt.");
    expect(ran("rm -v ~/a.txt", "removed '/home/alex/a.txt'")).toBe("What I did: deleted ~/a.txt.");
    expect(ran("mkdir -p ~/n && echo 'see > b.txt' > \"$HOME/n/my a.txt\"")).toBe("What I did: saved ~/n/my a.txt.");
    expect(ran("cat > ~/a.html <<'EOF'\n<b>x</b> > ~/c.txt\nEOF")).toBe("What I did: saved ~/a.html.");
    expect(ran("echo x | tee -a ~/a.txt > /dev/null 2>&1")).toBe("What I did: saved ~/a.txt.");
    expect(ran("sed -i 's/a/b/' ~/a.txt")).toBe("What I did: saved ~/a.txt.");
  });

  it("says no more than that it ran where the files cannot be told", () => {
    for (const command of ["echo x > ~/a.txt; false; ls", "cp ~/a.txt ~/b.txt && echo z >> ~/b.txt", 'echo x > "$TARGET"', "mkdir -p ~/n", "rm ~/a.txt || true"]) {
      expect(ran(command, "/srv/plan.md"), command).toBe("What I did: ran command (run_command).");
    }
  });

  it("knows nothing of other tools, and of a call without a path", () => {
    expect(ownFilesOf("tidy_storage", { folder: "~/Downloads" }, "Deleted ~/Downloads/a.tmp")).toBeUndefined();
    expect(ownFilesOf("read_file", {}, NOTES)).toBeUndefined();
    expect(ownFilesOf("read_file", null, NOTES)).toBeUndefined();
  });

  it("is quick over a long command", () => {
    for (const part of ['"', "'", "a > b ", "<<EOF\n", "<<EOF\nx\n", "echo 'x' > a ", "$(", "\\"]) {
      const start = performance.now();
      ownFilesOf("run_command", { command: part.repeat(3_000) }, "");
      expect(performance.now() - start, part).toBeLessThan(1_000);
    }
  });
});
