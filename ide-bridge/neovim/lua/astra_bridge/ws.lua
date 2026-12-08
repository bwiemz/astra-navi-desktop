-- Pure LuaJIT RFC 6455 WebSocket client over `vim.uv` (with built-in POSIX FFI driver for
-- standalone `/usr/bin/luajit` live execution and injectable driver support).
-- Zero external dependencies. Strictly enforces `127.0.0.1` loopback-only connections.

local bit = require("bit")
local band, bor, bxor, bnot = bit.band, bit.bor, bit.bxor, bit.bnot
local lshift, rshift, rol, tobit = bit.lshift, bit.rshift, bit.rol, bit.tobit

local M = {}

M.LOOPBACK_HOST = "127.0.0.1"
M.WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
M.MAX_FRAME_BYTES = 4 * 1024 * 1024

-- ---------- Pure-Lua SHA-1 (RFC 3174) ----------

local function u32_to_be(n)
  return string.char(
    band(rshift(n, 24), 0xFF),
    band(rshift(n, 16), 0xFF),
    band(rshift(n, 8), 0xFF),
    band(n, 0xFF)
  )
end

function M.sha1_raw(msg)
  local msg_len = #msg
  local bit_len_hi = math.floor((msg_len * 8) / 4294967296)
  local bit_len_lo = (msg_len * 8) % 4294967296

  local pad_len = (55 - (msg_len % 64)) % 64
  local padded = msg .. "\128" .. string.rep("\0", pad_len) .. u32_to_be(bit_len_hi) .. u32_to_be(bit_len_lo)

  local h0 = tobit(0x67452301)
  local h1 = tobit(0xEFCDAB89)
  local h2 = tobit(0x98BADCFE)
  local h3 = tobit(0x10325476)
  local h4 = tobit(0xC3D2E1F0)

  local w = {}
  for chunk = 1, #padded, 64 do
    for i = 0, 15 do
      local off = chunk + i * 4
      local b1, b2, b3, b4 = string.byte(padded, off, off + 3)
      w[i] = tobit(bor(lshift(b1, 24), lshift(b2, 16), lshift(b3, 8), b4))
    end
    for i = 16, 79 do
      w[i] = rol(bxor(w[i - 3], w[i - 8], w[i - 14], w[i - 16]), 1)
    end

    local a, b, c, d, e = h0, h1, h2, h3, h4
    for i = 0, 79 do
      local f, k
      if i <= 19 then
        f = bor(band(b, c), band(bnot(b), d))
        k = tobit(0x5A827999)
      elseif i <= 39 then
        f = bxor(b, c, d)
        k = tobit(0x6ED9EBA1)
      elseif i <= 59 then
        f = bor(band(b, c), band(b, d), band(c, d))
        k = tobit(0x8F1BBCDC)
      else
        f = bxor(b, c, d)
        k = tobit(0xCA62C1D6)
      end
      local temp = tobit(rol(a, 5) + f + e + k + w[i])
      e = d
      d = c
      c = rol(b, 30)
      b = a
      a = temp
    end

    h0 = tobit(h0 + a)
    h1 = tobit(h1 + b)
    h2 = tobit(h2 + c)
    h3 = tobit(h3 + d)
    h4 = tobit(h4 + e)
  end

  return u32_to_be(h0) .. u32_to_be(h1) .. u32_to_be(h2) .. u32_to_be(h3) .. u32_to_be(h4)
end

-- ---------- Pure-Lua Base64 (RFC 4648) ----------

