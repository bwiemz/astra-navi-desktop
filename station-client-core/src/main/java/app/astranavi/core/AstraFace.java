package app.astranavi.core;

import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;

/**
 * Her drawn face in a soft disc, the same on the phone and on the watch: one drawing with five
 * looks (calm, working, asking, away, asleep). There is no picture file.
 */
public final class AstraFace {
    public enum Look {
        HAPPY_CALM,
        FOCUSED_MISSION,
        ALERT_APPROVAL,
        OFFLINE,
        SLEEPING
    }

    private static final int COLOR_INK = 0xFF1B2540;
    private static final int COLOR_PAPER = 0xFFFFFFFF;
    private static final int COLOR_SKIN = 0xFFFFEFE6;
    private static final int COLOR_SKIN_EDGE = 0xFFE9C6B8;
    private static final int COLOR_BLUSH = 0xFFFF8AB4;
    private static final int COLOR_SUN = 0xFFFFD98A;
    private static final int COLOR_HAIR = 0xFF2A356B;
    private static final int COLOR_HAIR_HI = 0xFF5470C8;
    private static final int COLOR_EYE_IRIS = 0xFF2FA9E0;

    private AstraFace() {}

    /** Fills a square of the given width at the canvas's origin. */
    public static void draw(Canvas c, float w, Look look, int discHigh, int discLow) {
        float cx = w * 0.5f;
        float cy = w * 0.56f;
        float r = w * 0.46f;
        Path disc = new Path();
        disc.addCircle(cx, w * 0.5f, w * 0.5f, Path.Direction.CW);

        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setShader(
                new LinearGradient(
                        0f, 0f, 0f, w, discHigh, discLow,
                        Shader.TileMode.CLAMP));
        c.drawPath(disc, p);
        p.setShader(null);

        // Back hair silhouette
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        RectF backHair = new RectF(cx - r * 0.84f, cy - r * 0.88f, cx + r * 0.84f, cy + r * 0.88f);
        c.drawOval(backHair, p);

        // Face oval
        p.setColor(COLOR_SKIN);
        RectF face = new RectF(cx - r * 0.62f, cy - r * 0.54f, cx + r * 0.62f, cy + r * 0.66f);
        c.drawOval(face, p);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(w * 0.012f);
        p.setColor(COLOR_SKIN_EDGE);
        c.drawOval(face, p);

        // Front hair bangs + playful side locks
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_HAIR);
        Path bangs = new Path();
        bangs.moveTo(cx - r * 0.72f, cy - r * 0.08f);
        bangs.quadTo(cx - r * 0.68f, cy - r * 0.86f, cx, cy - r * 0.86f);
        bangs.quadTo(cx + r * 0.68f, cy - r * 0.86f, cx + r * 0.72f, cy - r * 0.08f);
        bangs.lineTo(cx + r * 0.42f, cy - r * 0.34f);
        bangs.lineTo(cx + r * 0.16f, cy - r * 0.18f);
        bangs.lineTo(cx - r * 0.06f, cy - r * 0.36f);
        bangs.lineTo(cx - r * 0.36f, cy - r * 0.16f);
        bangs.close();
        c.drawPath(bangs, p);

        // Light on her hair
        p.setColor(COLOR_HAIR_HI);
        RectF sheen = new RectF(cx - r * 0.38f, cy - r * 0.72f, cx + r * 0.34f, cy - r * 0.56f);
        c.drawOval(sheen, p);

        // The star in her hair
        drawStar(c, cx + r * 0.42f, cy - r * 0.52f, r * 0.17f, COLOR_SUN);

        // Soft cheek blush
        p.setStyle(Paint.Style.FILL);
        p.setColor(COLOR_BLUSH);
        p.setAlpha(look == Look.ALERT_APPROVAL ? 165 : 115);
        c.drawOval(
                new RectF(cx - r * 0.46f, cy + r * 0.14f, cx - r * 0.22f, cy + r * 0.27f), p);
        c.drawOval(
                new RectF(cx + r * 0.22f, cy + r * 0.14f, cx + r * 0.46f, cy + r * 0.27f), p);
        p.setAlpha(255);

        // Eyes, brows and mouth
        float eyeY = cy + r * 0.02f;
        float eyeDx = r * 0.26f;

