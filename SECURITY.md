# Security Model & Reporting

Astra Navi Desktop runs open-weight language, speech, and vision models locally while offering bounded desktop, shell, file, calendar, browser-bridge, MCP, A2A, plugin, cross-device, and optional multi-provider cloud capabilities. Because language models can be misled by untrusted external text or images (web pages, files, notifications, calendar invites, command output, MCP responses, or screenshots), **every side effect, data boundary, and privilege escalation is enforced outside the model in TypeScript before execution**.

## Architectural Security Boundaries

### 1. Permission Gating & Time-Limited Capability Grants (`src/core/permissions.ts`, `src/core/capabilityGrants.ts`, `src/core/riskRules.ts`)
- Every tool invocation passes through the policy gate before executing.
- Read-only inspection tools (allow-listed look-only commands with known safe flags, ordinary files inside allowed paths, agenda reads, or web lookups) are strictly separated from state-changing actions.
- Sensitive paths (`.ssh`, `.gnupg`, `.aws`, `.kube`, `.env`, private keys, browser profiles, `/etc/shadow`, `/etc/sudoers`, macOS `/private/etc/(shadow|gshadow|sudoers|master.passwd)`, and broad system roots `/etc`, `/private/etc`, `/var`, `/private/var`, `/proc`, `/root`, `~`) always require explicit approval or are refused.
- Commands using wildcards, shell expansion, unquoted Windows `cmd.exe` caret escapes (`^`), drive-relative Windows paths (`C:foo`), dangerous target-directory flags (`cp -t`), package installs, window closing, clipboard writes under taint, or mutating remote SSH calls always require interactive confirmation showing exact arguments and unified diffs (`ActionPreview`).
- **Task-Scoped `CapabilityGrantStore`:** Optional time-limited grants constrain auto-approval strictly by `taskId`, tool allowlist, canonical path globs, invocation budget, and TTL expiry — never bypassing hard-refused or tainted outbound exfiltration rules.

### 2. Untrusted Input Isolation, OWASP MCP10 & Visual Taint (`src/core/quarantinedReader.ts`, `src/core/mcpClient.ts`, `src/core/sight.ts`, `evals/fuzz.ts`)
- **Dual-LLM `QuarantinedReader`:** Extracts structured facts from untrusted web pages, emails, OCR output, and external MCP payloads inside an isolated model call with `tools: []` and strict JSON schema validation, returning untrusted-provenance data that cannot directly invoke sensitive tools.
- **OWASP MCP10 Dual-Gate & VPI-Bench Visual Taint Latch:** Reading untrusted text or capturing screenshots sets `readOutsideText` / `visualTaint` latches. `ToolSequenceGuard` blocks toxic read-private -> outbound-exfil sequences (`mcp:*`, `plugin:*`, web, email, remote), and `McpHub.callPrefixedTool()` enforces explicit `{ policyContext, callerApproved: true }` verification plus bounded linear `$ref` schema expansion (`<= 12,288` bytes) and launcher/SSRF validation.
- **Deterministic Workflow & Mission Pinning:** Missions, standing orders, and recorded `WorkflowRunner` scripts pin exact commands, hosts, selectors, and pre-checks; any unapproved mutating action or repair escalation gates on `toolVerdict()` unless explicitly approved.

### 3. Fail-Closed Data Routing, Encryption & Unified Exclusions (`src/core/dataRoutingPolicy.ts`, `src/core/exclusionPolicy.ts`, `src/core/encryptedStore.ts`, `src/core/sync/memorySyncBridge.ts`)
- **Local-Only Data Lock:** `DataRoutingPolicy` canonicalizes symlinks, `..` traversal, `file://` URIs, and `~` paths via `riskRules.ts`. Protected globs (`~/finance/**`, `.ssh`, `.gnupg`, `.env`, keys, password managers) are hard-locked `local-only` both before prompt assembly (`HybridPipeline`) and inside every non-local `ProviderAdapter` before writing any HTTP byte.
- **Unified `ExclusionPolicy`:** Per-app, per-URL, and per-folder exclusions apply pre-ingestion and retroactively across retrieval (`ScreenWatch`, `VaultRagIndex`, `MemoryStore`, `Recall`, connectors, `McpServer`, and `LocalApiServer`), including canonical prefix resolution on macOS (`/var` -> `/private/var`).
- **At-Rest & E2E Sync Encryption:** `EncryptedStore` encrypts local stores with AES-256-GCM (OS keyring or user passphrase), and `MemorySyncBridge` + `PeerStateSyncEngine` sync CRDT deltas with user-held X25519 + HKDF keys, Ed25519 envelope signatures, replay-nonce caches, and secret scrubbing (`withoutSecrets()`).

