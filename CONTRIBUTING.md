# Contributing to Astra Navi Desktop

Contributions are warmly welcome — especially **physical Apple Silicon (MLX/CoreAudio/AX) & iOS/Xcode testing**, **non-KDE Linux Wayland compositor verification** (GNOME, Hyprland, Sway, pure X11), **Windows UIA/WGC refinements**, evaluation cases (`evals/`), security hardening (`tests/`, `tests/e2e/tier5/`, `src/core/ruleAudit.ts`), browser extension companion enhancements (`browser-bridge/`), UI/accessibility improvements, and open 2D/VRM character tooling.

## Quick Development Setup

Requirements:
- **Node.js 24 or newer** (`package.json` uses native TypeScript execution for CLI scripts)
- **npm**

Install and run the full check & verification suite:

```sh
npm install
npm run check                  # TypeScript typecheck (node + web), ESLint, and 485 Vitest unit files (5,847 tests)
npm run test:e2e               # 79 independent 5-tier E2E & adversarial security files (742 tests)
npm run build                  # Electron main + preload + renderer build
npm run eval -- --fuzz         # 500-case deterministic security/taint fuzz gate
npm run eval -- --audit        # Static policy & rule-conflict audit
npm run route-check -- --words-only  # Deterministic tool-router check
npm run prompt-size -- --ci    # Prompt & tool token budget check
npm run check:model-sizes      # Verify catalog GGUF/mmproj byte sizes against remote headers
```

In a checkout you already had, run `npm install` again after pulling: the Settings page tests run the real page in `happy-dom`, a new dev dependency, and fail to start without it. `rolldown`, which the plugin build imports, is now declared as well; it was already installed as one of Vite's dependencies.

Tests may reach this machine only. Both Vitest configs load `tests/setupNetworkGuard.ts`, which refuses a connection, UDP send or DNS question to anything but loopback (127.0.0.0/8, ::1, `localhost`, Unix sockets) and fails the test that tried, naming the destination and the call stack. When a test needs an address that is not this machine, use `192.0.2.x` or `198.51.100.x`, or a name under `.example`. The guard runs inside Node only: it does not stop a non-Node program a test starts, or a Node child given its own environment. `npm run test:offline` (Linux, needs bubblewrap) runs both suites with no network device but loopback, which stops those too; CI runs it (there with `ASTRA_NAVI_OFFLINE_NETNS=sudo`, see the script). Every test file also gets a temporary home folder of its own (HOME, USERPROFILE, AppData, the XDG folders and the temporary folder), and a guard fails any test that opens, looks at or writes anything under your real home folder, or on Windows any network path, in Node child processes too, and in Vitest's thread pools (a test file whose guard did not install fails): a test that needs a home sets its own.

On Windows, run the tests from Git Bash, or put Git for Windows' `usr\bin` and `cmd` folders on PATH: the suites run git, sh, printf, sleep and openssl, check for them before any test runs, and stop with one message naming what is missing. pdftotext (poppler) is optional; the PDF test is skipped without it. Windows gets a 60-second default time limit per test, since starting a process there costs several times what it does on Linux. When a test file ends, the processes it started and left running are stopped and named (`… were still running when it ended …`), and a home that cannot be removed is reported as `Test home NOT removed: <folder>`.

A change under `plugins/` needs `npm run build:plugins` and a signature by the release key (`docs/RELEASING.md`). The CI job `verify-plugins` fails without it.

### Running the Headless Daemon & CLI Locally

```sh
node src/cli/index.ts daemon start --foreground
node src/cli/index.ts health --json
node src/cli/index.ts chat "hello" --dry-run
```

### Running the Full LLM Eval Suite

If you have a local GGUF model configured or downloaded:

```sh
npm run eval                                           # Full 212-case suite using auto-selected model
ASTRA_NAVI_BRAIN=small npm run eval -- --label dev     # Explicit brain tier (small | standard | large)
npm run eval -- --cpu 4 --cases tools/timer            # Run subset on CPU
```

See [evals/README.md](evals/README.md) for case authoring, all 11 categories, scoring rules, character drift gates (`--gate-character`), and trace replay (`--replay`).

## Coding Conventions

