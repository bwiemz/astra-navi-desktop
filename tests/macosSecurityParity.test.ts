import { describe, expect, it, vi } from "vitest";
import {
  isMacOsSecureTextField,
  MACOS_KEY_CODES,
  MacOsPlatformAdapter,
  normalizeMacOsWindowAction,
  parseMacOsAxControlRecords,
  parseMacOsAxControlsJson,
  resolveMacOsKeyStroke,
  scaleMacOsPointerCoords,
} from "../src/core/platform/macos.ts";

describe("O-2a: macOS PlatformAdapter P0 security and correctness hardening", () => {
  it("excludes AXSecureTextField by BOTH role and subrole in controls() and parser, and preserves real rect bounds", async () => {
    expect(isMacOsSecureTextField("AXSecureTextField", "", "textfield")).toBe(true);
    expect(isMacOsSecureTextField("AXTextField", "AXSecureTextField", "textfield")).toBe(true);
    expect(isMacOsSecureTextField("AXTextField", "", "button")).toBe(false);

    const rawAxJson = JSON.stringify([
      {
        n: 1,
        kind: "textfield",
        axRole: "AXTextField",
        axSubrole: "AXSecureTextField",
        name: "Master Password",
        value: "LEAKED-CHROMIUM-PASS-123",
        focused: true,
        rect: { x: 100, y: 100, width: 220, height: 28 },
        axPath: [0, 1],
      },
      {
        n: 2,
        kind: "securetextfield",
        axRole: "AXSecureTextField",
        axSubrole: "",
        name: "API Secret",
        value: "LEAKED-APPKIT-PASS-456",
        focused: false,
        rect: { x: 100, y: 140, width: 220, height: 28 },
        axPath: [0, 2],
      },
      {
        n: 3,
        kind: "button",
        axRole: "AXButton",
        axSubrole: "",
        name: "Sign In",
        value: "",
        on: false,
        focused: false,
        rect: { x: 140, y: 200, width: 96, height: 32 },
        axPath: [0, 3],
      },
    ]);

    const parsed = parseMacOsAxControlsJson(rawAxJson);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      kind: "button",
      name: "Sign In",
      rect: { x: 140, y: 200, width: 96, height: 32 },
    });
    expect(JSON.stringify(parsed)).not.toContain("LEAKED-CHROMIUM-PASS-123");
    expect(JSON.stringify(parsed)).not.toContain("LEAKED-APPKIT-PASS-456");

    const records = parseMacOsAxControlRecords(rawAxJson);
    expect(records[0]?.axPath).toEqual([0, 3]);
    expect(records[0]?.axRole).toBe("AXButton");

    const invocations: Array<{ cmd: string; args: readonly string[] }> = [];
    const adapter = new MacOsPlatformAdapter({
      runCommand: async (cmd, args) => {
        invocations.push({ cmd, args });
        return { stdout: rawAxJson, stderr: "" };
      },
    });
    const list = await adapter.accessibilityTree.controls({ pid: 4242, title: "Login" });
    expect(list.controls).toHaveLength(1);
    expect(list.controls[0]?.name).toBe("Sign In");
    expect(list.controls[0]?.rect).toEqual({ x: 140, y: 200, width: 96, height: 32 });
    // Verify the JXA script checks role & subrole BEFORE reading el.value() and receives params via argv
    const script = invocations[0]?.args[3] ?? "";
    const argvPayload = invocations[0]?.args[5] ?? "";
    expect(script).toContain('subrole === "AXSecureTextField"');
    expect(script.indexOf('subrole === "AXSecureTextField"')).toBeLessThan(
      script.indexOf("const v = el.value()"),
    );
    expect(JSON.parse(argvPayload)).toEqual({ pid: 4242, title: "Login" });
  });

  it("replaces unfiltered entireContents()[n-1] indexing in press()/fill() with verified axPath/role/title lookup and AXSecureTextField refusal", async () => {
    const calls: Array<{ script: string; payload: Record<string, unknown> }> = [];
    const controlsJson = JSON.stringify([
      {
        n: 1,
        kind: "button",
        axRole: "AXButton",
        axSubrole: "",
        name: "Export",
        value: "",
        on: false,
        focused: false,
        rect: { x: 10, y: 20, width: 80, height: 30 },
        axPath: [2, 0, 5],
      },
      {
        n: 2,
        kind: "textfield",
        axRole: "AXTextField",
        axSubrole: "",
        name: "Filename",
        value: "draft.txt",
        on: true,
        focused: false,
        rect: { x: 10, y: 60, width: 200, height: 28 },
        axPath: [2, 1, 0],
      },
    ]);

    const adapter = new MacOsPlatformAdapter({
      runCommand: async (_cmd, args) => {
        const script = args[3] ?? "";
        const payload = args[5] ? (JSON.parse(args[5]) as Record<string, unknown>) : {};
        calls.push({ script, payload });
        if (payload["action"]) {
          return { stdout: JSON.stringify({ ok: true }), stderr: "" };
        }
        return { stdout: controlsJson, stderr: "" };
      },
    });

    const pressRes = await adapter.accessibilityTree.press(
      { pid: 777, title: "Editor" },
      { name: "Export" },
    );
    expect(pressRes).toEqual({ kind: "button", name: "Export", on: true });
    const pressCall = calls.find((c) => c.payload["action"] === "press");
    expect(pressCall?.payload).toMatchObject({
      pid: 777,
      windowTitle: "Editor",
      axPath: [2, 0, 5],
      expectedRole: "AXButton",
      expectedName: "Export",
      action: "press",
    });
    expect(pressCall?.script).toContain("Refused AXSecureTextField control.");

    const fillRes = await adapter.accessibilityTree.fill(
      { pid: 777, title: "Editor" },
      { name: "Filename" },
      "report.pdf",
    );
    expect(fillRes).toEqual({ field: "Filename", now: "report.pdf" });
    const fillCall = calls.find((c) => c.payload["action"] === "fill");
    expect(fillCall?.payload).toMatchObject({
      pid: 777,
      axPath: [2, 1, 0],
      expectedRole: "AXTextField",
      expectedName: "Filename",
      action: "fill",
      text: "report.pdf",
    });

    // If the live AX element mutated into AXSecureTextField between controls() and fill(), JXA refusal throws
    const secureRefuseAdapter = new MacOsPlatformAdapter({
      runCommand: async (_cmd, args) => {
        const payload = args[5] ? (JSON.parse(args[5]) as Record<string, unknown>) : {};
        if (payload["action"]) {
          return {
            stdout: JSON.stringify({ ok: false, error: "Refused AXSecureTextField control." }),
            stderr: "",
          };
        }
        return { stdout: controlsJson, stderr: "" };
      },
    });
    await expect(
      secureRefuseAdapter.accessibilityTree.fill(
        { pid: 777, title: "Editor" },
        { name: "Filename" },
        "secret",
      ),
    ).rejects.toThrow(/AXSecureTextField/i);
  });

  it("eliminates AppleScript newline/control-char injection in keys() via argv JSON and maps special keys to Carbon key codes", async () => {
    expect(MACOS_KEY_CODES["enter"]).toBe(36);
    expect(MACOS_KEY_CODES["tab"]).toBe(48);
    expect(MACOS_KEY_CODES["escape"]).toBe(53);

    expect(resolveMacOsKeyStroke(["cmd", "enter"], 2)).toEqual({
      kind: "keyCode",
      keyCode: 36,
      modifiers: ["command down"],
      repeat: 2,
    });
    expect(resolveMacOsKeyStroke(["shift", "tab"])).toEqual({
      kind: "keyCode",
      keyCode: 48,
      modifiers: ["shift down"],
      repeat: 1,
    });
    expect(resolveMacOsKeyStroke(["escape"])).toEqual({
      kind: "keyCode",
      keyCode: 53,
      modifiers: [],
      repeat: 1,
    });
    expect(resolveMacOsKeyStroke(["cmd", "shift", "k"])).toEqual({
      kind: "keystroke",
      key: "k",
      modifiers: ["command down", "shift down"],
      repeat: 1,
    });

    // Control-char / newline AppleScript injection payloads MUST throw before running osascript
    const runSpy = vi.fn(async () => ({ stdout: '{"ok":true}', stderr: "" }));
    const adapter = new MacOsPlatformAdapter({ runCommand: runSpy });
    for (const malicious of [
      ['a\ndo shell script "id"'],
      ['a"\rdo shell script "whoami"'],
      ["\x00"],
      ['enter\ndo shell script "pwn"'],
      ["multi_char_unknown"],
    ]) {
      await expect(adapter.inputInjector.keys(malicious)).rejects.toThrow();
    }
    expect(runSpy).not.toHaveBeenCalled();

    // Valid special key passes static JXA + argv JSON
    await adapter.inputInjector.keys(["cmd", "enter"], 1);
    expect(runSpy).toHaveBeenCalledTimes(1);
    const [cmd, args] = runSpy.mock.calls[0] as unknown as [string, readonly string[]];
    expect(cmd).toBe("osascript");
    expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(args[4]).toBe("--");
    expect(JSON.parse(args[5] ?? "{}")).toEqual({
      kind: "keyCode",
      keyCode: 36,
      modifiers: ["command down"],
      repeat: 1,
    });
  });

  it("scales [0..1] normalized pointer() coordinates against actual screen width/height instead of clicking (0,0)-(1,1)", async () => {
    expect(scaleMacOsPointerCoords(0.5, 0.25, 2560, 1440)).toEqual({
      x: 1280,
      y: 360,
      normalized: true,
    });
    expect(scaleMacOsPointerCoords(0.75, 0.5, 1920, 1080)).toEqual({
      x: 1440,
      y: 540,
      normalized: true,
    });

    const pointerPayloads: Record<string, unknown>[] = [];
    const adapter = new MacOsPlatformAdapter({
      runCommand: async (_cmd, args) => {
        if (args[4] === "--" && args[5]) {
          pointerPayloads.push(JSON.parse(args[5]) as Record<string, unknown>);
          return { stdout: '{"ok":true}', stderr: "" };
        }
        return {
          stdout: JSON.stringify({ width: 2560, height: 1440, windows: [] }),
          stderr: "",
        };
      },
    });

    await adapter.inputInjector.pointer(0.5, 0.25, { button: "left", clicks: 2 });
    expect(pointerPayloads).toHaveLength(1);
    expect(pointerPayloads[0]).toEqual({
      x: 1280,
      y: 360,
      normX: 0.5,
      normY: 0.25,
      button: "left",
      clicks: 2,
    });
  });

  it("handles canonical windowManager.act actions ('focus', 'maximize', 'minimize', 'close') and aliases cleanly", async () => {
    expect(normalizeMacOsWindowAction("focus")).toBe("focus");
    expect(normalizeMacOsWindowAction("activate")).toBe("focus");
    expect(normalizeMacOsWindowAction("restore")).toBe("focus");
    expect(normalizeMacOsWindowAction("maximize")).toBe("maximize");
    expect(normalizeMacOsWindowAction("zoom")).toBe("maximize");
    expect(normalizeMacOsWindowAction("minimize")).toBe("minimize");
    expect(normalizeMacOsWindowAction("close")).toBe("close");
    expect(normalizeMacOsWindowAction("bogus")).toBeNull();

    const actPayloads: Record<string, unknown>[] = [];
    const adapter = new MacOsPlatformAdapter({
      runCommand: async (_cmd, args) => {
        if (args[4] === "--" && args[5]) {
          actPayloads.push(JSON.parse(args[5]) as Record<string, unknown>);
        }
        return { stdout: "true", stderr: "" };
      },
    });

    expect(await adapter.windowManager.act("42:Notes", "focus")).toBe(true);
    expect(await adapter.windowManager.act("42:Notes", "maximize")).toBe(true);
    expect(await adapter.windowManager.act("42:Notes", "minimize")).toBe(true);
    expect(await adapter.windowManager.act("42:Notes", "close")).toBe(true);
    expect(actPayloads).toEqual([
      { pid: 42, title: "Notes", action: "focus" },
      { pid: 42, title: "Notes", action: "maximize" },
      { pid: 42, title: "Notes", action: "minimize" },
      { pid: 42, title: "Notes", action: "close" },
    ]);
  });
});
