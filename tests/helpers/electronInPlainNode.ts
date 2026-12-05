/**
 * What `import "electron"` gives a test that does not mock it.
 *
 * Outside its own binary, the real `electron` package exports only the path of that binary, and
 * the first time it is loaded on a machine without the binary it downloads it, in a child process,
 * from the internet. No test runs the binary, so none may set that download off: the test network
 * guard refuses it (failing whichever test happened to load the package first), and a fresh clone
 * or a CI runner has no binary to skip it with. Both vitest configs resolve `electron` here.
 *
 * Named imports (`app`, `ipcMain`, `safeStorage`, ...) are undefined, as they are from the real
 * package in plain Node, so code that only imports them behaves the same. A test that needs
 * Electron's API mocks it with `vi.mock("electron", ...)`, usually through
 * `tests/helpers/electronStandIn.ts`; the mock replaces this module.
 */
const ELECTRON_BINARY_NOT_RUN_IN_TESTS = "electron (its binary is not run in tests)";

export default ELECTRON_BINARY_NOT_RUN_IN_TESTS;
