/**
 * The build watch's stand-ins for a branch it does not know (R68): "-" for a project that is not
 * in git (common for Unreal on Perforce), "unknown", and "historical_mismatch" (HEAD moved after
 * the log was written). None is a branch's name, so none is said or shown as one. Pure: core, the
 * daemon and the renderer all import it, so the list exists once.
 */
const PLACEHOLDER_BRANCHES: ReadonlySet<string> = new Set(["-", "unknown", "historical_mismatch"]);

/** Whether `branch` is one of the build watch's stand-ins rather than a branch's name. */
export function isPlaceholderBranch(branch: string): boolean {
  return PLACEHOLDER_BRANCHES.has(branch);
}