        if (look == Look.SLEEPING) {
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
            // Peaceful small smile
            p.setStrokeWidth(w * 0.022f);
            c.drawArc(
                    new RectF(cx - r * 0.10f, cy + r * 0.28f, cx + r * 0.10f, cy + r * 0.40f),
                    20f,
                    140f,
                    false,
                    p);
        } else {
            // Eyes
            float eyeRadius = look == Look.ALERT_APPROVAL ? r * 0.16f : r * 0.14f;
            drawEye(c, cx - eyeDx, eyeY, eyeRadius, look == Look.FOCUSED_MISSION);
            drawEye(c, cx + eyeDx, eyeY, eyeRadius, look == Look.FOCUSED_MISSION);

            // Brows
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.024f);
            p.setColor(COLOR_INK);
            if (look == Look.FOCUSED_MISSION) {
                // Level and a little raised: she is thinking, not cross.
                c.drawLine(cx - eyeDx - r * 0.11f, eyeY - r * 0.21f, cx - eyeDx + r * 0.10f, eyeY - r * 0.23f, p);
                c.drawLine(cx + eyeDx - r * 0.10f, eyeY - r * 0.23f, cx + eyeDx + r * 0.11f, eyeY - r * 0.21f, p);
            } else if (look == Look.ALERT_APPROVAL) {
                c.drawArc(
                        new RectF(cx - eyeDx - r * 0.13f, eyeY - r * 0.30f, cx - eyeDx + r * 0.13f, eyeY - r * 0.16f),
                        200f,
                        140f,
                        false,
                        p);
                c.drawArc(
                        new RectF(cx + eyeDx - r * 0.13f, eyeY - r * 0.30f, cx + eyeDx + r * 0.13f, eyeY - r * 0.16f),
                        200f,
                        140f,
                        false,
                        p);
            }

            // Mouth
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeCap(Paint.Cap.ROUND);
            p.setStrokeWidth(w * 0.026f);
            p.setColor(COLOR_INK);
            if (look == Look.ALERT_APPROVAL) {
                p.setStyle(Paint.Style.FILL);
                p.setColor(COLOR_BLUSH);
                c.drawOval(
                        new RectF(cx - r * 0.09f, cy + r * 0.28f, cx + r * 0.09f, cy + r * 0.44f), p);
                p.setStyle(Paint.Style.STROKE);
                p.setColor(COLOR_INK);
                c.drawOval(
                        new RectF(cx - r * 0.09f, cy + r * 0.28f, cx + r * 0.09f, cy + r * 0.44f), p);
            } else if (look == Look.FOCUSED_MISSION) {
                c.drawArc(
                        new RectF(cx - r * 0.10f, cy + r * 0.27f, cx + r * 0.10f, cy + r * 0.38f),
                        25f,
                        130f,
                        false,
                        p);
            } else {
                c.drawArc(
                        new RectF(cx - r * 0.15f, cy + r * 0.22f, cx + r * 0.15f, cy + r * 0.42f),
                        18f,
                        144f,
                        false,
                        p);
            }
        }
    }

    private static void drawEye(Canvas c, float x, float y, float r, boolean narrowed) {
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        float topY = narrowed ? y - r * 0.72f : y - r;
        RectF oval = new RectF(x - r, topY, x + r, y + r);
        p.setColor(COLOR_PAPER);
        c.drawOval(oval, p);

        p.setColor(COLOR_EYE_IRIS);
        c.drawCircle(x, y + r * 0.05f, r * 0.72f, p);

        p.setColor(COLOR_INK);
        c.drawCircle(x, y + r * 0.05f, r * 0.38f, p);

        // Specular catchlight
        p.setColor(Color.WHITE);
        c.drawCircle(x - r * 0.28f, y - r * 0.25f, r * 0.24f, p);
        c.drawCircle(x + r * 0.22f, y + r * 0.24f, r * 0.12f, p);

        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(Math.max(1f, r * 0.14f));
        p.setColor(COLOR_INK);
        c.drawOval(oval, p);
    }

    private static void drawStar(Canvas c, float cx, float cy, float r, int fill) {
        Path star = new Path();
        star.moveTo(cx, cy - r);
        star.lineTo(cx + r * 0.32f, cy - r * 0.32f);
        star.lineTo(cx + r, cy);
        star.lineTo(cx + r * 0.32f, cy + r * 0.32f);
        star.lineTo(cx, cy + r);
        star.lineTo(cx - r * 0.32f, cy + r * 0.32f);
        star.lineTo(cx - r, cy);
        star.lineTo(cx - r * 0.32f, cy - r * 0.32f);
        star.close();
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setStyle(Paint.Style.FILL);
        p.setColor(fill);
        c.drawPath(star, p);
    }
}
