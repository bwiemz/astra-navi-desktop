import { constants as fsConstants } from "node:fs";
import { mkdir, readFile, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { renameReplacing, tempPathBeside } from "./durableFile.ts";
import {
  HUB_MODEL_PINS,
  SMART_TURN_V3_PIN,
  type HubPinnedFile,
  type HubPinnedRepo,
} from "./hubModelPins.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import {
  bytesMatchPin,
  fileMatchesPin,
  PinnedDigestMismatchError,
  type PinnedDigest,
} from "./pinnedDigest.ts";

/**
 * The speech, voice, embedding and picture models run through transformers.js
 * (`@huggingface/transformers`), which would otherwise download whatever a repository's `main`
 * branch holds the first time a model is used, and load it unchecked.
 *
 * Instead, every file of those models is pinned (`hubModelPins.ts`: a commit of the
 * publisher's repository and the digest Hugging Face lists for each file there), and
 * transformers.js is set up so that it never fetches anything itself: it asks this cache, which
 * downloads a file from the pinned commit, and hands it over only after its bytes, read into
 * memory, match the pinned digest. A file in the cache folder that does not match (one
 * downloaded from `main` before, or altered) is deleted and fetched again from the pinned
 * commit; a download that does not match is deleted and the load fails with the reason. A
 * file the pins do not list is never fetched.
 */

/** The part of transformers.js's `env` this sets. */
export interface TransformersEnvLike {
  cacheDir: string | null;
  useFSCache: boolean;
  useBrowserCache: boolean;
  useCustomCache: boolean;
  customCache: unknown;
  allowRemoteModels: boolean;
  allowLocalModels: boolean;
  localModelPath: string;
  remoteHost: string;
  remotePathTemplate: string;
}

export interface VerifiedHubOptions {
  /** The model repositories this load reads, e.g. `onnx-community/whisper-small`. */
  repos: readonly string[];
  /** Where downloaded files are kept, as `<cacheDir>/<repo>/<file>` (transformers.js's layout). */
  cacheDir: string;
  fetchImpl?: typeof fetch;
  /** The repository pins to use; the built-in ones by default (tests pass their own). */
  pins?: Readonly<Record<string, HubPinnedRepo>>;
  /**
   * False when the user has not allowed these repositories to be downloaded: pinned files
   * already on disk are still read and checked, but a missing or mismatched one is never
   * fetched (the load fails instead). True by default. A load that reads several
   * repositories may answer for each by name; one it leaves out is not downloaded.
   */
  mayDownload?: boolean | Readonly<Record<string, boolean>>;
}

/** Whether `repo` may be downloaded, by a load's `mayDownload`. */
function mayDownloadRepo(mayDownload: VerifiedHubOptions["mayDownload"], repo: string): boolean {
  if (mayDownload === undefined || typeof mayDownload === "boolean") return mayDownload !== false;
  return Object.hasOwn(mayDownload, repo) && mayDownload[repo] === true;
}

const DEFAULT_REMOTE_HOST = "https://huggingface.co/";
/** A download's file: made new, never at a link. */
const NEW_PART = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
const REMOTE_PATH_TEMPLATE = "{model}/resolve/{revision}/";

interface Failure {
  seq: number;
  /** The repository the failed request was for. */
  repo: string;
  error: Error;
}

/** The cache transformers.js consults (`env.customCache`): pinned files only, checked in memory. */
class VerifiedHubCache {
  private readonly dirByRepo = new Map<string, string>();
  private readonly pinsByRepo = new Map<string, HubPinnedRepo>();
  /** Repositories the user has not allowed to be downloaded, as of their latest load. */
  private readonly noDownload = new Set<string>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly failures: Failure[] = [];
  private seq = 0;
  fetchImpl: typeof fetch = fetch;
  /** Off while model downloads are switched off (`env.allowRemoteModels` set to false). */
  downloadSwitch: DownloadSwitch = { allowed: true };
  private readonly env: TransformersEnvLike;

  constructor(env: TransformersEnvLike) {
    this.env = env;
  }

  register(repo: string, pin: HubPinnedRepo, cacheDir: string, mayDownload = true): void {
    this.dirByRepo.set(repo, resolve(cacheDir));
    this.pinsByRepo.set(repo, pin);
    if (mayDownload) this.noDownload.delete(repo);
    else this.noDownload.add(repo);
  }

