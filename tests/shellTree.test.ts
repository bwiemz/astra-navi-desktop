import { describe, expect, it } from "vitest";
import { commandReach } from "../src/core/permissions/reach/commandReach.ts";
import { parseShell, type ShellTree } from "../src/core/shellTree.ts";

/** A tree in short: `(a & b)` is a list, `a && b`, `a | b`, `[a]` a subshell. */
function short(tree: ShellTree): string {
  switch (tree.kind) {
    case "command":
      return [...tree.assignments, ...tree.words].map((word) => word.text).join(" ");
    case "pipeline":
      return tree.stages.map(short).join(" | ");
    case "and":
      return `{${short(tree.left)} && ${short(tree.right)}}`;
    case "or":
      return `{${short(tree.left)} || ${short(tree.right)}}`;
    case "list":
      return `(${tree.items.map((item) => short(item.tree) + (item.background ? " &" : "")).join("; ")})`;
    case "subshell":
      return `[${short(tree.body)}]`;
    case "if": {
      const otherwise = tree.otherwise ? ` else ${short(tree.otherwise)}` : "";
      return `if ${short(tree.condition)} then ${short(tree.body)}${otherwise}`;
    }
    case "loop":
      return `loop ${tree.variable ?? (tree.condition ? short(tree.condition) : "")} do ${short(tree.body)}`;
    case "case":
      return `case ${tree.branches.map(short).join(" / ")}`;
  }
}

const read = (line: string): string => short(parseShell(line, false));

describe("how the commands of a line hang together", () => {
  it.each([
    ["cd app && ls; pwd", "({cd app && ls}; pwd)"],
    ["a && b || c && d", "{{{a && b} || c} && d}"],
    ["cd app & ls", "(cd app &; ls)"],
    ["a | b && c", "{a | b && c}"],
    ["(cd app; ls); pwd", "([(cd app; ls)]; pwd)"],
    ["{ cd app; ls; }; pwd", "((cd app; ls); pwd)"],
    ["if a; then b; elif c; then d; else e; fi", "if a then b else if c then d else e"],
    ["for f in *.ts; do cat $f; done; ls", "(loop f do cat $f; ls)"],
    ["while read f; do cat $f; done", "loop read f do cat $f"],
    ["case $x in a|b) one;; *) two;; esac; three", "(case one / two; three)"],
    ["a\nb\n", "(a; b)"],
    ["a &&\nb", "{a && b}"],
    ["X=1 a", "X=1 a"],
    // The shell's own words are only that where a command would stand, and unquoted.
    ["echo if then fi", "echo if then fi"],
    ["echo done; 'if' x", "(echo done; if x)"],
    // Not shell, or not finished: read as the commands it seems to have.
    ["a && ; b", "(a; b)"],
    ["fi; a )) b", "(a; b)"],
    ["(a; b", "[(a; b)]"],
    ["if a; then b", "if a then b"],
    ["", "()"],
  ])("reads %j", (line, tree) => {
    expect(read(line)).toBe(tree);
  });

  it("keeps what a here document holds with the command it is given to", () => {
    const tree = parseShell("cat <<EOF | sort\n$(ls app)\nEOF\npwd", false);
    expect(short(tree)).toBe("(cat | sort; pwd)");
    const pipeline = tree.kind === "list" ? tree.items[0]?.tree : undefined;
    const cat = pipeline?.kind === "pipeline" ? pipeline.stages[0] : undefined;
    expect(cat?.kind === "command" && cat.redirects[0]?.document).toEqual({
      body: "$(ls app)",
      scripts: ["ls app"],
    });
  });
});

describe("a line made to be costly", () => {
  // Each would be 2^30 words, or thousands of commands inside one another, if written out.
  it.each([
    ["lists in braces", `cat ${"{a,b}".repeat(30)}`],
    ["braces inside braces", `cat ${"{a,".repeat(5_000)}${"}".repeat(5_000)}`],
    ["braces that never close", `cat ${"{a,".repeat(9_000)}`],
    [
      "variables in loops",
      `${"for x in 1 2 3 4 5 6 7 8; do ".repeat(6)}cat $x$x${"; done".repeat(6)}`,
    ],
    ["a chain of commands", Array.from({ length: 4_000 }, () => "a").join(" && ")],
    ["brackets", `${"( ".repeat(500)}a`],
    ["substitutions", `echo ${"$(echo ".repeat(500)}`],
    ["conditions", "if a; then ".repeat(3_000)],
    ["folders", `${Array.from({ length: 300 }, (_, i) => `cd a${i}`).join(" || ")}; cat *`],
  ])("is read quickly: %s", (_what, line) => {
    const began = performance.now();
    commandReach(line, "/tmp", "/root", false);
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it("says so when it is not read to its end", () => {
    const deep = `${"echo $(".repeat(40)}cat x${")".repeat(40)}`;
    expect(commandReach(deep, "/tmp", "/root", false).complete).toBe(false);
    expect(commandReach("echo $(echo $(cat x))", "/tmp", "/root", false).complete).toBe(true);
  });
});
