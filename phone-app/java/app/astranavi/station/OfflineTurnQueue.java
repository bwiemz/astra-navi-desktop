package app.astranavi.station;

import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Durable local store for offline user + Pocket Astra conversation turns computed by the
 * on-device small language model while the desktop Station is unreachable.
 * Writes atomically to private app files so turns survive crashes and sync idempotently on reconnect.
 */
final class OfflineTurnQueue {
    private static final String FILE_NAME = "offline_turns.json";
    /** How many stay here to be read again. One that is not on the PC yet stays whatever their number. */
    private static final int MAX_TURNS = 100;
    private static final Object LOCK = new Object();
    private static final SecureRandom RNG = new SecureRandom();

    static final class Turn {
        final String id;
        final String said;
        final String reply;
        final String at;
        final String mood;
        final String model;
        final boolean synced;

        Turn(
                String id,
                String said,
                String reply,
                String at,
                String mood,
                String model,
                boolean synced) {
            this.id = id;
            this.said = said;
            this.reply = reply;
            this.at = at;
            this.mood = mood;
            this.model = model;
            this.synced = synced;
        }

        JSONObject toJson() throws Exception {
            return new JSONObject()
                    .put("id", id)
                    .put("said", said)
                    .put("reply", reply)
                    .put("at", at)
                    .put("mood", mood)
                    .put("model", model)
                    .put("synced", synced);
        }

        JSONObject toSyncPayload() throws Exception {
            return new JSONObject()
                    .put("id", id)
                    .put("said", said)
                    .put("reply", reply)
                    .put("at", at)
                    .put("mood", mood)
                    .put("model", model);
        }

        static Turn fromJson(JSONObject obj) {
            if (obj == null) return null;
            String id = obj.optString("id", "").trim();
            String said = obj.optString("said", "").trim();
            String reply = obj.optString("reply", "").trim();
            if (id.isEmpty() || said.isEmpty()) return null;
            return new Turn(
                    id,
                    said,
                    reply,
                    obj.optString("at", isoNow()),
                    obj.optString("mood", "offline"),
                    obj.optString("model", "on-device"),
                    obj.optBoolean("synced", false));
        }
    }

    private OfflineTurnQueue() {}

    static Turn enqueue(Context context, String said, String reply, String mood, String model) {
        String cleanSaid = clip(said, 2000);
        String cleanReply = clip(reply, 2000);
        if (cleanSaid.isEmpty()) return null;
        Turn turn =
                new Turn(
                        newTurnId(),
                        cleanSaid,
                        cleanReply,
                        isoNow(),
                        mood == null || mood.trim().isEmpty() ? "neutral" : mood.trim(),
                        model == null || model.trim().isEmpty() ? "on-device-gguf" : model.trim(),
                        false);
        int pendingAfter;
        synchronized (LOCK) {
            List<Turn> all = readLocked(context);
            all.add(turn);
            int over = all.size() - MAX_TURNS;
            for (Iterator<Turn> oldest = all.iterator(); over > 0 && oldest.hasNext(); ) {
                if (!oldest.next().synced) continue;
                oldest.remove();
                over--;
            }
            writeLocked(context, all);
            pendingAfter = countUnsynced(all);
        }
        CompanionStateStore.updateQueuedTurnCount(context, pendingAfter);
        return turn;
    }

    static List<Turn> pending(Context context) {
        synchronized (LOCK) {
            List<Turn> all = readLocked(context);
            List<Turn> out = new ArrayList<>();
            for (Turn t : all) {
                if (!t.synced) out.add(t);
            }
            return out;
        }
    }

    static int pendingCount(Context context) {
        return pending(context).size();
    }

    static List<Turn> recent(Context context, int limit) {
        synchronized (LOCK) {
            List<Turn> all = readLocked(context);
            int start = Math.max(0, all.size() - Math.max(1, limit));
            return new ArrayList<>(all.subList(start, all.size()));
        }
    }

    static int markSynced(Context context, Set<String> syncedIds) {
        if (syncedIds == null || syncedIds.isEmpty()) return 0;
        int updated = 0;
        int pendingAfter;
        synchronized (LOCK) {
            List<Turn> all = readLocked(context);
            List<Turn> next = new ArrayList<>(all.size());
            for (Turn t : all) {
                if (!t.synced && syncedIds.contains(t.id)) {
                    next.add(new Turn(t.id, t.said, t.reply, t.at, t.mood, t.model, true));
                    updated++;
                } else {
                    next.add(t);
                }
            }
            if (updated > 0) writeLocked(context, next);
            pendingAfter = countUnsynced(next);
        }
        if (updated > 0) {
            CompanionStateStore.updateQueuedTurnCount(context, pendingAfter);
        }
        return updated;
    }

    static void clearAll(Context context) {
        synchronized (LOCK) {
            File file = storeFile(context);
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
        CompanionStateStore.updateQueuedTurnCount(context, 0);
    }

    private static int countUnsynced(List<Turn> turns) {
        int count = 0;
        for (Turn t : turns) {
            if (!t.synced) count++;
        }
        return count;
    }

    private static File storeFile(Context context) {
        return new File(context.getFilesDir(), FILE_NAME);
    }

    private static List<Turn> readLocked(Context context) {
        List<Turn> out = new ArrayList<>();
        File file = storeFile(context);
        if (!file.isFile()) return out;
        try {
            byte[] raw = Files.readAllBytes(file.toPath());
            JSONArray arr = new JSONArray(new String(raw, StandardCharsets.UTF_8));
            for (int i = 0; i < arr.length(); i++) {
                Turn t = Turn.fromJson(arr.optJSONObject(i));
                if (t != null) out.add(t);
            }
        } catch (Exception ignored) {
            // corrupt file falls back cleanly
        }
        return out;
    }

    private static void writeLocked(Context context, List<Turn> turns) {
        File file = storeFile(context);
        File tmp = new File(context.getFilesDir(), FILE_NAME + ".tmp");
        try {
            JSONArray arr = new JSONArray();
            for (Turn t : turns) {
                arr.put(t.toJson());
            }
            byte[] bytes = arr.toString().getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(bytes);
                fos.getFD().sync();
            }
            if (!tmp.renameTo(file)) {
                try (FileOutputStream fos = new FileOutputStream(file)) {
                    fos.write(bytes);
                    fos.getFD().sync();
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Exception ignored) {
            if (tmp.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        }
    }

    private static String newTurnId() {
        byte[] rand = new byte[6];
        RNG.nextBytes(rand);
        StringBuilder hex = new StringBuilder(12);
        for (byte b : rand) hex.append(String.format(Locale.ROOT, "%02x", b & 0xFF));
        return "offline-" + System.currentTimeMillis() + "-" + hex;
    }

    private static String isoNow() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.ROOT);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static String clip(String raw, int max) {
        if (raw == null) return "";
        String t = raw.trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
