import { createServer } from "node:net";
import { probeTestBwrap } from "../../../helpers/bwrap.ts";

export interface CapabilityCheck {
  readonly available: boolean;
  readonly reason: string;
}

/**
 * Whether bwrap can really build a sandbox here, with the reason. The probe itself is the one
 * every test shares (tests/helpers/bwrap.ts); tests that need bwrap should call `requireBwrap`
 * or `bwrapForOptionalPart` from there, which fail in CI instead of skipping.
 */
export async function hasBwrap(): Promise<CapabilityCheck> {
  const status = await probeTestBwrap();
  return { available: status.usable, reason: status.reason };
}

export async function hasIpv6Loopback(): Promise<CapabilityCheck> {
  return new Promise((resolve) => {
    const server = createServer();
    let settled = false;

    const done = (result: CapabilityCheck): void => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        // Ignore close error on failed bind
      }
      resolve(result);
    };

    server.once("error", (err) => {
      const e = err as NodeJS.ErrnoException;
      done({
        available: false,
        reason: `IPv6 loopback ::1 unavailable: ${e.code ?? "ERR"} ${e.message}`,
      });
    });

    try {
      server.listen(0, "::1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        server.close(() => {
          done({
            available: true,
            reason: `IPv6 loopback ::1 bind succeeded (ephemeral port ${port})`,
          });
        });
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      done({
        available: false,
        reason: `IPv6 loopback ::1 threw synchronously: ${e.code ?? "ERR"} ${e.message}`,
      });
    }
  });
}
