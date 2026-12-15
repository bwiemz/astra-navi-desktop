import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import {
  buildRlmBwrapArgs,
  createRlmPythonReplTools,
  executeRlmPythonRepl,
  resolveVerifiedRlmBwrapBinary,
  resolveRlmRuntimeBinds,
  resolveVerifiedRlmPythonBinary,
  type RlmSandboxFsProbe,
} from "../src/core/rlmPythonRepl.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeToolHost(workspace: string): ToolHost {
  let steps = 0;
  const policy: PolicyContext = { workspace, home: workspace };
  return {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: () => undefined,
    ran: () => undefined,
    ask: async () => true,
    step: () => {
      steps += 1;
      return steps;
    },
    isOffMachineRoute: () => false,
  };
}

async function runReplTool(
  host: ToolHost,
  services: Parameters<typeof createRlmPythonReplTools>[1],
  code: string,
  timeoutMs?: number,
): Promise<string> {
  const tool = createRlmPythonReplTools(host, services)[TOOLS.rlmPythonRepl];
  if (!tool) throw new Error("Expected the rlm_python_repl tool");
  const input = timeoutMs === undefined ? { code } : { code, timeout_ms: timeoutMs };
  return String(await tool.handler(input as never));
}

/**
 * The REPL's own run limit for a test that really starts Python. Its default (15 s) counts the
 * interpreter's start, and the first Python on a busy Windows runner took longer than that (sync 34
 * #248, 2026-12-15). Kept under Windows' 60 s test floor, so a run that really hangs still ends
 * with the REPL's own "timed out" message rather than the test's.
 */
const COLD_PYTHON_REPL_MS = 45_000;

const pythonBinary = resolveVerifiedRlmPythonBinary();
const bwrapBinary = resolveVerifiedRlmBwrapBinary();

/** A fake host filesystem: `links` are symlinks with their targets, `present` real entries. */
function fakeFs(opts: {
  links?: Record<string, string>;
  present?: readonly string[];
  realpaths?: Record<string, string>;
  unresolvable?: readonly string[];
}): RlmSandboxFsProbe {
  const links = opts.links ?? {};
  const present = new Set(opts.present ?? []);
  return {
    kind: (path) => (path in links ? "symlink" : present.has(path) ? "present" : "absent"),
    readlink: (path) => {
      const target = links[path];
      if (target === undefined) throw new Error(`not a link: ${path}`);
      return target;
    },
    realpath: (path) => {
      if (opts.unresolvable?.includes(path)) throw new Error(`cannot resolve ${path}`);
      return opts.realpaths?.[path] ?? path;
    },
  };
}

const ETC_LOADER = ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/localtime"];

/** The `[flag, a, b]` triples of a bwrap arg list, for order-free comparison. */
function triples(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--ro-bind" || flag === "--symlink") {
      out.push(`${flag} ${args[i + 1]} ${args[i + 2]}`);
      i += 2;
    }
  }
  return out;
}

/** The bind args for a python the resolver accepts; fails the test if it refuses. */
function buildRlmRuntimeBindArgs(
  python: string,
  probe: RlmSandboxFsProbe,
  protectedDirs: readonly string[] = ["/home/u"],
): string[] {
  const r = resolveRlmRuntimeBinds(python, { probe, protectedDirs });
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.args;
}

