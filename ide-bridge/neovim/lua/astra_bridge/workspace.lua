-- Canonical workspace containment for Astra Navi Neovim IDE Bridge.
-- Strictly verifies canonical `realpath` containment using `vim.uv.fs_realpath` inside Neovim
-- or LuaJIT's built-in FFI `realpath(3)` in standalone LuaJIT, rejecting `..`, NUL/control bytes,
-- symlink escapes outside workspace roots, and non-regular files.

local M = {}

M.MAX_PATH_CHARS = 1024

local ffi_ok, ffi = pcall(require, "ffi")
local posix_loaded = false

local function ensure_posix_ffi()
  if posix_loaded or not ffi_ok or ffi.os == "Windows" then
    return posix_loaded
  end
  pcall(ffi.cdef, [[
    char *realpath(const char *path, char *resolved_path);
    void free(void *ptr);
    void *opendir(const char *name);
    int closedir(void *dirp);
  ]])
  posix_loaded = true
  return true
end

local function get_uv(opts)
  if opts and opts.uv then return opts.uv end
  if vim then
    return vim.uv or vim.loop
  end
  return nil
end

function M.has_unsafe_chars(path)
  if type(path) ~= "string" or #path == 0 or #path > M.MAX_PATH_CHARS then
    return true
  end
  for i = 1, #path do
    local b = string.byte(path, i)
    if b == 0 or b < 0x20 or b == 0x7F then
      return true
    end
  end
  return false
end

function M.has_dotdot_segment(path)
  if type(path) ~= "string" then return true end
  local norm = path:gsub("\\", "/")
  for seg in norm:gmatch("[^/]+") do
    if seg == ".." then
      return true
    end
  end
  return false
end

function M.is_absolute(path)
  if type(path) ~= "string" or #path == 0 then return false end
  if path:sub(1, 1) == "/" then return true end
  if path:match("^[A-Za-z]:[/\\]") then return true end
  return false
end

function M.normalize_slash(path)
  local s = path:gsub("\\", "/"):gsub("/+", "/")
  if #s > 1 and s:sub(-1) == "/" then
    s = s:sub(1, -2)
  end
  return s
end

function M.realpath(path, opts)
  if M.has_unsafe_chars(path) then return nil end
  if opts and type(opts.realpath) == "function" then
    return opts.realpath(path)
  end
  local uv = get_uv(opts)
  if uv and type(uv.fs_realpath) == "function" then
    local resolved = uv.fs_realpath(path)
    if type(resolved) == "string" and #resolved > 0 then
      return M.normalize_slash(resolved)
    end
    return nil
  end
  if ensure_posix_ffi() then
    local ptr = ffi.C.realpath(path, nil)
    if ptr == nil then
      return nil
    end
    local resolved = ffi.string(ptr)
    ffi.C.free(ptr)
    return M.normalize_slash(resolved)
  end
  return nil
end

function M.is_directory(path, opts)
  if M.has_unsafe_chars(path) then return false end
  local uv = get_uv(opts)
  if uv and type(uv.fs_stat) == "function" then
    local st = uv.fs_stat(path)
    return st ~= nil and st.type == "directory"
  end
  if ensure_posix_ffi() then
    local dirp = ffi.C.opendir(path)
    if dirp ~= nil then
      ffi.C.closedir(dirp)
      return true
    end
    return false
  end
  return false
end

function M.is_regular_file(path, opts)
  if M.has_unsafe_chars(path) then return false end
  if opts and type(opts.is_regular_file) == "function" then
    return opts.is_regular_file(path)
  end
  local uv = get_uv(opts)
  if uv and type(uv.fs_stat) == "function" then
    local st = uv.fs_stat(path)
    return st ~= nil and st.type == "file"
  end
  if M.is_directory(path, opts) then
    return false
  end
  local fh = io.open(path, "rb")
  if not fh then return false end
  fh:close()
  return true
end

