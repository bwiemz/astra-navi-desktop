import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectEnvironment } from "../src/core/environment.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";
import { fileVerdict, savesElsewhere } from "../src/core/runtimeTruth/fileStates.ts";
import { buildToolReceiptsFromCalls } from "../src/core/runtimeTruth.ts";
import { foldersInRegistry, foldersInUserDirs, foldersInWords, usualFolders } from "../src/core/usualFolders.ts";

/**
 * She knew the home folder and her own, and built "/home/<name>/Desktop" herself. In German the
 * folder is called "Schreibtisch", and OneDrive or a second disk puts it elsewhere altogether.
 */

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "astra-usual-folders-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("where the desktop is", () => {
  it("is read from what the desktop on Linux has noted", () => {
    const text = [
      "# This file is written by xdg-user-dirs-update",
      'XDG_DESKTOP_DIR="$HOME/Schreibtisch"',
      'XDG_DOWNLOAD_DIR="/mnt/data/Meine \\"Downloads\\"/"',
      'XDG_DOCUMENTS_DIR="$HOME/"',
      'XDG_MUSIC_DIR="$HOME/Musik"',
      '#XDG_DESKTOP_DIR="$HOME/No"',
    ].join("\n");
    expect(foldersInUserDirs(text, "/home/alex")).toEqual({
      desktop: "/home/alex/Schreibtisch",
      downloads: '/mnt/data/Meine "Downloads"',
    });
    expect(foldersInUserDirs('XDG_DESKTOP_DIR="relative/path"\nXDG_DOWNLOAD_DIR="$HOMER/x"', "/home/alex")).toEqual({});
  });

  it("is read from what Windows has noted", () => {
    const text = [
      "",
      String.raw`HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`,
      String.raw`    Desktop    REG_EXPAND_SZ    %USERPROFILE%\OneDrive\Desktop`,
      String.raw`    Personal    REG_SZ    D:\My Documents`,
      String.raw`    {374DE290-123F-4565-9164-39C4925E467B}    REG_EXPAND_SZ    %NOT_SET%\Downloads`,
      String.raw`    My Music    REG_EXPAND_SZ    %USERPROFILE%\Music`,
      "",
    ].join("\r\n");
    expect(foldersInRegistry(text, { UserProfile: String.raw`C:\Users\alex` })).toEqual({
      desktop: String.raw`C:\Users\alex\OneDrive\Desktop`,
      documents: String.raw`D:\My Documents`,
    });
  });

  it("counts only when it is there, and falls back to the usual name", async () => {
    await mkdir(join(home, ".config"));
    for (const name of ["Schreibtisch", "Documents"]) await mkdir(join(home, name));
    const noted = ["DESKTOP", "Schreibtisch", "DOCUMENTS", "Weg", "DOWNLOAD", "Auch weg"];
    const lines = [0, 2, 4].map((i) => `XDG_${noted[i]}_DIR="$HOME/${noted[i + 1]}"`);
    await writeFile(join(home, ".config", "user-dirs.dirs"), lines.join("\n"));
    expect(await usualFolders(home, "linux", {})).toEqual({
      desktop: `${home}/Schreibtisch`,
      documents: join(home, "Documents"),
    });
    expect(await usualFolders(join(home, "nobody"), "linux", {})).toEqual({});
    expect(await usualFolders(home, "darwin", {})).toEqual({ documents: join(home, "Documents") });
  });

  it("is in her instructions, and on this very PC without an error", async () => {
    const facts = await detectEnvironment(home);
    expect(facts.folders).toBeDefined();
    const folders = { desktop: "/home/alex/Schreibtisch", downloads: "/mnt/data/dl" };
    expect(foldersInWords(folders)).toBe("desktop /home/alex/Schreibtisch, downloads /mnt/data/dl");
    expect(buildSystemPrompt({ ...facts, folders }, "", "en", 1)).toContain("folders on it: desktop /home/alex/Schreibtisch, downloads /mnt/data/dl\n");
    expect(buildSystemPrompt({ ...facts, folders: {} }, "", "en", 1)).not.toContain("folders on it");
  });
});

describe("a file for the desktop", () => {
  const folders = { desktop: "/home/alex/Рабочий стол", documents: "/data/papers" };
  const own = "/home/alex/Documents/Astra-Navi/a.txt";

  it("is sent there with the real path when she gives a bare name", () => {
    expect(savesElsewhere("a.txt", own, "/home/alex", "Save a.txt on my desktop", folders)).toContain(`Call this again with "${join(folders.desktop, "a.txt")}"`);
    expect(savesElsewhere("a.txt", own, "/home/alex", "Save a.txt on my desktop")).toContain("the whole path of the file in the desktop folder");
    expect(savesElsewhere("a.txt", "/data/papers/a.txt", "/home/alex", "Save a.txt in my documents", folders)).toBeUndefined();
  });

  it("is where she says when it is in the folder with another name", () => {
    const receipts = (path: string) =>
      buildToolReceiptsFromCalls([
        { tool: "write_file", asked: true, input: JSON.stringify({ path, content: "tea" }), outcome: "done", result: `Saved ${path} (3 characters).`, ms: 1 },
      ]);
    const verdict = (path: string, usual?: typeof folders) =>
      fileVerdict("Done. a.txt is on your desktop now.", { request: "Save a.txt on my desktop", receipts: receipts(path), evidence: path, folders: usual })?.is;
    expect(verdict("/home/alex/Рабочий стол/a.txt", folders)).toBe("backed");
    expect(verdict("/home/alex/Рабочий стол/a.txt")).toBe("different");
    expect(verdict("/home/alex/a.txt", folders)).toBe("different");
    expect(verdict("/home/alex/Desktop/a.txt", folders)).toBe("backed");
  });
});
