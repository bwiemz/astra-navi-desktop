package app.astranavi.station;

import android.content.Context;
import android.net.Uri;

/**
 * Thin package-private facade delegating fail-closed Private Mesh validation to the shared zero-XR
 * {@code station-client-core} module ({@link app.astranavi.core.PrivateMeshValidator}).
 */
final class PrivateMeshValidator {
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

    private static ParseResult wrap(app.astranavi.core.PrivateMeshValidator.ParseResult res) {
        if (!res.ok || res.target == null) {
            return ParseResult.fail(res.error);
        }
        app.astranavi.core.PrivateMeshValidator.MeshTarget t = res.target;
        return ParseResult.ok(
                new MeshTarget(t.authority, t.host, t.port, t.fingerprint, t.meshType, t.token));
    }

    static String normalizeFingerprint(String raw) {
        return app.astranavi.core.PrivateMeshValidator.normalizeFingerprint(raw);
    }

    static boolean isTailscaleCgnatIpv4(String host) {
        return app.astranavi.core.PrivateMeshValidator.isTailscaleCgnatIpv4(host);
    }

    static boolean isTailscaleMagicDns(String host) {
        return app.astranavi.core.PrivateMeshValidator.isTailscaleMagicDns(host);
    }

    static boolean isTailscaleHost(String host) {
        return app.astranavi.core.PrivateMeshValidator.isTailscaleHost(host);
    }

    static boolean isRfc1918Ipv4(String host) {
        return app.astranavi.core.PrivateMeshValidator.isRfc1918Ipv4(host);
    }

    static boolean isLoopbackIpv4(String host) {
        return app.astranavi.core.PrivateMeshValidator.isLoopbackIpv4(host);
    }

    static boolean isLinkLocalIpv4(String host) {
        return app.astranavi.core.PrivateMeshValidator.isLinkLocalIpv4(host);
    }

    static boolean isPrivateOrLoopbackIpv4(String host) {
        return app.astranavi.core.PrivateMeshValidator.isPrivateOrLoopbackIpv4(host);
    }

    static boolean isPrivateOrLoopbackIpv6(String rawHost) {
        return app.astranavi.core.PrivateMeshValidator.isPrivateOrLoopbackIpv6(rawHost);
    }

    static boolean isAllowedPrivateHost(String host) {
        return app.astranavi.core.PrivateMeshValidator.isAllowedPrivateHost(host);
    }

    static boolean isAllowedPrivateAuthority(String authority) {
        return app.astranavi.core.PrivateMeshValidator.isAllowedPrivateAuthority(authority);
    }

    static boolean requiresExplicitPinAuthority(String authority) {
        return app.astranavi.core.PrivateMeshValidator.requiresExplicitPinAuthority(authority);
    }

    static String extractHostFromAuthority(String authority) {
        return app.astranavi.core.PrivateMeshValidator.extractHostFromAuthority(authority);
    }

    static String stripBrackets(String host) {
        return app.astranavi.core.PrivateMeshValidator.stripBrackets(host);
    }

    static boolean isActiveVpnTransport(Context context) {
        return app.astranavi.core.PrivateMeshValidator.isActiveVpnTransport(context);
    }

    static ParseResult parsePairMeshDeepLink(String rawUri) {
        return wrap(app.astranavi.core.PrivateMeshValidator.parsePairMeshDeepLink(rawUri));
    }

    static ParseResult parsePairMeshUri(Uri uri) {
        return wrap(app.astranavi.core.PrivateMeshValidator.parsePairMeshUri(uri));
    }

    static ParseResult validateMeshConfig(
            String rawAddr, String rawFp, String rawMesh, String rawToken) {
        return wrap(
                app.astranavi.core.PrivateMeshValidator.validateMeshConfig(
                        rawAddr, rawFp, rawMesh, rawToken));
    }
}
