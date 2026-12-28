package app.astranavi.station;

import android.net.Uri;
import android.net.http.SslCertificate;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Locale;

/** Small helpers the screens and services share: fingerprints, addresses, sound files. */
final class StationUiKit {
    static final int VOICE_RATE = 16000;

    private StationUiKit() {}

    static byte[] wrapPcm16MonoWav(byte[] pcm) {
        int dataLen = pcm.length;
        int totalLen = 36 + dataLen;
        byte[] out = new byte[44 + dataLen];
        out[0] = 'R';
        out[1] = 'I';
        out[2] = 'F';
        out[3] = 'F';
        writeLeInt(out, 4, totalLen);
        out[8] = 'W';
        out[9] = 'A';
        out[10] = 'V';
        out[11] = 'E';
        out[12] = 'f';
        out[13] = 'm';
        out[14] = 't';
        out[15] = ' ';
        writeLeInt(out, 16, 16);
        writeLeShort(out, 20, 1);
        writeLeShort(out, 22, 1);
        writeLeInt(out, 24, VOICE_RATE);
        writeLeInt(out, 28, VOICE_RATE * 2);
        writeLeShort(out, 32, 2);
        writeLeShort(out, 34, 16);
        out[36] = 'd';
        out[37] = 'a';
        out[38] = 't';
        out[39] = 'a';
        writeLeInt(out, 40, dataLen);
        System.arraycopy(pcm, 0, out, 44, dataLen);
        return out;
    }

    private static void writeLeInt(byte[] buf, int offset, int val) {
        buf[offset] = (byte) (val & 0xff);
        buf[offset + 1] = (byte) ((val >> 8) & 0xff);
        buf[offset + 2] = (byte) ((val >> 16) & 0xff);
        buf[offset + 3] = (byte) ((val >> 24) & 0xff);
    }

    private static void writeLeShort(byte[] buf, int offset, int val) {
        buf[offset] = (byte) (val & 0xff);
        buf[offset + 1] = (byte) ((val >> 8) & 0xff);
    }

    static String readStreamFully(InputStream in) {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br =
                new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[1024];
            int n;
            while ((n = br.read(buf)) != -1 && sb.length() < 16_384) {
                sb.append(buf, 0, n);
            }
        } catch (Exception ignored) {
            return sb.toString();
        }
        return sb.toString();
    }

    static boolean isSameHttpsOrigin(String expectedOrigin, String candidateUrl) {
        if (expectedOrigin == null || candidateUrl == null) return false;
        Uri expected = Uri.parse(expectedOrigin);
        Uri candidate = Uri.parse(candidateUrl);
        return "https".equals(expected.getScheme())
                && "https".equals(candidate.getScheme())
                && sameHttpsAuthority(expected.getAuthority(), candidate.getAuthority());
    }

    static boolean sameHttpsAuthority(String a, String b) {
        if (a == null || b == null) return false;
        String na = a.toLowerCase(Locale.ROOT);
        String nb = b.toLowerCase(Locale.ROOT);
        if (na.endsWith(":443")) na = na.substring(0, na.length() - 4);
        if (nb.endsWith(":443")) nb = nb.substring(0, nb.length() - 4);
        return na.equals(nb);
    }

    static String sanitizeNsdLabel(String raw) {
        if (raw == null) return "Astra Navi";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            // No control characters, nor marks that turn the direction of what follows.
            boolean shown = ch >= 0x20 && ch != 0x7f && Character.getType(ch) != Character.FORMAT;
            if (shown) sb.append(ch);
            if (sb.length() >= 40) break;
        }
        String clean = sb.toString().trim();
        return clean.isEmpty() ? "Astra Navi" : clean;
    }

    static String upper(String text) {
        return text == null ? null : text.replace(":", "").toUpperCase(Locale.ROOT);
    }

    static String fingerprintOf(SslCertificate certificate) {
        try {
            X509Certificate real = certificate == null ? null : certificate.getX509Certificate();
            if (real == null) return null;
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(real.getEncoded());
            StringBuilder hex = new StringBuilder(64);
            for (byte part : digest) hex.append(String.format(Locale.ROOT, "%02X", part));
            return hex.toString();
        } catch (Exception problem) {
            return null;
        }
    }

    static String tail(String print) {
        String end = print.substring(Math.max(0, print.length() - 32));
        StringBuilder shown = new StringBuilder();
        for (int index = 0; index < end.length(); index += 2) {
            if (index == 16) shown.append(":\n");
            else if (shown.length() > 0) shown.append(':');
            shown.append(end, index, Math.min(end.length(), index + 2));
        }
        return shown.toString();
    }
}
