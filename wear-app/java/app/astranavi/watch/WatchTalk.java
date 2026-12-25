package app.astranavi.watch;

import android.content.Context;
import android.content.SharedPreferences;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Handler;
import android.os.HandlerThread;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Whether this watch may talk to her. It cannot sign in. Its owner allows it on a phone he is
 * signed in on: the watch asks the PC and shows a short code, he types that on the phone, and the
 * watch collects its key from the PC itself. The key opens talking and nothing else.
 *
 * <p>The PC ends it after a while without use. The watch gives it back when it was off the wrist
 * for long, where it has the sensor for that.
 */
final class WatchTalk {
    static final String KEY_TALK = "talk_token";
    static final String KEY_ASK = "talk_ask";
    static final String KEY_OFF_SINCE = "off_wrist_since";
    /** After this long off the wrist, whoever puts the watch on may be somebody else. */
    static final long OFF_WRIST_MS = 2L * 60L * 60L * 1000L;

    /** The sensor tells how things are within five seconds. */
    private static final long SENSOR_WAIT_S = 6L;
    private static final Pattern SECRET = Pattern.compile("^[A-Za-z0-9_-]{40,50}$");
    private static final Pattern CODE = Pattern.compile("^[0-9]{4}$");

    enum Asked {
        WAITING,
        ALLOWED,
        OVER,
        /** The PC did not answer. */
        AWAY
    }

    /** The code to show, or what is in the way of one. */
    static final class Code {
        final String digits;
        final int goodForSeconds;
        final String problem;

        Code(String digits, int goodForSeconds, String problem) {
            this.digits = digits;
            this.goodForSeconds = goodForSeconds;
            this.problem = problem;
        }
    }

    private WatchTalk() {}

    static boolean allowed(Context context) {
        return !token(context).isEmpty();
    }

    /** What is sent along with words, or an empty string when nothing may be sent. */
    static String token(Context context) {
        SharedPreferences p = WatchStationClient.prefs(context);
        String token = WatchTokenVault.getToken(p, KEY_TALK);
        boolean good = token != null && SECRET.matcher(token).matches() && !offTooLong(p);
        return good ? token : "";
    }

