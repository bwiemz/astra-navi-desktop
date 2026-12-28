# Astra Navi Open Ecosystem Specification (`v1`)

This specification defines the open protocols, security invariants, schemas, and local developer interfaces for Astra Navi's ecosystem layer (**R8** and **R2 Memory Portability**).

> **Implementation Status (`docs/CLAIMS.md`):**
> - **Live (M1):** §1.1 Inbound `McpHub` (`src/core/mcpClient.ts`) and §4 Open Memory Format `astra.memory.v1` (`src/core/memoryExport.ts`).
> - **Live (M3 — Off by default):** §1.2 Outbound `McpServer` (`src/core/mcpServer.ts`, loopback `127.0.0.1:47823`), §2 `A2aTransport` / `A2aPolicyEngine` (`src/core/a2aTransport.ts`, `src/core/a2aPolicyEngine.ts`, default `127.0.0.1:47824`, explicit `lanOptIn`, HTTPS + mandatory mTLS + bearer auth), §5 Strictly Read-Only `LocalApiServer` (`src/core/localApiServer.ts`, loopback `127.0.0.1:47822`, mutating routes disabled), and §6 `WyomingBridgeServer` (`plugins/home-assistant-mqtt/wyoming.ts`, default `127.0.0.1:10700`, explicit `lanOptIn`, pre-auth handshake).
> - **Live (M4 — Off by default, Linux-only `bwrap`):** §3 `PluginSandbox` & 7 bundled plugins (`defaultEnabled: false`, per-plugin approval, decoupled from `../../src`, Ed25519 release-signed, env/signal isolated inside rootless `bwrap`, failing closed on macOS/Windows and without `bwrap`).
> - **Live (M5 — Off by default):** Opt-in `MemoryConnectorManager` + strictly RAM-only `ScreenTimelineConnector` (`untrusted` / `outside_tainted` / `local-only`, never auto-injected into system prompts, excluded from outbound `McpServer`, `LocalApiServer`, and sync), strictly local-only `MemoryDreamer` (`gameActive`/VRAM/thermal/AC power gated), user-initiated OpenClaw/Hermes & `SKILL.md` import (`<workspace>/.agents/skills`, never the data folder; quarantined `activate_skill`), E2E encrypted `MemorySyncBridge` (`EncryptedStore`-sealed `sync-identity.enc` + optional default-off `/sync` listener), dynamic `HybridPipeline`, and `OfflineCoordinator` (`autoDetect` passive NIC check).

## 1. Two-Way Model Context Protocol (MCP `2026-07-28`)

### 1.1 Inbound MCP Client (`McpHub`, `createMcpTools`)
- **Transports**: Newline-delimited JSON-RPC 2.0 over `stdio` (`StdioMcpTransport`) and Streamable HTTP+SSE (`HttpMcpTransport`).
- **Tool Namespacing**: All external MCP tools are exposed under the dot-separated prefix `mcp:<serverId>.<toolName>`.
- **OWASP MCP Hardening**:
  - `validateMcpStdioLauncher` blocks unpinned package runners (`npx`, `uvx`) and raw shell launchers (`sh -c`).
  - `validateMcpHttpUrl` blocks cloud metadata endpoints (`169.254.169.254`), `0.0.0.0`, link-local IPv6, IPv6-mapped IPv4 bypasses, embedded userinfo, and plaintext HTTP outside private LAN/loopback.
  - `normalizeMcpParamsSchema` enforces bounded linear `$ref` expansion (`<= 12,288` serialized bytes) without schema-level turn tainting.
  - `callPrefixedTool` enforces the MCP10 dual-gate (`{ policyContext, callerApproved: true }`, `ToolSequenceGuard`, and `readOutsideText` taint latch on tool results).

### 1.2 Outbound Authorized MCP Server (`McpServer`) — Live (M3, Off by Default)
- **Transports**:
  - `stdio`: newline-delimited JSON-RPC 2.0 on `stdin`/`stdout` bound to local process identity (`mcp:stdio` or configured `principal`).
  - `http`: strictly loopback-only (`127.0.0.1` / `::1` / `localhost`, default port `47823`) Streamable HTTP + SSE (`application/json` and `text/event-stream`), enforcing `rawHeaders` `Host`/`Origin`/`OPTIONS` checks (`403`) and binding `Mcp-Session-Id` to `(principal, tokenId, boundTaskId)`. Client-supplied `taskId` in `initialize` is rejected (`-32602`).