describe("RLM Python REPL bwrap sandbox", () => {
  it("drops every namespace and capability it can, and never binds the whole disk", () => {
    const args = buildRlmBwrapArgs({
      sandboxDir: "/tmp/rlm-sandbox-x",
      mounts: [],
      pythonBinary: "/usr/bin/python3",
      fsProbe: fakeFs({ links: { "/bin": "usr/bin", "/lib": "usr/lib" }, present: ETC_LOADER }),
    });
    const pythonAt = args.lastIndexOf("/usr/bin/python3");
    expect(pythonAt).toBeGreaterThan(0);
    const sandboxFlags = args.slice(0, pythonAt);
    for (const flag of [
      "--unshare-net",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-user-try",
      "--unshare-cgroup-try",
    ]) {
      expect(sandboxFlags).toContain(flag);
    }
    const capDrop = sandboxFlags.indexOf("--cap-drop");
    expect(capDrop).toBeGreaterThanOrEqual(0);
    expect(sandboxFlags[capDrop + 1]).toBe("ALL");

    const binds = triples(sandboxFlags);
    expect(binds).not.toContain("--ro-bind / /");
    for (const hidden of ["/home", "/root", "/run", "/var", "/mnt", "/media", "/srv", "/opt"]) {
      expect(binds.some((b) => b.split(" ")[2]?.startsWith(hidden) === true)).toBe(false);
    }
    // The sandbox's own files land on the tmpfs /tmp, after it is made.
    expect(sandboxFlags.indexOf("/tmp/rlm-sys")).toBeGreaterThan(
      sandboxFlags.lastIndexOf("--tmpfs"),
    );
  });

  it("mirrors the host's own loader links (merged-usr Arch and Fedora)", () => {
    const arch = buildRlmRuntimeBindArgs(
      "/usr/bin/python3",
      fakeFs({
        links: { "/bin": "usr/bin", "/sbin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib" },
        present: ETC_LOADER,
        realpaths: { "/usr/bin/python3": "/usr/bin/python3.14" },
      }),
    );
    expect(triples(arch).sort()).toEqual(
      [
        "--ro-bind /usr /usr",
        "--symlink usr/bin /bin",
        "--symlink usr/bin /sbin",
        "--symlink usr/lib /lib",
        "--symlink usr/lib /lib64",
        ...ETC_LOADER.map((e) => `--ro-bind ${e} ${e}`),
      ].sort(),
    );

    const fedora = buildRlmRuntimeBindArgs(
      "/usr/bin/python3",
      fakeFs({ links: { "/lib": "usr/lib", "/lib64": "usr/lib64" }, present: ETC_LOADER }),
    );
    expect(triples(fedora)).toContain("--symlink usr/lib64 /lib64");
  });

  it("binds real loader directories on split-usr hosts, /lib32 and /libx32 included", () => {
    const args = buildRlmRuntimeBindArgs(
      "/bin/python3",
      fakeFs({ present: ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"] }),
    );
    for (const dir of ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"]) {
      expect(triples(args)).toContain(`--ro-bind ${dir} ${dir}`);
    }
    // /bin/python3 is inside a bound directory, so nothing more is added.
    expect(triples(args)).toHaveLength(7);
  });

  it("binds a python installed outside /usr: its prefix, or the whole store or brew tree", () => {
    const optPython = buildRlmRuntimeBindArgs(
      "/usr/local/bin/python3",
      fakeFs({ realpaths: { "/usr/local/bin/python3": "/opt/py313/bin/python3.13" } }),
    );
    expect(triples(optPython)).toContain("--ro-bind /opt/py313 /opt/py313");

    const nix = buildRlmRuntimeBindArgs("/nix/store/abc-python3-3.13/bin/python3", fakeFs({}));
    expect(triples(nix)).toContain("--ro-bind /nix/store /nix/store");

    const guix = buildRlmRuntimeBindArgs("/gnu/store/xyz-python-3.11/bin/python3", fakeFs({}));
    expect(triples(guix)).toContain("--ro-bind /gnu/store /gnu/store");

    const brew = buildRlmRuntimeBindArgs(
      "/home/linuxbrew/.linuxbrew/bin/python3",
      fakeFs({
        realpaths: {
          "/home/linuxbrew/.linuxbrew/bin/python3":
            "/home/linuxbrew/.linuxbrew/Cellar/python@3.13/3.13.1/bin/python3.13",
        },
      }),
    );
    expect(triples(brew)).toContain(
      "--ro-bind /home/linuxbrew/.linuxbrew /home/linuxbrew/.linuxbrew",
    );
  });

  it("refuses a python whose prefix would show a home folder, the workspace or another drive", () => {
    const refusedFor = (python: string, protectedDirs: readonly string[] = ["/home/u"]) =>
      resolveRlmRuntimeBinds(python, { probe: fakeFs({}), protectedDirs }).ok;
    expect(refusedFor("/home/u/bin/python3")).toBe(false); // would bind /home/u
    expect(refusedFor("/home/u/python3")).toBe(false); // not a <prefix>/bin layout
    expect(refusedFor("/srv/py/python3")).toBe(false);
    expect(refusedFor("/opt/python3")).toBe(false);
    expect(refusedFor("/srv/bin/python3")).toBe(false); // prefix /srv
    expect(refusedFor("/tmp/x/bin/python3")).toBe(false); // covered again inside
    expect(refusedFor("/run/media/u/stick/bin/python3")).toBe(false);
    expect(refusedFor("/opt/tools/bin/not-python")).toBe(false);
    // A prefix that holds the workspace or her home would show all of it.
    expect(refusedFor("/data/work/bin/python3", ["/home/u", "/data/work/project"])).toBe(false);
    expect(refusedFor("/data/bin/python3", ["/data/u"])).toBe(false);

    expect(refusedFor("/opt/bin/python3")).toBe(false); // prefix /opt
    expect(refusedFor("/var/roothome/bin/python3")).toBe(false); // Silverblue's root home
    // Per-user data trees: ~/.local/share holds keyrings and her own data folder.
    expect(refusedFor("/home/u/.local/bin/python3")).toBe(false);
    expect(refusedFor("/home/u/.config/bin/python3")).toBe(false);
    // A python install with its own folder under home is still fine (uv, conda).
    expect(refusedFor("/home/u/.local/share/uv/python/cpython-3.13/bin/python3.13")).toBe(true);
    expect(refusedFor("/home/u/miniconda3/bin/python3")).toBe(true);

    // Fedora Silverblue: /home links to /var/home, so python's real path is under /var/home
    // while $HOME still reads /home/u.
    const silverblue = fakeFs({
      realpaths: { "/home/u/bin/python3": "/var/home/u/bin/python3", "/home/u": "/var/home/u" },
    });
    expect(
      resolveRlmRuntimeBinds("/home/u/bin/python3", {
        probe: silverblue,
        protectedDirs: ["/home/u"],
      }).ok,
    ).toBe(false);
    // Even when the home folder's real path isn't known, /var/home/<user> is a home folder.
    expect(
      resolveRlmRuntimeBinds("/var/home/u/bin/python3", { probe: fakeFs({}), protectedDirs: [] })
        .ok,
    ).toBe(false);
    // A workspace reached through a link is compared by its real path too.
    const linkedWorkspace = fakeFs({ realpaths: { "/w/project": "/data/tools/project" } });
    expect(
      resolveRlmRuntimeBinds("/data/tools/bin/python3", {
        probe: linkedWorkspace,
        protectedDirs: ["/home/u", "/w/project"],
      }).ok,
    ).toBe(false);
    // A `..` left in a path that can't be resolved is normalised before the checks.
    expect(
      resolveRlmRuntimeBinds("/home/u/x/../bin/python3", {
        probe: fakeFs({ unresolvable: ["/home/u/x/../bin/python3"] }),
        protectedDirs: ["/home/u"],
      }).ok,
    ).toBe(false);

    const pyenv = resolveRlmRuntimeBinds("/home/u/.pyenv/versions/3.13.1/bin/python3.13", {
      probe: fakeFs({}),
      protectedDirs: ["/home/u", "/home/u/project"],
    });
    expect(pyenv.ok).toBe(true);
    if (pyenv.ok) {
      expect(triples(pyenv.args)).toContain(
        "--ro-bind /home/u/.pyenv/versions/3.13.1 /home/u/.pyenv/versions/3.13.1",
      );
    }
  });

  it("runs python by its real path, so a link from outside the bound tree still starts", () => {
    const probe = fakeFs({
      links: { "/bin": "usr/bin" },
      realpaths: { "/home/u/.local/bin/python3": "/usr/bin/python3.12" },
    });
    const r = resolveRlmRuntimeBinds("/home/u/.local/bin/python3", { probe });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.execPath).toBe("/usr/bin/python3.12");
    // Nothing of the home folder is bound for it.
    expect(triples(r.args).some((b) => b.includes("/home/"))).toBe(false);
    const args = buildRlmBwrapArgs({
      sandboxDir: "/tmp/rlm-sandbox-x",
      mounts: [],
      pythonBinary: "/home/u/.local/bin/python3",
      fsProbe: probe,
    });
    expect(args).toContain("/usr/bin/python3.12");
    expect(args).not.toContain("/home/u/.local/bin/python3");
  });

  it("never binds / even for a python sitting at the top of the disk", () => {
    const r = resolveRlmRuntimeBinds("/python3", { probe: fakeFs({}) });
    expect(r.ok).toBe(false);
  });

  it.runIf(process.platform === "linux" && bwrapBinary !== null)(
    "refuses before running when the python install can't be bound safely",
    async () => {
      const workspaceDir = makeTempDir("rlm-harden-badpy-");
      // An executable "python3" that is not in a <prefix>/bin/ install (and lives under /tmp).
      const fakePython = join(workspaceDir, "python3");
      writeFileSync(fakePython, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const res = await executeRlmPythonRepl({
        workspaceDir,
        requireBubblewrap: true,
        pythonBinaryPath: fakePython,
        code: "RESULT = 1",
      });
      expect(res.ok).toBe(false);
      expect(res.isolationMode).toBe("refused");
      expect(res.error ?? "").toContain("can bind without showing more of the disk");
    },
  );

  it.runIf(process.platform === "linux" && bwrapBinary !== null && pythonBinary !== null)(
    "shows the code only the runtime: no /run, no buses, no home, no other drives",
    async () => {
      // A runner with no session bus would pass the bus checks even unfixed; the listing of /
      // is the check that means something on every host.
      expect(readdirSync("/run").length).toBeGreaterThan(0);
      expect(existsSync("/var")).toBe(true);
      const workspaceDir = makeTempDir("rlm-harden-ws-");
      const res = await executeRlmPythonRepl({
        workspaceDir,
        requireBubblewrap: true,
        code: [
          "import os",
          'RESULT = {"root": sorted(os.listdir("/")),',
          '          "user_bus": os.path.exists(f"/run/user/{os.getuid()}/bus"),',
          '          "system_bus": os.path.exists("/run/dbus/system_bus_socket")}',
        ].join("\n"),
      });
      expect(res.error ?? "").toBe("");
      expect(res.ok).toBe(true);
      expect(res.isolationMode).toBe("bwrap");
      const seen = JSON.parse(res.resultText ?? "null") as {
        root: string[];
        user_bus: boolean;
        system_bus: boolean;
      };
      expect(seen.user_bus).toBe(false);
      expect(seen.system_bus).toBe(false);
      const allowed = new Set([
        "bin",
        "sbin",
        "lib",
        "lib32",
        "lib64",
        "libx32",
        "usr",
        "etc",
        "dev",
        "proc",
        "tmp",
        "nix",
        "gnu",
        "home",
        "opt",
      ]);
      expect(seen.root.filter((e) => !allowed.has(e))).toEqual([]);
      // home/opt/nix/gnu appear only when the host's python itself lives there.
      for (const absent of ["run", "var", "mnt", "media", "srv", "root"]) {
        expect(seen.root).not.toContain(absent);
      }
    },
  );
});

describe("RLM Python REPL chat tool", () => {
  it("requires bwrap whenever the permission policy counted on it, whatever the model asked for", async () => {
    const workspaceDir = makeTempDir("rlm-harden-req-");
    // A file that exists but is not an executable bwrap, so the executor's own check fails.
    const notBwrap = join(workspaceDir, "not-bwrap");
    writeFileSync(notBwrap, "not a binary");
    const out = await runReplTool(
      makeToolHost(workspaceDir),
      {
        kernelSandboxAvailable: () => true,
        bwrapBinaryPath: notBwrap,
        // Any verified executable passes the python check; the run is refused before it starts.
        pythonBinaryPath: process.execPath,
      },
      "RESULT = 1",
    );
    expect(out).toContain("bubblewrap (bwrap) was required");
  });

  it.runIf(pythonBinary !== null)(
    "keeps the asked-about subprocess fallback when the policy saw no bwrap",
    async () => {
      const workspaceDir = makeTempDir("rlm-harden-fallback-");
      const notBwrap = join(workspaceDir, "not-bwrap");
      writeFileSync(notBwrap, "not a binary");
      const out = await runReplTool(
        makeToolHost(workspaceDir),
        {
          kernelSandboxAvailable: () => false,
          bwrapBinaryPath: notBwrap,
          ...(pythonBinary ? { pythonBinaryPath: pythonBinary } : {}),
        },
        "RESULT = 1",
        COLD_PYTHON_REPL_MS,
      );
      expect(out).not.toContain("bubblewrap (bwrap) was required");
      expect(out).toContain("RLM Python REPL succeeded");
    },
    testLimit(COLD_PYTHON_REPL_MS + 5_000),
  );
});
