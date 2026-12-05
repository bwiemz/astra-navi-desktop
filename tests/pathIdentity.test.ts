import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalNameSync, isSameOrInsideName, type PathHost } from "../src/core/pathIdentity.ts";
import { isBroadPath, isInside, isPrivatePath, isSamePath } from "../src/core/riskRules.ts";

// The rules compare paths, and one place can have several names. These run the real
// comparisons against a stand-in Windows or macOS, so the names only those systems have
// (a short name such as RUNNER~1, a drive letter in either case, upper for lower case) are
// tried on any machine. The stand-in knows the folders that exist and nothing else.

function missing(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), {
    code: "ENOENT",
  });
}

/**
 * A Windows disk. `folders` exist, spelled as the disk keeps them. `shortNames` are the
 * second names Windows gives long ones: every call accepts them, as it does either case,
 * and only `realpathNativeSync` gives the long name back.
 */
function windowsHost(
  folders: readonly string[],
  shortNames: Readonly<Record<string, string>> = {},
  options: { cannotName?: boolean } = {},
): PathHost {
  const short = new Map(
    Object.entries(shortNames).map(([from, to]) => [from.toLowerCase(), to] as const),
  );
  const kept = new Map<string, string>();
  for (const folder of folders) {
    const parts = folder.split("\\");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const name = parts.slice(0, depth).join("\\");
      kept.set(name.toLowerCase(), name);
    }
  }
  const find = (path: string): string => {
    const asked = path
      .replace(/\//g, "\\")
      .replace(/\\+$/, "")
      .split("\\")
      .map((part) => short.get(part.toLowerCase()) ?? part)
      .join("\\");
    const found = kept.get(asked.toLowerCase());
    if (found === undefined) throw missing(path);
    return found.length === 2 ? `${found}\\` : found;
  };
  return {
    platform: "win32",
    path: win32,
    isSymlinkSync: (path) => {
      find(path);
      return false;
    },
    readlinkSync: (path) => {
      throw missing(path);
    },
    realpathNativeSync: (path) => {
      if (options.cannotName) throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
      return find(path);
    },
    identitySync: (path) => {
      try {
        const found = find(path);
        return { device: found.slice(0, 2), file: found };
      } catch {
        return null;
      }
    },
  };
}

/**
 * A macOS disk. `foldsCase` is the ordinary kind, where `Notes` and `notes` are one name.
 * `realpathNativeSync` gives back what it was asked, so that the answer has to come from
 * looking at the disk and not from the system tidying the spelling.
 */
function macHost(
  folders: readonly string[],
  options: { foldsCase: boolean; otherDisks?: readonly string[] },
): PathHost {
  const kept = new Map<string, string>();
  for (const folder of ["/", ...folders]) {
    const parts = folder.split("/").filter(Boolean);
    for (let depth = 0; depth <= parts.length; depth += 1) {
      const name = `/${parts.slice(0, depth).join("/")}`;
      kept.set(options.foldsCase ? name.toLowerCase() : name, name);
    }
  }
  const find = (path: string): string => {
    const asked = path.replace(/\/+$/, "") || "/";
    const found = kept.get(options.foldsCase ? asked.toLowerCase() : asked);
    if (found === undefined) throw missing(path);
    return found;
  };
  const diskOf = (found: string): string =>
    [...(options.otherDisks ?? [])]
      .sort((a, b) => b.length - a.length)
      .find((disk) => found === disk || found.startsWith(`${disk}/`)) ?? "/";
  return {
    platform: "darwin",
    path: posix,
    isSymlinkSync: (path) => {
      find(path);
      return false;
    },
    readlinkSync: (path) => {
      throw missing(path);
    },
    realpathNativeSync: (path) => {
      find(path);
      return path;
    },
    identitySync: (path) => {
      try {
        const found = find(path);
        return { device: diskOf(found), file: found };
      } catch {
        return null;
      }
    },
  };
}

const LONG = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\aichan-perm-1";
const SHORT = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\aichan-perm-1";
const windows = windowsHost(
  [`${LONG}\\home\\Documents\\AI-chan`, `${LONG}\\home\\Documents\\AI-chan-evil`],
  { "RUNNER~1": "runneradmin" },
);
const longWorkspace = `${LONG}\\home\\Documents\\AI-chan`;
const shortWorkspace = `${SHORT}\\home\\Documents\\AI-chan`;

