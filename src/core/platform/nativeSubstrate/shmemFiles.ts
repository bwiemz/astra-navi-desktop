import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { openNoFollow, openNoFollowSync } from "../../noFollowOpen.ts";
import { NATIVE_FRAME_MAGIC } from "./framing.ts";
import {
  ALL_SHMEM_SAFETY_FLAGS,
  CP_U32_RING_HEAD,
  CP_U32_RING_TAIL,
  CP_U32_SAFETY_FLAGS,
  CP_U64_EPOCH,
  CP_U64_LAST_ROI_HASH,
  CP_U64_LAST_TAKEOVER_NS,
  hasShmemTraversalSegment,
  SHMEM_CONTROL_CHARS_RE,
  SHMEM_CONTROL_PLANE_BYTES,
  SHMEM_CONTROL_PLANE_VERSION,
  SHMEM_REGION_BYTES,
  SHMEM_UNC_OR_DEVICE_PATH_RE,
  ShmemValidationError,
} from "./shmemConstants.ts";
import type { ShmemControlPlaneSnapshot } from "./types.ts";

export interface AttachControlPlaneShmContext {
  u32: Uint32Array;
  u64: BigUint64Array;
  osScratch64: Buffer;
  serializeHeaderInto: (out: Buffer) => void;
  applyAuthoritativeHeaderBuffer: (buf: Buffer) => void;
  validateFromBytes: (probe: Buffer) => ShmemControlPlaneSnapshot;
}

export function attachControlPlaneOsShmemFileImpl(
  filePath: string,
  ctx: AttachControlPlaneShmContext,
): { fd: number; safePath: string } {
    const safePath = assertSafeShmemFilePath(filePath);
    
    const fd = openNoFollowSync(safePath, fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new ShmemValidationError("INVALID_PATH", "SHM target is not a regular file.");
      }
      if (process.platform !== "win32") {
        if ((st.mode & 0o022) !== 0) {
          throw new ShmemValidationError(
            "INVALID_PATH",
            `Refused group/world-writable SHM file (mode ${(st.mode & 0o777).toString(8)}).`,
          );
        }
        if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
          throw new ShmemValidationError(
            "INVALID_PATH",
            "Refused SHM file not owned by current user.",
          );
        }
        if ((st.mode & 0o077) !== 0) {
          fchmodSync(fd, 0o600);
        }
      }

      if (st.size < SHMEM_CONTROL_PLANE_BYTES) {
        const initial = Buffer.alloc(SHMEM_REGION_BYTES);
        ctx.serializeHeaderInto(initial);
        let written = 0;
        while (written < initial.byteLength) {
          const n = writeSync(fd, initial, written, initial.byteLength - written, written);
          if (n <= 0) break;
          written += n;
        }
      } else {
        const probe = Buffer.alloc(SHMEM_CONTROL_PLANE_BYTES);
        const nRead = readSync(fd, probe, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
        const allZeroMagic =
          nRead < 4 || (probe[0] === 0 && probe[1] === 0 && probe[2] === 0 && probe[3] === 0);
        if (allZeroMagic) {
          const initial = Buffer.alloc(SHMEM_REGION_BYTES);
          ctx.serializeHeaderInto(initial);
          let written = 0;
          while (written < initial.byteLength) {
            const n = writeSync(fd, initial, written, initial.byteLength - written, written);
            if (n <= 0) break;
            written += n;
          }
        } else {
          // Validate existing header fail-closed before attaching.
          const existing = ctx.validateFromBytes(probe);
          if (st.size < SHMEM_REGION_BYTES) {
            ftruncateSync(fd, SHMEM_REGION_BYTES);
          }
          const remoteSnap = existing;
          const localEpoch = Atomics.load(ctx.u64, CP_U64_EPOCH);
          const localFlags = Atomics.load(ctx.u32, CP_U32_SAFETY_FLAGS) >>> 0;
          if (remoteSnap.controlEpoch > localEpoch) {
            ctx.applyAuthoritativeHeaderBuffer(probe);
          } else if (localEpoch > remoteSnap.controlEpoch) {
            ctx.serializeHeaderInto(ctx.osScratch64);
            writeSync(fd, ctx.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
          } else if (remoteSnap.safetyFlags !== localFlags) {
            const merged = (remoteSnap.safetyFlags | localFlags) & ALL_SHMEM_SAFETY_FLAGS;
            Atomics.store(ctx.u32, CP_U32_SAFETY_FLAGS, merged >>> 0);
            ctx.serializeHeaderInto(ctx.osScratch64);
            writeSync(fd, ctx.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
          }
        }
      }
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on error path
      }
      throw err;
    }

    return { fd, safePath };
}

