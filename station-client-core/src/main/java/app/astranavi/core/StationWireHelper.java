package app.astranavi.core;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Shared zero-XR Station wire helpers across Phone, Wear OS, and Android XR clients:
 * - Canonical 5-endpoint identifiers (`desktop`, `phone`, `watch`, `room_voice_pe`, `xr_hud`)
 * - Bounded UTF-8 response reading (prevents chunk-bomb OOM)
 * - Fail-closed `pcOnly` high-impact action classification (shell / file-write / credential / payment)
 */
public final class StationWireHelper {
    public static final String ENDPOINT_DESKTOP = "desktop";
    public static final String ENDPOINT_PHONE = "phone";
    public static final String ENDPOINT_WATCH = "watch";
    public static final String ENDPOINT_ROOM_VOICE_PE = "room_voice_pe";
    public static final String ENDPOINT_XR_HUD = "xr_hud";

    public static final String PATH_COMPANION_STATE = "/api/companion/state";
    public static final String PATH_CONTINUITY_PRESENCE = "/api/continuity/presence";
    public static final String PATH_CONTINUITY_DISMISS = "/api/continuity/dismiss";
    public static final String PATH_CONTINUITY_APPROVE_CHALLENGE =
            "/api/continuity/approve/challenge";
    public static final String PATH_CONTINUITY_APPROVE = "/api/continuity/approve";
    public static final String PATH_CONTINUITY_STREAM = "/api/continuity/stream";

    public static final String PC_ONLY_ACTION_REJECTED_CODE = "PC_ONLY_ACTION_REJECTED";
    public static final int DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024;

