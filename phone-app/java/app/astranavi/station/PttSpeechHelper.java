package app.astranavi.station;

import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.speech.tts.TextToSpeech;
import android.util.Log;
import java.util.Locale;

/**
 * Opt-in TextToSpeech helper for native Push-to-Talk replies on Android 15.
 *
 * Privacy & daily-driver guarantees:
 * - Strictly opt-in (default OFF in CompanionStateStore).
 * - Never speaks while Station DND/Game Mode is active, Android system DND is active,
 *   the ringer is silent/vibrate, or media volume is muted/zero.
 * - Never speaks while the app is not on the screen: an answer that comes later is only shown.
 * - Never logs private reply text to logcat (logs replyLen= and boolean flags only).
 */
final class PttSpeechHelper {
    private static final String TAG = "AstraPttSpeech";
    private static final int MAX_SPOKEN_CHARS = 400;

    static final class SpeechGate {
        final boolean allowed;
        final boolean optIn;
        final boolean stationDnd;
        final boolean systemDnd;
        final boolean audioMuted;

        SpeechGate(
                boolean allowed,
                boolean optIn,
                boolean stationDnd,
                boolean systemDnd,
                boolean audioMuted) {
            this.allowed = allowed;
            this.optIn = optIn;
            this.stationDnd = stationDnd;
            this.systemDnd = systemDnd;
            this.audioMuted = audioMuted;
        }
    }

    private final Object lock = new Object();
    private TextToSpeech tts;
    private boolean initialized;
    private boolean initializing;
    private String pendingUtterance;
    private Context appContext;
    /** The app is on the screen. Nobody hears her answers from a pocket or a locked phone. */
    private boolean inFront;

    static SpeechGate evaluateGate(Context context) {
        if (context == null) {
            return new SpeechGate(false, false, false, false, true);
        }
        boolean optIn = CompanionStateStore.isPttSpokenReplyEnabled(context);
        boolean stationDnd = CompanionStateStore.read(context).dndActive;
        boolean systemDnd = isSystemDndActive(context);
        boolean muted = isAudioMutedOrSilent(context);
        boolean allowed = optIn && !stationDnd && !systemDnd && !muted;
        return new SpeechGate(allowed, optIn, stationDnd, systemDnd, muted);
    }

    static boolean isSystemDndActive(Context context) {
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm == null) return false;
            int filter = nm.getCurrentInterruptionFilter();
            return filter != NotificationManager.INTERRUPTION_FILTER_ALL
                    && filter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    static boolean isAudioMutedOrSilent(Context context) {
        try {
            AudioManager am = context.getSystemService(AudioManager.class);
            if (am == null) return true;
            if (am.getRingerMode() != AudioManager.RINGER_MODE_NORMAL) {
                return true;
            }
            if (am.isStreamMute(AudioManager.STREAM_MUSIC)) {
                return true;
            }
            return am.getStreamVolume(AudioManager.STREAM_MUSIC) <= 0;
        } catch (RuntimeException ignored) {
            return true;
        }
    }

    /**
     * Speaks the reply if and only if the user opted in and neither Station DND, system DND,
     * nor silent/mute state is active. Returns true if speech was dispatched or queued on TTS init.
     */
    boolean speakIfAllowed(Context context, String reply) {
        if (context == null || reply == null) return false;
        String clean = reply.trim();
        if (clean.isEmpty()) return false;
        if (clean.length() > MAX_SPOKEN_CHARS) {
            clean = clean.substring(0, MAX_SPOKEN_CHARS);
        }

        SpeechGate gate = evaluateGate(context);
        if (!gate.allowed) {
            Log.i(
                    TAG,
                    "Spoken PTT reply suppressed optIn="
                            + gate.optIn
                            + " stationDnd="
                            + gate.stationDnd
                            + " systemDnd="
                            + gate.systemDnd
                            + " muted="
                            + gate.audioMuted
                            + " replyLen="
                            + clean.length());
            return false;
        }

        synchronized (lock) {
            if (!inFront) {
                Log.i(TAG, "Spoken PTT reply suppressed inFront=false replyLen=" + clean.length());
                return false;
            }
            appContext = context.getApplicationContext();
            if (tts != null && initialized) {
                dispatchLocked(clean);
                return true;
            }
            pendingUtterance = clean;
            if (!initializing) {
                initializing = true;
                final Context initCtx = appContext;
                try {
                    tts =
                            new TextToSpeech(
                                    initCtx,
                                    status -> {
                                        synchronized (lock) {
                                            initializing = false;
                                            if (status != TextToSpeech.SUCCESS || tts == null) {
                                                initialized = false;
                                                pendingUtterance = null;
                                                Log.w(TAG, "TextToSpeech init failed status=" + status);
                                                return;
                                            }
                                            initialized = true;
                                            configureVoiceLocked(tts);
                                            String queued = pendingUtterance;
                                            pendingUtterance = null;
                                            if (queued != null && evaluateGate(initCtx).allowed) {
                                                dispatchLocked(queued);
                                            }
                                        }
                                    });
                } catch (RuntimeException err) {
                    initializing = false;
                    initialized = false;
                    pendingUtterance = null;
                    Log.w(TAG, "TextToSpeech unavailable: " + err.getClass().getSimpleName());
                    return false;
                }
            }
            return true;
        }
    }

    private void configureVoiceLocked(TextToSpeech engine) {
        try {
            engine.setLanguage(Locale.getDefault());
            AudioAttributes attrs =
                    new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANT)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build();
            engine.setAudioAttributes(attrs);
        } catch (RuntimeException ignored) {
            // Keep default engine voice settings if locale/attributes unavailable
        }
    }

    private void dispatchLocked(String utterance) {
        if (tts == null || !initialized) return;
        try {
            String utteranceId = "astra-ptt-" + System.currentTimeMillis();
            tts.speak(utterance, TextToSpeech.QUEUE_FLUSH, null, utteranceId);
            Log.i(TAG, "Spoken PTT reply dispatched replyLen=" + utterance.length());
        } catch (RuntimeException err) {
            Log.w(TAG, "TextToSpeech speak failed: " + err.getClass().getSimpleName());
        }
    }

    /** Called as the app comes to the screen and as it leaves it, which also ends what is being said. */
    void setInFront(boolean on) {
        synchronized (lock) {
            inFront = on;
        }
        if (!on) stop();
    }

    void stop() {
        synchronized (lock) {
            pendingUtterance = null;
            if (tts != null) {
                try {
                    tts.stop();
                } catch (RuntimeException ignored) {
                    // ignore
                }
            }
        }
    }

    void shutdown() {
        synchronized (lock) {
            pendingUtterance = null;
            initializing = false;
            initialized = false;
            TextToSpeech old = tts;
            tts = null;
            if (old != null) {
                try {
                    old.stop();
                    old.shutdown();
                } catch (RuntimeException ignored) {
                    // ignore
                }
            }
        }
    }
}
