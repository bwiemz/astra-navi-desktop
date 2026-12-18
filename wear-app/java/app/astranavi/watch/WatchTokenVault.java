package app.astranavi.watch;

import android.content.SharedPreferences;
import app.astranavi.core.TokenVault;

/**
 * Thin Wear OS Watch Station token vault facade delegating AndroidKeyStore AES-256-GCM sealing to
 * the shared zero-XR {@code station-client-core} module ({@link TokenVault}).
 */
final class WatchTokenVault {
    private WatchTokenVault() {}

    static String sealedKey(String plainKey) {
        return TokenVault.sealedKey(plainKey);
    }

    static boolean putToken(SharedPreferences prefs, String plainKey, String token) {
        return TokenVault.putToken(prefs, plainKey, token, TokenVault.DEFAULT_WATCH_KEY_ALIAS);
    }

    static String getToken(SharedPreferences prefs, String plainKey) {
        return TokenVault.getToken(prefs, plainKey, TokenVault.DEFAULT_WATCH_KEY_ALIAS);
    }

    static void clearToken(SharedPreferences prefs, String plainKey) {
        TokenVault.clearToken(prefs, plainKey);
    }
}
