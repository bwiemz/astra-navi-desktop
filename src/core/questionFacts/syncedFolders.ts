import type { Deed } from "./commandReading.ts";
import { isWithin, type DiskLook, type SeenPick } from "./diskLook.ts";
import type { DiskHost } from "./ownDisk.ts";

/** Whether what is done to files stays on this PC, or a program copies it to other computers. */

export type Carried =
  /** Nothing takes it away, for certain. */
  | { by: "nobody" }
  /** By the program of this service, which is one of the words below and never a folder's name. */
  | { by: "service"; service: string }
  /** By nobody that is known; any folder may be one that some program copies, whatever its name. */
  | { by: "maybe" }
  | { by: "unknown" };

/** Who carries away what `deeds` do to files, the worst of them all. */
export function carriedBy(deeds: readonly Deed[], look: DiskLook): Carried {
  const { host } = look;
  const all = deeds.flatMap((deed) =>
    deed.picks.map((pick): Carried => {
      const seen = look.picks.get(pick);
      if (!seen?.at) return { by: "unknown" };
      const { real, disk } = seen.at;
      const names = [pick.path, real].map((path) => folderOf(path, seen, host));
      if (deed.kind === "look") {
        // To read there can fetch a file, or tell the service that it was read.
        const quiet = disk.own && !names.some((name) => maybeSynced(name, look.home, host));
        return { by: quiet ? "nobody" : "unknown" };
      }
      const service = disk.service ?? serviceIn(names, host);
      if (service !== null && (disk.own || disk.service !== null))
        return { by: "service", service };
      if (!disk.own || (deed.kind === "write" && !onlyThis(deed, seen))) return { by: "unknown" };
      if (names.some((name) => maybeSynced(name, look.home, host))) return { by: "maybe" };
      // What is taken away takes nothing along. What is new in a folder is carried on wherever a
      // program copies that folder, whatever its name; only her own is made for her alone.
      const hers = isHersAlone(look, real, host);
      return { by: deed.kind !== "write" || hers ? "nobody" : "maybe" };
    }),
  );
  const worst = (["unknown", "service", "maybe"] as const).flatMap(
    (by) => all.find((one) => one.by === by) ?? [],
  );
  return worst[0] ?? { by: "nobody" };
}

/** Whether `path` is in her own folder, and that one in none of the user's (as in Documents). */
function isHersAlone({ workspace, home }: DiskLook, path: string, { path: way }: DiskHost): boolean {
  if (workspace === null || !isWithin(workspace, path, way)) return false;
  const above = way.dirname(workspace);
  // Right in his home folder, or somewhere else entirely.
  return isWithin(home, above, way) ? isWithin(above, home, way) : !isWithin(workspace, home, way);
}

/** The folder whose name counts: a file named after a service is not in its folder. */
function folderOf(path: string, seen: SeenPick, host: DiskHost): string {
  const isFile = seen.kind === "missing" || (seen.kind === "file" && !seen.itself);
  return isFile ? host.path.dirname(path) : path;
}

/**
 * Whether a write changes this one thing and nothing else: a file under a second name changes
 * there too, and what a folder holds was not looked at (a link in it may lead to another PC).
 */
function onlyThis({ itself, program }: Deed, seen: SeenPick): boolean {
  switch (seen.kind) {
    case "missing":
      return true;
    case "file":
      return !seen.shared || seen.itself;
    case "folder":
      return itself === true || program === "touch";
    default:
      return false;
  }
}

/**
 * The names that a service's own program gives its folder, letter for letter. A name that is a
 * word of its own ("Box") or only holds one of these ("dropbox-notes") is no proof.
 */
const SERVICES: readonly (readonly [RegExp, string])[] = [
  [/^OneDrive(?: ?- ?.+)?$/, "OneDrive"],
  [/^(?:.+ )?Dropbox(?: \(.+\))?$/, "Dropbox"],
  [/^(?:Google ?Drive(?:-.+)?|My Drive)$/, "Google Drive"],
  [/^(?:iCloud ?Drive|iCloud Photos|Mobile Documents)$/, "iCloud"],
  [/^Nextcloud\d*$/, "Nextcloud"],
  [/^ownCloud(?: - .+)?$/, "ownCloud"],
  [/^pCloud ?Drive$/, "pCloud"],
  [/^Proton ?Drive(?:-.+)?$/, "Proton Drive"],
  [/^MEGA(?:sync)?$/, "MEGA"],
  [/^Box(?: Sync|-Box)$/, "Box"],
  [/^Yandex\.?Disk$/, "Yandex Disk"],
  [/^(?:Seafile|SeaDrive)$/, "Seafile"],
  [/^Tresorit$/, "Tresorit"],
  [/^Koofr$/, "Koofr"],
];

/** Where OneDrive's own program says its folders are; they can lie anywhere and have any name. */
const ONEDRIVE_FOLDERS = ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"];

/** The service that copies what is in one of `folders`; null when nothing says so. */
function serviceIn(folders: readonly string[], host: DiskHost): string | null {
  const windows = host.platform === "win32";
  const inOneDrive = (own = ""): boolean =>
    host.path.isAbsolute(own) &&
    host.path.dirname(own) !== own &&
    folders.some((folder) => isWithin(own, folder, host.path));
  if (windows && ONEDRIVE_FOLDERS.some((name) => inOneDrive(host.env[name]))) return "OneDrive";
  const names = folders.flatMap((folder) => folder.split(windows ? /[\\/]/ : "/"));
  return SERVICES.find(([own]) => names.some((name) => own.test(name)))?.[1] ?? null;
}

/** Folder names that the programs which copy a folder to other computers use by default. */
const SYNCED_FOLDER =
  /(?:^|\/)(?:[^/]*(?:cloud|dropbox|onedrive|google ?drive|seafile|tresorit|nutstore|koofr|syncthing)[^/]*|[^/]*drive|(?:[^/]*[ ._-])?(?:in|bt|mega)?sync(?:[ ._-][^/]*)?|mobile documents|mega|box)(?:\/|$)/i;

/**
 * Whether something about `path` speaks for a program that copies it to other computers, though
 * not for certain. iCloud on a Mac, and Google Drive there and on Windows, offer to take the
 * desktop and the documents along, which then lie where they did and are named as they were.
 */
function maybeSynced(path: string, home: string, host: DiskHost): boolean {
  if (SYNCED_FOLDER.test(path.replace(/\\/g, "/"))) return true;
  if (host.platform === "linux") return false;
  return ["Desktop", "Documents"].some((name) =>
    isWithin(host.path.join(home, name).toLowerCase(), path.toLowerCase(), host.path),
  );
}
