package app.astranavi.station;

import java.util.ArrayDeque;

/**
 * Plays her spoken reply on a thread of its own. The network thread only hands frames over: a
 * speaker that is full then holds up nothing and loses nothing, and {@link #cut()} silences her at
 * once. What makes the sound is an {@link Output}, so nothing here needs Android.
 */
final class ReplyPlayer {
    /** Where the sound goes. Its methods are never called two at a time. */
    interface Output {
        /** Takes some of the PCM, waiting for room if it must; how many bytes, negative if broken. */
        int write(byte[] pcm, int offset, int length);

        /** Drops what was written and is not heard yet. */
        void flush();

        void release();
    }

    interface OutputFactory {
        /** An output for 16-bit mono PCM at this rate, or null when the phone has none. */
        Output open(int sampleRate);
    }

    /** The longest reply is well under this; it only bounds what a broken sender can fill. */
    private static final int MOST_QUEUED_MS = 120_000;
    /** Written in pieces this long, so a cut never waits for more than one of them. */
    private static final int PIECE_MS = 20;

    private static final class Frame {
        final byte[] pcm;
        final int sampleRate;

        Frame(byte[] pcm, int sampleRate) {
            this.pcm = pcm;
            this.sampleRate = sampleRate;
        }
    }

    private final OutputFactory factory;
    private final Object queueLock = new Object();
    /** Held for every call on the output; taken after nothing else but itself. */
    private final Object outputLock = new Object();
    private final ArrayDeque<Frame> queue = new ArrayDeque<>();
    private int queuedMs;
    private Thread thread;
    private volatile boolean closed;
    /** Counts the cuts, so a frame taken from the queue before one is not written after it. */
    private volatile int cuts;

    private Output output;
    private int outputRate;

    ReplyPlayer(OutputFactory factory) {
        this.factory = factory;
    }

    /** Queues 16-bit mono PCM to be heard after what is queued already. Never waits. */
    void play(byte[] pcm, int sampleRate) {
        if (pcm.length < 2 || sampleRate <= 0) return;
        synchronized (queueLock) {
            if (closed || queuedMs >= MOST_QUEUED_MS) return;
            queue.add(new Frame(pcm, sampleRate));
            queuedMs += lengthMs(pcm.length, sampleRate);
            if (thread == null) {
                thread = new Thread(this::run, "astra-reply-play");
                thread.setDaemon(true);
                thread.start();
            }
            queueLock.notifyAll();
        }
    }

    /** She stops now: nothing handed over before this is heard any more. */
    void cut() {
        synchronized (queueLock) {
            cuts += 1;
            queue.clear();
            queuedMs = 0;
        }
        synchronized (outputLock) {
            if (output != null) output.flush();
        }
    }

    /** Silences her and lets the output go. Nothing can be played afterwards. */
    void close() {
        synchronized (queueLock) {
            closed = true;
            queue.clear();
            queuedMs = 0;
            queueLock.notifyAll();
        }
        synchronized (outputLock) {
            letOutputGo();
        }
    }

    private void run() {
        while (true) {
            Frame frame;
            int takenAt;
            synchronized (queueLock) {
                while (queue.isEmpty() && !closed) {
                    try {
                        queueLock.wait();
                    } catch (InterruptedException stop) {
                        return;
                    }
                }
                if (closed) return;
                frame = queue.remove();
                queuedMs -= lengthMs(frame.pcm.length, frame.sampleRate);
                takenAt = cuts;
            }
            write(frame, takenAt);
        }
    }

    private void write(Frame frame, int takenAt) {
        int piece = Math.max(2, frame.sampleRate * PIECE_MS / 1000 * 2);
        int length = frame.pcm.length - frame.pcm.length % 2;
        int offset = 0;
        while (offset < length) {
            int taken;
            synchronized (outputLock) {
                if (closed || cuts != takenAt) return;
                try {
                    if (output == null || outputRate != frame.sampleRate) {
                        letOutputGo();
                        output = factory.open(frame.sampleRate);
                        outputRate = frame.sampleRate;
                    }
                    if (output == null) return;
                    taken = output.write(frame.pcm, offset, Math.min(piece, length - offset));
                } catch (RuntimeException broken) {
                    taken = -1;
                }
                if (taken < 0) {
                    // The next frame opens a new one: a headset that came or went breaks the old.
                    letOutputGo();
                    return;
                }
            }
            offset += taken;
            if (taken == 0) {
                try {
                    Thread.sleep(PIECE_MS / 4);
                } catch (InterruptedException stop) {
                    return;
                }
            }
        }
    }

    private void letOutputGo() {
        Output old = output;
        output = null;
        if (old == null) return;
        try {
            old.release();
        } catch (RuntimeException ignored) {
            // it was broken already
        }
    }

    private static int lengthMs(int bytes, int sampleRate) {
        return (int) (bytes * 500L / sampleRate);
    }
}
