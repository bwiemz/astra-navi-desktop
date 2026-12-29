import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectEnvironment } from "../src/core/environment.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";
import { fileVerdict, savesElsewhere } from "../src/core/runtimeTruth/fileStates.ts";
import { buildToolReceiptsFromCalls, synthesizeCompletionFromReceipts } from "../src/core/runtimeTruth.ts";
import type { TracedCall } from "../src/core/trace.ts";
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

  it("is sent there, too, when she puts it right on the disk", () => {
    const top = (given: string, request: string): string | undefined => savesElsewhere(given, given, "/home/alex", request, folders);
    expect(top("/a.txt", "Save a.txt in my home folder")).toContain(`Call this again with "${join("/home/alex", "a.txt")}"`);
    expect(top("/a.txt", "Save a.txt on my desktop")).toContain(`Call this again with "${join(folders.desktop, "a.txt")}"`);
    expect(top("/a.txt", "Please create a file called a.txt.")).toContain('or with "a.txt" for your own folder');
    expect(top("C:\\a.txt", "Please create a file called a.txt.")).toContain("at the top of the disk");
    // He wants it there, or it has a folder.
    for (const request of ["Save it as /a.txt", "Save a.txt in the root folder", "Save a.txt in /", "Put a.txt at the top of the disk."]) {
      expect(top("/a.txt", request), request).toBeUndefined();
    }
    expect(top("/etc/a.txt", "Save a.txt in my home folder")).toBeUndefined();
    expect(top("~/a.txt", "Save a.txt in my home folder")).toBeUndefined();
  });

  it("is sent there when she leaves out where the desktop is", () => {
    const at = (given: string, request: string, usual: Partial<typeof folders> = folders): string | undefined =>
      savesElsewhere(given, `/home/alex/Documents/Astra-Navi/${given}`, "/home/alex", request, usual);
    expect(at("Desktop/a.txt", "Save a.txt on my desktop")).toContain(`Call this again with "${join(folders.desktop, "a.txt")}"`);
    expect(at("Desktop/a.txt", "Save a.txt on my desktop", {})).toContain(`"${join("/home/alex", "Desktop", "a.txt")}"`);
    expect(savesElsewhere("./Documents/Work/a.txt", "/home/alex/Documents/Astra-Navi/Documents/Work/a.txt", "/home/alex", "Save it")).toContain(
      `"${join("/home/alex", "Documents", "Work", "a.txt")}"`,
    );
    // Her own folder is meant, or it is no folder of his.
    expect(at("Desktop/a.txt", "Save a.txt in the Desktop folder of your own folder")).toBeUndefined();
    expect(at("notes/a.txt", "Save a.txt on my desktop")).toBeUndefined();
    expect(savesElsewhere("Desktop/a.txt", join(folders.desktop, "a.txt"), "/home/alex", "Save a.txt on my desktop", folders)).toBeUndefined();
  });

  it("is not on the desktop when it is in a folder of that name among the documents", () => {
    const calls: TracedCall[] = [{ tool: "write_file", asked: false, input: '{"path":"Desktop/a.txt","content":"tea"}', outcome: "done", result: "Saved /home/alex/Documents/Astra-Navi/Desktop/a.txt (3 characters).", ms: 1 }];
    const of = (said: string) => fileVerdict(said, { request: "Save a.txt on my desktop", receipts: buildToolReceiptsFromCalls(calls), evidence: "tea" })?.is;
    expect(of("Done. a.txt is on your desktop now.")).toBe("different");
    expect(of("Done. a.txt is in your Documents folder.")).not.toBe("different");
    expect(of("Done. a.txt is in the Desktop folder of my own folder.")).not.toBe("different");
  });

  it("does not count the try at the top of the disk as a failure once it is saved", () => {
    const write = (path: string, isSaved: boolean): TracedCall => ({
      tool: "write_file",
      asked: true,
      input: JSON.stringify({ path, content: "tea" }),
      outcome: isSaved ? "done" : "failed",
      result: isSaved ? `Saved ${path} (3 characters).` : `That failed: EACCES: permission denied, open '${path}'`,
      ms: 1,
    });
    const shown = (first: string): string | null => {
      const calls = [write(first, false), write("/home/alex/a.txt", true)];
      const receipts = buildToolReceiptsFromCalls(calls);
      return synthesizeCompletionFromReceipts(receipts, { language: "en" }).text;
    };
    expect(shown("/a.txt")).toBe("What I did: saved /home/alex/a.txt.");
    expect(shown("/srv/a.txt")).toContain("That did not succeed");
  });

  it("is not where she says, also when the same sentence owns up to another thing", () => {
    const calls: TracedCall[] = [{ tool: "write_file", asked: true, input: JSON.stringify({ path: "/home/alex/a.txt", content: "tea" }), outcome: "done", result: "Saved /home/alex/a.txt (3 characters).", ms: 1 }];
    const of = (said: string) => fileVerdict(said, { request: "Save a.txt in my home folder", receipts: buildToolReceiptsFromCalls(calls), evidence: "tea" });
    expect(of("a.txt is in your Documents folder and I can't confirm having emailed it to Bob.")?.is).toBe("different");
    expect(of("a.txt is in your home folder, but I could not email it to Bob.")).toBeUndefined();
    expect(of("I could not save a.txt in your Documents folder.")).toBeUndefined();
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
