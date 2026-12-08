import { BlockList, isIP } from "node:net";

/** True for IPv4 addresses that are not on the public internet. */
export function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, also used by VPN meshes
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
/** Ranges inside the global block that are tunnels or reserved, and can lead back to a private IPv4 address. */
const NOT_REALLY_GLOBAL = new BlockList();
NOT_REALLY_GLOBAL.addSubnet("2002::", 16, "ipv6"); // 6to4
NOT_REALLY_GLOBAL.addSubnet("2001::", 32, "ipv6"); // Teredo
NOT_REALLY_GLOBAL.addSubnet("2001:db8::", 32, "ipv6"); // documentation

/**
 * True only for an address on the public internet. Everything else is refused: this
 * computer, the local network, and every IPv6 form that wraps an IPv4 address (mapped,
 * compatible, NAT64), since those can be made to point anywhere.
 */
export function isPublicIp(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !isPrivateIpv4(address);
  if (kind !== 6) return false;
  return GLOBAL_IPV6.check(address, "ipv6") && !NOT_REALLY_GLOBAL.check(address, "ipv6");
}
