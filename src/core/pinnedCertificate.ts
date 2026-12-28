import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { connect, type PeerCertificate, type TLSSocket } from "node:tls";

/**
 * Trust in one certificate that is known only by its fingerprint: that of a device which made it
 * itself, so that no authority vouches for it. It is first read off the device in a handshake
 * nothing is sent in (`shownCertificate`) and compared with the pin (`trustPinned`); every
 * connection after that is one TLS itself verifies against exactly that certificate (`trustOnly`).
 */

/** TLS options that accept one certificate and refuse every other. */
export interface OneCertificate {
  ca: string;
  /** Also a certificate that did not sign itself is taken as the one that is trusted. */
  allowPartialTrustChain: true;
  checkServerIdentity(hostname: string, shown: PeerCertificate): Error | undefined;
}

function sha256(der: Uint8Array): Buffer {
  return createHash("sha256").update(der).digest();
}

/** Whether `certificate` is the one whose DER bytes have this SHA-256. */
function isPinned(certificate: X509Certificate, pin: Buffer): boolean {
  const actual = sha256(certificate.raw);
  return actual.length === pin.length && timingSafeEqual(actual, pin);
}

/**
 * What a TLS client is given to trust `certificate` alone. The fingerprint takes the place of the
 * name: it also refuses a certificate that the trusted one has signed. The dates on it count, as
 * they do for any other certificate.
 */
export function trustOnly(certificate: X509Certificate): OneCertificate {
  const pin = sha256(certificate.raw);
  return {
    ca: certificate.toString(),
    allowPartialTrustChain: true,
    checkServerIdentity: (_hostname, shown) =>
      Buffer.isBuffer(shown.raw) && timingSafeEqual(sha256(shown.raw), pin)
        ? undefined
        : new Error("The certificate shown is not the one that is trusted."),
  };
}

/**
 * The certificate a TLS server shows, or null when it shows none. It is only read, not trusted:
 * TLS refuses one that no authority vouches for and ends the connection, and nothing is ever
 * written to it. `refuseAddress` is asked about the address the name stands for, before it is
 * called, and about the one really connected to.
 */
export function shownCertificate(options: {
  host: string;
  port: number;
  timeoutMs: number;
  refuseAddress?: (address: string) => Error | null;
}): Promise<X509Certificate | null> {
  const { host, port, timeoutMs, refuseAddress } = options;
  return new Promise((resolve, reject) => {
    let read: { der: Buffer | undefined; address: string } | null = null;
    const socket: TLSSocket = connect({ host, port });
    const finish = (error: Error | null): void => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(read?.der?.byteLength ? new X509Certificate(read.der) : null);
    };
    const timer = setTimeout(
      () => finish(new Error(`The TLS handshake with ${host}:${port} timed out.`)),
      timeoutMs,
    );
    socket.once("lookup", (error: Error | null, address: string) => {
      const refused = error ? null : (refuseAddress?.(address) ?? null);
      if (refused) finish(refused);
    });
    // "secure" comes when the handshake is done and before Node judges the certificate: the last
    // moment at which one it refuses can still be read. The socket must outlive this listener.
    socket.prependOnceListener("secure", () => {
      read = {
        der: socket.getPeerCertificate(false).raw as Buffer | undefined,
        address: socket.remoteAddress ?? "",
      };
    });
    socket.once("secureConnect", () => finish(refuseAddress?.(read?.address ?? "") ?? null));
    // Once the certificate has been read, the only error left is Node's verdict on it.
    socket.on("error", (error) => {
      finish(read ? (refuseAddress?.(read.address) ?? null) : error);
    });
  });
}

/**
 * What a TLS client is given to talk to the device whose certificate has the SHA-256 `pin`, or an
 * error that names the device as `who`. A certificate that is out of date is refused here, with
 * the reason, instead of by TLS with a code.
 */
export async function trustPinned(options: {
  host: string;
  port: number;
  pin: Buffer;
  who: string;
  timeoutMs: number;
  refuseAddress?: (address: string) => Error | null;
}): Promise<OneCertificate> {
  const { pin, who } = options;
  const shown = await shownCertificate(options);
  if (!shown) throw new Error(`No TLS certificate was shown by ${who}.`);
  if (!isPinned(shown, pin)) throw new Error(`TLS fingerprint mismatch for ${who}.`);
  const now = Date.now();
  if (now < Date.parse(shown.validFrom) || now > Date.parse(shown.validTo)) {
    throw new Error(
      `The certificate of ${who} is good from ${shown.validFrom} to ${shown.validTo}, which this computer's clock is outside of. Set the clock, or give the device a new certificate and pair again.`,
    );
  }
  return trustOnly(shown);
}
