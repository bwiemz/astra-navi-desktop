package app.astranavi.station;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Person;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.util.Log;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.Collections;
import java.util.Locale;
import org.json.JSONObject;

/**
 * Android 16 Live Updates (Notification.ProgressStyle) & opt-in BubbleMetadata helper.
 *
 * - On Android 16+ (SDK_INT >= 36): constructs a promotable Live Update notification using
 *   Notification.ProgressStyle (Segment + Point + setRequestPromotedOngoing(true)), strictly
 *   gated by canPostPromotedNotifications() & hasPromotableCharacteristics(), without custom
 *   views, colorized styling, or group-summary flags. Uses reflection so this compiles cleanly
 *   against android-35/android.jar under -Xlint:all -Werror.
 * - On Android 10-15 (SDK_INT < 36): posts a clean standard ongoing progress notification.
 * - Supports opt-in BubbleMetadata backed by MessagingStyle + long-lived ShortcutInfo + Person
 *   targeting non-exported AstraBubbleActivity (FLAG_SECURE, zero FOREGROUND_SERVICE).
 */
final class LiveMissionNotificationHelper {
    private static final String TAG = "AstraLiveMission";
    static final String CHANNEL_ID = "live_mission_updates";
    static final String BUBBLE_CHANNEL_ID = "astra_mission_bubbles";
    static final String BUBBLE_SHORTCUT_ID = "astra_mission_bubble";
    static final int LIVE_MISSION_NOTIFY_ID = 47894;
    static final int BUBBLE_NOTIFY_ID = 47895;

    static final class PostResult {
        final boolean posted;
        final boolean promoted;
        final boolean progressStyleUsed;
        final boolean bubblePosted;
        final int doneSteps;
        final int totalSteps;

        PostResult(
                boolean posted,
                boolean promoted,
                boolean progressStyleUsed,
                boolean bubblePosted,
                int doneSteps,
                int totalSteps) {
            this.posted = posted;
            this.promoted = promoted;
            this.progressStyleUsed = progressStyleUsed;
            this.bubblePosted = bubblePosted;
            this.doneSteps = doneSteps;
            this.totalSteps = totalSteps;
        }
    }

    private LiveMissionNotificationHelper() {}

    static PostResult syncFromCompanionState(Context context, JSONObject stateJson) {
        if (context == null || stateJson == null) {
            return new PostResult(false, false, false, false, 0, 0);
        }
        JSONObject mission = stateJson.optJSONObject("activeMission");
        if (mission == null) {
            cancelMissionNotifications(context);
            return new PostResult(false, false, false, false, 0, 0);
        }
        String title = mission.optString("title", "").trim();
        if (title.isEmpty()) {
            cancelMissionNotifications(context);
            return new PostResult(false, false, false, false, 0, 0);
        }
        int total = Math.max(1, mission.optInt("totalSteps", 1));
        int done = Math.max(0, Math.min(total, mission.optInt("doneSteps", 0)));
        String status = phase(context, mission.optString("state", ""));
        String roomLabel = extractActiveRoomLabel(stateJson);
        if (!roomLabel.isEmpty()) {
            status = context.getString(R.string.live_mission_in_room, status, roomLabel);
        }
        return postOrUpdateMissionProgress(
                context, title, done, total, status, CompanionStateStore.isLiveBubbleEnabled(context));
    }

    /** How the PC's word for the state of a task reads to a person. */
    static String phase(Context context, String state) {
        switch (state.trim().toLowerCase(Locale.ROOT)) {
            case "awaiting_approval":
                return context.getString(R.string.phase_waiting);
            case "planned":
                return context.getString(R.string.phase_planned);
            case "blocked":
            case "cancelled":
                return context.getString(R.string.phase_stopped);
            case "completed":
                return context.getString(R.string.phase_done);
            default:
                return context.getString(R.string.phase_working);
        }
    }

    static String extractActiveRoomLabel(JSONObject stateJson) {
        if (stateJson == null) return "";
        JSONObject continuity = stateJson.optJSONObject("continuity");
        if (continuity == null) return "";
        JSONObject activeRoom = continuity.optJSONObject("activeRoom");
        if (activeRoom == null || !activeRoom.optBoolean("fresh", true)) return "";
        String roomId = activeRoom.optString("roomId", "").trim();
        if (roomId.isEmpty()) return "";
        StringBuilder clean = new StringBuilder();
        for (int i = 0; i < roomId.length() && clean.length() < 32; i++) {
            char ch = roomId.charAt(i);
            if (Character.isLetterOrDigit(ch) || ch == ' ' || ch == '-' || ch == '_') {
                clean.append(ch);
            }
        }
        return clean.toString().trim();
    }

    /**
     * Immediately clears local phone mission/bubble notifications when a cross-device dismissal
     * revocation arrives from Watch, Desktop, or Room Voice PE.
     */
    static void handleCrossDeviceDismissal(Context context, String notificationId) {
        if (context == null || notificationId == null || notificationId.trim().isEmpty()) return;
        cancelMissionNotifications(context);
    }

