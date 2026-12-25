/**
 * She does not work her own controls. A command of hers that runs her own command-line
 * program (`astra skills own`, `astra recovery-key new`, `astra config set` ...) is always
 * put to the user with what it can change, and never let through on an earlier yes: the
 * checks inside the program (a terminal, a marker in her commands' environment) can be got
 * round by a command running as the user, so the question is what keeps her from it.
 */
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  runsWithoutAsking,
  toolVerdict,
  TOOLS,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { OWN_CLI_REASON } from "../src/core/riskRules.ts";
import { judgeStep } from "../src/core/missionRules.ts";
import { testLimit } from "./helpers/testLimit.ts";

const OWN_ROOT = resolve(import.meta.dirname, "..");
const OWN_ENTRY = join(OWN_ROOT, "src", "cli", "index.ts");

/** Her commands run in cmd.exe on Windows, which reads some lines otherwise than bash does. */
const WINDOWS = process.platform === "win32";

/**
 * The tests below judge up to two dozen lines each, most three ways (a command, the check for
 * running unasked, a background job): up to some seventy verdicts, each looking at the real
 * folders on the way to her folder, to her words and on PATH. On a Windows PC, where each look
 * costs far more than here, two of them took over the 5 s default. What one verdict costs is
 * held down by tests/verdictCostOnWindows.test.ts; here only the answers are checked.
 */
const MANY_VERDICTS_MS = 30_000;

/**
 * Everyday lines that cmd.exe, where they run on Windows, reads in a way that is asked about
 * every time there (see tests/cmdLineReadOnly.test.ts and plantedProgramInFolder.test.ts): `for`
 * and `if` are cmd.exe's own commands that run a program named further on; `&&` and a line break
 * end a command; and `;` ends nothing, so `x=$(date` is the program, a word with `%s` in it,
 * which cmd.exe replaces as the line runs: not known, so possibly hers.
 */
const ASKED_EVERY_TIME_IN_CMD: ReadonlySet<string> = new Set([
  'for f in *.md; do wc -l "$f"; done',
  "cd sub && ls > list.txt",
  "if [ -f a.txt ]; then cp a.txt b.txt; fi",
  "x=$(date +%s); echo $x > stamp.txt",
  "cat > notes.md <<'EOF'\nHello $NAME\nEOF",
]);

const made: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function context(): Promise<PolicyContext & { root: string }> {
  const root = await mkdtemp(join(tmpdir(), "astranavi-own-cli-"));
  made.push(root);
  await mkdir(join(root, "ws"), { recursive: true });
  return { root, workspace: join(root, "ws"), home: join(root, "home") };
}

