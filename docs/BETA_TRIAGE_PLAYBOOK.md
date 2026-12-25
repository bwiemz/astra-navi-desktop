# Astra Navi Beta Triage & Support Playbook

Operational runbook for triaging desktop, daemon, mobile station, Windows, macOS, and upgrade issues on `main` (v1.0.0-rc.1 + M1–M5 complete; opt-in listeners, plugins, connectors, dreaming, and sync **Off by default** per [`docs/CLAIMS.md`](CLAIMS.md)).

---

## 1. Branch & Release Discipline

| Branch | Status | Rule |
|---|---|---|
| `main` | Active integrated release line (M1–M5 complete; all opt-in listeners, plugins, connectors, dreaming, and sync Off by default per `docs/CLAIMS.md`) | Every PR/fix must pass `npm run check`, `npm run test:e2e`, `npm run eval -- --fuzz`, and `npm run eval -- --audit` before merging. |
| `experimental` | Historical Waves 1–3 staging branch (merged into `main` in `b114d37`) | Retained for archival reference; new work targets `main` directly or short-lived feature branches. |

---

## 2. Android 15 (API 35) Station Verification (Resolved on `main`)

- **Historical Symptom:** On Android 15 (`API 35`), scheduling `AlertPollerService` with `JobInfo.Builder.setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)` threw `SecurityException: Caller lacks android.permission.ACCESS_NETWORK_STATE`.
- **Status — Fixed & Verified (`6976634`, `9f2e35d`):**
  1. `phone-app/AndroidManifest.xml` declares `ACCESS_NETWORK_STATE`, `CAMERA`, and `USE_BIOMETRIC`.
  2. `MainActivity.onCreate()` reschedules `AlertPollerService` on cold start alongside WebView sign-in rescheduling, and `ApprovalActionReceiver` handles `X-Session` / `401` flows (no approval token is sent; the signed-in session authorizes the answer).
  3. Re-verify on an API 35 emulator (`node scripts/test-android15-station.ts`) before uploading APK artifacts.

---

## 3. Windows SmartScreen / Defender & Trimmed `win-hands.exe` Triage

- **Unsigned / Fresh-Certificate SmartScreen Prompts:**
  - Confirm SHA-256 checksum matches the GitHub Release asset (`release.yml`) before advising override.
  - Check Windows Defender Quarantine history (`Protection history`) if native helper spawn fails with `ENOENT` or `EACCES`.
- **Trimmed `.NET 9` Single-File `win-hands.exe` (`10.9 MB`):**
  - If UI Automation / JSON serialization fails on a user host, run standalone CLI checks in PowerShell:
    ```powershell
    '{}' | .\win-hands.exe ping
    '{}' | .\win-hands.exe volume-get
    '{"id":"1","verb":"ping"}' | .\win-hands.exe --serve
    ```
  - Verify `.github/workflows/ci.yml` and `.github/workflows/release.yml` both publish with identical NativeAOT / trim flags and pass both smoke checks.

---

## 4. Transparent Overlay, DirectX / Vulkan & Game-Mode GPU Triage

- **Symptom:** Flickering transparent window, black backdrop under NVIDIA/AMD overlays, DirectX/Vulkan fullscreen borderless stutter, or compositor conflicts (Steam Overlay, OBS, wallpaper engines).
- **Immediate Triage Ladder:**
  1. **Switch Window Mode (`windowMode: "solid-docked"`):** Disables OS compositor alpha transparency and renders Astra Navi inside an opaque docked frame (also reversible live via Avatar Studio or Settings).
  2. **Enable Low-Power Stage (`lowPowerStage: true`):** Throttles 3D Babylon rendering overhead when GPU contention or battery pressure is high.
  3. **GameWatch GPU Yielding:** Verify `yieldToGames` is enabled so local `Qwen3StreamingTtsBackend` unloads cleanly (`POST /v1/tts/unload`) and falls back to CPU `OnnxVoice` (`Kokoro-82M` `q8`) while fullscreen games are active.
  4. **Automatic Safe Mode (`StartupGuard`, `src/core/safeMode.ts`):** After **`>= 2` consecutive unrecovered crashes** prior to reaching healthy uptime (`crashThreshold = 2`), `startup-state.json` activates Safe Mode automatically, pausing optional background watchers (screen watch, hands, PC audio, notices, station) so the user can open Settings / Avatar Studio and recover cleanly.

