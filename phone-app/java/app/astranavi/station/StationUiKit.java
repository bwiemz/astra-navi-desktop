package app.astranavi.station;

import android.animation.Animator;
import android.animation.AnimatorSet;
import android.animation.ObjectAnimator;
import android.animation.StateListAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Locale;
import org.json.JSONArray;

/**
 * Shared paper-panel UI primitives, fingerprint helpers, WAV encoder, and native outbox utilities
 * extracted from MainActivity so activities and dialogs stay compact and consistent.
 */
final class StationUiKit {
    static final int VOICE_RATE = 16000;
    private static final int MAX_OUTBOX = 20;

    private StationUiKit() {}

    static int dp(Context ctx, float value) {
        return Math.round(
                TypedValue.applyDimension(
                        TypedValue.COMPLEX_UNIT_DIP, value, ctx.getResources().getDisplayMetrics()));
    }

    static GradientDrawable box(Context ctx, int fill, float outline) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        if (outline > 0f) shape.setStroke(dp(ctx, outline), ctx.getColor(R.color.text));
        return shape;
    }

    static LayerDrawable raised(Context ctx, Drawable face, int shadow, int drop) {
        LayerDrawable layers = new LayerDrawable(new Drawable[] {box(ctx, shadow, 0f), face});
        layers.setLayerInset(0, drop, drop, 0, 0);
        layers.setLayerInset(1, 0, 0, drop, drop);
        return layers;
    }

    static TextView words(Context ctx, CharSequence text, float size, boolean bold) {
        TextView view = new TextView(ctx);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, size);
        view.setTextColor(ctx.getColor(R.color.text));
        view.setLineSpacing(0f, bold ? 1.15f : 1.3f);
        if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
        view.setPadding(0, 0, 0, dp(ctx, 12));
        return view;
    }

    static LinearLayout step(Context ctx, int number, int text) {
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        TextView count = words(ctx, number + ".", 16f, true);
        count.setLineSpacing(0f, 1.3f);
        row.addView(
                count,
                new LinearLayout.LayoutParams(dp(ctx, 26), ViewGroup.LayoutParams.WRAP_CONTENT));
        row.addView(
                words(ctx, ctx.getString(text), 16f, false),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    static Button button(Context ctx, int label, boolean main) {
        Button view = new Button(ctx);
        view.setText(label);
        view.setAllCaps(false);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        view.setTypeface(Typeface.DEFAULT_BOLD);
        view.setTextColor(ctx.getColor(main ? R.color.ink : R.color.text));
        int fill = ctx.getColor(main ? R.color.blush : R.color.card);
        int drop = dp(ctx, 4);
        LayerDrawable held = new LayerDrawable(new Drawable[] {box(ctx, fill, 2.5f)});
        held.setLayerInset(0, 0, 0, drop, drop);
        StateListDrawable face = new StateListDrawable();
        face.addState(new int[] {android.R.attr.state_pressed}, held);
        face.addState(
                new int[] {},
                raised(ctx, box(ctx, fill, 2.5f), ctx.getColor(R.color.text), drop));
        view.setBackground(face);
        view.setPadding(dp(ctx, 18), dp(ctx, 12), dp(ctx, 18) + drop, dp(ctx, 12) + drop);
        view.setMinHeight(dp(ctx, 58));
        view.setMinimumHeight(dp(ctx, 58));
        StateListAnimator press = new StateListAnimator();
        press.addState(new int[] {android.R.attr.state_pressed}, slide(view, drop - dp(ctx, 1)));
        press.addState(new int[] {}, slide(view, 0f));
        view.setStateListAnimator(press);
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(0, dp(ctx, 6), 0, dp(ctx, 6));
        view.setLayoutParams(place);
        return view;
    }

    private static Animator slide(View view, float to) {
        AnimatorSet both = new AnimatorSet();
        both.playTogether(
                ObjectAnimator.ofFloat(view, View.TRANSLATION_X, to),
                ObjectAnimator.ofFloat(view, View.TRANSLATION_Y, to));
        both.setDuration(70L);
        return both;
    }

    static LinearLayout panel(Context ctx) {
        int drop = dp(ctx, 5);
        LinearLayout panel = new LinearLayout(ctx);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackground(
                raised(ctx, box(ctx, ctx.getColor(R.color.card), 2.5f), ctx.getColor(R.color.text), drop));
        panel.setPadding(dp(ctx, 20), dp(ctx, 20), dp(ctx, 20) + drop, dp(ctx, 14) + drop);
        return panel;
    }

    static LinearLayout nameBar(Context ctx) {
        int drop = dp(ctx, 3);
        LinearLayout bar = new LinearLayout(ctx);
        bar.setOrientation(LinearLayout.VERTICAL);
        bar.setBackgroundColor(ctx.getColor(R.color.top));
        bar.setPadding(dp(ctx, 16), dp(ctx, 12), dp(ctx, 16), dp(ctx, 10));
        TextView plate = new TextView(ctx);
        plate.setText(R.string.app_name);
        plate.setTextSize(TypedValue.COMPLEX_UNIT_SP, 21f);
        plate.setTypeface(Typeface.DEFAULT_BOLD);
        plate.setTextColor(ctx.getColor(R.color.ink));
        GradientDrawable face = new GradientDrawable();
        face.setColor(ctx.getColor(R.color.sun));
        face.setStroke(dp(ctx, 2.5f), ctx.getColor(R.color.top_text));
        plate.setBackground(raised(ctx, face, ctx.getColor(R.color.paper), drop));
        plate.setPadding(dp(ctx, 12), dp(ctx, 2), dp(ctx, 12) + drop, dp(ctx, 4) + drop);
        plate.setRotation(-1.5f);
        bar.addView(
                plate,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        TextView fan = new TextView(ctx);
        fan.setText(R.string.fan_line);
        fan.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        fan.setTypeface(Typeface.DEFAULT_BOLD);
        fan.setTextColor(ctx.getColor(R.color.top_text));
        fan.setAlpha(0.8f);
        fan.setPadding(0, dp(ctx, 4), 0, 0);
        bar.addView(fan);
        return bar;
    }

    static TextView notice(Context ctx) {
        TextView view = new TextView(ctx);
        view.setText(R.string.notice);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        view.setTextColor(ctx.getColor(R.color.soft));
        view.setLineSpacing(0f, 1.25f);
        LayerDrawable ground =
                new LayerDrawable(
                        new Drawable[] {
                            box(ctx, ctx.getColor(R.color.text), 0f),
                            box(ctx, ctx.getColor(R.color.card), 0f)
                        });
        ground.setLayerInset(1, 0, dp(ctx, 2.5f), 0, 0);
        view.setBackground(ground);
        view.setPadding(dp(ctx, 16), dp(ctx, 12), dp(ctx, 16), dp(ctx, 10));
        return view;
    }

    static TextView ending(Context ctx, String print) {
        final TextView view = words(ctx, tail(print), 18f, true);
        view.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));
        view.setTextColor(ctx.getColor(R.color.ink));
        view.setGravity(Gravity.CENTER_HORIZONTAL);
        view.setBackground(box(ctx, ctx.getColor(R.color.sun), 2.5f));
        view.setPadding(dp(ctx, 8), dp(ctx, 12), dp(ctx, 8), dp(ctx, 12));
        LinearLayout.LayoutParams place =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(0, 0, 0, dp(ctx, 14));
        view.setLayoutParams(place);
        view.addOnLayoutChangeListener(
                (seen, l, t, r, b, ol, ot, or, ob) -> {
                    float room = (r - l) - view.getPaddingLeft() - view.getPaddingRight();
                    float widest = 0f;
                    for (String row : view.getText().toString().split("\n")) {
                        widest = Math.max(widest, view.getPaint().measureText(row));
                    }
                    if (room > 0f && widest > room) {
                        view.setTextSize(
                                TypedValue.COMPLEX_UNIT_PX,
                                view.getTextSize() * room / widest * 0.98f);
                    }
                });
        return view;
    }

    static Dialog showPanelDialog(Activity activity, LinearLayout panel, boolean cancelable) {
        final Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(cancelable);
        dialog.setCanceledOnTouchOutside(cancelable);
        FrameLayout.LayoutParams place =
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        int m = dp(activity, 18);
        place.setMargins(m, m, m, m);
        ScrollView scroll = new ScrollView(activity);
        scroll.addView(panel, place);
        dialog.setContentView(scroll);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setLayout(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        dialog.show();
        if (window != null) {
            window.setLayout(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        return dialog;
    }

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
            if (ch >= 0x20 && ch != 0x7f) sb.append(ch);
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

    static void enqueueNativeOutbox(SharedPreferences prefs, String key, Object lock, String text) {
        String clipped = text.length() > 2000 ? text.substring(0, 2000) : text;
        synchronized (lock) {
            JSONArray list = new JSONArray();
            try {
                String raw = prefs.getString(key, null);
                if (raw != null && raw.startsWith("[")) list = new JSONArray(raw);
            } catch (Exception ignored) {
                list = new JSONArray();
            }
            JSONArray trimmed = new JSONArray();
            int start = Math.max(0, list.length() - (MAX_OUTBOX - 1));
            for (int i = start; i < list.length(); i++) {
                String entry = list.optString(i, "").trim();
                if (!entry.isEmpty()) trimmed.put(entry);
            }
            trimmed.put(clipped);
            prefs.edit().putString(key, trimmed.toString()).apply();
        }
    }

    static void updateNativeOutboxLabel(
            Context ctx, SharedPreferences prefs, String key, Object lock, TextView label) {
        int count = 0;
        synchronized (lock) {
            try {
                String raw = prefs.getString(key, null);
                if (raw != null && raw.startsWith("[")) count = new JSONArray(raw).length();
            } catch (Exception ignored) {
                count = 0;
            }
        }
        if (count <= 0) {
            label.setText("");
        } else if (count == 1) {
            label.setText(R.string.outbox_count_one);
        } else {
            label.setText(ctx.getString(R.string.outbox_count_many, count));
        }
    }
}
