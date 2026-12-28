#!/usr/bin/env node
import { join } from "node:path";
import { prepareProgramStart } from "../../core/programStart.ts";

/**
 * The built `astra` command (`out/cli/index.js`), which her background service runs too. The
 * program itself is imported only after V8 is set up for it. Its folder is named `cli` so that
 * `runsOwnCli` knows this file for hers.
 */
prepareProgramStart({ program: join(import.meta.dirname, "program.js") });
const { runAsProgram } = await import("../../cli/index.ts");
runAsProgram();
