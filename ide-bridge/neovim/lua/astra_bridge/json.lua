-- Pure-Lua RFC 8259 JSON codec with automatic delegation to `vim.json` inside Neovim.
-- Zero external dependencies; runs identically inside Neovim LuaJIT and standalone `/usr/bin/luajit`.

local M = {}

local ARRAY_MT = { __astra_json_array = true }
local OBJECT_MT = { __astra_json_object = true }

M.null = setmetatable({}, { __tostring = function() return "null" end })

--- Marks a Lua table so empty tables serialize deterministically as JSON `[]`.
function M.array(tbl)
  tbl = tbl or {}
  return setmetatable(tbl, ARRAY_MT)
end

--- Marks a Lua table so empty tables serialize deterministically as JSON `{}`.
function M.object(tbl)
  tbl = tbl or {}
  return setmetatable(tbl, OBJECT_MT)
end

local function is_array(tbl)
  local mt = getmetatable(tbl)
  if mt == ARRAY_MT then return true end
  if mt == OBJECT_MT then return false end
  if vim and vim.empty_dict and tbl == vim.empty_dict() then return false end
  local count = 0
  local max_idx = 0
  for k, _ in pairs(tbl) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      return false
    end
    if k > max_idx then max_idx = k end
    count = count + 1
  end
  return count > 0 and max_idx == count
end

local ESCAPE_MAP = {
  ['"'] = '\\"',
  ["\\"] = "\\\\",
  ["\b"] = "\\b",
  ["\f"] = "\\f",
  ["\n"] = "\\n",
  ["\r"] = "\\r",
  ["\t"] = "\\t",
}

local function encode_string(str)
  local escaped = str:gsub('[%z\1-\31"\\]', function(ch)
    local mapped = ESCAPE_MAP[ch]
    if mapped then return mapped end
    return string.format("\\u%04x", string.byte(ch))
  end)
  return '"' .. escaped .. '"'
end