---

## 5. User-Supplied `.vrm` / `.pmx` Model Framing & Load Failures

- **Symptom:** Third-party `.vrm` or `.pmx` avatar spawns off-center, clipped, oversized, or with washed-out rim lighting.
- **Triage & Recovery:**
  1. Open **Workbench -> Lab -> Her stage** (or run `astra config get avatarFraming`; settings are sealed in `config.enc`, with no `config.json` to open): tune `scale` (`0.45–2.2`), `offsetX` (`-0.6–0.6`), `offsetY` (`-0.6–0.6`), `rimLight` (`0.4–1.8`), and `outlineThickness` (`0–2.5`).
  2. If a corrupt model binary crashes WebGL/Babylon twice in a row, `StartupGuard` pauses optional hooks on boot `3`; reset `characterBundle` or switch back to the 2D Canvas fallback (`Canvas2DAvatarRenderer`) / default rig.
  3. On `vrm`/`pmx` load errors with no repro locally, collect a redacted support bundle (`schemaVersion: 1`) plus the exact model format and shader logs.

---

## 6. Support Bundle Collection & Deterministic `--replay` Incident Reproduction

- **Step 1 — Collect Redacted Diagnostics:** Generate a `RedactedSupportBundle` via `buildRedactedSupportBundle()` (`src/core/supportBundle.ts`), which strips API tokens, local home paths, and forbidden raw conversation fields (`conversations`, `conversationHistory`, etc.) while preserving `app`, `desktopSession.notice`, `hardware`, `bootstrapStatus`, `selfCheck`, `settingsSummary`, `recentErrors`, and `redactionsApplied`.
- **Step 2 — Export & Replay Problematic Agent Turns Offline:**
  - Have the user or tester export the affected trace window to a `.json.gz` replay bundle (`src/core/replay.ts` — automatically scrubs secrets and drops `withheld` turns, `0600` permissions).
  - Reproduce policy verdict drift or tool-gate regressions offline without calling an LLM:
    ```bash
    npm run eval -- --replay <bundle.json.gz>
    ```
- **Step 3 — Profile, Daemon IPC & DB Upgrade Issues (`v1.0 -> current`):**
  - Check headless daemon health and socket/pipe connectivity via `node src/cli/index.ts health --json` and `node src/cli/index.ts status --json` (on macOS/Linux, socket paths over 96/100 bytes auto-hash under `/tmp/astranavi-ipc-<uid>/` with `0o700` dir ownership verification; on Windows, filesystem `.sock` paths auto-map to user-SID-scoped `\\.\pipe\astranavi-daemon-<hash>-<sid>` with server owner SID verification).
  - Confirm `her.db` `PRAGMA user_version` (`3` on `v1.0`, `4` on hash-chained `actions`, `5` on the current bi-temporal `her.db` schema) and verify backup integrity with `inspectProfileBackup({ passphrase })` (`ASTRANAVI_PROFILE_ENC_V1`, or `{ allowUnencryptedLegacy: true }` for legacy `ASTRANAVI_PROFILE_V1` fixtures in `src/core/profileBackup.ts`). If `KeyUnavailableError` locks startup, recover via `ASTRA_NAVI_PASSPHRASE` or the Settings UI Key Recovery panel (`ANRK1-...` recovery key, `recovery-envelope.json`, `.anprof` restore, or confirmed `quarantined-locked/` reset).
  - Failed SQLite migrations roll back cleanly inside the upgrade transaction without touching pre-existing v1.0 JSON/SQLite rows (`tests/upgradeMigration.test.ts`).
