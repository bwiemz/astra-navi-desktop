package app.astranavi.core;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Shared zero-XR AndroidKeyStore AES-256-GCM vault for Station bearer and session tokens across
 * Phone, Wear OS, and Android XR clients.
 *
 * <p>Security invariants:
 * <ul>
 *   <li>Master AES-256 key lives solely inside {@code AndroidKeyStore} (never exported).
 *   <li>Every write uses a fresh 12-byte random GCM IV, binds {@code plainKey} as GCM AAD,
 *       stores {@code Base64(iv || ciphertext || tag)} under {@code <plainKey>_sealed}, and
 *       atomically removes any plaintext {@code <plainKey>} via {@code commit()}.
 *   <li>Fails closed if AndroidKeyStore is unavailable: never writes plaintext tokens to disk.
 * </ul>
 */
public final class TokenVault {
    private static final String TAG = "AstraTokenVault";
    private static final String KEYSTORE = "AndroidKeyStore";
    public static final String DEFAULT_PHONE_KEY_ALIAS = "astranavi-token-vault-v1";
    public static final String DEFAULT_WATCH_KEY_ALIAS = "astranavi-watch-token-vault-v1";
    public static final String DEFAULT_XR_KEY_ALIAS = "astranavi-xr-token-vault-v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String SEALED_SUFFIX = "_sealed";
    private static final int KEY_SIZE_BITS = 256;
    private static final int GCM_IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final int GCM_TAG_BYTES = GCM_TAG_BITS / 8;
    private static final Object LOCK = new Object();

    private TokenVault() {}

    public static String sealedKey(String plainKey) {
        return plainKey + SEALED_SUFFIX;
    }

    public static boolean putToken(SharedPreferences prefs, String plainKey, String token) {
        return putToken(prefs, plainKey, token, DEFAULT_PHONE_KEY_ALIAS);
    }

    public static boolean putToken(
            SharedPreferences prefs, String plainKey, String token, String keyAlias) {
        if (prefs == null || plainKey == null || plainKey.isEmpty()) return false;
        String alias = normalizeAlias(keyAlias);
        if (token == null || token.isEmpty()) {
            clearToken(prefs, plainKey);
            return false;
        }
        synchronized (LOCK) {
            try {
                String encoded = seal(alias, plainKey, token);
                return prefs.edit()
                        .putString(sealedKey(plainKey), encoded)
                        .remove(plainKey)
                        .commit();
            } catch (Exception err) {
                prefs.edit().remove(plainKey).commit();
                Log.e(
                        TAG,
                        "Failed to seal token key="
                                + plainKey
                                + " err="
                                + err.getClass().getSimpleName());
                return false;
            }
        }
    }

    public static String getToken(SharedPreferences prefs, String plainKey) {
        return getToken(prefs, plainKey, DEFAULT_PHONE_KEY_ALIAS);
    }

    public static String getToken(SharedPreferences prefs, String plainKey, String keyAlias) {
        if (prefs == null || plainKey == null || plainKey.isEmpty()) return null;
        String alias = normalizeAlias(keyAlias);
        synchronized (LOCK) {
            String sKey = sealedKey(plainKey);
            String sealed = prefs.getString(sKey, null);
            String legacyPlain = prefs.getString(plainKey, null);

            if (sealed != null && !sealed.isEmpty()) {
                try {
                    String plain = unseal(alias, plainKey, sealed);
                    if (legacyPlain != null) {
                        prefs.edit().remove(plainKey).commit();
                    }
                    return plain.isEmpty() ? null : plain;
                } catch (Exception err) {
                    Log.w(
                            TAG,
                            "Unable to unseal token key="
                                    + plainKey
                                    + " err="
                                    + err.getClass().getSimpleName());
                    if (legacyPlain != null && !legacyPlain.isEmpty()) {
                        return migrateLegacyLocked(prefs, alias, plainKey, legacyPlain);
                    }
                    prefs.edit().remove(sKey).commit();
                    return null;
                }
            }

            if (legacyPlain != null && !legacyPlain.isEmpty()) {
                return migrateLegacyLocked(prefs, alias, plainKey, legacyPlain);
            }
            return null;
        }
    }

