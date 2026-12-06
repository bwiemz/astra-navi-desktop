import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { expect } from "vitest";

/**
 * Checks of a file's POSIX permission mode (0o600, 0o700, "closed to other accounts"), made only
 * where the system keeps one.
 *
 * Windows keeps none. Whatever mode a file is made or chmod-ed with, Node reports it there as
 * 0o666 (0o444 when read-only) and a folder as 0o666: only the read-only attribute is kept, so
 * 0o600 can neither be set nor seen, and chmod 0 does not stop the owner reading a file. Who may
 * open a file there is decided by its access list, which a new file takes from its folder. She
 * sets none of her own, so what is owner-only elsewhere is as private as the folder it is in,
 * by default inside the user's profile (PRIVACY.md). There the path is still required to exist;
 * its mode is not compared.
 */
export const KEEPS_POSIX_MODES: boolean = process.platform !== "win32";

/**
 * Whether `chmod(file, 0)` makes a file unreadable to this user, for a test that needs a record
 * that cannot be read for now: not on Windows, where it only sets the read-only attribute.
 */
export const CHMOD_CAN_DENY_READ: boolean = KEEPS_POSIX_MODES;

/**
 * Expects the file or folder at `path` to have exactly the permission bits `expected`
 * (`mode & 0o777`), where the system keeps modes. It must exist everywhere.
 */
export async function expectMode(path: string, expected: number, label?: string): Promise<void> {
  const { mode } = await stat(path);
  if (KEEPS_POSIX_MODES) expect(mode & 0o777, label ?? path).toBe(expected);
}

/** As `expectMode`, for a caller that cannot wait. */
export function expectModeSync(path: string, expected: number, label?: string): void {
  const { mode } = statSync(path);
  if (KEEPS_POSIX_MODES) expect(mode & 0o777, label ?? path).toBe(expected);
}

/** Expects permission bits read earlier (`mode & 0o777`, in a callback say) to be `expected`. */
export function expectModeBits(bits: number, expected: number, label?: string): void {
  if (KEEPS_POSIX_MODES) expect(bits, label).toBe(expected);
}

/**
 * Expects `path` to be closed to every other account: no group or other bits (`mode & 0o077`),
 * where the system keeps modes. It must exist everywhere.
 */
export async function expectOwnerOnly(path: string, label?: string): Promise<void> {
  const { mode } = await stat(path);
  if (KEEPS_POSIX_MODES) expect(mode & 0o077, label ?? path).toBe(0);
}

/**
 * What to put for a mode inside a larger expected value (`toEqual({ mode: modeWhereKept(0o600),
 * lines: 3 })`): `expected` where the system keeps modes, and any number where it does not.
 */
export function modeWhereKept(expected: number): number {
  // An asymmetric matcher stands in for the value; Vitest types it as `any`.
  return KEEPS_POSIX_MODES ? expected : (expect.any(Number) as number);
}
