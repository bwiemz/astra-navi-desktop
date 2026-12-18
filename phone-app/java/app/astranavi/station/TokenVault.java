package app.astranavi.station;

import android.content.SharedPreferences;

/**
 * Thin package-private facade delegating AndroidKeyStore AES-256-GCM token sealing to the shared
 * zero-XR {@code station-client-core} module ({@link app.astranavi.core.TokenVault}).
 */
final class TokenVault {
    private TokenVault() {}

    static String sealedKey(String plainKey) {
        return app.astranavi.core.TokenVault.sealedKey(plainKey);
    }

    static boolean putToken(SharedPreferences prefs, String plainKey, String token) {
        return app.astranavi.core.TokenVault.putToken(
                prefs, plainKey, token, app.astranavi.core.TokenVault.DEFAULT_PHONE_KEY_ALIAS);
    }

    static String getToken(SharedPreferences prefs, String plainKey) {
        return app.astranavi.core.TokenVault.getToken(
                prefs, plainKey, app.astranavi.core.TokenVault.DEFAULT_PHONE_KEY_ALIAS);
    }

    static void clearToken(SharedPreferences prefs, String plainKey) {
        app.astranavi.core.TokenVault.clearToken(prefs, plainKey);
    }
}