    public static void clearToken(SharedPreferences prefs, String plainKey) {
        if (prefs == null || plainKey == null || plainKey.isEmpty()) return;
        synchronized (LOCK) {
            prefs.edit().remove(sealedKey(plainKey)).remove(plainKey).commit();
        }
    }

    private static String normalizeAlias(String alias) {
        return (alias == null || alias.trim().isEmpty()) ? DEFAULT_PHONE_KEY_ALIAS : alias.trim();
    }

    private static String migrateLegacyLocked(
            SharedPreferences prefs, String keyAlias, String plainKey, String legacyPlain) {
        try {
            String encoded = seal(keyAlias, plainKey, legacyPlain);
            boolean saved =
                    prefs.edit()
                            .putString(sealedKey(plainKey), encoded)
                            .remove(plainKey)
                            .commit();
            if (!saved) {
                Log.e(TAG, "Failed to commit migrated sealed token key=" + plainKey);
                return null;
            }
            Log.i(TAG, "Migrated legacy plaintext token into AndroidKeyStore key=" + plainKey);
            return legacyPlain;
        } catch (Exception err) {
            Log.e(
                    TAG,
                    "Failed to migrate plaintext token key="
                            + plainKey
                            + " err="
                            + err.getClass().getSimpleName());
            return null;
        }
    }

    private static SecretKey getOrCreateKey(String keyAlias) throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (store.containsAlias(keyAlias)) {
            KeyStore.Entry entry = store.getEntry(keyAlias, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                SecretKey existing = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                if (existing != null) return existing;
            }
            store.deleteEntry(keyAlias);
        }
        KeyGenParameterSpec spec =
                new KeyGenParameterSpec.Builder(
                                keyAlias,
                                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(KEY_SIZE_BITS)
                        .setRandomizedEncryptionRequired(true)
                        .build();
        KeyGenerator generator =
                KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(spec);
        return generator.generateKey();
    }

    private static String seal(String keyAlias, String plainKey, String plainValue)
            throws Exception {
        SecretKey key = getOrCreateKey(keyAlias);
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        cipher.updateAAD(plainKey.getBytes(StandardCharsets.UTF_8));
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length != GCM_IV_BYTES) {
            throw new IllegalStateException("Unexpected AES-GCM IV length");
        }
        byte[] ciphertext = cipher.doFinal(plainValue.getBytes(StandardCharsets.UTF_8));
        byte[] packed = new byte[GCM_IV_BYTES + ciphertext.length];
        System.arraycopy(iv, 0, packed, 0, GCM_IV_BYTES);
        System.arraycopy(ciphertext, 0, packed, GCM_IV_BYTES, ciphertext.length);
        return Base64.encodeToString(packed, Base64.NO_WRAP);
    }

    private static String unseal(String keyAlias, String plainKey, String encoded)
            throws Exception {
        byte[] packed = Base64.decode(encoded, Base64.NO_WRAP);
        if (packed == null || packed.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
            throw new IllegalArgumentException("Truncated sealed token payload");
        }
        byte[] iv = Arrays.copyOfRange(packed, 0, GCM_IV_BYTES);
        byte[] ciphertext = Arrays.copyOfRange(packed, GCM_IV_BYTES, packed.length);
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(keyAlias, null);
        if (key == null) {
            throw new IllegalStateException("Token vault key missing from AndroidKeyStore");
        }
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        cipher.updateAAD(plainKey.getBytes(StandardCharsets.UTF_8));
        byte[] plainBytes = cipher.doFinal(ciphertext);
        return new String(plainBytes, StandardCharsets.UTF_8);
    }
}
