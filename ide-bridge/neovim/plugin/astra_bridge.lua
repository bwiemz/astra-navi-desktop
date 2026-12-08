-- Auto-loaded Neovim plugin commands for Astra Navi IDE Bridge (zero external dependencies).

if not vim or vim.g.loaded_astra_bridge then
  return
end
vim.g.loaded_astra_bridge = 1

local bridge = require("astra_bridge")

vim.api.nvim_create_user_command("AstraBridgeStatus", function()
  local info = bridge.status()
  local msg
  if info.state == "connected" then
    msg = string.format(
      "Astra IDE Bridge: connected on 127.0.0.1:%s (session=%s, workspaces=%d)",
      tostring(info.port or "?"),
      tostring(info.sessionId or "pending"),
      #(info.workspaces or {})
    )
  else
    msg = string.format(
      "Astra IDE Bridge: %s%s",
      tostring(info.state or "disconnected"),
      info.lastError and (" (" .. tostring(info.lastError) .. ")") or ""
    )
  end
  vim.notify(msg, vim.log.levels.INFO, { title = "Astra Navi IDE Bridge" })
end, { desc = "Show Astra Navi IDE Bridge connection status" })

vim.api.nvim_create_user_command("AstraBridgeReconnect", function()
  local ok, err = bridge.reconnect()
  if not ok and err then
    vim.notify("Astra IDE Bridge reconnect failed: " .. tostring(err), vim.log.levels.WARN, {
      title = "Astra Navi IDE Bridge",
    })
  else
    vim.notify("Astra IDE Bridge: reconnecting on 127.0.0.1...", vim.log.levels.INFO, {
      title = "Astra Navi IDE Bridge",
    })
  end
end, { desc = "Reconnect to Astra Navi IDE Bridge" })

vim.api.nvim_create_user_command("AstraBridgeDisconnect", function()
  bridge.disconnect()
  vim.notify("Astra IDE Bridge: disconnected.", vim.log.levels.INFO, {
    title = "Astra Navi IDE Bridge",
  })
end, { desc = "Disconnect from Astra Navi IDE Bridge" })

if not vim.g.astra_bridge_no_auto_setup then
  bridge.setup()
end