    static PostResult postOrUpdateMissionProgress(
            Context context,
            String missionTitle,
            int doneSteps,
            int totalSteps,
            String phaseText,
            boolean includeBubble) {
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null || !canPostNotifications(context)) {
            return new PostResult(false, false, false, false, doneSteps, totalSteps);
        }
        ensureLiveChannel(context, nm);

        int safeTotal = Math.max(1, totalSteps);
        int safeDone = Math.max(0, Math.min(safeTotal, doneSteps));
        String safeTitle =
                missionTitle == null || missionTitle.trim().isEmpty()
                        ? context.getString(R.string.live_mission_fallback_title)
                        : missionTitle.trim();
        String safePhase =
                phaseText == null || phaseText.trim().isEmpty()
                        ? context.getString(R.string.phase_working)
                        : phaseText.trim();
        String body =
                context.getString(
                        R.string.live_mission_progress_body, safeDone, safeTotal, safePhase);

        Intent openIntent =
                new Intent(context, MainActivity.class)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi =
                PendingIntent.getActivity(
                        context,
                        LIVE_MISSION_NOTIFY_ID,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder =
                Notices.builder(context, CHANNEL_ID)
                        .setContentTitle(safeTitle)
                        .setContentText(body)
                        .setContentIntent(openPi)
                        .setCategory(Notification.CATEGORY_PROGRESS)
                        .setOngoing(true)
                        .setOnlyAlertOnce(true);

        boolean progressStyleApplied = false;
        boolean promoted = false;
        if (Build.VERSION.SDK_INT >= 36 && canPostPromotedNotifications(nm)) {
            progressStyleApplied = applyAndroid16ProgressStyle(context, builder, safeDone, safeTotal);
            if (progressStyleApplied) {
                setRequestPromotedOngoing(builder, true);
                setShortCriticalText(builder, safeDone + "/" + safeTotal);
            }
        }
        if (!progressStyleApplied) {
            builder.setProgress(safeTotal, safeDone, false);
        }

        Notification notif = builder.build();
        if (Build.VERSION.SDK_INT >= 36 && progressStyleApplied) {
            promoted = hasPromotableCharacteristics(notif);
        }
        nm.notify(LIVE_MISSION_NOTIFY_ID, notif);

        boolean bubblePosted = false;
        if (includeBubble) {
            bubblePosted = postMissionBubble(context, nm, safeTitle, body);
        }

        Log.i(
                TAG,
                "Posted live mission update sdk="
                        + Build.VERSION.SDK_INT
                        + " progress="
                        + safeDone
                        + "/"
                        + safeTotal
                        + " progressStyle="
                        + progressStyleApplied
                        + " promoted="
                        + promoted
                        + " bubble="
                        + bubblePosted);
        return new PostResult(
                true, promoted, progressStyleApplied, bubblePosted, safeDone, safeTotal);
    }

    static boolean postMissionBubble(
            Context context, NotificationManager nm, String missionTitle, String statusBody) {
        if (context == null || nm == null || !canPostNotifications(context)) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false;
        ensureBubbleChannel(context, nm);

        Icon avatarIcon =
                Icon.createWithBitmap(
                        AstraFaceRenderer.render(
                                context, AstraFaceRenderer.Expression.FOCUSED_MISSION, 128));
        Person astraPerson =
                new Person.Builder()
                        .setName(context.getString(R.string.app_name))
                        .setKey("astra_companion_person")
                        .setIcon(avatarIcon)
                        .setImportant(true)
                        .build();

        Intent bubbleIntent =
                new Intent(context, AstraBubbleActivity.class)
                        .setAction(Intent.ACTION_VIEW);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            piFlags |= PendingIntent.FLAG_MUTABLE;
        }
        PendingIntent bubblePi =
                PendingIntent.getActivity(context, BUBBLE_NOTIFY_ID, bubbleIntent, piFlags);

        try {
            ShortcutManager sm = context.getSystemService(ShortcutManager.class);
            if (sm != null) {
                ShortcutInfo shortcut =
                        new ShortcutInfo.Builder(context, BUBBLE_SHORTCUT_ID)
                                .setShortLabel(context.getString(R.string.app_name))
                                .setLongLabel(context.getString(R.string.live_bubble_shortcut_label))
                                .setIcon(avatarIcon)
                                .setPerson(astraPerson)
                                .setLongLived(true)
                                .setIntent(bubbleIntent)
                                .build();
                sm.pushDynamicShortcut(shortcut);
            }
        } catch (Exception err) {
            Log.w(TAG, "Unable to push long-lived bubble shortcut: " + err.getClass().getSimpleName());
        }

        Notification.BubbleMetadata bubbleMeta =
                new Notification.BubbleMetadata.Builder(bubblePi, avatarIcon)
                        .setDesiredHeight(520)
                        .setAutoExpandBubble(false)
                        .setSuppressNotification(false)
                        .build();

        Notification.MessagingStyle style =
                new Notification.MessagingStyle(astraPerson)
                        .setConversationTitle(missionTitle)
                        .addMessage(statusBody, System.currentTimeMillis(), astraPerson);