    /** Says to the PC whose words the phone passes on. It opens nothing: the phone may see it. */
    static String hash(Context context) {
        String token = token(context);
        if (token.isEmpty()) return "";
        try {
            byte[] sum =
                    MessageDigest.getInstance("SHA-256")
                            .digest(token.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : sum) hex.append(String.format(Locale.ROOT, "%02x", b));
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static void forget(SharedPreferences p) {
        WatchTokenVault.clearToken(p, KEY_TALK);
        WatchTokenVault.clearToken(p, KEY_ASK);
        p.edit().remove(KEY_OFF_SINCE).apply();
    }

    /** The PC does not take this key any more. One that came since then stays. */
    static void ended(Context context, String token) {
        SharedPreferences p = WatchStationClient.prefs(context);
        if (token.equals(WatchTokenVault.getToken(p, KEY_TALK))) {
            WatchTokenVault.clearToken(p, KEY_TALK);
        }
    }

    static Code ask(Context context) {
        WatchStationClient.Answer got =
                WatchStationClient.post(context, "/api/watch/talk/ask", new JSONObject(), "");
        if (got.status != 200) {
            int words =
                    got.status == 0
                            ? R.string.problem_no_answer
                            : got.status == 401
                                    ? R.string.problem_unpaired
                                    : got.status == 403
                                            ? R.string.allow_no_password
                                            : got.status == 404
                                                    ? R.string.allow_old_pc
                                                    : R.string.problem_other;
            return new Code("", 0, context.getString(words));
        }
        String digits = got.body.optString("code", "");
        String secret = got.body.optString("ask", "");
        SharedPreferences p = WatchStationClient.prefs(context);
        if (!CODE.matcher(digits).matches()
                || !SECRET.matcher(secret).matches()
                || !WatchTokenVault.putToken(p, KEY_ASK, secret)) {
            return new Code("", 0, context.getString(R.string.problem_other));
        }
        return new Code(digits, Math.max(1, got.body.optInt("seconds", 60)), "");
    }

    /** True while a code was shown and nobody has said how that ended. */
    static boolean asking(Context context) {
        String secret = WatchTokenVault.getToken(WatchStationClient.prefs(context), KEY_ASK);
        return secret != null && !secret.isEmpty();
    }

    /** Asks how it ended, and keeps the key when the owner has said yes. */
    static synchronized Asked collect(Context context) {
        SharedPreferences p = WatchStationClient.prefs(context);
        String secret = WatchTokenVault.getToken(p, KEY_ASK);
        if (secret == null || secret.isEmpty()) {
            return allowed(context) ? Asked.ALLOWED : Asked.OVER;
        }
        WatchStationClient.Answer got =
                WatchStationClient.post(context, "/api/watch/talk/collect", asked(secret, false), "");
        if (got.status == 0 || got.status == 429) return Asked.AWAY;
        String state = got.body.optString("state", "");
        if (got.status == 200 && "waiting".equals(state)) return Asked.WAITING;
        WatchTokenVault.clearToken(p, KEY_ASK);
        String token = got.body.optString("session", "");
        if (got.status != 200 || !SECRET.matcher(token).matches()) return Asked.OVER;
        if (!WatchTokenVault.putToken(p, KEY_TALK, token)) {
            giveBack(context, token);
            return Asked.OVER;
        }
        p.edit().remove(KEY_OFF_SINCE).apply();
        return Asked.ALLOWED;
    }

    /** The code is not wanted any more: a yes to it must not count either. */
    static synchronized void dropAsk(Context context) {
        SharedPreferences p = WatchStationClient.prefs(context);
        String secret = WatchTokenVault.getToken(p, KEY_ASK);
        if (secret == null || secret.isEmpty()) return;
        WatchTokenVault.clearToken(p, KEY_ASK);
        WatchStationClient.post(context, "/api/watch/talk/collect", asked(secret, true), "");
    }

    private static JSONObject asked(String secret, boolean stop) {
        try {
            return new JSONObject().put("ask", secret).put("stop", stop);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static void giveBack(Context context, String token) {
        WatchStationClient.post(context, "/sign-out", new JSONObject(), token);
    }

    // ----------------------------------------------------------------------------- the wrist

    /**
     * True when the watch was off the wrist the last time it looked, and that is long ago. Nobody
     * has looked since then, so it counts as off the whole time.
     */
    private static boolean offTooLong(SharedPreferences p) {
        long since = p.getLong(KEY_OFF_SINCE, 0L);
        long now = System.currentTimeMillis();
        return since != 0L && (now - since >= OFF_WRIST_MS || now < since);
    }

    /** Looks whether the watch is worn, away from the main thread. It takes some seconds. */
    static void mindTheWrist(Context context) {
        SharedPreferences p = WatchStationClient.prefs(context);
        String token = WatchTokenVault.getToken(p, KEY_TALK);
        if (token == null || token.isEmpty()) return;
        if (offTooLong(p)) {
            ended(context, token);
            p.edit().remove(KEY_OFF_SINCE).apply();
            giveBack(context, token);
            return;
        }
        Boolean worn = worn(context);
        if (worn == null) return;
        if (worn) p.edit().remove(KEY_OFF_SINCE).apply();
        else if (!p.contains(KEY_OFF_SINCE)) {
            p.edit().putLong(KEY_OFF_SINCE, System.currentTimeMillis()).apply();
        }
    }

    /** Null when the watch has no such sensor, or the sensor does not say. */
    private static Boolean worn(Context context) {
        SensorManager sensors = context.getSystemService(SensorManager.class);
        Sensor sensor =
                sensors == null
                        ? null
                        : sensors.getDefaultSensor(Sensor.TYPE_LOW_LATENCY_OFFBODY_DETECT);
        if (sensor == null) return null;
        CountDownLatch said = new CountDownLatch(1);
        float[] value = new float[1];
        SensorEventListener listener =
                new SensorEventListener() {
                    @Override
                    public void onSensorChanged(SensorEvent event) {
                        if (said.getCount() == 0L || event.values.length == 0) return;
                        value[0] = event.values[0];
                        said.countDown();
                    }

                    @Override
                    public void onAccuracyChanged(Sensor changed, int accuracy) {}
                };
        HandlerThread thread = new HandlerThread("astra-watch-sensor");
        thread.start();
        try {
            boolean on =
                    sensors.registerListener(
                            listener,
                            sensor,
                            SensorManager.SENSOR_DELAY_NORMAL,
                            new Handler(thread.getLooper()));
            return on && said.await(SENSOR_WAIT_S, TimeUnit.SECONDS) ? value[0] >= 0.5f : null;
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
            return null;
        } finally {
            sensors.unregisterListener(listener);
            thread.quitSafely();
        }
    }
}
