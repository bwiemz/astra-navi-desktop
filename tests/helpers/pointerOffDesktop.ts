import { SpatialContextBinder } from "../../src/core/spatialBinding.ts";
import type { AstraDaemon } from "../../src/daemon/runtime.ts";

/**
 * A process id no program can have: Linux hands out ids up to 2^22 at most. The binder's AT-SPI
 * probe looks for controls only in the program that owns the window under the pointer, so with
 * this one it finds none.
 */
export const NO_SUCH_PID = 2_147_483_647;

/**
 * A pointer binder for a voice controller under test: the pointer is a set spot with nothing
 * there. Given no position, a binder asks the desktop itself (xdotool, then X11 from Python),
 * and given no window or control lookups it asks the window manager and AT-SPI.
 */
export function pointerOnNothing(): SpatialContextBinder {
  return new SpatialContextBinder({
    getCursorPosition: async () => ({ x: 0, y: 0 }),
    getWindowAt: async () => null,
    getElementAtPoint: async () => null,
  });
}

/**
 * Keeps a started daemon's own pointer binder off this computer's desktop. That binder is made
 * by the daemon with no pointer (the app gives it one) and its lookups cannot be replaced, so
 * the pointer is set to a spot over a stand-in window whose program does not exist, with no
 * controls to read. Without the pointer it would ask xdotool and X11; without the window, its
 * AT-SPI probe would read the first program on the real desktop; and asking the hands helper
 * for the window's controls would start it. On Linux the AT-SPI probe still runs once per
 * capture (a Python program, awaited, given 0.75 s), and finds nothing in a program that does
 * not exist.
 */
export function pointerOffDesktop(daemon: AstraDaemon): void {
  const binder = daemon.getSpatialBinder();
  const adapter = daemon.getPlatformAdapter();
  if (!binder || !adapter) {
    throw new Error("Expected the daemon's spatial binder and platform adapter");
  }
  binder.setCursorProvider(() => ({ x: 0, y: 0 }));
  const desktop = adapter as unknown as {
    windowManager: { windowAt: (x: number, y: number) => Promise<unknown> };
    accessibilityTree: { controls: (query: unknown) => Promise<unknown> };
  };
  desktop.windowManager.windowAt = () =>
    Promise.resolve({ id: "stand-in", pid: NO_SUCH_PID, app: "stand-in", title: "Stand-in" });
  desktop.accessibilityTree.controls = () =>
    Promise.resolve({ window: "Stand-in", controls: [], more: 0, text: [] });
}
