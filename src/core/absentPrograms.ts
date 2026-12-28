/** How long a program that was not found is taken to be absent before it is looked for again. */
export const ABSENT_PROGRAM_MS = 5 * 60_000;

/** When each was last looked for in vain, on the clock of `performance.now()`. */
const notFoundAt = new Map<string, number>();

/**
 * `start()`, which runs `program`, unless that program was not found in the last
 * `ABSENT_PROGRAM_MS`: then the same error at once. Only for what a timer asks again and again
 * (the idle time, the sounds), where a start that finds nothing costs a process each time. What
 * the user asks for is always tried, so a program installed a minute ago works.
 */
export async function unlessAbsent<Result>(
  program: string,
  start: () => Promise<Result>,
): Promise<Result> {
  const lookedFor = `${program} on ${process.env["PATH"] ?? ""}`;
  const at = notFoundAt.get(lookedFor);
  if (at !== undefined && performance.now() - at < ABSENT_PROGRAM_MS) {
    throw Object.assign(new Error(`"${program}" is not installed.`), { code: "ENOENT" });
  }
  notFoundAt.delete(lookedFor);
  try {
    return await start();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      notFoundAt.set(lookedFor, performance.now());
    }
    throw error;
  }
}
