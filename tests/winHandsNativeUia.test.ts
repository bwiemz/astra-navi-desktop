import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Hands, type Control, type ControlList } from "../src/core/hands.ts";
import {
  parseUiaControlsJson,
  WindowsPlatformAdapter,
} from "../src/core/platform/windows.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WIN_NATIVE_DIR = join(ROOT, "hands", "win-hands-native");
const PROGRAM_CS_PATH = join(WIN_NATIVE_DIR, "Program.cs");
const UIA_BRIDGE_CS_PATH = join(WIN_NATIVE_DIR, "UiaBridge.cs");
const CSPROJ_PATH = join(WIN_NATIVE_DIR, "WinHands.csproj");
const PS1_PATH = join(ROOT, "hands", "win_hands.ps1");

describe("Phase 3 Track 4a: Windows Native COM IUIAutomation (win-hands-native)", () => {
  it("replaces UIA_FALLBACK stubs with native Win32Bridge COM handlers while preserving NativeAOT & security contracts", () => {
    const programCs = readFileSync(PROGRAM_CS_PATH, "utf8");
    const uiaBridgeCs = readFileSync(UIA_BRIDGE_CS_PATH, "utf8");
    const csproj = readFileSync(CSPROJ_PATH, "utf8");

    // 1. UIA_FALLBACK stub removed; controls/press/fill routed directly to Win32Bridge.Dispatch
    expect(programCs).not.toContain('throw new InvalidOperationException("UIA_FALLBACK")');
    expect(programCs).not.toContain("UIA_FALLBACK");
    expect(programCs).toContain('"controls" => HandleControls(payload)');
    expect(programCs).toContain('"press" => HandlePress(payload)');
    expect(programCs).toContain('"fill" => HandleFill(payload)');

    // 2. Binary ANHF serve capabilities advertise native controls/press/fill alongside existing verbs
    expect(programCs).toContain('"controls",');
    expect(programCs).toContain('"press",');
    expect(programCs).toContain('"fill",');
    expect(programCs).toContain('"audio_pcm_probe",');
    expect(programCs).toContain('"cursor_and_window",');

    // 3. Existing CI/security invariants remain 100% intact in Program.cs
    expect(programCs).toContain("SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)");
    expect(programCs).toContain("HardenDllSearchOrder()");
    expect(programCs).toContain('"ANHF"u8');
    expect(programCs).toContain("ASTRA_HANDS_AUTH_TOKEN");
    expect(programCs).toContain("CryptographicOperations.FixedTimeEquals");
    expect(programCs).toContain('case "ping":');
    expect(programCs).toContain('case "version":');
    expect(programCs).toContain('"volume-get"');
    expect(programCs).toContain('args[0] == "--serve"');

    // 4. NativeAOT flags & zero-unsafe / zero-reflection serialization preserved
    expect(csproj).toContain("<PublishAot Condition=\"'$(RuntimeIdentifier)' == 'win-x64'\">true</PublishAot>");
    expect(csproj).toContain("<EnableAotAnalyzer Condition=\"'$(PublishAot)' == 'true'\">true</EnableAotAnalyzer>");
    expect(csproj).toContain("<AllowUnsafeBlocks>false</AllowUnsafeBlocks>");
    expect(csproj).toContain("<PublishTrimmed>true</PublishTrimmed>");
    expect(csproj).toContain("<TrimMode>full</TrimMode>");

    // All UIA DTOs registered in source-generated WinHandsJsonContext
    expect(programCs).toContain("[JsonSerializable(typeof(UiaControlRect))]");
    expect(programCs).toContain("[JsonSerializable(typeof(UiaControlItem))]");
    expect(programCs).toContain("[JsonSerializable(typeof(UiaControlItem[]))]");
    expect(programCs).toContain("[JsonSerializable(typeof(UiaPressResult))]");
    expect(programCs).toContain("[JsonSerializable(typeof(UiaFillResult))]");

    // Zero reflection-based COM activation, zero unsafe blocks, zero shell invocations across both C# files
    for (const [label, src] of [
      ["Program.cs", programCs],
      ["UiaBridge.cs", uiaBridgeCs],
    ] as const) {
      expect(src, `${label}: no unsafe blocks`).not.toMatch(/\bunsafe\s*\{/);
      expect(src, `${label}: no dynamic COM reflection`).not.toMatch(
        /Type\.GetTypeFromCLSID|Activator\.CreateInstance|Marshal\.GetObjectForIUnknown|\bComImport\b|\bdynamic\s+/,
      );
      expect(src, `${label}: no UseShellExecute=true`).not.toMatch(/UseShellExecute\s*=\s*true/i);
      expect(src, `${label}: no shell binaries`).not.toMatch(/\b(?:cmd\.exe|powershell|pwsh)\b/i);
    }
  });

  it("uses authoritative Windows SDK UIA COM CLSID/IIDs, pattern IDs, bounded traversal, and safe fallbacks", () => {
    const programCs = readFileSync(PROGRAM_CS_PATH, "utf8");
    const uiaBridgeCs = readFileSync(UIA_BRIDGE_CS_PATH, "utf8");

    // CUIAutomation CLSID & IUIAutomation IID + CUIAutomation8/IUIAutomation2 timeouts (UIAutomationClient.h)
    expect(programCs.toLowerCase()).toContain("ff48dba4-60ef-4201-aa87-54103eef594e");
    expect(programCs.toLowerCase()).toContain("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee");
    expect(uiaBridgeCs.toLowerCase()).toContain("e22ad333-b25f-460c-83d0-0581107395c9");
    expect(uiaBridgeCs.toLowerCase()).toContain("34723aff-0c9d-49d0-9896-7ab52df8cd8a");
    expect(uiaBridgeCs).toContain("UiaConnectionTimeoutMs");
    expect(uiaBridgeCs).toContain("UiaTransactionTimeoutMs");

    // Control pattern IIDs & numeric UIA pattern IDs (UIAutomationClient.h)
    expect(uiaBridgeCs.toLowerCase()).toContain("fb377fbe-8ea6-46d5-9c73-6499642d3059"); // IUIAutomationInvokePattern
    expect(uiaBridgeCs.toLowerCase()).toContain("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"); // IUIAutomationValuePattern
    expect(uiaBridgeCs.toLowerCase()).toContain("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"); // IUIAutomationTogglePattern
    expect(uiaBridgeCs.toLowerCase()).toContain("a8efa66a-0fda-421a-9194-38021f3578ea"); // IUIAutomationSelectionItemPattern
    expect(uiaBridgeCs.toLowerCase()).toContain("619be086-1f4e-4ee4-bafa-210128738730"); // IUIAutomationExpandCollapsePattern
    expect(uiaBridgeCs).toContain("UiaInvokePatternId = 10000");
    expect(uiaBridgeCs).toContain("UiaValuePatternId = 10002");
    expect(uiaBridgeCs).toContain("UiaExpandCollapsePatternId = 10005");
    expect(uiaBridgeCs).toContain("UiaSelectionItemPatternId = 10010");
    expect(uiaBridgeCs).toContain("UiaTogglePatternId = 10015");

    // Bounded depth/element/node limits to prevent runaway tree walks
    expect(uiaBridgeCs).toContain("DefaultUiaMaxDepth");
    expect(uiaBridgeCs).toContain("MaxUiaAllowedDepth");
    expect(uiaBridgeCs).toContain("DefaultUiaMaxElements");
    expect(uiaBridgeCs).toContain("MaxUiaAllowedElements");
    expect(uiaBridgeCs).toContain("MaxUiaVisitedNodes");
    expect(uiaBridgeCs).toContain("MaxUiaChildrenPerNode");

    // Deterministic COM lifetime management
    expect(uiaBridgeCs).toContain("ReleaseComObject(");
    expect(uiaBridgeCs).toContain("SysFreeString(");

    // Safe center-click fallback honors window bounds, occlusion, foreground window, and clamped SendInput coords
    const clickFallbackStart = uiaBridgeCs.indexOf("private static void PerformSafeCenterClickFallback(");
    expect(clickFallbackStart).toBeGreaterThan(-1);
    const clickFallbackBody = uiaBridgeCs.slice(clickFallbackStart, clickFallbackStart + 2500);
    expect(clickFallbackBody).toContain("PointInsideRect(cx, cy, target.WindowRect)");
    expect(clickFallbackBody).toContain("GetForegroundWindow()");
    expect(clickFallbackBody).toContain("WindowFromPoint(");
    expect(clickFallbackBody).toContain("Math.Clamp(");
    expect(clickFallbackBody).toContain("SendInput(");
  });

  it("enforces fail-closed CurrentIsPassword and sensitive-field redaction BEFORE any name/value read or mutation", () => {
    const programCs = readFileSync(PROGRAM_CS_PATH, "utf8");
    const uiaBridgeCs = readFileSync(UIA_BRIDGE_CS_PATH, "utf8");

    // 1. Existing QueryUiaFocusedElement ordering intact in Program.cs
    const focusedStart = programCs.indexOf("QueryUiaFocusedElement(");
    expect(focusedStart).toBeGreaterThan(-1);
    expect(programCs.indexOf("getIsPassword", focusedStart)).toBeLessThan(
      programCs.indexOf("getName", focusedStart),
    );

    // 2. CheckUiaPasswordFailClosed queries slot 35 (get_CurrentIsPassword) and fails closed on hr < 0 or rawPw != 0
    const checkPwStart = uiaBridgeCs.indexOf("private static bool CheckUiaPasswordFailClosed(");
    expect(checkPwStart).toBeGreaterThan(-1);
    const checkPwBody = uiaBridgeCs.slice(checkPwStart, checkPwStart + 700);
    expect(checkPwBody).toContain("GetComMethod<UiaElementGetIntDelegate>(elem, 35)");
    expect(checkPwBody).toContain("if (hrPassword < 0)");
    expect(checkPwBody).toContain("return true;");
    expect(checkPwBody).toContain("if (rawPw != 0)");

    // 3. In WalkWindowControls: CheckUiaPasswordFailClosed MUST precede ReadUiaElementNameSafe and TryReadUiaValue
    const walkStart = uiaBridgeCs.indexOf("private static List<WalkedControlEntry> WalkWindowControls(");
    expect(walkStart).toBeGreaterThan(-1);
    const pwWalkIdx = uiaBridgeCs.indexOf("CheckUiaPasswordFailClosed(elem", walkStart);
    const readNameWalkIdx = uiaBridgeCs.indexOf("ReadUiaElementNameSafe(elem)", walkStart);
    const readValWalkIdx = uiaBridgeCs.indexOf("TryReadUiaValue(elem)", walkStart);
    expect(pwWalkIdx).toBeGreaterThan(walkStart);
    expect(pwWalkIdx).toBeLessThan(readNameWalkIdx);
    expect(readNameWalkIdx).toBeLessThan(readValWalkIdx);

    // 4. Defensive check inside TryReadUiaValue before ValuePattern acquisition
    const tryValStart = uiaBridgeCs.indexOf("private static string? TryReadUiaValue(");
    expect(tryValStart).toBeGreaterThan(-1);
    const tryValPwIdx = uiaBridgeCs.indexOf("CheckUiaPasswordFailClosed(elem", tryValStart);
    const tryValPatIdx = uiaBridgeCs.indexOf("UiaValuePatternId", tryValStart);
    expect(tryValPwIdx).toBeGreaterThan(tryValStart);
    expect(tryValPwIdx).toBeLessThan(tryValPatIdx);

    // 5. In HandlePress: CheckUiaPasswordFailClosed precedes ReadUiaElementNameSafe & TryInvokePattern
    const pressStart = uiaBridgeCs.indexOf("private static string HandlePress(");
    expect(pressStart).toBeGreaterThan(-1);
    const pressPwIdx = uiaBridgeCs.indexOf("CheckUiaPasswordFailClosed(targetElem", pressStart);
    const pressNameIdx = uiaBridgeCs.indexOf("ReadUiaElementNameSafe(targetElem)", pressStart);
    const pressInvokeIdx = uiaBridgeCs.indexOf("TryInvokePattern(targetElem)", pressStart);
    expect(pressPwIdx).toBeGreaterThan(pressStart);
    expect(pressPwIdx).toBeLessThan(pressNameIdx);
    expect(pressNameIdx).toBeLessThan(pressInvokeIdx);
    expect(uiaBridgeCs.slice(pressStart, pressInvokeIdx)).toContain("Refused password control.");

    // 6. In HandleFill: CheckUiaPasswordFailClosed precedes name/value/mutation; read-only & terminal checks enforced
    const fillStart = uiaBridgeCs.indexOf("private static string HandleFill(");
    expect(fillStart).toBeGreaterThan(-1);
    const fillPwIdx = uiaBridgeCs.indexOf("CheckUiaPasswordFailClosed(targetElem", fillStart);
    const fillNameIdx = uiaBridgeCs.indexOf("ReadUiaElementNameSafe(targetElem)", fillStart);
    const fillSetValIdx = uiaBridgeCs.indexOf("TrySetValueViaValuePattern(targetElem", fillStart);
    expect(fillPwIdx).toBeGreaterThan(fillStart);
    expect(fillPwIdx).toBeLessThan(fillNameIdx);
    expect(fillNameIdx).toBeLessThan(fillSetValIdx);
    expect(uiaBridgeCs.slice(fillStart, fillSetValIdx + 400)).toContain("Refused password field.");
    expect(uiaBridgeCs.slice(fillStart, fillSetValIdx + 400)).toContain("Field is read-only.");
    expect(uiaBridgeCs.slice(fillStart, fillPwIdx)).toContain("Refused protected credential window.");
    expect(uiaBridgeCs.slice(fillStart, fillPwIdx)).toContain("Refused terminal window.");

    // 7. SendInput fill fallback re-verifies foreground + focused element is NOT a password box
    const fillFbStart = uiaBridgeCs.indexOf("private static void PerformSafeSendInputFillFallback(");
    expect(fillFbStart).toBeGreaterThan(-1);
    const fillFbBody = uiaBridgeCs.slice(fillFbStart, fillFbStart + 2200);
    expect(fillFbBody).toContain("GetFocusedElement");
    expect(fillFbBody).toContain("CheckUiaPasswordFailClosed(focused");
    expect(fillFbBody).toContain("Refused password field.");
  });

  it("maintains exact JSON schema parity with src/core/hands.ts, WindowsPlatformAdapter, and win_hands.ps1", async () => {
    const ps1 = readFileSync(PS1_PATH, "utf8");
    // Reference checks against win_hands.ps1 verbs & refusal messages
    expect(ps1).toContain("Refused password control.");
    expect(ps1).toContain("Refused password field.");

    // Simulated exact JSON payloads produced by UiaBridge.cs (source-generated WinHandsJsonContext)
    const nativeControlsJson = JSON.stringify([
      {
        n: 1,
        kind: "edit",
        name: "GreetingField",
        value: "Hello initial",
        greyed: false,
        focused: true,
        hidden: false,
        rect: { x: 80, y: 100, width: 240, height: 26 },
      },
      {
        n: 2,
        kind: "password",
        name: "[REDACTED]",
        greyed: false,
        focused: false,
        hidden: false,
        rect: { x: 80, y: 140, width: 240, height: 26 },
        isPassword: true,
        redacted: true,
      },
      {
        n: 3,
        kind: "checkbox",
        name: "Enable Auto Sync",
        on: false,
        greyed: false,
        focused: false,
        hidden: false,
        rect: { x: 80, y: 180, width: 180, height: 24 },
      },
      {
        n: 4,
        kind: "button",
        name: "Submit Action",
        greyed: false,
        focused: false,
        hidden: false,
        rect: { x: 80, y: 220, width: 140, height: 32 },
      },
      {
        n: 5,
        kind: "listitem",
        name: "Profile A",
        selected: true,
        greyed: false,
        focused: false,
        hidden: true,
      },
    ]);

    // 1. Direct parseUiaControlsJson compatibility
    const parsed: Control[] = parseUiaControlsJson(nativeControlsJson);
    expect(parsed).toHaveLength(5);
    expect(parsed[0]).toEqual({
      n: 1,
      kind: "edit",
      name: "GreetingField",
      value: "Hello initial",
      greyed: false,
      focused: true,
      hidden: false,
      rect: { x: 80, y: 100, width: 240, height: 26 },
    });
    expect(parsed[1]).toEqual({
      n: 2,
      kind: "password",
      name: "[REDACTED]",
      greyed: false,
      focused: false,
      hidden: false,
      rect: { x: 80, y: 140, width: 240, height: 26 },
    });
    expect(parsed[1]?.value).toBeUndefined();
    expect(parsed[2]?.on).toBe(false);
    expect(parsed[4]?.selected).toBe(true);
    expect(parsed[4]?.hidden).toBe(true);
    expect(parsed[4]?.rect).toBeUndefined();

    // 2. End-to-end Hands + WindowsPlatformAdapter parity across controls / press / fill
    const adapter = new WindowsPlatformAdapter({
      scriptPath: PS1_PATH,
      runScript: async (verb, payload) => {
        const req = payload as Record<string, unknown>;
        if (verb === "controls") return nativeControlsJson;
        if (verb === "press") {
          if (req["which"] === 2) throw new Error("Refused password control.");
          if (req["name"] === "Enable Auto Sync") {
            return JSON.stringify({ kind: "checkbox", name: "Enable Auto Sync", on: true, method: "toggle" });
          }
          return JSON.stringify({ kind: "button", name: "Submit Action", method: "invoke" });
        }
        if (verb === "fill") {
          if (req["which"] === 2) throw new Error("Refused password field.");
          return JSON.stringify({
            field: String(req["name"] ?? "GreetingField"),
            now: String(req["text"] ?? ""),
            method: "value_pattern",
          });
        }
        return "true";
      },
    });

    const hands = new Hands({ script: "/unused/hands.py", adapter });
    try {
      const list: ControlList = await hands.controls({ pid: 4242, title: "WinHands UIA Test App" });
      expect(list.window).toBe("WinHands UIA Test App");
      expect(list.controls).toHaveLength(5);
      expect(list.controls[1]?.kind).toBe("password");
      expect(list.controls[1]?.name).toBe("[REDACTED]");
      expect(list.controls[1]?.value).toBeUndefined();

      const pressedBtn = await hands.press(
        { pid: 4242, title: "WinHands UIA Test App" },
        { name: "Submit Action" },
      );
      expect(pressedBtn).toEqual({ kind: "button", name: "Submit Action" });

      const pressedChk = await hands.press(
        { pid: 4242, title: "WinHands UIA Test App" },
        { name: "Enable Auto Sync" },
      );
      expect(pressedChk).toEqual({ kind: "checkbox", name: "Enable Auto Sync", on: true });

      const filled = await hands.fill(
        { pid: 4242, title: "WinHands UIA Test App" },
        { name: "GreetingField" },
        "Updated via COM",
      );
      expect(filled).toEqual({ field: "GreetingField", now: "Updated via COM" });

      // Fail-closed password refusal propagates cleanly
      await expect(
        hands.press({ pid: 4242, title: "WinHands UIA Test App" }, { which: 2 }),
      ).rejects.toThrow(/Refused password control/i);
      await expect(
        hands.fill({ pid: 4242, title: "WinHands UIA Test App" }, { which: 2 }, "secret"),
      ).rejects.toThrow(/Refused password field/i);
    } finally {
      await hands.dispose();
      adapter.dispose();
    }
  });
});
