import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readSmallFile, type GitSetting } from "./gitRepoSafety.ts";
import type { OwnRepository } from "./worktreeGit.ts";
import { filterOf, withoutVainFilters, type StartSettings } from "./worktreeSettings.ts";

/**
 * Git folders of our own. Whoever may write in the project's repository decides what git does
 * there; in one of these it goes by nothing but what is put into it here.
 */

/** Settings as a git config file. A section may come more than once. */
function configText(settings: readonly GitSetting[]): string {
  const quoted = (text: string): string =>
    `"${text.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
  return settings
    .map(({ key, value }) => {
      const first = key.indexOf(".");
      const last = key.lastIndexOf(".");
      const subsection = first === last ? "" : ` ${quoted(key.slice(first + 1, last))}`;
      const given = value === null ? "" : ` = ${quoted(value)}`;
      return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)}${given}\n`;
    })
    .join("");
}

/** Which of its files a folder has, where the owner has only some of them on disk. */
export interface SparseCheckout {
  readonly on: boolean;
  readonly cone: boolean;
  readonly patterns: string | null;
}

/** As the owner's settings have it, with the list of files in `patternsFile`. */
export async function sparseCheckoutOf(
  settings: readonly GitSetting[],
  patternsFile: string,
): Promise<SparseCheckout> {
  const isOn = (key: string, otherwise: boolean): boolean => {
    const setting = settings.findLast((one) => one.key === key);
    return setting ? /^(?:true|yes|on|1)$/i.test(setting.value ?? "true") : otherwise;
  };
  const patterns = await readSmallFile(patternsFile, 1 << 24).catch(() => null);
  return {
    on: isOn("core.sparsecheckout", false),
    cone: isOn("core.sparsecheckoutcone", true),
    patterns: patterns?.toString("utf8") ?? null,
  };
}

export interface OwnRepositoryOptions {
  /** The folder new objects go to. */
  objects: string;
  head?: string;
  /** Without them git shows and compares content as it is, whatever attributes say. */
  settings?: StartSettings;
  /** Filters among `settings` that must not run here. */
  withoutFilters?: ReadonlySet<string> | "all";
  workTree?: string;
  index?: string;
  /** Set where git writes files, or is to go by the marks in the index of a folder of his. */
  sparse?: SparseCheckout;
  /** Files changed unless all that the system notes of them is as it was, whatever settings say. */
  trustsNoDates?: boolean;
  /** Commands start in the work tree, for those that take names of files from there. */
  inWorkTree?: boolean;
  /** What is stored is thrown away again: packing it tightly would only cost time. */
  throwaway?: boolean;
  /** The repository whose history is walked: where it ends in a shallow clone is noted there. */
  shallowAs?: string;
}

/** Makes a git folder of our own that only borrows a repository's objects. */
export async function makeOwnRepository(
  dir: string,
  options: OwnRepositoryOptions,
): Promise<OwnRepository> {
  const { settings, withoutFilters } = options;
  await mkdir(join(dir, "refs"), { recursive: true });
  await mkdir(join(dir, "info"), { recursive: true });
  const isLeftOut = (key: string): boolean => {
    const filter = filterOf(key);
    return filter !== null && (withoutFilters === "all" || withoutFilters?.has(filter) === true);
  };
  const ours: Record<string, string> = {
    "core.repositoryformatversion": "0",
    "core.bare": "false",
    // Makes git look past "skip" marks on files that are there after all.
    "core.sparseCheckout": String(options.sparse?.on ?? true),
    "core.sparseCheckoutCone": String(options.sparse?.cone ?? false),
    "core.splitIndex": "false",
    "core.untrackedCache": "false",
    "core.attributesFile": join(dir, "user-attributes"),
    ...(options.throwaway
      ? {
          "core.compression": "0",
          "core.looseCompression": "0",
          "pack.compression": "0",
          // Files past this are not read into memory, and git then calls them binary unread.
          "core.bigFileThreshold": "32m",
          "lfs.storage": join(dir, "lfs"),
        }
      : {}),
    ...(options.trustsNoDates ? { "core.trustctime": "true", "core.checkStat": "default" } : {}),
  };
  const shallow = options.shallowAs
    ? await readSmallFile(join(options.shallowAs, "shallow"), 1 << 24).catch(() => null)
    : null;
  const config = [
    ...withoutVainFilters((settings?.config ?? []).filter(({ key }) => !isLeftOut(key))),
    ...Object.entries(ours).map(([key, value]) => ({ key, value })),
  ];
  await Promise.all([
    writeFile(join(dir, "HEAD"), options.head ? `${options.head}\n` : "ref: refs/heads/none\n"),
    writeFile(join(dir, "config"), configText(config)),
    writeFile(join(dir, "info", "attributes"), settings?.attributes ?? ""),
    writeFile(join(dir, "user-attributes"), settings?.userAttributes ?? ""),
    writeFile(join(dir, "info", "exclude"), settings?.exclude ?? ""),
    ...(typeof options.sparse?.patterns === "string"
      ? [writeFile(join(dir, "info", "sparse-checkout"), options.sparse.patterns)]
      : []),
    ...(shallow ? [writeFile(join(dir, "shallow"), shallow)] : []),
  ]);
  return {
    dir,
    ...(options.inWorkTree && options.workTree ? { cwd: options.workTree } : {}),
    env: {
      GIT_DIR: dir,
      GIT_OBJECT_DIRECTORY: options.objects,
      // There is no such file, so the owner's account has no say either.
      GIT_CONFIG_GLOBAL: join(dir, "no-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      ...(settings ? {} : { GIT_ATTR_NOSYSTEM: "1" }),
      ...(options.workTree ? { GIT_WORK_TREE: options.workTree } : {}),
      ...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
    },
  };
}

/** Makes a folder for new objects that also has every object of `lender`. */
export async function makeObjectStore(store: string, lender: string): Promise<string> {
  await mkdir(join(store, "info"), { recursive: true });
  const line = process.platform === "win32" ? lender.replaceAll("\\", "/") : lender;
  await writeFile(join(store, "info", "alternates"), `${line}\n`);
  return store;
}

/** The name of a folder that holds what a look at a copy needs for a moment. */
export const VIEW_DIR_PREFIX = ".view-";

/** Runs `use` with a folder of its own on the copies' disk, removed again afterwards. */
export async function withViewDir<T>(
  worktreePath: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(dirname(worktreePath), VIEW_DIR_PREFIX));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
