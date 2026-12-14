import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import {
  buildRlmBwrapArgs,
  buildRlmRuntimeBindArgs,
  createRlmPythonReplTools,
  executeRlmPythonRepl,
  resolveVerifiedRlmBwrapBinary,
  resolveVerifiedRlmPythonBinary,
  type RlmSandboxFsProbe,
} from "../src/core/rlmPythonRepl.ts";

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
): Promise<string> {
  const tool = createRlmPythonReplTools(host, services)[TOOLS.rlmPythonRepl];
  if (!tool) throw new Error("Expected the rlm_python_repl tool");
  return String(await tool.handler({ code } as never));
}

const pythonBinary = resolveVerifiedRlmPythonBinary();
const bwrapBinary = resolveVerifiedRlmBwrapBinary();

/** A fake host filesystem: `links` are symlinks with their targets, `present` real entries. */
function fakeFs(opts: {
  links?: Record<string, string>;
  present?: readonly string[];
  realpaths?: Record<string, string>;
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
    realpath: (path) => opts.realpaths?.[path] ?? path,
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

  it("never binds / even for a python sitting at the top of the disk", () => {
    const args = buildRlmRuntimeBindArgs("/python3", fakeFs({}));
    expect(triples(args)).toEqual(["--ro-bind /usr /usr"]);
  });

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
      );
      expect(out).not.toContain("bubblewrap (bwrap) was required");
      expect(out).toContain("RLM Python REPL succeeded");
    },
  );
});
