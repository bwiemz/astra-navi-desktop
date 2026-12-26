const HOME_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
]);
const HOME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain"];

/**
 * Whether a name (in small letters, without a full stop at its end) leads to this computer or the
 * network it is in. The main process opens no link to one, so the page offers none.
 */
export function isHomeHostname(hostname: string): boolean {
  return HOME_HOSTNAMES.has(hostname) || HOME_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}
