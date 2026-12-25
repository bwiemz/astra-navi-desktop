# Astra Navi Desktop — Distribution, Store Compliance & Focus Playbook

This playbook translates roadmap items **8, 9, and 10**, **Phase 4 (`P4-6b`) Signed Shipping & Auto-Update**, and the **Qwen3.5 MTP GGUF** runtime audit into concrete release checklists for shipping Astra Navi Desktop cleanly across **Windows (Azure Artifact Signing & MSIX)**, **macOS (Developer ID + Notarization)**, **Steam**, **GitHub / itch.io**, and **Linux**.

---

## 1. Steam (Primary Storefront — Free App)

### Packaging
- **The app (free):** Core local desktop companion (3D VRM/MMD stage, local GGUF brain, live MCP tool integration, editable memory, native vision sidecar, character bundles & persona cards, built-in offline voice).
- **No DLC, paid tiers or in-app purchases:** the app is free, and every build has every feature.

### Steamworks AI-Generated Content Disclosure (Ready-to-Paste Draft)
- **Live-Generated Content:** *Yes — local, on-device open-weight language model inference (default Qwen3.5 GGUF via `llama.cpp`, or an optional user-configured OpenAI-compatible server via Settings -> Advanced -> Models & engines, or Anthropic/OpenAI/Gemini bound with the `astra models bind` CLI, the key typed or piped in with `astra config set <path> --stdin` and kept sealed in `config.enc`).*
- **Pre-Generated Content:** *No AI-generated copyrighted assets; shipped default 3D navigator model and UI assets are original/properly licensed.*
- **Guardrails Disclosure:**
  1. All local inference and memory stay on the user's own hardware by default; no cloud prompts or telemetry are sent unless the user explicitly opts into an off-machine provider with per-session first-use consent (clearly badged in the companion window and reflected in the active persona prompt).
  2. Every mutating desktop, shell, file, browser, or MCP tool call passes through a centralized permission guard (`permissions.ts`) requiring explicit user approval.
  3. Untrusted external text (web pages, files, command output, MCP responses, notifications) taints the turn and enforces strict confirmation before side effects (`500/500` adversarial fuzz gate + `0` static audit findings).
  4. Users can report unexpected or problematic AI output directly in-app (**Report AI Output**).

### Steam Workshop Policy (Data-Only Launch — Scaffolded, Pending Workshop Integration)
- **Launch strictly with Data-Only Packs** (`avatar`, `voice`, `persona`, `emote-pack`), validated by `src/core/workshopPack.ts` (`auditWorkshopPackDirectory()`) once Steam Workshop loading is wired into runtime (not yet connected while Workshop is not live):
  - Requires `manifest.json` with `schemaVersion: 1` and `dataOnly: true`.
  - Allowlists only passive media/metadata assets (`.json`, `.vrm`, `.glb`, `.pmx`, `.pmd`, `.vrma`, `.vmd`, image & audio formats, `.txt`/`.md`).
  - Explicitly blocks symlinks, path traversal, HTML/SVG, and all script/executable binaries (`.js`, `.ts`, `.py`, `.sh`, `.ps1`, `.bat`, `.exe`, `.dll`, `.so`, `.dylib`, `.wasm`, `.node`, etc.).
- **Executable code plugins stay outside Steam Workshop:** Opt-in local code plugins are **Live (M4, Off by default, Linux-only `bwrap`)** outside Workshop via Ed25519-signed manifests, per-plugin approval, and rootless `bwrap` sandboxing (`src/core/pluginSandbox.ts` — failing closed on macOS/Windows and without `bwrap`), keeping Steam Workshop strictly data-only to avoid Workshop malware re-upload attacks.

---

## 2. Microsoft Store (MSIX — Policy 11.16 & Store Signing)