describe("a Windows short name and its long name are one place", () => {
  it("names a path that exists and one that does not yet the same way", () => {
    expect(canonicalNameSync(shortWorkspace.replace(/\\/g, "/"), windows)).toBe(
      "C:/Users/runneradmin/AppData/Local/Temp/aichan-perm-1/home/Documents/AI-chan",
    );
    // Not there yet: the folder it will be in is still named as the system names it.
    expect(canonicalNameSync(`${shortWorkspace}\\sub\\notes.md`.replace(/\\/g, "/"), windows)).toBe(
      "C:/Users/runneradmin/AppData/Local/Temp/aichan-perm-1/home/Documents/AI-chan/sub/notes.md",
    );
  });

  it("finds a new file inside her folder whichever name each side was given under", () => {
    // What CI showed: os.tmpdir() gave the short name, realpath gave the long one.
    expect(isInside(`${shortWorkspace}\\notes.md`, longWorkspace, windows)).toBe(true);
    expect(isInside(`${longWorkspace}\\notes.md`, shortWorkspace, windows)).toBe(true);
    expect(isInside(`${shortWorkspace}\\sub\\draft.md`, shortWorkspace, windows)).toBe(true);
    expect(isInside(shortWorkspace, longWorkspace, windows)).toBe(true);
    expect(isSamePath(shortWorkspace, longWorkspace, windows)).toBe(true);
  });

  it("takes either case, either slash and either case of the drive letter", () => {
    const typed = "c:/users/RUNNERADMIN/appdata/local/temp/AICHAN-PERM-1/home/documents/ai-CHAN";
    expect(isInside(`${typed}/New Folder/notes.md`, longWorkspace, windows)).toBe(true);
    expect(isSamePath(typed, shortWorkspace, windows)).toBe(true);
    expect(isSamePath("c:\\", "C:/", windows)).toBe(true);
    expect(isInside("c:\\Users", "C:\\", windows)).toBe(true);
  });

  it("still tells a look-alike folder from hers", () => {
    expect(isInside(`${shortWorkspace}-evil\\x.md`, longWorkspace, windows)).toBe(false);
    expect(isInside(`${LONG}\\home\\Documents\\x.md`, shortWorkspace, windows)).toBe(false);
    // A short name the disk does not have is not the same folder.
    expect(isInside(shortWorkspace.replace("RUNNER~1", "RUNNER~2"), longWorkspace, windows)).toBe(
      false,
    );
    expect(isSamePath(longWorkspace, `${LONG}\\home\\Documents`, windows)).toBe(false);
  });

  it("lets nothing through on a letter only this language calls the same", () => {
    // The Kelvin sign: JavaScript lower-cases it to `k`, and NTFS keeps it as a name of
    // its own. A folder spelled with it beside hers is not hers.
    const hers = `${longWorkspace}\\work`;
    const kelvin = `${longWorkspace}\\worK`;
    expect("worK".toLowerCase()).toBe("work");
    expect(isInside(`${kelvin}\\notes.md`, hers, windows)).toBe(false);
    expect(isSamePath(kelvin, hers, windows)).toBe(false);
    // Nor on the case of a letter outside A-Z, whose table is the disk's, not ours.
    expect(isInside(`${longWorkspace}\\Été\\x.md`, `${longWorkspace}\\été`, windows)).toBe(false);
    expect(isInside(`${longWorkspace}\\WORK\\notes.md`, hers, windows)).toBe(true);
    // A rule that refuses errs the other way and takes them all for the private folder.
    const context = { workspace: longWorkspace, privateDirs: [`${longWorkspace}\\work`] };
    expect(isPrivatePath(`${kelvin}\\keys.json`, context, windows)).toBe(true);
  });

  it("keeps a private folder private under its other name", () => {
    // What CI showed: the private folder was listed by its short name and did not exist
    // yet, the file was resolved to the long name, and the write went through unasked.
    const context = { workspace: shortWorkspace, privateDirs: [`${shortWorkspace}\\private`] };
    expect(isPrivatePath(`${longWorkspace}\\private\\settings.json`, context, windows)).toBe(true);
    expect(isPrivatePath(`${shortWorkspace}\\PRIVATE\\settings.json`, context, windows)).toBe(true);
    expect(isPrivatePath(`${longWorkspace}\\public\\settings.json`, context, windows)).toBe(false);
    const listedLong = { workspace: longWorkspace, privateDirs: [`${longWorkspace}\\private`] };
    expect(isPrivatePath(`${shortWorkspace}\\private\\a\\b.json`, listedLong, windows)).toBe(true);
  });

  it("knows the home folder as too broad under its other name", () => {
    // What CI showed: the target was resolved to the long name, the home folder was not.
    expect(isBroadPath(`${LONG}\\home`, `${SHORT}\\home`, windows)).toBe(true);
    expect(isBroadPath(`${SHORT}\\home`, `${LONG}\\home`, windows)).toBe(true);
    expect(isBroadPath(LONG, `${SHORT}\\home`, windows)).toBe(true);
    expect(isBroadPath("c:\\", `${SHORT}\\home`, windows)).toBe(true);
    expect(isBroadPath(longWorkspace, `${SHORT}\\home`, windows)).toBe(false);
  });

  it("asks, and still refuses, when the system cannot name a folder at all", () => {
    const mute = windowsHost([longWorkspace], { "RUNNER~1": "runneradmin" }, { cannotName: true });
    // Nothing says the two names are one place, so it is not let through as her folder.
    expect(isInside(`${shortWorkspace}\\notes.md`, longWorkspace, mute)).toBe(false);
    // Under one name it is still her folder, and a private folder is still private.
    expect(isInside(`${longWorkspace}\\notes.md`, longWorkspace, mute)).toBe(true);
    const context = { workspace: longWorkspace, privateDirs: [`${longWorkspace}\\private`] };
    expect(isPrivatePath(`${longWorkspace}\\Private\\x`, context, mute)).toBe(true);
  });
});

