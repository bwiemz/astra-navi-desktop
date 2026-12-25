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
 * The home screen widget: her face, one line about what she is doing, one line about what waits,
 * and two buttons. A question is looked at before it is answered, so the widget opens it and does
 * not answer it.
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
        Bitmap faceBitmap = AstraFaceRenderer.render(context, expr, 192);
        String headline = AstraFaceRenderer.statusHeadline(context, snapshot, offlineQueued);

        for (int appWidgetId : widgetIds) {
            RemoteViews views =
                    buildRemoteViews(context, appWidgetId, snapshot, faceBitmap, headline);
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
            String headline) {
        RemoteViews views =
                new RemoteViews(context.getPackageName(), R.layout.astra_status_widget);
        views.setImageViewBitmap(R.id.widget_astra_face, faceBitmap);
        views.setTextViewText(R.id.widget_status_line, headline);

        String subline = buildSubline(context, snapshot);
        if (subline.isEmpty()) {
            views.setViewVisibility(R.id.widget_sub_line, View.GONE);
        } else {
            views.setViewVisibility(R.id.widget_sub_line, View.VISIBLE);
            views.setTextViewText(R.id.widget_sub_line, subline);
        }

        // Her page, or the chat on this phone while the PC is away.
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

        // Talking to her, with the microphone on.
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

        // The full question is on her page; what needs the PC itself is said in the line below.
        boolean hasQuestion =
                snapshot.online
                        && snapshot.pendingApprovalsCount > 0
                        && !snapshot.pendingApprovalPcOnly;
        views.setTextViewText(
                R.id.widget_btn_open,
                context.getString(hasQuestion ? R.string.action_look : R.string.widget_open_button));
        return views;
    }

    private static String buildSubline(Context context, CompanionStateStore.Snapshot s) {
        if (!s.online || s.pendingApprovalsCount == 0) return "";
        if (s.pendingApprovalPcOnly) return context.getString(R.string.approval_pc_only_badge);
        return s.pendingApprovalTitle;
    }
}
