import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

/** Where the folders that he calls "the desktop", "my documents" and "downloads" are on this PC. */
export interface UsualFolders {
  readonly desktop?: string;
  readonly documents?: string;
  readonly downloads?: string;
}
type Usual = keyof UsualFolders;

const ON_DISK: Record<Usual, string> = { desktop: "Desktop", documents: "Documents", downloads: "Downloads" };
const USUAL = Object.keys(ON_DISK) as Usual[];

const XDG_NAMES: Record<string, Usual> = { DESKTOP: "desktop", DOCUMENTS: "documents", DOWNLOAD: "downloads" };
const SHELL_FOLDERS_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`;
const REGISTRY_NAMES: Record<string, Usual> = {
  desktop: "desktop",
  personal: "documents",
  "{374de290-123f-4565-9164-39c4925e467b}": "downloads",
};

/** What `~/.config/user-dirs.dirs` says: a desktop in German or French has its folders in that language. */
export function foldersInUserDirs(text: string, home: string): UsualFolders {
  const found: Partial<Record<Usual, string>> = {};
  for (const [, name = "", path = ""] of text.matchAll(/^[ \t]*XDG_([A-Z]+)_DIR="((?:\\.|[^"\\\n])*)"/gm)) {
    const usual = XDG_NAMES[name];
    const plain = path.replace(/\\(.)/g, "$1");
    const full = plain.replace(/^\$HOME(?=\/|$)/, () => home).replace(/(?<!\/)\/+$/, "");
    // A folder set to the home folder itself is one that is switched off.
    if (usual && isAbsolute(full) && full !== home) found[usual] = full;
  }
  return found;
}

/** What `reg query` prints of the folders that Windows or OneDrive has put elsewhere. */
export function foldersInRegistry(text: string, env: NodeJS.ProcessEnv): UsualFolders {
  const found: Partial<Record<Usual, string>> = {};
  const values = new Map(Object.entries(env).map(([name, value]) => [name.toLowerCase(), value]));
  for (const [, name = "", path = ""] of text.matchAll(/^[ \t]+(\S+)[ \t]+REG_(?:EXPAND_)?SZ[ \t]+(\S[^\r\n]*)/gm)) {
    const usual = REGISTRY_NAMES[name.toLowerCase()];
    const full = path.trim().replace(/%([^%]+)%/g, (all, variable: string) => values.get(variable.toLowerCase()) ?? all);
    if (usual && !full.includes("%")) found[usual] = full;
  }
  return found;
}

async function configured(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<UsualFolders> {
  try {
    if (platform === "win32") {
      const reg = join(env["SystemRoot"] ?? String.raw`C:\Windows`, "System32", "reg.exe");
      const { stdout } = await promisify(execFile)(reg, ["query", SHELL_FOLDERS_KEY], { timeout: 3_000, windowsHide: true });
      return foldersInRegistry(stdout, env);
    }
    if (platform === "darwin") return {};
    return foldersInUserDirs(await readFile(join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "user-dirs.dirs"), "utf8"), home);
  } catch {
    return {};
  }
}

const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );

/** The usual folders that are there. One that is not is left out, so that nobody is sent to it. */
export async function usualFolders(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UsualFolders> {
  const told = await configured(home, platform, env);
  const found = await Promise.all(
    USUAL.map(async (usual) => {
      for (const path of [told[usual], join(home, ON_DISK[usual])]) if (path && (await isFolder(path))) return [[usual, path]];
      return [];
    }),
  );
  return Object.fromEntries(found.flat()) as UsualFolders;
}

/** "desktop /home/alex/Schreibtisch, documents /home/alex/Dokumente": for her instructions. */
export function foldersInWords({ desktop, documents, downloads }: UsualFolders): string {
  return [
    desktop && `desktop ${desktop}`,
    documents && `documents ${documents}`,
    downloads && `downloads ${downloads}`,
  ]
    .filter(Boolean)
    .join(", ");
}
