import { randomBytes } from "node:crypto";
import { connect, type Server } from "node:net";
import { join } from "node:path";

/**
 * A name a local `net.Server` can listen on here: a Unix socket file in `dir`, or on Windows a
 * named pipe. Windows takes only `\\.\pipe\...` names for a local server: a socket file's path
 * there makes `listen` fail (CreateNamedPipe refuses the name, EACCES), and a test that waited
 * for `listening` waited for ever. Pipes share one namespace on the machine: the name is made
 * unique to this run.
 */
export function localIpcPath(dir: string, name: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\astra-test-${name}-${process.pid}-${randomBytes(6).toString("hex")}`;
  }
  return join(dir, `${name}.sock`);
}

/** Listens on `path`, and rejects when that fails instead of waiting for `listening`. */
export function listenLocal(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

/**
 * Whether something listens on `path` now: connects, and hangs up at once without sending.
 * A socket file's being there says nothing on Windows, where there is no file.
 */
export function isListening(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}
