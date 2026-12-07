import type { PluginSandboxPlatformSummary } from "../../../shared/wasmPluginSandbox.ts";

/**
 * Renders live non-secret plugin sandbox readiness (Wasmtime 46+ / WASI 0.3 cross-platform
 * sandbox + Linux rootless bubblewrap) into `#plugins-sandbox-status` in Settings -> Plugins.
 */
export function showPluginSandboxStatus(sandbox: PluginSandboxPlatformSummary | undefined): void {
  const el = document.getElementById("plugins-sandbox-status");
  if (!el) return;
  if (!sandbox) {
    el.textContent = "";
    return;
  }
  const parts: string[] = [sandbox.summary];
  if (sandbox.wasmtime.binaryPath) {
    parts.push(`Wasmtime binary: ${sandbox.wasmtime.binaryPath}`);
  }
  el.textContent = parts.join(" ");
}
