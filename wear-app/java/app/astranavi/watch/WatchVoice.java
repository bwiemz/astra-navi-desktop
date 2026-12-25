package app.astranavi.watch;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;
import java.io.ByteArrayOutputStream;

/** Records what is said on the watch, 16 kHz in memory only, and hands it over as one WAV. */
final class WatchVoice {
    private static final String TAG = "AstraWatchVoice";
    private static final int VOICE_RATE = 16000;
    /** Twenty seconds. */
    private static final int MAX_PCM_BYTES = 640_000;
    /** Less than this is a slip of the finger. */
    private static final int MIN_PCM_BYTES = 1600;

    private AudioRecord audioRecord;
    private Thread recordThread;
    private ByteArrayOutputStream pcmBuffer;
    private volatile boolean recording;

    boolean isRecording() {
        return recording;
    }

    /** False when the microphone cannot be had. The permission has been given before this. */
    boolean start() {
        int minBuf =
                AudioRecord.getMinBufferSize(
                        VOICE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : 6400, 6400);
        try {
            AudioRecord rec =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.MIC)
                            .setAudioFormat(
                                    new AudioFormat.Builder()
                                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                            .setSampleRate(VOICE_RATE)
                                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                                            .build())
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                rec.release();
                return false;
            }
            ByteArrayOutputStream pcm = new ByteArrayOutputStream(16_000);
            audioRecord = rec;
            pcmBuffer = pcm;
            recording = true;
            rec.startRecording();
            Thread t = new Thread(() -> read(rec, pcm), "astra-watch-mic");
            recordThread = t;
            t.start();
            return true;
        } catch (SecurityException | IllegalArgumentException | IllegalStateException
                | UnsupportedOperationException err) {
            Log.w(TAG, "Microphone failed err=" + err.getClass().getSimpleName());
            stop();
            return false;
        }
    }

    private void read(AudioRecord rec, ByteArrayOutputStream pcm) {
        byte[] chunk = new byte[2048];
        while (recording) {
            int n = rec.read(chunk, 0, chunk.length);
            if (n < 0 || pcm.size() + n > MAX_PCM_BYTES) break;
            pcm.write(chunk, 0, n);
        }
    }

    /** Stops, and gives what was said as a WAV, or null when that was too little to be anything. */
    byte[] stop() {
        recording = false;
        AudioRecord rec = audioRecord;
        Thread t = recordThread;
        ByteArrayOutputStream pcm = pcmBuffer;
        audioRecord = null;
        recordThread = null;
        pcmBuffer = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) rec.stop();
            } catch (IllegalStateException ignored) {
                // Stopped already.
            }
        }
        if (t != null) {
            try {
                t.join(400L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (rec != null) rec.release();
        if (pcm == null || pcm.size() < MIN_PCM_BYTES) return null;
        return wrapWav(pcm.toByteArray());
    }

    private static byte[] wrapWav(byte[] pcm) {
        int len = pcm.length;
        byte[] out = new byte[44 + len];
        text(out, 0, "RIFF");
        leInt(out, 4, 36 + len);
        text(out, 8, "WAVEfmt ");
        leInt(out, 16, 16);
        leShort(out, 20, 1);
        leShort(out, 22, 1);
        leInt(out, 24, VOICE_RATE);
        leInt(out, 28, VOICE_RATE * 2);
        leShort(out, 32, 2);
        leShort(out, 34, 16);
        text(out, 36, "data");
        leInt(out, 40, len);
        System.arraycopy(pcm, 0, out, 44, len);
        return out;
    }

    private static void text(byte[] b, int o, String letters) {
        for (int i = 0; i < letters.length(); i++) b[o + i] = (byte) letters.charAt(i);
    }

    private static void leInt(byte[] b, int o, int v) {
        b[o] = (byte) (v & 0xFF);
        b[o + 1] = (byte) ((v >>> 8) & 0xFF);
        b[o + 2] = (byte) ((v >>> 16) & 0xFF);
        b[o + 3] = (byte) ((v >>> 24) & 0xFF);
    }

    private static void leShort(byte[] b, int o, int v) {
        b[o] = (byte) (v & 0xFF);
        b[o + 1] = (byte) ((v >>> 8) & 0xFF);
    }
}