- Strict TypeScript across both `tsconfig.node.json` and `tsconfig.web.json` (`erasableSyntaxOnly`): no `any`, explicit `type` imports (`import type ...`), and `.ts` extensions on relative imports in Node/core modules.
- **Keep `src/core/`, `src/daemon/`, and `src/cli/` Electron-free and OS-agnostic:** never import `"electron"` directly outside `src/main/`, and route OS-specific integrations through dedicated platform adapters (`src/core/platform/`).
- Keep `src/renderer/` free of Node built-ins (`node:*`).
- Preserve security invariants documented in [SECURITY.md](SECURITY.md) and [docs/OPEN_SPEC.md](docs/OPEN_SPEC.md): single-pass literal slot substitution in `persona.ts`, default system prompt byte-identity, MCP10 `ToolSequenceGuard` dual-gate, pre-transmit TLS pinning, Base64 UTF-8 PowerShell path encoding in `winSandbox.ts`, and symlink/path containment.
- Run `npm run check` (and `npm run test:e2e` for daemon/runtime/security changes) before opening a pull request.

## Cross-Platform OS Backends (`PlatformAdapter`)

Operating-system integration lives behind [`PlatformAdapter`](src/core/platform/adapter.ts), keeping security invariants (full-name accessibility control matching, foreground-window re-verification before clicks, terminal typing protections, and hands-off enforcement) uniform across platforms:

| File | Scope |
| ---- | ----- |
| `src/core/platform/adapter.ts` | `PlatformAdapter` & `MobileRuntimeAdapter` capability contracts |
| `src/core/platform/linux.ts` | `LinuxPlatformAdapter` (KDE KWin, Hyprland, Sway, X11 EWMH, AT-SPI2, PipeWire, Spectacle/Grim, Btrfs) |
| `src/core/platform/xdgPortal.ts` | Linux Wayland XDG Desktop Portal (`ScreenCast`, `GlobalShortcuts`, `RemoteDesktop`) |
| `src/core/platform/windows.ts` | `WindowsPlatformAdapter` (Win32 / UIA `win-hands.exe` / WGC / WASAPI / DXGI LUID / VSS) |
| `src/core/platform/winSandbox.ts` | Windows secondary desktop, Windows Sandbox `.wsb`, ReFS CoW & VSS Base64-encoded PowerShell contracts |
| `src/core/platform/macos.ts` | `MacOsPlatformAdapter` (JXA, `AXUIElement`, `ScreenCaptureKit`/`screencapture`, CoreAudio, APFS `cp -c`, Seatbelt) |
| `src/core/platform/mobile.ts` | `BridgeMobileRuntimeAdapter` (Android `phone-app/` & iOS `ios-app/` parity contract) |
| `src/core/platform/safety.ts` | Cross-platform desktop safety guards |

### High-Value Cross-Platform Contributor Areas

1. **Physical Apple Silicon (`darwin`) & iOS (`ios-app/`) testers:** While macOS Tahoe 26.3 (`x86_64` VM) passes the runtime, APFS snapshot, `PluginSandbox`, IPC, and security gates, physical Apple Silicon verification of `MlxAdapter` (`src/core/providers/mlx.ts`), `ScreenCaptureKit` permissions, and Xcode 15+ builds of `ios-app/` (Face ID unlock + `CameraBorrowBridge`) is warmly welcomed. The Swift code has never been compiled outside CI, and the app has not been run on a device. Its core builds and tests on a Mac without opening Xcode: `cd ios-app && swift test`.
2. **Non-KDE Wayland & pure X11 Linux desktops:** Live verification reports and fixes on GNOME Mutter, Hyprland, Sway, and pure X11 sessions for `XdgDesktopPortalAdapter` and `LinuxPlatformAdapter`.
3. **Windows physical GPU & Store MSIX packaging:** Live physical DirectX/Vulkan VRAM-yield runs (`scripts/verify-clean-windows.ps1`) and Authenticode/MSIX packaging refinements.

## Character Assets & Intellectual Property Policy

- The compiled default character **Astra Navi** (`assets/models/ai-navigator/`) is an original asset bundled under an All-Rights-Reserved bundled-app asset license (see [NOTICE.md](NOTICE.md)). Master Blender source rigs and Supporter palette variants live in the separate private Supporter overlay repository.
- **Never commit third-party, fan-art, game-ripped, or proprietary character models** (`.pmx`, `.pmd`, `.vrm`, `.fbx`, `.blend`, `.aichan`, `.astranavi`) into this repository. `.gitignore` explicitly blocks character binaries outside the whitelisted default `assets/models/ai-navigator/ai-navigator.pmx`.
- Users who own or hold rights to `.vrm`, `.pmx`, or MIT Layered Sprite 2D rigs (`src/shared/avatar2d.ts`) can import them locally via drag-and-drop, **Import character model…**, or `npm run import-model`.
