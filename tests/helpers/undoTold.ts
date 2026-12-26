import type { UndoResult } from "../../src/core/snapshotUndo.ts";

/** What an undo says of itself, for a test's failure text: which place, and why it is not as before. */
export const undoTold = (result: UndoResult): string =>
  JSON.stringify(
    {
      error: result.error,
      skippedPaths: result.skippedPaths,
      conflicts: result.conflicts,
      restoredPaths: result.restoredPaths,
      removedPaths: result.removedPaths,
    },
    null,
    1,
  );
