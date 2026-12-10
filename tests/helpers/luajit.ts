/**
 * One answer to "can the Neovim plugin tests run the real LuaJIT here?". The tests run
 * `/usr/bin/luajit` by absolute path (the same interpreter Neovim embeds), so that is the only
 * place looked at. Missing on a developer's machine: skipped with one readable line. In CI on
 * Linux the workflow installs luajit, so there the tests run and fail loudly when it is missing.
 */
import { existsSync } from "node:fs";
import { announceHostSkip, hiddenForTest, hostToolRequired } from "./hostTools.ts";

export const LUAJIT_BIN = "/usr/bin/luajit";

/** True where `/usr/bin/luajit` exists (and ASTRA_TEST_HIDE_TOOLS does not hide it). */
export const HAS_LUAJIT: boolean = !hiddenForTest("luajit") && existsSync(LUAJIT_BIN);

/** True where a test that needs LuaJIT must fail rather than skip: CI on Linux. */
export const LUAJIT_REQUIRED: boolean = hostToolRequired();

/**
 * Whether the LuaJIT tests run here: yes where it is installed, and yes in CI on Linux even when
 * it is not, so that `requireLuajit` fails them there. Prints the skip line (once) when not.
 */
export function shouldRunLuajit(): boolean {
  if (HAS_LUAJIT || LUAJIT_REQUIRED) return true;
  announceHostSkip("luajit", `${LUAJIT_BIN} not installed (needed for the Neovim plugin tests)`);
  return false;
}

/** Call first in a test gated by `shouldRunLuajit`: throws the CI failure when missing. */
export function requireLuajit(): void {
  if (HAS_LUAJIT) return;
  throw new Error(
    `Expected ${LUAJIT_BIN} to be installed on Linux CI (CI=true): install luajit in .github/workflows/ci.yml.`,
  );
}
