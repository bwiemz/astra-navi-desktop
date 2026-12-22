export const MIN_AUTO_COMPILE_STEPS = 5;
export const DEFAULT_MIN_DISTILL_RUNS = 3;
export const MAX_BUFFERED_TRAJECTORIES_PER_TASK = 12;
export const MAX_BUFFERED_TASK_KEYS = 64;
export const MAX_ADMISSION_EVENTS = 200;

/**
 * Why synthesis starts paused when her saved ledger is there but cannot be read. A sealed
 * ledger is moved aside at the next save; a plain one (her test rigs) is not.
 */
export const LEDGER_UNREADABLE_PAUSE_REASON = "The saved evolution ledger could not be read";
export const LEDGER_KEPT_ASIDE_PAUSE_REASON = `${LEDGER_UNREADABLE_PAUSE_REASON}, so it was kept aside`;

/**
 * Her skill-evolution signing key is there but does not hold a key. No new key is made over it,
 * and nothing is signed or saved while it is refused: a new key would lose this one, and every
 * skill generation it signed would quietly stop verifying.
 */
export class SkillEvolutionKeyUnreadableError extends Error {
  constructor(fileName: string, cause?: unknown) {
    super(
      `The key her evolved skills are signed with ("${fileName}") cannot be read, so no new ` +
        "key was made over it, and skill evolution is off. To start over, move that file out " +
        "of her data folder: a new key is made at the next start, and the skills the old key " +
        "signed will no longer verify.",
      { cause },
    );
    this.name = "SkillEvolutionKeyUnreadableError";
  }
}

/**
 * Her skill evolution is asked to save or sign before it has read her key and ledger. The
 * controller starts with a fresh key and an empty ledger that are not hers, so saving them
 * would write over her real ones.
 */
export class SkillEvolutionNotLoadedError extends Error {
  constructor() {
    super(
      "Her skill evolution has not finished loading, so nothing was saved or signed. " +
        "Try again in a moment.",
    );
    this.name = "SkillEvolutionNotLoadedError";
  }
}