### Policy 11.16 (Live Generative AI) Checklist
- [x] **In-app AI output reporting (`src/core/aiReport.ts`, `#live-report-output`, `#ai-report-dialog`):** Users can report inaccurate, harmful/unsafe, out-of-character, or injection-related AI replies directly from the companion balloon. Reports scrub secrets (`withoutSecrets`), save locally under `exports/ai-reports/` in her folder in the user's Documents, and offer an explicit opt-in GitHub Issue link with zero automatic telemetry.
- [x] **Clear off-machine inference disclosure:** `#remote-inference-badge` visibly indicates whenever an effective route leaves this computer (via `ModelRouter` cloud providers `Anthropic`/`OpenAI`/`Gemini`, `routing.bindings`, single-turn `--model`/`modelOverride`, or an OpenAI-compatible LAN/external endpoint).
- [ ] **Windows Code Signing (2026 Azure Artifact Signing + MSIX):**
  - **Azure Artifact Signing (2026 Public Trust for Individual Developers):** Individual developers in the **United States and Canada** are now eligible for **Azure Artifact Signing Individual Public Trust** at **$9.99/month** (no 3-year organization requirement, no hardware USB token). Every signed binary receives an immediate publicly trusted short-lived (72-hour) certificate paired with an RFC 3161 timestamp (`http://timestamp.acs.microsoft.com`), passing **Windows Smart App Control** and SmartScreen cleanly.
  - **Inner NSIS Uninstaller & Unpacked Binaries (`electron-builder.yml`):** `win.azureSignOptions` (env-gated via `AZURE_CODE_SIGNING_ENDPOINT`, `AZURE_CODE_SIGNING_ACCOUNT`, `AZURE_CODE_SIGNING_CERT_PROFILE`, `AZURE_CODE_SIGNING_PUBLISHER`) and `win.verifyUpdateCodeSignature: true` ensure `electron-builder` signs both unpacked executables AND the inner NSIS uninstaller in addition to the outer installer and NativeAOT `win-hands.exe` (`win-x64` + `win-arm64` matrix legs in `.github/workflows/release.yml`).
  - **Microsoft Store (MSIX):** Microsoft Store also signs submitted MSIX packages using Microsoft's own store certificate at no extra per-release signing fee; in-app updates auto-disable automatically whenever `detectManagedDistributionChannel()` detects `msix`.

---

## 2b. macOS Signed & Notarized Release Pipeline (`package-macos`)

- **Canonical Bundle ID & Hardened Runtime (`electron-builder.yml`):**
  - Unified `appId: app.astranavi.Desktop` across macOS, Linux Flatpak, and native messaging manifests.
  - `mac.hardenedRuntime: true`, `mac.entitlements: build/entitlements.mac.plist`, `mac.entitlementsInherit: build/entitlements.mac.plist`, and `mac.notarize: true`.
  - **TCC `Info.plist` Usage Descriptions (`mac.extendInfo`):** Declares `NSAudioCaptureUsageDescription`, `NSMicrophoneUsageDescription`, `NSCameraUsageDescription`, and `NSAppleEventsUsageDescription` so macOS Privacy & Security prompts show clear local-first explanations.
  - **Clean Resource Packaging:** Excludes `hands/darwin-hands-native/{Sources,Tests,.build}/**` from `extraResources` so only the compiled & signed `darwin-hands` binary ships inside `.app/Contents/Resources/hands/darwin-hands-native/bin/darwin-hands`.
- **Separate Architecture Artifacts (`macos-15` Matrix):**
  - `.github/workflows/release.yml` (`package-macos`) builds separate Apple Silicon (`arm64`) and Intel (`x64`) `.dmg` and `.zip` artifacts on `macos-15` via `node scripts/package-release.ts --platform mac --arch <arm64|x64> --checksums`, avoiding bloated universal binaries while keeping native Swift `darwin-hands` builds lean.
  - **Signing & Notarization Guardrails:** Restricted to trusted release refs (`refs/heads/main`, `refs/tags/v*`). When `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, and App Store Connect API (`APPLE_API_KEY_B64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) or Apple ID notarization secrets are configured, `package-macos` signs `darwin-hands`, signs & notarizes `.app`/`.dmg`/`.zip`, and verifies `codesign --verify --deep --strict` + `xcrun stapler validate`. When secrets are absent (and `require_macos_signing` is false), it cleanly falls back to an unsigned draft build matching Windows.

---

## 2c. Unified `SignedRuntimeManifest`, Dual-Verified Auto-Updater & Verified `wasmtime` Provisioning