export interface SyncControlPlaneFromOsContext {
  fd: number | null;
  u32: Uint32Array;
  u64: BigUint64Array;
  osScratch64: Buffer;
  applyAuthoritativeHeaderBuffer: (buf: Buffer) => void;
}

export function syncControlPlaneFromOsFileImpl(ctx: SyncControlPlaneFromOsContext): boolean {
    const fd = ctx.fd;
    if (fd === null) return false;
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, ctx.osScratch64, 0, SHMEM_CONTROL_PLANE_BYTES, 0);
    } catch {
      return false;
    }
    if (bytesRead < SHMEM_CONTROL_PLANE_BYTES) return false;
    if (
      ctx.osScratch64[0] !== NATIVE_FRAME_MAGIC[0] ||
      ctx.osScratch64[1] !== NATIVE_FRAME_MAGIC[1] ||
      ctx.osScratch64[2] !== NATIVE_FRAME_MAGIC[2] ||
      ctx.osScratch64[3] !== NATIVE_FRAME_MAGIC[3]
    ) {
      return false;
    }
    const ver = ctx.osScratch64.readUInt32LE(4);
    if (ver !== SHMEM_CONTROL_PLANE_VERSION) return false;

    const remoteEpoch = ctx.osScratch64.readBigUInt64LE(8);
    const localEpoch = Atomics.load(ctx.u64, CP_U64_EPOCH);
    if (remoteEpoch > localEpoch) {
      ctx.applyAuthoritativeHeaderBuffer(ctx.osScratch64);
      return true;
    }
    if (remoteEpoch === localEpoch) {
      const remoteFlags = (ctx.osScratch64.readUInt32LE(16) >>> 0) & ALL_SHMEM_SAFETY_FLAGS;
      const localFlags = Atomics.load(ctx.u32, CP_U32_SAFETY_FLAGS) >>> 0;
      if ((remoteFlags & ~localFlags) !== 0) {
        Atomics.or(ctx.u32, CP_U32_SAFETY_FLAGS, remoteFlags);
      }
      const remoteHead = ctx.osScratch64.readUInt32LE(40) >>> 0;
      const remoteTail = ctx.osScratch64.readUInt32LE(44) >>> 0;
      const localHead = Atomics.load(ctx.u32, CP_U32_RING_HEAD) >>> 0;
      const localTail = Atomics.load(ctx.u32, CP_U32_RING_TAIL) >>> 0;
      if (((remoteHead - localHead) | 0) > 0) {
        Atomics.store(ctx.u32, CP_U32_RING_HEAD, remoteHead);
      }
      if (((remoteTail - localTail) | 0) > 0) {
        Atomics.store(ctx.u32, CP_U32_RING_TAIL, remoteTail);
      }
      const remoteTakeoverNs = ctx.osScratch64.readBigUInt64LE(32);
      if (remoteTakeoverNs > Atomics.load(ctx.u64, CP_U64_LAST_TAKEOVER_NS)) {
        Atomics.store(ctx.u64, CP_U64_LAST_TAKEOVER_NS, remoteTakeoverNs);
      }
      const remoteRoi = ctx.osScratch64.readBigUInt64LE(56);
      if (remoteRoi !== 0n && remoteRoi !== Atomics.load(ctx.u64, CP_U64_LAST_ROI_HASH)) {
        Atomics.store(ctx.u64, CP_U64_LAST_ROI_HASH, remoteRoi);
      }
      return true;
    }
    return false;
}

function ensureOwnerOnlyShmemDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ShmemValidationError(
      "INVALID_PATH",
      `Refused SHM runtime directory that is a symlink or non-directory: ${dirPath}`,
    );
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused SHM runtime directory not owned by current user: ${dirPath}`,
      );
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dirPath, 0o700);
    }
  }
  assertSafeShmemFilePath(join(dirPath, "probe.shm"));
  return dirPath;
}

/**
 * Resolves a symlink-free, owner-only `0o700` per-user OS shared-memory runtime directory:
 * - Linux: `$XDG_RUNTIME_DIR/astra-navi` -> `/dev/shm/astra-navi-<uid>` -> `realpath(tmpdir)/astra-navi-shm-<uid>`
 * - macOS / Windows: per-user `realpath(tmpdir)/astra-navi-shm-<uid>`
 */
export function resolveDefaultOsShmemDirImpl(env: NodeJS.ProcessEnv = process.env): string {
  const uidSuffix =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const candidates: string[] = [];

  if (process.platform === "linux") {
    const xdg = env["XDG_RUNTIME_DIR"]?.trim();
    if (xdg && isAbsolute(xdg) && !SHMEM_CONTROL_CHARS_RE.test(xdg) && !hasShmemTraversalSegment(xdg)) {
      try {
        const st = lstatSync(xdg);
        if (
          !st.isSymbolicLink() &&
          st.isDirectory() &&
          (typeof process.getuid !== "function" || st.uid === process.getuid()) &&
          (st.mode & 0o022) === 0
        ) {
          candidates.push(join(realpathSync(xdg), "astra-navi"));
        }
      } catch {
        // Fall through to /dev/shm
      }
    }
    try {
      const shmSt = lstatSync("/dev/shm");
      if (!shmSt.isSymbolicLink() && shmSt.isDirectory()) {
        candidates.push(join("/dev/shm", `astra-navi-${uidSuffix}`));
      }
    } catch {
      // Fall through to realpath(tmpdir())
    }
  }

  try {
    candidates.push(join(realpathSync(tmpdir()), `astra-navi-shm-${uidSuffix}`));
  } catch {
    candidates.push(join(tmpdir(), `astra-navi-shm-${uidSuffix}`));
  }

  let lastErr: unknown = null;
  for (const dir of candidates) {
    try {
      return ensureOwnerOnlyShmemDir(dir);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new ShmemValidationError("INVALID_PATH", "Unable to provision owner-only OS SHM directory.");
}

/** Allocates a unique symlink-free `0o600` OS shared-memory file path in the per-user runtime dir. */
export function createDefaultOsShmemFilePathImpl(
  prefix = "anhf-v2",
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "anhf-v2";
  const dir = resolveDefaultOsShmemDirImpl(env);
  return join(dir, `${safePrefix}-${process.pid}-${randomBytes(8).toString("hex")}.shm`);
}

function assertSafeShmemFilePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || SHMEM_CONTROL_CHARS_RE.test(trimmed) || SHMEM_UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "Refused unsafe SHM file path.");
  }
  if (!isAbsolute(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "SHM file path must be absolute.");
  }
  if (hasShmemTraversalSegment(trimmed)) {
    throw new ShmemValidationError("INVALID_PATH", "SHM file path must not contain '..' traversal.");
  }
  const parent = dirname(trimmed);
  const ancestors: string[] = [];
  let cur = parent;
  for (;;) {
    ancestors.push(cur);
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(dir);
    } catch {
      throw new ShmemValidationError("INVALID_PATH", `SHM parent directory unavailable: ${dir}`);
    }
    if (st.isSymbolicLink()) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused SHM file under symlinked ancestor directory: ${dir}`,
      );
    }
    if (!st.isDirectory()) {
      throw new ShmemValidationError("INVALID_PATH", `SHM ancestor is not a directory: ${dir}`);
    }
  }
  return trimmed;
}

async function assertOwnerOnlyRegularShmemFile(
  handle: Awaited<ReturnType<typeof openNoFollow>>,
): Promise<void> {
  const st = await handle.stat();
  if (!st.isFile()) {
    throw new ShmemValidationError("INVALID_PATH", "SHM target is not a regular file.");
  }
  if (process.platform !== "win32") {
    if ((st.mode & 0o022) !== 0) {
      throw new ShmemValidationError(
        "INVALID_PATH",
        `Refused group/world-writable SHM file (mode ${(st.mode & 0o777).toString(8)}).`,
      );
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new ShmemValidationError("INVALID_PATH", "Refused SHM file not owned by current user.");
    }
  }
}

export async function writeShmemBytesFile(filePath: string, data: Buffer): Promise<void> {
  const safePath = assertSafeShmemFilePath(filePath);
  const handle = await openNoFollow(safePath, fsConstants.O_WRONLY | fsConstants.O_CREAT, 0o600);
  try {
    await assertOwnerOnlyRegularShmemFile(handle);
    const st = await handle.stat();
    let written = 0;
    while (written < data.byteLength) {
      const res = await handle.write(data, written, data.byteLength - written, written);
      if (res.bytesWritten <= 0) break;
      written += res.bytesWritten;
    }
    if (st.size > data.byteLength && data.byteLength === SHMEM_REGION_BYTES) {
      await handle.truncate(data.byteLength);
    }
  } finally {
    await handle.close();
  }
}

export async function readShmemExactBytesFile(
  filePath: string,
  byteLength: number,
  truncLabel: string,
): Promise<Buffer> {
  const safePath = assertSafeShmemFilePath(filePath);
  const handle = await openNoFollow(safePath, fsConstants.O_RDONLY);
  try {
    await assertOwnerOnlyRegularShmemFile(handle);
    const buf = Buffer.alloc(byteLength);
    let offset = 0;
    while (offset < byteLength) {
      const { bytesRead } = await handle.read(buf, offset, byteLength - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset < byteLength) {
      throw new ShmemValidationError(
        "INVALID_BUFFER_SIZE",
        `${truncLabel} (${offset} < ${byteLength}).`,
      );
    }
    return buf;
  } finally {
    await handle.close();
  }
}
