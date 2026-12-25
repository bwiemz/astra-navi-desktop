package app.astranavi.station;

/**
 * The PC that words were said for. Taken at the moment they are given, and asked again before they,
 * or what came back for them, are sent or kept: that can be minutes later, and this phone may belong
 * to another PC by then. Words from before there was any PC are for the first one.
 */
final class ForPc {
    private static final Object LOCK = new Object();
    /** How often this phone has left a PC since the app was started. */
    private static int left;
    private static int underway;

    private final int then;
    private boolean over;

    private ForPc() {
        then = left;
    }

    /** A message for the PC this phone belongs to now. It is under way until {@link #arrived}. */
    static ForPc message() {
        synchronized (LOCK) {
            underway++;
            return new ForPc();
        }
    }

    /** The PC this phone belongs to now, for words that are not on their way. */
    static ForPc now() {
        synchronized (LOCK) {
            ForPc pc = new ForPc();
            pc.over = true;
            return pc;
        }
    }

    /** How many messages have neither been taken by the PC nor been kept for it. */
    static int underway() {
        synchronized (LOCK) {
            return underway;
        }
    }

    /** The message has been answered, kept or given up. */
    void arrived() {
        synchronized (LOCK) {
            if (over) return;
            over = true;
            if (then == left) underway--;
        }
    }

    /** False once this phone has left that PC. */
    boolean still() {
        synchronized (LOCK) {
            return then == left;
        }
    }

    /**
     * Does what is only right while this phone belongs to that PC; it cannot leave the PC meanwhile.
     * Returns false, with nothing done, when it has left already.
     */
    boolean whileStill(Runnable what) {
        synchronized (LOCK) {
            if (then != left) return false;
            what.run();
            return true;
        }
    }

    /** This phone leaves its PC: {@code go} takes away what was kept here for it. */
    static void leave(Runnable go) {
        synchronized (LOCK) {
            left++;
            underway = 0;
            go.run();
        }
    }
}
