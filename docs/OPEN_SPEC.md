# Astra Navi Open Ecosystem Specification (`v1`)

This specification defines the open protocols, security invariants, schemas, and local developer interfaces for Astra Navi's ecosystem layer (**R8** and **R2 Memory Portability**).

## 1. Two-Way Model Context Protocol (MCP `2026-07-28`)

### 1.1 Inbound MCP Client (`McpHub`, `createMcpTools`)
- **Transports**: Newline-delimited JSON-RPC 2.0 over `stdio` (`StdioMcpTransport`) and Streamable HTTP+SSE (`HttpMcpTransport`).
- **Tool Namespacing**: All external MCP tools are exposed under the dot-separated prefix `mcp:<serverId>.<toolName>`.
- **OWASP MCP Hardening**:
  - `validateMcpStdioLauncher` blocks unpinned package runners (`npx`, `uvx`) and raw shell launchers (`sh -c`).
  - `validateMcpHttpUrl` blocks cloud metadata endpoints (`169.254.169.254`), `0.0.0.0`, link-local IPv6, IPv6-mapped IPv4 bypasses, embedded userinfo, and plaintext HTTP outside private LAN/loopback.
  - `normalizeMcpParamsSchema` enforces bounded linear `$ref` expansion (`<= 12,288` serialized bytes) without schema-level turn tainting.
  - `callPrefixedTool` enforces the MCP10 dual-gate (`{ policyContext, callerApproved: true }`, `ToolSequenceGuard`, and `readOutsideText` taint latch on tool results).

### 1.2 Outbound Authorized MCP Server (`McpServer`)
- **Transports**:
  - `stdio`: newline-delimited JSON-RPC 2.0 on `stdin`/`stdout`.
  - `http`: loopback-only (`127.0.0.1` / `::1`) Streamable HTTP + SSE (`application/json` and `text/event-stream`), issuing `Mcp-Session-Id` on `initialize`.
- **Authentication & Authorization**:
  - Constant-time HTTP bearer credential check on **every** HTTP request (`Mcp-Session-Id` alone is never sufficient; invalid auth returns HTTP `401` with zero secret echo).
  - Read-only surface only (`memory_search`, `memory_get`, `episodic_search`, and `astra://memory/<id>` / `astra://coach/current` resources). Privileged owner tools (`run_command`, `operate`) are never exposed.
  - Strictly filters out `quarantined`, invalidated (`validUntil != null`), `outside_tainted`, and `ExclusionPolicy`-matched records on every list, search, and read path, and scrubs outputs with `withoutSecrets()`.
  - Enforces `PolicyContext.handsOff`, `CapabilityGrantStore` invocation quotas (`consume(grantId)`), `ToolSequenceGuard`, and `ActionLog` / `CostAuditLog` auditing.

## 2. Rule-Governed Inter-Person A2A (`A2aPolicyEngine`, `A2aTransport`, `A2aTaskBroker`)

- **Agent Card (`/.well-known/agent.json`)**: A2A v1.0 card enforcing `privacyPolicy: { lanOnly: true, sharesCredentials: false, sharesPrivateMemory: false, sharesScreenCaptures: false }` and omitting `OWNER_ONLY_TOOLS`.
- **Declarative Policy Engine (`A2aPolicyEngine`)**:
  - Contact trust tiers: `trusted`, `household`, `colleague`, `limited`, `untrusted` (unknown and `untrusted` fail closed).
  - Rule evaluation: deny-precedence rules, per-skill / per-intent allowlists, disclosure modes (`free_busy_only` strips event titles, attendees, locations, and notes; `full_calendar`; `custom`), `allowFields` / `denyFields`, `maxSpendUsd` limits, and `CapabilityGrantStore` integration.
  - Local-only path locks: `~/finance/**`, `isPrivatePath`, and `DEFAULT_LOCKED_ROUTING_RULES` hard-deny outbound sharing when `sourcePaths` or retained payload values reference protected paths or secrets, with zero filename/secret echoes in rejection reasons.