- **Authentication & Authorization**:
  - Constant-time SHA-256 HTTP bearer credential check (`ListenerTokenRegistry`) on **every** HTTP request (`Mcp-Session-Id` alone is never sufficient; invalid auth returns HTTP `401` with zero secret echo).
  - Scoped token permissions (`McpServerScope`: `read:memory`, `read:episodes`, `read:coach`, `read:events`) and `MemoryAccessScope` (`namespaces`, monotonic `visibility`, `sensitivity`, `allowEpisodes`).
  - Read-only surface only (`memory_search`, `memory_get`, `episodic_search` with `limit` `1..25`, and `astra://memory/<id>` / `astra://coach/current` resources). Privileged owner tools (`run_command`, `operate`) are never exposed.
  - Strictly filters out `quarantined`, invalidated (`validUntil != null`), `outside_tainted`, `isSensitiveFilePattern`, and `ExclusionPolicy`-matched records on every list, search, and read path, and scrubs outputs with `withoutSecrets()`.
  - Hard-blocks `handsOff`, `visualTaint`, `sight.isVisuallyTainted()`, and ungranted `readOutsideText` (`-32003` / `403`); enforces `CapabilityGrantStore` invocation quotas (`consume(grantId)`), `ToolSequenceGuard`, and `ActionLog` / `CostAuditLog` auditing attributed to `grantCheck.taskId`.
  - Bounds & limits: `256 KiB` body cap (`413`), `120/min` post-auth (`max(2*rate, 60)/min` pre-auth) sliding-window rate limits (`429`), `16` global / `4` per-client SSE caps (`503`/`429`), `10s` header / `15s` request timeouts (`408`), and `64` `maxConnections`.

## 2. Rule-Governed Inter-Person A2A (`A2aPolicyEngine`, `A2aTransport`) — Live (M3, Off by Default)

- **Daemon Transport vs. Helper (`A2aTransport` vs. `a2aAgentCard.ts`)**: `AstraDaemon` wires **only** `A2aTransport` (`src/core/a2aTransport.ts`, default `127.0.0.1:47824`, `lanOptIn: false`) + `A2aPolicyEngine` (`src/core/a2aPolicyEngine.ts`). `src/core/a2aAgentCard.ts` provides payload/secret guards (`guardA2aTaskPayload`, `containsCredentialOrSecret`) and `A2aAgentCard` / `A2aTaskBroker` / `startA2aLanServer` standalone test/protocol helpers (unwired in `AstraDaemon`).
- **Declarative Policy Engine (`A2aPolicyEngine`)**:
  - Contact trust tiers: `trusted`, `household`, `colleague`, `limited`, `untrusted` (unknown and `untrusted` fail closed).
  - Rule evaluation: deny-precedence rules, per-skill / per-intent allowlists, disclosure modes (`free_busy_only` strips event titles, attendees, locations, and notes; `full_calendar`; `custom`), `allowFields` / `denyFields`, `maxSpendUsd` limits, and `CapabilityGrantStore` integration (`OWNER_ONLY_TOOLS` blocked).
  - Local-only path locks: `~/finance/**`, `isSensitivePath`, `isPrivatePath`, and `DEFAULT_LOCKED_ROUTING_RULES` hard-deny outbound sharing when `sourcePaths` or retained payload values reference protected paths or secrets, with zero filename/secret echoes in rejection reasons.
- **Authenticated Transport (`A2aTransport`)**:
  - **HTTPS + mTLS + Bearer + Ed25519**: Rejects `mode: "http"` and plain `http:` URLs; requires `tls.keyPem`, `tls.certPem`, trust anchor (`caPem` / `trustedPeerCerts` / `allowedClientCertSha256`), `senderId` <-> cert SHA-256 binding, constant-time HTTP Bearer credential auth (`ListenerTokenRegistry`, `401`), mutual Ed25519 envelope signatures (`canonicalJsonBytes`), timestamp skew enforcement (`<= 120s`), and durable replay-nonce tracking (sealed as `a2a-nonces.enc` in the daemon; a `0o600` `a2a-nonces.json` when the transport is used without a store; `10,000`-entry cap, `409` on replay).
  - **Bind Policy & Pre-Transmit SSRF Protection**: Loopback by default; private LAN binding & inbound private-LAN client IPs require explicit `lanOptIn: true` (unspecified/link-local/metadata/multicast always rejected; public IPs rejected unless `allowPublicRelay: true`). `validateA2aPeerUrl` and `resolveAndValidatePeerIp` block `http:`, `0.0.0.0`, `169.254.169.254`, special-use/transition IPv6, DNS rebinding, and 3xx redirects, verifying pinned `certDerSha256` on `secureConnect` before writing HTTP bytes.
  - **Caps & Timeouts**: `128 KiB` inbound payload / outbound response caps (`413`/`502`), `120/min` post-auth (`max(2*rate, 60)/min` pre-auth) rate limits (`429`), `10s` header / `15s` request timeouts (`408`), and `64` `maxConnections`.

