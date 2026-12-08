# Astra Navi IDE Bridge — Zero-Dependency Neovim Plugin

100% pure LuaJIT Neovim plugin (`vim.uv` + built-in `bit` library, **zero external LuaRocks or binary dependencies**).

## Features

- **Zero-Dep RFC 6455 WebSocket Client (`lua/astra_bridge/ws.lua`):** Pure-Lua SHA-1 (RFC 3174), Base64, random 4-byte masking keys, text/ping/pong/close/fragmentation framing, strictly locked to **`127.0.0.1` loopback only**.
- **Canonical Workspace Containment (`lua/astra_bridge/workspace.lua`):** Canonicalizes workspace roots and file paths via `vim.uv.fs_realpath` (or POSIX `realpath` in standalone LuaJIT), rejecting `..` traversals, NUL/control bytes, symlink escapes outside open workspaces, and non-regular files.
- **Full `PROTOCOL.md` v1 Support (`lua/astra_bridge/protocol.lua`):**
  - Automatic `ide-bridge.json` discovery (`ASTRA_IDE_BRIDGE_STATE`, `$XDG_RUNTIME_DIR`, `~/.cache`, macOS `~/Library/Caches`, Windows `%LOCALAPPDATA%`).
  - Live `vim.diagnostic.get()` streaming on `DiagnosticChanged`.
  - Debounced cursor, selection, word, and best-effort `vim.lsp` `textDocument/documentSymbol` context on `CursorMoved` / `BufEnter`.
  - Workspace-contained `ide/openLocation` navigation (`vim.cmd.edit` + `nvim_win_set_cursor`).
- **Commands:** `:AstraBridgeStatus`, `:AstraBridgeReconnect`, `:AstraBridgeDisconnect`.

## Installation

### `lazy.nvim`

```lua
{
  dir = "/path/to/astra-navi-desktop/ide-bridge/neovim",
  name = "astra-navi-ide-bridge",
  event = "VeryLazy",
  opts = {
    auto_connect = true,
    debounce_ms = 180,
    reconnect_ms = 2500,
  },
}
```

### Manual `runtimepath`

Add `ide-bridge/neovim` to `vim.opt.rtp` — `plugin/astra_bridge.lua` auto-registers `:AstraBridgeStatus` and `:AstraBridgeReconnect` safely and non-blockingly.
