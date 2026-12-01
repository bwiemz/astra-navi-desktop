import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  applyGpuCompositingEscapeHatch,
  hasDisableGpuCompositingEscapeHatch,
  isWin32MpoGuardEnabled,
  resolveRecreateShowBehavior,
  Win32MpoFlickerGuard,
} from "../src/main/win32MpoGuard.ts";

describe("Win32 DWM/MPO automatic fullscreen flicker guard", () => {
  it("switches a floating overlay to solid-docked on Win32 fullscreen game start and restores on exit", () => {
    const guard = new Win32MpoFlickerGuard({
      platform: "win32",
      argv: ["electron", "."],
      env: {},
      configuredMode: "floating",
    });

    expect(guard.isActive()).toBe(false);
    expect(guard.effectiveWindowMode()).toBe("floating");

    const engaged = guard.onFullscreenGameStarted("Cyberpunk2077.exe");
    expect(engaged).toEqual({
      changed: true,
      previousEffectiveMode: "floating",
      effectiveMode: "solid-docked",
      active: true,
      activeGame: "Cyberpunk2077.exe",
      preserveFocus: true,
      reason: "mpo-guard-engaged",
    });
    expect(guard.isActive()).toBe(true);
    expect(guard.effectiveWindowMode()).toBe("solid-docked");
    // Persisted user preference must remain untouched.
    expect(guard.snapshot().configuredMode).toBe("floating");

    // Repeated game start while already active must not thrash window recreation.
    const repeat = guard.onFullscreenGameStarted("EldenRing.exe");
    expect(repeat.changed).toBe(false);
    expect(repeat.reason).toBe("unchanged");
    expect(repeat.effectiveMode).toBe("solid-docked");
    expect(repeat.activeGame).toBe("EldenRing.exe");

    const released = guard.onFullscreenGameEnded();
    expect(released).toEqual({
      changed: true,
      previousEffectiveMode: "solid-docked",
      effectiveMode: "floating",
      active: false,
      activeGame: null,
      preserveFocus: true,
      reason: "mpo-guard-released",
    });
    expect(guard.isActive()).toBe(false);
    expect(guard.effectiveWindowMode()).toBe("floating");
  });

  it("does not revert to floating if the user explicitly switched to solid-docked during gameplay", () => {
    const guard = new Win32MpoFlickerGuard({
      platform: "win32",
      argv: ["electron", "."],
      env: {},
      configuredMode: "floating",
    });

    expect(guard.onFullscreenGameStarted("Helldivers2.exe").changed).toBe(true);

    // User explicitly selects solid-docked while game is running.
    const sync = guard.syncConfiguredMode("solid-docked");
    expect(sync.changed).toBe(false);
    expect(sync.effectiveMode).toBe("solid-docked");
    expect(sync.active).toBe(false);

    // Exiting the game honors the user's explicit solid-docked preference.
    const ended = guard.onFullscreenGameEnded();
    expect(ended.changed).toBe(false);
    expect(ended.effectiveMode).toBe("solid-docked");
  });

  it("immediately shields floating mode if user switches solid-docked -> floating mid-game", () => {
    const guard = new Win32MpoFlickerGuard({
      platform: "win32",
      argv: ["electron", "."],
      env: {},
      configuredMode: "solid-docked",
    });

    expect(guard.onFullscreenGameStarted("WarThunder.exe").changed).toBe(false);
    expect(guard.isActive()).toBe(false);

    const sync = guard.syncConfiguredMode("floating");
    expect(sync.changed).toBe(false);
    expect(sync.effectiveMode).toBe("solid-docked");
    expect(sync.active).toBe(true);

    const ended = guard.onFullscreenGameEnded();
    expect(ended.changed).toBe(true);
    expect(ended.effectiveMode).toBe("floating");
    expect(ended.reason).toBe("mpo-guard-released");
  });

  it("stays inactive on non-win32 platforms and when explicitly opted out", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const guard = new Win32MpoFlickerGuard({
        platform,
        argv: ["electron", "."],
        env: {},
        configuredMode: "floating",
      });
      expect(guard.snapshot().enabled).toBe(false);
      expect(guard.onFullscreenGameStarted("cs2").changed).toBe(false);
      expect(guard.effectiveWindowMode()).toBe("floating");
    }

    expect(isWin32MpoGuardEnabled("win32", ["electron", "--no-win32-mpo-guard"], {})).toBe(false);
    expect(isWin32MpoGuardEnabled("win32", ["electron"], { ASTRA_NAVI_WIN32_MPO_GUARD: "0" })).toBe(
      false,
    );
    expect(
      isWin32MpoGuardEnabled("win32", ["electron"], { AI_CHAN_WIN32_MPO_GUARD: "false" }),
    ).toBe(false);

    const optedOut = new Win32MpoFlickerGuard({
      platform: "win32",
      argv: ["electron", "--no-win32-mpo-guard"],
      env: {},
      configuredMode: "floating",
    });
    expect(optedOut.onFullscreenGameStarted("Valorant.exe").changed).toBe(false);
    expect(optedOut.effectiveWindowMode()).toBe("floating");
  });

  it("preserves the --disable-gpu-compositing CLI and env escape hatch", () => {
    expect(hasDisableGpuCompositingEscapeHatch(["electron", "."], {})).toBe(false);
    expect(hasDisableGpuCompositingEscapeHatch(["electron", "--disable-gpu-compositing"], {})).toBe(
      true,
    );
    expect(
      hasDisableGpuCompositingEscapeHatch(["electron"], {
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
      }),
    ).toBe(true);
    expect(
      hasDisableGpuCompositingEscapeHatch(["electron"], {
        AI_CHAN_DISABLE_GPU_COMPOSITING: "true",
      }),
    ).toBe(true);

    const appendSwitch = vi.fn();
    const switches = new Set<string>();
    const commandLine = {
      hasSwitch: (name: string) => switches.has(name),
      appendSwitch: (name: string) => {
        switches.add(name);
        appendSwitch(name);
      },
    };

    expect(applyGpuCompositingEscapeHatch(commandLine, ["electron"], {})).toBe(false);
    expect(appendSwitch).not.toHaveBeenCalled();

    expect(
      applyGpuCompositingEscapeHatch(commandLine, ["electron", "--disable-gpu-compositing"], {}),
    ).toBe(true);
    expect(appendSwitch).toHaveBeenCalledTimes(1);
    expect(appendSwitch).toHaveBeenCalledWith("disable-gpu-compositing");

    // Calling again when already registered must not duplicate the switch.
    expect(
      applyGpuCompositingEscapeHatch(commandLine, ["electron"], {
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
      }),
    ).toBe(true);
    expect(appendSwitch).toHaveBeenCalledTimes(1);

    const guardWithEscapeHatch = new Win32MpoFlickerGuard({
      platform: "win32",
      argv: ["electron", "--disable-gpu-compositing"],
      env: {},
      configuredMode: "floating",
    });
    expect(guardWithEscapeHatch.snapshot().gpuCompositingDisabled).toBe(true);
  });

  it("never steals focus or pops up hidden overlays when recreating the window", () => {
    expect(resolveRecreateShowBehavior({ wasVisible: false, preserveFocus: true })).toBe("hidden");
    expect(resolveRecreateShowBehavior({ wasVisible: false, preserveFocus: false })).toBe("hidden");
    expect(resolveRecreateShowBehavior({ wasVisible: true, preserveFocus: true })).toBe(
      "showInactive",
    );
    expect(resolveRecreateShowBehavior({ wasVisible: true, preserveFocus: false })).toBe("show");
  });

  it("wires the Win32 MPO flicker guard and escape hatch cleanly in src/main/index.ts and verify-clean-windows.ps1", async () => {
    const mainSource = await readFile(join(process.cwd(), "src/main/index.ts"), "utf8");
    expect(mainSource).toContain("applyGpuCompositingEscapeHatch(app.commandLine");
    expect(mainSource).toContain("win32MpoGuard.onFullscreenGameStarted(game)");
    expect(mainSource).toContain("win32MpoGuard.onFullscreenGameEnded()");
    expect(mainSource).toContain("win32MpoGuard.effectiveWindowMode()");
    expect(mainSource).toContain("resolveRecreateShowBehavior");

    const psVerifySource = await readFile(
      join(process.cwd(), "scripts/verify-clean-windows.ps1"),
      "utf8",
    );
    expect(psVerifySource).toContain("System.Text.UTF8Encoding($false)");
    expect(psVerifySource).toContain("$OutputEncoding = $utf8NoBom");
  });
});
