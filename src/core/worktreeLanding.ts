import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { GIT_FILES_TIMEOUT_MS, type OwnRepository, type WorktreeGit } from "./worktreeGit.ts";
import {
  gitPath,
  parseAttributes,
  quotedLine,
  type ChangedEntry,
  type GitPath,
} from "./worktreeListing.ts";
import { makeOwnRepository } from "./worktreeOwnRepository.ts";
import type { StartSettings } from "./worktreeSettings.ts";

/**
 * What git makes of a file on its way to the owner's disk, where that is not what he is shown.
 * Attributes decide on it, and a worker can write those: with an encoding of its choice, text that
 * is shown as harmless comes out as a command.
 */

/** All attributes by which git writes something else to the disk than it keeps. */
export const CONVERTING = ["filter", "working-tree-encoding", "ident", "eol", "text", "crlf"] as const;

/** Those that browsers don't know, or by another name, and that keep plain letters as they are. */
const PLAIN_ENCODING =
  /^(?:utf-?(?:8|16|32)(?:le|be)?(?:-bom)?|(?:cp|ibm)-?(?:437|737|775|85[02578]|86[0-35]|869|874|932|936|949|950))$/i;

/**
 * Whether text in an encoding may read as other text. Browsers know none of that kind but one,
 * for this very reason: there, plain letters stand for plain letters, or for nothing at all.
 */
export function isOddEncoding(name: string): boolean {
  if (/^(?:unspecified|unset|set|)$/.test(name) || PLAIN_ENCODING.test(name)) return false;
  try {
    return new TextDecoder(name).encoding === "iso-2022-jp";
  } catch {
    return true;
  }
}

export interface ShownFile extends ChangedEntry {
  /** Its `working-tree-encoding`. */
  encoding: string;
  /** The number of what the owner is shown; of what git keeps, where that is Git LFS's. */
  shown: string;
  /** Whether a filter fills it in: one of those in the settings, or one that can't be run here. */
  filledIn: "no" | "here" | "elsewhere";
}

/**
 * Those of the changed files of which git writes something else to the disk than is shown. Line
 * ends and the like count only as far as attributes among the changes have a say in them: the rest
 * is how the owner has his files. Of a filter and an odd encoding he is told in any case.
 */
export async function convertedFiles(
  git: WorktreeGit,
  from: {
    dir: string;
    /** An index with all that is changed, and where its objects are. */
    index: string;
    objects: string;
    settings: StartSettings;
    withoutFilters: ReadonlySet<string>;
  },
  entries: readonly ChangedEntry[],
  files: readonly ShownFile[],
): Promise<GitPath[]> {
  const rules = entries.filter(({ path }) => /(?:^|\/)\.gitattributes$/.test(path));
  const out = files.filter((file) => file.filledIn === "elsewhere").map(({ path }) => path);
  const ofUse = files.filter((file) => file.filledIn !== "elsewhere");
  const isTold = (file: ShownFile): boolean =>
    file.filledIn === "here" || isOddEncoding(file.encoding);
  if (rules.length === 0 && !ofUse.some(isTold)) return out;
  const dir = await mkdtemp(join(from.dir, "landing-"));
  const workTree = join(dir, "none");
  await mkdir(workTree);
  const own = await makeOwnRepository(join(dir, "git"), {
    objects: from.objects,
    settings: from.settings,
    withoutFilters: from.withoutFilters,
    workTree,
    index: from.index,
  });
  const before = join(dir, "index");
  await copyFile(from.index, before);
  const atStart: OwnRepository = { ...own, env: { ...own.env, GIT_INDEX_FILE: before } };
  if (rules.length > 0) {
    await git.inOwn(atStart, ["update-index", "-z", "--index-info"], {
      input: rules
        .map(({ path, status, oldMode, oldObject }) =>
          status === "A" ? `0 ${oldObject}\t${path}\0` : `${oldMode} ${oldObject}\t${path}\0`,
        )
        .join(""),
      bytes: true,
    });
  }

  const attributes = async (where: OwnRepository): Promise<string[][]> => {
    const { stdout } = await git.inOwn(
      where,
      ["check-attr", "--cached", "-z", "--stdin", ...CONVERTING],
      { input: ofUse.map(({ path }) => `${path}\0`).join(""), bytes: true },
    );
    return parseAttributes(stdout, CONVERTING.length);
  };
  const [now, then] = await Promise.all([attributes(own), attributes(atStart)]);
  const asked = ofUse.filter(
    (file, i) => isTold(file) || now[i]?.join("\0") !== then[i]?.join("\0"),
  );

  /** The number of each file as git writes it; null when git can't. */
  const written = async (
    where: OwnRepository,
    some: ReadonlyArray<{ path: GitPath }>,
  ): Promise<Array<string | null>> => {
    const place = await mkdtemp(join(dir, "files-"));
    const paths = some.map(({ path }) => path);
    try {
      await git.inOwn(where, ["checkout-index", "-z", "--stdin", `--prefix=${place}/`], {
        input: paths.map((path) => `${path}\0`).join(""),
        bytes: true,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      });
      const { stdout } = await git.inOwn(where, ["hash-object", "--no-filters", "--stdin-paths"], {
        input: paths.map((path) => quotedLine(`${gitPath(place)}/${path}`)).join(""),
        bytes: true,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      });
      return stdout.trim().split(/\r?\n/);
    } catch {
      return some.map(() => null);
    }
  };
  if (asked.length === 0) return out;
  const lands = await written(own, asked);
  const other = asked
    .map((file, i) => ({ ...file, lands: lands[i] ?? null }))
    .filter((file) => file.lands !== file.shown);
  if (other.length === 0) return out;
  const landedBefore = await written(atStart, other);
  for (const [i, file] of other.entries()) {
    if (isTold(file) || file.lands === null || file.lands !== landedBefore[i]) out.push(file.path);
  }
  return out;
}
