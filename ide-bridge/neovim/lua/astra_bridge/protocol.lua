-- Astra Navi IDE Bridge Protocol (v1) implementation for Neovim LuaJIT.
-- Handles `ide-bridge.json` discovery, JSON-RPC 2.0 `ide/hello`, `ide/diagnosticsChanged`,
-- `ide/cursorChanged`, `ide/workspacesChanged`, and incoming Bridge RPCs (`ide/getDiagnostics`,
-- `ide/getCursorContext`, `ide/openLocation`, `ide/runTests`).

local json = require("astra_bridge.json")
local workspace = require("astra_bridge.workspace")
local ws = require("astra_bridge.ws")

local M = {}

M.PROTOCOL_VERSION = 1
M.EXTENSION_VERSION = "0.1.0"
M.MAX_DIAGNOSTICS_PER_FILE = 200
M.MAX_TOTAL_DIAGNOSTICS = 5000
M.MAX_MESSAGE_CHARS = 1000
M.MAX_SOURCE_CHARS = 80
M.MAX_CODE_CHARS = 64

-- ---------- Discovery File Resolution (matches PROTOCOL.md v1) ----------

local function is_windows()
  return package.config:sub(1, 1) == "\\"
end

local function is_macos()
  local ok, ffi = pcall(require, "ffi")
  if ok and ffi.os == "OSX" then return true end
  if vim and vim.fn and type(vim.fn.has) == "function" and vim.fn.has("mac") == 1 then
    return true
  end
  return false
end

