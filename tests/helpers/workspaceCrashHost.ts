/**
 * Run as its own process by the test of what happens when the app is killed with a workspace
 * open: starts one real workspace, prints one line of JSON saying where it lives, and then does
 * nothing until it is killed.
 *
 *   node tests/helpers/workspaceCrashHost.ts <runtime folder>
 */
import { IsolatedWorkspaceManager } from "../../src/core/isolatedWorkspace.ts";

const runtimeDir = process.argv[2];
if (!runtimeDir) {
  process.stderr.write("usage: workspaceCrashHost.ts <runtime folder>\n");
  process.exit(64);
}

const manager = new IsolatedWorkspaceManager({ runtimeDir, workspaceDir: runtimeDir });
const workspace = await manager.create({ name: "crash-host", width: 640, height: 480 });
process.stdout.write(
  `${JSON.stringify({
    pid: process.pid,
    backend: workspace.backend,
    display: workspace.display ?? null,
    socketDir: workspace.socketDir ?? null,
    profileDir: workspace.profileDir ?? null,
  })}\n`,
);
// Held open on purpose: the test kills this process without giving it a chance to clean up.
setInterval(() => undefined, 60_000);
