/**
 * One answer to "can this machine run Python with the modules a test needs?", above all the
 * D-Bus bindings (`dbus-python` + PyGObject's GLib) that the ANCS worker and the mock BlueZ
 * service in the live D-Bus tests are written against.
 *
 * Having `python3` is not enough: the bindings are separate distribution packages
 * (python3-dbus and python3-gi on Debian/Ubuntu), so the probe imports exactly what the scripts
 * import. Where that fails the tests are skipped with one readable line; in CI on Linux the
 * workflow installs them, so there they run for real and fail loudly when missing.
 */
import { spawnSync } from "node:child_process";
import {
  announceHostSkip,
  hiddenForTest,
  hiddenReason,
  hostSkipReason,
  hostToolRequired,
} from "./hostTools.ts";

export interface PythonImportProbe {
  readonly usable: boolean;
  /** Why not, or what was found. Always non-empty. */
  readonly reason: string;
}

const PROBE_TIMEOUT_MS = 15_000;
const cache = new Map<string, PythonImportProbe>();

/**
 * Runs `python3 -c <code>` once per file and code (each test file has its own module graph)
 * and remembers whether it exited cleanly. `tool` names it for ASTRA_TEST_HIDE_TOOLS and in
 * reasons; `what` describes what is needed, e.g. "Python D-Bus bindings (python3-dbus, python3-gi)".
 */
export function probePythonImports(tool: string, what: string, code: string): PythonImportProbe {
  const key = `${tool}\0${code}`;
  const known = cache.get(key);
  if (known) return known;
  let result: PythonImportProbe;
  if (hiddenForTest(tool)) {
    result = { usable: false, reason: hiddenReason(tool) };
  } else {
    const run = spawnSync("python3", ["-c", code], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "ignore", "pipe"],
    });
    if (run.error) {
      const errno = (run.error as NodeJS.ErrnoException).code;
      result = {
        usable: false,
        reason:
          errno === "ENOENT"
            ? `python3 not installed (needed for ${what})`
            : `python3 could not run (${run.error.message})`,
      };
    } else if (run.status !== 0) {
      const lastLine = (run.stderr ?? "").trim().split("\n").at(-1) ?? "";
      result = {
        usable: false,
        reason: `${what} not installed${lastLine ? ` (${lastLine})` : ""}`,
      };
    } else {
      result = { usable: true, reason: `python3 imports ${what}` };
    }
  }
  cache.set(key, result);
  return result;
}

export interface PythonImportsGate {
  /** For `it.skipIf(!gate.run)`: false only off CI where the imports fail (skip line printed). */
  readonly run: boolean;
  /** Call first in the gated test: throws the CI failure (CI=true on Linux) when missing. */
  require(): void;
}

/**
 * The skip-locally / fail-in-CI gate for any test that runs `python3` with extra modules, e.g.
 * `pythonImportsGate("python-yaml", "PyYAML (python3-yaml)", "import yaml")`.
 */
export function pythonImportsGate(tool: string, what: string, code: string): PythonImportsGate {
  const probe = probePythonImports(tool, what, code);
  const run = probe.usable || hostToolRequired();
  if (!run) announceHostSkip(tool, probe.reason);
  return {
    run,
    require: () => {
      if (probe.usable) return;
      throw new Error(
        `This test needs ${what}, and CI must provide it (CI=true on Linux): ${probe.reason}.`,
      );
    },
  };
}

/** What the live D-Bus scripts import, nothing more. */
const DBUS_IMPORTS =
  "import dbus, dbus.service, dbus.mainloop.glib, gi; from gi.repository import GLib";
const DBUS_WHAT = "Python D-Bus bindings (python3-dbus, python3-gi)";

const dbusProbe = probePythonImports("python-dbus", DBUS_WHAT, DBUS_IMPORTS);

/** True where `python3` can import dbus-python and GLib from PyGObject. */
export const HAS_PYTHON_DBUS: boolean = dbusProbe.usable;

/** True where a test that needs them must fail rather than skip: CI on Linux. */
export const PYTHON_DBUS_REQUIRED: boolean = hostToolRequired();

/** The one line a skipped live D-Bus test shows. */
export const PYTHON_DBUS_SKIP_REASON: string = `[python-dbus] ${hostSkipReason(dbusProbe.reason)}`;

/**
 * Whether tests that need the Python D-Bus bindings run here: yes where they import, and yes in
 * CI on Linux even when they do not, so that `requirePythonDbus` fails them there. Prints the
 * skip line (once) when not.
 */
export function shouldRunPythonDbus(): boolean {
  if (HAS_PYTHON_DBUS || PYTHON_DBUS_REQUIRED) return true;
  announceHostSkip("python-dbus", dbusProbe.reason);
  return false;
}

/** Call first in a test gated by `shouldRunPythonDbus`: throws the CI failure when missing. */
export function requirePythonDbus(): void {
  if (HAS_PYTHON_DBUS) return;
  throw new Error(
    `These tests need ${DBUS_WHAT}, and CI must provide them (CI=true on Linux): ${dbusProbe.reason}. ` +
      "Install them (sudo apt-get install -y python3-dbus python3-gi).",
  );
}