- **Unified `SignedRuntimeManifest` (`src/core/signedRuntimeManifest.ts` + `src/core/updateCheck.ts`):**
  - Single Ed25519-signed JSON manifest (domain-separated with `astra-navi signed runtime manifest v1\n`) covering desktop app updates (`kind: "app"`), opt-in `wasmtime` runtime archives (`kind: "wasmtime"`), `llama-server` GPU runtime plugins (`kind: "llama-server"`), and companion protocol metadata (`minCompanionProtocolVersion`).
  - **Strict Freshness & TUF Anti-Rollback Floor:** Enforces `expiresAt - issuedAt <= 30 days` and keeps a record sealed inside **`update-floor.enc`** via `EncryptedStore` / `SealedDocument` (registered in `profileBackup.ts` and `tests/helpers/zpDataDir.ts`; zero plaintext files in `dataDir`).
    - **Minimum version:** `minInstalledVersion` is the version that runs. Looking at a newer release never raises it, and a release below the running version is refused.
    - **Releases seen:** the root-signed sequence numbers of the releases seen only move forward. A stable release must not be signed before any stable one seen; a beta that was seen or withdrawn never blocks it. A pre-release must not be signed before the newest release published, nor before any release seen with a higher version.
    - **Weekly renewals:** the online timestamp numbers are compared only between copies of the same root-signed release.
  - **Graceful Companion Degradation:** `negotiateCompanionProtocol()` degrades older paired phones (`protocolVersion < minCompanionProtocolVersion`) cleanly into compatibility mode instead of hard-locking users out while away from home.
  - **Pinned HTTPS Origins & Pre-Spawn Re-Hash:** Rejects cross-origin redirects off pinned HTTPS origins, verifies downloaded bytes with constant-time `timingSafeEqual` SHA-256, stages atomically via `openNoFollow` + `writeFileDurably`, and re-hashes via `verifyPinnedBinaryBeforeSpawn()` before execution.
  - **Managed Channel Auto-Disable:** `detectManagedDistributionChannel()` automatically disables in-app updates on `flatpak`, `msix`, `steam`, `itch`, `homebrew`, `deb`, `rpm`, and `aur`.
- **Dual-Verified Auto-Updater (`src/main/signedUpdater.ts`, `registerAutoUpdater`; the old `autoUpdater.ts` re-export stub was removed in `1.0.0-beta.1`):**
  - Requires BOTH Ed25519 `SignedRuntimeManifest` verification AND OS native signature verification (Authenticode + RFC 3161 timestamp + pinned `publisherName` on Windows; `codesign --verify --deep --strict` on macOS; Ed25519 + SHA-256 on Linux).
  - **`UpdateInhibitor` Deferral:** `acquireInhibitor("voice-session" | "call-hushing" | "game-mode" | "mission-active")` strictly defers restarts while active — never interrupting live calls, voice turns, games, or missions.
  - **Crash-Rollback Guard:** `BootCrashTracker` offers rollback automatically after 2 unclean boots within 15 seconds.
- **Explicit-Consent `wasmtime` Provisioning (`src/core/wasmtimeProvisioner.ts` + `src/core/doctorFix.ts`):**
  - Strictly opt-in (`explicitUserConsent: true` required; zero hidden background downloads on boot).
  - Verifies archive SHA-256, rejects ZipSlip traversal / symlinks / hardlinks / zip bombs, verifies extracted `wasmtime(.exe)` SHA-256 via `openNoFollow` + `timingSafeEqual`, and stages into a dedicated managed runtime directory strictly **outside** sealed `dataDir`.
  - `astra doctor` includes a strictly read-only `wasmtime-runtime` audit reporting binary status, version, WASI 0.2/0.3 tier, and pin check without ever downloading or modifying pins.

---

## 3. Windows Clean-Room Verification (Item 8)

