/**
 * Checked by both Vitest configs while they load, in Vitest's main process, before any test file.
 *
 * The project requires the Node version in package.json "engines". On an older Node the suites
 * do not fail cleanly: they fail in scattered places (for one, regular expressions with inline
 * modifiers such as `(?i:...)` do not compile before Node 23), which reads like a dozen product
 * bugs. So stop before anything runs, once, with one message that says what to do.
 */
import { readFileSync } from "node:fs";

function triple(text: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * The message to stop on when `version` is older than the `>=` floor of an engines range, or
 * null when it is new enough. A range this does not understand stops nothing.
 */
export function nodeTooOldMessage(version: string, enginesNode: string): string | null {
  const floorText = /^\s*>=\s*(v?\d+(?:\.\d+){0,2})\s*$/.exec(enginesNode)?.[1];
  const floor = floorText ? triple(floorText) : null;
  const have = triple(version);
  if (!floor || !have) return null;
  for (let i = 0; i < 3; i += 1) {
    const h = have[i] ?? 0;
    const f = floor[i] ?? 0;
    if (h > f) return null;
    if (h < f) {
      return (
        `These tests need Node ${enginesNode.trim()} (package.json "engines"), ` +
        `but this is Node ${version.replace(/^v/, "")}. ` +
        "Older Node fails them in scattered, misleading places, so nothing was run. " +
        `Switch to Node ${floorText?.replace(/^v/, "") ?? floor.join(".")} or later ` +
        `(for example \`nvm use ${floor[0]}\` or \`fnm use ${floor[0]}\`) and run again.`
      );
    }
  }
  return null;
}

/** Throws, with the message above, when this Node is older than package.json allows. */
export function assertSupportedNode(): void {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    engines?: { node?: unknown };
  };
  const engines = typeof pkg.engines?.node === "string" ? pkg.engines.node : "";
  const problem = nodeTooOldMessage(process.versions.node, engines);
  if (problem) throw new Error(problem);
}
