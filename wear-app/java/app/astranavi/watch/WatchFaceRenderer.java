package app.astranavi.watch;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import app.astranavi.core.AstraFace;

/** Her face on the watch. The ring around it is {@link WatchRing}, at the edge of the display. */
final class WatchFaceRenderer {
    enum Expression {
        HAPPY_CALM,
        FOCUSED_MISSION,
        ALERT_APPROVAL,
        OFFLINE,
        SLEEPING
    }

    private WatchFaceRenderer() {}

    static Bitmap render(Context context, Expression expr, int sizePx) {
        int size = Math.max(96, sizePx);
        Bitmap picture = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        AstraFace.draw(
                new Canvas(picture),
                size,
                AstraFace.Look.valueOf(expr.name()),
                context.getColor(R.color.disc_hi),
                context.getColor(R.color.disc_lo));
        return picture;
    }

    /** Her look as a white outline on nothing, which the system's own tile colours itself. */
    static Bitmap renderQuickGlanceIcon(Expression expr, int sizePx) {
        Expression resolved = expr == null ? Expression.HAPPY_CALM : expr;
        int size = Math.max(32, sizePx);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        float w = size;
        float cx = w * 0.5f;
        float cy = w * 0.5f;
        float r = w * 0.38f;
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);

        p.setStyle(Paint.Style.STROKE);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeWidth(Math.max(2f, w * 0.085f));
        p.setColor(Color.WHITE);
        c.drawCircle(cx, cy, r, p);

        float eyeDx = r * 0.36f;
        float eyeY = cy - r * 0.10f;
        if (resolved == Expression.SLEEPING) {
            p.setStrokeWidth(Math.max(1.8f, w * 0.07f));
            c.drawLine(cx - eyeDx - r * 0.16f, eyeY, cx - eyeDx + r * 0.16f, eyeY, p);
            c.drawLine(cx + eyeDx - r * 0.16f, eyeY, cx + eyeDx + r * 0.16f, eyeY, p);
            c.drawArc(
                    new RectF(cx - r * 0.24f, cy + r * 0.10f, cx + r * 0.24f, cy + r * 0.42f),
                    20f,
                    140f,
                    false,
                    p);
        } else {
            p.setStyle(Paint.Style.FILL);
            float er = Math.max(2f, r * 0.15f);
            c.drawCircle(cx - eyeDx, eyeY, er, p);
            c.drawCircle(cx + eyeDx, eyeY, er, p);
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeWidth(Math.max(1.8f, w * 0.07f));
            if (resolved == Expression.ALERT_APPROVAL) {
                c.drawCircle(cx, cy + r * 0.32f, r * 0.16f, p);
            } else if (resolved == Expression.OFFLINE) {
                c.drawLine(cx - r * 0.24f, cy + r * 0.32f, cx + r * 0.24f, cy + r * 0.32f, p);
                c.drawLine(cx - r * 0.85f, cy + r * 0.85f, cx + r * 0.85f, cy - r * 0.85f, p);
            } else if (resolved == Expression.FOCUSED_MISSION) {
                c.drawLine(cx - r * 0.22f, cy + r * 0.30f, cx + r * 0.22f, cy + r * 0.28f, p);
            } else {
                c.drawArc(
                        new RectF(cx - r * 0.28f, cy + r * 0.08f, cx + r * 0.28f, cy + r * 0.46f),
                        18f,
                        144f,
                        false,
                        p);
            }
        }
        return bmp;
    }
}
