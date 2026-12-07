package app.astranavi.station;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.view.View;
import android.widget.RemoteViews;

/**
 * Pocket Astra Home-Screen Status Widget: renders Astra's live expressive face, current state
 * ("Mission running: ...", "Approval waiting (N)", "Ready", "Offline mode", "DND active"),
 * and quick tap actions (Open Station, Push-to-Talk, and one-tap Approve when an approval is pending).
 */
public final class AstraStatusWidgetProvider extends AppWidgetProvider {
    static final String ACTION_WIDGET_REFRESH = "app.astranavi.station.WIDGET_REFRESH";

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent != null && ACTION_WIDGET_REFRESH.equals(intent.getAction())) {
            AlertPollerService.pollNow(context);
            refreshAll(context);
        }
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        if (manager == null || widgetIds == null) return;
        CompanionStateStore.Snapshot snapshot = CompanionStateStore.read(context);
        int offlineQueued = OfflineTurnQueue.pendingCount(context);
        AstraFaceRenderer.Expression expr = AstraFaceRenderer.resolveExpression(snapshot);
        Bitmap faceBitmap = AstraFaceRenderer.render(expr, 192);
        String headline = AstraFaceRenderer.statusHeadline(snapshot, offlineQueued);
        String moodBadge = AstraFaceRenderer.moodBadge(expr, snapshot);

        for (int appWidgetId : widgetIds) {
            RemoteViews views = buildRemoteViews(
                    context, appWidgetId, snapshot, faceBitmap, moodBadge, headline);
            manager.updateAppWidget(appWidgetId, views);
        }
    }

    static void refreshAll(Context context) {
        if (context == null) return;
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager == null) return;
        int[] ids =
                manager.getAppWidgetIds(
                        new ComponentName(context, AstraStatusWidgetProvider.class));
        if (ids == null || ids.length == 0) return;
        new AstraStatusWidgetProvider().onUpdate(context, manager, ids);
    }

    private static RemoteViews buildRemoteViews(
            Context context,
            int appWidgetId,
            CompanionStateStore.Snapshot snapshot,
            Bitmap faceBitmap,
            String moodBadge,
            String headline) {
        RemoteViews views =
                new RemoteViews(context.getPackageName(), R.layout.astra_status_widget);
        views.setImageViewBitmap(R.id.widget_astra_face, faceBitmap);
        views.setTextViewText(R.id.widget_mood_badge, moodBadge);
        views.setTextViewText(R.id.widget_status_line, headline);

        String subline = buildSubline(snapshot);
        if (subline.isEmpty()) {
            views.setViewVisibility(R.id.widget_sub_line, View.GONE);
        } else {
            views.setViewVisibility(R.id.widget_sub_line, View.VISIBLE);
            views.setTextViewText(R.id.widget_sub_line, subline);
        }

        // Open Station (or Offline Pocket Astra when unreachable)
        Intent openIntent = new Intent(context, MainActivity.class);
        if (!snapshot.online) {
            openIntent.setAction(MainActivity.ACTION_OPEN_OFFLINE_CHAT);
        }
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi =
                PendingIntent.getActivity(
                        context,
                        appWidgetId * 10 + 1,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_status_root, openPi);
        views.setOnClickPendingIntent(R.id.widget_btn_open, openPi);

        // Push-to-Talk quick action
        Intent talkIntent = new Intent(context, MainActivity.class);
        talkIntent.putExtra(MainActivity.EXTRA_START_VOICE, true);
        talkIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent talkPi =
                PendingIntent.getActivity(
                        context,
                        appWidgetId * 10 + 2,
                        talkIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_btn_talk, talkPi);

        // Approve button (visible ONLY when a remote-approvable approval is waiting; disabled for pcOnly!)
        boolean hasApproval =
                snapshot.online
                        && snapshot.pendingApprovalsCount > 0
                        && !snapshot.pendingApprovalPcOnly
                        && snapshot.pendingApprovalId != null
                        && snapshot.pendingApprovalId.matches("^[A-Za-z0-9_-]{16,40}$");
        if (hasApproval) {
            views.setViewVisibility(R.id.widget_btn_approve, View.VISIBLE);
            views.setViewVisibility(R.id.widget_btn_refresh, View.GONE);
            Intent approveIntent =
                    new Intent(context, ApprovalActionReceiver.class)
                            .setAction(ApprovalActionReceiver.ACTION_RESPOND)
                            .putExtra(
                                    ApprovalActionReceiver.EXTRA_APPROVAL_ID,
                                    snapshot.pendingApprovalId)
                            .putExtra(ApprovalActionReceiver.EXTRA_ALLOW, true)
                            .putExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, 0);
            PendingIntent approvePi =
                    PendingIntent.getBroadcast(
                            context,
                            appWidgetId * 10 + 3,
                            approveIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            views.setOnClickPendingIntent(R.id.widget_btn_approve, approvePi);
        } else {
            views.setViewVisibility(R.id.widget_btn_approve, View.GONE);
            views.setViewVisibility(R.id.widget_btn_refresh, View.VISIBLE);
            Intent refreshIntent =
                    new Intent(context, AstraStatusWidgetProvider.class)
                            .setAction(ACTION_WIDGET_REFRESH);
            PendingIntent refreshPi =
                    PendingIntent.getBroadcast(
                            context,
                            appWidgetId * 10 + 4,
                            refreshIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            views.setOnClickPendingIntent(R.id.widget_btn_refresh, refreshPi);
        }
        return views;
    }

    private static String buildSubline(CompanionStateStore.Snapshot s) {
        if (!s.online) {
            return "Tap Open to chat with on-device Astra";
        }
        if (s.pendingApprovalsCount > 0 && s.pendingApprovalPcOnly) {
            return s.pendingApprovalTitle.isEmpty()
                    ? "Approve on PC only"
                    : ("Approve on PC only · " + s.pendingApprovalTitle);
        }
        if (s.pendingApprovalsCount > 0 && !s.pendingApprovalTitle.isEmpty()) {
            return s.pendingApprovalTitle;
        }
        if (!"unknown".equalsIgnoreCase(s.presenceState) && !s.presenceState.isEmpty()) {
            return "Presence: " + s.presenceState;
        }
        return "";
    }
}