local B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function M.base64_encode(data)
  local out = {}
  local len = #data
  local idx = 1
  while idx <= len do
    local b1 = string.byte(data, idx) or 0
    local b2 = string.byte(data, idx + 1)
    local b3 = string.byte(data, idx + 2)
    local n = lshift(b1, 16) + lshift(b2 or 0, 8) + (b3 or 0)
    local c1 = band(rshift(n, 18), 0x3F) + 1
    local c2 = band(rshift(n, 12), 0x3F) + 1
    local c3 = band(rshift(n, 6), 0x3F) + 1
    local c4 = band(n, 0x3F) + 1
    out[#out + 1] = B64_CHARS:sub(c1, c1)
      .. B64_CHARS:sub(c2, c2)
      .. (b2 and B64_CHARS:sub(c3, c3) or "=")
      .. (b3 and B64_CHARS:sub(c4, c4) or "=")
    idx = idx + 3
  end
  return table.concat(out)
end

function M.compute_accept_key(ws_key)
  return M.base64_encode(M.sha1_raw(ws_key .. M.WS_GUID))
end

-- ---------- Random Bytes (CSPRNG via vim.uv.random or /dev/urandom) ----------

local prng_seeded = false

function M.random_bytes(count)
  if vim and vim.uv and type(vim.uv.random) == "function" then
    local ok, bytes = pcall(vim.uv.random, count)
    if ok and type(bytes) == "string" and #bytes == count then
      return bytes
    end
  end
  local urandom = io.open("/dev/urandom", "rb")
  if urandom then
    local bytes = urandom:read(count)
    urandom:close()
    if type(bytes) == "string" and #bytes == count then
      return bytes
    end
  end
  if not prng_seeded then
    math.randomseed(os.time() + math.floor(os.clock() * 1e6))
    prng_seeded = true
  end
  local t = {}
  for i = 1, count do
    t[i] = string.char(math.random(0, 255))
  end
  return table.concat(t)
end

-- ---------- Strict 127.0.0.1 Loopback Validation ----------

function M.validate_loopback(host, port)
  if host ~= M.LOOPBACK_HOST then
    return false, "Refused non-loopback IDE Bridge host (strictly 127.0.0.1 only)."
  end
  if type(port) ~= "number" or math.floor(port) ~= port or port < 1 or port > 65535 then
    return false, "Refused invalid IDE Bridge port."
  end
  return true, nil
end

-- ---------- RFC 6455 Framing ----------

--- Encodes a masked client-to-server RFC 6455 frame (FIN=1, MASK=1).
function M.encode_client_frame(payload, opcode, mask_override)
  payload = payload or ""
  opcode = opcode or 0x1
  local len = #payload
  local b0 = bor(0x80, band(opcode, 0x0F))
  local header
  if len < 126 then
    header = string.char(b0, bor(0x80, len))
  elseif len < 65536 then
    header = string.char(
      b0,
      bor(0x80, 126),
      band(rshift(len, 8), 0xFF),
      band(len, 0xFF)
    )
  else
    local hi = math.floor(len / 4294967296)
    local lo = len % 4294967296
    header = string.char(b0, bor(0x80, 127)) .. u32_to_be(hi) .. u32_to_be(lo)
  end

  local mask = mask_override or M.random_bytes(4)
  local m0, m1, m2, m3 = string.byte(mask, 1, 4)
  local masks = { [0] = m0, [1] = m1, [2] = m2, [3] = m3 }

  local masked = {}
  for i = 1, len do
    local b = string.byte(payload, i)
    masked[i] = string.char(bxor(b, masks[(i - 1) % 4]))
  end

  return header .. mask .. table.concat(masked)
end

--- Decodes zero or more RFC 6455 frames from a raw TCP buffer.
function M.decode_server_frames(buf, max_bytes)
  max_bytes = max_bytes or M.MAX_FRAME_BYTES
  local frames = {}
  local offset = 1
  local total_len = #buf

  while (total_len - offset + 1) >= 2 do
    local b0, b1 = string.byte(buf, offset, offset + 1)
    local fin = band(b0, 0x80) ~= 0
    local opcode = band(b0, 0x0F)
    local masked = band(b1, 0x80) ~= 0
    local payload_len = band(b1, 0x7F)
    local pos = offset + 2

    if payload_len == 126 then
      if total_len < pos + 1 then break end
      local p1, p2 = string.byte(buf, pos, pos + 1)
      payload_len = p1 * 256 + p2
      pos = pos + 2
    elseif payload_len == 127 then
      if total_len < pos + 7 then break end
      local h1, h2, h3, h4, l1, l2, l3, l4 = string.byte(buf, pos, pos + 7)
      local hi = h1 * 16777216 + h2 * 65536 + h3 * 256 + h4
      local lo = l1 * 16777216 + l2 * 65536 + l3 * 256 + l4
      if hi > 0 or lo > max_bytes then
        return frames, "", "Frame exceeds maximum allowed size."
      end
      payload_len = lo
      pos = pos + 8
    end

    if payload_len > max_bytes then
      return frames, "", "Frame exceeds maximum allowed size."
    end

    local mask_len = masked and 4 or 0
    if total_len < pos + mask_len + payload_len - 1 then
      break
    end

    local m0, m1, m2, m3
    if masked then
      m0, m1, m2, m3 = string.byte(buf, pos, pos + 3)
      pos = pos + 4
    end

    local raw_data = buf:sub(pos, pos + payload_len - 1)
    if masked then
      local masks = { [0] = m0, [1] = m1, [2] = m2, [3] = m3 }
      local out = {}
      for i = 1, #raw_data do
        out[i] = string.char(bxor(string.byte(raw_data, i), masks[(i - 1) % 4]))
      end
      raw_data = table.concat(out)
    end

    frames[#frames + 1] = {
      fin = fin,
      opcode = opcode,
      data = raw_data,
    }
    offset = pos + payload_len
  end

  local rest = offset <= total_len and buf:sub(offset) or ""
  return frames, rest, nil
end

-- ---------- Transport Drivers (`vim.uv` OR Standalone LuaJIT POSIX FFI) ----------

local function make_uv_driver(uv)
  return {
    kind = "uv",
    connect = function(host, port, callbacks)
      local tcp = uv.new_tcp()
      if not tcp then
        callbacks.on_error("Failed to create vim.uv TCP handle")
        return nil
      end
      local closed = false
      local handle = {
        write = function(data)
          if closed or tcp:is_closing() then return false end
          tcp:write(data)
          return true
        end,
        close = function()
          if closed then return end
          closed = true
          if not tcp:is_closing() then
            pcall(function() tcp:read_stop() end)
            pcall(function() tcp:close() end)
          end
        end,
        poll = function()
          -- Driven asynchronously by Neovim's libuv event loop.
          return false
        end,
      }

      tcp:connect(host, port, function(err)
        if err then
          handle.close()
          callbacks.on_error("TCP connect failed: " .. tostring(err))
          return
        end
        callbacks.on_connect()
        tcp:read_start(function(rerr, chunk)
          if rerr then
            handle.close()
            callbacks.on_error("TCP read error: " .. tostring(rerr))
            return
          end
          if chunk then
            callbacks.on_data(chunk)
          else
            handle.close()
            callbacks.on_close()
          end
        end)
      end)

      return handle
    end,
  }
end

local posix_sock_loaded = false

local function make_posix_ffi_driver()
  local ok, ffi = pcall(require, "ffi")
  if not ok or ffi.os == "Windows" then
    return nil
  end
  if not posix_sock_loaded then
    if ffi.os == "OSX" then
      pcall(ffi.cdef, [[
        struct astra_sockaddr_in {
          uint8_t  sin_len;
          uint8_t  sin_family;
          uint16_t sin_port;
          uint32_t sin_addr;
          uint8_t  sin_zero[8];
        };
      ]])
    else
      pcall(ffi.cdef, [[
        struct astra_sockaddr_in {
          uint16_t sin_family;
          uint16_t sin_port;
          uint32_t sin_addr;
          uint8_t  sin_zero[8];
        };
      ]])
    end
    pcall(ffi.cdef, [[
      struct astra_pollfd {
        int   fd;
        short events;
        short revents;
      };
      int socket(int domain, int type, int protocol);
      int connect(int sockfd, const void *addr, uint32_t addrlen);
      long send(int sockfd, const void *buf, size_t len, int flags);
      long recv(int sockfd, void *buf, size_t len, int flags);
      int poll(struct astra_pollfd *fds, unsigned long nfds, int timeout);
      int close(int fd);
    ]])
    posix_sock_loaded = true
  end

  local AF_INET = 2
  local SOCK_STREAM = 1
  local POLLIN = 1
  local POLLHUP = 0x0010
  local POLLERR = 0x0008

  return {
    kind = "posix_ffi",
    connect = function(host, port, callbacks)
      if host ~= M.LOOPBACK_HOST then
        callbacks.on_error("Refused non-loopback host in POSIX driver.")
        return nil
      end
      local fd = ffi.C.socket(AF_INET, SOCK_STREAM, 0)
      if fd < 0 then
        callbacks.on_error("POSIX socket() failed")
        return nil
      end

      local addr = ffi.new("struct astra_sockaddr_in")
      if ffi.os == "OSX" then
        addr.sin_len = ffi.sizeof("struct astra_sockaddr_in")
      end
      addr.sin_family = AF_INET
      -- htons(port) on little-endian / big-endian via explicit byte swap on LE
      if ffi.abi("le") then
        addr.sin_port = bor(lshift(band(port, 0xFF), 8), band(rshift(port, 8), 0xFF))
        -- 127.0.0.1 in network byte order = {127, 0, 0, 1} -> 0x0100007F on LE
        addr.sin_addr = 0x0100007F
      else
        addr.sin_port = port
        addr.sin_addr = 0x7F000001
      end

      local rc = ffi.C.connect(fd, addr, ffi.sizeof("struct astra_sockaddr_in"))
      if rc ~= 0 then
        ffi.C.close(fd)
        callbacks.on_error("POSIX connect(127.0.0.1:" .. tostring(port) .. ") failed")
        return nil
      end

      local closed = false
      local rx_buf = ffi.new("uint8_t[65536]")
      local pfd = ffi.new("struct astra_pollfd[1]")

      local handle = {
        write = function(data)
          if closed or fd < 0 then return false end
          local total = #data
          local sent = 0
          local ptr = ffi.cast("const uint8_t *", data)
          while sent < total do
            local n = tonumber(ffi.C.send(fd, ptr + sent, total - sent, 0))
            if not n or n <= 0 then
              closed = true
              ffi.C.close(fd)
              fd = -1
              callbacks.on_close()
              return false
            end
            sent = sent + n
          end
          return true
        end,
        close = function()
          if closed then return end
          closed = true
          if fd >= 0 then
            ffi.C.close(fd)
            fd = -1
          end
        end,
        poll = function(timeout_ms)
          if closed or fd < 0 then return false end
          pfd[0].fd = fd
          pfd[0].events = POLLIN
          pfd[0].revents = 0
          local ready = ffi.C.poll(pfd, 1, timeout_ms or 50)
          if ready < 0 then
            closed = true
            ffi.C.close(fd)
            fd = -1
            callbacks.on_error("POSIX poll() failed")
            return false
          end
          if ready == 0 then
            return false
          end
          local revents = pfd[0].revents
          if band(revents, POLLIN) ~= 0 then
            local n = tonumber(ffi.C.recv(fd, rx_buf, 65536, 0))
            if n and n > 0 then
              callbacks.on_data(ffi.string(rx_buf, n))
              return true
            else
              closed = true
              ffi.C.close(fd)
              fd = -1
              callbacks.on_close()
              return false
            end
          elseif band(revents, bor(POLLHUP, POLLERR)) ~= 0 then
            closed = true
            ffi.C.close(fd)
            fd = -1
            callbacks.on_close()
            return false
          end
          return false
        end,
      }

      callbacks.on_connect()
      return handle
    end,
  }
end

function M.default_driver(opts)
  if opts and opts.driver then
    return opts.driver
  end
  local uv = (opts and opts.uv) or (vim and (vim.uv or vim.loop))
  if uv and type(uv.new_tcp) == "function" then
    return make_uv_driver(uv)
  end
  local posix = make_posix_ffi_driver()
  if posix then
    return posix
  end
  error("No supported TCP driver available (requires Neovim vim.uv or LuaJIT FFI).")
end

-- ---------- WebSocket Client Instance ----------

--- Creates a new RFC 6455 loopback WebSocket connection.
--- `opts`: { host, port, token, path?, uv?, driver?, on_open?, on_message?, on_close?, on_error? }
function M.connect(opts)
  local host = opts.host or M.LOOPBACK_HOST
  local port = opts.port
  local token = opts.token
  local path = opts.path or "/ws"

  local ok_loopback, loopback_err = M.validate_loopback(host, port)
  if not ok_loopback then
    return nil, loopback_err
  end
  if type(token) ~= "string" or #token < 16 or token:match("[%z\1-\32\127]") then
    return nil, "Refused invalid bearer token."
  end
  if path ~= "/ws" then
    return nil, "Refused unexpected WebSocket path (expected /ws)."
  end

  local driver = M.default_driver(opts)
  local ws_key = M.base64_encode(M.random_bytes(16))
  local expected_accept = M.compute_accept_key(ws_key)

  local state = "connecting"
  local handshake_done = false
  local rx_buf = ""
  local frag_chunks = {}
  local frag_opcode = nil
  local transport = nil

  local client = {}

  function client:state()
    return state
  end

  function client:is_open()
    return state == "open"
  end

  function client:send_text(text)
    if state ~= "open" or not transport then return false end
    return transport.write(M.encode_client_frame(text, 0x1))
  end

  function client:send_ping(payload)
    if state ~= "open" or not transport then return false end
    return transport.write(M.encode_client_frame(payload or "ping", 0x9))
  end

  function client:close()
    if state == "closed" then return end
    local was_open = (state == "open")
    state = "closed"
    if transport then
      if was_open then
        pcall(transport.write, M.encode_client_frame(string.char(0x03, 0xE8), 0x8))
      end
      pcall(transport.close)
      transport = nil
    end
  end

  function client:poll(timeout_ms)
    if not transport or state == "closed" then return false end
    return transport.poll(timeout_ms)
  end

  local function fail(msg)
    if state == "closed" then return end
    state = "closed"
    if transport then
      pcall(transport.close)
      transport = nil
    end
    if opts.on_error then opts.on_error(msg) end
    if opts.on_close then opts.on_close(msg) end
  end

  local function process_frames()
    local frames, rest, err = M.decode_server_frames(rx_buf, M.MAX_FRAME_BYTES)
    rx_buf = rest
    if err then
      fail(err)
      return
    end

    for _, frame in ipairs(frames) do
      if frame.opcode == 0x8 then
        if transport then
          pcall(transport.write, M.encode_client_frame(string.char(0x03, 0xE8), 0x8))
        end
        state = "closed"
        if transport then
          pcall(transport.close)
          transport = nil
        end
        if opts.on_close then opts.on_close("Server closed WebSocket") end
        return
      elseif frame.opcode == 0x9 then
        if transport then
          pcall(transport.write, M.encode_client_frame(frame.data, 0xA))
        end
      elseif frame.opcode == 0xA then
        -- Pong received; keepalive acknowledged.
      elseif frame.opcode == 0x1 then
        if frame.fin then
          if opts.on_message then opts.on_message(frame.data) end
        else
          frag_opcode = 0x1
          frag_chunks = { frame.data }
        end
      elseif frame.opcode == 0x0 and frag_opcode == 0x1 then
        frag_chunks[#frag_chunks + 1] = frame.data
        local total = 0
        for _, chunk in ipairs(frag_chunks) do total = total + #chunk end
        if total > M.MAX_FRAME_BYTES then
          fail("Fragmented message exceeded maximum size.")
          return
        end
        if frame.fin then
          local full = table.concat(frag_chunks)
          frag_chunks = {}
          frag_opcode = nil
          if opts.on_message then opts.on_message(full) end
        end
      end
    end
  end

  local function handle_data(chunk)
    if state == "closed" or not chunk or #chunk == 0 then return end
    rx_buf = rx_buf .. chunk

    if not handshake_done then
      local header_end = rx_buf:find("\r\n\r\n", 1, true)
      if not header_end then
        if #rx_buf > 16384 then
          fail("HTTP upgrade response headers too large.")
        end
        return
      end

      local raw_headers = rx_buf:sub(1, header_end - 1)
      rx_buf = rx_buf:sub(header_end + 4)

      local status_line = raw_headers:match("^([^\r\n]+)")
      local status_code = status_line and tonumber(status_line:match("^HTTP/%d+%.%d+%s+(%d+)"))
      if status_code ~= 101 then
        fail("WebSocket upgrade rejected (HTTP " .. tostring(status_code or "invalid") .. ").")
        return
      end

      local headers = {}
      for line in raw_headers:gmatch("\r\n([^\r\n]+)") do
        local k, v = line:match("^([^:]+):%s*(.-)%s*$")
        if k and v then
          headers[k:lower()] = v
        end
      end

      if headers["sec-websocket-accept"] ~= expected_accept then
        fail("Rejected WebSocket upgrade: Sec-WebSocket-Accept mismatch.")
        return
      end

      handshake_done = true
      state = "open"
      if opts.on_open then opts.on_open() end
    end

    if handshake_done and #rx_buf > 0 then
      process_frames()
    end
  end

  local connected_handle
  connected_handle = driver.connect(host, port, {
    on_connect = function()
      local req = table.concat({
        "GET " .. path .. " HTTP/1.1",
        "Host: " .. host .. ":" .. tostring(port),
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: " .. ws_key,
        "Sec-WebSocket-Version: 13",
        "Authorization: Bearer " .. token,
        "",
        "",
      }, "\r\n")
      if connected_handle then
        connected_handle.write(req)
      else
        -- Synchronous drivers invoke on_connect before returning; stash for immediate send below.
        client._pending_handshake = req
      end
    end,
    on_data = handle_data,
    on_close = function()
      if state ~= "closed" then
        state = "closed"
        transport = nil
        if opts.on_close then opts.on_close("Socket closed") end
      end
    end,
    on_error = function(err)
      fail(err)
    end,
  })

  if not connected_handle then
    return nil, "Failed to initiate loopback TCP connection."
  end

  transport = connected_handle
  if client._pending_handshake then
    local req = client._pending_handshake
    client._pending_handshake = nil
    transport.write(req)
  end

  return client, nil
end

return M
