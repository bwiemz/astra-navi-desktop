import type * as AmbientPresence from "../../src/core/ambientPresence.ts";

type AmbientPresenceModule = typeof AmbientPresence;

/**
 * The ambient presence module with the daemon's iPhone link (ANCS) as on a PC with no
 * Bluetooth, for a test whose daemon turns ambient presence on or calls `ambient.ancs.start`:
 *
 *   vi.mock("../src/core/ambientPresence.ts", async (importOriginal) =>
 *     (await import("./helpers/ancsOffBluetooth.ts")).ancsOffBluetooth(await importOriginal()),
 *   );
 *
 * Left alone, that daemon's ANCS starts a worker on the system bus that reads the paired
 * devices from the user's real Bluetooth and advertises itself there as "Astra Navi". Here it
 * takes the manager's non-Linux path instead: no worker, no bus, nothing left running.
 * Everything else in the module is the real one, and a manager a test builds itself is
 * untouched. The stand-in wins over any `ancs.platform` the daemon was given.
 */
export function ancsOffBluetooth(real: AmbientPresenceModule): AmbientPresenceModule {
  return {
    ...real,
    createP6AmbientAndAncsSubsystems: (options) =>
      real.createP6AmbientAndAncsSubsystems({
        ...options,
        ancs: { ...options.ancs, platform: "win32" },
      }),
  };
}
