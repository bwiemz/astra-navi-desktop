/**
 * The invisible test desktop's stand-in notification server (scripts/test-desktop-notify.py).
 * With no owner of org.freedesktop.Notifications, Electron's Notification.show() blocks its
 * main thread for GDBus's 25 s timeout per call, so a live check in the test desktop would
 * see a frozen app that a real desktop never shows. The stand-in answers at once and writes
 * each notification down, so a check can also read what she sent.
 */
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";

const run = promisify(execFile);
const STUB = fileURLToPath(new URL("../scripts/test-desktop-notify.py", import.meta.url));

function works(command: string, args: readonly string[]): boolean {
  return spawnSync(command, args, { stdio: "ignore", timeout: 10_000 }).status === 0;
}

/** Only where a private session bus and GLib's own Python bindings exist, as on his desktop. */
const usable =
  process.platform === "linux" &&
  works("sh", ["-c", "command -v dbus-run-session && command -v gdbus"]) &&
  works("python3", [
    "-c",
    "import gi; gi.require_version('Gio', '2.0'); from gi.repository import Gio",
  ]);

const BUS = "--dest org.freedesktop.DBus --object-path /org/freedesktop/DBus";
const NOTES = "--dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications";
/** Every call is bounded, so a stand-in that never answers fails the test instead of hanging it. */
const CALL = "gdbus call --session --timeout 5";

/**
 * Runs `script` on a private session bus with the stand-in already serving (writing to `log`),
 * and returns its output. The stand-in is held to 40 s, so nothing it starts outlives a failure.
 */
async function onPrivateBus(
  dir: string,
  script: string,
  log = join(dir, "notify.log"),
): Promise<string> {
  const inner = `
    timeout 40 python3 "$STUB" --log "$LOG" >"$DIR/out" 2>"$DIR/err" &
    stub=$!
    for _ in $(seq 1 400); do grep -qx ready "$DIR/out" 2>/dev/null && break; sleep 0.05; done
    if ! grep -qx ready "$DIR/out" 2>/dev/null; then
      echo "The stand-in never said ready: $(cat "$DIR/err")" >&2; kill "$stub"; exit 97
    fi
    ${script}
    kill "$stub"; wait "$stub" 2>/dev/null
    true`;
  const { stdout } = await run("dbus-run-session", ["--", "bash", "-c", inner], {
    env: { ...process.env, STUB, DIR: dir, LOG: log },
    timeout: 45_000,
  });
  return stdout;
}

describe.skipIf(!usable)("the test desktop's stand-in notification server", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  it(
    "owns the name, answers at once and writes each notification down",
    async () => {
      dir = await mkdtemp(join(tmpdir(), "notify-stub-"));
      const out = await onPrivateBus(
        dir,
        `${CALL} ${BUS} --method org.freedesktop.DBus.NameHasOwner org.freedesktop.Notifications
       # A bare -1 would read as an option to gdbus, so it goes as GVariant text.
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.Notify \\
         "Astra Navi" 0 "" "She gave up" "Her voice <b>broke</b>." "[]" "{}" "int32 -1"
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.Notify \\
         "Astra Navi" 0 "" "Second" "x" "[]" "{}" 5000
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.Notify \\
         "Astra Navi" 1 "" "First, again" "y" "[]" "{}" "int32 -1"
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.CloseNotification 2
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.GetServerInformation
       ${CALL} ${NOTES} --method org.freedesktop.Notifications.GetCapabilities`,
      );
      expect(out.trim().split("\n")).toEqual([
        "(true,)",
        "(uint32 1,)",
        "(uint32 2,)",
        // A notification that replaces another keeps its id, as a real server does.
        "(uint32 1,)",
        "()",
        "('aichan-test-desktop', 'Astra Navi tests', '1', '1.2')",
        "(['body'],)",
      ]);
      const lines = (await readFile(join(dir, "notify.log"), "utf8")).trim().split("\n");
      const sent = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        sent.map(({ id, replaces, app, summary, body, timeout }) => ({
          id,
          replaces,
          app,
          summary,
          body,
          timeout,
        })),
      ).toEqual([
        {
          id: 1,
          replaces: 0,
          app: "Astra Navi",
          summary: "She gave up",
          body: "Her voice <b>broke</b>.",
          timeout: -1,
        },
        { id: 2, replaces: 0, app: "Astra Navi", summary: "Second", body: "x", timeout: 5000 },
        { id: 1, replaces: 1, app: "Astra Navi", summary: "First, again", body: "y", timeout: -1 },
      ]);
      for (const note of sent) expect(Number.isNaN(Date.parse(String(note["at"])))).toBe(false);
    },
    testLimit(50_000),
  );

  it(
    "a second one does not wait in line for the name: it says so and exits",
    async () => {
      dir = await mkdtemp(join(tmpdir(), "notify-stub-"));
      const out = await onPrivateBus(
        dir,
        `timeout 10 python3 "$STUB" >"$DIR/out2" 2>"$DIR/err2"; echo "exit $?"
       cat "$DIR/err2"`,
      );
      expect(out).toMatch(/^exit 1$/m);
      expect(out).toContain("org.freedesktop.Notifications is already owned");
    },
    testLimit(50_000),
  );
  it(
    "a log it cannot write to never costs a caller its answer",
    async () => {
      dir = await mkdtemp(join(tmpdir(), "notify-stub-"));
      // /dev/full refuses every write as a full disk would.
      const out = await onPrivateBus(
        dir,
        `${CALL} ${NOTES} --method org.freedesktop.Notifications.Notify \\
         "Astra Navi" 0 "" "Full disk" "x" "[]" "{}" "int32 -1"
       cat "$DIR/err"`,
        "/dev/full",
      );
      expect(out).toMatch(/^\(uint32 1,\)$/m);
      expect(out).toContain("Could not write a notification down");
    },
    testLimit(50_000),
  );

  it(
    "a log it cannot open: it says so and exits with 3, before taking the name",
    async () => {
      dir = await mkdtemp(join(tmpdir(), "notify-stub-"));
      const ran = spawnSync("python3", [STUB, "--log", join(dir, "missing", "notify.log")], {
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(ran.status).toBe(3);
      expect(ran.stderr).toContain("Cannot open the notification log");
    },
    testLimit(30_000),
  );
});
