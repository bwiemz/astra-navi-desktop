/**
 * The one rule every "needs a program from the host" test follows (bubblewrap, sshd, dbus-daemon,
 * Python's D-Bus bindings, LuaJIT, ...):
 *
 * - Where the program is here, the test runs for real.
 * - Where it is missing on a developer's machine, the test is skipped, with ONE readable line on
 *   stderr saying which program is missing and that CI runs it (Vitest's default reporter shows
 *   no reason for a skip, and a skip nobody sees is how coverage drops out unnoticed).
 * - In CI on Linux it is never skipped: the workflow installs every one of these, so a missing
 *   program there means coverage silently lost, and the test fails loudly instead.
 *
 * `ASTRA_TEST_HIDE_TOOLS` (comma-separated: `bwrap`, `sshd`, `dbus-daemon`, `python-dbus`,
 * `python-yaml`, `luajit`) makes the probes report a program as missing even when it is
 * installed, so the skip path (and, with `CI=true`, the CI failure) can be checked on a machine
 * that has everything.
 */

/** True when a test that needs a host program must fail rather than skip: CI on Linux. */
export function hostToolRequired(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const ci = (env["CI"] ?? "").trim().toLowerCase();
  return platform === "linux" && ci !== "" && ci !== "0" && ci !== "false";
}

/** Whether `ASTRA_TEST_HIDE_TOOLS` asks the probes to treat `tool` as missing. */
export function hiddenForTest(tool: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["ASTRA_TEST_HIDE_TOOLS"] ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .includes(tool.toLowerCase());
}

/** The reason a probe gives when `ASTRA_TEST_HIDE_TOOLS` hides `tool`. */
export function hiddenReason(tool: string): string {
  return `${tool} is hidden by ASTRA_TEST_HIDE_TOOLS`;
}

/** The single line shown for a skip: what is missing, and that CI runs these tests. */
export function hostSkipReason(why: string): string {
  return `skipped: ${why} on this host (CI=true on Linux runs these tests for real)`;
}

const announced = new Set<string>();

/**
 * Prints the skip line once per test file (each file has its own module graph), straight to
 * stderr so it shows even though Vitest hides console output of skipped tests.
 */
export function announceHostSkip(tag: string, why: string): string {
  const line = `[${tag}] ${hostSkipReason(why)}`;
  if (!announced.has(line)) {
    announced.add(line);
    process.stderr.write(`${line}\n`);
  }
  return line;
}
