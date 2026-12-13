/**
 * Finds the window an IDE client is running in, so her datapad can go over the project she is
 * reading. Window titles are read here only to pick one window; they are never returned in a
 * payload, logged, or passed on.
 */
import type { DesktopLayout, WindowDetail } from "./desktop.ts";
import type { IdeConnectedClientView } from "./ideBridge.ts";

const VSCODE_FAMILY = [
  "code",
  "code-oss",
  "codium",
  "vscodium",
  "cursor",
  "code-insiders",
] as const;

function lastSegment(name: string): string {
  const parts = name.split(".");
  return parts[parts.length - 1] ?? name;
}

/** Whether a window of this class can be the window of this IDE. */
export function ideFamilyMatches(ide: string, appClass: string): boolean {
  const kind = ide.trim().toLowerCase();
  const cls = appClass.trim().toLowerCase();
  if (!kind || !cls) return false;
  if (kind === "vscode") {
    return VSCODE_FAMILY.some((name) => cls === name || cls.endsWith(`.${name}`));
  }
  if (kind.startsWith("jetbrains-") || kind === "android-studio") {
    return cls.startsWith("jetbrains-") || cls === "android-studio";
  }
  return false;
}

function normalizePath(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  return slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
}

/** `workspace` is `path` or a folder above it, matched on whole path segments. */
function containsPath(workspace: string, path: string): boolean {
  const base = normalizePath(workspace);
  const target = normalizePath(path);
  return target === base || target.startsWith(base.endsWith("/") ? base : `${base}/`);
}

function baseName(path: string): string {
  const parts = normalizePath(path).split("/");
  return parts[parts.length - 1] ?? "";
}

type ClientView = Pick<IdeConnectedClientView, "ide" | "workspaces" | "lastSeenAt">;

interface Candidate {
  client: ClientView;
  workspace: string;
  length: number;
}

function candidatesFor(clients: readonly ClientView[], path: string | null): Candidate[] {
  const found: Candidate[] = [];
  for (const client of clients) {
    if (path === null) {
      found.push({ client, workspace: client.workspaces[0] ?? "", length: 0 });
      continue;
    }
    for (const workspace of client.workspaces) {
      if (containsPath(workspace, path)) {
        found.push({ client, workspace, length: normalizePath(workspace).length });
      }
    }
  }
  return found.sort(
    (a, b) => b.length - a.length || b.client.lastSeenAt.localeCompare(a.client.lastSeenAt),
  );
}

export function findIdeWindow(
  layout: DesktopLayout,
  clients: readonly ClientView[],
  path: string | null,
  isExcluded: (w: WindowDetail) => boolean,
): WindowDetail | null {
  for (const { client, workspace } of candidatesFor(clients, path)) {
    const usable = layout.windows.filter(
      (w) => !w.minimized && !isExcluded(w) && ideFamilyMatches(client.ide, w.app),
    );
    if (usable.length === 0) continue;
    const folder = baseName(workspace).toLowerCase();
    const named = (w: WindowDetail): boolean =>
      folder !== "" && w.title.toLowerCase().includes(folder);
    const best = [...usable].sort(
      (a, b) =>
        Number(named(b)) - Number(named(a)) ||
        Number(b.active) - Number(a.active) ||
        (b.order ?? 0) - (a.order ?? 0),
    )[0];
    return best ?? null;
  }
  return null;
}

/** The last dot-segment of a window class, for matching `org.kde.dolphin` with `dolphin`. */
export function classTail(appClass: string): string {
  return lastSegment(appClass.trim().toLowerCase());
}
