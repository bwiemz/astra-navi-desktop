/**
 * Windows refusing a rename for a moment, as it does while another program has the target open
 * (a virus scan, the search indexer, another of her programs reading it): a test file mocks
 * `node:fs/promises` (and `node:fs` for writers that save without waiting) with these wrappers,
 * then says which renames to refuse and how many times.
 *
 *     vi.mock("node:fs/promises", async (importOriginal) => {
 *       const { withRefusedRenames } = await import("./helpers/refusedRename.ts");
 *       return withRefusedRenames(await importOriginal<typeof import("node:fs/promises")>());
 *     });
 *
 *     refuseRenamesOnto(/plan\.json$/, 1); // and set process.platform to "win32" for the test
 *
 * This file imports nothing from `node:fs`: it is loaded by the very mocks that replace it.
 */

interface Refusal {
  /** The target names refused, matched against the rename's second argument. */
  target: RegExp | null;
  /** How many more renames onto such a target are refused. */
  left: number;
  /** How many renames were refused so far. */
  refused: number;
}

const refusal: Refusal = { target: null, left: 0, refused: 0 };

/** Refuses the next `times` renames onto a name matching `target`, with EPERM. */
export function refuseRenamesOnto(target: RegExp, times: number): void {
  Object.assign(refusal, { target, left: times, refused: 0 });
}

/** How many renames are still to be refused, and how many were. */
export function renameRefusals(): { left: number; refused: number } {
  return { left: refusal.left, refused: refusal.refused };
}

/** Refuses no more renames (for an `afterEach`). */
export function stopRefusingRenames(): void {
  Object.assign(refusal, { target: null, left: 0, refused: 0 });
}

function refuses(to: unknown): boolean {
  if (refusal.target === null || refusal.left <= 0 || !refusal.target.test(String(to))) {
    return false;
  }
  refusal.left -= 1;
  refusal.refused += 1;
  return true;
}

function held(): NodeJS.ErrnoException {
  return Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
}

type AsyncRename = (from: string, to: string) => Promise<void>;
type SyncRename = (from: string, to: string) => void;

/** `node:fs/promises` with its `rename` refusing as `refuseRenamesOnto` says. */
export function withRefusedRenames<T extends { rename: AsyncRename }>(actual: T): T {
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      if (refuses(to)) throw held();
      await actual.rename(from, to);
    },
  };
}

/** `node:fs` with its `renameSync` refusing as `refuseRenamesOnto` says. */
export function withRefusedRenamesSync<T extends { renameSync: SyncRename }>(actual: T): T {
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      if (refuses(to)) throw held();
      actual.renameSync(from, to);
    },
  };
}