  mark(): number {
    return this.seq;
  }

  /**
   * Why requests for these repositories failed since `mark`. One cache serves every model, so
   * a request left over from another model's failed load can fail in the meantime; that is
   * not this load's reason.
   */
  failuresSince(mark: number, repos: readonly string[]): Error[] {
    return this.failures
      .filter((f) => f.seq > mark && repos.includes(f.repo))
      .map((f) => f.error);
  }

  private fail(repo: string, error: Error): undefined {
    this.seq += 1;
    this.failures.push({ seq: this.seq, repo, error });
    if (this.failures.length > 32) this.failures.shift();
    return undefined;
  }

  /** `<host><repo>/resolve/<revision>/<file>` → repo and file, or null for any other key. */
  private parseKey(key: unknown): { repo: string; file: string } | null {
    if (typeof key !== "string") return null;
    const host = this.env.remoteHost || DEFAULT_REMOTE_HOST;
    if (!key.startsWith(host)) return null;
    const match = /^([^/]+\/[^/]+)\/resolve\/[^/]+\/(.+)$/.exec(key.slice(host.length));
    if (!match?.[1] || !match[2]) return null;
    const file = match[2];
    const parts = file.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..") || file.includes("\\")) {
      return null;
    }
    return { repo: match[1], file };
  }

  async match(key: unknown): Promise<Response | undefined> {
    const parsed = this.parseKey(key);
    if (!parsed) return undefined;
    const { repo, file } = parsed;
    const repoPin = this.pinsByRepo.get(repo);
    const dir = this.dirByRepo.get(repo);
    if (!repoPin || !dir) {
      return this.fail(
        repo,
        new Error(`${repo} has no pinned revision; ${file} was not downloaded.`),
      );
    }
    const pin = Object.hasOwn(repoPin.files, file) ? repoPin.files[file] : undefined;
    if (!pin) {
      // Not in the pinned commit (an optional file the library probes for, or one it should
      // not need): never fetched. transformers.js treats a missing optional file as absent.
      return this.fail(
        repo,
        new Error(`${repo}/${file} is not a file of the pinned commit ${repoPin.revision}.`),
      );
    }
    const path = join(dir, ...repo.split("/"), ...file.split("/"));
    if (!path.startsWith(`${dir}${sep}`)) return undefined;
    try {
      const bytes = await this.verifiedBytes(repo, repoPin.revision, file, path, pin);
      // `readFile` returns a buffer over a plain (not shared) ArrayBuffer.
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: { "content-length": String(bytes.byteLength) },
      });
    } catch (error) {
      return this.fail(repo, error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Makes sure one pinned file is in the cache folder and matches its pin, downloading it
   * when it is missing or does not match. The file is checked as it is read from disk, not
   * held in memory: this is for fetching a model ahead of its first use.
   */
  async ensureFile(repo: string, file: string): Promise<void> {
    const repoPin = this.pinsByRepo.get(repo);
    const dir = this.dirByRepo.get(repo);
    if (!repoPin || !dir) throw new Error(`${repo} has no pinned revision; it was not downloaded.`);
    const pin = Object.hasOwn(repoPin.files, file) ? repoPin.files[file] : undefined;
    if (!pin) {
      throw new Error(`${repo}/${file} is not a file of the pinned commit ${repoPin.revision}.`);
    }
    const path = join(dir, ...repo.split("/"), ...file.split("/"));
    if (!path.startsWith(`${dir}${sep}`)) throw new Error(`${repo}/${file} is not a file name.`);
    const digest = pinnedDigestOf(pin);
    const here = await fileMatchesPin(path, digest).catch(() => null);
    if (here?.ok) return;
    if (here) {
      // Downloaded from `main` before files were pinned, or altered: fetched again. Not removed
      // while it cannot be: the copy here is never loaded, but it is not ours to delete.
      const refused = this.notFetched(repo, file, true);
      if (refused) throw refused;
      await rm(path, { force: true });
    }
    await this.downloadOnce(repo, repoPin.revision, file, path, digest);
  }

  /** transformers.js offers what it fetched itself; with remote loading off it never does. */
  put(): Promise<void> {
    return Promise.resolve();
  }

  private async verifiedBytes(
    repo: string,
    revision: string,
    file: string,
    path: string,
    pin: HubPinnedFile,
  ): Promise<Uint8Array> {
    const digest = pinnedDigestOf(pin);
    const existing = await readFile(path).catch(() => null);
    if (existing) {
      if (bytesMatchPin(existing, digest).ok) return existing;
      // Downloaded from `main` before files were pinned, or altered: fetched again. Not removed
      // while it cannot be (the user has not allowed this download, or downloads are switched
      // off): the copy here is never loaded, but it is not ours to delete.
      const refused = this.notFetched(repo, file, true);
      if (refused) throw refused;
      await rm(path, { force: true });
    }
    await this.downloadOnce(repo, revision, file, path, digest);
    const fresh = await readFile(path);
    const check = bytesMatchPin(fresh, digest);
    if (!check.ok) {
      await rm(path, { force: true });
      throw new PinnedDigestMismatchError(`${repo}/${file}`, digest, check.actual, true);
    }
    return fresh;
  }

  /**
   * Why a file of `repo` may not be fetched right now, or null when it may. `altered` is true
   * for a file that is on this computer but does not match its pin.
   */
  private notFetched(repo: string, file: string, altered: boolean): Error | null {
    if (!this.downloadSwitch.allowed) {
      return new Error(
        altered
          ? `${repo}/${file} on this computer does not match its pinned digest, and model downloads are switched off.`
          : `${repo}/${file} has not been downloaded, and model downloads are switched off.`,
      );
    }
    if (this.noDownload.has(repo)) {
      return new Error(
        altered
          ? `${repo}/${file} on this computer does not match its pinned digest, and downloading ${repo} has not been allowed.`
          : `${repo}/${file} is not on this computer, and downloading ${repo} has not been allowed.`,
      );
    }
    return null;
  }

  private downloadOnce(
    repo: string,
    revision: string,
    file: string,
    path: string,
    digest: PinnedDigest,
  ): Promise<void> {
    const running = this.inFlight.get(path);
    if (running) return running;
    const started = this.download(repo, revision, file, path, digest).finally(() => {
      this.inFlight.delete(path);
    });
    this.inFlight.set(path, started);
    return started;
  }

  private async download(
    repo: string,
    revision: string,
    file: string,
    path: string,
    digest: PinnedDigest,
  ): Promise<void> {
    const refused = this.notFetched(repo, file, false);
    if (refused) throw refused;
    const host = this.env.remoteHost || DEFAULT_REMOTE_HOST;
    const url = `${host}${repo}/resolve/${revision}/${file}`;
    const res = await this.fetchImpl(url, { redirect: "follow" });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Downloading ${repo}/${file} failed with HTTP ${res.status}.`);
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // A random name beside the file, made exclusively and never through a link.
    const part = tempPathBeside(path);
    let handle: FileHandle;
    try {
      handle = await openNoFollow(part, NEW_PART, 0o600);
    } catch (error) {
      await res.body.cancel().catch(() => undefined);
      throw error;
    }
    try {
      // Flushed to the disk and closed as the download ends, before it is checked and moved
      // into place.
      await streamPipeline(
        Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>),
        handle.createWriteStream({ flush: true }),
      );
      const check = await fileMatchesPin(part, digest);
      if (!check.ok) {
        throw new PinnedDigestMismatchError(
          `The download of ${repo}/${file}`,
          digest,
          check.actual,
          true,
        );
      }
      await renameReplacing(part, path);
    } finally {
      // Closed with its stream already, unless that never came to it.
      await handle.close().catch(() => undefined);
      await rm(part, { force: true }).catch(() => undefined);
    }
  }
}

function pinnedDigestOf(pin: HubPinnedFile): PinnedDigest {
  return pin.sha256 !== undefined ? { sha256: pin.sha256 } : { gitBlobSha1: pin.gitBlobSha1 };
}

const caches = new WeakMap<object, VerifiedHubCache>();

/** What `env.allowRemoteModels` was last set to, once the verified cache has taken it over. */
interface DownloadSwitch {
  allowed: boolean;
}
const downloadSwitches = new WeakMap<object, DownloadSwitch>();

/**
 * From the first load on, `env.allowRemoteModels` reads false to transformers.js for good.
 * It checks the switch when the verified cache has no file for it, and fetches the file from
 * `main` itself, unchecked, if it reads true. A request of a load that has already failed (one
 * of several files asked for together) can reach that check after the load has ended, so the
 * switch cannot be put back between loads. What it is set to is kept here instead, and
 * decides only whether the verified cache may download a pinned file.
 */
function takeDownloadSwitch(env: TransformersEnvLike): DownloadSwitch {
  const taken = downloadSwitches.get(env);
  if (taken) return taken;
  const downloadSwitch: DownloadSwitch = { allowed: env.allowRemoteModels };
  Object.defineProperty(env, "allowRemoteModels", {
    configurable: true,
    enumerable: true,
    get: () => false,
    set: (value: unknown) => {
      downloadSwitch.allowed = value === true;
    },
  });
  downloadSwitches.set(env, downloadSwitch);
  return downloadSwitch;
}

/**
 * transformers.js's own local model folder. A path holding a NUL byte cannot exist on any file
 * system, so its local lookup never finds a file, and it writes nothing there.
 */
const NO_LOCAL_FILES = "\0verified-hub-only/";

/**
 * Points transformers.js at the verified cache for these repositories. Its own file cache is
 * turned off and its local model folder cannot exist, so a file reaches it only through
 * `VerifiedHubCache.match`.
 */
function configureVerifiedHub(
  env: TransformersEnvLike,
  options: VerifiedHubOptions,
): VerifiedHubCache {
  const pins = options.pins ?? HUB_MODEL_PINS;
  let cache = caches.get(env);
  if (!cache) {
    cache = new VerifiedHubCache(env);
    caches.set(env, cache);
  }
  cache.fetchImpl = options.fetchImpl ?? fetch;
  for (const repo of options.repos) {
    const pin = Object.hasOwn(pins, repo) ? pins[repo] : undefined;
    if (!pin) throw new Error(`${repo} has no pinned revision; it will not be downloaded.`);
    cache.register(repo, pin, options.cacheDir, mayDownloadRepo(options.mayDownload, repo));
  }
  env.cacheDir = options.cacheDir;
  env.useFSCache = false;
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = cache;
  env.allowLocalModels = true;
  env.localModelPath = NO_LOCAL_FILES;
  if (!env.remoteHost) env.remoteHost = DEFAULT_REMOTE_HOST;
  env.remotePathTemplate = REMOTE_PATH_TEMPLATE;
  return cache;
}

/**
 * Runs a transformers.js load with only pinned, checked files. `env.allowRemoteModels` reads
 * false to transformers.js from then on, so it never fetches a file itself, during the load or
 * after it (see `takeDownloadSwitch`); the verified cache downloads a missing pinned file only
 * while the switch was last set to true (setting it to false keeps model downloads off, as the
 * tests do). If the load fails because a file did not match its pin,
 * could not be downloaded, or is not pinned, that reason is thrown instead of
 * transformers.js's own "file was not found locally".
 */
export async function loadFromVerifiedHub<T>(
  env: TransformersEnvLike,
  options: VerifiedHubOptions,
  load: () => Promise<T>,
): Promise<T> {
  const downloadSwitch = takeDownloadSwitch(env);
  const cache = configureVerifiedHub(env, options);
  cache.downloadSwitch = downloadSwitch;
  const mark = cache.mark();
  try {
    return await load();
  } catch (error) {
    const failures = cache.failuresSince(mark, options.repos);
    const reason =
      failures.find((f) => !/is not a file of the pinned/.test(f.message)) ?? failures[0];
    if (reason) throw new Error(reason.message, { cause: error });
    throw error;
  }
}

/**
 * Downloads the named files of one pinned repository into the cache folder, each from the
 * pinned commit and kept only when it matches its digest; a file already here that matches
 * is left alone. This is the user's yes being carried out ahead of the model's first use:
 * nothing is loaded. As with a load, a file the pins do not list is never fetched, and
 * nothing is fetched while model downloads are switched off (`env.allowRemoteModels`).
 */
export async function downloadPinnedFiles(
  env: TransformersEnvLike,
  options: Omit<VerifiedHubOptions, "repos" | "mayDownload"> & {
    repo: string;
    files: readonly string[];
  },
): Promise<void> {
  const downloadSwitch = takeDownloadSwitch(env);
  const cache = configureVerifiedHub(env, {
    repos: [options.repo],
    cacheDir: options.cacheDir,
    mayDownload: true,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.pins ? { pins: options.pins } : {}),
  });
  cache.downloadSwitch = downloadSwitch;
  for (const file of options.files) await cache.ensureFile(options.repo, file);
}

/**
 * Verified Phase v7.0 Hugging Face pin registry for opt-in voice ONNX models
 * (`pipecat-ai/smart-turn-v3`, `BSD-2-Clause`, commit `f766f81d3cfdf7737ac64aad813d91bbfd56bf93`).
 * Kept distinct from `HUB_MODEL_PINS` so core transformers.js pins stay unchanged.
 */
export const OPT_IN_VOICE_HUB_PINS: Readonly<Record<string, HubPinnedRepo>> = {
  [SMART_TURN_V3_PIN.hfRepo]: {
    revision: SMART_TURN_V3_PIN.hfRevision,
    files: {
      [SMART_TURN_V3_PIN.cpu.filePath]: {
        size: SMART_TURN_V3_PIN.cpu.size,
        sha256: SMART_TURN_V3_PIN.cpu.sha256,
      },
      [SMART_TURN_V3_PIN.gpu.filePath]: {
        size: SMART_TURN_V3_PIN.gpu.size,
        sha256: SMART_TURN_V3_PIN.gpu.sha256,
      },
    },
  },
};

export type SmartTurnV3Variant = "cpu" | "gpu";

/** Returns the exact commit-pinned Hugging Face resolve URL and SHA-256 metadata for `smart-turn-v3`. */
export function smartTurnV3ArtifactPin(variant: SmartTurnV3Variant = "cpu"): {
  repo: string;
  revision: string;
  githubRepo: string;
  githubRevision: string;
  spdxLicense: string;
  filePath: string;
  size: number;
  sha256: string;
  url: string;
} {
  const artifact = variant === "gpu" ? SMART_TURN_V3_PIN.gpu : SMART_TURN_V3_PIN.cpu;
  return {
    repo: SMART_TURN_V3_PIN.hfRepo,
    revision: SMART_TURN_V3_PIN.hfRevision,
    githubRepo: SMART_TURN_V3_PIN.githubRepo,
    githubRevision: SMART_TURN_V3_PIN.githubRevision,
    spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
    filePath: artifact.filePath,
    size: artifact.size,
    sha256: artifact.sha256,
    url: `${DEFAULT_REMOTE_HOST}${SMART_TURN_V3_PIN.hfRepo}/resolve/${SMART_TURN_V3_PIN.hfRevision}/${artifact.filePath}`,
  };
}

/**
 * Verifies a local `smart-turn-v3` ONNX weight file fail-closed against its exact pinned SHA-256
 * using `openNoFollow` (refusing symlinks and corrupted/tampered weights).
 */
export async function verifySmartTurnV3LocalFile(
  filePath: string,
  variant: SmartTurnV3Variant = "cpu",
): Promise<
  | { ok: true; filePath: string; sha256: string; size: number; bytes: Uint8Array }
  | { ok: false; reason: string }
> {
  const pin = smartTurnV3ArtifactPin(variant);
  let handle: FileHandle;
  try {
    handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason:
        code === "ELOOP"
          ? `Refused symlink at smart-turn-v3 weight path (${filePath}).`
          : `smart-turn-v3 weight file unavailable (${code ?? "open failed"}).`,
    };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "smart-turn-v3 weight path is not a regular file." };
    }
    if (st.size !== pin.size) {
      return {
        ok: false,
        reason: `smart-turn-v3 size mismatch: expected ${pin.size} B, got ${st.size} B.`,
      };
    }
    const raw = await handle.readFile();
    const check = bytesMatchPin(raw, { sha256: pin.sha256 });
    if (!check.ok) {
      raw.fill(0);
      return {
        ok: false,
        reason: `smart-turn-v3 SHA-256 mismatch: expected ${pin.sha256}, got ${check.actual}.`,
      };
    }
    return {
      ok: true,
      filePath,
      sha256: pin.sha256,
      size: raw.byteLength,
      bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
