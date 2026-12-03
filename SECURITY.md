# Security Model & Reporting

Astra Navi Desktop runs open-weight language, speech, and vision models locally while offering bounded desktop, shell, file, calendar, browser-bridge, inbound MCP, cross-device Station, AES-256-GCM at-rest encryption, and optional multi-provider cloud capabilities (with outbound MCP, Local API, A2A, Wyoming, and Linux-only `bwrap` plugins scheduled in M3–M5 per [`docs/CLAIMS.md`](docs/CLAIMS.md)). Because language models can be misled by untrusted external text or images (web pages, files, notifications, calendar invites, command output, MCP responses, or screenshots), **every side effect, data boundary, and privilege escalation is enforced outside the model in TypeScript before execution**.

## Architectural Security Boundaries

### 1. Permission Gating & Time-Limited Capability Grants (`src/core/permissions.ts`, `src/core/capabilityGrants.ts`, `src/core/riskRules.ts`)
- Every tool invocation passes through the policy gate before executing.
- Read-only inspection tools (allow-listed look-only commands with known safe flags such as `git status`, `git log`, `git diff`, `dir`, `Get-ChildItem`, `brew list`, ordinary files inside allowed paths, agenda reads, or web lookups) are strictly separated from state-changing actions without false-positive prompts.
- Sensitive paths (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.env`, private keys, browser profiles including Chrome `Login Data` on macOS/Windows, macOS Keychain `Library/Keychains`, `~/Library/Messages/chat.db`, Windows `AppData/(Local|Roaming)/Microsoft/(Credentials|Vault|Protect)`, LaunchAgents & Windows Startup folders with case-insensitive Windows matching, `/etc/shadow`, `/etc/sudoers`, macOS `/private/etc/(shadow|gshadow|sudoers|master.passwd)`, and broad system roots `/etc`, `/private/etc`, `/var`, `/private/var`, `/proc`, `/root`, `~`) always require explicit approval or are refused.
- Dangerous command patterns (including `curl | sh`, `sudo rm -rf /`, `nc -e`, `security find-generic-password -wa`, `kill -9 -1`), wildcards, shell expansion, unquoted Windows `cmd.exe` caret escapes (`^`), drive-relative Windows paths (`C:foo`), dangerous target-directory flags (`cp -t`), package installs, window closing, clipboard writes under taint, or mutating remote SSH calls are classified out of `plain` into dangerous/prompt tiers and require interactive confirmation showing exact arguments and unified diffs (`ActionPreview`).
- **Task-Scoped `CapabilityGrantStore`:** Optional time-limited grants reject `tools: ["*"]` and wildcard `pathGlobs`, enforce upper bounds (`MAX_GRANT_TTL_MS` = 24h, `MAX_GRANT_INVOCATIONS` = 500), require `pathGlobs` for path-bearing tools, block write grants targeting startup persistence folders, and bind grants to authenticated client `principal` identity (never client-chosen `taskId`) — never bypassing hard-refused or tainted outbound exfiltration rules.

### 2. Untrusted Input Isolation, OWASP MCP10 & Visual Taint (`src/core/quarantinedReader.ts`, `src/core/mcpClient.ts`, `src/core/sight.ts`, `evals/fuzz.ts`)
- **Dual-LLM `QuarantinedReader`:** Extracts structured facts from untrusted web pages, emails, OCR output, and external MCP payloads inside an isolated model call with `tools: []` and strict JSON schema validation, returning untrusted-provenance data that cannot directly invoke sensitive tools.
- **OWASP MCP10 Dual-Gate & VPI-Bench Visual Taint Latch:** Reading untrusted text or capturing screenshots sets `readOutsideText` / `visualTaint` latches. `ToolSequenceGuard` blocks toxic read-private -> outbound-exfil sequences (`mcp:*`, `plugin:*`, web, email, remote), and `McpHub.callPrefixedTool()` enforces explicit `{ policyContext, callerApproved: true }` verification plus bounded linear `$ref` schema expansion (`<= 12,288` bytes) and launcher/SSRF validation.
- **Deterministic Workflow Pinning:** Recorded `WorkflowSpec` primitives pin commands, hosts, selectors, and pre-checks in `src/core/workflowRecorder.ts` / `workflowRunner.ts`. **(Planned — M4):** Full workflow daemon execution, per-step approval before `preCheck` probes (`~/.ssh`), ReDoS-safe `expectedOutputPattern`, forced `status: "proposed"` on imported bundles, and `dryRunShellPipeline` defaulting to `isolatedOnly: true`.

### 3. Fail-Closed Data Routing, Encryption & Unified Exclusions (`src/core/dataRoutingPolicy.ts`, `src/core/exclusionPolicy.ts`, `src/core/hybridPipeline.ts`, `src/core/encryptedStore.ts`)
- **Opt-In Cloud Routing & Local-Only Data Lock:** All cloud providers (`openai`, `anthropic`, `gemini`) default **Off** and require first-use per-session consent; single-turn `--model` / RPC `modelOverride` resets cleanly after the turn, and provider `apiKey`/`baseUrl` never fall back to `inference.*`. `DataRoutingPolicy` canonicalizes symlinks, `..` traversal, `file://` URIs, and `~` paths via `riskRules.ts`. Protected globs (`~/finance/**`, `.ssh`, `.gnupg`, `.env`, keys, unified password managers, incognito/private browser windows, and banking sites) are hard-locked `local-only` **before every provider request and every step of the tool loop**, excluding saved memories and unsaved local tool history and scrubbing outgoing context with `HybridPipeline`.
- **Unified `ExclusionPolicy`:** Enforces unified password-manager (`KeePass`, `KeePassXC`, `1Password`, `Bitwarden`, `LastPass`, `Dashlane`, `Enpass`, `NordPass`, `ProtonPass`, `KWallet`, `Seahorse`), incognito/private window, banking, and user per-app/URL/folder exclusions across `ScreenWatch`, `NoticeWatch`, `MemoryStore`, `Recall`, and `DataRoutingPolicy` in M1. **(Planned — M3/M5):** Integration with `MemoryConnectorManager` (`M5`), outbound `McpServer` (`M3`), and `LocalApiServer` (`M3`).
- **At-Rest & E2E Sync Encryption:** **Live (M2):** `EncryptedStore` (`src/core/encryptedStore.ts`, AES-256-GCM) is wired by default into `HerStore`, `MemoryStore`, `ConversationArchive`, and `ActionLog` via Electron `safeStorage` / OS keychain (never a sibling `.memory.key` file; failing closed with `KeyUnavailableError` whenever existing ciphertext cannot be unlocked instead of generating a new key), alongside verified pre-migration backups, SQLite `VACUUM` + WAL truncation zeroization, mandatory passphrase-encrypted `.anprof` backups (with portable OS-keyring re-sealing), and user-facing key/passphrase recovery (`src/core/keyRecovery.ts`, `ANRK1-...` recovery key, `recovery-envelope.json`, locked-boot Settings UI, and confirmed quarantine). **(Planned — M5):** User-keyed X25519 + HKDF `MemorySyncBridge` / `PeerStateSyncEngine` CRDT sync wiring.

### 4. Pre-Change Snapshots, Audit Trail & Global Dry-Run (`src/core/snapshotUndo.ts`, `src/core/actionLog.ts`, `src/core/costAudit.ts`, `src/core/dryRun.ts`)
- `SnapshotUndoManager` captures targeted-path-only pre-change Btrfs/Snapper, APFS (`cp -c`), Windows VSS/ReFS (UTF-8 Base64 PowerShell encoding), or atomic journal snapshots while rejecting user-created symlink targets/ancestors (permitting only live-`readlink`-verified Apple SIP root symlinks `/var`, `/tmp`, `/etc` on `darwin`). When a command's target paths cannot be determined ahead of time, Astra warns that undo is unavailable instead of snapshotting the workspace; restores hash-check live files and skip/report conflicts, capture a pre-undo snapshot, report partial captures as `ok: false`, cap/prune storage size & `tmutil` localsnapshots, and record accurate `asked`/`by` audit metadata.
- `ActionLog` and `CostAuditLog` maintain tamper-evident SHA-256 hash chains over executed actions, seen content hashes, provider/model/locality disclosures (`disclosedDataKinds`), and USD spend; global `dryRunMode` intercepts mutating tools with zero side effects.

### 5. Daemon IPC, Ecosystem Listeners & Cross-Device TLS Pinning (`src/daemon/ipcServer.ts`, `src/core/station.ts`, `src/core/selfSignedCert.ts`)
- **Authenticated Local IPC:** `AstraDaemon` binds `0o600` Unix domain sockets inside `lstat`-verified `0o700` `/tmp/astranavi-ipc-<uid>` directories (no symlinks, auto-normalized within `UNIX_PATH_MAX` on macOS/Linux) or user-SID-scoped Windows Named Pipes (`\\.\pipe\astranavi-daemon-<suffix>-<sid>`) with server owner SID verification, requiring a constant-time session token (`0o600` token file) on every NDJSON frame.
- **Inbound MCP (`McpHub`, Live M1) & [Planned — M3] Listeners (`McpServer`, `LocalApiServer`, `A2aTransport`, `WyomingBridgeServer`):** Inbound `McpHub` (`src/core/mcpClient.ts`) is live in M1 with launcher/SSRF validation, schema lockfiles, and MCP10 `ToolSequenceGuard`. Outbound `McpServer`, strictly read-only `/v1/` `LocalApiServer` (disabling mutating `POST /v1/tasks` & `POST /v1/workflows/:id/run` routes), mandatory-mTLS `A2aTransport` (rejecting `http:`, persistent replay nonces), authenticated `WyomingBridgeServer`, and per-listener threat models are **planned (M3)** and disabled/unwired in M1.
- **[Planned — M4] Linux-Only `bwrap` Sandboxed Plugins (`src/core/pluginSandbox.ts`):** Bundled/third-party plugins remain disabled by default (`defaultEnabled: false`) and unwired in M1. In M4, plugins are declared **Linux-only** inside rootless `bwrap` (`--unshare-all`, `--unshare-net`, env/signal isolation, decoupled from `../../src` imports, release-signed), failing closed when `bwrap` is absent or on macOS/Windows.
- **LAN Station & Mobile Companion Pinning:** `Station` generates local ECDSA P-256 TLS certs via OpenSSL or its built-in pure-Node RFC 5280 generator (`selfSignedCert.ts`), enforces private-LAN validation and full 64-hex leaf cert pinning on Android/iOS (`phone-app/`, `ios-app/`), and binds sensitive remote approvals to signed `CrossDeviceApprovalToken`s.

### 6. Electron Security Baseline, Anti-Cheat Guard, Support Bundles & Character Isolation (`src/main/windowSecurity.ts`, `src/core/antiCheatGuard.ts`, `src/core/supportBundle.ts`, `src/core/updateCheck.ts`, `src/main/modelFiles.ts`)
- **Electron Baseline (`F07`):** All renderer windows enforce `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, strict `style-src 'self'` CSP across `index.html`, `settings.html`, `workbench.html`, and protocol responses, `will-navigate`/`will-redirect`/popup/`openExternal` guards, and signed `SHA256SUMS` + Ed25519 release update verification (`updateCheck.ts`).
- **Anti-Cheat Safe Game Mode (`F05a`):** A shared `AntiCheatBoundaryGuard` is enforced synchronously inside `desktop.ts`, `desktopTools.ts`, `hands.ts`, `handsTools.ts`, and `PlatformAdapter` virtual-HID drivers to block synthetic input to EAC/BattlEye/Vanguard processes.
- **Support Bundle Key Scrubbing (`F05b`):** `collectConfigRedactionLists` and `buildRedactedSupportBundle` scrub `providers.{openai,anthropic,gemini}.apiKey`, `inference.apiKey`, `search.braveApiKey`, short/numeric secrets, custom endpoints, SSH hosts, and user paths with whole-token longest-first matching.
- **Character Bundle Isolation:** The default character **Astra Navi** (`assets/models/ai-navigator/`) is an original bundled asset. User-imported third-party `.pmx` models are packed locally into an authenticated per-machine encrypted container (`~/.local/share/astra-navi/`, with fallback to `~/.local/share/ai-chan/`) and served in-memory over the private `astranavi://model` protocol.

## Reproducing Security Audits, Fuzzing & Adversarial E2E Suites

Run all deterministic verification gates locally without needing a GPU or live LLM weights:

```sh
# 500-case deterministic fuzz gate across injection, approval, taint & remote boundaries
npm run eval -- --fuzz

# Static rule-conflict and policy audit against configuration & standing orders
npm run eval -- --audit

# Full TypeScript typecheck, ESLint, and 196 Vitest unit test suites (3,141 tests)
npm run check

# 49 independent 5-tier E2E & Tier-5 adversarial security suites (491 tests)
npm run test:e2e
```

To replay a recorded compressed trace bundle against current permission rules:

```sh
npm run eval -- --replay <bundle.json.gz>
```

And to validate bundled capability plugin manifests and their shipped test cases:

```sh
npm run eval -- --plugin <plugin-dir>
```

## Reporting a Vulnerability

Please **do not** open public GitHub issues for exploitable permission bypasses, data-routing leaks, remote station/A2A authentication flaws, command injection vectors, or sandbox escapes.

Instead, report vulnerabilities privately via GitHub Security Advisories on [`bwiemz/astra-navi-desktop`](https://github.com/bwiemz/astra-navi-desktop/security/advisories/new) with:
- A clear reproduction case (minimal prompt, config, or unit/E2E fixture)
- The affected module (`src/core/permissions.ts`, `src/core/dataRoutingPolicy.ts`, `src/core/pluginSandbox.ts`, `src/daemon/`, etc.)
- Impact assessment (for example unauthorized side effect without approval, local-only data leak, or taint/sandbox bypass)

Confirmed fixes ship with regression tests under `tests/`, `tests/e2e/tier5/`, and/or `evals/fuzz.ts`.
