/** Shared types for her own-code fixes. Each task of the plan adds its types here. */

/** The commit a fix is built on; `branch: null` means HEAD was detached. */
export type BaseStamp = { commit: string; branch: string | null };

/** Where code fixes run: the checkout, the commit it was at, and the node that matches CI. */
export type CodeFixEnv = { checkoutRoot: string; base: BaseStamp; nodeBinary: string };
