# Astra Navi Window Bridge (Optional GNOME 47–50 Shell Extension)

> **100% Optional & Manual Opt-In.** Astra Navi Desktop runs on GNOME Wayland without this extension via XDG Desktop Portals (`portal-only` mode). Install this extension only if you want **Window Perching** (companion window positioning onto active window title bars) on GNOME Shell 47, 48, 49, or 50 under Wayland.

## Why an Optional Extension?

GNOME Shell's Mutter compositor intentionally restricts Wayland clients from reading global active-window geometry or repositioning top-level windows across monitors. Rather than installing shell hooks automatically or relying on deprecated `Eval()` APIs, Astra Navi ships this minimal, single-file, zero-dependency ESM extension so security-conscious users can inspect every line before opting in.

## Manual Installation

```bash
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/astra-navi-window-bridge@astranavi.app"
mkdir -p "$EXT_DIR"
cp metadata.json extension.js "$EXT_DIR/"

# Log out and back in on Wayland so GNOME Shell discovers the new extension, then enable it:
gnome-extensions enable astra-navi-window-bridge@astranavi.app
```

Verify the session-bus service is active:

```bash
gdbus call --session \
  --dest app.astranavi.WindowBridge \
  --object-path /app/astranavi/WindowBridge \
  --method app.astranavi.WindowBridge.GetActiveWindow
```

## Uninstall

```bash
gnome-extensions disable astra-navi-window-bridge@astranavi.app
rm -rf "$HOME/.local/share/gnome-shell/extensions/astra-navi-window-bridge@astranavi.app"
```

When disabled or removed, Astra Navi automatically detects the absence of `app.astranavi.WindowBridge` on the session bus and degrades cleanly to `portal-only` mode with zero errors or polling spam.

## Security & Privacy Audit Checklist

Review `extension.js` directly against each invariant below:

1. **Session bus only (`Gio.BusType.SESSION`):** Exports only `app.astranavi.WindowBridge` at `/app/astranavi/WindowBridge`. Never opens network sockets, HTTP servers, or system-bus endpoints.
2. **Minimal 3-method D-Bus surface:**
   - `GetActiveWindow() -> s`: Returns JSON geometry/monitor info plus redacted active window metadata.
   - `MoveCompanionWindow(x: i, y: i) -> b`: Moves **only** Astra Navi's own companion window (`astra-navi-desktop` / `astra-navi`) using `move_frame(false, x, y)` (zero focus theft, integer bounds clamped to `[-32768, 32768]`, no-op while user grab/drag is active).
   - `SetCompanionLayer(keepAbove: b, skipTaskbar: b) -> b`: Applies always-on-top / sticky / skip-taskbar state **only** to Astra Navi's own companion window.
3. **In-extension privacy redaction BEFORE D-Bus emission:** Password managers, secret prompts, Tor Browser, crypto wallets, private/incognito browsing, sign-in/2FA dialogs, banking sessions, and percent-encoded variants are replaced with `"Private window"` (`privateInCompositor: true`) inside GNOME Shell before serialization. Astra Navi also applies the same filter again on the main-process bridge side (defense-in-depth).
4. **Zero privilege escalation, zero I/O, zero telemetry:** Does not import or invoke `Gio.Subprocess`, `GLib.spawn*`, `Gio.File`, `Soup`, `console.log`, or `log`.
5. **Clean `disable()` teardown:** Restores companion layer flags, unexports the D-Bus object, calls `Gio.bus_unown_name(...)`, and releases all references so GNOME Shell session locking / extension toggling leaves zero leaked handles.
