package app.astranavi.watch;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;

/**
 * Circular OLED watch-face renderer for Astra Navi's live expressions on Wear OS.
 */
final class WatchFaceRenderer {
    enum Expression {
        HAPPY_CALM,
        FOCUSED_MISSION,
        ALERT_APPROVAL,
        OFFLINE,
        SLEEPING
    }

    private static final int COLOR_SKY = 0xFF59C8F5;
    private static final int COLOR_INK = 0xFF1B1F3B;
    private static final int COLOR_PAPER = 0xFFFFFDF6;
    private static final int COLOR_SKIN = 0xFFFFEFE6;
    private static final int COLOR_BLUSH = 0xFFFF6FA3;
    private static final int COLOR_SUN = 0xFFFFE27A;
    private static final int COLOR_HAIR = 0xFF232C5C;
    private static final int COLOR_AMBER = 0xFFF59E0B;
    private static final int COLOR_CORAL = 0xFFEF4444;
    private static final int COLOR_LAVENDER = 0xFF818CF8;

    private WatchFaceRenderer() {}

    static Expression resolve(WatchStationClient.CompanionState s) {
        if (s == null || !s.online) return Expression.OFFLINE;
        if (s.pendingApprovalsCount > 0
                || s.pendingRecoveryCount > 0
                || s.pendingRecovery != null
                || "worried".equalsIgnoreCase(s.mood)) {
            return Expression.ALERT_APPROVAL;
        }
        if (s.dndActive) return Expression.SLEEPING;
        if (!s.activeMissionTitle.isEmpty() || "thinking".equalsIgnoreCase(s.status)) {
            return Expression.FOCUSED_MISSION;
        }
        return Expression.HAPPY_CALM;
    }

    static Bitmap render(Expression expr, int sizePx) {
        int size = Math.max(96, sizePx);
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        float w = size;
        float cx = w * 0.5f;
        float cy = w * 0.52f;
        float r = w * 0.42f;
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);

        int ringColor =
                expr == Expression.ALERT_APPROVAL
                        ? COLOR_CORAL
                        : expr == Expression.OFFLINE
                                ? COLOR_AMBER
                                : expr == Expression.SLEEPING ? COLOR_LAVENDER : COLOR_SKY;
        p.setColor(0xFF141831);
        c.drawCircle(cx, w * 0.5f, w * 0.46f, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(w * 0.045f);
        p.setColor(ringColor);
        c.drawCircle(cx, w * 0.5f, w * 0.45f, p);

        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        c.drawOval(new RectF(cx - r * 0.84f, cy - r * 0.88f, cx + r * 0.84f, cy + r * 0.88f), p);

        p.setColor(COLOR_SKIN);
        RectF face = new RectF(cx - r * 0.62f, cy - r * 0.54f, cx + r * 0.62f, cy + r * 0.66f);
        c.drawOval(face, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(w * 0.022f);
        p.setColor(COLOR_INK);
        c.drawOval(face, p);

        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        Path bangs = new Path();
        bangs.moveTo(cx - r * 0.72f, cy - r * 0.08f);
        bangs.quadTo(cx - r * 0.68f, cy - r * 0.86f, cx, cy - r * 0.86f);
        bangs.quadTo(cx + r * 0.68f, cy - r * 0.86f, cx + r * 0.72f, cy - r * 0.08f);
        bangs.lineTo(cx + r * 0.40f, cy - r * 0.34f);
        bangs.lineTo(cx + r * 0.14f, cy - r * 0.18f);
        bangs.lineTo(cx - r * 0.08f, cy - r * 0.36f);
        bangs.lineTo(cx - r * 0.38f, cy - r * 0.16f);
        bangs.close();
        c.drawPath(bangs, p);

        // Star hairpin
        Path star = new Path();
        float sx = cx + r * 0.42f;
        float sy = cy - r * 0.50f;
        float sr = r * 0.17f;
        star.moveTo(sx, sy - sr);
        star.lineTo(sx + sr * 0.3f, sy - sr * 0.3f);
        star.lineTo(sx + sr, sy);
        star.lineTo(sx + sr * 0.3f, sy + sr * 0.3f);
        star.lineTo(sx, sy + sr);
        star.lineTo(sx - sr * 0.3f, sy + sr * 0.3f);
        star.lineTo(sx - sr, sy);
        star.lineTo(sx - sr * 0.3f, sy - sr * 0.3f);
        star.close();
        p.setColor(COLOR_SUN);
        c.drawPath(star, p);

        // Blush
        p.setColor(COLOR_BLUSH);
        p.setAlpha(125);
        c.drawOval(new RectF(cx - r * 0.45f, cy + r * 0.14f, cx - r * 0.22f, cy + r * 0.27f), p);
        c.drawOval(new RectF(cx + r * 0.22f, cy + r * 0.14f, cx + r * 0.45f, cy + r * 0.27f), p);
        p.setAlpha(255);

        float eyeY = cy + r * 0.02f;
        float eyeDx = r * 0.26f;
        if (expr == Expression.SLEEPING) {
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.03f);
            p.setColor(COLOR_INK);
            c.drawArc(
                    new RectF(cx - eyeDx - r * 0.13f, eyeY - r * 0.04f, cx - eyeDx + r * 0.13f, eyeY + r * 0.14f),
                    15f,
                    150f,
                    false,
                    p);
            c.drawArc(
                    new RectF(cx + eyeDx - r * 0.13f, eyeY - r * 0.04f, cx + eyeDx + r * 0.13f, eyeY + r * 0.14f),
                    15f,
                    150f,
                    false,
                    p);
        } else {
            int iris =
                    expr == Expression.ALERT_APPROVAL
                            ? COLOR_BLUSH
                            : expr == Expression.OFFLINE ? COLOR_AMBER : COLOR_SKY;
            drawEye(c, cx - eyeDx, eyeY, r * 0.14f, iris);
            drawEye(c, cx + eyeDx, eyeY, r * 0.14f, iris);
        }

        // Mouth
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeCap(Paint.Cap.ROUND);
        p.setStrokeWidth(w * 0.026f);
        p.setColor(COLOR_INK);
        if (expr == Expression.ALERT_APPROVAL) {
            p.setStyle(Paint.Style.FILL);
            p.setColor(COLOR_BLUSH);
            c.drawOval(new RectF(cx - r * 0.09f, cy + r * 0.28f, cx + r * 0.09f, cy + r * 0.42f), p);
        } else {
            c.drawArc(
                    new RectF(cx - r * 0.14f, cy + r * 0.22f, cx + r * 0.14f, cy + r * 0.41f),
                    18f,
                    144f,
                    false,
                    p);
        }
        return bmp;
    }

    private static void drawEye(Canvas c, float x, float y, float r, int iris) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(COLOR_PAPER);
        c.drawCircle(x, y, r, p);
        p.setColor(iris);
        c.drawCircle(x, y + r * 0.05f, r * 0.72f, p);
        p.setColor(COLOR_INK);
        c.drawCircle(x, y + r * 0.05f, r * 0.38f, p);
        p.setColor(Color.WHITE);
        c.drawCircle(x - r * 0.26f, y - r * 0.24f, r * 0.24f, p);
    }
}
