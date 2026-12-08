package app.astranavi.watch;

import android.util.Log;
import java.io.IOException;
import java.net.URI;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Strictly pinned LAN / Private Mesh TLS connector for Wear OS Watch Station.
 * Accepts ONLY private RFC1918 (10/8, 172.16/12, 192.168/16), Tailscale CGNAT (100.64/10),
 * ULA IPv6 (fc00::/7, including fd7a:115c:a1e0::/48), loopback (127.0.0.1 / ::1), and valid
 * *.ts.net MagicDNS hosts, always paired with an exact 64-hex DER SHA-256 leaf certificate
 * fingerprint. Rejects link-local 169.254.0.0/16 and fe80::/10, and never trusts the system CA
 * store.
 */
final class WatchPinnedTls {
    private static final String TAG = "AstraWatchTls";
    private static final Pattern IPV4_ADDRESS =
            Pattern.compile("^(?:\\d{1,3}\\.){3}\\d{1,3}:\\d{1,5}$");
    private static final Pattern TS_NET =
            Pattern.compile("^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+ts\\.net$");
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");

    private WatchPinnedTls() {}

    static boolean isLinkLocalIpv4(int[] octets) {
        return octets != null && octets.length == 4 && octets[0] == 169 && octets[1] == 254;
    }

    static boolean isHomeAddress(String at) {
        if (at == null || at.isEmpty()) return false;
        if (at.indexOf('/') >= 0
                || at.indexOf('@') >= 0
                || at.indexOf('?') >= 0
                || at.indexOf('#') >= 0
                || at.indexOf(' ') >= 0) {
            return false;
        }
        if (IPV4_ADDRESS.matcher(at).matches()) {
            String[] halves = at.split(":");
            String[] parts = halves[0].split("\\.");
            int[] n = new int[4];
            try {
                for (int i = 0; i < 4; i++) {
                    if (parts[i].length() > 1 && parts[i].startsWith("0")) return false;
                    n[i] = Integer.parseInt(parts[i]);
                    if (n[i] < 0 || n[i] > 255) return false;
                }
                if (halves[1].length() > 1 && halves[1].startsWith("0")) return false;
                int port = Integer.parseInt(halves[1]);
                if (port < 1 || port > 65535) return false;
            } catch (NumberFormatException err) {
                return false;
            }
            // Reject link-local 169.254.0.0/16 (including cloud metadata 169.254.169.254).
            if (isLinkLocalIpv4(n)) return false;
            return n[0] == 10
                    || (n[0] == 172 && n[1] >= 16 && n[1] <= 31)
                    || (n[0] == 192 && n[1] == 168)
                    || (n[0] == 100 && n[1] >= 64 && n[1] <= 127)
                    || (n[0] == 127 && n[1] == 0 && n[2] == 0 && n[3] == 1);
        }
        int colon = at.lastIndexOf(':');
        if (colon <= 0 || colon + 1 >= at.length()) return false;
        String portStr = at.substring(colon + 1);
        if (portStr.length() > 5 || (portStr.length() > 1 && portStr.startsWith("0"))) return false;
        int port;
        try {
            port = Integer.parseInt(portStr);
            if (port < 1 || port > 65535) return false;
        } catch (NumberFormatException err) {
            return false;
        }
        String host = at.substring(0, colon);
        if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            return isPrivateIpv6(host.substring(1, host.length() - 1));
        }
        if (host.indexOf(':') >= 0) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return lower.length() <= 253 && TS_NET.matcher(lower).matches();
    }

    private static boolean isPrivateIpv6(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        String h = raw.toLowerCase(Locale.ROOT);
        if (h.indexOf('%') >= 0 || h.indexOf('.') >= 0) return false;
        for (int i = 0; i < h.length(); i++) {
            char c = h.charAt(i);
            boolean ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || c == ':';
            if (!ok) return false;
        }
        int[] groups = parseIpv6Groups(h);
        if (groups == null) return false;
        // Explicitly reject IPv6 link-local fe80::/10.
        if ((groups[0] & 0xFFC0) == 0xFE80) return false;
        // Loopback ::1
        boolean isLoopback = true;
        for (int i = 0; i < 7; i++) {
            if (groups[i] != 0) {
                isLoopback = false;
                break;
            }
        }
        if (isLoopback && groups[7] == 1) return true;
        // ULA fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48)
        return (groups[0] & 0xFE00) == 0xFC00;
    }

    private static int[] parseIpv6Groups(String addr) {
        int doubleColon = addr.indexOf("::");
        if (doubleColon >= 0 && addr.indexOf("::", doubleColon + 2) >= 0) {
            return null;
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
        idx += 8 - leftParts.length - rightParts.length;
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

    static HttpsURLConnection openPinned(String address, String expectedHex, String pathAndQuery)
            throws IOException, GeneralSecurityException {
        if (!isHomeAddress(address)) {
            Log.w(TAG, "Rejected disallowed station address");
            throw new IOException("Station address is not on the local network.");
        }
        String normalized =
                expectedHex == null ? "" : expectedHex.replace(":", "").toUpperCase(Locale.ROOT);
        if (!FINGERPRINT.matcher(normalized).matches()) {
            throw new IOException("Pinned certificate fingerprint is missing.");
        }
        int colon = address.lastIndexOf(':');
        String rawHost = colon > 0 ? address.substring(0, colon) : address;
        final String expectedHost = stripBrackets(rawHost).toLowerCase(Locale.ROOT);
        String cleanPath = pathAndQuery != null && pathAndQuery.startsWith("/") ? pathAndQuery : "/";

        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new TrustManager[] {pinnedTrustManager(normalized)}, new SecureRandom());

        HttpsURLConnection conn =
                (HttpsURLConnection)
                        URI.create("https://" + address + cleanPath).toURL().openConnection();
        conn.setSSLSocketFactory(ssl.getSocketFactory());
        conn.setHostnameVerifier(
                (hostname, session) ->
                        expectedHost.equals(stripBrackets(hostname).toLowerCase(Locale.ROOT)));
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        // Each openPinned call creates a fresh pinned SSLContext; close immediately so idle
        // watch sockets never exhaust Station's per-address connection budget.
        conn.setRequestProperty("Connection", "close");
        conn.setConnectTimeout(6_000);
        conn.setReadTimeout(12_000);
        return conn;
    }

    private static String stripBrackets(String host) {
        if (host == null) return "";
        if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            return host.substring(1, host.length() - 1);
        }
        return host;
    }

    static String sha256Hex(byte[] encoded) throws GeneralSecurityException {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(encoded);
        StringBuilder hex = new StringBuilder(64);
        for (byte b : digest) hex.append(String.format(Locale.ROOT, "%02X", b));
        return hex.toString();
    }

    private static X509TrustManager pinnedTrustManager(final String expectedHex) {
        return new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                throw new CertificateException("Client certificates are not accepted.");
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType)
                    throws CertificateException {
                if (chain == null || chain.length == 0 || chain[0] == null) {
                    throw new CertificateException("Empty server certificate chain.");
                }
                try {
                    String actual = sha256Hex(chain[0].getEncoded());
                    if (!expectedHex.equals(actual)) {
                        throw new CertificateException("Station certificate fingerprint mismatch.");
                    }
                } catch (CertificateException ce) {
                    throw ce;
                } catch (GeneralSecurityException gse) {
                    throw new CertificateException("Certificate fingerprint check failed.", gse);
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
    }
}
