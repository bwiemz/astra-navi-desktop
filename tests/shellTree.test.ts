import { describe, expect, it } from "vitest";
import { commandReach } from "../src/core/permissions/reach/commandReach.ts";
import { parseShell, type ShellTree } from "../src/core/shellTree.ts";

/** A tree in short: `(a & b)` is a list, `a && b`, `a | b`, `[a]` a subshell. */
function short(tree: ShellTree): string {
  switch (tree.kind) {
    case "command":
      return [...tree.assignments, ...tree.words].map((word) => word.text).join(" ");
    case "not":
      return `not ${short(tree.body)}`;
    case "function":
      return `${tree.name}() ${short(tree.body)}`;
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
    case "redirected":
      return `<${tree.redirects.map(({ op, target }) => op + target.text).join(" ")}> ${short(tree.body)}`;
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

const read = (line: string): string => short(parseShell(line, false).tree);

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
    ["! a && b", "{not a && b}"],
    ["! a | b; c", "(not a | b; c)"],
    ["! ! a", "a"],
    ["time -p ! a", "not a"],
    ["! time a", "not a"],
    ["until a; do b; done", "loop not a do b"],
    ["while read f; do cat $f; done < a > b; c", "(<<a >b> loop read f do cat $f; c)"],
    ["f() { a; b; }; f", "(f() (a; b); f)"],
    ["function f { a; }\nf", "(f() a; f)"],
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
    const { tree } = parseShell("cat <<EOF | sort\n$(ls app)\nEOF\npwd", false);
    expect(short(tree)).toBe("(cat | sort; pwd)");
    const pipeline = tree.kind === "list" ? tree.items[0]?.tree : undefined;
    const cat = pipeline?.kind === "pipeline" ? pipeline.stages[0] : undefined;
    expect(cat?.kind === "command" && cat.redirects[0]?.document).toEqual({
      body: "$(ls app)",
      read: true,
      scripts: ["ls app"],
    });
  });

  it("says when a here document's text did not come with the line", () => {
    const { tree } = parseShell("cat <<EOF", false);
    expect(tree.kind === "command" && tree.redirects[0]?.document).toEqual({
      body: "",
      read: false,
      scripts: [],
    });
  });
});

