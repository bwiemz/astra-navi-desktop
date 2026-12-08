package app.astranavi.station;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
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

    /**
     * Opens a raw TLS {@link SSLSocket} strictly pinned to the paired Station's 64-hex DER SHA-256
     * certificate fingerprint and validated private/mesh authority. Performs the TLS handshake and
     * re-verifies the peer certificate pin before returning so zero application bytes are ever sent
     * to an unpinned host.
     */
    static SSLSocket openPinnedSocket(
            String address, String expectedHex, int connectTimeoutMs, int readTimeoutMs)
            throws IOException, GeneralSecurityException {
        if (!PrivateMeshValidator.isAllowedPrivateAuthority(address)) {
            throw new IOException("Station address is not on the local network or private mesh.");
        }
        String normalized = PrivateMeshValidator.normalizeFingerprint(expectedHex);
        if (normalized == null || !FINGERPRINT.matcher(normalized).matches()) {
            throw new IOException("Pinned certificate fingerprint is missing.");
        }
        String rawHost = PrivateMeshValidator.extractHostFromAuthority(address);
        String expectedHost =
                PrivateMeshValidator.stripBrackets(rawHost).toLowerCase(Locale.ROOT);
        int port = extractPortFromAuthority(address);
        if (expectedHost.isEmpty() || port < 1 || port > 65535) {
            throw new IOException("Station authority host or port is invalid.");
        }

        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new TrustManager[] {pinnedTrustManager(normalized)}, new SecureRandom());

        SSLSocket socket = (SSLSocket) ssl.getSocketFactory().createSocket();
        try {
            socket.setTcpNoDelay(true);
            if (PrivateMeshValidator.isTailscaleMagicDns(expectedHost)) {
                SSLParameters params = socket.getSSLParameters();
                params.setServerNames(Collections.singletonList(new SNIHostName(expectedHost)));
                socket.setSSLParameters(params);
            }
            socket.connect(new InetSocketAddress(expectedHost, port), connectTimeoutMs);
            socket.setSoTimeout(readTimeoutMs);
            socket.startHandshake();
            Certificate[] peerCerts = socket.getSession().getPeerCertificates();
            if (peerCerts == null
                    || peerCerts.length == 0
                    || !(peerCerts[0] instanceof X509Certificate)) {
                throw new CertificateException("Missing peer X.509 certificate after handshake.");
            }
            String actual = sha256Hex(((X509Certificate) peerCerts[0]).getEncoded());
            if (!MessageDigest.isEqual(
                    normalized.getBytes(StandardCharsets.US_ASCII),
                    actual.getBytes(StandardCharsets.US_ASCII))) {
                throw new CertificateException("Station certificate fingerprint mismatch.");
            }
            return socket;
        } catch (IOException | GeneralSecurityException | RuntimeException err) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // best-effort teardown
            }
            throw err;
        }
    }

    private static int extractPortFromAuthority(String authority) {
        if (authority == null || authority.isEmpty()) return -1;
        int colon = authority.startsWith("[") ? authority.indexOf("]:") : authority.lastIndexOf(':');
        if (colon < 0) return -1;
        String portStr =
                authority.startsWith("[")
                        ? authority.substring(colon + 2)
                        : authority.substring(colon + 1);
        try {
            return Integer.parseInt(portStr);
        } catch (NumberFormatException err) {
            return -1;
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
                    if (!MessageDigest.isEqual(
                            expectedHex.getBytes(StandardCharsets.US_ASCII),
                            actual.getBytes(StandardCharsets.US_ASCII))) {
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