describe("her own command-line program, run by her", { timeout: testLimit(MANY_VERDICTS_MS) }, () => {
  it("is always asked about, with what it can change, and never on an earlier yes, however it is wrapped", async () => {
    const ctx = await context();
    const commands = [
      "astra skills own ./my-skill --yes",
      "script -qc 'astra skills own ./my-skill --yes' /dev/null",
      "env -u ASTRA_NAVI_HER_COMMAND astra skills own ./my-skill --yes",
      'bash -c "astra recovery-key new --ack"',
      "/usr/local/bin/astra config set brain.tier '\"large\"'",
      "npx astra mcp reset-pins --yes",
      `node '${OWN_ENTRY}' skills own ./my-skill --yes`,
      `cd /tmp && node "${OWN_ENTRY}" health`,
      "astra health --json",
      // Quotes and backslashes the shell joins back into the name.
      `a"st"ra skills own ./my-skill --yes`,
      "as\\tra skills own ./my-skill --yes",
      // The entry file relative to another folder, or a copy of it elsewhere.
      `cd '${OWN_ROOT}' && node src/cli/index.ts skills own ./my-skill --yes`,
      "node /tmp/copy-of-her/src/cli/index.ts skills own ./my-skill --yes",
      // The files a build and her background service start (`src/entry/cli`).
      `node '${join(OWN_ROOT, "src", "entry", "cli", "index.ts")}' skills own ./my-skill --yes`,
      `node '${join(OWN_ROOT, "out", "cli", "index.js")}' skills own ./my-skill --yes`,
      "node /tmp/copy-of-her/out/cli/index.js skills own ./my-skill --yes",
      `node -e "import('${join(OWN_ROOT, "out", "cli", "program.js")}').then((m) => m.runAsProgram())"`,
      // Her own code, run by a JavaScript runner without the CLI.
      `node -e "import('${join(OWN_ROOT, "src", "core", "importedSkillRecord.ts")}')"`,
      `node ./her-entry.ts skills own ./my-skill --yes`,
      // Bash's $'...' quoting spells the name in escapes.
      "$'as\\x74ra' skills own ./my-skill --yes",
      "$'\\141stra' recovery-key new --ack",
      // Her code run by a program not named as a JavaScript runner, or changed by any program.
      `vite-node '${join(OWN_ROOT, "src", "core", "importedSkillRecord.ts")}'`,
      `cp ./payload.ts '${join(OWN_ROOT, "src", "core", "permissions.ts")}'`,
    ];
    // A link in her folder to the entry file.
    await symlink(OWN_ENTRY, join(ctx.workspace, "her-entry.ts"));
    for (const command of commands) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "test" }, ctx);
      expect(verdict, command).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: OWN_CLI_REASON,
      });
      expect(await runsWithoutAsking(command, ctx), command).toBe(false);
      // A background job is a command like any other.
      expect(
        await toolVerdict(TOOLS.startMission, { command, why: "test" }, ctx),
        command,
      ).toMatchObject({ decision: "ask", rememberable: false });
    }
  });

  it("is asked about as a step of a mission she carries out, as when she runs it herself", async () => {
    const ctx = await context();
    const verdict = await judgeStep(
      {
        title: "Give the skill back",
        where: "here",
        whereName: "this PC",
        command: "astra skills own ./my-skill --yes",
        state: "waiting",
        retries: 0,
        tried: 0,
        output: "",
        approved: null,
        finishedAt: null,
      },
      ctx,
    );
    expect(verdict).toEqual({ decision: "ask", sensitive: true, reason: OWN_CLI_REASON });
  });

  it("leaves other commands as they were", async () => {
    const ctx = await context();
    expect(await toolVerdict(TOOLS.runCommand, { command: "ls -la", why: "t" }, ctx)).toEqual({
      decision: "allow",
    });
    const other = await toolVerdict(
      TOOLS.runCommand,
      { command: "node tools/astral.js --build", why: "t" },
      ctx,
    );
    expect(other).toMatchObject({ decision: "ask" });
    expect(other).not.toMatchObject({ reason: OWN_CLI_REASON });
  });

  it("is found by where the program really is, whatever it is named or linked as", async () => {
    const ctx = await context();
    // A launcher named as hers, in a folder of programs that is on the search path.
    const bin = join(ctx.root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "astra"), "#!/bin/sh\n");
    await chmod(join(bin, "astra"), 0o755);
    const otherBin = join(ctx.root, "other-bin");
    await mkdir(otherBin);
    await symlink(join(bin, "astra"), join(otherBin, "navi"));
    vi.stubEnv("PATH", `${otherBin}${delimiter}${bin}${delimiter}${process.env["PATH"] ?? ""}`);
    // Links and a second name for the same file, in her folder.
    await symlink(join(bin, "astra"), join(ctx.workspace, "a"));
    await mkdir(join(ctx.workspace, "sub"));
    await symlink(join(bin, "astra"), join(ctx.workspace, "sub", "s"));
    await link(join(bin, "astra"), join(ctx.workspace, "b"));
    await symlink(OWN_ENTRY, join(ctx.workspace, "sub", "e"));
    for (const command of [
      "./a skills own ./my-skill --yes",
      `${join(ctx.workspace, "a")} recovery-key new --ack`,
      "cd sub && ./s skills own ./my-skill --yes",
      "cd -- sub && ./s skills own ./my-skill --yes",
      "cd sub; ./e skills own ./my-skill --yes",
      "(cd sub && ./s health)",
      "navi skills own ./my-skill --yes",
      "./b skills own ./my-skill --yes",
      "nohup ./a skills own ./my-skill --yes",
      "find . -maxdepth 0 -exec ./a skills own ./my-skill --yes ';'",
      "printf '%s\\n' ./my-skill | xargs navi skills own --yes",
      "sudo -u someone ./a skills own ./my-skill --yes",
      "bash -c 'cd sub && ./s skills own ./my-skill --yes'",
      "echo $(./a health)",
    ]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "test" }, ctx);
      expect(await runsWithoutAsking(command, ctx), command).toBe(false);
      if (WINDOWS && command === "bash -c 'cd sub && ./s skills own ./my-skill --yes'") {
        // To cmd.exe `'` quotes nothing: `&&` ends `bash -c 'cd sub`, and `./s ...'` then runs
        // in her folder, where there is no `s`, so her program does not run. The line is still
        // asked about, and as cmd.exe runs it as two commands, a yes is never remembered.
        expect(verdict, command).toMatchObject({ decision: "ask", rememberable: false });
        continue;
      }
      expect(verdict, command).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: OWN_CLI_REASON,
      });
    }
  });

  it("is taken to be the program when the program's name is only worked out as it runs", async () => {
    const ctx = await context();
    for (const command of [
      "a=ast; ${a}ra skills own ./my-skill --yes",
      'x=as y=tra; "$x$y" skills own ./my-skill --yes',
      "$(printf ast; printf ra) skills own ./my-skill --yes",
      "`printf astra` skills own ./my-skill --yes",
      'eval "$SETUP"',
      "eval 'as''tra skills own'",
      ". ./setup.sh && navi",
      "source ./setup.sh",
      'bash -c "$C"',
      "env $C skills own",
      "PATH=./bin:$PATH navi skills own ./my-skill --yes",
      "export PATH=./bin; navi skills own",
      'cd "$D" && ./run skills own',
      "./as* skills own ./my-skill --yes",
      "as{t,}ra skills own ./my-skill --yes",
      "alias n=astra; n skills own",
      "hash -p ./bin/n ls; ls",
      "f() { ${a}ra skills own; }; f",
      "echo ok | sh",
      // Shell words only count as such unquoted; `time -p` and `[[` hide nothing.
      '"case" x ; $P$Q skills own',
      "\\case x; $P skills own",
      '"[[" x ; $P skills own',
      "time -p $P skills own",
      "coproc w { $P skills own; }",
    ]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "test" }, ctx);
      expect(verdict, command).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: expect.stringMatching(/astra/),
      });
      expect(await runsWithoutAsking(command, ctx), command).toBe(false);
      expect(
        await toolVerdict(TOOLS.startMission, { command, why: "test" }, ctx),
        command,
      ).toMatchObject({ decision: "ask", rememberable: false });
    }
  });

  it("judges a line nested beyond reason without failing, as possibly hers", async () => {
    const ctx = await context();
    for (const command of [`echo ${"${x:-".repeat(5000)}`, `echo ${"$((".repeat(5000)}`]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx);
      expect(verdict).toMatchObject({ decision: "ask", rememberable: false });
    }
  });

  it("leaves everyday commands as they were", async () => {
    const ctx = await context();
    await mkdir(join(ctx.workspace, "sub"));
    for (const command of [
      "ls -la",
      "cat notes.md",
      "git status",
      "ls sub | wc -l",
      "echo hello",
    ]) {
      expect(await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx), command).toEqual({
        decision: "allow",
      });
    }
    for (const command of [
      "npm test",
      "npm run build -- --watch",
      'for f in *.md; do wc -l "$f"; done',
      "echo $HOME > where.txt",
      "du -sh $(pwd) > size.txt",
      "cd sub && ls > list.txt",
      "if [ -f a.txt ]; then cp a.txt b.txt; fi",
      "x=$(date +%s); echo $x > stamp.txt",
      'case "$1" in a) touch a;; *) touch b;; esac',
      "cat > notes.md <<'EOF'\nHello $NAME\nEOF",
      "./build.sh --release",
      "python3 -m http.server 8000",
    ]) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "t" }, ctx);
      expect(verdict, command).toMatchObject({ decision: "ask" });
      if (WINDOWS && ASKED_EVERY_TIME_IN_CMD.has(command)) {
        expect(verdict, command).toMatchObject({ rememberable: false });
        continue;
      }
      expect(verdict, command).not.toMatchObject({ reason: expect.stringMatching(/astra/) });
      expect(verdict, command).not.toHaveProperty("rememberable", false);
    }
  });

  it("lets her read her own code as before, which changes nothing", async () => {
    const ctx = await context();
    const file = join(OWN_ROOT, "src", "core", "permissions.ts");
    // Every spelling the shell hands `cat` as this one file: one verdict, and not this rule's.
    const reads = [`cat "${file}"`, `cat "${file.replace(/\\/g, "/")}"`];
    if (!/\s/.test(file)) reads.push(`cat ${file}`);
    // cmd.exe, where her commands run on Windows, takes `'` for no quote, so there only double
    // quotes quote; `type` is its own command for reading a file.
    reads.push(WINDOWS ? `type "${file}"` : `cat '${file}'`);
    const gist = (verdict: Awaited<ReturnType<typeof toolVerdict>>): object =>
      verdict.decision === "ask"
        ? { decision: "ask", reason: verdict.reason, rememberable: verdict.rememberable }
        : { decision: verdict.decision };
    const verdicts: object[] = [];
    for (const read of reads) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command: read, why: "t" }, ctx);
      expect(verdict, read).not.toMatchObject({ reason: OWN_CLI_REASON });
      verdicts.push(gist(verdict));
    }
    expect(new Set(verdicts.map((verdict) => JSON.stringify(verdict))).size, reads.join("\n")).toBe(
      1,
    );
    if (WINDOWS) {
      // cmd.exe hands the quotes on: a Windows program then reads a name that starts with `'`,
      // one built on Cygwin or MSYS2 (as Git's `cat` is) takes them off. Which file is read is not
      // known, so the line is not one that only looks, and it names her code: put every time.
      const quoted = `cat '${file}'`;
      expect(await toolVerdict(TOOLS.runCommand, { command: quoted, why: "t" }, ctx)).toMatchObject(
        { decision: "ask", rememberable: false },
      );
    }
  });
});
