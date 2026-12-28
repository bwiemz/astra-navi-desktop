import { trustPinned, type OneCertificate } from "../../src/core/pinnedCertificate.ts";

/**
 * The stations a test has started, by the port each answers on. Their certificates are made by
 * themselves, so no authority vouches for them; a test's requests trust exactly the one whose
 * fingerprint the station gives (what his PC shows when a phone is paired), and TLS refuses the
 * connection when anything else answers on the port.
 */
const trusted = new Map<number, OneCertificate>();

/** Trust in the one certificate with this fingerprint, which must be the one shown on `port`. */
export function trustFingerprint(port: number, fingerprint: string): Promise<OneCertificate> {
  return trustPinned({
    host: "127.0.0.1",
    port,
    pin: Buffer.from(fingerprint.replaceAll(":", ""), "hex"),
    who: `the station on port ${port}`,
    timeoutMs: 20_000,
  });
}

/** Called once a station runs, before the first request to it. */
export async function trustStation(
  station: { readonly port: number; fingerprint(): string | null } | null,
): Promise<void> {
  if (!station?.port) throw new Error("The station does not run.");
  trusted.set(station.port, await trustFingerprint(station.port, station.fingerprint() ?? ""));
}

/** The TLS options of a request to the station on `port`. */
export function trustedOn(port: number): OneCertificate {
  const trust = trusted.get(port);
  if (!trust) throw new Error(`No station on port ${port} was given to trustStation.`);
  return trust;
}
