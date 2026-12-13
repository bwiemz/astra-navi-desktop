import type { DesktopLayout, WindowDetail } from "../../src/core/desktop.ts";

/** A window with sensible defaults for presence tests. */
export function pwin(over: Partial<WindowDetail> & { id: string; app: string }): WindowDetail {
  return {
    title: "",
    active: false,
    minimized: false,
    pid: 1,
    fullScreen: false,
    dialog: false,
    x: 10,
    y: 20,
    width: 800,
    height: 600,
    ...over,
  };
}

export function layoutOf(...windows: WindowDetail[]): DesktopLayout {
  return { windows, width: 1920, height: 1080 };
}
