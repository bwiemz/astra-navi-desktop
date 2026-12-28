package app.astranavi.station;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import app.astranavi.core.QuestionFacts;
import java.util.ArrayList;
import java.util.List;

/**
 * How this app's notifications look, and the answers under a question. The words of a question
 * stay off a locked screen when the person hides what is private, and an answer is only taken
 * from a phone that is unlocked.
 */
final class Notices {
    /** The height, in dp, that an opened notification has for its words above the buttons. */
    private static final int ROOM_HEIGHT = 160;
    /** What stands beside the words: the edges of the list, the icon and the margins. */
    private static final int BESIDE_WORDS = 104;
    /** As much of one line as is written where the whole question does not fit. */
    private static final int MOST_OF_A_LINE = 160;

    private Notices() {}

    static Notification.Builder builder(Context context, String channel) {
        Notification outside =
                plain(context, channel)
                        .setContentTitle(context.getString(R.string.app_name))
                        .setContentText(context.getString(R.string.notif_hidden_words))
                        .build();
        return plain(context, channel)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setPublicVersion(outside);
    }

    private static Notification.Builder plain(Context context, String channel) {
        return new Notification.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_notify)
                .setColor(context.getColor(R.color.sky));
    }

    /** A button under a notification. One that answers for the person has the phone unlocked first. */
    static Notification.Action action(Context context, int label, PendingIntent go, boolean answers) {
        Notification.Action.Builder action =
                new Notification.Action.Builder(
                        Icon.createWithResource(context, R.drawable.ic_notify),
                        context.getString(label),
                        go);
        if (answers && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            action.setAuthenticationRequired(true);
        }
        return action.build();
    }

    /**
     * Writes under a question what the PC has checked, in the order of her page, or that the PC
     * does not say.
     *
     * @return whether it may be answered here: not when the opened notification has no room for all
     *     of it, nor when it comes up over other apps, with buttons under a single line
     */
    static boolean writeQuestion(
            Context context,
            Notification.Builder builder,
            String channel,
            String text,
            QuestionFacts facts,
            boolean pcOnly) {
        List<String> lines = new ArrayList<>();
        if (!text.isEmpty()) lines.add(text);
        FactWords words = new FactWords(context);
        String told = facts == null ? "" : facts.pcOnlyReason(words);
        if (pcOnly) {
            lines.add(context.getString(R.string.approval_pc_only_badge));
            if (!told.isEmpty()) lines.add(told);
        }
        if (facts == null) {
            lines.add(context.getString(R.string.fact_none));
        } else {
            lines.add(context.getString(R.string.fact_touches, facts.touches(words)));
            lines.add(context.getString(R.string.fact_undo, facts.undo(words)));
            lines.add(context.getString(R.string.fact_sent, facts.sent(words)));
            if (!facts.exact.trim().isEmpty()) {
                int what = facts.isChange ? R.string.fact_changes : R.string.fact_runs;
                lines.add(context.getString(what, facts.exact));
            }
            lines.addAll(facts.warnings(words));
            for (String reason : facts.reasons()) {
                lines.add(context.getString(R.string.fact_why, reason));
            }
        }
        boolean whole = facts == null || fits(context, String.join("\n", lines));
        if (!whole) lines.replaceAll(line -> QuestionFacts.cut(line, MOST_OF_A_LINE));
        String all = String.join("\n", lines);
        builder.setContentText(all).setStyle(new Notification.BigTextStyle().bigText(all));
        return facts == null || whole && !popsUp(context, channel);
    }

    private static boolean fits(Context context, String text) {
        // Longer than this cannot fit, and need not be measured.
        if (text.length() > 1_000) return false;
        DisplayMetrics screen = context.getResources().getDisplayMetrics();
        Configuration now = context.getResources().getConfiguration();
        TextPaint paint = new TextPaint();
        paint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 14f, screen));
        int width = Math.round((now.smallestScreenWidthDp - BESIDE_WORDS) * screen.density);
        StaticLayout layout =
                StaticLayout.Builder.obtain(text, 0, text.length(), paint, Math.max(1, width))
                        .build();
        return layout.getHeight() <= ROOM_HEIGHT * screen.density;
    }

    private static boolean popsUp(Context context, String channel) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        NotificationChannel mine = nm == null ? null : nm.getNotificationChannel(channel);
        return mine != null && mine.getImportance() >= NotificationManager.IMPORTANCE_HIGH;
    }

    /**
     * Puts "Don't allow", "Allow once" and "Look" under a question. Whoever answers here decides on
     * what the notification shows, so a question whose command is not in it gets "Look" alone.
     */
    static void addAnswers(
            Context context,
            Notification.Builder builder,
            String id,
            int notifyId,
            PendingIntent look) {
        builder.addAction(
                action(
                        context,
                        R.string.action_decline,
                        answer(context, id, false, notifyId, notifyId * 2 + 1),
                        true));
        builder.addAction(
                action(
                        context,
                        R.string.action_approve,
                        answer(context, id, true, notifyId, notifyId * 2),
                        true));
        addLook(context, builder, look);
    }

    /** Opens the whole question on her page. */
    static void addLook(Context context, Notification.Builder builder, PendingIntent look) {
        builder.addAction(action(context, R.string.action_look, look, false));
    }

    private static PendingIntent answer(
            Context context, String id, boolean allow, int notifyId, int request) {
        Intent intent =
                new Intent(context, ApprovalActionReceiver.class)
                        .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                        .putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, id)
                        .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, allow)
                        .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, notifyId);
        return PendingIntent.getBroadcast(
                context,
                request,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static boolean isLocked(Context context) {
        KeyguardManager lock = context.getSystemService(KeyguardManager.class);
        return lock != null && lock.isDeviceLocked();
    }
}
