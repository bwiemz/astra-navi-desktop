/** Shared types for her own-code fixes. Each task of the plan adds its types here. */
import type { ErrorName } from "../signature.ts";

/** The commit a fix is built on; `branch: null` means HEAD was detached. */
export type BaseStamp = { commit: string; branch: string | null };

/** Where code fixes run: the checkout, the commit it was at, and the node that matches CI. */
export type CodeFixEnv = { checkoutRoot: string; base: BaseStamp; nodeBinary: string };

/** What a crash in one of her own tools left behind; `message` is outside text and is never trusted. */
export type CodeFault = {
  tool: string;
  errorName: ErrorName;
  topFrame: string;
  callers: string[];
  message?: string;
  base: BaseStamp;
  recordedAt: number;
};

/** The stage a try failed at. */
export type TryStage = "brain" | "isolate" | "patch" | "verify";
