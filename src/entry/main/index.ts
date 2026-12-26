import { join } from "node:path";
import { prepareProgramStart } from "../../core/programStart.ts";

/**
 * What Electron starts (`out/main/index.js`). The app itself is imported only after V8 is set up
 * for it. The import is awaited here at the top level because Electron waits for that before the
 * app is ready, and the app registers its page schemes as it loads, which only works before then.
 */
prepareProgramStart({ program: join(import.meta.dirname, "program.js") });
await import("../../main/index.ts");
