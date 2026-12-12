/**
 * A service unit for Linux or macOS names its daemon entry the POSIX way, whatever system writes
 * it. The entry was joined under the app's folder with `join` from `node:path`, which on Windows
 * is the Windows one: a Linux unit made there for `/opt/Astra Navi Desktop/resources/app.asar`
 * ran `\opt\Astra Navi Desktop\resources\app.asar\out\daemon\entry.cjs`, and the doctor, looking
 * for `out/daemon/entry.cjs`, rewrote a unit without it. Here `node:path` is the Windows one, as
 * it is on Windows.
 */
import type * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import { generateServiceUnit, resolveServiceLaunch } from "../src/daemon/serviceUnits.ts";

describe("a Linux or macOS service unit's entry where node:path is Windows'", () => {
  it("stands in Windows' node:path", () => {
    expect(sep).toBe("\\");
  });

  it("names the compiled entry of a packaged Linux unit with forward slashes", () => {
    const probed: string[] = [];
    const unit = generateServiceUnit({
      platform: "linux",
      packaged: true,
      appRoot: "/opt/Astra Navi Desktop/resources/app.asar",
      nodePath: "/opt/Astra Navi Desktop/astra-navi-desktop",
      fileExists: (p) => {
        probed.push(p);
        return p.endsWith("out/daemon/entry.cjs");
      },
    });
    expect(probed[0]).toBe("/opt/Astra Navi Desktop/resources/app.asar/out/daemon/entry.cjs");
    expect(unit.launch.entryPath).toBe(
      "/opt/Astra Navi Desktop/resources/app.asar/out/daemon/entry.cjs",
    );
    expect(unit.content).toContain(
      'ExecStart="/opt/Astra Navi Desktop/astra-navi-desktop" "/opt/Astra Navi Desktop/resources/app.asar/out/daemon/entry.cjs" daemon start --foreground',
    );
  });

  it("names the packaged entry it falls back to, and a macOS one, with forward slashes", () => {
    const linux = resolveServiceLaunch({
      platform: "linux",
      packaged: true,
      appRoot: "/opt/AstraNavi",
      nodePath: "/opt/AstraNavi/astra-navi-desktop",
      fileExists: () => false,
    });
    expect(linux.entryPath).toBe("/opt/AstraNavi/out/daemon/entry.cjs");

    const mac = resolveServiceLaunch({
      platform: "darwin",
      packaged: true,
      appRoot: "/Applications/Astra Navi Desktop.app/Contents/Resources/app.asar",
      nodePath: "/Applications/Astra Navi Desktop.app/Contents/MacOS/Astra Navi Desktop",
      fileExists: (p) => p.endsWith("out/cli/index.js"),
    });
    expect(mac.entryPath).toBe(
      "/Applications/Astra Navi Desktop.app/Contents/Resources/app.asar/out/cli/index.js",
    );
  });

  it("names the dev source entry of an unpackaged Linux checkout with forward slashes", () => {
    const dev = resolveServiceLaunch({
      platform: "linux",
      packaged: false,
      appRoot: "/home/dev/astra",
      nodePath: "/usr/bin/node",
      fileExists: () => false,
    });
    expect(dev.mode).toBe("dev");
    expect(dev.entryPath).toBe("/home/dev/astra/src/cli/index.ts");
  });

  it("still joins a Windows unit's entry the Windows way, and this machine's own folder its way", () => {
    const win = resolveServiceLaunch({
      platform: "win32",
      packaged: true,
      appRoot: "C:\\Program Files\\Astra Navi Desktop\\resources\\app.asar",
      nodePath: "C:\\Program Files\\Astra Navi Desktop\\Astra Navi Desktop.exe",
      fileExists: () => false,
    });
    expect(win.entryPath).toBe(
      "C:\\Program Files\\Astra Navi Desktop\\resources\\app.asar\\out\\daemon\\entry.cjs",
    );

    // A folder of this machine (here a Windows one) given for a Linux unit is joined as this
    // machine joins its own paths: it is no POSIX path to begin with.
    const local = resolveServiceLaunch({
      platform: "linux",
      packaged: true,
      appRoot: "C:\\Users\\user\\astra",
      nodePath: "C:\\Users\\user\\astra\\astra-navi-desktop",
      fileExists: () => false,
    });
    expect(local.entryPath).toBe("C:\\Users\\user\\astra\\out\\daemon\\entry.cjs");
  });
});
