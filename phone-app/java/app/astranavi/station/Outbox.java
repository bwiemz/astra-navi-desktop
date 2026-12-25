package app.astranavi.station;

import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What was written for the PC and has not been taken by it, oldest first: on this app's own screens
 * and on her page alike. The page's own store would not do, because it belongs to one address of
 * the PC and goes when that changes.
 */
final class Outbox {
    private static final String KEY = "native_outbox";

    /** The PC takes a message with the same id once, however often and whichever way it comes. */
    static final class Message {
        final String id;
        final String text;

        Message(String id, String text) {
            this.id = id;
            this.text = text;
        }

        /** Something that was written just now. */
        static Message of(String text) {
            return new Message(UUID.randomUUID().toString(), text);
        }
    }

    private Outbox() {}

    static synchronized List<Message> all(SharedPreferences prefs) {
        List<Message> all = new ArrayList<>();
        boolean older = false;
        try {
            JSONArray list = new JSONArray(prefs.getString(KEY, "[]"));
            for (int i = 0; i < list.length(); i++) {
                JSONObject one = list.optJSONObject(i);
                if (one != null) {
                    all.add(new Message(one.optString("id"), one.optString("text")));
                } else {
                    // Up to beta 7 the words were kept alone.
                    all.add(Message.of(list.optString(i)));
                    older = true;
                }
            }
        } catch (JSONException broken) {
            // what cannot be read cannot be sent either
        }
        if (older) write(prefs, all);
        return all;
    }

    static synchronized void keep(SharedPreferences prefs, Message message) {
        List<Message> all = all(prefs);
        for (Message one : all) {
            if (one.id.equals(message.id)) return;
        }
        all.add(message);
        write(prefs, all);
    }

    static synchronized void drop(SharedPreferences prefs, String id) {
        List<Message> all = all(prefs);
        if (all.removeIf(one -> one.id.equals(id))) write(prefs, all);
    }

    static synchronized void clear(SharedPreferences prefs) {
        prefs.edit().remove(KEY).apply();
    }

    /** The list as her page reads it: [{"id": …, "text": …}, …]. */
    static String json(SharedPreferences prefs) {
        return json(all(prefs));
    }

    /** Hands the words over to a page that keeps them itself, as those of PCs up to beta 7 do. */
    static synchronized String takeWords(SharedPreferences prefs) {
        JSONArray words = new JSONArray();
        for (Message one : all(prefs)) words.put(one.text);
        clear(prefs);
        return words.toString();
    }

    private static void write(SharedPreferences prefs, List<Message> all) {
        prefs.edit().putString(KEY, json(all)).apply();
    }

    private static String json(List<Message> all) {
        JSONArray list = new JSONArray();
        try {
            for (Message one : all) {
                list.put(new JSONObject().put("id", one.id).put("text", one.text));
            }
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
        return list.toString();
    }
}
