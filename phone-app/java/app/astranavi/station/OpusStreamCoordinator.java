package app.astranavi.station;

import android.content.SharedPreferences;
import android.util.Log;

/**
 * Opens the live voice connection to her PC and says, on the main thread, how it is going. What
 * that looks like is up to the screen.
 */
final class OpusStreamCoordinator {
    enum Stage {
        /** The PC hears what is said. */
        LISTENING,
        /** Her voice is coming. */
        SPEAKING,
        /** She was cut short and has stopped. */
        INTERRUPTED,
        /** The connection has ended. */
        CLOSED,
        /** This phone is not paired yet. */
        NOT_PAIRED,
        /** The PC did not answer, or not with its own certificate. */
        UNREACHABLE,
        /** The PC cannot do this; a recorded message works everywhere. */
        NOT_OFFERED
    }

    interface Watcher {
        void stream(Stage stage);

        /** She has finished. See {@link OpusVoiceStreamClient.Listener#onTurnComplete}. */
        void answered(String heard, String reply);
    }

    private OpusStreamCoordinator() {}

    /**
     * The connection is the app's current one from this moment on, so that stopping it also ends
     * one that is still being made.
     */
    static void startStream(MainActivity activity, Watcher watcher) {
        Conversation talk = new Conversation(activity, watcher);
        activity.stopOpusVoiceStream();
        activity.opusStreamClient = talk.client;
        Thread t = new Thread(talk::connect, "astra-opus-connect");
        t.setDaemon(true);
        t.start();
    }

    private static final class Conversation implements OpusVoiceStreamClient.Listener {
        private final MainActivity activity;
        private final Watcher watcher;
        final OpusVoiceStreamClient client;

        Conversation(MainActivity activity, Watcher watcher) {
            this.activity = activity;
            this.watcher = watcher;
            this.client = new OpusVoiceStreamClient(activity, this);
        }

        void connect() {
            SharedPreferences prefs = activity.prefs;
            String at = prefs.getString(MainActivity.KEY_ADDRESS, null);
            String fp = prefs.getString(MainActivity.KEY_FINGERPRINT, null);
            String bearer = TokenVault.getToken(prefs, MainActivity.KEY_ALERT_TOKEN);
            String session = TokenVault.getToken(prefs, MainActivity.KEY_SESSION_TOKEN);
            if (at == null || fp == null || bearer == null || bearer.isEmpty()) {
                over(Stage.NOT_PAIRED);
                return;
            }
            OpusVoiceStreamClient.Capabilities caps =
                    OpusVoiceStreamClient.probeCapabilities(at, fp, bearer, session);
            if (!caps.reachable) {
                over(Stage.UNREACHABLE);
                return;
            }
            if (!caps.supportsOpusWss) {
                Log.i(
                        "AstraOpusVoice",
                        "Station lacks opus-wss-v1 (proto="
                                + caps.protocolVersion
                                + "), falling back to HTTP /api/companion/ptt");
                over(Stage.NOT_OFFERED);
                return;
            }
            client.connect(at, fp, bearer, session, true);
        }

        /** One that was stopped or followed by another has nothing to say any more. */
        private void say(Stage stage) {
            tell(() -> watcher.stream(stage));
        }

        private void tell(Runnable news) {
            activity.root.post(
                    () -> {
                        if (!activity.alive() || activity.opusStreamClient != client) return;
                        news.run();
                    });
        }

        private void over(Stage stage) {
            activity.root.post(
                    () -> {
                        if (activity.opusStreamClient != client) return;
                        activity.stopOpusVoiceStream();
                        if (activity.alive()) watcher.stream(stage);
                    });
        }

        @Override
        public void onConnected(String codec, int sampleRate) {
            say(Stage.LISTENING);
        }

        @Override
        public void onLaneChanged(String lane, String reason) {}

        @Override
        public void onAudioReplyChunk(int decodedBytes, int frameCount) {
            if (frameCount == 1) say(Stage.SPEAKING);
        }

        @Override
        public void onInterrupted() {
            say(Stage.INTERRUPTED);
        }

        @Override
        public void onTurnComplete(String heard, String reply) {
            tell(() -> watcher.answered(heard, reply));
        }

        @Override
        public void onFallbackToHttpPtt(String reason) {
            over(Stage.NOT_OFFERED);
        }

        @Override
        public void onClosed(int code, String closeKind) {
            over(Stage.CLOSED);
        }

        @Override
        public void onError(String reason) {
            over(Stage.UNREACHABLE);
        }
    }
}