        Notification bubbleNotif =
                Notices.builder(context, BUBBLE_CHANNEL_ID)
                        .setCategory(Notification.CATEGORY_MESSAGE)
                        .setShortcutId(BUBBLE_SHORTCUT_ID)
                        .setStyle(style)
                        .setBubbleMetadata(bubbleMeta)
                        .setContentIntent(bubblePi)
                        .setOnlyAlertOnce(true)
                        .build();

        nm.notify(BUBBLE_NOTIFY_ID, bubbleNotif);
        Log.i(TAG, "Posted opt-in mission BubbleMetadata notification shortcut=" + BUBBLE_SHORTCUT_ID);
        return true;
    }

    static void cancelMissionNotifications(Context context) {
        if (context == null) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.cancel(LIVE_MISSION_NOTIFY_ID);
            nm.cancel(BUBBLE_NOTIFY_ID);
        }
    }

    /**
     * Reflectively builds Android 16 Notification.ProgressStyle with Segment and Point trackers
     * so compilation against android-35/android.jar stays warning-free under -Xlint:all -Werror.
     */
    private static boolean applyAndroid16ProgressStyle(
            Context context, Notification.Builder builder, int doneSteps, int totalSteps) {
        try {
            Class<?> styleCls = Class.forName("android.app.Notification$ProgressStyle");
            Class<?> segmentCls = Class.forName("android.app.Notification$ProgressStyle$Segment");
            Class<?> pointCls = Class.forName("android.app.Notification$ProgressStyle$Point");

            Object progressStyle = styleCls.getDeclaredConstructor().newInstance();
            Constructor<?> segCtor = segmentCls.getDeclaredConstructor(int.class);
            Method segSetColor = segmentCls.getMethod("setColor", int.class);
            Object seg = segCtor.newInstance(totalSteps);
            segSetColor.invoke(seg, context.getColor(R.color.sky));

            Method addSeg = styleCls.getMethod("addProgressSegment", segmentCls);
            addSeg.invoke(progressStyle, seg);

            Constructor<?> ptCtor = pointCls.getDeclaredConstructor(int.class);
            Method ptSetColor = pointCls.getMethod("setColor", int.class);
            Method addPt = styleCls.getMethod("addProgressPoint", pointCls);
            for (int step = 1; step <= totalSteps; step++) {
                Object pt = ptCtor.newInstance(step);
                ptSetColor.invoke(pt, context.getColor(step <= doneSteps ? R.color.ok : R.color.quietest));
                addPt.invoke(progressStyle, pt);
            }

            Method setProgress = styleCls.getMethod("setProgress", int.class);
            setProgress.invoke(progressStyle, doneSteps);
            Method setStyled = styleCls.getMethod("setStyledByProgress", boolean.class);
            setStyled.invoke(progressStyle, true);

            builder.setStyle((Notification.Style) progressStyle);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    static boolean canPostPromotedNotifications(NotificationManager nm) {
        if (nm == null || Build.VERSION.SDK_INT < 36) return false;
        try {
            Method m = NotificationManager.class.getMethod("canPostPromotedNotifications");
            Object res = m.invoke(nm);
            return Boolean.TRUE.equals(res);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void setRequestPromotedOngoing(Notification.Builder builder, boolean promote) {
        try {
            Method m = Notification.Builder.class.getMethod("setRequestPromotedOngoing", boolean.class);
            m.invoke(builder, promote);
        } catch (Throwable ignored) {
            // API < 36
        }
    }

    private static void setShortCriticalText(Notification.Builder builder, String text) {
        try {
            Method m = Notification.Builder.class.getMethod("setShortCriticalText", String.class);
            m.invoke(builder, text);
        } catch (Throwable ignored) {
            // API < 36
        }
    }

    static boolean hasPromotableCharacteristics(Notification notif) {
        if (notif == null || Build.VERSION.SDK_INT < 36) return false;
        try {
            Method m = Notification.class.getMethod("hasPromotableCharacteristics");
            Object res = m.invoke(notif);
            return Boolean.TRUE.equals(res);
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static void ensureLiveChannel(Context context, NotificationManager nm) {
        NotificationChannel channel =
                new NotificationChannel(
                        CHANNEL_ID,
                        context.getString(R.string.live_mission_channel_name),
                        NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription(context.getString(R.string.live_mission_channel_desc));
        nm.createNotificationChannel(channel);
    }

    private static void ensureBubbleChannel(Context context, NotificationManager nm) {
        NotificationChannel channel =
                new NotificationChannel(
                        BUBBLE_CHANNEL_ID,
                        context.getString(R.string.live_bubble_channel_name),
                        NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(context.getString(R.string.live_bubble_channel_desc));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            channel.setAllowBubbles(true);
        }
        nm.createNotificationChannel(channel);
    }

    private static boolean canPostNotifications(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true;
        return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    static java.util.List<String> expectedShortcutIds() {
        return Collections.singletonList(BUBBLE_SHORTCUT_ID);
    }
}
