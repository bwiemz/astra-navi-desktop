/**
 * Where a new file of hers is made on Windows before it has its name: `openNoFollow` makes it at
 * an unguessable name beside it and gives it its name by a hard link (src/core/noFollowOpen.ts),
 * so that a link put at the name meanwhile makes nothing where it leads. A test that follows a
 * file by the name it was opened at follows it on to the name that link gives it; the link is
 * part of making the file, not a file being put in place.
 */
const MADE_BESIDE_NAME = /(?:^|[\\/])\.astra-new-[0-9a-f]{24}$/;

/** True for the name a new file is made at before its own is given it. */
export function isMadeBeside(path: string): boolean {
  return MADE_BESIDE_NAME.test(path);
}
