package app.astranavi.station;

import android.content.Context;
import android.content.res.Resources;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.RectF;
import app.astranavi.core.AstraFace;

/**
 * Which look her face has, the few words that go with it, and the picture of it for the widgets
 * and the native screens. The drawing itself is {@link AstraFace}.
 */
final class AstraFaceRenderer {
    enum Expression {
        HAPPY_CALM,
        FOCUSED_MISSION,
        ALERT_APPROVAL,
        OFFLINE,
        SLEEPING
    }

    private AstraFaceRenderer() {}

    static Expression resolveExpression(CompanionStateStore.Snapshot s) {
        if (s == null) return Expression.HAPPY_CALM;
        if (!s.online || "offline".equalsIgnoreCase(s.status) || "offline".equalsIgnoreCase(s.mood)) {
            return Expression.OFFLINE;
        }
        if (s.pendingApprovalsCount > 0
                || "alert".equalsIgnoreCase(s.expression)
                || "worried".equalsIgnoreCase(s.mood)
                || "surprised".equalsIgnoreCase(s.mood)) {
            return Expression.ALERT_APPROVAL;
        }
        if (s.dndActive
                || "sleeping".equalsIgnoreCase(s.expression)
                || "sleeping".equalsIgnoreCase(s.mood)) {
            return Expression.SLEEPING;
        }
        if (!s.missionTitle.isEmpty()
                || "thinking".equalsIgnoreCase(s.status)
                || "thinking".equalsIgnoreCase(s.mood)
                || "focused".equalsIgnoreCase(s.expression)) {
            return Expression.FOCUSED_MISSION;
        }
        return Expression.HAPPY_CALM;
    }

    /** What she is doing in a few plain words: the first line of the widget and the tile. */
    static String statusHeadline(Context ctx, CompanionStateStore.Snapshot s, int waitingMessages) {
        Resources res = ctx.getResources();
        if (s == null) return ctx.getString(R.string.status_ready);
        if (!s.online) {
            return waitingMessages > 0
                    ? res.getQuantityString(
                            R.plurals.status_away_waiting, waitingMessages, waitingMessages)
                    : ctx.getString(R.string.status_away);
        }
        if (s.pendingApprovalsCount > 0) return ctx.getString(R.string.status_needs_ok);
        if (!s.missionTitle.isEmpty()) {
            return ctx.getString(R.string.status_working, s.missionTitle);
        }
        if (s.dndActive) return ctx.getString(R.string.status_quiet);
        if ("thinking".equalsIgnoreCase(s.status)) return ctx.getString(R.string.status_thinking);
        return ctx.getString(R.string.status_ready);
    }

    /** Her face in its disc with a ring around it, for places that cannot hold a live view. */
    static Bitmap render(Context ctx, Expression expr, int sizePx) {
        int size = Math.max(96, sizePx);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        float line = size * 0.034f;
        float gap = size * 0.036f;
        float inset = line + gap;
        Bitmap face = renderFace(ctx, expr, Math.round(size - inset * 2f));
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        c.drawBitmap(face, null, new RectF(inset, inset, size - inset, size - inset), p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(line);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setColor(ctx.getColor(ringColor(expr)));
        if (expr == Expression.OFFLINE) {
            float dash = (float) (Math.PI * (size - line)) / 24f;
            p.setPathEffect(new DashPathEffect(new float[] {dash * 0.5f, dash * 0.5f}, 0f));
        }
        c.drawCircle(size / 2f, size / 2f, (size - line) / 2f, p);
        return bmp;
    }

    private static int ringColor(Expression expr) {
        switch (expr) {
            case FOCUSED_MISSION:
                return R.color.mood_think;
            case ALERT_APPROVAL:
                return R.color.mood_warm;
            case OFFLINE:
            case SLEEPING:
                return R.color.mood_low;
            case HAPPY_CALM:
            default:
                return R.color.mood_calm;
        }
    }

    /** Only the disc and her face, for {@link Portrait}, which draws the ring itself. */
    static Bitmap renderFace(Context ctx, Expression expr, int sizePx) {
        int size = Math.max(96, sizePx);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        AstraFace.draw(
                new Canvas(bmp),
                size,
                AstraFace.Look.valueOf(expr.name()),
                ctx.getColor(R.color.disc_hi),
                ctx.getColor(R.color.disc_lo));
        return bmp;
    }
}
