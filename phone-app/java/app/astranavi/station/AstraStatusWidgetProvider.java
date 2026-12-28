package app.astranavi.station;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.Bundle;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;

/**
 * The home screen widget: her face, one line about what she is doing, one line about what waits,
 * and two buttons. A question is looked at before it is answered, so the widget opens it and does
 * not answer it.
 */
public final class AstraStatusWidgetProvider extends AppWidgetProvider {
    static final String ACTION_WIDGET_REFRESH = "app.astranavi.station.WIDGET_REFRESH";
    /** In dp, as in astra_status_widget.xml: what stands above and below the words, and beside them. */
    private static final float ABOVE_AND_BELOW = 10f + 6f + 48f + 10f;
    private static final float BESIDE = 16f + 52f + 14f + 16f;
    /** How high a line is for its size of type. Japanese and Chinese signs need the most. */
    private static final float LINE = 1.5f;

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

        for (int id : widgetIds) {
            Bundle size = manager.getAppWidgetOptions(id);
            // Turned, the phone gives it the other width and the other height.
            RemoteViews wide =
                    buildRemoteViews(
                            context,
                            id,
                            snapshot,
                            faceBitmap,
                            headline,
                            size.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH),
                            size.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT));
            RemoteViews high =
                    buildRemoteViews(
                            context,
                            id,
                            snapshot,
                            faceBitmap,
                            headline,
                            size.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH),
                            size.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT));
            manager.updateAppWidget(id, new RemoteViews(wide, high));
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(
            Context context, AppWidgetManager manager, int id, Bundle size) {
        onUpdate(context, manager, new int[] {id});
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
            String headline,
            int width,
            int height) {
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
        fitWords(context, views, headline, !subline.isEmpty(), width, height);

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

    /**
     * Sets the words in the phone's size of type, or in the largest one in which every line is seen
     * whole. A home screen that does not tell the size gets what fits the smallest.
     */
    private static void fitWords(
            Context context, RemoteViews views, String headline, boolean two, int width, int height) {
        // The size of type at which one line fills the height, and half of it for two lines.
        float room = Math.max(18f, ((height > 0 ? height : 110) - ABOVE_AND_BELOW) / LINE);
        Paint type = new Paint();
        type.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        float wide = type.measureText(headline) / type.getTextSize();
        float inOneLine = 0.97f * ((width > 0 ? width : 250) - BESIDE) / Math.max(wide, 1f);
        float status = typeInDp(context, 16f);
        float sub = Math.min(typeInDp(context, 14f), room / 2f);
        if (two) status = Math.min(status, Math.min(Math.max(12f, inOneLine), room / 2f));
        else status = Math.min(status, Math.max(Math.min(inOneLine, room), room / 2f));
        boolean oneLine = two || status > room / 2f;
        views.setInt(R.id.widget_status_line, "setMaxLines", oneLine ? 1 : 2);
        views.setInt(R.id.widget_sub_line, "setMaxLines", status + 2f * sub <= room ? 2 : 1);
        views.setTextViewTextSize(R.id.widget_status_line, TypedValue.COMPLEX_UNIT_DIP, status);
        views.setTextViewTextSize(R.id.widget_sub_line, TypedValue.COMPLEX_UNIT_DIP, sub);
    }

    private static float typeInDp(Context context, float sp) {
        DisplayMetrics display = context.getResources().getDisplayMetrics();
        return TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, display) / display.density;
    }

    private static String buildSubline(Context context, CompanionStateStore.Snapshot s) {
        if (!s.online || s.pendingApprovalsCount == 0) return "";
        if (s.pendingApprovalPcOnly) return context.getString(R.string.approval_pc_only_badge);
        return s.pendingApprovalTitle;
    }
}
