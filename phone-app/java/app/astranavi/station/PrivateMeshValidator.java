package app.astranavi.station;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import java.net.URI;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Fail-closed validator for Tailscale / WireGuard Private Mesh endpoints and deep links.
 *
 * Security invariants:
 * - Zero raw-subnet trust: every Private Mesh config or deep link MUST supply a valid 64-hex
 *   DER SHA-256 certificate fingerprint.
 * - Accepts ONLY https:// endpoints targeting private mesh addresses:
 *   Tailscale CGNAT (100.64.0.0/10), Tailscale MagicDNS (*.ts.net), WireGuard / LAN RFC1918
 *   (10/8, 172.16/12, 192.168/16), ULA IPv6 (fc00::/7), or loopback (127.0.0.1 / ::1).
 * - Rejects link-local (169.254.0.0/16, fe80::/10), cleartext http://, public hosts/IPs,
 *   userinfo, paths, queries, fragments, or malformed ports/fingerprints.
 */
final class PrivateMeshValidator {
    private static final Pattern FINGERPRINT_64 = Pattern.compile("^[0-9A-F]{64}$");
    private static final Pattern IPV4 = Pattern.compile("^(?:\\d{1,3}\\.){3}\\d{1,3}$");
    private static final Pattern TS_NET =
            Pattern.compile(
                    "^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+ts\\.net$");
    private static final Pattern PAIRING_TOKEN = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");

    static final class MeshTarget {
        final String authority;
        final String host;
        final int port;
        final String fingerprint;
        final String meshType;
        final String token;
        final String httpsUrl;

        MeshTarget(
                String authority,
                String host,
                int port,
                String fingerprint,
                String meshType,
                String token) {
            this.authority = authority;
            this.host = host;
            this.port = port;
            this.fingerprint = fingerprint;
            this.meshType = meshType;
            this.token = token;
            this.httpsUrl = "https://" + authority;
        }
    }

    static final class ParseResult {
        final boolean ok;
        final MeshTarget target;
        final String error;

        private ParseResult(boolean ok, MeshTarget target, String error) {
            this.ok = ok;
            this.target = target;
            this.error = error;
        }

        static ParseResult ok(MeshTarget target) {
            return new ParseResult(true, target, null);
        }

        static ParseResult fail(String error) {
            return new ParseResult(false, null, error);
        }
    }

    private PrivateMeshValidator() {}

    static String normalizeFingerprint(String raw) {
        if (raw == null) return null;
        String cleaned = raw.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
        return FINGERPRINT_64.matcher(cleaned).matches() ? cleaned : null;
    }

    static boolean isTailscaleCgnatIpv4(String host) {
        int[] n = parseIpv4Octets(host);
        return n != null && n[0] == 100 && n[1] >= 64 && n[1] <= 127;
    }

    static boolean isTailscaleMagicDns(String host) {
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return lower.length() <= 253 && TS_NET.matcher(lower).matches();
    }

    static boolean isTailscaleHost(String host) {
        return isTailscaleCgnatIpv4(host) || isTailscaleMagicDns(host);
    }

    static boolean isRfc1918Ipv4(String host) {
        int[] n = parseIpv4Octets(host);
        if (n == null) return false;
        return n[0] == 10
                || (n[0] == 172 && n[1] >= 16 && n[1] <= 31)
                || (n[0] == 192 && n[1] == 168);
    }

    static boolean isLoopbackIpv4(String host) {
        int[] n = parseIpv4Octets(host);
        return n != null && n[0] == 127 && n[1] == 0 && n[2] == 0 && n[3] == 1;
    }

    static boolean isLinkLocalIpv4(String host) {
        int[] n = parseIpv4Octets(host);
        return n != null && n[0] == 169 && n[1] == 254;
    }

    static boolean isPrivateOrLoopbackIpv4(String host) {
        if (isLinkLocalIpv4(host)) return false;
        return isRfc1918Ipv4(host)
                || isTailscaleCgnatIpv4(host)
                || isLoopbackIpv4(host);
    }

