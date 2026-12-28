package app.astranavi.station;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.util.Base64;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Zero-dependency RFC 6455 pinned-TLS {@code wss://} 20 ms Opus streaming voice client for Android
 * 10+ (minSdk 29).
 *
 * <p>Security and runtime invariants:
 * <ul>
 *   <li>Reuses {@link PinnedTls#openPinnedSocket} with exact 64-hex DER SHA-256 pinning and private
 *       mesh authority checks before any HTTP upgrade byte leaves the device.
 *   <li>Never places bearer or session tokens in URLs; transmits {@code Authorization: Bearer} and
 *       {@code X-Session} strictly in the RFC 6455 upgrade request headers.
 *   <li>Caps incoming WebSocket frames and fragmented messages strictly at {@code <= 64 KiB}
 *       ({@value #MAX_FRAME_BYTES} bytes), closing with {@code 1009} on oversize payloads.
 *   <li>Encodes and decodes 20 ms mono Opus frames via framework {@link MediaCodec}
 *       ({@link MediaFormat#MIMETYPE_AUDIO_OPUS}, 48 kHz = 960 samples = 1920 B PCM16), with clean
 *       PCM16 fallback when an emulator lacks a software Opus codec.
 *   <li>Asks for her spoken reply as PCM16 and plays it as what the Station's {@code started}
 *       event says it is, never as what this phone sends itself.
 *   <li>Uses {@link MediaRecorder.AudioSource#VOICE_COMMUNICATION} + {@link AcousticEchoCanceler},
 *       API 31+ Bluetooth HFP/LE Audio routing via {@link AudioManager#setCommunicationDevice},
 *       and instant {@link #triggerBargeIn()} ({@code AudioTrack.pause(); AudioTrack.flush();} +
 *       {@code {"type":"interrupt"}}).
 *   <li>Never logs private user or Astra reply text to {@code logcat} (logs only {@code bytes=},
 *       {@code frames=}, {@code codec=}, {@code type=}, {@code code=}).
 * </ul>
 */
final class OpusVoiceStreamClient {
    private static final String TAG = "AstraOpusVoice";
    private static final String WS_PATH = "/api/voice/stream";
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    static final String CAPABILITY_OPUS_WSS = "opus-wss-v1";
    static final int MIN_OPUS_PROTOCOL_VERSION = 4;

    static final int MAX_FRAME_BYTES = 65_536;
    private static final int MAX_HTTP_HEADER_BYTES = 16_384;
    private static final int CONNECT_TIMEOUT_MS = 6_000;
    private static final int HANDSHAKE_READ_TIMEOUT_MS = 6_000;

    static final int OPUS_SAMPLE_RATE = 48_000;
    static final int PCM_FALLBACK_SAMPLE_RATE = 16_000;
    static final int FRAME_DURATION_MS = 20;
    static final int OPUS_FRAME_SAMPLES = (OPUS_SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 960
    static final int OPUS_FRAME_PCM_BYTES = OPUS_FRAME_SAMPLES * 2; // 1920
    static final int PCM_FALLBACK_FRAME_BYTES =
            ((PCM_FALLBACK_SAMPLE_RATE * FRAME_DURATION_MS) / 1000) * 2; // 640
    private static final int OPUS_BITRATE_BPS = 24_000;
    /** The rate her voice is made at, so the reply is asked for as it is. */
    static final int REPLY_SAMPLE_RATE = 24_000;

    static final int CLOSE_NORMAL = 1000;
    static final int CLOSE_POLICY_VIOLATION = 1008;
    static final int CLOSE_MESSAGE_TOO_BIG = 1009;
    static final int CLOSE_HANDS_OFF = 4003;
    static final int CLOSE_REPLACED = 4009;

    private static final int OP_CONTINUATION = 0x0;
    private static final int OP_TEXT = 0x1;
    private static final int OP_BINARY = 0x2;
    private static final int OP_CLOSE = 0x8;
    private static final int OP_PING = 0x9;
    private static final int OP_PONG = 0xA;

    private static final SecureRandom SECURE_RANDOM = new SecureRandom();

    static final class Capabilities {
        final int protocolVersion;
        final int minCompanionProtocolVersion;
        final boolean supportsOpusWss;
        final boolean reachable;
        final int httpStatus;

        Capabilities(
                int protocolVersion,
                int minCompanionProtocolVersion,
                boolean supportsOpusWss,
                boolean reachable,
                int httpStatus) {
            this.protocolVersion = protocolVersion;
            this.minCompanionProtocolVersion = minCompanionProtocolVersion;
            this.supportsOpusWss = supportsOpusWss;
            this.reachable = reachable;
            this.httpStatus = httpStatus;
        }
    }

    interface Listener {
        void onConnected(String codec, int sampleRate);

        void onLaneChanged(String lane, String reason);

        void onAudioReplyChunk(int decodedBytes, int frameCount);

        void onInterrupted();

        /** @param heard what the PC made out; empty when that was nothing
         *  @param reply all she said, when the PC sends it with her voice; empty otherwise */
        void onTurnComplete(String heard, String reply);

        void onFallbackToHttpPtt(String reason);

        void onClosed(int code, String closeKind);

        void onError(String reason);
    }

    private final Context appContext;
    private final Listener listener;
    private final Object sendLock = new Object();
    private final Object audioLock = new Object();
    private final AtomicBoolean active = new AtomicBoolean(false);
    /** Set once, when it is ended: a connection that is still being made then opens nothing. */
    private volatile boolean ended;
    private final AtomicBoolean captureRunning = new AtomicBoolean(false);
    private final AtomicBoolean bargeInSent = new AtomicBoolean(false);
    private final AtomicInteger sentFrames = new AtomicInteger(0);
    private final AtomicInteger receivedAudioFrames = new AtomicInteger(0);
    private final AtomicLong receivedAudioBytes = new AtomicLong(0L);

    private volatile SSLSocket socket;
    private volatile OutputStream socketOut;
    private volatile Thread readerThread;
    private volatile Thread captureThread;
    private volatile String activeCodec = "opus";
    private volatile int activeSampleRate = OPUS_SAMPLE_RATE;
    /** What the Station says her reply is sent as; empty while it has not said. */
    private volatile String replyCodec = "";
    private volatile int replySampleRate;

    private MediaCodec opusEncoder;
    private MediaCodec opusDecoder;
    private AudioRecord audioRecord;
    private AcousticEchoCanceler aec;
    private volatile ReplyPlayer replyPlayer;
    private int savedAudioMode = AudioManager.MODE_INVALID;
    private boolean commDeviceBound;
    private long encoderPtsUs;
    private long decoderPtsUs;

    OpusVoiceStreamClient(Context context, Listener listener) {
        this.appContext = context.getApplicationContext();
        this.listener = listener;
    }

    /**
     * Queries pinned {@code GET /api/companion/state} to inspect Station protocol version and
     * {@code "opus-wss-v1"} capability without ever downgrading TLS pinning.
     */
    static Capabilities probeCapabilities(
            String address, String expectedHex, String bearerToken, String sessionToken) {
        HttpsURLConnection conn = null;
        try {
            conn = PinnedTls.openPinned(address, expectedHex, "/api/companion/state");
            conn.setConnectTimeout(4_000);
            conn.setReadTimeout(5_000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            if (bearerToken != null && !bearerToken.trim().isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
            }
            if (sessionToken != null && !sessionToken.trim().isEmpty()) {
                conn.setRequestProperty("X-Session", sessionToken.trim());
            }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                return new Capabilities(1, 1, false, true, status);
            }
            String body = readSmallStream(conn.getInputStream(), MAX_FRAME_BYTES);
            JSONObject json = new JSONObject(body);
            int proto = json.optInt("protocolVersion", 1);
            int minProto = json.optInt("minCompanionProtocolVersion", 1);
            boolean hasCap = false;
            JSONArray caps = json.optJSONArray("capabilities");
            if (caps != null) {
                for (int i = 0; i < caps.length(); i++) {
                    if (CAPABILITY_OPUS_WSS.equals(caps.optString(i, ""))) {
                        hasCap = true;
                        break;
                    }
                }
            }
            boolean supports = hasCap || proto >= MIN_OPUS_PROTOCOL_VERSION;
            Log.i(
                    TAG,
                    "Capability probe protocolVersion="
                            + proto
                            + " minProto="
                            + minProto
                            + " opusWss="
                            + supports);
            return new Capabilities(proto, minProto, supports, true, status);
        } catch (Exception err) {
            Log.w(TAG, "Capability probe failed err=" + err.getClass().getSimpleName());
            return new Capabilities(1, 1, false, false, 0);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    boolean isActive() {
        return active.get();
    }

    boolean isCapturing() {
        return captureRunning.get();
    }

    String getActiveCodec() {
        return activeCodec;
    }

    int getActiveSampleRate() {
        return activeSampleRate;
    }

    int getSentFrameCount() {
        return sentFrames.get();
    }

    int getReceivedAudioFrameCount() {
        return receivedAudioFrames.get();
    }

    long getReceivedAudioByteCount() {
        return receivedAudioBytes.get();
    }

    /**
     * Connects to the paired Station's {@code wss://<address>/api/voice/stream} over pinned TLS,
     * initializes 20 ms Opus codec (or PCM16 fallback) and {@link AudioTrack}, sends the JSON
     * {@code start} frame, and begins reading server frames on a dedicated daemon thread.
     * One object is one connection: after {@link #stop} or {@link #close} it makes no other.
     */
    boolean connect(
            String address,
            String expectedHex,
            String bearerToken,
            String sessionToken,
            boolean startLiveMic) {
        if (ended) return false;
        if (bearerToken == null || bearerToken.trim().isEmpty()) {
            notifyError("missing-bearer-token");
            return false;
        }
        try {
            // Prepare codecs & playback path before opening stream so start frame advertises exact codec.
            initAudioAndCodecs();

            SSLSocket sslSocket =
                    PinnedTls.openPinnedSocket(
                            address, expectedHex, CONNECT_TIMEOUT_MS, HANDSHAKE_READ_TIMEOUT_MS);
            BufferedInputStream in = new BufferedInputStream(sslSocket.getInputStream(), 8_192);
            OutputStream out = sslSocket.getOutputStream();

            performRfc6455Handshake(sslSocket, in, out, address, bearerToken.trim(), sessionToken);

            // Disable HTTP read timeout after RFC 6455 upgrade so long voice sessions remain open.
            sslSocket.setSoTimeout(0);
            this.socket = sslSocket;
            this.socketOut = out;
            this.active.set(true);
            if (ended) {
                // Ended while the PC was still being reached, before there was anything to close.
                close();
                return false;
            }
            this.bargeInSent.set(false);
            this.sentFrames.set(0);
            this.receivedAudioFrames.set(0);
            this.receivedAudioBytes.set(0L);

            sendControlStart();

            Thread reader = new Thread(() -> readLoop(in), "astra-opus-ws-read");
            reader.setDaemon(true);
            this.readerThread = reader;
            reader.start();

            Log.i(
                    TAG,
                    "Connected pinned wss voice stream codec="
                            + activeCodec
                            + " sampleRate="
                            + activeSampleRate
                            + " frameMs="
                            + FRAME_DURATION_MS);
            if (listener != null) {
                listener.onConnected(activeCodec, activeSampleRate);
            }
            if (startLiveMic) {
                startMicrophoneCapture();
            }
            return true;
        } catch (UpgradeStatusException upgradeErr) {
            Log.w(
                    TAG,
                    "Voice WS upgrade rejected status="
                            + upgradeErr.statusCode
                            + " fallback="
                            + upgradeErr.shouldFallback);
            close();
            if (upgradeErr.shouldFallback) {
                if (listener != null) {
                    listener.onFallbackToHttpPtt("http-" + upgradeErr.statusCode);
                }
            } else {
                notifyError("upgrade-http-" + upgradeErr.statusCode);
            }
            return false;
        } catch (Exception err) {
            Log.w(TAG, "Voice WS connect failed err=" + err.getClass().getSimpleName());
            close();
            notifyError(err.getClass().getSimpleName());
            return false;
        }
    }

    /**
     * Starts live microphone capture using {@link MediaRecorder.AudioSource#VOICE_COMMUNICATION}
     * with {@link AcousticEchoCanceler} and streams 20 ms encoded Opus (or PCM16 fallback) frames.
     */
    boolean startMicrophoneCapture() {
        if (!active.get() || captureRunning.get()) return false;
        final int sampleRate = activeSampleRate;
        final int frameBytes =
                "opus".equals(activeCodec) ? OPUS_FRAME_PCM_BYTES : PCM_FALLBACK_FRAME_BYTES;
        int minBuf =
                AudioRecord.getMinBufferSize(
                        sampleRate,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : frameBytes * 4, frameBytes * 4);
        try {
            AudioFormat format =
                    new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(sampleRate)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .build();
            AudioRecord recorder =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                            .setAudioFormat(format)
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                recorder.release();
                return false;
            }
            AcousticEchoCanceler createdAec = null;
            if (AcousticEchoCanceler.isAvailable()) {
                createdAec = AcousticEchoCanceler.create(recorder.getAudioSessionId());
                if (createdAec != null) {
                    createdAec.setEnabled(true);
                }
            }
            synchronized (audioLock) {
                if (ended || !active.get()) {
                    // Ended while the microphone was being opened: nothing would turn it off again.
                    recorder.release();
                    if (createdAec != null) createdAec.release();
                    return false;
                }
                this.audioRecord = recorder;
                this.aec = createdAec;
                captureRunning.set(true);
                recorder.startRecording();
            }
            Log.i(
                    TAG,
                    "Mic capture started sampleRate="
                            + sampleRate
                            + " aecEnabled="
                            + (createdAec != null && createdAec.getEnabled()));
            Thread t =
                    new Thread(
                            () -> {
                                byte[] pcmFrame = new byte[frameBytes];
                                while (active.get() && captureRunning.get()) {
                                    int read = readFullPcm(recorder, pcmFrame);
                                    if (read <= 0) break;
                                    if (read < frameBytes) {
                                        for (int i = read; i < frameBytes; i++) {
                                            pcmFrame[i] = 0;
                                        }
                                    }
                                    if (!sendPcm20msFrame(pcmFrame)) {
                                        break;
                                    }
                                }
                            },
                            "astra-opus-mic");
            t.setDaemon(true);
            this.captureThread = t;
            t.start();
            return true;
        } catch (SecurityException | IllegalStateException | IllegalArgumentException err) {
            Log.w(TAG, "Mic capture unavailable err=" + err.getClass().getSimpleName());
            stopMicrophoneCapture();
            return false;
        }
    }

    void stopMicrophoneCapture() {
        AudioRecord rec;
        AcousticEchoCanceler echo;
        synchronized (audioLock) {
            captureRunning.set(false);
            rec = this.audioRecord;
            echo = this.aec;
            this.audioRecord = null;
            this.aec = null;
        }
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            rec.release();
        }
        if (echo != null) {
            try {
                echo.release();
            } catch (RuntimeException ignored) {
                // best effort
            }
        }
        Thread ct = this.captureThread;
        this.captureThread = null;
        if (ct != null && ct != Thread.currentThread()) {
            try {
                ct.join(350L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /**
     * Encodes a single 20 ms mono PCM16 frame into Opus (when Opus encoder is active) or transmits
     * raw PCM16 fallback bytes as an RFC 6455 masked binary frame.
     */
    boolean sendPcm20msFrame(byte[] pcm16Bytes) {
        if (!active.get() || pcm16Bytes == null || pcm16Bytes.length == 0) return false;
        try {
            if ("opus".equals(activeCodec)) {
                List<byte[]> encodedPackets = encodeOpusFrame(pcm16Bytes);
                for (byte[] packet : encodedPackets) {
                    if (packet.length > 0 && packet.length <= MAX_FRAME_BYTES) {
                        sendWsFrame(OP_BINARY, packet);
                        int count = sentFrames.incrementAndGet();
                        if (count == 1 || count % 25 == 0) {
                            Log.i(TAG, "Sent Opus frame frames=" + count + " bytes=" + packet.length);
                        }
                    }
                }
                return true;
            }
            if (pcm16Bytes.length <= MAX_FRAME_BYTES) {
                sendWsFrame(OP_BINARY, pcm16Bytes);
                int count = sentFrames.incrementAndGet();
                if (count == 1 || count % 25 == 0) {
                    Log.i(TAG, "Sent PCM16 frame frames=" + count + " bytes=" + pcm16Bytes.length);
                }
                return true;
            }
            return false;
        } catch (IOException | IllegalStateException err) {
            // A codec that breaks says so with an IllegalStateException, on this thread of ours.
            Log.w(TAG, "Failed to send audio frame err=" + err.getClass().getSimpleName());
            return false;
        }
    }

    /** Sends JSON {@code {"type":"end"}} signalling end-of-speech turn to the Station. */
    void sendEndOfSpeech() {
        if (!active.get()) return;
        try {
            sendTextFrame("{\"type\":\"end\"}");
            Log.i(TAG, "Sent end-of-speech frames=" + sentFrames.get());
        } catch (IOException err) {
            Log.w(TAG, "Failed to send end frame err=" + err.getClass().getSimpleName());
        }
    }

    /**
     * Instant barge-in: empties what is still to play and flushes the {@link AudioTrack} (without
     * zero-muting volume so hardware AEC reference remains intact), and emits
     * {@code {"type":"interrupt"}}. What the Station sent before it heard of it is not played.
     */
    void triggerBargeIn() {
        bargeInSent.set(true);
        ReplyPlayer player = this.replyPlayer;
        if (player != null) player.cut();
        if (active.get()) {
            try {
                sendTextFrame("{\"type\":\"interrupt\"}");
                Log.i(TAG, "Barge-in interrupt sent");
            } catch (IOException err) {
                Log.w(TAG, "Barge-in send failed err=" + err.getClass().getSimpleName());
            }
        }
    }

    /** Ends it from the main thread: the microphone is off when this returns, the rest follows. */
    void stop() {
        ended = true;
        stopMicrophoneCapture();
        Thread t = new Thread(this::close, "astra-opus-teardown");
        t.setDaemon(true);
        t.start();
    }

    /** Cleanly closes the WebSocket, releases codecs, AudioRecord, AEC, AudioTrack, and BT route. */
    void close() {
        ended = true;
        boolean wasActive = active.getAndSet(false);
        stopMicrophoneCapture();
        SSLSocket s = this.socket;
        if (wasActive && s != null && !s.isClosed()) {
            try {
                sendCloseFrame(CLOSE_NORMAL, "client-close");
            } catch (IOException ignored) {
                // ignore teardown error
            }
        }
        this.socket = null;
        this.socketOut = null;
        if (s != null) {
            try {
                s.close();
            } catch (IOException ignored) {
                // ignore
            }
        }
        Thread rt = this.readerThread;
        this.readerThread = null;
        if (rt != null && rt != Thread.currentThread()) {
            rt.interrupt();
        }
        releaseAudioAndCodecs();
    }

    // ---------------------------------------------------------------- RFC 6455 handshake & frames

    private void performRfc6455Handshake(
            SSLSocket sslSocket,
            InputStream in,
            OutputStream out,
            String authority,
            String bearerToken,
            String sessionToken)
            throws IOException, GeneralSecurityException {
        byte[] nonce = new byte[16];
        SECURE_RANDOM.nextBytes(nonce);
        String wsKey = Base64.encodeToString(nonce, Base64.NO_WRAP);

        StringBuilder req = new StringBuilder(384);
        req.append("GET ").append(WS_PATH).append(" HTTP/1.1\r\n");
        req.append("Host: ").append(authority).append("\r\n");
        req.append("Upgrade: websocket\r\n");
        req.append("Connection: Upgrade\r\n");
        req.append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n");
        req.append("Sec-WebSocket-Version: 13\r\n");
        req.append("Authorization: Bearer ").append(bearerToken).append("\r\n");
        if (sessionToken != null && !sessionToken.trim().isEmpty()) {
            req.append("X-Session: ").append(sessionToken.trim()).append("\r\n");
        }
        req.append("\r\n");

        out.write(req.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();

        String statusLine = readAsciiLine(in, MAX_HTTP_HEADER_BYTES);
        if (statusLine == null || !statusLine.startsWith("HTTP/1.1 ")) {
            throw new IOException("Invalid WebSocket upgrade status line");
        }
        int statusCode = parseHttpStatus(statusLine);
        int headerBytes = statusLine.length() + 2;
        String acceptHeader = null;
        String upgradeHeader = null;
        while (true) {
            String line = readAsciiLine(in, MAX_HTTP_HEADER_BYTES - headerBytes);
            if (line == null) throw new EOFException("Truncated WebSocket upgrade headers");
            headerBytes += line.length() + 2;
            if (headerBytes > MAX_HTTP_HEADER_BYTES) {
                throw new IOException("WebSocket upgrade response headers exceeded cap");
            }
            if (line.isEmpty()) break;
            int colon = line.indexOf(':');
            if (colon > 0) {
                String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String val = line.substring(colon + 1).trim();
                if ("sec-websocket-accept".equals(name)) {
                    acceptHeader = val;
                } else if ("upgrade".equals(name)) {
                    upgradeHeader = val;
                }
            }
        }
        if (statusCode != 101) {
            boolean fallback = statusCode == 404 || statusCode == 426 || statusCode == 501;
            throw new UpgradeStatusException(statusCode, fallback);
        }
        if (upgradeHeader == null || !"websocket".equalsIgnoreCase(upgradeHeader)) {
            throw new IOException("Missing Upgrade: websocket header");
        }
        String expectedAccept = computeWebSocketAccept(wsKey);
        if (acceptHeader == null
                || !MessageDigest.isEqual(
                        expectedAccept.getBytes(StandardCharsets.US_ASCII),
                        acceptHeader.getBytes(StandardCharsets.US_ASCII))) {
            throw new IOException("Sec-WebSocket-Accept mismatch");
        }
        if (sslSocket.isClosed()) {
            throw new IOException("Pinned SSLSocket closed during upgrade");
        }
    }

    static String computeWebSocketAccept(String wsKey) throws GeneralSecurityException {
        byte[] sha1 =
                MessageDigest.getInstance("SHA-1")
                        .digest((wsKey + WS_GUID).getBytes(StandardCharsets.US_ASCII));
        return Base64.encodeToString(sha1, Base64.NO_WRAP);
    }

    private void sendControlStart() throws IOException {
        try {
            JSONObject start =
                    new JSONObject()
                            .put("type", "start")
                            .put("codec", activeCodec)
                            .put("sampleRate", activeSampleRate)
                            .put("frameMs", FRAME_DURATION_MS)
                            .put("raw", true)
                            .put("replyCodec", "pcm16")
                            .put("replySampleRate", REPLY_SAMPLE_RATE);
            sendTextFrame(start.toString());
        } catch (Exception err) {
            throw new IOException("Failed to build start control frame", err);
        }
    }

    private void sendTextFrame(String text) throws IOException {
        byte[] utf8 = text.getBytes(StandardCharsets.UTF_8);
        if (utf8.length > MAX_FRAME_BYTES) {
            throw new IOException("Outgoing text frame exceeds 64 KiB cap");
        }
        sendWsFrame(OP_TEXT, utf8);
    }

    private void sendCloseFrame(int code, String reason) throws IOException {
        byte[] reasonBytes =
                reason == null ? new byte[0] : reason.getBytes(StandardCharsets.UTF_8);
        int cappedReasonLen = Math.min(reasonBytes.length, 123);
        byte[] payload = new byte[2 + cappedReasonLen];
        payload[0] = (byte) ((code >> 8) & 0xFF);
        payload[1] = (byte) (code & 0xFF);
        if (cappedReasonLen > 0) {
            System.arraycopy(reasonBytes, 0, payload, 2, cappedReasonLen);
        }
        sendWsFrame(OP_CLOSE, payload);
    }

    /** Writes a client-masked RFC 6455 frame atomically under {@link #sendLock}. */
    private void sendWsFrame(int opcode, byte[] payload) throws IOException {
        OutputStream out = this.socketOut;
        if (out == null) throw new IOException("WebSocket output stream closed");
        int len = payload == null ? 0 : payload.length;
        if (len > MAX_FRAME_BYTES) {
            throw new IOException("Frame exceeds 64 KiB cap");
        }
        byte[] mask = new byte[4];
        SECURE_RANDOM.nextBytes(mask);
        int extLenBytes = len <= 125 ? 0 : (len <= 65_535 ? 2 : 8);
        int headerLen = 2 + extLenBytes + 4;
        byte[] frame = new byte[headerLen + len];
        frame[0] = (byte) (0x80 | (opcode & 0x0F));
        int pos = 2;
        if (len <= 125) {
            frame[1] = (byte) (0x80 | len);
        } else if (len <= 65_535) {
            frame[1] = (byte) (0x80 | 126);
            frame[2] = (byte) ((len >> 8) & 0xFF);
            frame[3] = (byte) (len & 0xFF);
            pos = 4;
        } else {
            frame[1] = (byte) (0x80 | 127);
            long bigLen = len & 0xFFFFFFFFL;
            for (int i = 0; i < 8; i++) {
                frame[2 + i] = (byte) ((bigLen >>> (56 - (i * 8))) & 0xFFL);
            }
            pos = 10;
        }
        System.arraycopy(mask, 0, frame, pos, 4);
        pos += 4;
        for (int i = 0; i < len; i++) {
            frame[pos + i] = (byte) (payload[i] ^ mask[i & 3]);
        }
        synchronized (sendLock) {
            out.write(frame);
            out.flush();
        }
    }

    private void readLoop(InputStream in) {
        int fragmentedOpcode = -1;
        ByteArrayOutputStream fragmentedBuffer = new ByteArrayOutputStream();
        try {
            while (active.get()) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;

                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long payloadLen = b1 & 0x7F;
                if (payloadLen == 126) {
                    int hi = readUnsignedByte(in);
                    int lo = readUnsignedByte(in);
                    payloadLen = (hi << 8) | lo;
                } else if (payloadLen == 127) {
                    payloadLen = 0L;
                    for (int i = 0; i < 8; i++) {
                        payloadLen = (payloadLen << 8) | readUnsignedByte(in);
                    }
                }
                if (payloadLen < 0 || payloadLen > MAX_FRAME_BYTES) {
                    Log.w(TAG, "Closing WS on oversize frame bytes=" + payloadLen);
                    try {
                        sendCloseFrame(CLOSE_MESSAGE_TOO_BIG, "frame-too-large");
                    } catch (IOException ignored) {
                        // best effort
                    }
                    handleServerClose(CLOSE_MESSAGE_TOO_BIG, "oversize");
                    return;
                }

                byte[] maskKey = null;
                if (masked) {
                    maskKey = new byte[4];
                    readFully(in, maskKey, 0, 4);
                }
                int len = (int) payloadLen;
                byte[] payload = new byte[len];
                if (len > 0) {
                    readFully(in, payload, 0, len);
                    if (maskKey != null) {
                        for (int i = 0; i < len; i++) {
                            payload[i] = (byte) (payload[i] ^ maskKey[i & 3]);
                        }
                    }
                }

                // Control frames (0x8..0xF) may appear mid-fragmentation per RFC 6455 Section 5.5.
                if ((opcode & 0x08) != 0) {
                    if (opcode == OP_PING) {
                        if (payload.length <= 125) {
                            sendWsFrame(OP_PONG, payload);
                        }
                    } else if (opcode == OP_PONG) {
                        Log.d(TAG, "WS pong received bytes=" + payload.length);
                    } else if (opcode == OP_CLOSE) {
                        int code = CLOSE_NORMAL;
                        String reason = "";
                        if (payload.length >= 2) {
                            code = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
                            if (payload.length > 2) {
                                reason =
                                        new String(
                                                payload,
                                                2,
                                                payload.length - 2,
                                                StandardCharsets.UTF_8);
                            }
                        }
                        if (active.getAndSet(false)) {
                            try {
                                sendCloseFrame(code, "");
                            } catch (IOException ignored) {
                                // peer already closing
                            }
                        }
                        handleServerClose(code, reason);
                        return;
                    }
                    continue;
                }

                if (opcode == OP_CONTINUATION) {
                    if (fragmentedOpcode == -1) {
                        throw new IOException("Unexpected continuation frame");
                    }
                    if (fragmentedBuffer.size() + len > MAX_FRAME_BYTES) {
                        try {
                            sendCloseFrame(CLOSE_MESSAGE_TOO_BIG, "message-too-large");
                        } catch (IOException ignored) {
                            // best effort
                        }
                        handleServerClose(CLOSE_MESSAGE_TOO_BIG, "oversize");
                        return;
                    }
                    fragmentedBuffer.write(payload);
                    if (fin) {
                        dispatchDataFrame(fragmentedOpcode, fragmentedBuffer.toByteArray());
                        fragmentedOpcode = -1;
                        fragmentedBuffer.reset();
                    }
                } else if (opcode == OP_TEXT || opcode == OP_BINARY) {
                    if (fin) {
                        dispatchDataFrame(opcode, payload);
                    } else {
                        fragmentedOpcode = opcode;
                        fragmentedBuffer.reset();
                        fragmentedBuffer.write(payload);
                    }
                }
            }
            // The PC went without a closing frame.
            if (active.get()) notifyError("connection-lost");
        } catch (IOException err) {
            if (active.get()) {
                Log.w(TAG, "Voice WS read loop ended err=" + err.getClass().getSimpleName());
                notifyError(err.getClass().getSimpleName());
            }
        } finally {
            close();
        }
    }

    private void dispatchDataFrame(int opcode, byte[] payload) {
        if (opcode == OP_BINARY) {
            handleIncomingAudioFrame(payload);
            return;
        }
        if (opcode == OP_TEXT) {
            handleIncomingJsonFrame(new String(payload, StandardCharsets.UTF_8), payload.length);
        }
    }

    private void handleIncomingJsonFrame(String rawJson, int byteLen) {
        try {
            JSONObject obj = new JSONObject(rawJson);
            String type = obj.optString("type", "").trim();
            // Privacy invariant: NEVER log private transcript or reply prose!
            Log.i(TAG, "WS event type=" + type + " bytes=" + byteLen);
            if ("lane".equals(type)) {
                String lane = obj.optString("lane", "default");
                String reason = obj.optString("reason", "");
                if (listener != null) listener.onLaneChanged(lane, reason);
            } else if ("started".equals(type)) {
                bargeInSent.set(false);
                String codec = obj.optString("replyCodec", "");
                int rate = obj.optInt("replySampleRate", 0);
                if (!codec.isEmpty() && rate > 0) {
                    replySampleRate = rate;
                    replyCodec = codec;
                }
            } else if ("interrupted".equals(type)) {
                bargeInSent.set(false);
                if (listener != null) listener.onInterrupted();
            } else if ("reply-end".equals(type)
                    || "done".equals(type)
                    || "turn_complete".equals(type)) {
                if (listener != null) {
                    listener.onTurnComplete(
                            obj.optString("transcript", "").trim(),
                            obj.optString("reply", "").trim());
                }
            } else if ("error".equals(type)) {
                String code = obj.optString("code", "stream-error");
                notifyError(code);
            }
        } catch (Exception err) {
            Log.w(TAG, "Ignored malformed WS JSON bytes=" + byteLen);
        }
    }

    private void handleIncomingAudioFrame(byte[] packet) {
        // After a barge-in, what still arrives is the rest of the reply he cut off.
        if (packet == null || packet.length == 0 || bargeInSent.get()) return;
        String codec = replyCodec;
        byte[] pcmBytes = null;
        if ("pcm16".equals(codec)) {
            pcmBytes = packet;
        } else if ("opus".equals(codec)) {
            pcmBytes = decodeOpusFrame(packet);
        }
        if (pcmBytes == null || pcmBytes.length == 0) return;
        int frames = receivedAudioFrames.incrementAndGet();
        long totalBytes = receivedAudioBytes.addAndGet(pcmBytes.length);
        if (frames == 1 || frames % 25 == 0) {
            Log.i(TAG, "Received audio frames=" + frames + " bytes=" + totalBytes);
        }
        ReplyPlayer player = this.replyPlayer;
        if (player != null) player.play(pcmBytes, replySampleRate);
        if (listener != null) {
            listener.onAudioReplyChunk(pcmBytes.length, frames);
        }
    }

    private void handleServerClose(int code, String reason) {
        active.set(false);
        String lower = reason == null ? "" : reason.toLowerCase(Locale.ROOT);
        String closeKind;
        if (code == CLOSE_REPLACED) {
            closeKind = "replaced";
        } else if (code == CLOSE_MESSAGE_TOO_BIG) {
            closeKind = "oversize";
        } else if (code == CLOSE_HANDS_OFF
                || code == CLOSE_POLICY_VIOLATION
                || lower.contains("hands-off")
                || lower.contains("handsoff")) {
            closeKind = "hands-off";
        } else if (code == CLOSE_NORMAL) {
            closeKind = "normal";
        } else {
            closeKind = "closed-" + code;
        }
        Log.i(TAG, "Voice WS closed code=" + code + " kind=" + closeKind);
        if (listener != null) {
            listener.onClosed(code, closeKind);
        }
    }

    // ---------------------------------------------------------------- MediaCodec Opus + AudioTrack + BT

    private void initAudioAndCodecs() {
        releaseAudioAndCodecs();
        configureCommunicationAudioRouting();

        boolean opusReady = false;
        MediaCodec enc = null;
        MediaCodec dec = null;
        try {
            enc = createOpusEncoder();
            dec = createOpusDecoder();
            opusReady = (enc != null && dec != null);
        } catch (Exception err) {
            Log.w(TAG, "Opus MediaCodec unavailable, falling back to PCM16 err=" + err.getClass().getSimpleName());
            releaseCodecQuietly(enc);
            releaseCodecQuietly(dec);
            enc = null;
            dec = null;
        }

        synchronized (audioLock) {
            this.opusEncoder = enc;
            this.opusDecoder = dec;
            this.encoderPtsUs = 0L;
            this.decoderPtsUs = 0L;
            if (opusReady) {
                this.activeCodec = "opus";
                this.activeSampleRate = OPUS_SAMPLE_RATE;
            } else {
                this.activeCodec = "pcm16";
                this.activeSampleRate = PCM_FALLBACK_SAMPLE_RATE;
            }
        }
        // A Station from before it said what it sends always sends PCM16 at the rate of the turn.
        // It fits a PCM16 turn; in an Opus turn it would be taken for Opus, so nothing is played.
        this.replyCodec = opusReady ? "" : "pcm16";
        this.replySampleRate = this.activeSampleRate;
        this.replyPlayer = new ReplyPlayer(TrackOutput::open);
    }

    private static MediaCodec createOpusEncoder() throws IOException {
        MediaCodec codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS);
        MediaFormat format =
                MediaFormat.createAudioFormat(
                        MediaFormat.MIMETYPE_AUDIO_OPUS, OPUS_SAMPLE_RATE, 1);
        format.setInteger(MediaFormat.KEY_BIT_RATE, OPUS_BITRATE_BPS);
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, OPUS_FRAME_PCM_BYTES * 2);
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        codec.start();
        return codec;
    }

    /**
     * Configures Android's framework Opus decoder with RFC 7845 {@code OpusHead} CSD-0, pre-skip
     * CSD-1 (6.5 ms = 312 samples at 48 kHz), and seek pre-roll CSD-2 (80 ms).
     */
    private static MediaCodec createOpusDecoder() throws IOException {
        MediaCodec codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS);
        MediaFormat format =
                MediaFormat.createAudioFormat(
                        MediaFormat.MIMETYPE_AUDIO_OPUS, OPUS_SAMPLE_RATE, 1);
        format.setByteBuffer("csd-0", buildOpusHeadCsd(OPUS_SAMPLE_RATE, 1));
        format.setByteBuffer("csd-1", buildLongLeBuffer(6_500_000L));
        format.setByteBuffer("csd-2", buildLongLeBuffer(80_000_000L));
        codec.configure(format, null, null, 0);
        codec.start();
        return codec;
    }

    private static ByteBuffer buildOpusHeadCsd(int sampleRate, int channels) {
        ByteBuffer buf = ByteBuffer.allocate(19).order(ByteOrder.LITTLE_ENDIAN);
        buf.put((byte) 'O');
        buf.put((byte) 'p');
        buf.put((byte) 'u');
        buf.put((byte) 's');
        buf.put((byte) 'H');
        buf.put((byte) 'e');
        buf.put((byte) 'a');
        buf.put((byte) 'd');
        buf.put((byte) 1); // version
        buf.put((byte) channels);
        buf.putShort((short) 312); // pre-skip
        buf.putInt(sampleRate);
        buf.putShort((short) 0); // output gain
        buf.put((byte) 0); // channel mapping family 0
        buf.flip();
        return buf;
    }

    private static ByteBuffer buildLongLeBuffer(long value) {
        ByteBuffer buf = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN);
        buf.putLong(value);
        buf.flip();
        return buf;
    }

    private List<byte[]> encodeOpusFrame(byte[] pcm16Bytes) {
        List<byte[]> packets = new ArrayList<>();
        synchronized (audioLock) {
            MediaCodec enc = this.opusEncoder;
            if (enc == null) return packets;
            int inIdx = enc.dequeueInputBuffer(10_000L);
            if (inIdx >= 0) {
                ByteBuffer inBuf = enc.getInputBuffer(inIdx);
                if (inBuf != null) {
                    inBuf.clear();
                    int toCopy = Math.min(inBuf.remaining(), pcm16Bytes.length);
                    inBuf.put(pcm16Bytes, 0, toCopy);
                    enc.queueInputBuffer(inIdx, 0, toCopy, encoderPtsUs, 0);
                    encoderPtsUs += FRAME_DURATION_MS * 1000L;
                }
            }
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (true) {
                int outIdx = enc.dequeueOutputBuffer(info, 5_000L);
                if (outIdx >= 0) {
                    try {
                        ByteBuffer outBuf = enc.getOutputBuffer(outIdx);
                        boolean isConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
                        if (outBuf != null && info.size > 0 && !isConfig) {
                            byte[] packet = new byte[info.size];
                            outBuf.position(info.offset);
                            outBuf.limit(info.offset + info.size);
                            outBuf.get(packet);
                            packets.add(packet);
                        }
                    } finally {
                        enc.releaseOutputBuffer(outIdx, false);
                    }
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    continue;
                } else {
                    break;
                }
            }
        }
        return packets;
    }

    private byte[] decodeOpusFrame(byte[] opusPacket) {
        try {
            return decodeOpus(opusPacket);
        } catch (IllegalStateException broken) {
            // One frame a codec cannot take must not end the call, nor the app.
            Log.w(TAG, "Opus frame not decoded err=" + broken.getClass().getSimpleName());
            return null;
        }
    }

    private byte[] decodeOpus(byte[] opusPacket) {
        synchronized (audioLock) {
            MediaCodec dec = this.opusDecoder;
            if (dec == null) return null;
            int inIdx = dec.dequeueInputBuffer(10_000L);
            if (inIdx >= 0) {
                ByteBuffer inBuf = dec.getInputBuffer(inIdx);
                if (inBuf != null) {
                    inBuf.clear();
                    int toCopy = Math.min(inBuf.remaining(), opusPacket.length);
                    inBuf.put(opusPacket, 0, toCopy);
                    dec.queueInputBuffer(inIdx, 0, toCopy, decoderPtsUs, 0);
                    decoderPtsUs += FRAME_DURATION_MS * 1000L;
                }
            }
            ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(OPUS_FRAME_PCM_BYTES);
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            while (true) {
                int outIdx = dec.dequeueOutputBuffer(info, 5_000L);
                if (outIdx >= 0) {
                    try {
                        ByteBuffer outBuf = dec.getOutputBuffer(outIdx);
                        if (outBuf != null && info.size > 0) {
                            byte[] chunk = new byte[info.size];
                            outBuf.position(info.offset);
                            outBuf.limit(info.offset + info.size);
                            outBuf.get(chunk);
                            pcmOut.write(chunk, 0, chunk.length);
                        }
                    } finally {
                        dec.releaseOutputBuffer(outIdx, false);
                    }
                } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    continue;
                } else {
                    break;
                }
            }
            return pcmOut.toByteArray();
        }
    }

    /** Her voice on the phone's own speaker or headset. */
    private static final class TrackOutput implements ReplyPlayer.Output {
        private final AudioTrack audioTrack;

        private TrackOutput(AudioTrack audioTrack) {
            this.audioTrack = audioTrack;
        }

        static ReplyPlayer.Output open(int sampleRate) {
            AudioTrack created = createStreamingAudioTrack(sampleRate);
            return created == null ? null : new TrackOutput(created);
        }

        @Override
        public int write(byte[] pcm, int offset, int length) {
            if (audioTrack.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) audioTrack.play();
            return audioTrack.write(pcm, offset, length, AudioTrack.WRITE_BLOCKING);
        }

        @Override
        public void flush() {
            try {
                // Only a paused track lets go of what it holds.
                audioTrack.pause();
                audioTrack.flush();
            } catch (IllegalStateException ignored) {
                // track already torn down
            }
        }

        @Override
        public void release() {
            flush();
            audioTrack.release();
        }
    }

    private static AudioTrack createStreamingAudioTrack(int sampleRate) {
        try {
            int minBuf =
                    AudioTrack.getMinBufferSize(
                            sampleRate,
                            AudioFormat.CHANNEL_OUT_MONO,
                            AudioFormat.ENCODING_PCM_16BIT);
            int bufBytes = Math.max(minBuf > 0 ? minBuf * 2 : OPUS_FRAME_PCM_BYTES * 4, OPUS_FRAME_PCM_BYTES * 4);
            AudioAttributes attrs =
                    new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build();
            AudioFormat fmt =
                    new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(sampleRate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build();
            AudioTrack track =
                    new AudioTrack.Builder()
                            .setAudioAttributes(attrs)
                            .setAudioFormat(fmt)
                            .setBufferSizeInBytes(bufBytes)
                            .setTransferMode(AudioTrack.MODE_STREAM)
                            .build();
            if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                track.release();
                return null;
            }
            return track;
        } catch (RuntimeException err) {
            Log.w(TAG, "AudioTrack init skipped err=" + err.getClass().getSimpleName());
            return null;
        }
    }

    private void configureCommunicationAudioRouting() {
        AudioManager audioManager = appContext.getSystemService(AudioManager.class);
        if (audioManager == null) return;
        try {
            if (savedAudioMode == AudioManager.MODE_INVALID) {
                savedAudioMode = audioManager.getMode();
            }
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo preferredBt = null;
                for (AudioDeviceInfo dev : audioManager.getAvailableCommunicationDevices()) {
                    int type = dev.getType();
                    if (type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                        preferredBt = dev;
                        break;
                    }
                    if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO && preferredBt == null) {
                        preferredBt = dev;
                    }
                }
                if (preferredBt != null) {
                    commDeviceBound = audioManager.setCommunicationDevice(preferredBt);
                    Log.i(
                            TAG,
                            "Communication BT route type="
                                    + preferredBt.getType()
                                    + " bound="
                                    + commDeviceBound);
                }
            }
        } catch (RuntimeException err) {
            Log.w(TAG, "Audio routing setup skipped err=" + err.getClass().getSimpleName());
        }
    }

    private void clearCommunicationAudioRouting() {
        AudioManager audioManager = appContext.getSystemService(AudioManager.class);
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 31 && commDeviceBound) {
                audioManager.clearCommunicationDevice();
                commDeviceBound = false;
            }
            if (savedAudioMode != AudioManager.MODE_INVALID) {
                audioManager.setMode(savedAudioMode);
                savedAudioMode = AudioManager.MODE_INVALID;
            }
        } catch (RuntimeException ignored) {
            // best-effort teardown
        }
    }

    private void releaseAudioAndCodecs() {
        MediaCodec enc;
        MediaCodec dec;
        ReplyPlayer player = this.replyPlayer;
        this.replyPlayer = null;
        if (player != null) player.close();
        synchronized (audioLock) {
            enc = this.opusEncoder;
            dec = this.opusDecoder;
            this.opusEncoder = null;
            this.opusDecoder = null;
        }
        releaseCodecQuietly(enc);
        releaseCodecQuietly(dec);
        clearCommunicationAudioRouting();
    }

    private static void releaseCodecQuietly(MediaCodec codec) {
        if (codec == null) return;
        try {
            codec.stop();
        } catch (RuntimeException ignored) {
            // ignore
        }
        try {
            codec.release();
        } catch (RuntimeException ignored) {
            // ignore
        }
    }

    // ---------------------------------------------------------------- I/O helpers

    private void notifyError(String reason) {
        if (listener != null) {
            listener.onError(reason);
        }
    }

    private static int readFullPcm(AudioRecord recorder, byte[] dst) {
        int offset = 0;
        while (offset < dst.length) {
            int n = recorder.read(dst, offset, dst.length - offset);
            if (n <= 0) return offset > 0 ? offset : n;
            offset += n;
        }
        return offset;
    }

    private static int readUnsignedByte(InputStream in) throws IOException {
        int v = in.read();
        if (v < 0) throw new EOFException("Unexpected EOF in WebSocket frame");
        return v;
    }

    private static void readFully(InputStream in, byte[] dst, int off, int len) throws IOException {
        int pos = 0;
        while (pos < len) {
            int n = in.read(dst, off + pos, len - pos);
            if (n < 0) throw new EOFException("Unexpected EOF reading WebSocket payload");
            pos += n;
        }
    }

    private static String readAsciiLine(InputStream in, int maxLen) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int prev = -1;
        while (true) {
            int ch = in.read();
            if (ch < 0) return buf.size() == 0 ? null : buf.toString("US-ASCII");
            if (ch == '\n' && prev == '\r') {
                byte[] bytes = buf.toByteArray();
                int end = Math.max(0, bytes.length - 1);
                return new String(bytes, 0, end, StandardCharsets.US_ASCII);
            }
            if (buf.size() >= maxLen) {
                throw new IOException("HTTP upgrade header line too long");
            }
            buf.write(ch);
            prev = ch;
        }
    }

    private static int parseHttpStatus(String statusLine) {
        String[] parts = statusLine.split(" ");
        if (parts.length < 2) return 0;
        try {
            return Integer.parseInt(parts[1]);
        } catch (NumberFormatException err) {
            return 0;
        }
    }

    private static String readSmallStream(InputStream in, int maxBytes) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream(1024);
        byte[] buf = new byte[1024];
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (out.size() + n > maxBytes) {
                throw new IOException("Response body exceeded cap");
            }
            out.write(buf, 0, n);
        }
        return out.toString("UTF-8");
    }

    private static final class UpgradeStatusException extends IOException {
        private static final long serialVersionUID = 1L;
        final int statusCode;
        final boolean shouldFallback;

        UpgradeStatusException(int statusCode, boolean shouldFallback) {
            super("WebSocket upgrade failed with HTTP " + statusCode);
            this.statusCode = statusCode;
            this.shouldFallback = shouldFallback;
        }
    }
}
