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
    private static final Pattern ADDRESS =
            Pattern.compile("^(?:\\d{1,3}\\.){3}\\d{1,3}:\\d{2,5}$");
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");

    private WatchPinnedTls() {}

    static boolean isHomeAddress(String at) {
        if (at == null || !ADDRESS.matcher(at).matches()) return false;
        String[] halves = at.split(":");
        String[] parts = halves[0].split("\\.");
        int[] n = new int[4];
        try {
            for (int i = 0; i < 4; i++) {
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
                || (n[0] == 100 && n[1] >= 64 && n[1] <= 127);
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
        String expectedHost = colon > 0 ? address.substring(0, colon) : address;
        String cleanPath = pathAndQuery != null && pathAndQuery.startsWith("/") ? pathAndQuery : "/";

        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new TrustManager[] {pinnedTrustManager(normalized)}, new SecureRandom());

        HttpsURLConnection conn =
                (HttpsURLConnection)
                        URI.create("https://" + address + cleanPath).toURL().openConnection();
        conn.setSSLSocketFactory(ssl.getSocketFactory());
        conn.setHostnameVerifier((hostname, session) -> expectedHost.equals(hostname));
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        conn.setConnectTimeout(6_000);
        conn.setReadTimeout(12_000);
        return conn;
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
