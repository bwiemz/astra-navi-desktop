-- Astra Navi IDE Bridge — Zero-Dependency Neovim Plugin Entrypoint.
-- Uses Neovim's built-in `vim.uv`, `vim.diagnostic`, `vim.lsp`, and `vim.api`.

local protocol = require("astra_bridge.protocol")

local M = {}

local LSP_SYMBOL_KINDS = {
  [1] = "file",
  [2] = "module",
  [3] = "namespace",
  [4] = "package",
  [5] = "class",
  [6] = "method",
  [7] = "property",
  [8] = "field",
  [9] = "constructor",
  [10] = "enum",
  [11] = "interface",
  [12] = "function",
  [13] = "variable",
  [14] = "constant",
  [15] = "string",
  [16] = "number",
  [17] = "boolean",
  [18] = "array",
  [19] = "object",
  [20] = "key",
  [21] = "null",
  [22] = "enumMember",
  [23] = "struct",
  [24] = "event",
  [25] = "operator",
  [26] = "typeParameter",
}

local state = {
  configured = false,
  manual_disconnect = false,
  opts = {
    auto_connect = true,
    state_file = nil,
    reconnect_ms = 2500,
    debounce_ms = 180,
  },
  client = nil,
  augroup = nil,
  cursor_timer = nil,
  diag_timer = nil,
  reconnect_timer = nil,
  lsp_symbols_by_buf = {},
}

local function get_uv()
  return vim and (vim.uv or vim.loop) or nil
end

local function close_timer(timer)
  if timer then
    pcall(function() timer:stop() end)
    pcall(function()
      if not timer:is_closing() then timer:close() end
    end)
  end
end

local function serialize_lsp_range(range)
  if type(range) ~= "table" or type(range.start) ~= "table" or type(range["end"]) ~= "table" then
    return nil
  end
  return {
    startLine = (range.start.line or 0) + 1,
    startColumn = (range.start.character or 0) + 1,
    endLine = (range["end"].line or 0) + 1,
    endColumn = (range["end"].character or 0) + 1,
  }
end

local function range_contains(range, line0, col0)
  if type(range) ~= "table" or type(range.start) ~= "table" or type(range["end"]) ~= "table" then
    return false
  end
  local sl, sc = range.start.line or 0, range.start.character or 0
  local el, ec = range["end"].line or 0, range["end"].character or 0
  if line0 < sl or line0 > el then return false end
  if line0 == sl and col0 < sc then return false end
  if line0 == el and col0 > ec then return false end
  return true
end