- **Authenticated Transport (`A2aTransport`)**:
  - Mutual Ed25519 envelope signatures (`canonicalJsonBytes`), timestamp skew enforcement (`<= 120s`), and replay nonce tracking (`409` on replay).
  - Pre-transmit SSRF protection (`validateA2aPeerUrl`) blocking `0.0.0.0`, `169.254.169.254`, `[::ffff:169.254.169.254]`, `fe80:`, and public URLs unless an explicit HTTPS relay (`allowPublicRelay: true`) is configured.
  - Supports loopback/LAN HTTP, pinned mTLS HTTPS (`certDerSha256` verification on `secureConnect` before writing HTTP bytes), optional HTTPS relay, and local/offline outbox queueing.

## 3. Signed, Sandboxed Plugins (`PluginSdk`, `PluginSandbox`, `MicroSandbox`)

- **Manifest & Signatures**: Third-party plugins require valid `PluginManifestSchema` (`defaultEnabled: false`, safe relative `entry`, declared `PLUGIN_PERMISSION_SCOPES`, private-LAN `endpointHost`), SHA-256 entry verification, and mandatory Ed25519 signature (`verifyThirdPartyPlugin`).
- **Process/Namespace Isolation (`PluginSandbox`)**:
  - Primary on Linux: rootless bubblewrap (`bwrap`) with `--unshare-all`, `--unshare-net` (unless `read_web` or `connect_mcp` is declared), `--ro-bind` / `--bind` strictly limited to `workspaceDir` when `read_workspace` / `write_workspace` is declared (never binding `homeDir` or `~/.ssh`), Node `--permission` FS flags, Node 24 `prlimit` (`--cpu`, `--data`, `--as` sized for V8 `CodeRange` + `NODE_OPTIONS=--max-old-space-size`), and `SIGKILL` wall-clock timeout.
  - Fallback when `bwrap` is absent: `worker_threads` `Worker` with Node `--permission`, `resourceLimits`, JS-level network lock, and `worker.terminate()` timeout.
  - Output strings are scrubbed via `withoutSecrets()` and disclosures are logged to `CostAuditLog`.

## 4. Open Memory Format (`astra.memory.v1`)

- Owned memory bundles exported via `exportMemoryBundle` / `importMemoryBundle` use schema identifier `astra.memory.v1` in JSON-LD and Markdown+YAML representations.
- Bundles preserve provenance (`owner_direct`, `agent_inferred`, `imported`), bi-temporal validity (`validFrom`, `validUntil`), and contextual `EpisodicGraph` links while excluding `ExclusionPolicy` matches and `outside_tainted` / `quarantined` entries.

## 5. Local Developer API (`/v1/`)

- Versioned loopback REST + SSE interface (`docs/api/openapi.yaml`, `LocalApiServer`):
  - `GET /v1/health` — Runtime and `OfflineCoordinator` status.
  - `GET /v1/events` — Authenticated `text/event-stream` SSE feed of sanitized ecosystem events.
  - `GET /v1/memory`, `GET /v1/memory/:id`, `POST /v1/memory/search` — Read-only owned memory & episode queries honoring `ExclusionPolicy`, quarantine/taint filters, and `withoutSecrets()`.
  - `GET /v1/tasks`, `POST /v1/tasks` — Background `AgentQueueManager` task inspection and submission.
  - `GET /v1/workflows`, `POST /v1/workflows/:id/run` — Recorded workflow listing and execution.
  - `GET /v1/mcp`, `GET /v1/a2a` — Redacted MCP and A2A subsystem status.
- All `/v1/` endpoints enforce loopback binding, constant-time HTTP bearer credential checks (`401`), sliding-window rate limiting (`429`), bounded request bodies (`413`), and strict JSON validation (`400`).
