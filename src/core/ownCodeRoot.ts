import { fileURLToPath } from "node:url";

/**
 * Where her own code runs from: `src` when run from source, the bundle's folder in the built app.
 * A fault whose top frame is under it is a fault in her code, except in a packaged build, where
 * the dependencies bundled with her share that folder and no fault counts (`ownCodeFrame`). Its
 * parent is the checkout her code fixes work in (`checkEligibility`).
 */
export const OWN_CODE_ROOT = fileURLToPath(new URL("..", import.meta.url));