    private static final Pattern HIGH_IMPACT_SHELL_RE =
            Pattern.compile(
                    "(?:^|[\\s_.:/\\\\-])(?:shell|bash|sh|zsh|fish|powershell(?:\\.exe)?|pwsh|cmd(?:\\.exe)?|run_command|exec|execsync|eval|spawn|spawnsync|child_process|terminal|sudo|doas|rm|rmdir|del|chmod|chown|mkfs|dd|kill|pkill|systemctl|docker|kubectl|ssh|scp|curl|wget|osascript|wscript|cscript|mshta|regedit|schtasks)(?:$|[\\s_.:/\\\\-])|(?:^|[\\s_.:/\\\\-])(?:node|perl|ruby)\\s+-e\\b|(?:^|[\\s_.:/\\\\-])python3?\\s+-c\\b|(?:^|[\\s_.:/\\\\-])php\\s+-r\\b|\\bgit\\s+push\\s+(?:--force|-f)\\b|\\b(?:npm|yarn|pnpm|cargo)\\s+publish\\b|[|`;>]|\\$\\(|&&|シェル|コマンド実行|実行命令|执行命令|运行命令|系统命令|端末|终端",
                    Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern HIGH_IMPACT_FILE_WRITE_RE =
            Pattern.compile(
                    "(?:^|[\\s_.:/\\\\-])(?:write_file|writefile|writefilesync|write\\s+file|edit_file|editfile|delete_file|deletefile|delete|file_write|file\\s+write|save_file|savefile|save\\s+file|create_file|createfile|overwrite|truncate|unlink|unlinksync|rmsync|rmdir|patch_file|apply_patch|fs\\.write|fs\\.rm|fs\\.unlink|tee|mv)(?:$|[\\s_.:/\\\\-])|\\bsed\\s+-i\\b|ファイル書|書き込|上書き|ファイル削除|削除|写入文件|寫入文件|修改文件|覆盖文件|删除文件|删除",
                    Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern HIGH_IMPACT_CREDENTIAL_RE =
            Pattern.compile(
                    "(?:^|[\\s_.:/\\\\-])(?:credentials?|passwords?|passwd|secrets?|api_?key|api\\s+key|tokens?|ssh_?key|id_rsa|id_ed25519|keychain|vault|oauth|cookies?|private_?key|private\\s+key|bearer|jwt|totp|mfa|2fa|seed\\s+phrase|mnemonic|\\.env|aws_access)(?:$|[\\s_.:/\\\\-])|\\bghp_|パスワード|認証情報|秘密鍵|トークン|シークレット|密码|密碼|凭证|憑證|私钥|私鑰|密钥|密鑰|令牌|口令",
                    Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern HIGH_IMPACT_PAYMENT_RE =
            Pattern.compile(
                    "(?:^|[\\s_.:/\\\\-])(?:payments?|pay|paypal|venmo|purchase|buy|checkout|transfer|wire|bank|invoice|billing|stripe|credit_?card|credit\\s+card|debit|wallet|crypto|bitcoin|eth_send|sign_tx|send\\s+money|charge|refund|iban|ach)(?:$|[\\s_.:/\\\\-])|銀行振込|振込|決済|支払|送金|購入|銀行轉帳|银行转账|转账|轉帳|付款|支付|汇款|匯款|购买|購買|刷卡|钱包",
                    Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern UNSEEN_INVISIBLE_RE =
            Pattern.compile("[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u2800\\u3164\\uFFA0\\uFFFC\\uFE00-\\uFE0F]");

    private StationWireHelper() {}

    public static boolean isRemoteEndpoint(String endpoint) {
        if (endpoint == null) return false;
        String lower = endpoint.trim().toLowerCase(Locale.ROOT);
        return ENDPOINT_PHONE.equals(lower)
                || ENDPOINT_WATCH.equals(lower)
                || ENDPOINT_ROOM_VOICE_PE.equals(lower)
                || ENDPOINT_XR_HUD.equals(lower);
    }

    /**
     * Fail-closed high-impact action classifier for remote/XR 1-tap approval cards.
     * Returns {@code true} whenever {@code pcOnlyFlag} is set OR the command/title indicates
     * shell execution, script/publish destructive one-liners, file writes, credential access,
     * or payment/financial transfers (EN/JA/ZH, stripping NFKC + all Unicode Cc/Cf/BiDi invisibles).
     */
    public static boolean isPcOnlyHighImpactAction(
            String command, String title, boolean pcOnlyFlag) {
        if (pcOnlyFlag) return true;
        String raw = (command == null ? "" : command) + " " + (title == null ? "" : title);
        if (raw.length() > 4096) return true; // Fail closed on oversized input
        String normalized =
                UNSEEN_INVISIBLE_RE.matcher(Normalizer.normalize(raw, Normalizer.Form.NFKC))
                        .replaceAll("")
                        .trim();
        if (normalized.isEmpty()) return true; // Fail closed on empty/unknown action
        return HIGH_IMPACT_SHELL_RE.matcher(normalized).find()
                || HIGH_IMPACT_FILE_WRITE_RE.matcher(normalized).find()
                || HIGH_IMPACT_CREDENTIAL_RE.matcher(normalized).find()
                || HIGH_IMPACT_PAYMENT_RE.matcher(normalized).find();
    }

    /**
     * Reads at most {@code maxBytes} UTF-8 bytes from {@code stream}. Throws {@link IOException}
     * if the response exceeds the ceiling.
     */
    public static String readBoundedUtf8(InputStream stream, int maxBytes) throws IOException {
        if (stream == null) return "";
        int limit = Math.max(1024, maxBytes);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int total = 0;
        int n;
        while ((n = stream.read(buf)) >= 0) {
            if (n == 0) continue;
            total += n;
            if (total > limit) {
                throw new IOException("Station response exceeded " + limit + " byte limit.");
            }
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    public static String escapeJsonString(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder(raw.length() + 16);
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                    break;
            }
        }
        return sb.toString();
    }

    public static String buildPresencePayloadJson(
            String endpoint, boolean active, boolean glassesWorn) {
        String safeEp = isRemoteEndpoint(endpoint) ? endpoint.trim().toLowerCase(Locale.ROOT) : ENDPOINT_XR_HUD;
        return "{\"endpoint\":\""
                + escapeJsonString(safeEp)
                + "\",\"active\":"
                + active
                + ",\"glassesWorn\":"
                + glassesWorn
                + "}";
    }

    public static String buildDismissPayloadJson(String notificationId, String byEndpoint) {
        String safeEp = isRemoteEndpoint(byEndpoint) ? byEndpoint.trim().toLowerCase(Locale.ROOT) : ENDPOINT_XR_HUD;
        return "{\"notificationId\":\""
                + escapeJsonString(notificationId)
                + "\",\"byEndpoint\":\""
                + escapeJsonString(safeEp)
                + "\"}";
    }
}
