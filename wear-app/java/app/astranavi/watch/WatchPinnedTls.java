package app.astranavi.watch;

import app.astranavi.core.PinnedTls;
import app.astranavi.core.PrivateMeshValidator;
import java.io.IOException;
import java.security.GeneralSecurityException;
import javax.net.ssl.HttpsURLConnection;

/**
 * Thin Wear OS Watch Station TLS facade delegating all private-mesh validation and pre-transmit
 * DER SHA-256 certificate pinning to the shared zero-XR {@code station-client-core} module.
 */
final class WatchPinnedTls {
    private WatchPinnedTls() {}

    static boolean isLinkLocalIpv4(int[] octets) {
        return octets != null && octets.length == 4 && octets[0] == 169 && octets[1] == 254;
    }

    static boolean isHomeAddress(String at) {
        return PrivateMeshValidator.isAllowedPrivateAuthority(at);
    }

    static HttpsURLConnection openPinned(String address, String expectedHex, String pathAndQuery)
            throws IOException, GeneralSecurityException {
        return PinnedTls.openPinned(address, expectedHex, pathAndQuery, 6_000, 12_000);
    }

    static String sha256Hex(byte[] encoded) throws GeneralSecurityException {
        return PinnedTls.sha256Hex(encoded);
    }
}