## 3. Signed, Sandboxed Plugins (`PluginSdk`, `PluginSandbox`, `MicroSandbox`) — Live (M4, Off by Default, Linux-Only `bwrap`)

- **Manifest & Signatures**: Bundled and third-party plugins require valid `PluginManifestSchema` (`defaultEnabled: false`, safe relative `entry`, declared `PLUGIN_PERMISSION_SCOPES`, private-LAN `endpointHost`), SHA-256 entry verification, mandatory Ed25519 signature (`verifyThirdPartyPlugin`, `loadAndVerifyPluginDirectory`), and explicit per-plugin approval (`wave2.enabledPlugins` + `tier10.signedPlugins`). Bundled plugins build cleanly without `../../src` runtime imports.
- **Approval is for what was shown (`pluginApproval.ts`)**: Settings (Advanced -> Add-ons & connections), the Workbench (Extensions), `astra plugin approve <id>` and the `plugins.approve` RPC each show everything the plugin can reach before it is approved: its manifest `mcpServer` (the full URL, or the command line of a `stdio` one, which Astra never starts), every address configured for it, and the public web for `read_web`, each with where it is (this computer, your local network, the internet, or a name that is checked when the plugin connects). What is shown has a 16-hex fingerprint over the permissions, the declared server, the destinations and the tools; approving needs that fingerprint and pins it under `plugin:<id>` in the MCP tool-pin file (`mcp-tools.lock`, sealed). A plugin that is in `wave2.enabledPlugins` without a matching pin does not run: after an update or a new address it is listed by `astra plugin pending` until it is approved again. Taking something away needs no new approval. A manifest `mcpServer` is checked with the rules for an MCP server added by hand (`McpServerConfigSchema`), and while offline mode is on, destinations away from this computer wait. Approving connects nowhere.
- **Connections (`pluginConnections.ts`)**: what the user connects a plugin to is kept in `wave2.pluginConnections[<id>]` (`destinations` for the broker, `settings` for the plugin) and set in Settings (Advanced -> Add-ons & connections) or with `astra plugin connections list|set|remove|test`. An address is checked with the broker's rules before it is saved; a token is sealed with the rest of her settings (`config.enc`), is never sent back to Settings, the CLI or an RPC caller (only whether one is set), and is read by the CLI from standard input or an environment variable, never an argument. Saving a connection approves nothing, and a plugin whose folder is removed loses its connections, its token and its pin.
- **Process/Namespace Isolation (`PluginSandbox`)**:
  - **Linux-only rootless bubblewrap (`bwrap`):** `--unshare-all`, `--unshare-net` for every plugin (`connect_mcp` reaches only its manifest `mcpServer` host:port and destinations configured for that plugin, `read_web` only public addresses on ports 80/443, both through a host-side broker that refuses link-local/metadata, multicast and unspecified addresses), `--ro-bind` / `--bind` strictly limited to `workspaceDir` when `read_workspace` / `write_workspace` is declared (never binding `homeDir` or `~/.ssh`), Node `--permission` FS flags, `--clearenv` host env/secret scrubbing & process-group/signal isolation, Node 24 `prlimit` (`--cpu`, `--data`, `--as` sized for V8 `CodeRange` + `NODE_OPTIONS=--max-old-space-size`), and `SIGKILL` wall-clock timeout.
  - **Fail-closed on missing `bwrap` or non-Linux OS:** Plugins are Linux-only and fail closed when `bwrap` is unavailable or on macOS/Windows (all in-process fallbacks are removed).
  - Output strings are scrubbed via `withoutSecrets()` and disclosures are logged to `CostAuditLog`.

