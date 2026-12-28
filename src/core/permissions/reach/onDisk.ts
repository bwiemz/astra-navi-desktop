import { lstatSync, statSync } from "node:fs";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import { MAX_PATH_LENGTH } from "./operands.ts";

/** What is at a path. */
export type OnDisk =
  | "folder"
  | "file"
  | "nothing"
  /** It is on another machine, or in a folder she may not look into. */
  | "unknown";

/** Errors that say there is nothing any program could open by that name. */
const NOTHING_THERE: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "ERR_INVALID_ARG_VALUE",
]);

/**
 * What is at `path`, a link itself being a file unless `followsLinks`. It never throws: a command
 * may name anything, also what this account may not look at.
 */
export function lookUp(path: string, followsLinks = true): OnDisk {
  if (path.length > MAX_PATH_LENGTH) return "nothing";
  if (nameOnAnotherMachineSync(path) !== null) return "unknown";
  try {
    const found = (followsLinks ? statSync : lstatSync)(path, { throwIfNoEntry: false });
    if (!found) return "nothing";
    return found.isDirectory() ? "folder" : "file";
  } catch (error) {
    return NOTHING_THERE.has((error as NodeJS.ErrnoException).code) ? "nothing" : "unknown";
  }
}
