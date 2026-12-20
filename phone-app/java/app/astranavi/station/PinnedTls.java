package app.astranavi.station;

import java.io.IOException;
import java.security.GeneralSecurityException;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;

/**
 * Thin package-private facade delegating all pre-transmit DER SHA-256 certificate pinning to the
 * shared zero-XR {@code station-client-core} module ({@link app.astranavi.core.PinnedTls}).
 */
final class PinnedTls {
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
        return app.astranavi.core.PinnedTls.openPinned(address, expectedHex, pathAndQuery);
    }

    static ProbeResult probeReachability(String address, String expectedHex, String bearerToken) {
        app.astranavi.core.PinnedTls.ProbeResult res =
                app.astranavi.core.PinnedTls.probeReachability(address, expectedHex, bearerToken);
        return new ProbeResult(res.reachable, res.tlsPinned, res.httpStatus, res.detail);
    }

    static SSLSocket openPinnedSocket(
            String address, String expectedHex, int connectTimeoutMs, int readTimeoutMs)
            throws IOException, GeneralSecurityException {
        return app.astranavi.core.PinnedTls.openPinnedSocket(
                address, expectedHex, connectTimeoutMs, readTimeoutMs);
    }

    static String sha256Hex(byte[] encoded) throws GeneralSecurityException {
        return app.astranavi.core.PinnedTls.sha256Hex(encoded);
    }
}
