package app.astranavi.station;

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
 * Opens HTTPS connections to the user's station pinned strictly to its paired certificate
 * fingerprint and home-network address. Never trusts any CA store or third-party host.
 */
final class PinnedTls {
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");

    static final class ProbeResult {
        final boolean reachable;
        final boolean tlsPinned;
        final int httpStatus;
        final String detail;

        ProbeResult(boolean reachable, boolean tlsPinned, int httpStatus, String detail) {
            this.reachable = reachable;
            this.tlsPinned = tlsPinned;
            this.httpStatus = httpStatus;
            this.detail = detail;
        }
    }

    private PinnedTls() {}

    static HttpsURLConnection openPinned(String address, String expectedHex, String pathAndQuery)
            throws IOException, GeneralSecurityException {
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address)) {
            throw new IOException("Station address is not on the local network or private mesh.");
        }
        String normalized = PrivateMeshValidator.normalizeFingerprint(expectedHex);
        if (normalized == null || !FINGERPRINT.matcher(normalized).matches()) {
            throw new IOException("Pinned certificate fingerprint is missing.");
        }
        String rawHost = PrivateMeshValidator.extractHostFromAuthority(address);
        final String expectedHost =
                PrivateMeshValidator.stripBrackets(rawHost).toLowerCase(Locale.ROOT);
        String cleanPath = pathAndQuery != null && pathAndQuery.startsWith("/") ? pathAndQuery : "/";

        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new TrustManager[] {pinnedTrustManager(normalized)}, new SecureRandom());

        HttpsURLConnection conn =
                (HttpsURLConnection) URI.create("https://" + address + cleanPath).toURL().openConnection();
        conn.setSSLSocketFactory(ssl.getSocketFactory());
        conn.setHostnameVerifier(
                (hostname, session) ->
                        expectedHost.equals(
                                PrivateMeshValidator.stripBrackets(hostname)
                                        .toLowerCase(Locale.ROOT)));
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        // Each openPinned call creates a fresh pinned SSLContext (so OkHttp cannot pool across
        // calls); closing sockets immediately avoids exhausting Station's per-address door cap.
        conn.setRequestProperty("Connection", "close");
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(15_000);
        return conn;
    }

    /**
     * Runs a live pre-transmit certificate-pinned TLS reachability probe against /api/companion/state
     * (when a Bearer token is present) or /account (during fresh Private Mesh pairing).
     */
    static ProbeResult probeReachability(String address, String expectedHex, String bearerToken) {
        HttpsURLConnection conn = null;
        try {
            boolean hasBearer = bearerToken != null && !bearerToken.trim().isEmpty();
            String path = hasBearer ? "/api/companion/state" : "/account";
            conn = openPinned(address, expectedHex, path);
            conn.setConnectTimeout(5_000);
            conn.setReadTimeout(7_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            if (hasBearer) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
            }
            int status = conn.getResponseCode();
            // Any HTTP response over our pinned SSLContext proves exact 64-hex DER SHA-256 cert match.
            boolean ok = (status >= 200 && status < 300) || status == 401;
            return new ProbeResult(
                    ok,
                    true,
                    status,
                    ok
                            ? ("Pinned TLS verified (HTTP " + status + ")")
                            : ("Station answered HTTP " + status));
        } catch (Exception err) {
            String msg = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();
            return new ProbeResult(false, false, 0, msg);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    static String sha256Hex(byte[] encoded) throws GeneralSecurityException {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(encoded);
        StringBuilder hex = new StringBuilder(64);
        for (byte part : digest) hex.append(String.format(Locale.ROOT, "%02X", part));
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
                    throw new CertificateException("Could not verify certificate fingerprint.", gse);
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };
    }
}