describe("the folders a loop may be in", () => {
  /** Where `ls` looks, with `*` in front when it may be any folder below that one as well. */
  const listed = (line: string): string[] => {
    // Something ran before, so that a folder that is not there may have been made.
    const { reaches } = commandReach(`touch x; ${line}`, "/w/x/y/z", "/root", false);
    const paths = reaches.flatMap(({ choices }) =>
      choices.flat().map(({ path, rest }) => (rest.length > 0 ? `*${path}` : path)),
    );
    // Windows puts the drive in front and turns the slashes round.
    const plain = paths.map((path) => path.replace(/(?<=^\*?)[A-Z]:/i, "").replaceAll("\\", "/"));
    return [...new Set(plain)].filter((path) => !path.endsWith("/ls")).sort();
  };

  it("are each of them for the first rounds, and then any there may be", () => {
    expect(listed("for d in a b; do (cd $d && ls .); done")).toEqual(["/w/x/y/z/a", "/w/x/y/z/b"]);
    expect(listed("while true; do ls .; done")).toEqual(["/w/x/y/z"]);
    expect(listed("while true; do ls .; cd sub; done")).toEqual(
      expect.arrayContaining(["/w/x/y/z", "/w/x/y/z/sub", "*/w/x/y/z"]),
    );
    expect(listed("while true; do cd ..; ls .; done")).toEqual(
      expect.arrayContaining(["/w/x/y", "/w/x", "*/w"]),
    );
  });

  it("take in what a round before has put in a variable", () => {
    expect(listed("d=a; for i in 1 2; do ls $d; d=b; done")).toEqual(["/w/x/y/z/a", "/w/x/y/z/b"]);
  });

  it("are the ones the shell itself has names for", () => {
    expect(listed("cd a && ls ~-")).toEqual(["/w/x/y/z"]);
    expect(listed("cd a && ls ~+/b")).toEqual(["/w/x/y/z/a/b"]);
    expect(listed("cd a && ls ./~-")).toEqual(["/w/x/y/z/a/~-"]);
    expect(listed("cd a && ls '~-'")).toEqual(["/w/x/y/z/a/~-"]);
    expect(listed("cd a && ls $PWD/b")).toEqual(["/w/x/y/z/a/b"]);
    expect(listed("cd a && ls $(cd .. && pwd)")).toEqual(["/w/x/y/z"]);
  });

  it("are not lost when there are many", () => {
    const maybe = Array.from({ length: 40 }, (_, i) => `[ -f x ] && cd /w/${i}`).join("; ");
    expect(listed(`${maybe}; ls .`)).toEqual(["*/w"]);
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
    [
      "loops that each go to another folder",
      `touch x; ${"for i in 1 2; do cd a$i; ".repeat(9)}ls${"; done".repeat(9)}`,
    ],
    [
      "loops around a folder that is read",
      `touch x; ${"while read x; do ".repeat(12)}cd $x${"; done".repeat(12)}`,
    ],
    [
      "choices of a folder one after the other",
      `touch x; ${Array.from({ length: 200 }, (_, i) => `if [ -d b${i} ]; then cd b${i}; fi`).join("; ")}; cat *`,
    ],
    ["folders", `${Array.from({ length: 300 }, (_, i) => `cd a${i}`).join(" || ")}; cat *`],
  ])("is read quickly: %s", (_what, line) => {
    const began = performance.now();
    commandReach(line, "/tmp", "/root", false);
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it("says so when it is not read to its end", () => {
    const deep = `${"echo $(".repeat(40)}cat x${")".repeat(40)}`;
    expect(commandReach(deep, "/tmp", "/root", false).unread).toBe("some");
    const long = Array.from({ length: 9_000 }, (_, i) => `cat f${i}`).join("; ");
    expect(commandReach(long, "/tmp", "/root", false).unread).toBe("too much");
    const many = Array.from({ length: 900 }, (_, i) => `cat f${i}`).join(" && ");
    expect(commandReach(many, "/tmp", "/root", false).unread).toBe("nothing");
    expect(commandReach("echo $(echo $(cat x))", "/tmp", "/root", false).unread).toBe("nothing");
  });

  it("takes a list of values and a test for one word and one command", () => {
    expect(read("a=(x $(ls) y); ls $a")).toBe("(a=; ls $a)");
    expect(read("[[ a =~ ^(b|c)$ && ( -n d ) ]] && ls")).toBe("{[[ a =~ ^ b c $ -n d ]] && ls}");
    expect(read("for /d %d in (*) do type %d")).toBe("loop /d do type %d");
  });

  it("says when it may well be read in another way than the shell's", () => {
    const understood = (line: string, windows = false): boolean =>
      parseShell(line, windows).understood;
    for (const line of [
      "ls app | (read a; echo $a) && { ls; }",
      "f() { ls; }; g() ( ls ); f",
      "case $x in (a) ls;; b|c) pwd;; esac",
      "a=(x y); declare -a b=(z); [[ $a =~ ^(x|y)$ ]]",
      "echo $(( (1 + 2) << 3 )); ((i++)); for ((i=0;i<3;i++)); do ls; done",
      "echo ${x:-'a}b'} \"${x:-it's}\" \"${x%'}'*}\"",
      "cat <<X\n(it's\nX\nls",
      "while read f; do echo $f; done < <(ls)",
    ]) {
      expect(understood(line), line).toBe(true);
    }
    for (const line of [
      "echo 'a",
      'echo "a',
      "echo $(ls",
      "echo ${x:-'a}b",
      "cat !(app)/x",
      "coproc C { ls; }",
      "ls )",
      "ls; done",
      "[[ a",
    ]) {
      expect(understood(line), line).toBe(false);
    }
    // To cmd.exe brackets are nothing special behind a word.
    expect(understood("if exist a (del a) else (echo b)", true)).toBe(true);
  });
});