function M.is_canonical_inside(canon_target, canon_root)
  if type(canon_target) ~= "string" or type(canon_root) ~= "string" then
    return false
  end
  local t = M.normalize_slash(canon_target)
  local r = M.normalize_slash(canon_root)
  if #t == 0 or #r == 0 then return false end
  if t == r then return true end
  local prefix = (r == "/") and "/" or (r .. "/")
  return t:sub(1, #prefix) == prefix
end

function M.is_path_inside_workspace(target_path, workspace_root, opts)
  if M.has_unsafe_chars(target_path) or M.has_unsafe_chars(workspace_root) then
    return false, nil
  end
  if M.has_dotdot_segment(target_path) or M.has_dotdot_segment(workspace_root) then
    return false, nil
  end
  local canon_root = M.realpath(workspace_root, opts)
  if not canon_root then return false, nil end

  local candidate = target_path
  if not M.is_absolute(candidate) then
    candidate = canon_root .. "/" .. candidate
  end
  local canon_target = M.realpath(candidate, opts)
  if not canon_target then return false, nil end

  if not M.is_canonical_inside(canon_target, canon_root) then
    return false, nil
  end
  return true, canon_target
end

function M.canonicalize_workspaces(workspaces, opts)
  local out = {}
  local seen = {}
  if type(workspaces) ~= "table" then return out end
  for _, ws in ipairs(workspaces) do
    if type(ws) == "string" and not M.has_unsafe_chars(ws) and not M.has_dotdot_segment(ws) then
      local real = M.realpath(ws, opts)
      if real and M.is_directory(real, opts) and not seen[real] then
        seen[real] = true
        out[#out + 1] = real
      end
    end
  end
  return out
end

--- Validates an `ide/openLocation` file path against canonical open workspace roots.
--- Strictly rejects `..` traversals, NUL/control characters, symlink escapes outside workspaces,
--- unapproved workspaces, missing paths, and non-regular files.
function M.validate_open_location(raw_file, workspaces, requested_workspace, opts)
  if type(raw_file) ~= "string" or M.has_unsafe_chars(raw_file) then
    return nil, "Refused invalid or unsafe file path for ide/openLocation."
  end
  local trimmed = raw_file:match("^%s*(.-)%s*$")
  if not trimmed or #trimmed == 0 then
    return nil, "Refused empty file path for ide/openLocation."
  end
  if M.has_dotdot_segment(trimmed) then
    return nil, "Refused path traversal ('..') in ide/openLocation."
  end

  local canon_workspaces = M.canonicalize_workspaces(workspaces, opts)
  if #canon_workspaces == 0 then
    return nil, "Refused ide/openLocation: no open canonical workspace roots."
  end

  local scope_roots = canon_workspaces
  if type(requested_workspace) == "string" and #requested_workspace > 0 then
    local req_trim = requested_workspace:match("^%s*(.-)%s*$")
    if not req_trim or M.has_unsafe_chars(req_trim) or M.has_dotdot_segment(req_trim) then
      return nil, "Refused unsafe workspace path for ide/openLocation."
    end
    local req_real = M.realpath(req_trim, opts)
    if not req_real or not M.is_directory(req_real, opts) then
      return nil, "Refused nonexistent workspace for ide/openLocation."
    end
    local ws_allowed = false
    for _, root in ipairs(canon_workspaces) do
      if M.is_canonical_inside(req_real, root) then
        ws_allowed = true
        break
      end
    end
    if not ws_allowed then
      return nil, "Refused ide/openLocation for workspace outside open Neovim roots."
    end
    scope_roots = { req_real }
  end

  local candidate = trimmed
  if not M.is_absolute(candidate) then
    if #scope_roots ~= 1 then
      return nil, "Refused relative path without an explicit open workspace."
    end
    candidate = scope_roots[1] .. "/" .. candidate
  end

  local canon_target = M.realpath(candidate, opts)
  if not canon_target then
    return nil, "Refused opening missing or unresolvable file."
  end

  local inside = false
  for _, root in ipairs(scope_roots) do
    if M.is_canonical_inside(canon_target, root) then
      inside = true
      break
    end
  end
  if not inside then
    return nil, "Refused opening file or symlink outside open Neovim workspace roots."
  end

  if not M.is_regular_file(canon_target, opts) then
    return nil, "Refused opening a non-regular file path."
  end

  return canon_target, nil
end

return M
