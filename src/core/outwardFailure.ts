import { withoutSecrets } from "./secrets.ts";

/** What a program or a computer that asked is told when answering it failed in here. */
export const INTERNAL_FAILURE = "Something went wrong on this computer.";
export const INTERNAL_FAILURE_CODE = "internal_error";

/**
 * The words for a caller outside this process when its request failed unexpectedly: always the
 * same ones. An error's own text names files, folders and programs of this computer, so it goes to
 * the log only, without secrets. A refusal that the caller is meant to read is an answer of its
 * own and never comes through here.
 */
export function outwardFailure(where: string, error: unknown): string {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.warn(`[${where}] a request failed: ${withoutSecrets(detail)}`);
  return INTERNAL_FAILURE;
}