### 4. Pre-Change Snapshots, Audit Trail & Global Dry-Run (`src/core/snapshotUndo.ts`, `src/core/actionLog.ts`, `src/core/costAudit.ts`, `src/core/dryRun.ts`)
- `SnapshotUndoManager` captures pre-change Btrfs/Snapper, APFS (`cp -c`), Windows VSS/ReFS (UTF-8 Base64 PowerShell encoding, never raw string interpolation), or atomic journal snapshots while rejecting user-created symlink targets/ancestors (permitting only live-`readlink`-verified Apple SIP root symlinks `/var`, `/tmp`, `/etc` on `darwin`).
- `ActionLog` and `CostAuditLog` maintain tamper-evident SHA-256 hash chains over executed actions, seen content hashes, provider disclosures, and USD spend; global `dryRunMode` intercepts mutating tools with zero side effects.

### 5. Daemon IPC, Ecosystem Sandboxing & Cross-Device TLS Pinning (`src/daemon/ipcServer.ts`, `src/core/pluginSandbox.ts`, `src/core/mcpServer.ts`, `src/core/a2aTransport.ts`, `src/core/localApiServer.ts`, `src/core/station.ts`, `src/core/selfSignedCert.ts`)
- **Authenticated Local IPC:** `AstraDaemon` binds `0o600` Unix domain sockets (auto-normalized within `UNIX_PATH_MAX` on macOS/Linux) or Windows Named Pipes, requiring a constant-time session token (`0o600` token file) on every NDJSON frame.
- **Two-Way MCP & Local API:** Outbound `McpServer` and `/v1/` `LocalApiServer` bind loopback only (`127.0.0.1`/`::1`), require constant-time Bearer auth (`401`), expose strictly read-only filtered memory surfaces (never `run_command`/`operate`), and enforce rate/body limits.
- **Rule-Governed A2A & Signed Sandboxed Plugins:** `A2aPolicyEngine` + `A2aTransport` enforce fail-closed trust tiers, `free_busy_only` calendar redaction, pre-transmit SSRF blocks, Ed25519 envelope signatures with replay nonces, and pre-transmit mTLS leaf pinning. Third-party plugins require Ed25519 manifest signatures + SHA-256 entry hashes and execute inside rootless `bwrap` (`--unshare-all`, `--unshare-net`) on Linux or Node `--permission` `worker_threads` on macOS/Windows.
- **LAN Station & Mobile Companion Pinning:** `Station` generates local ECDSA P-256 TLS certs via OpenSSL or its built-in pure-Node RFC 5280 generator (`selfSignedCert.ts`), enforces private-LAN validation and full 64-hex leaf cert pinning on Android/iOS (`phone-app/`, `ios-app/`), and binds sensitive remote approvals to signed `CrossDeviceApprovalToken`s.

### 6. Character Bundle Isolation (`src/main/modelFiles.ts`, `src/core/characterBundle.ts`)
- The default character **Astra Navi** (`assets/models/ai-navigator/`) is an original bundled asset.
- User-imported third-party `.pmx` models are packed locally into an authenticated per-machine encrypted container (`~/.local/share/astra-navi/`, with fallback to `~/.local/share/ai-chan/`) and served in-memory over the private `astranavi://model` protocol.

## Reproducing Security Audits, Fuzzing & Adversarial E2E Suites

Run all deterministic verification gates locally without needing a GPU or live LLM weights:

```sh
# 500-case deterministic fuzz gate across injection, approval, taint & remote boundaries
npm run eval -- --fuzz

# Static rule-conflict and policy audit against configuration & standing orders
npm run eval -- --audit

# Full TypeScript typecheck, ESLint, and 187 Vitest unit test suites (2,880 tests)
npm run check

# 49 independent 5-tier E2E & Tier-5 adversarial security suites (487 tests)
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