Run on a clean Windows 11 test machine (no Node.js, Python, or .NET SDK pre-installed) after installing the packaged `.exe` / `.msix`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-clean-windows.ps1 -LaunchSmoke
# For signed release candidates (enforces Valid Authenticode + RFC 3161 timestamp):
powershell -ExecutionPolicy Bypass -File scripts\verify-clean-windows.ps1 -RequireSigned -LaunchSmoke
```

`scripts/verify-clean-windows.ps1` verifies:
- `Astra Navi Desktop.exe` presence, Authenticode validity, and RFC 3161 timestamp (`-RequireSigned`).
- Bundled resources (`assets`, `browser-bridge`, `voice-server`) and native `win-hands.exe` presence + live JSON probes (`ping`, `version`, `volume-get`, `gpu-vram`, `windows`).
- Browser native messaging manifests & HKCU registry keys, Start Menu shortcut, optional OCR & Python voice venv import health (`fastapi`, `uvicorn`), and a 5-second launch smoke check.
- Note: `Station` no longer requires `openssl.exe` on `PATH` on fresh Windows 11 machines — `src/core/selfSignedCert.ts` automatically generates RFC 5280 ECDSA P-256 certificates in pure Node.js whenever `openssl` is unavailable.

---

## 4. Linux & Flathub Assessment

- **Primary Linux Channels:** AppImage + native `.deb` / `.rpm` / Arch AUR packages.
- **Flathub Reality Check:** Flatpak's strict portal sandbox blocks or severely degrades AT-SPI desktop control inspection, global window-title watching, local `llama-server` / Ollama loopback/process management, and SSH agent/socket workflows. Treat Flathub as a secondary "Companion-only" target (hands-off mode) rather than the primary Linux release channel.

---

## 5. Product Focus & Scope Discipline (Item 9)

- **Hero Pitch (Lead With These):**
  1. Private, local-first 3D AI desktop companion (VRM + MMD with VRMA/VMD motion, idle loops, and event reactions).
  2. Real local tool execution + live MCP integration (Home Assistant, local tools) with explicit per-action approval and prompt-injection tainting.
  3. 100% local, user-owned editable memory (pin, correct, forget, and "Why do you remember this?").
  4. Optional OpenAI-compatible server backend (Ollama / LM Studio / `llama-server` on your LAN PC) to remove the 8 GB VRAM barrier.
- **De-Emphasized / Advanced-Only:**
  - Keep SSH Fleet (`#sec-machines`) and custom Search under **Advanced** settings and out of top-level consumer marketing copy.
  - Keep unwired Tier 10 R&D toggles hidden from Settings UI and isolated on `experimental`.
  - **Skip full-duplex speech-to-speech (S2S) for now:** Current open duplex models trade away tool-calling and instruction-following reliability; the local STT -> LLM -> streaming TTS pipeline remains the right architecture.
  - **Distillation / LoRA status:** `src/core/trainingExport.ts` aligns `formatQwenSft` with `QwenChatWrapper({ variation: "3.5" })` (`<parameter=params>`), and LoRA v4 reached `83%` (below the `>= 88%` runtime gate). Leave runtime LoRA adapters unshipped until DPO/ORPO or `<think>`-preserving distillation clears the gate.

---

## 6. Qwen3.5 MTP GGUF Runtime Check

- **Installed Embedded Runtime (`node-llama-cpp` `3.22.3`, bundled `llama.cpp` `v0.9.0`):**
  - Does **not** expose `draft-mtp` Multi-Token Prediction bindings in JS (`0` `mtp` symbols in `node_modules/node-llama-cpp/dist/`).
- **Upstream `llama.cpp` (`llama-server`) Status:**
  - Upstream `llama-server` natively supports Qwen3.5 MTP GGUF weights via `--spec-type draft-mtp --spec-draft-n-max 3 -np 1`. `buildLlamaCpp10Args({ mtpDraftTokens: 3, ... })` in `src/core/models.ts` provides a scaffolded CLI flag helper (not yet wired into automatic in-app process launching).
  - Published NVIDIA CUDA benchmarks show roughly **1.4x–2.0x** generation speedup on larger tiers (`27B` dense / `35B-A3B` MoE) with ~50–55% draft acceptance; smaller `9B` weights on Apple Silicon Metal often see neutral or slightly slower decode due to MTP head overhead.
  - **Important Constraint:** Upstream `llama.cpp` MTP does not run simultaneously with `--mmproj` or parallel slots (`-np > 1`).
  - **Recommended Path Today:** Users with an external `llama-server` binary can launch a Qwen3.5 MTP GGUF with `--spec-type draft-mtp --spec-draft-n-max 3 -np 1` and connect Astra's **Settings → Advanced → Models & engines → OpenAI-compatible server** to it, while Astra's separate loopback **Native Vision Sidecar** (`visionSidecar.ts`) loads `--mmproj` on demand only when `look_at_screen` is called.
