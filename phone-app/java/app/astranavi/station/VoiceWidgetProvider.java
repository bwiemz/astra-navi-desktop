package app.astranavi.station;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.widget.RemoteViews;

/**
 * Compact homescreen quick-talk widget showing Astra's live expressive face, live status,
 * and launching Astra Navi directly into push-to-talk capture.
 */
public final class VoiceWidgetProvider extends AppWidgetProvider {
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        if (manager == null || widgetIds == null) return;
        CompanionStateStore.Snapshot snapshot = CompanionStateStore.read(context);
        int offlineQueued = OfflineTurnQueue.pendingCount(context);
        AstraFaceRenderer.Expression expr = AstraFaceRenderer.resolveExpression(snapshot);
        Bitmap face = AstraFaceRenderer.render(expr, 128);
        String status = AstraFaceRenderer.statusHeadline(snapshot, offlineQueued);

        for (int appWidgetId : widgetIds) {
            Intent talkIntent = new Intent(context, MainActivity.class);
            talkIntent.putExtra(MainActivity.EXTRA_START_VOICE, true);
            talkIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent talkPending =
                    PendingIntent.getActivity(
                            context,
                            appWidgetId * 2,
                            talkIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            Intent openIntent = new Intent(context, MainActivity.class);
            openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent openPending =
                    PendingIntent.getActivity(
                            context,
                            appWidgetId * 2 + 1,
                            openIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.voice_widget);
            views.setImageViewBitmap(R.id.widget_voice_face, face);
            views.setTextViewText(R.id.widget_title, status);
            views.setOnClickPendingIntent(R.id.widget_root, openPending);
            views.setOnClickPendingIntent(R.id.widget_action, talkPending);
            manager.updateAppWidget(appWidgetId, views);
        }
    }

    static void refreshAll(Context context) {
        if (context == null) return;
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        if (manager == null) return;
        int[] ids =
                manager.getAppWidgetIds(new ComponentName(context, VoiceWidgetProvider.class));
        if (ids == null || ids.length == 0) return;
        new VoiceWidgetProvider().onUpdate(context, manager, ids);
    }
}
