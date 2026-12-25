package app.astranavi.station;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;

/**
 * The small widget: her face, one line, and one button to talk to her. Where it is too narrow for
 * all of that the line keeps its room: her face goes, and the button is only the microphone.
 */
public final class VoiceWidgetProvider extends AppWidgetProvider {
    /** Her face, the button and the edges take this much, and the line this much at normal text. */
    private static final int WITHOUT_LINE_DP = 150;
    private static final int LINE_DP = 110;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        if (manager == null || widgetIds == null) return;
        CompanionStateStore.Snapshot snapshot = CompanionStateStore.read(context);
        int offlineQueued = OfflineTurnQueue.pendingCount(context);
        AstraFaceRenderer.Expression expr = AstraFaceRenderer.resolveExpression(snapshot);
        Bitmap face = AstraFaceRenderer.render(context, expr, 128);
        String status = AstraFaceRenderer.statusHeadline(context, snapshot, offlineQueued);
        String shorter = AstraFaceRenderer.statusHeadline(context, snapshot, 0);
        float text = context.getResources().getConfiguration().fontScale;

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
            // The narrower of the two ways the phone is held. Nothing known: the smallest size.
            int width =
                    manager.getAppWidgetOptions(appWidgetId)
                            .getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0);
            boolean narrow = width < WITHOUT_LINE_DP + LINE_DP * text;
            views.setImageViewBitmap(R.id.widget_voice_face, face);
            views.setViewVisibility(R.id.widget_voice_face, narrow ? View.GONE : View.VISIBLE);
            views.setTextViewText(R.id.widget_title, narrow ? shorter : status);
            views.setViewVisibility(R.id.widget_action, narrow ? View.GONE : View.VISIBLE);
            views.setViewVisibility(R.id.widget_action_mic, narrow ? View.VISIBLE : View.GONE);
            views.setOnClickPendingIntent(R.id.widget_root, openPending);
            views.setOnClickPendingIntent(R.id.widget_action, talkPending);
            views.setOnClickPendingIntent(R.id.widget_action_mic, talkPending);
            manager.updateAppWidget(appWidgetId, views);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(
            Context context, AppWidgetManager manager, int id, Bundle options) {
        onUpdate(context, manager, new int[] {id});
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
