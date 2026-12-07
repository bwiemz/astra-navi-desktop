package app.astranavi.watch;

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
 * Strictly pinned LAN TLS connector for Wear OS Watch Station.
 * Accepts ONLY private RFC1918 / RFC6598 / link-local IPv4 addresses and an exact 64-hex
 * SHA-256 leaf certificate fingerprint. Never trusts the system CA store.
 */
final class WatchPinnedTls {
    private static final Pattern IPV4_ADDRESS =
            Pattern.compile("^(?:\\d{1,3}\\.){3}\\d{1,3}:\\d{1,5}$");
    private static final Pattern TS_NET =
            Pattern.compile("^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+ts\\.net$");
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");

    private WatchPinnedTls() {}

    static boolean isHomeAddress(String at) {
        if (at == null || at.isEmpty()) return false;
        if (at.indexOf('/') >= 0 || at.indexOf('@') >= 0 || at.indexOf('?') >= 0 || at.indexOf('#') >= 0) {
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
                    if (n[i] > 255) return false;
                }
                int port = Integer.parseInt(halves[1]);
                if (port < 1 || port > 65535) return false;
            } catch (NumberFormatException err) {
                return false;
            }
            return n[0] == 10
                    || (n[0] == 172 && n[1] >= 16 && n[1] <= 31)
                    || (n[0] == 192 && n[1] == 168)
                    || (n[0] == 169 && n[1] == 254)
                    || (n[0] == 100 && n[1] >= 64 && n[1] <= 127)
                    || (n[0] == 127 && n[1] == 0 && n[2] == 0 && n[3] == 1);
        }
        int colon = at.lastIndexOf(':');
        if (colon <= 0 || colon + 1 >= at.length()) return false;
        int port;
        try {
            port = Integer.parseInt(at.substring(colon + 1));
            if (port < 1 || port > 65535) return false;
        } catch (NumberFormatException err) {
            return false;
        }
        String host = at.substring(0, colon);
        if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            return isPrivateIpv6(host.substring(1, host.length() - 1));
        }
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
        if ("::1".equals(h) || "0:0:0:0:0:0:0:1".equals(h)) return true;
        int dc = h.indexOf("::");
        if (dc >= 0 && h.indexOf("::", dc + 2) >= 0) return false;
        String first = h.split(":", -1)[0];
        if (first.length() != 4) return false;
        try {
            int g0 = Integer.parseInt(first, 16);
            return (g0 & 0xFE00) == 0xFC00;
        } catch (NumberFormatException err) {
            return false;
        }
    }

    static HttpsURLConnection openPinned(String address, String expectedHex, String pathAndQuery)
            throws IOException, GeneralSecurityException {
        if (!isHomeAddress(address)) {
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