local function encode_value(val, stack)
  if val == nil or val == M.null or (vim and val == vim.NIL) then
    return "null"
  end
  local t = type(val)
  if t == "boolean" then
    return val and "true" or "false"
  elseif t == "number" then
    if val ~= val or val == math.huge or val == -math.huge then
      return "null"
    end
    if math.floor(val) == val and math.abs(val) < 9007199254740992 then
      return string.format("%.0f", val)
    end
    return tostring(val)
  elseif t == "string" then
    return encode_string(val)
  elseif t == "table" then
    if stack[val] then
      error("Cannot JSON-encode cyclic table")
    end
    stack[val] = true
    local out
    if is_array(val) then
      local parts = {}
      for i = 1, #val do
        parts[i] = encode_value(val[i], stack)
      end
      out = "[" .. table.concat(parts, ",") .. "]"
    else
      local parts = {}
      for k, v in pairs(val) do
        if type(k) == "string" and v ~= nil then
          parts[#parts + 1] = encode_string(k) .. ":" .. encode_value(v, stack)
        end
      end
      out = "{" .. table.concat(parts, ",") .. "}"
    end
    stack[val] = nil
    return out
  else
    error("Unsupported JSON type: " .. t)
  end
end

function M.encode(val)
  -- Always use our deterministic encoder so `M.array({})` -> `[]` and `M.object({})` -> `{}`
  -- behave identically across Neovim and standalone LuaJIT.
  return encode_value(val, {})
end

-- ---------- Pure-Lua RFC 8259 JSON Decoder ----------

local function codepoint_to_utf8(cp)
  if cp <= 0x7F then
    return string.char(cp)
  elseif cp <= 0x7FF then
    return string.char(
      0xC0 + math.floor(cp / 0x40),
      0x80 + (cp % 0x40)
    )
  elseif cp <= 0xFFFF then
    return string.char(
      0xE0 + math.floor(cp / 0x1000),
      0x80 + (math.floor(cp / 0x40) % 0x40),
      0x80 + (cp % 0x40)
    )
  elseif cp <= 0x10FFFF then
    return string.char(
      0xF0 + math.floor(cp / 0x40000),
      0x80 + (math.floor(cp / 0x1000) % 0x40),
      0x80 + (math.floor(cp / 0x40) % 0x40),
      0x80 + (cp % 0x40)
    )
  end
  return "?"
end

local function decode_pure(str)
  local pos = 1
  local len = #str

  local function skip_ws()
    while pos <= len do
      local b = string.byte(str, pos)
      if b == 32 or b == 9 or b == 10 or b == 13 then
        pos = pos + 1
      else
        break
      end
    end
  end

  local parse_value

  local function parse_string()
    pos = pos + 1 -- skip opening '"'
    local chunks = {}
    local start = pos
    while pos <= len do
      local b = string.byte(str, pos)
      if b == 34 then -- '"'
        if pos > start then
          chunks[#chunks + 1] = str:sub(start, pos - 1)
        end
        pos = pos + 1
        return table.concat(chunks)
      elseif b == 92 then -- '\'
        if pos > start then
          chunks[#chunks + 1] = str:sub(start, pos - 1)
        end
        pos = pos + 1
        if pos > len then error("Unterminated escape in JSON string") end
        local esc = str:sub(pos, pos)
        if esc == '"' or esc == "\\" or esc == "/" then
          chunks[#chunks + 1] = esc
          pos = pos + 1
        elseif esc == "b" then chunks[#chunks + 1] = "\b"; pos = pos + 1
        elseif esc == "f" then chunks[#chunks + 1] = "\f"; pos = pos + 1
        elseif esc == "n" then chunks[#chunks + 1] = "\n"; pos = pos + 1
        elseif esc == "r" then chunks[#chunks + 1] = "\r"; pos = pos + 1
        elseif esc == "t" then chunks[#chunks + 1] = "\t"; pos = pos + 1
        elseif esc == "u" then
          local hex = str:sub(pos + 1, pos + 4)
          if not hex:match("^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$") then
            error("Invalid \\u escape in JSON string")
          end
          local cp = tonumber(hex, 16)
          pos = pos + 5
          if cp >= 0xD800 and cp <= 0xDBFF and str:sub(pos, pos + 1) == "\\u" then
            local hex2 = str:sub(pos + 2, pos + 5)
            local low = tonumber(hex2, 16)
            if low and low >= 0xDC00 and low <= 0xDFFF then
              cp = 0x10000 + (cp - 0xD800) * 0x400 + (low - 0xDC00)
              pos = pos + 6
            end
          end
          chunks[#chunks + 1] = codepoint_to_utf8(cp)
        else
          error("Invalid escape character in JSON string: " .. esc)
        end
        start = pos
      elseif b < 32 then
        error("Unescaped control character in JSON string")
      else
        pos = pos + 1
      end
    end
    error("Unterminated JSON string")
  end

  local function parse_number()
    local num_str = str:match("^-?%d+%.?%d*[eE]?[+-]?%d*", pos)
    if not num_str or #num_str == 0 then
      error("Invalid JSON number at position " .. pos)
    end
    local num = tonumber(num_str)
    if not num then
      error("Invalid JSON number: " .. num_str)
    end
    pos = pos + #num_str
    return num
  end

  local function parse_array()
    pos = pos + 1 -- skip '['
    local arr = {}
    skip_ws()
    if pos <= len and str:sub(pos, pos) == "]" then
      pos = pos + 1
      return arr
    end
    while true do
      skip_ws()
      arr[#arr + 1] = parse_value()
      skip_ws()
      local ch = str:sub(pos, pos)
      if ch == "]" then
        pos = pos + 1
        return arr
      elseif ch == "," then
        pos = pos + 1
      else
        error("Expected ',' or ']' in JSON array at position " .. pos)
      end
    end
  end

  local function parse_object()
    pos = pos + 1 -- skip '{'
    local obj = {}
    skip_ws()
    if pos <= len and str:sub(pos, pos) == "}" then
      pos = pos + 1
      return obj
    end
    while true do
      skip_ws()
      if str:sub(pos, pos) ~= '"' then
        error("Expected string key in JSON object at position " .. pos)
      end
      local key = parse_string()
      skip_ws()
      if str:sub(pos, pos) ~= ":" then
        error("Expected ':' in JSON object at position " .. pos)
      end
      pos = pos + 1
      skip_ws()
      obj[key] = parse_value()
      skip_ws()
      local ch = str:sub(pos, pos)
      if ch == "}" then
        pos = pos + 1
        return obj
      elseif ch == "," then
        pos = pos + 1
      else
        error("Expected ',' or '}' in JSON object at position " .. pos)
      end
    end
  end

  parse_value = function()
    skip_ws()
    if pos > len then error("Unexpected end of JSON input") end
    local ch = str:sub(pos, pos)
    if ch == '"' then
      return parse_string()
    elseif ch == "{" then
      return parse_object()
    elseif ch == "[" then
      return parse_array()
    elseif ch == "t" and str:sub(pos, pos + 3) == "true" then
      pos = pos + 4
      return true
    elseif ch == "f" and str:sub(pos, pos + 4) == "false" then
      pos = pos + 5
      return false
    elseif ch == "n" and str:sub(pos, pos + 3) == "null" then
      pos = pos + 4
      return nil
    elseif ch == "-" or (ch >= "0" and ch <= "9") then
      return parse_number()
    else
      error("Unexpected token in JSON at position " .. pos .. ": " .. ch)
    end
  end

  local result = parse_value()
  skip_ws()
  if pos <= len then
    error("Trailing characters after JSON payload at position " .. pos)
  end
  return result
end

function M.decode(str)
  if type(str) ~= "string" then
    error("JSON decode input must be a string")
  end
  if vim and vim.json and type(vim.json.decode) == "function" then
    return vim.json.decode(str)
  end
  return decode_pure(str)
end

return M