## 4. Open Memory Format (`astra.memory.v1`)

- Owned memory bundles exported via `exportMemoryBundle` / `importMemoryBundle` use schema identifier `astra.memory.v1` in JSON-LD and Markdown+YAML representations.
- Bundles preserve provenance (`owner_direct`, `agent_inferred`, `imported`), bi-temporal validity (`validFrom`, `validUntil`), and contextual `EpisodicGraph` links while excluding `ExclusionPolicy` matches and `outside_tainted` / `quarantined` entries.

## 5. Local Developer API (`/v1/`, `LocalApiServer`) — Live (M3, Off by Default)

- Versioned loopback-only (`127.0.0.1:47822`, Off by default), **strictly read-only** REST + SSE interface (`docs/api/openapi.yaml`, `src/core/localApiServer.ts`):
  - `GET /v1/health` — Runtime and `OfflineCoordinator` status (`read:health`).
  - `GET /v1/events` — Authenticated `text/event-stream` SSE feed of sanitized, scope-filtered ecosystem events (`read:events`, suppressed under `handsOff`/taint).
  - `GET /v1/memory`, `GET /v1/memory/:id`, `POST /v1/memory/search` — Read-only owned memory & episode queries honoring `MemoryAccessScope`, `ExclusionPolicy`, quarantine/taint filters, and `withoutSecrets()` (`read:memory`).
  - `GET /v1/tasks` — Read-only `AgentQueueManager` task inspection (`read:tasks`; mutating `POST /v1/tasks` is disabled and returns `405 Method Not Allowed`, `Allow: GET`).
  - `GET /v1/workflows` — Read-only recorded workflow listing (`read:workflows`; `POST /v1/workflows/:id/run` and `/v1/run_command`, `/v1/operate`, `/v1/commands`, `/v1/tools/*` are disabled and return `404 Not Found`).
  - `GET /v1/mcp`, `GET /v1/a2a` — Redacted MCP (`read:mcp`) and A2A (`read:a2a`) subsystem status.
- All `/v1/` endpoints enforce strict loopback binding, `rawHeaders` `Host`/`Origin`/`OPTIONS` checks (`403`), constant-time SHA-256 bearer credential checks (`401`), `handsOff`/taint enforcement (`403`), sliding-window per-client rate limiting (`120/min` post-auth -> `429`), SSE client caps (`16` global / `4` per client -> `503`/`429`), bounded `256 KiB` request bodies (`413`), `10s`/`15s` timeouts (`408`), `64` `maxConnections`, and strict JSON validation (`400`).

## 6. Wyoming Voice Bridge (`WyomingBridgeServer`) — Live (M3, Off by Default)

- Authenticated TCP JSONL+binary framing bridge (`plugins/home-assistant-mqtt/wyoming.ts`, default `127.0.0.1:10700`, `lanOptIn: false`):
  - **Bind & IP Policy**: Loopback-only by default; private LAN binding and non-loopback private-LAN `remoteAddress` connections require explicit `lanOptIn: true` (unspecified/link-local/multicast/public hosts rejected).
  - **Mandatory Pre-Auth Handshake**: Requires `auth` or `authenticate` frame verified via constant-time SHA-256 `ListenerTokenRegistry` within `5s` (`auth_timeout`); unauthenticated frames close the socket (`unauthorized`) with zero `LocalEventBus` emissions or secret echoes.
  - **Caps & Limits**: `16 KiB` header line, `64 KiB` data, `2 MiB` payload/response/TTS audio, `32 KiB` transcript, `10 MiB` utterance audio, `64` pending frames, `1 MiB` socket backpressure, `5s` auth / `30s` idle / `15s` handler timeouts, `16` global / `4` per-IP connection limits, and `120/min` control / `600/min` `audio-chunk` rate limits.
  - **What the daemon's bridge speaks and hears**: The bridge the daemon starts has a `60s` handler timeout. `synthesize` is spoken by the `Kokoro-82M` voice (English only, at most 2,000 characters a request); `transcribe` is turned into words by multilingual `Whisper` (16-bit PCM only, at most 60 seconds a stretch, one at a time with at most 4 waiting; the language hint is ignored). Each model is used only when it is on this computer or its download has been allowed; otherwise the request is answered with an error that gives the reason, and `describe` lists speech recognition as installed only when it can be used. No test loads the real models, and no real satellite has been tried.