function M.candidate_state_paths(override_path)
  if type(override_path) == "string" then
    local trimmed = override_path:match("^%s*(.-)%s*$")
    if trimmed and #trimmed > 0 then
      return { trimmed }
    end
  end

  local paths = {}
  local seen = {}
  local function add(p)
    if type(p) == "string" then
      local trimmed = p:match("^%s*(.-)%s*$")
      if trimmed and #trimmed > 0 and not seen[trimmed] then
        seen[trimmed] = true
        paths[#paths + 1] = trimmed
      end
    end
  end

  add(os.getenv("ASTRA_IDE_BRIDGE_STATE"))

  local home = os.getenv("HOME") or os.getenv("USERPROFILE") or ""
  if is_windows() then
    local local_app_data = os.getenv("LOCALAPPDATA")
    if local_app_data and workspace.is_absolute(local_app_data) then
      add(local_app_data .. "\\astra-navi\\ide-bridge.json")
    elseif #home > 0 then
      add(home .. "\\AppData\\Local\\astra-navi\\ide-bridge.json")
    end
  else
    local runtime_dir = os.getenv("XDG_RUNTIME_DIR")
    if runtime_dir and workspace.is_absolute(runtime_dir) then
      add(runtime_dir .. "/astra-navi/ide-bridge.json")
    end
    if is_macos() and #home > 0 then
      add(home .. "/Library/Caches/astra-navi/ide-bridge.json")
    end
    local cache_home = os.getenv("XDG_CACHE_HOME")
    if cache_home and workspace.is_absolute(cache_home) then
      add(cache_home .. "/astra-navi/ide-bridge.json")
    elseif #home > 0 then
      add(home .. "/.cache/astra-navi/ide-bridge.json")
    end
  end

  return paths
end

function M.parse_discovery_json(raw_json, state_path)
  local ok, parsed = pcall(json.decode, raw_json)
  if not ok or type(parsed) ~= "table" then return nil end

  local host = parsed.host
  if host == nil then
    host = ws.LOOPBACK_HOST
  elseif type(host) ~= "string" or host ~= ws.LOOPBACK_HOST then
    -- Strictly reject any non-127.0.0.1 discovery host.
    return nil
  end

  local port = parsed.port
  local ok_lb = ws.validate_loopback(host, port)
  if not ok_lb then return nil end

  local token = parsed.token
  if type(token) ~= "string" or #token < 16 or token:match("[%z\1-\32\127]") then
    return nil
  end

  local pid = parsed.pid
  if type(pid) ~= "number" or math.floor(pid) ~= pid or pid <= 0 then
    return nil
  end

  local proto = parsed.protocolVersion
  if type(proto) ~= "number" or proto < 1 then
    return nil
  end

  return {
    host = ws.LOOPBACK_HOST,
    port = port,
    token = token,
    pid = pid,
    protocolVersion = proto,
    statePath = state_path,
  }
end

function M.read_discovery_state(override_path)
  for _, state_path in ipairs(M.candidate_state_paths(override_path)) do
    local fh = io.open(state_path, "rb")
    if fh then
      local raw = fh:read("*a")
      fh:close()
      if type(raw) == "string" and #raw > 0 then
        local parsed = M.parse_discovery_json(raw, state_path)
        if parsed then
          return parsed
        end
      end
    end
  end
  return nil
end

-- ---------- Diagnostic & Cursor Normalization ----------

function M.map_severity(sev)
  if sev == 1 or sev == "error" or sev == "ERROR" then return "error" end
  if sev == 2 or sev == "warning" or sev == "WARN" then return "warning" end
  if sev == 4 or sev == "hint" or sev == "HINT" then return "hint" end
  return "info"
end

function M.to_file_uri(abs_path)
  local norm = workspace.normalize_slash(abs_path)
  if norm:sub(1, 1) == "/" then
    return "file://" .. norm
  end
  return "file:///" .. norm
end

local function clamp_int(v, min_v)
  if type(v) ~= "number" or v ~= v then return min_v end
  local n = math.floor(v + 0.5)
  if n < min_v then return min_v end
  return n
end

--- Maps Neovim `vim.diagnostic.get()` records (0-based lnum/col) or pre-normalized diagnostic tables
--- into `PROTOCOL.md` v1 `IdeDiagnostic[]`, strictly enforcing workspace containment & caps.
function M.map_diagnostics(raw_list, workspaces, filter, ws_opts)
  local out = json.array({})
  if type(raw_list) ~= "table" then return out end

  local canon_workspaces = workspace.canonicalize_workspaces(workspaces, ws_opts)
  if #canon_workspaces == 0 then return out end

  local scope_roots = canon_workspaces
  if filter and type(filter.workspace) == "string" and #filter.workspace > 0 then
    local req_real = workspace.realpath(filter.workspace, ws_opts)
    if not req_real then return out end
    local allowed = false
    for _, root in ipairs(canon_workspaces) do
      if workspace.is_canonical_inside(req_real, root) then
        allowed = true
        break
      end
    end
    if not allowed then return out end
    scope_roots = { req_real }
  end

  local filter_file_canon = nil
  if filter and type(filter.file) == "string" and #filter.file > 0 then
    filter_file_canon = workspace.realpath(filter.file, ws_opts)
    if not filter_file_canon then return out end
  end

  local filter_sev = filter and filter.severity or nil
  local count_by_file = {}
  local total = 0

  for _, d in ipairs(raw_list) do
    if total >= M.MAX_TOTAL_DIAGNOSTICS then break end
    if type(d) == "table" and type(d.file) == "string" and type(d.message) == "string" then
      local msg = d.message:match("^%s*(.-)%s*$")
      if msg and #msg > 0 then
        local canon_file = nil
        for _, root in ipairs(scope_roots) do
          local ok_inside, resolved = workspace.is_path_inside_workspace(d.file, root, ws_opts)
          if ok_inside and resolved then
            canon_file = resolved
            break
          end
        end

        if canon_file and (not filter_file_canon or canon_file == filter_file_canon) then
          local sev = M.map_severity(d.severity)
          if not filter_sev or sev == filter_sev then
            local file_count = count_by_file[canon_file] or 0
            if file_count < M.MAX_DIAGNOSTICS_PER_FILE then
              -- Support both 0-based Neovim fields (`lnum`, `col`) and 1-based (`line`, `column`)
              local line = d.lnum ~= nil and clamp_int(d.lnum + 1, 1) or clamp_int(d.line, 1)
              local col = d.col ~= nil and clamp_int(d.col + 1, 1) or clamp_int(d.column, 1)
              local end_line = d.end_lnum ~= nil and clamp_int(d.end_lnum + 1, line)
                or clamp_int(d.endLine, line)
              local end_col = d.end_col ~= nil and clamp_int(d.end_col + 1, 1)
                or clamp_int(d.endColumn, col)

              local entry = {
                file = canon_file,
                uri = M.to_file_uri(canon_file),
                line = line,
                column = col,
                endLine = end_line,
                endColumn = end_col,
                severity = sev,
                message = msg:sub(1, M.MAX_MESSAGE_CHARS),
              }
              if type(d.source) == "string" and #d.source > 0 then
                entry.source = d.source:sub(1, M.MAX_SOURCE_CHARS)
              end
              if type(d.code) == "string" and #d.code > 0 then
                entry.code = d.code:sub(1, M.MAX_CODE_CHARS)
              elseif type(d.code) == "number" then
                entry.code = d.code
              end

              out[#out + 1] = entry
              count_by_file[canon_file] = file_count + 1
              total = total + 1
            end
          end
        end
      end
    end
  end

  return out
end

function M.normalize_cursor(raw_cursor, workspaces, filter_workspace, ws_opts)
  if type(raw_cursor) ~= "table" or type(raw_cursor.file) ~= "string" then
    return nil
  end
  local canon_workspaces = workspace.canonicalize_workspaces(workspaces, ws_opts)
  if #canon_workspaces == 0 then return nil end

  local scope_roots = canon_workspaces
  if type(filter_workspace) == "string" and #filter_workspace > 0 then
    local req_real = workspace.realpath(filter_workspace, ws_opts)
    if not req_real then return nil end
    local allowed = false
    for _, root in ipairs(canon_workspaces) do
      if workspace.is_canonical_inside(req_real, root) then
        allowed = true
        break
      end
    end
    if not allowed then return nil end
    scope_roots = { req_real }
  end

  local canon_file = nil
  for _, root in ipairs(scope_roots) do
    local ok_inside, resolved = workspace.is_path_inside_workspace(raw_cursor.file, root, ws_opts)
    if ok_inside and resolved then
      canon_file = resolved
      break
    end
  end
  if not canon_file then return nil end

  local res = {
    file = canon_file,
    uri = M.to_file_uri(canon_file),
    languageId = (type(raw_cursor.languageId) == "string" and #raw_cursor.languageId > 0)
      and raw_cursor.languageId:sub(1, 64)
      or "plaintext",
    line = clamp_int(raw_cursor.line, 1),
    column = clamp_int(raw_cursor.column, 1),
    lineText = type(raw_cursor.lineText) == "string" and raw_cursor.lineText:sub(1, 1000) or "",
    selection = type(raw_cursor.selection) == "string" and raw_cursor.selection:sub(1, 4000) or "",
    symbol = raw_cursor.symbol ~= nil and raw_cursor.symbol or json.null,
    enclosingSymbol = raw_cursor.enclosingSymbol ~= nil and raw_cursor.enclosingSymbol or json.null,
    active = raw_cursor.active ~= false,
  }
  if type(raw_cursor.word) == "string" and #raw_cursor.word > 0 then
    res.word = raw_cursor.word:sub(1, 200)
  end
  -- Optional: range (1-based), buffer version, unsaved edits. Left off when the adapter has none.
  local sr = raw_cursor.selectionRange
  if type(sr) == "table" then
    local function whole(n) return type(n) == "number" and n >= 1 and n == math.floor(n) end
    if whole(sr.startLine) and whole(sr.startColumn) and whole(sr.endLine) and whole(sr.endColumn)
      and (sr.endLine > sr.startLine or (sr.endLine == sr.startLine and sr.endColumn >= sr.startColumn)) then
      res.selectionRange = {
        startLine = sr.startLine,
        startColumn = sr.startColumn,
        endLine = sr.endLine,
        endColumn = sr.endColumn,
      }
    end
  end
  if type(raw_cursor.documentVersion) == "number" then
    res.documentVersion = clamp_int(raw_cursor.documentVersion, 0)
  end
  if type(raw_cursor.dirty) == "boolean" then
    res.dirty = raw_cursor.dirty
  end
  return res
end

-- ---------- Bridge Client Session ----------

local function random_hex(bytes_count)
  local raw = ws.random_bytes(bytes_count)
  local parts = {}
  for i = 1, #raw do
    parts[i] = string.format("%02x", string.byte(raw, i))
  end
  return table.concat(parts)
end

function M.new(opts)
  opts = opts or {}
  local adapter = opts.adapter or {}
  local ws_opts = opts.workspace_opts

  local client_id = opts.client_id or ("neovim-" .. random_hex(6))
  local ide_version = opts.ide_version or "0.10.0"

  local conn = nil
  local state = "disconnected"
  local connected_port = nil
  local session_id = nil
  local welcomed = false
  local last_error = nil

  local self = {}

  local function set_state(next_state, detail)
    state = next_state
    if next_state ~= "connected" then
      welcomed = false
      session_id = nil
      connected_port = nil
    end
    if opts.on_state_change then
      pcall(opts.on_state_change, next_state, detail)
    end
  end

  local function get_workspaces()
    if type(adapter.get_workspaces) == "function" then
      return workspace.canonicalize_workspaces(adapter.get_workspaces(), ws_opts)
    end
    return {}
  end

  local function send_json(tbl)
    if not conn or not conn:is_open() then return false end
    local ok, encoded = pcall(json.encode, tbl)
    if not ok then return false end
    return conn:send_text(encoded)
  end

  function self:send_notification(method, params)
    return send_json({
      jsonrpc = "2.0",
      method = method,
      params = params or json.object({}),
    })
  end

  function self:send_workspaces()
    if state ~= "connected" then return false end
    return self:send_notification("ide/workspacesChanged", {
      workspaces = json.array(get_workspaces()),
    })
  end

  function self:send_diagnostics(target_file)
    if state ~= "connected" then return false end
    local workspaces = get_workspaces()
    local raw = type(adapter.get_diagnostics) == "function"
      and adapter.get_diagnostics(target_file and { file = target_file } or {})
      or {}
    local mapped = M.map_diagnostics(raw, workspaces, target_file and { file = target_file } or nil, ws_opts)
    if type(target_file) == "string" and #target_file > 0 then
      local canon_file = workspace.realpath(target_file, ws_opts)
      if not canon_file then return false end
      local allowed = false
      for _, root in ipairs(workspaces) do
        if workspace.is_canonical_inside(canon_file, root) then
          allowed = true
          break
        end
      end
      if not allowed then return false end
      return self:send_notification("ide/diagnosticsChanged", {
        file = canon_file,
        diagnostics = mapped,
      })
    end
    return self:send_notification("ide/diagnosticsChanged", {
      fullSync = true,
      diagnostics = mapped,
    })
  end

  function self:send_cursor()
    if state ~= "connected" then return false end
    local workspaces = get_workspaces()
    local raw = type(adapter.get_cursor) == "function" and adapter.get_cursor({}) or nil
    local cursor = M.normalize_cursor(raw, workspaces, nil, ws_opts)
    return self:send_notification("ide/cursorChanged", {
      cursor = cursor ~= nil and cursor or json.null,
    })
  end

  local function handle_rpc(method, params)
    local workspaces = get_workspaces()

    if method == "ide/getDiagnostics" then
      local req_ws = type(params.workspace) == "string" and params.workspace or nil
      if req_ws and #req_ws > 0 then
        local req_real = workspace.realpath(req_ws, ws_opts)
        local ok_ws = false
        if req_real then
          for _, root in ipairs(workspaces) do
            if workspace.is_canonical_inside(req_real, root) then
              ok_ws = true
              break
            end
          end
        end
        if not ok_ws then
          return nil, "Refused diagnostic inspection for workspace outside open Neovim roots."
        end
      end
      local raw = type(adapter.get_diagnostics) == "function"
        and adapter.get_diagnostics(params)
        or {}
      local mapped = M.map_diagnostics(raw, workspaces, params, ws_opts)
      return { diagnostics = mapped }, nil

    elseif method == "ide/getCursorContext" then
      local req_ws = type(params.workspace) == "string" and params.workspace or nil
      local raw = type(adapter.get_cursor) == "function" and adapter.get_cursor(params) or nil
      local cursor = M.normalize_cursor(raw, workspaces, req_ws, ws_opts)
      return { cursor = cursor ~= nil and cursor or json.null }, nil

    elseif method == "ide/openLocation" then
      local raw_file = params.file
      local req_ws = type(params.workspace) == "string" and params.workspace or nil
      local canon_file, val_err = workspace.validate_open_location(raw_file, workspaces, req_ws, ws_opts)
      if not canon_file then
        return nil, val_err
      end

      local line = clamp_int(params.line, 1)
      local column = clamp_int(params.column, 1)
      local actual_line, actual_col = line, column

      if type(adapter.open_location) == "function" then
        local ok_open, open_res, open_err = pcall(adapter.open_location, canon_file, line, column, {
          preserveFocus = params.preserveFocus == true,
          preview = params.preview == true,
        })
        if not ok_open then
          return nil, "Failed opening location in Neovim: " .. tostring(open_res)
        end
        if open_res == false then
          return nil, tostring(open_err or "Neovim refused to open location.")
        end
        if type(open_res) == "table" then
          actual_line = clamp_int(open_res.line, 1)
          actual_col = clamp_int(open_res.column, 1)
        end
      end

      return {
        ok = true,
        file = canon_file,
        line = actual_line,
        column = actual_col,
      }, nil

    elseif method == "ide/runTests" then
      return { delegateToDirect = true }, nil
    end

    return nil, 'Unsupported IDE Bridge RPC method "' .. tostring(method) .. '".'
  end

  local function handle_text_message(raw_text)
    local ok, msg = pcall(json.decode, raw_text)
    if not ok or type(msg) ~= "table" then return end

    local method = type(msg.method) == "string" and msg.method or ""
    local req_id = type(msg.id) == "string" and msg.id or nil
    local params = type(msg.params) == "table" and msg.params or {}

    if method == "bridge/welcome" then
      session_id = type(params.sessionId) == "string" and params.sessionId or ""
      welcomed = true
      self:send_diagnostics(nil)
      self:send_cursor()
      if opts.on_welcome then
        pcall(opts.on_welcome, session_id)
      end
      return
    end

    if method == "bridge/pong" or #method == 0 then
      return
    end

    if req_id then
      local result, rpc_err = handle_rpc(method, params)
      if rpc_err then
        send_json({
          jsonrpc = "2.0",
          id = req_id,
          error = {
            code = -32000,
            message = tostring(rpc_err),
          },
        })
      else
        send_json({
          jsonrpc = "2.0",
          id = req_id,
          result = result,
        })
      end
    end
  end

  local function close_conn_quietly()
    if conn then
      local prev = conn
      conn = nil
      pcall(function() prev:close() end)
    end
  end

  function self:connect()
    close_conn_quietly()
    last_error = nil

    local discovered = M.read_discovery_state(opts.state_file)
    if not discovered then
      last_error = "Discovery file ide-bridge.json not found or invalid."
      set_state("disconnected", last_error)
      return false, last_error
    end

    set_state("connecting", ws.LOOPBACK_HOST .. ":" .. tostring(discovered.port))
    local new_conn, err = ws.connect({
      host = discovered.host,
      port = discovered.port,
      token = discovered.token,
      path = "/ws",
      uv = opts.uv,
      driver = opts.driver,
      on_open = function()
        connected_port = discovered.port
        set_state("connected", ws.LOOPBACK_HOST .. ":" .. tostring(discovered.port))
        self:send_notification("ide/hello", {
          clientId = client_id,
          ide = "neovim",
          clientName = "neovim",
          ideVersion = ide_version,
          extensionVersion = M.EXTENSION_VERSION,
          protocolVersion = M.PROTOCOL_VERSION,
          workspaces = json.array(get_workspaces()),
          capabilities = json.array({ "diagnostics", "cursorContext", "openLocation" }),
        })
      end,
      on_message = handle_text_message,
      on_close = function(reason)
        conn = nil
        set_state("disconnected", reason)
      end,
      on_error = function(err_msg)
        last_error = err_msg
        if opts.on_error then
          pcall(opts.on_error, err_msg)
        end
      end,
    })

    if not new_conn then
      last_error = err or "Failed to connect."
      set_state("disconnected", last_error)
      return false, last_error
    end

    conn = new_conn
    return true, nil
  end

  function self:disconnect()
    if conn then
      pcall(function() conn:close() end)
      conn = nil
    end
    set_state("disconnected", "Disconnected")
  end

  function self:reconnect()
    return self:connect()
  end

  function self:poll(timeout_ms)
    if not conn then return false end
    return conn:poll(timeout_ms)
  end

  function self:is_connected()
    return state == "connected"
  end

  function self:is_welcomed()
    return welcomed
  end

  function self:status()
    return {
      state = state,
      port = connected_port,
      sessionId = session_id,
      welcomed = welcomed,
      clientId = client_id,
      workspaces = get_workspaces(),
      lastError = last_error,
    }
  end

  return self
end

return M