local function find_symbol_chain(symbols, line0, col0, ancestors)
  ancestors = ancestors or {}
  if type(symbols) ~= "table" then return {} end
  for _, sym in ipairs(symbols) do
    local range = sym.range or (sym.location and sym.location.range)
    if range_contains(range, line0, col0) then
      local next_anc = {}
      for i = 1, #ancestors do next_anc[i] = ancestors[i] end
      next_anc[#next_anc + 1] = sym
      if type(sym.children) == "table" and #sym.children > 0 then
        local deeper = find_symbol_chain(sym.children, line0, col0, next_anc)
        if #deeper > 0 then return deeper end
      end
      return next_anc
    end
  end
  return {}
end

local function refresh_lsp_symbols(bufnr)
  if not vim or not vim.lsp or not vim.api.nvim_buf_is_valid(bufnr) then return end
  local clients = vim.lsp.get_clients and vim.lsp.get_clients({ bufnr = bufnr }) or {}
  if #clients == 0 then return end
  local params = { textDocument = vim.lsp.util.make_text_document_params(bufnr) }
  pcall(vim.lsp.buf_request, bufnr, "textDocument/documentSymbol", params, function(err, result)
    if not err and type(result) == "table" then
      state.lsp_symbols_by_buf[bufnr] = result
    end
  end)
end

local function get_visual_selection()
  if not vim then return "" end
  local mode = vim.fn.mode()
  if mode ~= "v" and mode ~= "V" and mode ~= "\22" then
    return ""
  end
  local ok, lines = pcall(vim.fn.getregion, vim.fn.getpos("v"), vim.fn.getpos("."), { type = mode })
  if ok and type(lines) == "table" then
    return table.concat(lines, "\n"):sub(1, 4000)
  end
  return ""
end

-- The selection's range: 1-based lines, byte columns (as `column` is), start before end, the end
-- EXCLUSIVE like VS Code and JetBrains. Outside visual mode it is the caret as an empty range.
-- Blockwise mode has no single range, so it returns nil and the field is left off.
local function get_visual_range()
  if not vim then return nil end
  local mode = vim.fn.mode()
  if mode == "\22" then return nil end
  local a = vim.fn.getpos("v")
  local b = vim.fn.getpos(".")
  if mode ~= "v" and mode ~= "V" then
    return { startLine = b[2], startColumn = b[3], endLine = b[2], endColumn = b[3] }
  end
  if (a[2] > b[2]) or (a[2] == b[2] and a[3] > b[3]) then a, b = b, a end
  local end_line = vim.api.nvim_buf_get_lines(0, b[2] - 1, b[2], false)[1] or ""
  local start_col = a[3]
  local end_col
  if mode == "V" then
    start_col = 1
    end_col = #end_line + 1
  else
    -- The character under the end position is selected: step past all of its bytes.
    -- `$` gives a huge column; clamp it to the line length + 1.
    end_col = math.min(b[3], #end_line + 1)
    if end_col <= #end_line then
      local ok, tail = pcall(vim.str_utf_end, end_line, end_col)
      end_col = end_col + 1 + ((ok and type(tail) == "number") and tail or 0)
    end
  end
  return { startLine = a[2], startColumn = start_col, endLine = b[2], endColumn = end_col }
end

local function build_neovim_adapter()
  return {
    get_workspaces = function()
      local roots = {}
      local cwd = vim.fn.getcwd()
      if type(cwd) == "string" and #cwd > 0 then
        roots[#roots + 1] = cwd
      end
      if vim.lsp and vim.lsp.get_clients then
        for _, client in ipairs(vim.lsp.get_clients()) do
          if type(client.workspace_folders) == "table" then
            for _, folder in ipairs(client.workspace_folders) do
              if type(folder.name) == "string" and #folder.name > 0 then
                roots[#roots + 1] = folder.name
              end
            end
          elseif client.config and type(client.config.root_dir) == "string" then
            roots[#roots + 1] = client.config.root_dir
          end
        end
      end
      return roots
    end,

    get_diagnostics = function()
      local out = {}
      local raw = vim.diagnostic.get(nil)
      for _, d in ipairs(raw) do
        local name = vim.api.nvim_buf_is_valid(d.bufnr) and vim.api.nvim_buf_get_name(d.bufnr) or ""
        if #name > 0 then
          out[#out + 1] = {
            file = name,
            lnum = d.lnum,
            col = d.col,
            end_lnum = d.end_lnum or d.lnum,
            end_col = d.end_col or d.col,
            severity = d.severity,
            message = d.message,
            source = d.source,
            code = d.code,
          }
        end
      end
      return out
    end,

    get_cursor = function()
      local bufnr = vim.api.nvim_get_current_buf()
      if not vim.api.nvim_buf_is_valid(bufnr) then return nil end
      local file = vim.api.nvim_buf_get_name(bufnr)
      if not file or #file == 0 then return nil end

      local pos = vim.api.nvim_win_get_cursor(0)
      local line1 = pos[1] or 1
      local col0 = pos[2] or 0
      local line_text = vim.api.nvim_buf_get_lines(bufnr, line1 - 1, line1, false)[1] or ""
      local filetype = vim.bo[bufnr].filetype
      local word = vim.fn.expand("<cword>")

      local sym_obj = nil
      local enclosing_obj = nil
      local cached_symbols = state.lsp_symbols_by_buf[bufnr]
      if type(cached_symbols) == "table" then
        local chain = find_symbol_chain(cached_symbols, line1 - 1, col0)
        local inner = chain[#chain]
        local parent = #chain >= 2 and chain[#chain - 1] or nil
        if inner then
          local r = serialize_lsp_range(inner.range or (inner.location and inner.location.range))
          if r then
            sym_obj = {
              name = tostring(inner.name or "symbol"),
              kind = LSP_SYMBOL_KINDS[inner.kind] or "symbol",
              range = r,
              containerName = parent and tostring(parent.name) or nil,
            }
          end
        end
        if parent then
          local pr = serialize_lsp_range(parent.range or (parent.location and parent.location.range))
          if pr then
            enclosing_obj = {
              name = tostring(parent.name or "symbol"),
              kind = LSP_SYMBOL_KINDS[parent.kind] or "symbol",
              range = pr,
            }
          end
        end
      end

      return {
        file = file,
        languageId = (#filetype > 0) and filetype or "plaintext",
        line = line1,
        column = col0 + 1,
        lineText = line_text,
        selection = get_visual_selection(),
        selectionRange = get_visual_range(),
        documentVersion = vim.b[bufnr].changedtick,
        dirty = vim.bo[bufnr].modified,
        word = (#word > 0) and word or nil,
        symbol = sym_obj,
        enclosingSymbol = enclosing_obj,
        active = true,
      }
    end,

    open_location = function(canon_file, line, column)
      local target_line = math.max(1, line or 1)
      local target_col = math.max(1, column or 1)
      vim.schedule(function()
        pcall(vim.cmd.edit, vim.fn.fnameescape(canon_file))
        local bufnr = vim.api.nvim_get_current_buf()
        local line_count = math.max(1, vim.api.nvim_buf_line_count(bufnr))
        local clamped_line = math.min(target_line, line_count)
        local line_str = vim.api.nvim_buf_get_lines(bufnr, clamped_line - 1, clamped_line, false)[1] or ""
        local clamped_col0 = math.max(0, math.min(#line_str, target_col - 1))
        pcall(vim.api.nvim_win_set_cursor, 0, { clamped_line, clamped_col0 })
      end)
      return { line = target_line, column = target_col }
    end,
  }
end

local function schedule_reconnect()
  if state.manual_disconnect then return end
  local uv = get_uv()
  if not uv or not state.client then return end
  close_timer(state.reconnect_timer)
  local timer = uv.new_timer()
  state.reconnect_timer = timer
  local delay = math.max(500, math.min(60000, state.opts.reconnect_ms or 2500))
  timer:start(delay, 0, vim.schedule_wrap(function()
    close_timer(timer)
    if state.reconnect_timer == timer then state.reconnect_timer = nil end
    if not state.manual_disconnect and state.client and not state.client:is_connected() then
      state.client:connect()
    end
  end))
end

local function debounce(timer_key, delay_ms, fn)
  local uv = get_uv()
  if not uv then
    fn()
    return
  end
  close_timer(state[timer_key])
  local timer = uv.new_timer()
  state[timer_key] = timer
  timer:start(delay_ms, 0, vim.schedule_wrap(function()
    close_timer(timer)
    if state[timer_key] == timer then state[timer_key] = nil end
    fn()
  end))
end

local function neovim_version_string()
  if vim and vim.version then
    local v = vim.version()
    return string.format("%d.%d.%d", v.major or 0, v.minor or 10, v.patch or 0)
  end
  return "0.10.0"
end

function M.setup(opts)
  if opts then
    for k, v in pairs(opts) do
      state.opts[k] = v
    end
  end
  if not vim or not vim.api then
    return M
  end

  if state.client then
    state.manual_disconnect = true
    state.client:disconnect()
  end
  state.manual_disconnect = false

  state.client = protocol.new({
    state_file = state.opts.state_file,
    ide_version = neovim_version_string(),
    adapter = build_neovim_adapter(),
    on_state_change = function(conn_state)
      if conn_state == "disconnected" and state.opts.auto_connect and not state.manual_disconnect then
        schedule_reconnect()
      end
    end,
  })

  if state.augroup then
    pcall(vim.api.nvim_del_augroup_by_id, state.augroup)
  end
  local group = vim.api.nvim_create_augroup("AstraBridge", { clear = true })
  state.augroup = group

  local debounce_ms = math.max(50, state.opts.debounce_ms or 180)

  vim.api.nvim_create_autocmd("DiagnosticChanged", {
    group = group,
    callback = function(ev)
      if not state.client or not state.client:is_connected() then return end
      local bufnr = ev.buf
      debounce("diag_timer", debounce_ms, function()
        if not state.client or not state.client:is_connected() then return end
        local file = (bufnr and vim.api.nvim_buf_is_valid(bufnr))
          and vim.api.nvim_buf_get_name(bufnr)
          or nil
        if file and #file > 0 then
          state.client:send_diagnostics(file)
        else
          state.client:send_diagnostics(nil)
        end
      end)
    end,
  })

  vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "BufEnter" }, {
    group = group,
    callback = function(ev)
      if ev.event == "BufEnter" and ev.buf then
        refresh_lsp_symbols(ev.buf)
      end
      if not state.client or not state.client:is_connected() then return end
      debounce("cursor_timer", debounce_ms, function()
        if state.client and state.client:is_connected() then
          state.client:send_cursor()
        end
      end)
    end,
  })

  vim.api.nvim_create_autocmd({ "LspAttach", "BufWritePost" }, {
    group = group,
    callback = function(ev)
      if ev.buf then refresh_lsp_symbols(ev.buf) end
    end,
  })

  vim.api.nvim_create_autocmd("DirChanged", {
    group = group,
    callback = function()
      if state.client and state.client:is_connected() then
        state.client:send_workspaces()
      end
    end,
  })

  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    callback = function()
      M.disconnect()
    end,
  })

  state.configured = true
  if state.opts.auto_connect then
    vim.schedule(function()
      if state.client then
        state.client:connect()
      end
    end)
  end

  return M
end

function M.status()
  if not state.client then
    return { state = "uninitialized", welcomed = false, workspaces = {} }
  end
  return state.client:status()
end

function M.connect()
  state.manual_disconnect = false
  if not state.configured then
    M.setup({ auto_connect = false })
  end
  if state.client then
    return state.client:connect()
  end
  return false, "Astra Bridge client unavailable."
end

function M.reconnect()
  state.manual_disconnect = false
  close_timer(state.reconnect_timer)
  state.reconnect_timer = nil
  if not state.configured then
    M.setup({ auto_connect = true })
    return true
  end
  if state.client then
    return state.client:reconnect()
  end
  return false, "Astra Bridge client unavailable."
end

function M.disconnect()
  state.manual_disconnect = true
  close_timer(state.reconnect_timer)
  close_timer(state.cursor_timer)
  close_timer(state.diag_timer)
  state.reconnect_timer = nil
  state.cursor_timer = nil
  state.diag_timer = nil
  if state.client then
    state.client:disconnect()
  end
end

return M
