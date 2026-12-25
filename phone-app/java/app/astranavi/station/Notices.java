package app.astranavi.station;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.drawable.Icon;
import android.os.Build;

/**
 * How this app's notifications look, and the answers under a question. The words of a question
 * stay off a locked screen when the person hides what is private, and an answer is only taken
 * from a phone that is unlocked.
 */
final class Notices {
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