    static boolean isPrivateOrLoopbackIpv6(String rawHost) {
        if (rawHost == null || rawHost.isEmpty()) return false;
        String h = stripBrackets(rawHost).toLowerCase(Locale.ROOT);
        // Reject zone IDs, IPv4-mapped literals, or non-hex/colon characters.
        if (h.indexOf('%') >= 0 || h.indexOf('.') >= 0) return false;
        for (int i = 0; i < h.length(); i++) {
            char ch = h.charAt(i);
            boolean hex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || ch == ':';
            if (!hex) return false;
        }
        int[] groups = parseIpv6Groups(h);
        if (groups == null) return false;
        // Loopback ::1
        boolean isLoopback = true;
        for (int i = 0; i < 7; i++) {
            if (groups[i] != 0) {
                isLoopback = false;
                break;
            }
        }
        if (isLoopback && groups[7] == 1) return true;
        // Reject link-local fe80::/10 explicitly
        if ((groups[0] & 0xFFC0) == 0xFE80) return false;
        // ULA fc00::/7 (fc00..fdff)
        return (groups[0] & 0xFE00) == 0xFC00;
    }

    static boolean isAllowedPrivateHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String bare = stripBrackets(host);
        return isPrivateOrLoopbackIpv4(bare)
                || isTailscaleMagicDns(bare)
                || isPrivateOrLoopbackIpv6(bare);
    }

    static boolean isAllowedPrivateAuthority(String authority) {
        if (authority == null || authority.isEmpty()) return false;
        if (authority.indexOf('/') >= 0
                || authority.indexOf('@') >= 0
                || authority.indexOf('?') >= 0
                || authority.indexOf('#') >= 0
                || authority.indexOf(' ') >= 0) {
            return false;
        }
        String host;
        String portStr;
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            if (close <= 1 || close + 2 >= authority.length() || authority.charAt(close + 1) != ':') {
                return false;
            }
            host = authority.substring(1, close);
            portStr = authority.substring(close + 2);
            if (!isPrivateOrLoopbackIpv6(host)) return false;
        } else {
            int colon = authority.lastIndexOf(':');
            if (colon <= 0 || colon != authority.indexOf(':') || colon + 1 >= authority.length()) {
                return false;
            }
            host = authority.substring(0, colon);
            portStr = authority.substring(colon + 1);
            if (!isPrivateOrLoopbackIpv4(host) && !isTailscaleMagicDns(host)) return false;
        }
        int port = parsePort(portStr);
        return port >= 1 && port <= 65535;
    }

    /**
     * Tailscale CGNAT and MagicDNS endpoints MUST NEVER rely on unpinned subnet trust;
     * they always require an explicit 64-hex DER SHA-256 certificate fingerprint.
     */
    static boolean requiresExplicitPinAuthority(String authority) {
        String host = extractHostFromAuthority(authority);
        return host != null && isTailscaleHost(host);
    }

    static String extractHostFromAuthority(String authority) {
        if (authority == null || authority.isEmpty()) return null;
        if (authority.startsWith("[")) {
            int close = authority.indexOf(']');
            return close > 1 ? authority.substring(1, close) : null;
        }
        int colon = authority.lastIndexOf(':');
        return colon > 0 ? authority.substring(0, colon) : authority;
    }

    static String stripBrackets(String host) {
        if (host == null) return "";
        if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            return host.substring(1, host.length() - 1);
        }
        return host;
    }

    /**
     * Passive, zero-packet local OS check for whether a VPN tunnel (such as Tailscale or WireGuard)
     * is currently active on this phone. Used strictly as a UX hint — never grants subnet trust.
     */
    static boolean isActiveVpnTransport(Context context) {
        if (context == null) return false;
        try {
            ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
            if (cm == null) return false;
            Network active = cm.getActiveNetwork();
            if (active != null) {
                NetworkCapabilities activeCaps = cm.getNetworkCapabilities(active);
                if (activeCaps != null
                        && activeCaps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                    return true;
                }
            }
            @SuppressWarnings("deprecation")
            Network[] all = cm.getAllNetworks();
            if (all != null) {
                for (Network net : all) {
                    if (net == null) continue;
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                        return true;
                    }
                }
            }
        } catch (RuntimeException ignored) {
            return false;
        }
        return false;
    }

    /**
     * Parses and validates a raw {@code astranavi://pair-mesh?...} string (e.g. from QR scan)
     * fail-closed. Rejects empty/oversized inputs, fragments, cleartext {@code http://}, link-local
     * addresses, missing/invalid 64-hex TLS fingerprints, and long-lived bearer tokens.
     */
    static ParseResult parsePairMeshDeepLink(String rawUri) {
        if (rawUri == null) return ParseResult.fail("Missing deep link.");
        String trimmed = rawUri.trim();
        if (trimmed.isEmpty() || trimmed.length() > 2048) {
            return ParseResult.fail("Malformed pair-mesh deep link.");
        }
        if (trimmed.indexOf('#') >= 0) {
            return ParseResult.fail("Fragments are not permitted in pair-mesh deep links.");
        }
        return parsePairMeshUri(Uri.parse(trimmed));
    }

    static ParseResult parsePairMeshUri(Uri uri) {
        if (uri == null) return ParseResult.fail("Missing deep link.");
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!"astranavi".equals(scheme) || !"pair-mesh".equals(host)) {
            return ParseResult.fail("Unsupported deep link scheme or host.");
        }
        if (uri.getUserInfo() != null && !uri.getUserInfo().isEmpty()) {
            return ParseResult.fail("Userinfo is not permitted in pair-mesh deep links.");
        }
        if (uri.getPort() != -1) {
            return ParseResult.fail("Port is not permitted on the pair-mesh deep link authority.");
        }
        String path = uri.getPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) {
            return ParseResult.fail("Extra path segments are not permitted in pair-mesh deep links.");
        }
        if (uri.getFragment() != null && !uri.getFragment().isEmpty()) {
            return ParseResult.fail("Fragments are not permitted in pair-mesh deep links.");
        }
        return validateMeshConfig(
                uri.getQueryParameter("addr"),
                uri.getQueryParameter("fp"),
                uri.getQueryParameter("mesh"),
                uri.getQueryParameter("token"));
    }

    static ParseResult validateMeshConfig(
            String rawAddr, String rawFp, String rawMesh, String rawToken) {
        if (rawAddr == null || rawAddr.trim().isEmpty()) {
            return ParseResult.fail("Private mesh endpoint URL (https://...) is required.");
        }
        String trimmedAddr = rawAddr.trim();
        if (!trimmedAddr.toLowerCase(Locale.ROOT).startsWith("https://")) {
            return ParseResult.fail("Private mesh endpoint must use https:// (cleartext rejected).");
        }
        URI parsed;
        try {
            parsed = URI.create(trimmedAddr);
        } catch (IllegalArgumentException err) {
            return ParseResult.fail("Malformed private mesh endpoint URL.");
        }
        if (!"https".equalsIgnoreCase(parsed.getScheme())) {
            return ParseResult.fail("Private mesh endpoint must use https://.");
        }
        if (parsed.getRawUserInfo() != null && !parsed.getRawUserInfo().isEmpty()) {
            return ParseResult.fail("Userinfo is not permitted in mesh endpoint URLs.");
        }
        String path = parsed.getRawPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) {
            return ParseResult.fail("Path segments are not permitted in mesh endpoint URLs.");
        }
        if (parsed.getRawQuery() != null || parsed.getRawFragment() != null) {
            return ParseResult.fail("Query or fragment is not permitted inside addr.");
        }
        String rawHost = parsed.getHost();
        if (rawHost == null || rawHost.isEmpty()) {
            return ParseResult.fail("Private mesh endpoint is missing a host.");
        }
        String bareHost = stripBrackets(rawHost).toLowerCase(Locale.ROOT);
        // Never permit link-local 169.254.0.0/16 (including cloud metadata 169.254.169.254) on Private Mesh.
        if (isLinkLocalIpv4(bareHost)) {
            return ParseResult.fail("Link-local 169.254.0.0/16 addresses are not permitted for Private Mesh.");
        }
        if (!isAllowedPrivateHost(bareHost)) {
            return ParseResult.fail(
                    "Host must be a private Tailscale (100.64.0.0/10, *.ts.net), WireGuard/RFC1918, ULA IPv6, or loopback address.");
        }
        int port = parsed.getPort();
        if (port == -1) {
            // Check whether caller wrote an invalid explicit port like :0 or :99999
            String rawAuth = parsed.getRawAuthority();
            if (rawAuth != null) {
                int colon = rawAuth.startsWith("[") ? rawAuth.indexOf("]:") : rawAuth.indexOf(':');
                if (colon >= 0) {
                    return ParseResult.fail("Private mesh port must be between 1 and 65535.");
                }
            }
            port = 443;
        }
        if (port < 1 || port > 65535) {
            return ParseResult.fail("Private mesh port must be between 1 and 65535.");
        }

        // Strict fail-closed TLS pin requirement: ZERO raw-subnet trust!
        String normalizedFp = normalizeFingerprint(rawFp);
        if (normalizedFp == null) {
            return ParseResult.fail(
                    "A valid 64-hex DER SHA-256 certificate fingerprint (fp) is strictly required for Private Mesh.");
        }

        String meshType;
        if (rawMesh == null || rawMesh.trim().isEmpty()) {
            meshType = isTailscaleHost(bareHost) ? "tailscale" : "wireguard";
        } else {
            String m = rawMesh.trim().toLowerCase(Locale.ROOT);
            if (!"tailscale".equals(m) && !"wireguard".equals(m)) {
                return ParseResult.fail("Mesh type must be 'tailscale' or 'wireguard'.");
            }
            meshType = m;
        }

        if ("tailscale".equals(meshType)) {
            boolean okTailscale =
                    isTailscaleHost(bareHost)
                            || isPrivateOrLoopbackIpv6(bareHost)
                            || isLoopbackIpv4(bareHost);
            if (!okTailscale) {
                return ParseResult.fail(
                        "Tailscale mesh requires a 100.64.0.0/10, *.ts.net, ULA IPv6, or loopback host.");
            }
        } else {
            boolean okWireguard =
                    isRfc1918Ipv4(bareHost)
                            || isTailscaleCgnatIpv4(bareHost)
                            || isPrivateOrLoopbackIpv6(bareHost)
                            || isLoopbackIpv4(bareHost);
            if (!okWireguard) {
                return ParseResult.fail(
                        "WireGuard mesh requires an RFC1918, 100.64.0.0/10, ULA IPv6, or loopback host.");
            }
        }

        String token = null;
        if (rawToken != null && !rawToken.trim().isEmpty()) {
            String t = rawToken.trim();
            String lowerTok = t.toLowerCase(Locale.ROOT);
            if (!PAIRING_TOKEN.matcher(t).matches()
                    || lowerTok.startsWith("bearer")
                    || lowerTok.startsWith("astra_tok_")) {
                return ParseResult.fail(
                        "Pairing token must be a short-lived one-time pairing code (long-lived Bearer/astra_tok tokens rejected).");
            }
            token = t;
        }

        String authority =
                isPrivateOrLoopbackIpv6(bareHost)
                        ? ("[" + bareHost + "]:" + port)
                        : (bareHost + ":" + port);
        if (!isAllowedPrivateAuthority(authority)) {
            return ParseResult.fail("Private mesh authority failed validation.");
        }
        return ParseResult.ok(new MeshTarget(authority, bareHost, port, normalizedFp, meshType, token));
    }

    private static int[] parseIpv4Octets(String host) {
        if (host == null || !IPV4.matcher(host).matches()) return null;
        String[] parts = host.split("\\.");
        if (parts.length != 4) return null;
        int[] n = new int[4];
        try {
            for (int i = 0; i < 4; i++) {
                if (parts[i].length() > 1 && parts[i].startsWith("0")) return null;
                n[i] = Integer.parseInt(parts[i]);
                if (n[i] < 0 || n[i] > 255) return null;
            }
        } catch (NumberFormatException err) {
            return null;
        }
        return n;
    }

    private static int parsePort(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 5) return -1;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < '0' || c > '9') return -1;
        }
        try {
            return Integer.parseInt(raw);
        } catch (NumberFormatException err) {
            return -1;
        }
    }

    private static int[] parseIpv6Groups(String addr) {
        int doubleColon = addr.indexOf("::");
        if (doubleColon >= 0 && addr.indexOf("::", doubleColon + 2) >= 0) {
            return null; // At most one :: compression allowed
        }
        String[] leftParts;
        String[] rightParts;
        if (doubleColon >= 0) {
            String left = addr.substring(0, doubleColon);
            String right = addr.substring(doubleColon + 2);
            leftParts = left.isEmpty() ? new String[0] : left.split(":", -1);
            rightParts = right.isEmpty() ? new String[0] : right.split(":", -1);
            if (leftParts.length + rightParts.length >= 8) return null;
        } else {
            leftParts = addr.split(":", -1);
            rightParts = new String[0];
            if (leftParts.length != 8) return null;
        }
        int[] out = new int[8];
        int idx = 0;
        for (String p : leftParts) {
            int val = parseHextet(p);
            if (val < 0) return null;
            out[idx++] = val;
        }
        int zeros = 8 - leftParts.length - rightParts.length;
        idx += zeros;
        for (String p : rightParts) {
            int val = parseHextet(p);
            if (val < 0) return null;
            out[idx++] = val;
        }
        return out;
    }

    private static int parseHextet(String s) {
        if (s == null || s.isEmpty() || s.length() > 4) return -1;
        try {
            int v = Integer.parseInt(s, 16);
            return (v >= 0 && v <= 0xFFFF) ? v : -1;
        } catch (NumberFormatException err) {
            return -1;
        }
    }
}