describe("upper and lower case on macOS", () => {
  const workspace = "/Users/sam/Documents/AI-chan";

  it("is one name on an ordinary disk", () => {
    const disk = macHost([workspace], { foldsCase: true });
    expect(isInside("/users/SAM/documents/ai-chan/notes.md", workspace, disk)).toBe(true);
    expect(isSamePath("/USERS/sam/Documents/AI-CHAN", workspace, disk)).toBe(true);
    expect(isInside("/Users/sam/Documents/AI-chan-evil/x", workspace, disk)).toBe(false);
    const context = { workspace, privateDirs: [`${workspace}/private`] };
    expect(isPrivatePath(`${workspace}/PRIVATE/keys.json`, context, disk)).toBe(true);
    expect(isBroadPath("/users/SAM", "/Users/sam", disk)).toBe(true);
  });

  it("is two names on a disk that tells case apart, so the other spelling is not her folder", () => {
    const disk = macHost([workspace, "/Users/sam/Documents/ai-chan"], { foldsCase: false });
    expect(isInside("/Users/sam/Documents/ai-chan/notes.md", workspace, disk)).toBe(false);
    expect(isInside(`${workspace}/notes.md`, workspace, disk)).toBe(true);
    // A rule that refuses errs the other way: a folder that only looks private is asked about.
    const context = { workspace, privateDirs: [`${workspace}/private`] };
    expect(isPrivatePath(`${workspace}/PRIVATE/keys.json`, context, disk)).toBe(true);
  });

  it("does not take a disk's word for the disk attached inside it", () => {
    // The folder's own name is kept by the disk above, which folds case; what is inside
    // is on another disk that may not. Unknown counts as two names.
    const attached = "/Volumes/Work";
    const disk = macHost([`${attached}/AI-chan`], { foldsCase: true, otherDisks: [attached] });
    expect(isSameOrInsideName("/Volumes/Work/new/x", "/Volumes/Work/NEW", disk)).toBe(false);
    expect(isSameOrInsideName("/Volumes/Work/new/x", "/Volumes/Work/new", disk)).toBe(true);
    // One level down the folder and the disk above it are the same disk, so it can be told.
    expect(isSameOrInsideName("/Volumes/Work/ai-chan/x", "/Volumes/Work/AI-chan", disk)).toBe(true);
  });

  it("treats the two ways of writing an accented letter as one name", () => {
    const composed = "/Users/sam/Documents/caf\u00e9";
    const disk = macHost([composed], { foldsCase: true });
    expect(isInside("/Users/sam/Documents/cafe\u0301/menu.md", composed, disk)).toBe(true);
  });
});

describe("on a system where case always counts", () => {
  const linux: PathHost = {
    ...macHost(["/home/sam/AI-chan"], { foldsCase: false }),
    platform: "linux",
  };

  it("keeps two spellings as two places for every rule", () => {
    expect(isInside("/home/sam/ai-chan/x", "/home/sam/AI-chan", linux)).toBe(false);
    expect(isInside("/home/sam/AI-chan/x", "/home/sam/AI-chan/", linux)).toBe(true);
    const context = { workspace: "/home/sam/AI-chan", privateDirs: ["/home/sam/AI-chan/private"] };
    expect(isPrivatePath("/home/sam/AI-chan/Private/x", context, linux)).toBe(false);
    expect(isPrivatePath("/home/sam/AI-chan/private/x", context, linux)).toBe(true);
  });
});
